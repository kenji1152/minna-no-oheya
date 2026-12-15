// プロキシ越し（x-forwarded-host が付く）でも、ログイン（Server Action）が送信元確認で拒否されないことの検査。
// 背景: Referrer-Policy: no-referrer だとブラウザが同一サイトへのPOSTでも Origin: null を送り、
//       Next.js は x-forwarded-host と Origin が一致しないとして Server Action を拒否する（500）。
//       直接つなぐ場合は x-forwarded-host が無いので通り、Cloudの従来の検査では見つからなかった。
// 実行: `npm run test:proxy`（事前のbuild不要。テスト自身が専用にビルド・起動する）。
//       実ブラウザは Playwright の chromium。無ければ実ブラウザの検査は skip（`# skipped` に出る）。REQUIRE_BROWSER=1 なら失敗にする。
// 外部には接続しない: 作業元の .env*・supabase設定・既存の .next は引き継がず、子プロセスの環境変数も許可リスト方式。
//   ログイン処理は「接続先が未設定」を返す（Server Action自体は実行される）。親にSupabaseの設定（ここでは架空のおとり）があっても使わない。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildIsolated, cleanEnv, cleanup, freePort, prepareIsolatedApp, startIsolated } from "./isolated-app.mjs";

let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* skip */ }
// ブラウザが無いときは skip（node:test の「# skipped」に出る）。REQUIRE_BROWSER=1 のときは skip せず失敗にする。
const skip = playwright ? false : "playwright が無いため skip（実ブラウザでの検査は未実施）";
if (skip && process.env.REQUIRE_BROWSER === "1") throw new Error("REQUIRE_BROWSER=1 ですが playwright がありません");

