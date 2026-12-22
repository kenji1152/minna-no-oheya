// 作業票 #17・PR A: @AI なしの会話参加・依頼のまとめ・上限・連鎖なし・AI の既読（0006 = 20261220000001）。
// 疑似Supabase（素のPostgreSQL＋ホスト版と同じ既定権限）で、DB の決まりだけを確かめる。外への届けは行わない（模擬）。
// テストごとに新しい部屋を作る（部屋 × AI の「動いている依頼」がテストの間で混ざらないように）。上限は AI ごと（部屋をまたぐ）なので、
// 上限のテスト以外では大きな値にしておく。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
const TOK = { lava: `minna_agent_${"l".repeat(40)}`, claude: `minna_agent_${"c".repeat(40)}` };
const hashHex = (t) => `\\x${createHash("sha256").update(t, "utf8").digest("hex")}`;

const svc = (sql, params = [], client = db.setup) => asUser(client, { role: "service_role" }, (c) => c.query(sql, params));
const send = (room, body, sub = f.authA, client = db.setup) =>
  asUser(client, { sub }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [room, randomUUID(), body]).then((r) => r.rows[0]));
const sendStamp = (room, sub = f.authA) =>
  asUser(db.setup, { sub }, (c) => c.query("select * from public.send_stamp($1,$2,'ok',null)", [room, randomUUID()]).then((r) => r.rows[0]));
const retract = (room, id, sub = f.authA) => asUser(db.setup, { sub }, (c) => c.query("select public.retract_message($1,$2)", [room, id]));
const claim = (keys, limit = 50, client = db.setup) => svc("select * from public.agent_claim_jobs($1,$2)", [keys, limit], client).then((r) => r.rows);
const finish = (job, outcome = "delivered") => svc("select public.agent_finish_delivery($1,$2,200) as s", [job, outcome]).then((r) => r.rows[0].s);
const read = (token, job, client = db.setup) =>
  asUser(client, { role: "anon" }, (c) => c.query("select public.agent_read($1,$2) as r", [token, job]).then((r) => r.rows[0].r));
const reply = (token, job, body, client = db.setup) =>
  asUser(client, { role: "anon" }, (c) => c.query("select public.agent_reply($1,$2,$3) as r", [token, job, body]).then((r) => r.rows[0].r));
const jobsIn = (room, agent) => db.setup.query("select * from public.agent_jobs where room_id=$1 and agent_id=$2 order by created_at", [room, agent]).then((r) => r.rows);
const openJobs = async (room, agent) => (await jobsIn(room, agent)).filter((j) => ["pending", "delivering", "delivered"].includes(j.state));
const job = (id) => db.setup.query("select * from public.agent_jobs where id=$1", [id]).then((r) => r.rows[0]);
const readSeq = (room, p) => db.setup.query("select last_read_seq from public.room_read_state where room_id=$1 and participant_id=$2", [room, p]).then((r) => (r.rows[0] ? Number(r.rows[0].last_read_seq) : 0));
const lastSeq = (room) => db.setup.query("select last_seq from public.rooms where id=$1", [room]).then((r) => Number(r.rows[0].last_seq));
const lastEvent = async (jobId) => (await db.setup.query("select kind from public.agent_events where job_id=$1 order by id desc limit 1", [jobId])).rows[0]?.kind;
const setLimits = (key, perHour, perDay, stale = null) => svc("select public.admin_set_agent_limits($1,$2,$3,$4)", [key, perHour, perDay, stale]);
// ほかのテストの部屋に残っている依頼を片付ける（上限は AI ごとに数えるので、上限のテストの前に。管理接続で直接）
const quiet = () => db.setup.query("update public.agent_jobs set state='cancelled', updated_at=now() where state in ('pending','delivering','delivered')");

/** 人A・人B・ラバちゃん・Claude が有効メンバーの部屋を作り、AI 返信を有効にする（mode を渡せば参加のしかたも）。 */
async function newRoom(mode = null) {
  const id = randomUUID();
  await db.setup.query("insert into public.rooms (id, name) values ($1, 'テスト部屋')", [id]);
  for (const p of [f.pA, f.pB, f.pLava, f.pClaude]) await db.setup.query("insert into public.room_members (room_id, participant_id) values ($1,$2)", [id, p]);
  await svc("select public.admin_set_agent_room($1,true)", [id]);
  if (mode) await svc("select public.admin_set_agent_room_mode($1,$2)", [id, mode]);
  return id;
}
/** 取り出した依頼のうち、この部屋のもの（返り値に部屋は無いので、ジョブの表と突き合わせる） */
async function claimIn(room, keys, limit = 50) {
  const got = await claim(keys, limit);
  const ids = new Set((await db.setup.query("select id from public.agent_jobs where room_id=$1", [room])).rows.map((r) => r.id));
  return got.filter((x) => ids.has(x.job_id));
}

before(async () => {
  db = await createTestDb();
  f = await seedFixture(db);
  await svc("select public.admin_set_agent_token($1,'lava',$2)", [f.pLava, hashHex(TOK.lava)]);
  await svc("select public.admin_set_agent_token($1,'claude',$2)", [f.pClaude, hashHex(TOK.claude)]);
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pLava]);
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pClaude]);
});
after(async () => { await db?.drop(); });
beforeEach(async () => {
  await setLimits("lava", 1000, 10000, 15);
  await setLimits("claude", 1000, 10000, 15);
});

