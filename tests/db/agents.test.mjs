// フェーズ4B（作業票 #13）: 合図つきの人の投稿 → AI ごとのジョブ → AI 本人のトークンで1回だけ返信。
// 疑似Supabase（素のPostgreSQL＋ホスト版と同じ既定権限）で、DB の決まりだけを確かめる。外への届けは行わない（模擬）。
// ここで通っても「本人接続」の合格ではない（ラバちゃん・Claude 本人は呼んでいない）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture, ensureJob } from "./harness.mjs";

let db, f;
const TOK = { lava: `minna_agent_${"l".repeat(40)}`, claude: `minna_agent_${"c".repeat(40)}` };
const hashHex = (t) => `\\x${createHash("sha256").update(t, "utf8").digest("hex")}`;

const svc = (sql, params = []) => asUser(db.setup, { role: "service_role" }, (c) => c.query(sql, params));
const send = (sub, room, body) =>
  asUser(db.setup, { sub }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [room, randomUUID(), body]).then((r) => r.rows[0]));
const reply = (token, job, body, client = db.setup) =>
  asUser(client, { role: "anon" }, (c) => c.query("select public.agent_reply($1,$2,$3) as r", [token, job, body]).then((r) => r.rows[0].r));
const jobsOf = (messageId) => db.setup.query("select * from public.agent_jobs where message_id=$1 order by agent_id", [messageId]).then((r) => r.rows);
// 投稿 × AI のジョブ（無ければ 0004 の形で直接作る。harness.mjs の ensureJob の説明を参照）
const jobFor = (messageId, agent) => ensureJob(db.setup, messageId, agent);
// 部屋で動いている依頼を片付ける（テストのため管理接続で直接。次の合図つき投稿で、トリガーが新しい依頼を作れるようにする）
const settle = (room) => db.setup.query("update public.agent_jobs set state='cancelled', updated_at=now() where room_id=$1 and state in ('pending','delivering','delivered')", [room]);
const lastEvent = async (job) => (await db.setup.query("select kind from public.agent_events where job_id=$1 order by id desc limit 1", [job])).rows[0]?.kind;

before(async () => {
  db = await createTestDb();
  f = await seedFixture(db);
  // 部屋B にも同じ AI を入れておく（別の部屋への返信の拒否を確かめるため）。部屋Bは有効にしない。
  await db.setup.query("insert into public.room_members (room_id, participant_id) values ($1,$2),($1,$3)", [f.roomB, f.pLava, f.pClaude]);
  await svc("select public.admin_set_agent_token($1,'lava',$2)", [f.pLava, hashHex(TOK.lava)]);
  await svc("select public.admin_set_agent_token($1,'claude',$2)", [f.pClaude, hashHex(TOK.claude)]);
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pLava]);
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pClaude]);
  await svc("select public.admin_set_agent_room($1,true)", [f.roomA]);
});
after(async () => { await db?.drop(); });

test("合図の規則: DB（agent_signal）と画面（lib/agent-signal.ts）が同じ答えを返す", async () => {
  const { hasAgentSignal } = await import("../../lib/agent-signal.ts");
  const cases = ["@AI こんにちは", "＠ＡＩ　こんにちは", "@ai\n質問です", "@Ai x", "@AI", "@AI ", "@AIこんにちは", " @AI 先頭が空白", "こんにちは @AI 途中", "@A I x", "#AI x", "@AIs x", ""];
  for (const b of cases) {
    const dbv = (await db.setup.query("select public.agent_signal($1) as v", [b])).rows[0].v;
    assert.equal(dbv, hasAgentSignal(b), JSON.stringify(b));
  }
  assert.equal(hasAgentSignal("@AI こんにちは"), true);
  assert.equal(hasAgentSignal("こんにちは"), false);
});

