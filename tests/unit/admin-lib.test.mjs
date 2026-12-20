// 管理ライブラリの「通信前に止まる」ガード（単体。ネットワーク・DBには触れない）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { FICTIONAL_EMAIL, LOCAL_URL, createAdmin, inviteHuman, logLine } from "../../scripts/admin-lib.mjs";

test("管理用の鍵を使う接続先はローカルだけ（外部のSupabaseには接続しない）", () => {
  for (const ok of ["http://127.0.0.1:54421", "http://localhost:54321", "http://127.0.0.1"]) assert.ok(LOCAL_URL.test(ok), ok);
  for (const bad of ["https://abcdefgh.supabase.co", "http://10.0.0.5:54321", "http://127.0.0.1.evil.example", "http://localhost.evil.com", "", "file:///etc/passwd"]) {
    assert.ok(!LOCAL_URL.test(bad), bad);
    assert.throws(() => createAdmin({ url: bad, serviceKey: "k" }), /ローカル/);
  }
  assert.throws(() => createAdmin({ url: "http://127.0.0.1:54421", serviceKey: "" }), /SERVICE_ROLE_KEY/);
});

test("招待先は架空のアドレスだけ（予約済みドメイン）。実在しうるアドレスは通信の前に拒否する", () => {
  for (const ok of ["a@example.test", "a.b+c@example.com", "x@sub.example.org", "x@foo.invalid", "x@mail.example.net", "x@a.test"]) assert.ok(FICTIONAL_EMAIL.test(ok), ok);
  for (const bad of ["someone@gmail.com", "x@example.com.evil.jp", "x@notexample.com", "x@test.jp", "x@gmail.test.com", "", "no-at-sign", "a@b@example.test"]) assert.ok(!FICTIONAL_EMAIL.test(bad), bad);
});

test("実在しうるメールでの招待は、DBにもAuthにも触れる前に中止される", async () => {
  const touched = [];
  const spy = new Proxy({}, { get: (_t, k) => { touched.push(String(k)); throw new Error("触れてはいけない"); } });
  await assert.rejects(inviteHuman(spy, { roomId: "r", handle: "h", displayName: "n", email: "someone@gmail.com" }), /架空の招待先/);
  assert.deepEqual(touched, []);
});

test("ログ行は 時刻・変更種別・内部ID だけ。空の値は出さない", () => {
  const line = logLine("activated", { invitation: "i-1", participant: "p-1", note: "", skip: undefined });
  assert.match(line, /^\d{4}-\d\d-\d\dT[\d:.]+Z activated invitation=i-1 participant=p-1$/);
});

// フェーズ4B §15.7: 管理コマンド agent-reply-url の中身（lavaReplyLink）。管理接続は代役。
test("lavaReplyLink: ラバちゃん宛てのジョブにだけ、job と key だけの URL を作る（トークン・body は載らない）", async () => {
  const { lavaReplyLink } = await import("../../scripts/admin-lib.mjs");
  const { jobKey } = await import("../../lib/agent-reply-link.ts");
  const TOKEN = `minna_agent_${"u".repeat(40)}`;
  const JOB = "11111111-2222-4333-8444-555555555555";
  const fakeAdmin = (agentKey, job = { id: JOB, agent_id: "p-agent", state: "pending" }) => ({
    from: (table) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: table === "agent_jobs" ? job : { agent_key: agentKey }, error: null }) }) }) }),
  });
  const r = await lavaReplyLink(fakeAdmin("lava"), JOB, "https://example.invalid/some/path?x=1", TOKEN);
  const u = new URL(r.url);
  assert.equal(u.origin + u.pathname, "https://example.invalid/api/agent-reply/lava");
  assert.deepEqual([...u.searchParams.keys()].sort(), ["job", "key"]);
  assert.equal(u.searchParams.get("key"), jobKey(TOKEN, JOB));
  assert.ok(!r.url.includes(TOKEN));
  await assert.rejects(lavaReplyLink(fakeAdmin("claude"), JOB, "https://example.invalid", TOKEN), /ラバちゃん宛てではありません/);
  await assert.rejects(lavaReplyLink(fakeAdmin("lava", null), JOB, "https://example.invalid", TOKEN), /ジョブがありません/);
  await assert.rejects(lavaReplyLink(fakeAdmin("lava"), JOB, "http://example.invalid", TOKEN), /https/);
  await assert.rejects(lavaReplyLink(fakeAdmin("lava"), JOB, "https://example.invalid", "なし"), /トークンがありません/);
  assert.ok((await lavaReplyLink(fakeAdmin("lava"), JOB, "http://localhost:3000", TOKEN)).url.startsWith("http://localhost:3000/"));
});