// ======================================================================== 参加のしかた
test("既定は今と同じ「合図つきだけ」: 既存の部屋も新しい部屋も signal。合図の無い投稿では依頼を作らず、合図つきで AI ごとに1件", async () => {
  const room = await newRoom();
  assert.equal((await db.setup.query("select mode from public.agent_room_settings where room_id=$1", [room])).rows[0].mode, "signal");
  assert.equal((await db.setup.query("select mode from public.agent_room_settings where room_id=$1", [f.roomA])).rows.length, 0, "設定の無い部屋は今までどおり無効");
  await send(room, "合図なしの投稿");
  assert.equal((await jobsIn(room, f.pClaude)).length, 0);
  assert.equal((await jobsIn(room, f.pLava)).length, 0);
  const m = await send(room, "@AI 合図つき");
  for (const p of [f.pLava, f.pClaude]) {
    const js = await jobsIn(room, p);
    assert.equal(js.length, 1);
    assert.deepEqual([js[0].message_id, js[0].state], [m.id, "pending"]);
  }
});

test("全部の投稿（all）: 合図なしの人の本文投稿でも二人に届く。スタンプ・AI の投稿・無効な部屋では作らない。管理 CLI と同じ関数で戻せる", async () => {
  const room = await newRoom("all");
  await sendStamp(room);
  assert.equal((await jobsIn(room, f.pLava)).length, 0, "スタンプでは起こさない");
  const m = await send(room, "合図なしの会話");
  assert.deepEqual((await openJobs(room, f.pLava)).map((j) => j.message_id), [m.id]);
  assert.deepEqual((await openJobs(room, f.pClaude)).map((j) => j.message_id), [m.id]);
  await svc("select public.admin_set_agent_room_mode($1,'signal')", [room]);
  assert.equal((await db.setup.query("select mode from public.agent_room_settings where room_id=$1", [room])).rows[0].mode, "signal");
  await assert.rejects(svc("select public.admin_set_agent_room_mode($1,'sometimes')", [room]), /mode must be signal or all/);
  await assert.rejects(svc("select public.admin_set_agent_room_mode($1,'all')", [randomUUID()]), /room not found/);
  // 合図つきだけに戻した部屋では、合図なしの投稿だけが残る依頼は取り出しのときに取り消す
  const got = await claimIn(room, ["lava", "claude"]);
  assert.equal(got.length, 0);
  assert.ok((await jobsIn(room, f.pLava)).every((j) => j.state === "cancelled"));
  // 無効な部屋（AI 返信を止めた部屋）では、all でも作らない
  const off = await newRoom("all");
  await svc("select public.admin_set_agent_room($1,false)", [off]);
  await send(off, "止めた部屋の会話");
  assert.equal((await jobsIn(off, f.pClaude)).length, 0);
});

// ======================================================================== まとめる・既読・続きの依頼
test("まとめる: 動いている依頼がある間の投稿は依頼を増やさず、次の1回にまとめて渡す（送った人の名前つき・前の文脈つき）", async () => {
  const room = await newRoom("all");
  await send(room, "1つめ");
  await send(room, "2つめ", f.authB);
  await send(room, "3つめ\n改行あり");
  assert.equal((await jobsIn(room, f.pClaude)).length, 1, "3件の投稿でも依頼は1件");
  const [c1] = await claimIn(room, ["claude"]);
  assert.equal(c1.must_reply, false);
  assert.equal(c1.body, ["（部屋: テスト部屋）", "（ここから、まだ読んでいない投稿）", "テストA: 1つめ", "テストB: 2つめ", "テストA: 3つめ", "  改行あり"].join("\n"));
  // 届け中・届いた後の投稿も、依頼を増やさない
  await send(room, "4つめ");
  assert.equal((await finish(c1.job_id)), "delivered");
  await send(room, "5つめ", f.authB);
  assert.equal((await jobsIn(room, f.pClaude)).length, 1);
  // 読んだ（返信しない）→ 依頼は終わり、まだ読んでいない投稿があるので続きの依頼が1件できる
  assert.deepEqual(await read(TOK.claude, c1.job_id), { ok: true, duplicate: false, must_reply: false });
  assert.equal((await job(c1.job_id)).state, "read");
  const open = await openJobs(room, f.pClaude);
  assert.equal(open.length, 1);
  assert.equal(open[0].state, "pending");
  const [c2] = await claimIn(room, ["claude"]);
  assert.equal(c2.body, ["（部屋: テスト部屋）", "（前の会話・参考）", "テストA: 1つめ", "テストB: 2つめ", "テストA: 3つめ", "  改行あり", "（ここから、まだ読んでいない投稿）", "テストA: 4つめ", "テストB: 5つめ"].join("\n"));
  // ラバちゃんの依頼は別（Claude の依頼とは関係なく、1件のまま全部をまとめて持っている）
  const [l1] = await claimIn(room, ["lava"]);
  assert.match(l1.body, /テストA: 1つめ[\s\S]*テストB: 5つめ$/);
});

test("既読: 届けた・200 が返っただけでは進めない。agent_read を呼んだときだけ、渡した範囲の終わり（to_seq）まで進め、人へ read_updated を知らせる", async () => {
  const room = await newRoom("all");
  await send(room, "読んだかどうか");
  const [c] = await claimIn(room, ["claude"]);
  const j = await job(c.job_id);
  assert.equal(Number(j.to_seq), await lastSeq(room));
  assert.equal(await finish(c.job_id), "delivered");
  assert.equal(await readSeq(room, f.pClaude), 0, "届いただけでは既読にしない");
  await send(room, "取り出した後の投稿");
  await read(TOK.claude, c.job_id);
  assert.equal(await readSeq(room, f.pClaude), Number(j.to_seq), "既読は渡した範囲まで（取り出した後の投稿は含まない）");
  assert.notEqual(await readSeq(room, f.pClaude), await lastSeq(room));
  const ev = (await db.setup.query("select topic, payload from realtime.messages where event='read_updated' and payload->>'room_id'=$1 and payload->>'participant_id'=$2", [room, f.pClaude])).rows;
  assert.deepEqual(ev.map((e) => e.topic).sort(), [`member:${f.pA}`, `member:${f.pB}`].sort(), "有効な人の宛先だけに知らせる（AI の宛先は無い）");
  assert.equal(Number(ev[0].payload.last_read_seq), Number(j.to_seq));
  // 2回目の「読んだ」は重複（既読は戻らない・増えない）
  assert.deepEqual(await read(TOK.claude, c.job_id), { ok: true, duplicate: true, must_reply: false });
  assert.equal(await lastEvent(c.job_id), "read_duplicate");
  // 届けの記録が「読んだ」の後に来ても、状態は戻さない（記録だけ）
  assert.equal(await finish(c.job_id, "delivery_unknown"), "read");
});

