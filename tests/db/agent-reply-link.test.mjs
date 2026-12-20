// フェーズ4B: ラバちゃん用の返信の入口（GET・docs/design.md §15.7）を、実際の agent_reply（anon として呼ぶ）と組み合わせて確かめる。
// 入口の処理は lib/agent-reply-link.ts の handleLavaReply をそのまま使い、DB への呼び出しだけを疑似Supabase（素のPostgreSQL）に向ける。
// 本人接続の確認ではない（ラバちゃん本人は呼んでいない）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture, ensureJob } from "./harness.mjs";
import { handleLavaReply, jobKey } from "../../lib/agent-reply-link.ts";

let db, f;
const LAVA = `minna_agent_${"L".repeat(40)}`;
const hashHex = (t) => `\\x${createHash("sha256").update(t, "utf8").digest("hex")}`;
const svc = (sql, params = []) => asUser(db.setup, { role: "service_role" }, (c) => c.query(sql, params));
const send = (body) =>
  asUser(db.setup, { sub: f.authA }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [f.roomA, randomUUID(), body]).then((r) => r.rows[0]));
let rpcCalls = 0;
// ルート（app/api/agent-reply/lava/route.ts）と同じく、anon として agent_reply を1回呼ぶ。
const agentReply = (t, job, body) => { rpcCalls++; return asUser(db.setup, { role: "anon" }, (c) => c.query("select public.agent_reply($1,$2,$3) as r", [t, job, body]).then((r) => r.rows[0].r)); };
const open = (q) => handleLavaReply(q, LAVA, agentReply);
const lavaJob = async (messageId) => (await ensureJob(db.setup, messageId, f.pLava)).id;
const replies = async (messageId) => (await db.setup.query("select sender_id, body from public.messages where reply_to_id=$1", [messageId])).rows;

before(async () => {
  db = await createTestDb();
  f = await seedFixture(db);
  await svc("select public.admin_set_agent_token($1,'lava',$2)", [f.pLava, hashHex(LAVA)]);
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pLava]);
  await svc("select public.admin_set_agent_room($1,true)", [f.roomA]);
});
after(async () => { await db?.drop(); });

test("初回は書き込み、同じ URL を2回目に開いても返信は増えない（ラバちゃん本人の名義・元の投稿への返信）", async () => {
  const m = await send("@AI 入口の確認");
  const job = await lavaJob(m.id);
  const q = { job, key: jobKey(LAVA, job), body: "ラバちゃんの架空の返信" };
  assert.equal((await open(q)).title, "書き込みました");
  const second = await open(q);
  assert.equal(second.title, "すでに返信済みです");
  const rows = await replies(m.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sender_id, f.pLava);
  assert.equal(rows[0].body, "ラバちゃんの架空の返信");
  assert.equal((await db.setup.query("select state from public.agent_jobs where id=$1", [job])).rows[0].state, "replied");
});

test("body が空なら書き込まない（DB も呼ばない）。そのあと本文つきで開けば書ける", async () => {
  const m = await send("@AI 空の本文");
  const job = await lavaJob(m.id);
  const before = rpcCalls;
  for (const body of [null, "", "  "]) assert.equal((await open({ job, key: jobKey(LAVA, job), body })).title, "まだ何も書き込んでいません");
  assert.equal(rpcCalls, before, "agent_reply は呼ばれていない");
  assert.equal((await replies(m.id)).length, 0);
  assert.equal((await db.setup.query("select count(*)::int n from public.agent_events where job_id=$1 and kind like 'reply%'", [job])).rows[0].n, 0, "記録も増えない");
});

test("鍵が違う・別のジョブの鍵では書き込めない", async () => {
  const m1 = await send("@AI 鍵1"), m2 = await send("@AI 鍵2");
  const j1 = await lavaJob(m1.id), j2 = await lavaJob(m2.id);
  const before = rpcCalls;
  assert.equal((await open({ job: j1, key: "wrong", body: "x" })).status, 403);
  assert.equal((await open({ job: j1, key: jobKey(LAVA, j2), body: "x" })).status, 403, "別のジョブの鍵");
  assert.equal(rpcCalls, before);
  assert.equal((await replies(m1.id)).length, 0);
});