// 作業票 #17: 部屋の参加のしかた・AI ごとの上限（管理接続は代役）
test("setAgentRoomMode / setAgentLimits: 値の形は DB に送る前に確かめる。上限は指定しなかった値を今のまま残す", async () => {
  const { setAgentRoomMode, setAgentLimits } = await import("../../scripts/admin-lib.mjs");
  const calls = [];
  const fake = {
    rpc: async (fn, args) => { calls.push([fn, args]); return { data: args.p_mode ?? null, error: null }; },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { per_hour: 12, per_day: 50, stale_minutes: 15 }, error: null }) }) }) }),
  };
  await assert.rejects(setAgentRoomMode(fake, "r", "sometimes"), /signal.*all/);
  assert.equal(await setAgentRoomMode(fake, "r", "all"), "all");
  await assert.rejects(setAgentLimits(fake, "gemini", { perHour: 1 }), /lava か claude/);
  await assert.rejects(setAgentLimits(fake, "lava", { perHour: "-1" }), /0 以上の整数/);
  await assert.rejects(setAgentLimits(fake, "lava", { perDay: "1.5" }), /0 以上の整数/);
  assert.deepEqual(await setAgentLimits(fake, "lava", { perHour: "6" }), { agentKey: "lava", perHour: 6, perDay: 50, staleMinutes: 15 });
  assert.deepEqual(calls.at(-1), ["admin_set_agent_limits", { p_agent_key: "lava", p_per_hour: 6, p_per_day: 50, p_stale_minutes: 15 }]);
  assert.deepEqual(calls[0], ["admin_set_agent_room_mode", { p_room_id: "r", p_mode: "all" }]);
});

// 作業票 #17・PR B: 通知の入口を DB から起こす設定（管理接続は代役）
test("setPushHook: https の URL と 32 文字以上の合言葉だけ。--off は両方 null。合言葉は画面に返さない", async () => {
  const { setPushHook } = await import("../../scripts/admin-lib.mjs");
  const calls = [];
  const fake = { rpc: async (fn, args) => { calls.push([fn, args]); return { data: null, error: null }; } };
  const secret = "s".repeat(40);
  await assert.rejects(setPushHook(fake, { url: "http://app.example.test/api/push/hook", secret }), /https/);
  await assert.rejects(setPushHook(fake, { url: "https://app.example.test/api/push/hook", secret: "short" }), /32 文字以上/);
  await assert.rejects(setPushHook(fake, { url: "https://app.example.test/other", secret }), /\/api\/push\/hook/);
  assert.deepEqual(await setPushHook(fake, { url: "https://app.example.test/api/push/hook", secret }), { on: true });
  assert.deepEqual(calls.at(-1), ["admin_set_push_hook", { p_url: "https://app.example.test/api/push/hook", p_secret: secret }]);
  assert.deepEqual(await setPushHook(fake, { off: true }), { on: false });
  assert.deepEqual(calls.at(-1), ["admin_set_push_hook", { p_url: null, p_secret: null }]);
  assert.equal(calls.length, 2, "形の悪い値は DB に送らない");
});