test("返信が必要（合図つきを含む）: 読んだだけでは終わらない。返信先は最新の合図つき。返信で既読も進み、続きの依頼ができる。返信は1回だけ", async () => {
  const room = await newRoom("all");
  const sig = await send(room, "@AI 教えて");
  await send(room, "合図なしの続き", f.authB);
  const [c] = await claimIn(room, ["claude"]);
  assert.equal(c.must_reply, true);
  assert.equal((await job(c.job_id)).reply_to_id, sig.id, "返信先は合図つきの投稿（最新の投稿ではない）");
  await finish(c.job_id);
  assert.deepEqual(await read(TOK.claude, c.job_id), { ok: true, duplicate: false, must_reply: true });
  const j = await job(c.job_id);
  assert.equal(j.state, "delivered", "返信が来るまで動いている依頼のまま");
  assert.ok(j.read_at);
  assert.equal(await readSeq(room, f.pClaude), Number(j.to_seq), "既読は進む");
  await send(room, "返信を待つ間の投稿");
  assert.equal((await openJobs(room, f.pClaude)).length, 1, "動いている依頼があるので増えない");
  const r = await reply(TOK.claude, c.job_id, "Claude の返信");
  assert.equal(r.ok, true);
  const msg = (await db.setup.query("select sender_id, reply_to_id, client_message_id from public.messages where id=$1", [r.message_id])).rows[0];
  assert.deepEqual([msg.sender_id, msg.reply_to_id, msg.client_message_id], [f.pClaude, sig.id, c.job_id]);
  assert.equal((await job(c.job_id)).state, "replied");
  const next = await openJobs(room, f.pClaude);
  assert.equal(next.length, 1, "返信を待つ間の投稿のために、続きの依頼が1件");
  assert.equal((await reply(TOK.claude, c.job_id, "2回目")).duplicate, true, "1つの依頼に返信は1つまで");
  assert.equal((await db.setup.query("select count(*)::int n from public.messages where sender_id=$1 and room_id=$2", [f.pClaude, room])).rows[0].n, 1);
  assert.deepEqual(await read(TOK.claude, c.job_id), { ok: true, duplicate: true, must_reply: false }, "返信の後の「読んだ」は重複");
});

test("ラバちゃんの返信 URL（agent_reply だけ）でも既読になる。読んだだけで終わった依頼にも、1回だけ返信できる", async () => {
  const room = await newRoom("all");
  await send(room, "ラバちゃん向けの会話");
  const [l] = await claimIn(room, ["lava"]);
  await finish(l.job_id);
  const r = await reply(TOK.lava, l.job_id, "ラバちゃんの返信");
  assert.equal(r.ok, true);
  assert.equal(await readSeq(room, f.pLava), Number((await job(l.job_id)).to_seq), "返信の URL を開いただけでも既読");
  // 読んだだけ → その後で返信（1回だけ）
  await send(room, "次の会話");
  const [l2] = await claimIn(room, ["lava"]);
  await finish(l2.job_id);
  assert.equal((await read(TOK.lava, l2.job_id)).must_reply, false);
  assert.equal((await reply(TOK.lava, l2.job_id, "やっぱり返信")).ok, true);
  assert.equal((await reply(TOK.lava, l2.job_id, "もう1回")).duplicate, true);
});

// ======================================================================== 連鎖なし
test("連鎖なし: AI の投稿（合図つきでも）は AI を起こさない。文脈としては「（AI）」つきで渡す", async () => {
  const room = await newRoom("all");
  await send(room, "人の投稿");
  const [c] = await claimIn(room, ["claude"]);
  await finish(c.job_id);
  const r = await reply(TOK.claude, c.job_id, "@AI ラバちゃんはどう思う？");
  assert.equal(r.ok, true);
  assert.equal((await openJobs(room, f.pClaude)).length, 0, "自分の返信では続きの依頼を作らない");
  // ラバちゃんの依頼は最初の人の投稿で作られた1件だけ（Claude の返信では増えない）
  assert.equal((await jobsIn(room, f.pLava)).length, 1);
  const [l] = await claimIn(room, ["lava"]);
  assert.equal(l.must_reply, false, "AI の合図は「返信が必要」にしない");
  assert.match(l.body, /Claude（AI）: @AI ラバちゃんはどう思う？$/);
  await finish(l.job_id);
  await read(TOK.lava, l.job_id);
  assert.equal((await openJobs(room, f.pLava)).length, 0, "AI の投稿しか残っていなければ続きの依頼は作らない");
});

