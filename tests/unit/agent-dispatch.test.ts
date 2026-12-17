// フェーズ4B: 届ける処理（lib/agent-dispatch.ts）。外へは送らない（fetch は代役）。本人接続の確認ではない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequest, dispatchOnce, targetsFromEnv, type AgentKey, type Job, type Outcome } from "../../lib/agent-dispatch.ts";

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

test("webhook の形: ジョブID・AI の名前・本文だけ", () => {
  const { url, init } = buildRequest({ kind: "webhook", url: "https://example.com/h", token: "T" }, job("lava", "J2"));
  assert.equal(url, "https://example.com/h");
  assert.deepEqual(JSON.parse(String(init.body)), { type: "minna.agent_job", job_id: "J2", agent: "lava", body: "@AI 架空の質問" });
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
