// フェーズ4B: 届ける処理（lib/agent-dispatch.ts）。外へは送らない（fetch は代役）。本人接続の確認ではない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequest, dispatchOnce, routineText, targetsFromEnv, type AgentKey, type Job, type Outcome } from "../../lib/agent-dispatch.ts";

const job = (k: AgentKey, id = `job-${k}`): Job => ({ job_id: id, agent_key: k, body: "@AI 架空の質問" });
function queue(jobs: Job[]) {
  const claimed: AgentKey[][] = [], finished: [string, Outcome, number | null][] = [];
  return {
    claimed, finished,
    claim: async (keys: AgentKey[]) => { claimed.push(keys); return jobs.filter((j) => keys.includes(j.agent_key)); },
    finish: async (id: string, o: Outcome, s: number | null) => { finished.push([id, o, s]); },
  };
}

test("設定が1つも無ければ、取り出しもせず何もしない", async () => {
  const q = queue([job("lava"), job("claude")]);
  let called = 0;
  const s = await dispatchOnce({ targets: targetsFromEnv({}), ...q, fetch: (async () => { called++; return new Response(null); }) as typeof fetch });
  assert.deepEqual([s.claimed, q.claimed.length, called], [0, 0, 0]);
});

test("届け先の読み取り: Claude はルーティン（ID とトークンの両方）、ラバちゃんは webhook。http の外部 URL は使わない", () => {
  assert.deepEqual(Object.keys(targetsFromEnv({ AGENT_CLAUDE_ROUTINE_ID: "trig_x" })), []);
  assert.equal(targetsFromEnv({ AGENT_CLAUDE_ROUTINE_ID: "trig_x", AGENT_CLAUDE_ROUTINE_TOKEN: "t" }).claude?.kind, "claude_routine");
  assert.equal(targetsFromEnv({ AGENT_LAVA_WEBHOOK_URL: "http://example.com/h" }).lava, undefined);
  assert.equal(targetsFromEnv({ AGENT_LAVA_WEBHOOK_URL: "https://example.com/h" }).lava?.kind, "webhook");
  assert.equal(targetsFromEnv({ AGENT_LAVA_WEBHOOK_URL: "http://127.0.0.1:9/h" }).lava?.kind, "webhook");
});