// ======================================================================== 上限
test("上限: AI ごとに1時間・1日の取り出し回数を DB で守る。超えた依頼は捨てずに待ち、空いたら最新の会話をまとめて渡す。値は変えられる", async () => {
  await setLimits("claude", 2, 100);
  await quiet();
  const rooms = [await newRoom("all"), await newRoom("all"), await newRoom("all")];
  for (const r of rooms) await send(r, "上限の確認");
  // ほかのテストの取り出しを数えないよう、この3部屋だけを見る（上限は AI ごとなので、先に過去の取り出しを1日より前にずらす）
  await db.setup.query("update public.agent_jobs set claimed_at = now() - interval '2 days' where claimed_at is not null");
  const first = (await claim(["claude"])).map((x) => x.job_id);
  assert.equal(first.length, 2, "1時間に2回まで");
  const waiting = (await db.setup.query("select * from public.agent_jobs where agent_id=$1 and state='pending' and room_id = any($2)", [f.pClaude, rooms])).rows;
  assert.equal(waiting.length, 1, "超えた分は pending のまま（捨てない）");
  assert.equal((await claim(["claude"])).length, 0, "空くまで渡さない");
  assert.ok((await claim(["lava"])).length >= 3, "ラバちゃんの上限は別");
  // 待つ間の投稿は、待っている依頼にまとまる
  await send(waiting[0].room_id, "待つ間の投稿");
  // 1時間たった（取り出しの時刻を過去にずらす）→ 最新の会話をまとめて渡す
  await db.setup.query("update public.agent_jobs set claimed_at = now() - interval '61 minutes' where id = any($1)", [first]);
  const later = await claim(["claude"]);
  assert.deepEqual(later.map((x) => x.job_id), [waiting[0].id]);
  assert.match(later[0].body, /テストA: 上限の確認\nテストA: 待つ間の投稿$/);
  // 1日の上限
  await setLimits("claude", 100, 3);
  const r4 = await newRoom("all");
  await send(r4, "1日の上限");
  assert.equal((await claimIn(r4, ["claude"])).length, 0, "直近24時間に3回取り出しているので渡さない");
  await setLimits("claude", 100, 4);
  assert.equal((await claimIn(r4, ["claude"])).length, 1);
  // 0 にすると止まる（記録は残る）
  await setLimits("claude", 0, 100);
  const r5 = await newRoom("all");
  await send(r5, "上限 0");
  assert.equal((await claimIn(r5, ["claude"])).length, 0);
  await assert.rejects(setLimits("claude", -1, 10), /check/);
  await assert.rejects(setLimits("gemini", 1, 1), /agent_key must be/);
  const kinds = (await db.setup.query("select count(*)::int n from public.agent_events where kind='agent_limits_set'")).rows[0].n;
  assert.ok(kinds > 0);
});

test("期限: 届いたまま読まれない依頼は stale_minutes を過ぎたら、次の投稿で取り消して作り直す（部屋が止まらない）。古くなければ作り直さない", async () => {
  const room = await newRoom("all");
  await send(room, "最初");
  const [c] = await claimIn(room, ["claude"]);
  await finish(c.job_id);
  await send(room, "まだ古くない");
  assert.deepEqual((await openJobs(room, f.pClaude)).map((j) => j.id), [c.job_id]);
  await db.setup.query("update public.agent_jobs set updated_at = now() - interval '61 minutes' where id=$1", [c.job_id]);
  const m = await send(room, "古くなった後の投稿");
  assert.equal((await job(c.job_id)).state, "cancelled");
  assert.equal(await lastEvent(c.job_id), "job_cancelled_stale");
  const open = await openJobs(room, f.pClaude);
  assert.deepEqual([open.length, open[0].message_id, open[0].state], [1, m.id, "pending"]);
  assert.equal((await reply(TOK.claude, c.job_id, "遅すぎた返信")).error, "job_cancelled");
  assert.equal((await read(TOK.claude, c.job_id)).error, "job_cancelled");
  // 新しい依頼は、取り消した依頼の範囲を送り直さない（前の文脈としてだけ添える）。その後の投稿を「まだ読んでいない投稿」として渡す
  const [c2] = await claimIn(room, ["claude"]);
  assert.match(c2.body, /最初\n（ここから、まだ読んでいない投稿）\n.*まだ古くない\n.*古くなった後の投稿$/);
  // 時間は AI ごとに変えられる
  await setLimits("claude", 1000, 10000, 5);
  assert.equal((await db.setup.query("select stale_minutes from public.agent_limits where agent_key='claude'")).rows[0].stale_minutes, 5);
});

test("期限の既定は 15 分（ラバちゃんの返信は遅くて約2分）", async () => {
  const fresh = await createTestDb();
  try {
    const rows = (await fresh.setup.query("select agent_key, stale_minutes from public.agent_limits order by agent_key")).rows;
    assert.deepEqual(rows.map((r) => [r.agent_key, r.stale_minutes]), [["claude", 15], ["lava", 15]]);
  } finally { await fresh.drop(); }
});

test("取り残さない（期限）: 届いたまま応答なし → その間に @AI → 期限後、新しい投稿なしで取り出しを呼ぶと届く", async () => {
  const room = await newRoom();
  await send(room, "@AI 最初の質問");
  const [c] = await claimIn(room, ["claude"]);
  await finish(c.job_id);
  const m = await send(room, "@AI 待っている間の質問", f.authB);
  assert.equal((await claimIn(room, ["claude"])).length, 0, "古くなる前は、動いている依頼があるので渡さない");
  await db.setup.query("update public.agent_jobs set updated_at = now() - interval '16 minutes' where id=$1", [c.job_id]);
  const got = await claimIn(room, ["claude"]);
  assert.equal((await job(c.job_id)).state, "cancelled");
  assert.equal(await lastEvent(c.job_id), "job_cancelled_stale");
  assert.equal(got.length, 1, "新しい投稿なしでも、取り出しで続きの依頼が届く");
  assert.equal(got[0].must_reply, true);
  assert.equal((await job(got[0].job_id)).reply_to_id, m.id);
  assert.match(got[0].body, /最初の質問\n（ここから、まだ読んでいない投稿）\nテストB: @AI 待っている間の質問$/, "取り消した依頼は送り直さない");
  // 取り残しが無ければ、取り出しを何度呼んでも依頼は増えない
  await finish(got[0].job_id);
  await reply(TOK.claude, got[0].job_id, "おまたせ");
  for (let i = 0; i < 3; i++) assert.equal((await claimIn(room, ["claude"])).length, 0);
  assert.equal((await openJobs(room, f.pClaude)).length, 0);
});