test("正常: 合図つきの人の投稿1件で、ラバちゃんと Claude に1件ずつジョブができ、それぞれのトークンで本人名義の返信が1回ずつ保存される", async () => {
  const m = await send(f.authA, f.roomA, "@AI 架空の質問です");
  const jobs = await jobsOf(m.id);
  assert.deepEqual(jobs.map((j) => j.agent_id).sort(), [f.pLava, f.pClaude].sort());
  assert.ok(jobs.every((j) => j.state === "pending"));
  const jl = await jobFor(m.id, f.pLava), jc = await jobFor(m.id, f.pClaude);
  const rl = await reply(TOK.lava, jl.id, "ラバちゃんの架空の返信");
  const rc = await reply(TOK.claude, jc.id, "Claude の架空の返信");
  assert.equal(rl.ok, true); assert.equal(rc.ok, true);
  const { rows } = await db.setup.query("select sender_id, reply_to_id, kind, body from public.messages where reply_to_id=$1 order by seq", [m.id]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.sender_id).sort(), [f.pLava, f.pClaude].sort(), "送信者は AI 本人（トークンで決まる）");
  assert.ok(rows.every((r) => r.reply_to_id === m.id && r.kind === "text"));
  assert.equal((await jobFor(m.id, f.pLava)).state, "replied");
  // 返信は有効な人の宛先にだけ通知される（本文なし）
  const ev = (await db.setup.query("select topic, payload from realtime.messages where payload->>'id'=$1", [rl.message_id])).rows;
  assert.deepEqual(ev.map((e) => e.topic).sort(), [`member:${f.pA}`, `member:${f.pB}`].sort());
  assert.equal(ev[0].payload.body, undefined);
});

test("重複: 同じ合図の再送（同じ client_message_id）でもジョブは増えず、同じ AI の2回目・同時8回の返信も1件のまま", async () => {
  const cmid = randomUUID();
  const s = (c) => asUser(c, { sub: f.authA }, (x) => x.query("select * from public.send_message($1,$2,'@AI 再送テスト',null)", [f.roomA, cmid]).then((r) => r.rows[0]));
  const m1 = await s(db.setup); const m2 = await s(db.setup);
  assert.equal(m1.id, m2.id);
  assert.equal((await jobsOf(m1.id)).length, 2, "ジョブは AI ごとに1件");
  const jc = await jobFor(m1.id, f.pClaude);
  const clients = await Promise.all(Array.from({ length: 8 }, () => db.connect()));
  try {
    const rs = await Promise.all(clients.map((c, i) => reply(TOK.claude, jc.id, `同時返信${i}`, c)));
    assert.ok(rs.every((r) => r.ok), JSON.stringify(rs));
    assert.equal(rs.filter((r) => !r.duplicate).length, 1, "新しく保存されたのは1回だけ");
    assert.equal(new Set(rs.map((r) => r.message_id)).size, 1, "全員が同じ返信を指す");
  } finally { await Promise.all(clients.map((c) => c.end())); }
  const again = await reply(TOK.claude, jc.id, "2回目");
  assert.equal(again.duplicate, true);
  const n = (await db.setup.query("select count(*)::int n from public.messages where reply_to_id=$1 and sender_id=$2", [m1.id, f.pClaude])).rows[0].n;
  assert.equal(n, 1);
  assert.equal(await lastEvent(jc.id), "reply_duplicate");
});

test("連鎖なし: AI の返信が合図で始まっても、次のジョブは作られない", async () => {
  const m = await send(f.authB, f.roomA, "@AI 連鎖の確認");
  const jl = await jobFor(m.id, f.pLava);
  const r = await reply(TOK.lava, jl.id, "@AI これは AI の返信です");
  assert.equal(r.ok, true);
  assert.equal((await jobsOf(r.message_id)).length, 0);
});

test("合図の無い投稿・スタンプは届かない。無効な部屋（部屋B・停止した部屋A）では何も起きない", async () => {
  const plain = await send(f.authA, f.roomA, "合図なしの投稿 @AI");
  assert.equal((await jobsOf(plain.id)).length, 0);
  const stamp = await asUser(db.setup, { sub: f.authA }, (c) => c.query("select * from public.send_stamp($1,$2,'ok',null)", [f.roomA, randomUUID()]).then((r) => r.rows[0]));
  assert.equal((await jobsOf(stamp.id)).length, 0);
  const other = await send(f.authOtherRoom, f.roomB, "@AI 別の部屋（有効にしていない）");
  assert.equal((await jobsOf(other.id)).length, 0);
  await svc("select public.admin_set_agent_room($1,false)", [f.roomA]);
  try {
    const off = await send(f.authA, f.roomA, "@AI 停止中");
    assert.equal((await jobsOf(off.id)).length, 0);
  } finally { await svc("select public.admin_set_agent_room($1,true)", [f.roomA]); }
});

