// プロキシ越し（x-forwarded-host が付く）でも、ログイン（Server Action）が送信元確認で拒否されないことの検査。
// 背景: Referrer-Policy: no-referrer だとブラウザが同一サイトへのPOSTでも Origin: null を送り、
//       Next.js は x-forwarded-host と Origin が一致しないとして Server Action を拒否する（500）。
//       直接つなぐ場合は x-forwarded-host が無いので通り、Cloudの従来の検査では見つからなかった。
// 実行: 事前に `npm run build`。実ブラウザは Playwright の chromium（Cloudに導入済み。無ければ skip と表示）。
// 外部には接続しない。Supabase の環境変数は付けない（ログイン処理は「未設定」を返す＝Server Action自体は実行される）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* skip */ }
const skip = playwright ? false : "playwright が無いため skip（Cloudには導入済み）";

const NEXT_PORT = 3201, PROXY_PORT = 3202;
let nextProc, proxy, nextLog = "", browser;

// Tailscale Serve 相当: 公開側のホストを x-forwarded-host に載せて、上流へ転送する（Hostは上流のものに書き換わる）。
function startProxy() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const up = http.request({ host: "127.0.0.1", port: NEXT_PORT, method: req.method, path: req.url,
        headers: { ...req.headers, host: `127.0.0.1:${NEXT_PORT}`, "x-forwarded-host": `127.0.0.1:${PROXY_PORT}`, "x-forwarded-proto": "http" } },
        (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      up.on("error", () => { res.statusCode = 502; res.end(); });
      req.pipe(up);
    });
    srv.listen(PROXY_PORT, "127.0.0.1", () => resolve(srv));
  });
}

before(async () => {
  if (skip) return;
  const env = { ...process.env, PORT: String(NEXT_PORT) };
  delete env.NEXT_PUBLIC_SUPABASE_URL; delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  nextProc = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(NEXT_PORT)], { env, stdio: "pipe" });
  nextProc.stdout.on("data", (d) => (nextLog += d)); nextProc.stderr.on("data", (d) => (nextLog += d));
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${NEXT_PORT}/login`); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
  proxy = await startProxy();
  browser = await playwright.chromium.launch();
});
after(async () => {
  await browser?.close(); proxy?.close(); nextProc?.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
});

async function submitLogin(base, { js }) {
  const ctx = await browser.newContext({ javaScriptEnabled: js });
  const page = await ctx.newPage();
  const posts = [], pend = [], statuses = [];
  // headers() はブラウザが実際に付けたヘッダー(Origin等)を返さないことがあるので allHeaders() を使う。
  page.on("request", (rq) => { if (rq.method() === "POST") pend.push(rq.allHeaders().then((h) => posts.push({ origin: h["origin"], referer: h["referer"], nextAction: h["next-action"], body: rq.postDataBuffer(), url: rq.url(), headers: h }))); });
  page.on("response", (rs) => { if (rs.request().method() === "POST") statuses.push(rs.status()); });
  await page.goto(`${base}/login`, { waitUntil: "networkidle" });
  await page.fill('input[name="email"]', "someone@example.test");
  await page.fill('input[name="password"]', "dummy-not-a-real-password");
  await page.click('button[type="submit"]');
  await page.waitForTimeout(2500);
  await Promise.all(pend);
  const text = await page.locator("body").innerText();
  await ctx.close();
  return { posts, statuses, text };
}
const publicOrigin = `http://127.0.0.1:${PROXY_PORT}`;

test("直接つなぐ場合（x-forwarded-hostなし）: ログイン送信は拒否されず、Server Actionが実行される", { skip }, async () => {
  const r = await submitLogin(`http://127.0.0.1:${NEXT_PORT}`, { js: true });
  assert.ok(r.statuses.length > 0 && r.statuses.every((s) => s < 500), `POST status: ${r.statuses}`);
  assert.match(r.text, /管理者向け/, "Server Actionが実行され、その結果の文言が出る");
});

test("プロキシ越し・JavaScriptあり（fetch経由）: 送信が500にならない", { skip }, async () => {
  nextLog = "";
  const r = await submitLogin(publicOrigin, { js: true });
  assert.equal(r.posts[0]?.origin, publicOrigin, "Originは公開側のオリジン");
  assert.ok(r.statuses.length > 0 && r.statuses.every((s) => s < 500), `POST status: ${r.statuses}`);
  assert.ok(!/does not match origin header|Invalid Server Actions request/.test(nextLog), nextLog.slice(-400));
  assert.match(r.text, /管理者向け/);
});

// ★ 不具合の再現はこちら。Chromiumのfetchは no-referrer でも Origin を付けるが、
//   ページ表示直後（ハイドレーション前）のフォーム送信は、通常のフォームPOSTとして送られる。
//   この経路では Referrer-Policy: no-referrer だと Origin: null になる（SafariやFirefoxはfetchでも null になる）。
test("プロキシ越し・フォームの直接送信（Origin: null になる経路）: 同一サイトにはOriginが付き、500にならない", { skip }, async () => {
  nextLog = "";
  const r = await submitLogin(publicOrigin, { js: false });
  const origin = r.posts[0]?.origin;
  assert.notEqual(origin, "null", "同一サイトへのPOSTに Origin: null が付いている（Referrer-Policy: no-referrer が原因）");
  assert.equal(origin, publicOrigin, "Originは公開側のオリジン");
  assert.ok(r.statuses.length > 0 && r.statuses.every((s) => s < 500), `POST status: ${r.statuses}`);
  assert.ok(!/does not match origin header|Invalid Server Actions request/.test(nextLog), `Nextのログ: ${nextLog.slice(-300)}`);
  assert.match(r.text, /管理者向け/, "Server Actionが実行され、その結果の文言が出る");
});

// サーバー側の確認は緩めていない（serverActions.allowedOrigins を足していない）ことの確認。
// 実ブラウザが送ったServer Actionのリクエストを、Originだけ null に替えて再送すると、プロキシ越しでは拒否される。
test("サーバーの送信元確認は維持: プロキシ越しで Origin: null の Server Action は拒否される（Originが正しければ通る）", { skip }, async () => {
  const r = await submitLogin(publicOrigin, { js: true });
  const sa = r.posts.find((p) => p.nextAction);
  assert.ok(sa, "Server ActionのPOSTを捕捉できた");
  const replay = async (origin) => {
    const headers = Object.fromEntries(Object.entries(sa.headers).filter(([k]) => !["host", "content-length", "connection", "origin"].includes(k)));
    return fetch(sa.url, { method: "POST", headers: { ...headers, origin }, body: sa.body });
  };
  nextLog = "";
  const bad = await replay("null");
  assert.ok(bad.status >= 400, `Origin: null は拒否される（status ${bad.status}）`);
  assert.match(nextLog + "", /does not match origin header|Invalid Server Actions request/);
  const good = await replay(publicOrigin);
  assert.ok(good.status < 500, `正しいOriginは通る（status ${good.status}）`);
});