test("取り残さない（届けの失敗）: 届け中に @AI が入り、届けが失敗 → 次の取り出しで届く。失敗した依頼そのものは送り直さず、失敗が続いても起動し続けない", async () => {
  const room = await newRoom();
  await send(room, "@AI 届かなかった質問");
  const [c] = await claimIn(room, ["claude"]);
  const m = await send(room, "@AI 届け中に来た質問", f.authB);
  assert.equal(await finish(c.job_id, "delivery_failed_http"), "failed");
  const waiting = await openJobs(room, f.pClaude);
  assert.deepEqual([waiting.length, waiting[0]?.message_id, waiting[0]?.state], [1, m.id, "pending"], "失敗の記録の時点で、続きの依頼ができている");
  const got = await claimIn(room, ["claude"]);
  assert.equal(got.length, 1);
  assert.equal((await job(got[0].job_id)).reply_to_id, m.id);
  assert.match(got[0].body, /届かなかった質問\n（ここから、まだ読んでいない投稿）\nテストB: @AI 届け中に来た質問$/);
  // これも失敗。その後に投稿が無ければ、何度取り出しても新しい依頼は作らない（失敗した依頼の送り直しなし・無限に起動しない）
  assert.equal(await finish(got[0].job_id, "delivery_failed_network"), "failed");
  for (let i = 0; i < 3; i++) assert.equal((await claimIn(room, ["claude"])).length, 0);
  assert.equal((await openJobs(room, f.pClaude)).length, 0);
  assert.equal((await jobsIn(room, f.pClaude)).length, 2);
  // 失敗の後に投稿があれば、それだけが次の依頼になる
  await send(room, "@AI その後の質問");
  const [c3] = await claimIn(room, ["claude"]);
  assert.match(c3.body, /（ここから、まだ読んでいない投稿）\nテストA: @AI その後の質問$/);
});

test("取り残さない（届けの失敗・まとめ待ち無し）: 失敗した依頼の範囲より前の投稿だけなら、続きの依頼は作らない", async () => {
  const room = await newRoom("all");
  await send(room, "会話1");
  const [c] = await claimIn(room, ["lava"]);
  assert.equal(await finish(c.job_id, "delivery_unknown"), "failed");
  assert.equal((await openJobs(room, f.pLava)).length, 0);
  assert.equal((await claimIn(room, ["lava"])).length, 0);
});

// ======================================================================== 取消・長さ
test("取消: 取り消した投稿は渡さない。返信先が取り消されたら返信は拒否（今までどおり）。合図つきが取り消されたら「返信が必要」にしない", async () => {
  const room = await newRoom("all");
  const a = await send(room, "残る投稿");
  const b = await send(room, "@AI 取り消す合図");
  await retract(room, b.id);
  const [c] = await claimIn(room, ["claude"]);
  assert.equal(c.must_reply, false);
  assert.doesNotMatch(c.body, /取り消す合図/);
  assert.equal((await job(c.job_id)).reply_to_id, a.id);
  await finish(c.job_id);
  await retract(room, a.id);
  assert.equal((await reply(TOK.claude, c.job_id, "取消後")).error, "target_gone");
  assert.equal((await db.setup.query("select count(*)::int n from public.messages where reply_to_id=$1", [a.id])).rows[0].n, 0);
});

test("長さの上限: 渡す会話は 2000 文字（コードポイント）まで。新しい投稿を優先し、省いた件数を書く。1件の長い本文は切る", async () => {
  const room = await newRoom("all");
  for (let i = 0; i < 30; i++) await send(room, `${i}番目 ` + "あ".repeat(150));
  await send(room, "😀".repeat(1500));
  const last = await send(room, "最新の投稿");
  const [c] = await claimIn(room, ["claude"]);
  assert.ok([...c.body].length <= 2000, String([...c.body].length));
  assert.match(c.body, /（これより前の未読 \d+ 件は長さの上限のため省略）/);
  assert.match(c.body, /テストA: 最新の投稿$/);
  assert.match(c.body, /😀…\n/, "長い本文は切って「…」");
  assert.doesNotMatch(c.body, /（前の会話・参考）/, "未読を全部入れられないときは、前の文脈は付けない");
  // 既読は渡した範囲の終わりまで（省いた分も読んだことにする。次の依頼で同じものを繰り返さない）
  await finish(c.job_id);
  await read(TOK.claude, c.job_id);
  assert.equal(await readSeq(room, f.pClaude), Number(last.seq));
});