test("なりすまし・別の部屋: 他の AI 宛てのジョブ、別の部屋のジョブ、偽のトークンは拒否され、何も保存されない", async () => {
  const m = await send(f.authA, f.roomA, "@AI なりすまし確認");
  const jl = await jobFor(m.id, f.pLava);
  const before = (await db.setup.query("select count(*)::int n from public.messages")).rows[0].n;
  const r1 = await reply(TOK.claude, jl.id, "Claude がラバちゃんのジョブに返信");
  assert.deepEqual([r1.ok, r1.error], [false, "job_not_found"]);
  assert.equal(await lastEvent(jl.id), "reply_rejected_wrong_agent");
  assert.deepEqual(await reply("x".repeat(40), jl.id, "偽"), { ok: false, error: "unauthorized" });
  assert.deepEqual(await reply(null, jl.id, "なし"), { ok: false, error: "unauthorized" });
  assert.deepEqual((await reply(TOK.lava, randomUUID(), "無いジョブ")).error, "job_not_found");
  // 部屋Bで一時的にジョブを作り、部屋Bを止めてから返信する（「別の部屋」は有効にした部屋以外）
  await svc("select public.admin_set_agent_room($1,true)", [f.roomB]);
  const mb = await send(f.authOtherRoom, f.roomB, "@AI 部屋B");
  await svc("select public.admin_set_agent_room($1,false)", [f.roomB]);
  const jb = await jobFor(mb.id, f.pLava);
  assert.equal((await reply(TOK.lava, jb.id, "部屋Bへ")).error, "room_disabled");
  assert.equal(await lastEvent(jb.id), "reply_rejected_room_disabled");
  assert.equal((await db.setup.query("select count(*)::int n from public.messages")).rows[0].n, before + 1, "増えたのは部屋Bの人の投稿だけ");
});

test("退室・無効化・AI の停止・元の投稿の取消・期限切れ・不正な本文は、種類を分けて記録して拒否する", async () => {
  const m = await send(f.authA, f.roomA, "@AI 拒否の確認");
  const jl = await jobFor(m.id, f.pLava), jc = await jobFor(m.id, f.pClaude);
  // AI の停止
  await svc("select public.admin_set_agent_enabled($1,false)", [f.pLava]);
  assert.equal((await reply(TOK.lava, jl.id, "停止中")).error, "agent_disabled");
  assert.equal(await lastEvent(jl.id), "reply_rejected_agent_disabled");
  await svc("select public.admin_set_agent_enabled($1,true)", [f.pLava]);
  // 退室・無効化
  for (const st of ["left", "revoked"]) {
    await svc("select public.admin_set_agent_member_state($1,$2,$3)", [f.roomA, f.pLava, st]);
    assert.equal((await reply(TOK.lava, jl.id, st)).error, "not_member", st);
  }
  assert.equal(await lastEvent(jl.id), "reply_rejected_not_member");
  await svc("select public.admin_set_agent_member_state($1,$2,'active')", [f.roomA, f.pLava]);
  // 不正な本文
  for (const b of ["", "　 ", "x".repeat(2001)]) assert.equal((await reply(TOK.claude, jc.id, b)).error, "invalid_body");
  assert.equal(await lastEvent(jc.id), "reply_rejected_invalid_body");
  // 期限切れ（24時間）: テストのため作成時刻だけを過去にする（管理接続で直接。アプリからはできない）
  await db.setup.query("update public.agent_jobs set created_at = now() - interval '25 hours' where id=$1", [jc.id]);
  assert.equal((await reply(TOK.claude, jc.id, "遅い返信")).error, "expired");
  // 元の投稿の取消
  await asUser(db.setup, { sub: f.authA }, (c) => c.query("select public.retract_message($1,$2)", [f.roomA, m.id]));
  assert.equal((await reply(TOK.lava, jl.id, "取消後")).error, "target_gone");
  assert.equal((await db.setup.query("select count(*)::int n from public.messages where reply_to_id=$1", [m.id])).rows[0].n, 0);
  // 退室中の AI にはジョブが作られない
  await svc("select public.admin_set_agent_member_state($1,$2,'left')", [f.roomA, f.pClaude]);
  try {
    await settle(f.roomA);
    const m2 = await send(f.authA, f.roomA, "@AI 退室中");
    assert.deepEqual((await jobsOf(m2.id)).map((j) => j.agent_id), [f.pLava]);
  } finally { await svc("select public.admin_set_agent_member_state($1,$2,'active')", [f.roomA, f.pClaude]); }
  // 記録に本文・トークンは無い（列が無い）
  const cols = (await db.setup.query("select column_name from information_schema.columns where table_schema='public' and table_name='agent_events'")).rows.map((r) => r.column_name).sort();
  assert.deepEqual(cols, ["agent_id", "at", "http_status", "id", "job_id", "kind", "room_id"]);
});