test("Claude のルーティン起動の形: POST /v1/claude_code/routines/{id}/fire、Bearer、text にジョブIDと本文だけ", () => {
  const { url, init } = buildRequest({ kind: "claude_routine", routineId: "trig_abc", token: "SECRET_VALUE_123" }, job("claude", "J1"));
  assert.equal(url, "https://api.anthropic.com/v1/claude_code/routines/trig_abc/fire");
  const h = init.headers as Record<string, string>;
  assert.equal(h.authorization, "Bearer SECRET_VALUE_123");
  assert.equal(h["anthropic-version"], "2023-06-01");
  const body = JSON.parse(String(init.body));
  assert.deepEqual(Object.keys(body), ["text"]);
  assert.match(body.text, /job_id: J1/);
  assert.match(body.text, /@AI 架空の質問/);
  assert.doesNotMatch(body.text, /SECRET_VALUE_123|https?:\/\//, "鍵・トークンの値・接続先の URL は入れない（返信の設定はルーティン側の環境に置く）");
});

test("webhook の形: ジョブID・AI の名前・会話・返信が必要か、だけ（must_reply が無い古い DB の依頼は「必要」）", () => {
  const { url, init } = buildRequest({ kind: "webhook", url: "https://example.com/h", token: "T" }, job("lava", "J2"));
  assert.equal(url, "https://example.com/h");
  assert.deepEqual(JSON.parse(String(init.body)), { type: "minna.agent_job", job_id: "J2", agent: "lava", body: "@AI 架空の質問", must_reply: true });
  const quiet = buildRequest({ kind: "webhook", url: "https://example.com/h" }, { ...job("lava", "J3"), must_reply: false });
  assert.equal(JSON.parse(String(quiet.init.body)).must_reply, false);
});

test("Claude への文（作業票 #17）: 最初に「読んだ」（agent_read）を呼ぶ。返信が必要なら必ず1回、そうでなければ返すかを Claude が選ぶ。新しい設定の名前は増やさない", () => {
  const must = routineText({ ...job("claude", "J9"), must_reply: true });
  const free = routineText({ ...job("claude", "J9"), must_reply: false });
  for (const t of [must, free]) {
    assert.match(t, /agent_read/);
    assert.match(t, /job_id: J9/);
    assert.ok(t.indexOf("agent_read") < t.indexOf("2. "), "読んだ → 返信の順");
    const names = [...new Set(t.match(/AGENT_[A-Z_]+/g))].sort();
    assert.deepEqual(names, ["AGENT_REPLY_ANON_KEY", "AGENT_REPLY_TOKEN", "AGENT_REPLY_URL"], "ルーティンの環境の設定は今の3つだけ");
    assert.doesNotMatch(t, /https?:\/\//);
  }
  assert.match(must, /must_reply: true/);
  assert.match(must, /必須/);
  assert.match(free, /must_reply: false/);
  assert.match(free, /返信しないときは、読んだだけで終わり/);
  assert.equal(routineText(job("claude")).includes("must_reply: true"), true, "must_reply の無い依頼は返信が必要として扱う");
});

test("結果の種類: 2xx は delivered、それ以外は delivery_failed_http（状態番号つき）、つながらない・時間切れは別の種類。設定のある AI だけ取り出す", async () => {
  const targets = targetsFromEnv({ AGENT_CLAUDE_WEBHOOK_URL: "https://example.com/c", AGENT_LAVA_WEBHOOK_URL: "https://example.com/l" });
  const cases: [(() => Promise<Response>), Outcome, number | null][] = [
    [async () => new Response("ok", { status: 202 }), "delivered", 202],
    [async () => new Response("no", { status: 429 }), "delivery_failed_http", 429],
    [async () => { throw new TypeError("fetch failed"); }, "delivery_failed_network", null],
    [async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }, "delivery_unknown", null],
  ];
  for (const [impl, outcome, status] of cases) {
    const q = queue([job("claude")]);
    const s = await dispatchOnce({ targets, ...q, fetch: impl as unknown as typeof fetch });
    assert.deepEqual(q.finished, [["job-claude", outcome, status]]);
    assert.equal(s.outcomes[outcome], 1);
  }
  const q = queue([job("lava"), job("claude")]);
  await dispatchOnce({ targets: targetsFromEnv({ AGENT_LAVA_WEBHOOK_URL: "https://example.com/l" }), ...q, fetch: (async () => new Response(null, { status: 200 })) as typeof fetch });
  assert.deepEqual(q.claimed, [["lava"]]);
});

// ---------------------------------------------------------------- ラバちゃんへのメール（Apps Script・§15.8）
import { APPS_SCRIPT_EXEC, TIMEOUT_MS, lavaMailFromEnv, replyOrigin } from "../../lib/agent-dispatch.ts";
import { jobKey } from "../../lib/agent-reply-link.ts";

const EXEC = "https://script.google.com/macros/s/AKfycbFICTIONAL_deploy_id-123/exec";
const ECHO = "https://script.googleusercontent.com/macros/echo?user_content_key=FICTIONAL&lib=x";
const MAIL_SECRET = "MAIL_SECRET_VALUE_" + "m".repeat(16);
const REPLY_TOKEN = "minna_agent_" + "R".repeat(40);
const LAVA_JOB = "11111111-2222-4333-8444-555555555555";
const mailEnv = (over: Record<string, string | undefined> = {}) => ({
  AGENT_LAVA_MAIL_URL: EXEC, AGENT_LAVA_MAIL_TOKEN: MAIL_SECRET, AGENT_LAVA_REPLY_BASE_URL: "https://room.example.invalid", AGENT_LAVA_REPLY_TOKEN: REPLY_TOKEN, ...over,
});
const lavaJob = (id = LAVA_JOB): Job => ({ job_id: id, agent_key: "lava", body: "@AI 架空の質問" });

type Call = { url: string; init: RequestInit };
function fakeFetch(handler: (url: string, init: RequestInit, n: number) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return handler(url, init, calls.length); }) as unknown as typeof fetch;
  return { calls, f };
}
const redirectTo = (loc: string) => new Response(null, { status: 302, headers: { location: loc } });
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