// ======================================================================== 本人確認・権限
test("「読んだ」の本人確認: 偽・別の AI・停止・部屋の停止・退室・未取り出し・期限切れは、種類を分けて拒否し、既読を進めない", async () => {
  const room = await newRoom("all");
  await send(room, "確認用");
  const pendingJob = (await openJobs(room, f.pClaude))[0];
  assert.equal((await read(TOK.claude, pendingJob.id)).error, "job_state", "まだ取り出していない依頼は読めない");
  const [c] = await claimIn(room, ["claude"]);
  assert.deepEqual(await read("x".repeat(40), c.job_id), { ok: false, error: "unauthorized" });
  assert.deepEqual(await read(null, c.job_id), { ok: false, error: "unauthorized" });
  assert.equal((await read(TOK.lava, c.job_id)).error, "job_not_found", "別の AI の依頼");
  assert.equal((await read(TOK.claude, randomUUID())).error, "job_not_found");
  await svc("select public.admin_set_agent_enabled($1,false)", [f.pClaude]);
  assert.equal((await read(TOK.claude, c.job_id)).error, "agent_disabled");
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pClaude]);
  await svc("select public.admin_set_agent_room($1,false)", [room]);
  assert.equal((await read(TOK.claude, c.job_id)).error, "room_disabled");
  await svc("select public.admin_set_agent_room($1,true)", [room]);
  await svc("select public.admin_set_agent_member_state($1,$2,'left')", [room, f.pClaude]);
  assert.equal((await read(TOK.claude, c.job_id)).error, "not_member");
  await svc("select public.admin_set_agent_member_state($1,$2,'active')", [room, f.pClaude]);
  await db.setup.query("update public.agent_jobs set claimed_at = now() - interval '25 hours' where id=$1", [c.job_id]);
  assert.equal((await read(TOK.claude, c.job_id)).error, "expired");
  assert.equal((await reply(TOK.claude, c.job_id, "遅い")).error, "expired", "返信の期限も取り出しから24時間");
  assert.equal(await readSeq(room, f.pClaude), 0, "拒否したときは既読を進めない");
  assert.equal(await lastEvent(c.job_id), "reply_rejected_expired");
});

test("権限: anon は agent_read・agent_reply だけ。ログイン中の人は room_agents だけ（自分の部屋の AI だけが見える）。上限の表は誰も読めない", async () => {
  const newFns = ["public.agent_read(text,uuid)", "public.room_agents(uuid)", "public.admin_set_agent_room_mode(uuid,text)", "public.admin_set_agent_limits(text,integer,integer,integer)",
    "public.agent_advance_read(uuid,uuid,bigint)", "public.agent_has_open_job(uuid,uuid)", "public.agent_wake_next(uuid,uuid)", "public.agent_conversation(uuid,bigint,bigint)",
    "public.agent_line(text,text,text,text,integer)", "public.agent_wakes(text,text,text,timestamp with time zone,text)", "public.agent_claim_jobs(text[],integer)",
    "public.agent_finish_delivery(uuid,text,integer)", "public.agent_reply(text,uuid,text)", "public.enqueue_agent_jobs()"];
  const can = async (role, fn) => (await db.setup.query("select has_function_privilege($1,$2,'execute') as v", [role, fn])).rows[0].v;
  const pub = async (fn) => (await db.setup.query("select coalesce(array_to_string(proacl, ','), '') ~ '(^|,)=X/' as v from pg_proc where oid=$1::regprocedure", [fn])).rows[0].v;
  const allowed = {
    anon: ["public.agent_read(text,uuid)", "public.agent_reply(text,uuid,text)"],
    authenticated: ["public.room_agents(uuid)"],
    service_role: ["public.admin_set_agent_room_mode(uuid,text)", "public.admin_set_agent_limits(text,integer,integer,integer)", "public.agent_claim_jobs(text[],integer)", "public.agent_finish_delivery(uuid,text,integer)"],
  };
  for (const fn of newFns) {
    assert.equal(await pub(fn), false, `PUBLIC ${fn}`);
    for (const [role, list] of Object.entries(allowed)) assert.equal(await can(role, fn), list.includes(fn), `${role} ${fn}`);
  }
  for (const role of ["anon", "authenticated", "service_role"]) {
    await assert.rejects(asUser(db.setup, { role, sub: f.authA }, (c) => c.query("update public.agent_limits set per_hour=1")), /permission denied/, role);
  }
  for (const role of ["anon", "authenticated"]) {
    await assert.rejects(asUser(db.setup, { role, sub: f.authA }, (c) => c.query("select 1 from public.agent_limits")), /permission denied/, role);
  }
  await assert.rejects(asUser(db.setup, { sub: f.authA }, (c) => c.query("select public.agent_read('x', null)")), /permission denied/, "ログイン中の人は読んだの入口を呼べない");
  const room = await newRoom();
  const agents = async (sub) => asUser(db.setup, { sub }, (c) => c.query("select * from public.room_agents($1) order by agent_key", [room]).then((r) => r.rows));
  assert.deepEqual(await agents(f.authA), [{ participant_id: f.pClaude, agent_key: "claude" }, { participant_id: f.pLava, agent_key: "lava" }]);
  assert.deepEqual(await agents(f.authC), [], "部屋のメンバーでない人には何も返さない");
  assert.deepEqual(Object.keys((await agents(f.authA))[0]).sort(), ["agent_key", "participant_id"], "トークン・設定は返さない");
  // AI の既読の行は、部屋の人から読める（既読の色に使う）
  await send(room, "@AI 既読の行");
  const [c] = await claimIn(room, ["claude"]);
  await read(TOK.claude, c.job_id);
  const rows = await asUser(db.setup, { sub: f.authB }, (x) => x.query("select participant_id from public.room_read_state where room_id=$1", [room]).then((r) => r.rows.map((y) => y.participant_id)));
  assert.ok(rows.includes(f.pClaude));
  assert.equal((await asUser(db.setup, { sub: f.authC }, (x) => x.query("select count(*)::int n from public.room_read_state where room_id=$1", [room]))).rows[0].n, 0);
});

// ======================================================================== 同時
test("同時: 8件の同時投稿でも、部屋 × AI の動いている依頼は1件だけ", async () => {
  const room = await newRoom("all");
  const clients = await Promise.all(Array.from({ length: 8 }, () => db.connect()));
  try {
    await Promise.all(clients.map((c, i) => send(room, `同時の投稿 ${i}`, i % 2 ? f.authA : f.authB, c)));
  } finally { await Promise.all(clients.map((c) => c.end())); }
  assert.equal((await openJobs(room, f.pClaude)).length, 1);
  assert.equal((await openJobs(room, f.pLava)).length, 1);
  const [c] = await claimIn(room, ["claude"]);
  assert.equal(c.body.split("\n").filter((l) => l.includes("同時の投稿")).length, 8, "8件とも1回の依頼に入る");
});