const SRC = fileURLToPath(new URL("../../", import.meta.url));
let NEXT_PORT, PROXY_PORT, publicOrigin;
let appDir, nextProc, nextLog = { text: "" }, proxy, browser, canary;
const canaryHits = [];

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
  // おとり（架空）: 親プロセスの環境変数に「外部のSupabaseに見せかけたURL」を置く。
  // 本物なら外部に出るはずの接続が、このローカルの受け口に来たら＝設定を引き継いでいる証拠。
  canary = http.createServer((req, res) => { canaryHits.push(`${req.method} ${req.url}`); res.statusCode = 503; res.end(); });
  await new Promise((r) => canary.listen(0, "127.0.0.1", r));
  const decoy = `http://127.0.0.1:${canary.address().port}`;
  process.env.NEXT_PUBLIC_SUPABASE_URL = decoy;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "decoy-fictional-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "decoy-fictional-service-role";
  process.env.SUPABASE_URL = decoy;

  // 作業元の設定・既存ビルドを引き継がない専用ビルド（一時ディレクトリ）。
  appDir = prepareIsolatedApp(SRC);
  await buildIsolated(appDir, SRC);
  NEXT_PORT = await freePort(); PROXY_PORT = await freePort();
  publicOrigin = `http://127.0.0.1:${PROXY_PORT}`;
  const started = await startIsolated(appDir, SRC, NEXT_PORT);
  nextProc = started.proc; nextLog = started.log;
  proxy = await startProxy();
  browser = await playwright.chromium.launch();
});
after(async () => {
  await browser?.close(); proxy?.close(); canary?.close(); nextProc?.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  if (appDir) cleanup(appDir);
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

test("直接つなぐ場合（x-forwarded-hostなし）: ログイン送信は拒否されず、Server Actionが実行される", { skip }, async () => {
  const r = await submitLogin(`http://127.0.0.1:${NEXT_PORT}`, { js: true });
  assert.ok(r.statuses.length > 0 && r.statuses.every((s) => s < 500), `POST status: ${r.statuses}`);
  assert.match(r.text, /管理者向け/, "Server Actionが実行され、その結果の文言が出る");
});

test("プロキシ越し・JavaScriptあり（fetch経由）: 送信が500にならない", { skip }, async () => {
  nextLog.text = "";
  const r = await submitLogin(publicOrigin, { js: true });
  assert.equal(r.posts[0]?.origin, publicOrigin, "Originは公開側のオリジン");
  assert.ok(r.statuses.length > 0 && r.statuses.every((s) => s < 500), `POST status: ${r.statuses}`);
  assert.ok(!/does not match origin header|Invalid Server Actions request/.test(nextLog.text), nextLog.text.slice(-400));
  assert.match(r.text, /管理者向け/);
});

// ★ 不具合の再現はこちら。Chromiumのfetchは no-referrer でも Origin を付けるが、
//   ページ表示直後（ハイドレーション前）のフォーム送信は、通常のフォームPOSTとして送られる。
//   この経路では Referrer-Policy: no-referrer だと Origin: null になる（SafariやFirefoxはfetchでも null になる）。
test("プロキシ越し・フォームの直接送信（Origin: null になる経路）: 同一サイトにはOriginが付き、500にならない", { skip }, async () => {
  nextLog.text = "";
  const r = await submitLogin(publicOrigin, { js: false });
  const origin = r.posts[0]?.origin;
  assert.notEqual(origin, "null", "同一サイトへのPOSTに Origin: null が付いている（Referrer-Policy: no-referrer が原因）");
  assert.equal(origin, publicOrigin, "Originは公開側のオリジン");
  assert.ok(r.statuses.length > 0 && r.statuses.every((s) => s < 500), `POST status: ${r.statuses}`);
  assert.ok(!/does not match origin header|Invalid Server Actions request/.test(nextLog.text), `Nextのログ: ${nextLog.text.slice(-300)}`);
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
  nextLog.text = "";
  const bad = await replay("null");
  assert.ok(bad.status >= 400, `Origin: null は拒否される（status ${bad.status}）`);
  assert.match(nextLog.text, /does not match origin header|Invalid Server Actions request/);
  const good = await replay(publicOrigin);
  assert.ok(good.status < 500, `正しいOriginは通る（status ${good.status}）`);
});

// 作業元に設定があっても、この検査は外部サービス（に見せかけたおとり）へ接続しない。
test("隔離: 専用ビルドは作業元の設定・既存ビルドを持たず、親の環境変数（おとりのSupabase）を使わず、おとりに接続しない", { skip }, async () => {
  for (const f of [".env", ".env.local", ".env.production", ".env.development", ".next", "supabase", ".local", ".git"]) {
    assert.ok(!existsSync(join(appDir, f)) || f === ".next", `${f} を持ち込んでいない`);
  }
  assert.ok(existsSync(join(appDir, ".next/BUILD_ID")), "専用ディレクトリに専用ビルドがある");
  assert.match(appDir, /\.proxy-test-[^/]+$/, "専用ディレクトリ（作業元の .next ではない）");
  const env = cleanEnv();
  assert.ok(!Object.keys(env).some((k) => /SUPABASE|^NEXT_PUBLIC_|PROXY/i.test(k)), "子プロセスの環境にSupabase系・プロキシ系が無い");
  assert.ok(process.env.NEXT_PUBLIC_SUPABASE_URL?.startsWith("http://127.0.0.1:"), "（前提）親にはおとりの設定がある");
  // ブラウザでログイン送信まで行っても、おとりは1回も呼ばれない。画面は「未設定」のまま（設定を引き継いでいれば出ない文言）。
  const r = await submitLogin(`http://127.0.0.1:${NEXT_PORT}`, { js: true });
  assert.match(r.text, /接続先が未設定です。/, "専用ビルドは接続先が未設定");
  assert.deepEqual(canaryHits, [], `おとりへの接続: ${canaryHits.join(", ")}`);
  // ビルド成果物にもおとりのURLが入っていない
  const { stdout } = await promisify(execFile)("grep", ["-rl", process.env.NEXT_PUBLIC_SUPABASE_URL, join(appDir, ".next")]).catch((e) => ({ stdout: e.stdout ?? "" }));
  assert.equal(stdout.trim(), "", "ビルド成果物に親のURLが埋め込まれていない");
});

// 準備処理の単体確認（ビルドなし）: 作業元に設定ファイルや古いビルドがあっても、許可リスト以外は持ち込まない。
test("隔離（準備処理）: 作業元に .env.local・supabase設定・古い .next があっても、専用ディレクトリへは持ち込まれず、作業元は変更されない", async () => {
  const fake = mkdtempSync(join(tmpdir(), "minna-fake-src-"));  // 架空の作業元（実際の作業元には触れない）
  try {
    for (const d of ["app", "lib", "public", "node_modules", ".next", "supabase"]) mkdirSync(join(fake, d), { recursive: true });
    for (const f of ["proxy.ts", "next.config.ts", "tsconfig.json", "package.json", ".env", ".env.local", ".env.production", "supabase/config.jsonc", ".next/stale-build.txt", "app/page.tsx"]) writeFileSync(join(fake, f), "fictional\n");
    const listing = () => readdirSync(fake, { recursive: true }).filter((f) => !String(f).startsWith(".proxy-test-")).sort().join("|");
    const before = listing();
    const dir = prepareIsolatedApp(fake);
    try {
      for (const f of [".env", ".env.local", ".env.production", "supabase", ".next"]) assert.ok(!existsSync(join(dir, f)), `${f} は持ち込まれない`);
      for (const f of ["app/page.tsx", "proxy.ts", "next.config.ts", "package.json"]) assert.ok(existsSync(join(dir, f)), `${f} はコピーされる`);
      assert.ok(dir.startsWith(fake), "専用ディレクトリは作業元の直下");
      assert.throws(() => cleanup(fake), /refusing/, "専用ディレクトリ以外は消さない");
    } finally { cleanup(dir); }
    assert.equal(listing(), before, "作業元のファイルは変更・削除されていない");
  } finally { rmSync(fake, { recursive: true, force: true }); }
});