test("メールの設定: 4つ揃ったときだけ lava_mail。1つでも未設定・「なし」・形が違えばラバちゃんは「設定なし」（ジョブを取り出さない）", async () => {
  assert.equal(targetsFromEnv(mailEnv()).lava?.kind, "lava_mail");
  const bad: Record<string, string | undefined>[] = [
    { AGENT_LAVA_MAIL_URL: undefined }, { AGENT_LAVA_MAIL_URL: "なし" },
    { AGENT_LAVA_MAIL_URL: "https://script.google.com/macros/s/AKfycbFICTIONAL/dev" },
    { AGENT_LAVA_MAIL_URL: "https://example.invalid/macros/s/AKfycbFICTIONAL/exec" },
    { AGENT_LAVA_MAIL_URL: "http://script.google.com/macros/s/AKfycbFICTIONAL/exec" },
    { AGENT_LAVA_MAIL_URL: EXEC + "?x=1" },
    { AGENT_LAVA_MAIL_TOKEN: undefined }, { AGENT_LAVA_MAIL_TOKEN: "なし" }, { AGENT_LAVA_MAIL_TOKEN: "short" },
    { AGENT_LAVA_REPLY_BASE_URL: undefined }, { AGENT_LAVA_REPLY_BASE_URL: "なし" }, { AGENT_LAVA_REPLY_BASE_URL: "http://room.example.invalid" },
    { AGENT_LAVA_REPLY_BASE_URL: "https://room.example.invalid/sub" }, { AGENT_LAVA_REPLY_BASE_URL: "https://room.example.invalid/?x=1" },
    { AGENT_LAVA_REPLY_TOKEN: undefined }, { AGENT_LAVA_REPLY_TOKEN: "なし" },
  ];
  for (const over of bad) {
    assert.equal(targetsFromEnv(mailEnv(over)).lava, undefined, JSON.stringify(over));
    const q = queue([lavaJob()]);
    const { calls, f } = fakeFetch(() => json({ ok: true }));
    const s = await dispatchOnce({ targets: targetsFromEnv(mailEnv(over)), ...q, fetch: f });
    assert.deepEqual([s.claimed, q.claimed.length, calls.length], [0, 0, 0], JSON.stringify(over));
  }
  assert.equal(replyOrigin("https://room.example.invalid/"), "https://room.example.invalid");
  assert.equal(replyOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.ok(APPS_SCRIPT_EXEC.test(EXEC));
  assert.ok(lavaMailFromEnv(mailEnv()));
});

test("メールの形: Apps Script へ POST。本文は 合言葉・job_id・会話・返信文なしの専用 URL・返信が必要か だけ。返信用トークンは渡さない", () => {
  const t = targetsFromEnv(mailEnv()).lava!;
  const { url, init } = buildRequest(t, lavaJob());
  assert.equal(url, EXEC);
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { "content-type": "application/json" }, "合言葉はヘッダーに入れない（Apps Script は読めない）");
  const body = JSON.parse(String(init.body));
  assert.deepEqual(Object.keys(body).sort(), ["body", "job_id", "must_reply", "reply_url", "secret"]);
  assert.equal(body.must_reply, true, "返信が必要な依頼には「読んだだけ」の URL を付けない");
  assert.equal(body.secret, MAIL_SECRET);
  assert.equal(body.job_id, LAVA_JOB);
  assert.equal(body.body, "@AI 架空の質問");
  assert.equal(body.reply_url, `https://room.example.invalid/api/agent-reply/lava?job=${LAVA_JOB}&key=${jobKey(REPLY_TOKEN, LAVA_JOB)}`);
  assert.ok(!String(init.body).includes(REPLY_TOKEN), "返信用トークンは渡さない");
  assert.ok(!url.includes(MAIL_SECRET), "合言葉は URL に載せない");
  // 返信が要らない依頼: 「読んだだけ」の URL（専用 URL ＋ &done=。値は空のまま。ラバちゃんが 1 を足す）
  const quiet = JSON.parse(String(buildRequest(t, { ...lavaJob(), must_reply: false }).init.body));
  assert.deepEqual(Object.keys(quiet).sort(), ["body", "job_id", "must_reply", "read_url", "reply_url", "secret"]);
  assert.equal(quiet.must_reply, false);
  assert.equal(quiet.read_url, `${quiet.reply_url}&done=`);
  assert.ok(!String(buildRequest(t, { ...lavaJob(), must_reply: false }).init.body).includes(REPLY_TOKEN));
});