test("同時: 2つの取り出しが同時に動いても、上限を超えて渡さない（取り出しは直列）", async () => {
  await quiet();
  await db.setup.query("update public.agent_jobs set claimed_at = now() - interval '2 days' where claimed_at is not null");
  await setLimits("claude", 1, 100);
  const rooms = [await newRoom("all"), await newRoom("all")];
  for (const r of rooms) await send(r, "同時の取り出し");
  const [c1, c2] = await Promise.all([db.connect(), db.connect()]);
  try {
    // 1つめの取り出しをコミット前で止めておき、その間に2つめを始める（重なったときに上限を超えないこと）
    await c1.query("begin");
    await c1.query("set local role service_role");
    const a = (await c1.query("select * from public.agent_claim_jobs(array['claude'], 50)")).rows;
    const pid = (await c2.query("select pg_backend_pid() as p")).rows[0].p;
    const second = claim(["claude"], 50, c2);
    // 2つめは、1つめのコミットを待つ（直列）。待ちに入らずに終わったら、それも結果で確かめる
    for (let i = 0; i < 40; i++) {
      const w = (await db.setup.query("select wait_event_type from pg_stat_activity where pid=$1", [pid])).rows[0]?.wait_event_type;
      if (w === "Lock") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await c1.query("commit");
    const b = await second;
assert.equal(a.length + b.length, 1, `上限 1 なのに ${a.length + b.length} 件渡した`);
  } finally {
    await c1.query("rollback").catch(() => {});
    await Promise.all([c1.end(), c2.end()]);
  }
});

test("同時: 読んだ・返信・投稿・取り出しを同時に繰り返してもデッドロックせず、部屋 × AI の動いている依頼は最後まで1件以下", async () => {
  const room = await newRoom("all");
  const lanes = await Promise.all(Array.from({ length: 6 }, () => db.connect()));
  const errors = [];
  const runLane = async (fn) => { for (let i = 0; i < 10; i++) { try { await fn(i); } catch (e) { errors.push(e); } } };
  const latest = async (agent) => (await db.setup.query("select id from public.agent_jobs where room_id=$1 and agent_id=$2 order by created_at desc limit 1", [room, agent])).rows[0]?.id;
  try {
    await Promise.all([
      runLane((i) => send(room, `投稿 ${i}`, f.authA, lanes[0])),
      runLane((i) => send(room, i % 3 ? `会話 ${i}` : `@AI 合図 ${i}`, f.authB, lanes[1])),
      runLane((i) => claim(["lava", "claude"], 50, lanes[2]).then(async (got) => { for (const g of got) await svc("select public.agent_finish_delivery($1,$2,200)", [g.job_id, i % 4 === 3 ? "delivery_failed_http" : "delivered"], lanes[2]); })),
      runLane(() => lanes[5].query("update public.agent_jobs set updated_at = now() - interval '1 day' where room_id=$1 and state in ('delivering','delivered')", [room])),
      runLane(async () => { const id = await latest(f.pClaude); if (id) await read(TOK.claude, id, lanes[3]).then(() => reply(TOK.claude, id, "同時の返信", lanes[3])); }),
      runLane(async () => { const id = await latest(f.pLava); if (id) await read(TOK.lava, id, lanes[4]); }),
    ]);
  } finally { await Promise.all(lanes.map((c) => c.end())); }
  assert.deepEqual(errors.map((e) => `${e.code} ${e.message}`), [], "エラーなし（デッドロックを含む）");
  assert.ok((await openJobs(room, f.pClaude)).length <= 1);
  assert.ok((await openJobs(room, f.pLava)).length <= 1);
  const dup = (await db.setup.query("select client_message_id, count(*)::int n from public.messages where room_id=$1 and sender_id=$2 group by 1 having count(*) > 1", [room, f.pClaude])).rows;
  assert.deepEqual(dup, [], "1つの依頼に返信は1つまで");
});

// ======================================================================== 更新（0005 までの DB に足す）
test("[upgrade] 0005 までの DB に足しても、適用前の依頼（投稿1件ずつ）に返信・既読ができ、既存の部屋は「合図つきだけ」のまま", async () => {
  const up = await createTestDb({ migrateThrough: "20261217000005" });
  try {
    const g = await seedFixture(up);
    const s = (sql, p = []) => asUser(up.setup, { role: "service_role" }, (c) => c.query(sql, p));
    await s("select public.admin_set_agent_token($1,'claude',$2)", [g.pClaude, hashHex(TOK.claude)]);
    await s("select public.admin_set_agent_enabled($1,true)", [g.pClaude]);
    await s("select public.admin_set_agent_room($1,true)", [g.roomA]);
    const m = await asUser(up.setup, { sub: g.authA }, (c) => c.query("select * from public.send_message($1,$2,'@AI 適用前',null)", [g.roomA, randomUUID()]).then((r) => r.rows[0]));
    const old = (await up.setup.query("select id from public.agent_jobs where message_id=$1", [m.id])).rows[0].id;
    const MIG = new URL("../../supabase/migrations/", import.meta.url);
    for (const file of readdirSync(MIG).filter((x) => x.endsWith(".sql") && x.slice(0, 14) > "20261217000005").sort()) await up.setup.query(readFileSync(new URL(file, MIG), "utf8"));
    assert.equal((await up.setup.query("select mode from public.agent_room_settings where room_id=$1", [g.roomA])).rows[0].mode, "signal");
    const got = (await s("select * from public.agent_claim_jobs(array['claude'], 10)")).rows;
    assert.deepEqual(got.map((x) => [x.job_id, x.must_reply]), [[old, true]], "適用前の pending の依頼も、新しい形で渡す");
    const rd = await asUser(up.setup, { role: "anon" }, (c) => c.query("select public.agent_read($1,$2) as r", [TOK.claude, old]).then((r) => r.rows[0].r));
    assert.deepEqual(rd, { ok: true, duplicate: false, must_reply: true });
    const rp = await asUser(up.setup, { role: "anon" }, (c) => c.query("select public.agent_reply($1,$2,'適用後の返信') as r", [TOK.claude, old]).then((r) => r.rows[0].r));
    assert.equal(rp.ok, true);
    assert.equal((await up.setup.query("select reply_to_id from public.messages where id=$1", [rp.message_id])).rows[0].reply_to_id, m.id);
  } finally { await up.drop(); }
});

test("[upgrade] 0005 までに同じ部屋 × AI の依頼が複数残っていても、二重に渡さない（1つにまとめ、ほかは取り消す）", async () => {
  const up = await createTestDb({ migrateThrough: "20261217000005" });
  try {
    const g = await seedFixture(up);
    const s = (sql, p = []) => asUser(up.setup, { role: "service_role" }, (c) => c.query(sql, p));
    await s("select public.admin_set_agent_token($1,'claude',$2)", [g.pClaude, hashHex(TOK.claude)]);
    await s("select public.admin_set_agent_enabled($1,true)", [g.pClaude]);
    await s("select public.admin_set_agent_room($1,true)", [g.roomA]);
    const post = (body) => asUser(up.setup, { sub: g.authA }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [g.roomA, randomUUID(), body]).then((r) => r.rows[0]));
    // 0004 の形: 合図つきの投稿1件ごとに依頼が1つ。1件目は適用前に取り出して届けた（返信待ち）、残り2件は pending のまま
    const m1 = await post("@AI 適用前の1");
    const j1 = (await s("select * from public.agent_claim_jobs(array['claude'], 1)")).rows[0].job_id;
    await s("select public.agent_finish_delivery($1,'delivered',200)", [j1]);
    await post("@AI 適用前の2");
    const m3 = await post("@AI 適用前の3");
    const MIG = new URL("../../supabase/migrations/", import.meta.url);
    for (const file of readdirSync(MIG).filter((x) => x.endsWith(".sql") && x.slice(0, 14) > "20261217000005").sort()) await up.setup.query(readFileSync(new URL(file, MIG), "utf8"));

    // 届いたまま返信待ちの依頼があるので、残りの pending は渡さない。pending どうしは新しい1つにまとめる
    assert.deepEqual((await s("select * from public.agent_claim_jobs(array['claude'], 10)")).rows, []);
    const st = (await up.setup.query("select state, count(*)::int n from public.agent_jobs where room_id=$1 group by 1 order by 1", [g.roomA])).rows;
    assert.deepEqual(st.map((r) => [r.state, r.n]), [["cancelled", 1], ["delivered", 1], ["pending", 1]]);
    assert.equal((await up.setup.query("select count(*)::int n from public.agent_events where kind='job_merged'")).rows[0].n, 1);
    assert.deepEqual((await s("select * from public.agent_claim_jobs(array['claude'], 10)")).rows, [], "何度呼んでも渡さない");
    // 返信が来たら、その後の投稿（2・3）を1つの続きの依頼で渡す（返信先は最新の合図つき）
    const rp = await asUser(up.setup, { role: "anon" }, (c) => c.query("select public.agent_reply($1,$2,'適用前の1への返信') as r", [TOK.claude, j1]).then((r) => r.rows[0].r));
    assert.equal(rp.ok, true);
    const got = (await s("select * from public.agent_claim_jobs(array['claude'], 10)")).rows;
    assert.equal(got.length, 1);
    assert.match(got[0].body, /（ここから、まだ読んでいない投稿）\nテストA: @AI 適用前の2\nテストA: @AI 適用前の3\nClaude（AI）: 適用前の1への返信$/);
    assert.equal((await up.setup.query("select reply_to_id from public.agent_jobs where id=$1", [got[0].job_id])).rows[0].reply_to_id, m3.id);
    assert.ok(m1.id);
  } finally { await up.drop(); }
});

