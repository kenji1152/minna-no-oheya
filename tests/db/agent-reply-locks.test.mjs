// フェーズ4B（Codex P2・9eece3a への指摘）: agent_reply が部屋の行のロックを待つ間に、
// 部屋の AI 返信の停止・AI 自体の停止・AI の退室がコミットされたら、返信は保存されない（停止後に書き込まれない）。
// あわせて、返信の保存までは停止・所属の状態が保たれる（返信中の停止は、返信のコミットを待つ）こと、
// send_message・retract_message・管理関数と同時に動かしてもデッドロックしないことを確かめる。
// DB は2通り: 最初から全部のマイグレーションを流したもの／0004 まで流したあとで 0005 以降だけを足したもの（実クラウドの更新と同じ）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

const TOK = { lava: `minna_agent_${"l".repeat(40)}`, claude: `minna_agent_${"c".repeat(40)}` };
const hashHex = (t) => `\\x${createHash("sha256").update(t, "utf8").digest("hex")}`;
const MIG = new URL("../../supabase/migrations/", import.meta.url);
const after0004 = readdirSync(MIG).filter((f) => f.endsWith(".sql") && f.slice(0, 14) > "20261217000004").sort();

const dbs = {};
before(async () => {
  dbs.full = await createTestDb();
  // 実クラウドと同じ順: 0004 まで適用済みの DB（ジョブも返信もある）に、あとから 0005 以降だけを足す
  dbs.upgrade = await createTestDb({ migrateThrough: "20261217000004" });
  for (const [name, db] of Object.entries(dbs)) {
    const f = await seedFixture(db);
    db.f = f;
    const svc = (sql, p) => asUser(db.setup, { role: "service_role" }, (c) => c.query(sql, p));
    await svc("select public.admin_set_agent_token($1,'lava',$2)", [f.pLava, hashHex(TOK.lava)]);
    await svc("select public.admin_set_agent_token($1,'claude',$2)", [f.pClaude, hashHex(TOK.claude)]);
    await svc("select public.admin_set_agent_enabled($1,true)", [f.pLava]);
    await svc("select public.admin_set_agent_enabled($1,true)", [f.pClaude]);
    await svc("select public.admin_set_agent_room($1,true)", [f.roomA]);
    if (name === "upgrade") {
      // 適用前にできたジョブ・返信が、適用後もそのまま扱えることも見る
      const m = await send(db, "@AI 0005 の適用前");
      const j = await jobFor(db, m.id, f.pLava);
      assert.equal((await reply(db, TOK.lava, j.id, "適用前の返信")).ok, true);
      db.preJob = { messageId: m.id, claude: (await jobFor(db, m.id, f.pClaude)).id, lava: j.id };
      for (const file of after0004) await db.setup.query(readFileSync(new URL(file, MIG), "utf8"));
    }
  }
});
after(async () => { for (const db of Object.values(dbs)) await db?.drop(); });

const svcOn = (db, client, sql, p) => asUser(client, { role: "service_role" }, (c) => c.query(sql, p));
function send(db, body, client = db.setup) {
  return asUser(client, { sub: db.f.authA }, (c) => c.query("select * from public.send_message($1,$2,$3,null)", [db.f.roomA, randomUUID(), body]).then((r) => r.rows[0]));
}
const reply = (db, token, job, body, client = db.setup) =>
  asUser(client, { role: "anon" }, (c) => c.query("select public.agent_reply($1,$2,$3) as r", [token, job, body]).then((r) => r.rows[0].r));