test("302 を追い、最後の JSON が ok:true のときだけ delivered。転送先へは GET で、合言葉・本文を送り直さない", async () => {
  const q = queue([lavaJob()]);
  const { calls, f } = fakeFetch((url) => (url === EXEC ? redirectTo(ECHO) : json({ ok: true })));
  const s = await dispatchOnce({ targets: targetsFromEnv(mailEnv()), ...q, fetch: f });
  assert.deepEqual(q.finished, [[LAVA_JOB, "delivered", 200]]);
  assert.equal(s.outcomes.delivered, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[1].url, ECHO);
  assert.equal(calls[1].init.method, "GET");
  assert.equal(calls[1].init.body, undefined);
  assert.ok(!JSON.stringify(calls[1].init).includes(MAIL_SECRET));
  // ok:true, duplicate:true（Apps Script が既に送った）も delivered
  const q2 = queue([lavaJob()]);
  await dispatchOnce({ targets: targetsFromEnv(mailEnv()), ...q2, fetch: fakeFetch((url) => (url === EXEC ? redirectTo(ECHO) : json({ ok: true, duplicate: true }))).f });
  assert.deepEqual(q2.finished, [[LAVA_JOB, "delivered", 200]]);
});

test("それ以外の応答は失敗（delivery_failed_http）: ok:false・HTML のエラー画面・4xx/5xx・許していない転送先・転送の繰り返し", async () => {
  const cases: [string, (url: string, init: RequestInit, n: number) => Response, number][] = [
    ["ok:false", (u) => (u === EXEC ? redirectTo(ECHO) : json({ ok: false, error: "unauthorized" })), 200],
    ["HTML", (u) => (u === EXEC ? redirectTo(ECHO) : new Response("<html>Google Drive エラー</html>", { status: 200, headers: { "content-type": "text/html" } })), 200],
    ["JSON だが ok が文字列", (u) => (u === EXEC ? redirectTo(ECHO) : json({ ok: "true" })), 200],
    ["500", (u) => (u === EXEC ? redirectTo(ECHO) : json({ ok: true }, 500)), 500],
    ["POST が 404", () => new Response("not found", { status: 404 }), 404],
    ["POST が直接 200 の HTML", () => new Response("<html>", { status: 200 }), 200],
    ["別のホストへの転送", () => redirectTo("https://evil.example.invalid/x"), 302],
    ["http への転送", () => redirectTo("http://script.googleusercontent.com/x"), 302],
    ["location なし", () => new Response(null, { status: 302 }), 302],
    ["転送の繰り返し", () => redirectTo(ECHO), 302],
  ];
  for (const [name, h, status] of cases) {
    const q = queue([lavaJob()]);
    const { calls, f } = fakeFetch(h);
    await dispatchOnce({ targets: targetsFromEnv(mailEnv()), ...q, fetch: f });
    assert.deepEqual(q.finished, [[LAVA_JOB, "delivery_failed_http", status]], name);
    assert.ok(calls.length <= 4, `${name}: 転送は3回まで`);
    assert.ok(calls.slice(1).every((c) => new URL(c.url).hostname.endsWith("google.com") || new URL(c.url).hostname.endsWith("googleusercontent.com")), `${name}: Google 以外へは行かない`);
  }
});