test("届ける処理: 届け先のある AI の依頼だけを1回だけ取り出し、ジョブID・AI の名前・会話・返信が必要か、だけを渡す。結果は種類つきで記録し、自動では送り直さない", async () => {
  await settle(f.roomA);
  const m = await send(f.authA, f.roomA, "@AI 届けの確認");
  const claim = (keys) => svc("select * from public.agent_claim_jobs($1, 50)", [keys]).then((r) => r.rows);
  const jc = (await jobsOf(m.id)).find((j) => j.agent_id === f.pClaude);
  assert.ok(jc, "合図つきの投稿で、動いている依頼の無い Claude に依頼ができる");
  const got = (await claim(["claude"])).filter((x) => x.job_id === jc.id);
  assert.equal(got.length, 1);
  assert.deepEqual(Object.keys(got[0]).sort(), ["agent_key", "body", "job_id", "must_reply"], "渡すのはジョブID・AI の名前・会話・返信が必要か、だけ");
  assert.equal(got[0].agent_key, "claude");
  assert.equal(got[0].must_reply, true, "合図つきを含むので返信が必要");
  assert.match(got[0].body, /テストA: @AI 届けの確認$/, "会話の最後が対象の投稿（送った人の名前つき）");
  assert.equal((await claim(["claude"])).filter((x) => x.job_id === jc.id).length, 0, "2回目は取り出されない");
  assert.equal((await jobFor(m.id, f.pLava)).state, "pending", "届け先の無い AI（ここではラバちゃん）には触らない");
  assert.equal((await svc("select public.agent_finish_delivery($1,'delivery_unknown',null) as s", [jc.id])).rows[0].s, "failed");
  assert.equal(await lastEvent(jc.id), "delivery_unknown");
  assert.equal((await claim(["claude"])).filter((x) => x.job_id === jc.id).length, 0, "失敗しても自動では送り直さない");
  // 届かなかったかもしれないが、AI が受け取っていれば返信はできる（1回だけ）
  assert.equal((await reply(TOK.claude, jc.id, "届いていました")).ok, true);
  // 取り消された投稿だけが未読の依頼は、届けずに cancelled（それより前はラバちゃんが読んだことにしておく）
  await settle(f.roomA);
  await db.setup.query("select public.agent_advance_read($1,$2,(select last_seq from public.rooms where id=$1))", [f.roomA, f.pLava]);
  const m2 = await send(f.authB, f.roomA, "@AI 取り消す投稿");
  await asUser(db.setup, { sub: f.authB }, (c) => c.query("select public.retract_message($1,$2)", [f.roomA, m2.id]));
  const j2 = (await jobsOf(m2.id)).find((j) => j.agent_id === f.pLava);
  assert.equal((await claim(["lava"])).filter((x) => x.job_id === j2.id).length, 0, "取り消された投稿は届けない");
  assert.equal((await jobFor(m2.id, f.pLava)).state, "cancelled");
  assert.equal(await lastEvent(j2.id), "job_cancelled_target_gone");
});