test("[upgrade] 0005 までに pending だけが複数残っていても、取り出しで渡すのは1つだけ", async () => {
  const up = await createTestDb({ migrateThrough: "20261217000005" });
  try {
    const g = await seedFixture(up);
    const s = (sql, p = []) => asUser(up.setup, { role: "service_role" }, (c) => c.query(sql, p));
    await s("select public.admin_set_agent_token($1,'claude',$2)", [g.pClaude, hashHex(TOK.claude)]);
    await s("select public.admin_set_agent_enabled($1,true)", [g.pClaude]);
    await s("select public.admin_set_agent_room($1,true)", [g.roomA]);
    for (const b of ["@AI その1", "@AI その2", "@AI その3"]) await asUser(up.setup, { sub: g.authA }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [g.roomA, randomUUID(), b]));
    const MIG = new URL("../../supabase/migrations/", import.meta.url);
    for (const file of readdirSync(MIG).filter((x) => x.endsWith(".sql") && x.slice(0, 14) > "20261217000005").sort()) await up.setup.query(readFileSync(new URL(file, MIG), "utf8"));
    const got = (await s("select * from public.agent_claim_jobs(array['claude'], 10)")).rows;
    assert.equal(got.length, 1, "同じ会話を別の依頼IDで何度も渡さない");
    assert.match(got[0].body, /その1\n.*その2\n.*その3$/);
    assert.equal((await up.setup.query("select count(*)::int n from public.agent_jobs where room_id=$1 and state='cancelled'", [g.roomA])).rows[0].n, 2);
  } finally { await up.drop(); }
});