test("時間切れ・切断: POST が届く前なら network/unknown、POST が受け付けられた後（転送の途中）は「届いたか不明」。自動で送り直さない", async () => {
  const timeout = () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); };
  const cases: [string, (url: string) => Response, Outcome][] = [
    ["POST がつながらない", () => { throw new TypeError("fetch failed"); }, "delivery_failed_network"],
    ["POST が時間切れ", timeout, "delivery_unknown"],
    ["転送先が時間切れ", (u) => (u === EXEC ? redirectTo(ECHO) : timeout()), "delivery_unknown"],
    ["転送先がつながらない", (u) => { if (u === EXEC) return redirectTo(ECHO); throw new TypeError("fetch failed"); }, "delivery_unknown"],
  ];
  for (const [name, h, outcome] of cases) {
    const q = queue([lavaJob()]);
    const { calls, f } = fakeFetch(h);
    await dispatchOnce({ targets: targetsFromEnv(mailEnv()), ...q, fetch: f });
    assert.deepEqual(q.finished, [[LAVA_JOB, outcome, null]], name);
    assert.equal(calls.filter((c) => c.url === EXEC).length, 1, `${name}: POST は1回だけ`);
  }
  assert.ok(TIMEOUT_MS.lava_mail <= 20_000 && TIMEOUT_MS.default <= 10_000);
});

