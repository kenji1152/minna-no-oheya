// フェーズ4B（作業票 #13）を、実Auth(GoTrue)・実PostgREST・実Postgres（隔離ローカル。ホスト版と同じ既定権限）で通す。
// 「AI 本人」の代わりに、このテストが AI 役になる（模擬）。外部のサービス（Anthropic・OpenAI 等）には接続しない。
// 届け先は 127.0.0.1 の使い捨ての受け口。ここで通っても「本人接続」の合格ではない（本人接続未確認）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setAgentEnabled, setAgentRoom, setAgentToken } from "../../scripts/admin-lib.mjs";
import { dispatchOnce, supabaseQueue, targetsFromEnv } from "../../lib/agent-dispatch.ts";
import { adminClient, anonClient, closeAll, invitedActive, makeRoom, signedIn, sql, waitForRealtimePartition } from "./helpers.mjs";

let admin, db, R, other, kenji, k, server, hookUrl;
const tokens = {};
const received = [];
const lava = () => R.ai.find((a) => a.avatar_key === "lava");
const claude = () => R.ai.find((a) => a.avatar_key === "claude");

before(async () => {
  admin = adminClient(); db = await sql();
  await waitForRealtimePartition(db);
  R = await makeRoom(admin, "フェーズ4B 検証部屋");
  other = await makeRoom(admin, "フェーズ4B 有効にしない部屋");
  kenji = await invitedActive(admin, R.room.id, "p4b-kenji");
  // 有効にしない部屋にも同じ人を入れる（招待は部屋ごと）
  const k2 = await invitedActive(admin, other.room.id, "p4b-kenji-other");
  other.person = await signedIn(k2.email, k2.password);
  k = await signedIn(kenji.email, kenji.password);
  for (const [a, key] of [[lava(), "lava"], [claude(), "claude"]]) {
    await setAgentToken(admin, a.id, key, ({ token }) => { tokens[key] = token; });
    await setAgentEnabled(admin, a.id, true);
  }
  await setAgentRoom(admin, R.room.id, true);
  server = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { received.push({ path: req.url, auth: req.headers.authorization, json: JSON.parse(b) }); res.writeHead(202).end(); });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  hookUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server?.close();
  for (const c of [k, other?.person]) { await c?.client.removeAllChannels().catch(() => {}); c?.client.realtime.disconnect(); }
  await closeAll(); await db?.end();
});

const dispatch = () => dispatchOnce({
  targets: targetsFromEnv({ AGENT_LAVA_WEBHOOK_URL: `${hookUrl}/lava`, AGENT_LAVA_WEBHOOK_TOKEN: "hook-l", AGENT_CLAUDE_WEBHOOK_URL: `${hookUrl}/claude` }),
  ...supabaseQueue(admin), fetch,
});
// AI 役: ログインしない anon キーのクライアントから、返信の入口だけを呼ぶ
const aiReply = (token, jobId, body) => anonClient().rpc("agent_reply", { p_token: token, p_job_id: jobId, p_body: body });

test("実PostgREST: 合図つきの投稿1件 → 2人の AI に1回ずつ届き、それぞれのトークンで本人名義の返信が1回ずつ。再送・2回目は増えない", async () => {
  const sent = await k.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "@AI 架空の質問（実PostgREST）" });
  assert.ok(!sent.error, sent.error?.message);
  const s1 = await dispatch();
  assert.equal(s1.claimed, 2); assert.equal(s1.outcomes.delivered, 2);
  assert.equal((await dispatch()).claimed, 0, "同じジョブは2回届けない");
  const byAgent = Object.fromEntries(received.map((r) => [r.json.agent, r]));
  assert.deepEqual(Object.keys(byAgent).sort(), ["claude", "lava"]);
  for (const r of received) {
    assert.deepEqual(Object.keys(r.json).sort(), ["agent", "body", "job_id", "type"], "渡すのはジョブID・AI の名前・本文だけ");
    assert.equal(r.json.body, "@AI 架空の質問（実PostgREST）");
  }
  assert.equal(byAgent.lava.auth, "Bearer hook-l");

  const rl = await aiReply(tokens.lava, byAgent.lava.json.job_id, "ラバちゃん役の架空の返信");
  const rc = await aiReply(tokens.claude, byAgent.claude.json.job_id, "Claude 役の架空の返信");
  assert.ok(!rl.error && rl.data.ok, JSON.stringify(rl)); assert.ok(!rc.error && rc.data.ok, JSON.stringify(rc));
  const dup = await aiReply(tokens.claude, byAgent.claude.json.job_id, "2回目");
  assert.equal(dup.data.duplicate, true);
  // なりすまし: Claude のトークンでラバちゃんのジョブ
  assert.equal((await aiReply(tokens.claude, byAgent.lava.json.job_id, "なりすまし")).data.error, "job_not_found");
  assert.equal((await aiReply("x".repeat(40), byAgent.lava.json.job_id, "偽")).data.error, "unauthorized");

  // 人の画面から: 返信は2件、送信者は AI 本人、返信先は元の投稿
  const { data: rows, error } = await k.client.from("messages").select("id, sender_id, reply_to_id, body").eq("room_id", R.room.id).eq("reply_to_id", sent.data.id);
  assert.ok(!error, error?.message);
  assert.deepEqual(rows.map((r) => r.sender_id).sort(), [lava().id, claude().id].sort());
  const { data: people } = await k.client.from("participants").select("id, kind, display_name").in("id", rows.map((r) => r.sender_id));
  assert.deepEqual(people.map((p) => p.display_name).sort(), ["Claude", "ラバちゃん"]);
});

test("実PostgREST: 合図の無い投稿・有効にしていない部屋では何も届かない。AI の返信からは次が起きない", async () => {
  const before = received.length;
  await k.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "合図なし" });
  const o = await other.person.client.rpc("send_message", { p_room_id: other.room.id, p_client_message_id: randomUUID(), p_body: "@AI 無効な部屋" });
  assert.ok(!o.error, o.error?.message);
  assert.equal((await dispatch()).claimed, 0);
  assert.equal(received.length, before);
  const n = (await db.query("select count(*)::int n from public.agent_jobs where room_id = any($1)", [[R.room.id, other.room.id]])).rows[0].n;
  assert.equal(n, 2, "ジョブは最初の投稿の2件だけ（AI の返信からは作られていない）");
});

test("実PostgREST: anon・ログイン中の人は AI の表を読めず、管理・取り出しの関数も呼べない（ホスト版と同じ既定権限で）", async () => {
  for (const c of [anonClient(), k.client]) {
    for (const t of ["agent_jobs", "agent_events", "agent_connections", "agent_room_settings"]) {
      const r = await c.from(t).select("*").limit(1);
      assert.ok(r.error, `${t} が読めてしまう`);
    }
    for (const [fn, args] of [["agent_claim_jobs", { p_agent_keys: ["lava"], p_limit: 1 }], ["admin_set_agent_room", { p_room_id: R.room.id, p_enabled: true }]]) {
      assert.ok((await c.rpc(fn, args)).error, fn);
    }
  }
  assert.ok((await k.client.rpc("agent_reply", { p_token: tokens.lava, p_job_id: randomUUID(), p_body: "x" })).error, "ログイン中の人は返信の入口を呼べない");
});
