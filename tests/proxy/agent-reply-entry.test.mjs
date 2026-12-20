// フェーズ4B: ラバちゃん用の返信の入口（GET・docs/design.md §15.7）を、組み上がったアプリ（next build → next start）で確かめる。
//  - 認証ゲート（proxy.ts）が外れるのは /api/agent-reply/lava ちょうどだけ。ほかのパス（似たパスを含む）は今までどおり /login へ。
//  - ヘッダ（no-store・noindex・no-referrer）。next.config.ts の全体のヘッダに上書きされていないこと。
//  - 書き込みは anon キーで agent_reply を1回呼ぶだけ（service_role は渡していない）。body が空なら呼ばない。
//  - AGENT_LAVA_REPLY_TOKEN が無い・「なし」なら 404。
// 外部には接続しない: Supabase の代わりに、このテストの中のローカルの受け口（agent_reply の代役）を使う。ブラウザは使わない。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { buildIsolated, cleanup, freePort, prepareIsolatedApp, startIsolated } from "./isolated-app.mjs";
import { jobKey } from "../../lib/agent-reply-link.ts";

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const TOKEN = `minna_agent_${"e".repeat(40)}`;
const ANON = "fictional-anon-key-for-test";
const JOB = "11111111-2222-4333-8444-555555555555";
let appDir, fakeDb, base, baseClosed, procs = [];
const calls = [];
const replied = new Set();

before(async () => {
  // agent_reply の代役: 1ジョブ1回。届いたヘッダ・引数を記録する。
  fakeDb = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const args = raw ? JSON.parse(raw) : {};
      calls.push({ method: req.method, path: req.url, apikey: req.headers.apikey, auth: req.headers.authorization, args });
      res.setHeader("content-type", "application/json");
      if (req.url !== "/rest/v1/rpc/agent_reply") { res.statusCode = 404; return res.end("{}"); }
      if (args.p_token !== TOKEN) return res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      if (replied.has(args.p_job_id)) return res.end(JSON.stringify({ ok: true, duplicate: true, message_id: "m1" }));
      replied.add(args.p_job_id);
      res.end(JSON.stringify({ ok: true, message_id: "m1" }));
    });
  });
  await new Promise((r) => fakeDb.listen(0, "127.0.0.1", r));
  const supa = { NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${fakeDb.address().port}`, NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON };
  appDir = prepareIsolatedApp(SRC);
  await buildIsolated(appDir, SRC, supa);
  const p1 = await freePort();
  procs.push((await startIsolated(appDir, SRC, p1, { ...supa, AGENT_LAVA_REPLY_TOKEN: TOKEN })).proc);
  base = `http://127.0.0.1:${p1}`;
  const p2 = await freePort();
  procs.push((await startIsolated(appDir, SRC, p2, { ...supa, AGENT_LAVA_REPLY_TOKEN: "なし" })).proc);
  baseClosed = `http://127.0.0.1:${p2}`;
}, { timeout: 600_000 });

after(async () => {
  for (const p of procs) p.kill("SIGTERM");
  fakeDb?.close();
  if (appDir) cleanup(appDir);
});

const url = (b, q) => `${b}/api/agent-reply/lava?${new URLSearchParams(q)}`;
const get = (u) => fetch(u, { redirect: "manual" });

test("認証ゲート: 入口のパスちょうどだけ通る。ほかのパスは今までどおり /login へ", async () => {
  const r = await get(url(base, { job: JOB, key: "x" }));
  assert.equal(r.status, 403);
  for (const p of ["/", "/api/agent-dispatch", "/api/agent-reply", "/api/agent-reply/lava/", "/api/agent-reply/lava/x", "/api/agent-reply/lavax", "/api/agent-reply/claude"]) {
    const o = await get(`${base}${p}`);
    assert.ok([307, 308].includes(o.status), `${p} → ${o.status}`);
    // 末尾スラッシュは Next が先にスラッシュなしへ寄せる（308）。寄せた先は入口だが、それ以外は /login。
    if (p !== "/api/agent-reply/lava/") assert.match(o.headers.get("location") ?? "", /\/login$/, p);
  }
});

test("ヘッダ: no-store・noindex・no-referrer（全体の same-origin に上書きされない）", async () => {
  const r = await get(url(base, { job: JOB, key: "x" }));
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  assert.match(r.headers.get("cache-control") ?? "", /no-store/);
  assert.match(r.headers.get("x-robots-tag") ?? "", /noindex/);
  assert.match(r.headers.get("content-type") ?? "", /text\/html/);
});

test("鍵が違う・body が空なら DB を呼ばない。正しい URL は1回だけ書き込み、2回目は「すでに返信済み」", async () => {
  const n0 = calls.length;
  assert.equal((await get(url(base, { job: JOB, key: "wrong", body: "x" }))).status, 403);
  assert.equal((await get(url(base, { job: JOB, key: jobKey(TOKEN, "99999999-2222-4333-8444-555555555555"), body: "x" }))).status, 403);
  const empty = await get(url(base, { job: JOB, key: jobKey(TOKEN, JOB) }));
  assert.equal(empty.status, 200); assert.match(await empty.text(), /まだ何も書き込んでいません/);
  assert.equal(calls.length, n0, "ここまで DB は呼ばれていない");

  const q = { job: JOB, key: jobKey(TOKEN, JOB), body: "<b>ラバちゃんの返信</b>" };
  const first = await get(url(base, q));
  const html = await first.text();
  assert.equal(first.status, 200); assert.match(html, /書き込みました/);
  assert.ok(!html.includes(TOKEN) && !html.includes(q.key) && !html.includes("<b>"), "トークン・鍵・返信文は画面に出ない");
  const second = await get(url(base, q));
  assert.match(await second.text(), /すでに返信済みです/);
  const mine = calls.slice(n0);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((c) => c.method === "POST" && c.path === "/rest/v1/rpc/agent_reply" && c.apikey === ANON), "anon キーで agent_reply だけ");
  assert.deepEqual(mine[0].args, { p_token: TOKEN, p_job_id: JOB, p_body: "<b>ラバちゃんの返信</b>" });
});

test("返信用トークンが「なし」なら入口は閉じている（404）。DB も呼ばない", async () => {
  const n0 = calls.length;
  const r = await get(url(baseClosed, { job: JOB, key: jobKey(TOKEN, JOB), body: "x" }));
  assert.equal(r.status, 404);
  assert.equal(calls.length, n0);
  const other = await get(`${baseClosed}/`);
  assert.match(other.headers.get("location") ?? "", /\/login$/);
});