test("元の投稿が取り消されたら「受け付けられない」。返信は保存されない", async () => {
  const m = await send("@AI 取消");
  const job = await lavaJob(m.id);
  await asUser(db.setup, { sub: f.authA }, (c) => c.query("select public.retract_message($1,$2)", [f.roomA, m.id]));
  const p = await open({ job, key: jobKey(LAVA, job), body: "取消後の返信" });
  assert.equal(p.status, 409); assert.equal(p.title, "受け付けられません"); assert.match(p.lines[0], /取り消され/);
  assert.equal((await replies(m.id)).length, 0);
});

test("返信用トークンが DB のものと違う（入れ替え後など）と「受け付けられない」。何も保存されない", async () => {
  const m = await send("@AI 古いトークン");
  const job = await lavaJob(m.id);
  const old = `minna_agent_${"O".repeat(40)}`;
  const p = await handleLavaReply({ job, key: jobKey(old, job), body: "x" }, old, agentReply);
  assert.equal(p.status, 409);
  assert.equal((await replies(m.id)).length, 0);
});

// ---------------------------------------------------------------- 作業票 #17: 「読んだだけ」の URL（done=1 → agent_read）
test("読んだだけ（done=1）: 本物の agent_read で既読だけが付き、返信は保存されない。返信が必要な依頼では返信を促す", async () => {
  const room = f.roomB;
  await db.setup.query("insert into public.room_members (room_id, participant_id) values ($1,$2),($1,$3)", [room, f.pA, f.pLava]);
  await svc("select public.admin_set_agent_room($1,true)", [room]);
  await svc("select public.admin_set_agent_room_mode($1,'all')", [room]);
  const readOf = async () => Number((await db.setup.query("select coalesce(max(last_read_seq),0) as s from public.room_read_state where room_id=$1 and participant_id=$2", [room, f.pLava])).rows[0].s);
  const sendB = (body) => asUser(db.setup, { sub: f.authA }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [room, randomUUID(), body]).then((r) => r.rows[0]));
  const agentRead = (t, job) => asUser(db.setup, { role: "anon" }, (c) => c.query("select public.agent_read($1,$2) as r", [t, job]).then((r) => r.rows[0].r));
  const claimLava = async () => {
    const got = (await svc("select * from public.agent_claim_jobs(array['lava'], 50)")).rows;
    const mine = (await db.setup.query("select id from public.agent_jobs where room_id=$1", [room])).rows.map((r) => r.id);
    return got.filter((g) => mine.includes(g.job_id))[0];
  };
  const m1 = await sendB("合図なしの会話");
  const c1 = await claimLava();
  assert.equal(c1.must_reply, false);
  const q = { job: c1.job_id, key: jobKey(LAVA, c1.job_id), body: null };
  assert.equal((await handleLavaReply({ ...q, done: "" }, LAVA, agentReply, agentRead)).title, "まだ何も書き込んでいません");
  assert.equal(await readOf(), 0, "値の無い done では既読にしない");
  assert.equal((await handleLavaReply({ ...q, done: "1" }, LAVA, agentReply, agentRead)).title, "既読にしました");
  assert.equal(await readOf(), Number(m1.seq));
  assert.equal((await replies(m1.id)).length, 0, "返信は保存しない");
  assert.equal((await handleLavaReply({ ...q, done: "1" }, LAVA, agentReply, agentRead)).title, "既読です");
  // @AI つき → 読んだだけでは終わらない（返信を促す）。返信で終わる
  const m2 = await sendB("@AI 質問です");
  const c2 = await claimLava();
  assert.equal(c2.must_reply, true);
  const q2 = { job: c2.job_id, key: jobKey(LAVA, c2.job_id) };
  assert.equal((await handleLavaReply({ ...q2, body: null, done: "1" }, LAVA, agentReply, agentRead)).title, "既読にしました（返信が必要です）");
  assert.equal(await readOf(), Number(m2.seq));
  assert.equal((await handleLavaReply({ ...q2, body: "答えです" }, LAVA, agentReply, agentRead)).title, "書き込みました");
  assert.equal((await replies(m2.id)).length, 1);
});