test("本当に待たせる時間切れ: 応答しない Apps Script は上限で打ち切って「届いたか不明」", async () => {
  const q = queue([lavaJob()]);
  const hang = ((_u: string, init: RequestInit) => new Promise<Response>((_r, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
  const t0 = Date.now();
  const keepAlive = setInterval(() => {}, 1000); // AbortSignal.timeout のタイマーはプロセスを生かしておかないので、テストの間だけ生かす
  try { await dispatchOnce({ targets: targetsFromEnv(mailEnv()), ...q, fetch: hang, timeoutMs: 50 }); } finally { clearInterval(keepAlive); }
  assert.deepEqual(q.finished, [[LAVA_JOB, "delivery_unknown", null]]);
  assert.ok(Date.now() - t0 < 2000);
});

test("並行: Claude とラバちゃんへ同時に届ける。片方の遅れ・失敗が、もう片方を待たせたり止めたりしない", async () => {
  const targets = { ...targetsFromEnv(mailEnv()), ...targetsFromEnv({ AGENT_CLAUDE_ROUTINE_ID: "trig_x", AGENT_CLAUDE_ROUTINE_TOKEN: "SECRET_VALUE_123" }) };
  const order: string[] = [];
  // ラバちゃん（Apps Script）は遅い。Claude はすぐ返る
  const slow = fakeFetch(async (url) => {
    if (url.startsWith("https://api.anthropic.com")) { order.push("claude"); return new Response(null, { status: 200 }); }
    await new Promise((r) => setTimeout(r, 200));
    order.push("lava");
    return url === EXEC ? redirectTo(ECHO) : json({ ok: true });
  });
  const q = queue([lavaJob(), job("claude")]);
  const finishedAt: Record<string, number> = {};
  const t0 = Date.now();
  await dispatchOnce({ targets, claim: q.claim, finish: async (id, o, s) => { finishedAt[id] = Date.now() - t0; await q.finish(id, o, s); }, fetch: slow.f });
  assert.equal(order[0], "claude", "Claude はラバちゃんを待たない");
  assert.ok(finishedAt["job-claude"] < finishedAt[LAVA_JOB], JSON.stringify(finishedAt));
  assert.ok(Date.now() - t0 < 600, "直列なら 400ms 以上");
  assert.deepEqual(q.finished.map((x) => x[1]).sort(), ["delivered", "delivered"]);

  // ラバちゃんが失敗しても Claude は届く（逆も）
  const q2 = queue([lavaJob(), job("claude")]);
  await dispatchOnce({ targets, ...q2, fetch: fakeFetch((url) => { if (url === EXEC) throw new TypeError("fetch failed"); return new Response(null, { status: 200 }); }).f });
  assert.deepEqual(Object.fromEntries(q2.finished.map(([id, o]) => [id, o])), { [LAVA_JOB]: "delivery_failed_network", "job-claude": "delivered" });
  const q3 = queue([lavaJob(), job("claude")]);
  await dispatchOnce({ targets, ...q3, fetch: fakeFetch((url) => { if (url.startsWith("https://api.anthropic.com")) return new Response(null, { status: 500 }); return url === EXEC ? redirectTo(ECHO) : json({ ok: true }); }).f });
  assert.deepEqual(Object.fromEntries(q3.finished.map(([id, o]) => [id, o])), { [LAVA_JOB]: "delivered", "job-claude": "delivery_failed_http" });

  // 記録の失敗も、もう片方の記録を止めない（全部終えてから知らせる）
  const q4 = queue([lavaJob(), job("claude")]);
  await assert.rejects(dispatchOnce({ targets, claim: q4.claim, finish: async (id, o, s) => { if (id === LAVA_JOB) throw new Error("記録の失敗"); await q4.finish(id, o, s); }, fetch: fakeFetch((url) => (url === EXEC ? redirectTo(ECHO) : new Response(JSON.stringify({ ok: true }), { status: 200 }))).f }), /記録の失敗/);
  assert.deepEqual(q4.finished.map((x) => x[0]), ["job-claude"]);
});

test("Claude のルーティン・webhook は今までどおり転送を追わない（redirect: manual・3xx は失敗）", async () => {
  const q = queue([job("claude")]);
  const { calls, f } = fakeFetch(() => redirectTo(ECHO));
  await dispatchOnce({ targets: targetsFromEnv({ AGENT_CLAUDE_ROUTINE_ID: "trig_x", AGENT_CLAUDE_ROUTINE_TOKEN: "t" }), ...q, fetch: f });
  assert.deepEqual(q.finished, [["job-claude", "delivery_failed_http", 302]]);
  assert.equal(calls.length, 1); assert.equal(calls[0].init.redirect, "manual");
  const q2 = queue([job("lava")]);
  const w = fakeFetch(() => redirectTo(ECHO));
  await dispatchOnce({ targets: targetsFromEnv({ AGENT_LAVA_WEBHOOK_URL: "https://example.com/l" }), ...q2, fetch: w.f });
  assert.deepEqual([q2.finished[0][1], w.calls.length], ["delivery_failed_http", 1]);
});

test("二重に届けない: 取り出したジョブごとに POST は1回、結果の記録も1回。結果の要約に鍵・トークン・URL は出ない", async () => {
  const q = queue([lavaJob(), lavaJob("22222222-2222-4333-8444-555555555555")]);
  const { calls, f } = fakeFetch((url) => (url === EXEC ? redirectTo(ECHO) : json({ ok: true })));
  const s = await dispatchOnce({ targets: targetsFromEnv(mailEnv()), ...q, fetch: f });
  const posts = calls.filter((c) => c.init.method === "POST").map((c) => JSON.parse(String(c.init.body)).job_id).sort();
  assert.deepEqual(posts, [LAVA_JOB, "22222222-2222-4333-8444-555555555555"]);
  assert.equal(q.finished.length, 2);
  assert.deepEqual(q.claimed, [["lava"]]);
  const text = JSON.stringify(s);
  for (const secret of [MAIL_SECRET, REPLY_TOKEN, EXEC, "room.example.invalid"]) assert.ok(!text.includes(secret), secret);
});