test("権限: anon は返信の入口だけ。表は読めず、取り出し・管理の関数も呼べない。ログイン中の人も同じ。直接の INSERT で AI 名義は作れない", async () => {
  for (const role of ["anon", "authenticated"]) {
    for (const t of ["agent_room_settings", "agent_connections", "agent_jobs", "agent_events"]) {
      await assert.rejects(asUser(db.setup, { role, sub: f.authA }, (c) => c.query(`select 1 from public.${t}`)), /permission denied/, `${role} ${t}`);
    }
    for (const sql of ["select public.agent_claim_jobs(array['lava'], 1)", `select public.admin_set_agent_room('${f.roomA}', true)`, `select public.admin_set_agent_enabled('${f.pLava}', true)`, "select public.agent_signal('x')"]) {
      await assert.rejects(asUser(db.setup, { role, sub: f.authA }, (c) => c.query(sql)), /permission denied/, `${role} ${sql}`);
    }
  }
  await assert.rejects(asUser(db.setup, { sub: f.authA }, (c) => c.query("select public.agent_reply('x', null, 'x')")), /permission denied/, "ログイン中の人は返信の入口も呼べない（AI 専用）");
  await assert.rejects(svc("select token_hash from public.agent_connections"), /permission denied/, "管理用キーもトークンのハッシュは読めない");
  await assert.rejects(svc("update public.agent_jobs set state='replied'"), /permission denied/);
  // 管理接続（スーパーユーザー）でも、AI 名義の直接 INSERT はトリガーが拒否する
  await assert.rejects(db.setup.query("insert into public.messages (room_id, sender_id, seq, body, client_message_id) values ($1,$2,9999,'x',gen_random_uuid())", [f.roomA, f.pLava]), /sender must be a human/);
  // AI は Auth にログインできないまま（participants_kind_status は変えていない）
  await assert.rejects(db.setup.query("update public.participants set status='active' where id=$1", [f.pLava]), /participants_kind_status/);
  // トークンの付け替え: 古いトークンは使えなくなる
  const m = await send(f.authA, f.roomA, "@AI トークンの付け替え");
  const jl = await jobFor(m.id, f.pLava);
  const NEW = `minna_agent_${"n".repeat(40)}`;
  await svc("select public.admin_set_agent_token($1,'lava',$2)", [f.pLava, hashHex(NEW)]);
  assert.equal((await reply(TOK.lava, jl.id, "古い")).error, "unauthorized");
  assert.equal((await reply(NEW, jl.id, "新しい")).ok, true);
  TOK.lava = NEW;
  // 人を AI として登録することはできない
  await assert.rejects(svc("select public.admin_set_agent_token($1,'lava',$2)", [f.pA, hashHex("y".repeat(40))]), /not an agent/);
});

test("並行: 返信が部屋のロックを待つ間に元の投稿の取消が先にコミットされたら、返信は保存されず「取消済み」として拒否・記録される（Codex P2）", async () => {
  const m = await send(f.authA, f.roomA, "@AI 取消と返信の競合");
  const jc = await jobFor(m.id, f.pClaude);
  const [holder, retractor, agent] = await Promise.all([db.connect(), db.connect(), db.connect()]);
  try {
    // 1) 別の送信処理が部屋の行をロックしている状態を作る
    await holder.query("begin");
    await holder.query("select 1 from public.rooms where id=$1 for update", [f.roomA]);
    // 2) 送信者が取消を始める（元の投稿の行をロック。まだコミットしない）
    await retractor.query("begin");
    await retractor.query("set local role authenticated");
    await retractor.query("select set_config('request.jwt.claim.sub', $1, true)", [f.authA]);
    await retractor.query("select public.retract_message($1,$2)", [f.roomA, m.id]);
    // 3) AI の返信を始め、ロック待ちに入るまで待つ
    const pid = (await agent.query("select pg_backend_pid() as p")).rows[0].p;
    const pending = reply(TOK.claude, jc.id, "取消と競合する返信", agent);
    for (let i = 0; ; i++) {
      const w = (await db.setup.query("select wait_event_type from pg_stat_activity where pid=$1", [pid])).rows[0]?.wait_event_type;
      if (w === "Lock") break;
      if (i > 200) throw new Error("返信がロック待ちに入らなかった");
      await new Promise((r) => setTimeout(r, 25));
    }
    // 4) 取消が先にコミットされ、その後で部屋のロックが外れる
    await retractor.query("commit");
    await holder.query("commit");
    const r = await pending;
    assert.deepEqual([r.ok, r.error], [false, "target_gone"], JSON.stringify(r));
  } finally {
    for (const c of [holder, retractor]) await c.query("rollback").catch(() => {});
    await Promise.all([holder, retractor, agent].map((c) => c.end()));
  }
  assert.equal((await db.setup.query("select count(*)::int n from public.messages where reply_to_id=$1", [m.id])).rows[0].n, 0, "取消済みの投稿に返信が付いていない");
  assert.equal(await lastEvent(jc.id), "reply_rejected_target_gone");
  assert.notEqual((await jobFor(m.id, f.pClaude)).state, "replied");
});