const jobFor = async (db, messageId, agent) => (await db.setup.query("select * from public.agent_jobs where message_id=$1 and agent_id=$2", [messageId, agent])).rows[0];
const replyCount = async (db, messageId) => (await db.setup.query("select count(*)::int n from public.messages where reply_to_id=$1", [messageId])).rows[0].n;
const lastEvent = async (db, job) => (await db.setup.query("select kind from public.agent_events where job_id=$1 order by id desc limit 1", [job])).rows[0]?.kind;
async function waitForLock(db, pid, what) {
  for (let i = 0; ; i++) {
    const w = (await db.setup.query("select wait_event_type from pg_stat_activity where pid=$1", [pid])).rows[0]?.wait_event_type;
    if (w === "Lock") return;
    if (i > 200) throw new Error(`${what} がロック待ちに入らなかった`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

// 止める操作と、元に戻す操作
const STOPS = {
  room: { stop: (f) => ["select public.admin_set_agent_room($1,false)", [f.roomA]], undo: (f) => ["select public.admin_set_agent_room($1,true)", [f.roomA]], error: "room_disabled" },
  agent: { stop: (f) => ["select public.admin_set_agent_enabled($1,false)", [f.pClaude]], undo: (f) => ["select public.admin_set_agent_enabled($1,true)", [f.pClaude]], error: "agent_disabled" },
  member: { stop: (f) => ["select public.admin_set_agent_member_state($1,$2,'left')", [f.roomA, f.pClaude]], undo: (f) => ["select public.admin_set_agent_member_state($1,$2,'active')", [f.roomA, f.pClaude]], error: "not_member" },
};

for (const dbName of ["full", "upgrade"]) {
  for (const [kind, op] of Object.entries(STOPS)) {
    test(`[${dbName}] 返信が部屋のロックを待つ間に「${kind}」の停止がコミットされたら、返信は保存されず ${op.error} で拒否・記録される`, async () => {
      const db = dbs[dbName], f = db.f;
      const m = await send(db, `@AI 停止(${kind})と返信の競合`);
      const job = await jobFor(db, m.id, f.pClaude);
      const [holder, agent, adm] = await Promise.all([db.connect(), db.connect(), db.connect()]);
      try {
        // 1) 別の送信処理が部屋の行をロックしている
        await holder.query("begin");
        await holder.query("select 1 from public.rooms where id=$1 for update", [f.roomA]);
        // 2) AI の返信が始まり、状態の確認を通ってロック待ちに入る
        const pid = (await agent.query("select pg_backend_pid() as p")).rows[0].p;
        const pending = reply(db, TOK.claude, job.id, "停止と競合する返信", agent);
        await waitForLock(db, pid, "返信");
        // 3) 管理者が停止する（コミットまで終える）
        const admPid = (await adm.query("select pg_backend_pid() as p")).rows[0].p;
        const stopping = svcOn(db, adm, ...op.stop(f));
        // 停止がロックを待つ設計なら、ここで待ちに入る（そのときは停止より先に返信が保存されてよい）
        const stoppedFirst = await Promise.race([stopping.then(() => true), new Promise((r) => setTimeout(() => r(false), 500))]);
        assert.equal(stoppedFirst, true, "停止は部屋のロックを待たずにコミットできる（返信の待ちと関係ない）");
        // 4) 部屋のロックが外れる
        await holder.query("commit");
        const r = await pending;
        assert.deepEqual([r.ok, r.error], [false, op.error], JSON.stringify(r));
        void admPid;
      } finally {
        await holder.query("rollback").catch(() => {});
        await Promise.all([holder, agent, adm].map((c) => c.end()));
        await svcOn(db, db.setup, ...op.undo(f));
      }
      assert.equal(await replyCount(db, m.id), 0, "停止後に返信が保存されていない");
      assert.equal(await lastEvent(db, job.id), `reply_rejected_${op.error}`);
      assert.notEqual((await jobFor(db, m.id, f.pClaude)).state, "replied");
    });

    test(`[${dbName}] 返信の保存（コミット）までは「${kind}」の状態が保たれる: 返信中の停止は返信のコミットを待ち、返信は1件だけ残る`, async () => {
      const db = dbs[dbName], f = db.f;
      const m = await send(db, `@AI 返信中の停止(${kind})`);
      const job = await jobFor(db, m.id, f.pClaude);
      const [agent, adm] = await Promise.all([db.connect(), db.connect()]);
      try {
        await agent.query("begin");
        await agent.query("set local role anon");
        const r = (await agent.query("select public.agent_reply($1,$2,$3) as r", [TOK.claude, job.id, "先に保存する返信"])).rows[0].r;
        assert.equal(r.ok, true, JSON.stringify(r));
        const admPid = (await adm.query("select pg_backend_pid() as p")).rows[0].p;
        let done = false;
        const stopping = svcOn(db, adm, ...op.stop(f)).then(() => { done = true; });
        await waitForLock(db, admPid, "停止");
        assert.equal(done, false, "返信のコミット前に停止がコミットされていない");
        await agent.query("commit");
        await stopping;
      } finally {
        await agent.query("rollback").catch(() => {});
        await Promise.all([agent, adm].map((c) => c.end()));
        await svcOn(db, db.setup, ...op.undo(f));
      }
      assert.equal(await replyCount(db, m.id), 1);
      assert.equal((await jobFor(db, m.id, f.pClaude)).state, "replied");
    });
  }

  test(`[${dbName}] デッドロックしない: 送信・取消・返信・3つの管理操作を同時に繰り返しても、デッドロック（40P01）が起きない`, async () => {
    const db = dbs[dbName], f = db.f;
    const msgs = [];
    for (let i = 0; i < 12; i++) msgs.push(await send(db, `@AI 同時実行 ${i}`));
    const jobs = await Promise.all(msgs.map((m) => jobFor(db, m.id, f.pClaude)));
    const lavaJobs = await Promise.all(msgs.map((m) => jobFor(db, m.id, f.pLava)));
    // 1つの接続は同時に1つのトランザクションしか持てないので、操作の種類ごとに接続を分け、各接続の中では順番に、接続どうしは同時に動かす。
    const lanes = [
      (i) => reply(db, TOK.claude, jobs[i].id, `返信${i}`, lanesC[0]),
      (i) => reply(db, TOK.lava, lavaJobs[i].id, `返信L${i}`, lanesC[1]),
      (i) => (i % 3 === 0 ? asUser(lanesC[2], { sub: f.authA }, (x) => x.query("select public.retract_message($1,$2)", [f.roomA, msgs[i].id])) : null),
      (i) => send(db, `同時の投稿 ${i}`, lanesC[3]),
      (i) => send(db, `@AI 同時の合図 ${i}`, lanesC[4]),
      (i) => svcOn(db, lanesC[5], "select public.admin_set_agent_room($1,$2)", [f.roomA, i % 2 === 0]),
      (i) => svcOn(db, lanesC[6], "select public.admin_set_agent_enabled($1,$2)", [f.pClaude, i % 2 === 1]),
      (i) => svcOn(db, lanesC[7], "select public.admin_set_agent_member_state($1,$2,$3)", [f.roomA, f.pLava, i % 2 === 0 ? "left" : "active"]),
    ];
    const lanesC = await Promise.all(lanes.map(() => db.connect()));
    const errors = [];
    try {
      await Promise.all(lanes.map(async (run) => {
        for (let i = 0; i < msgs.length; i++) { try { await run(i); } catch (e) { errors.push(e); } }
      }));
    } finally {
      await Promise.all(lanesC.map((c) => c.end()));
      await svcOn(db, db.setup, "select public.admin_set_agent_room($1,true)", [f.roomA]);
      await svcOn(db, db.setup, "select public.admin_set_agent_enabled($1,true)", [f.pClaude]);
      await svcOn(db, db.setup, "select public.admin_set_agent_member_state($1,$2,'active')", [f.roomA, f.pLava]);
    }
    assert.deepEqual(errors.map((e) => `${e.code} ${e.message}`), [], "エラーなし（デッドロックを含む）");
    for (const m of msgs) assert.ok((await replyCount(db, m.id)) <= 2, "返信は AI ごとに1件まで");
  });
}

test("権限は 0005 の前後で変わらない: anon が実行できるのは agent_reply だけ（全部流した DB と、0004 のあとに足した DB で同じ）", async () => {
  const fns = ["public.agent_reply(text,uuid,text)", "public.agent_claim_jobs(text[],integer)", "public.agent_finish_delivery(uuid,text,integer)",
    "public.admin_set_agent_room(uuid,boolean)", "public.admin_set_agent_token(uuid,text,bytea)", "public.admin_set_agent_enabled(uuid,boolean)", "public.admin_set_agent_member_state(uuid,uuid,text)"];
  const snapshot = async (db) => {
    const out = {};
    for (const fn of fns) for (const role of ["anon", "authenticated", "service_role", "public"]) {
      out[`${fn} ${role}`] = role === "public"
        ? (await db.setup.query("select coalesce(array_to_string(proacl, ','), '') ~ '(^|,)=X/' as v from pg_proc where oid = $1::regprocedure", [fn])).rows[0].v
        : (await db.setup.query("select has_function_privilege($1, $2, 'execute') as v", [role, fn])).rows[0].v;
    }
    out.definer = (await db.setup.query("select prosecdef as v from pg_proc where oid = 'public.agent_reply(text,uuid,text)'::regprocedure")).rows[0].v;
    return out;
  };
  const full = await snapshot(dbs.full), up = await snapshot(dbs.upgrade);
  assert.deepEqual(up, full);
  assert.equal(full["public.agent_reply(text,uuid,text) anon"], true);
  assert.equal(full["public.agent_reply(text,uuid,text) authenticated"], false);
  assert.equal(full["public.agent_reply(text,uuid,text) public"], false, "PUBLIC の既定の実行権限は無い");
  for (const fn of fns.slice(1)) assert.equal(full[`${fn} anon`], false, fn);
  assert.equal(full.definer, true);
});

test("[upgrade] 0005 の適用前にできた返信済みのジョブは、適用後も「すでに返信済み」。未返信のジョブには適用後に返信できる", async () => {
  const db = dbs.upgrade;
  const again = await reply(db, TOK.lava, db.preJob.lava, "2回目");
  assert.deepEqual([again.ok, again.duplicate], [true, true]);
  const r = await reply(db, TOK.claude, db.preJob.claude, "適用後の返信");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await replyCount(db, db.preJob.messageId), 2);
});
