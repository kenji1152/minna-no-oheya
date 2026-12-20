// ビルド済みアプリ（next start）への煙テスト。外部に接続しない。
// A) 環境変数なし  B) 到達できない接続先（127.0.0.1:9）と仮の文字列 → どちらも「閉じたまま」であること。
// 事前に `npm run build`。値はダミーで、実在の鍵ではない。
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

let failed = 0;
const check = async (name, fn) => { try { await fn(); console.log("ok  ", name); } catch (e) { failed++; console.log("FAIL", name, "\n    ", e.message); } };

async function withServer(env, port, fn) {
  const clean = { ...process.env, PORT: String(port) };
  delete clean.NEXT_PUBLIC_SUPABASE_URL; delete clean.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  // npx の子（next-server）まで止めるため、別のプロセスグループで起こし、グループごと止める
  // （npx だけを止めると next-server が残り、次の実行が古いビルドに当たる）
  const srv = spawn("npx", ["next", "start", "-p", String(port)], { env: { ...clean, ...env }, stdio: "pipe", detached: true });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { await fetch(base + "/login"); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
  try { await fn(base); } finally {
    try { process.kill(-srv.pid, "SIGTERM"); } catch { srv.kill("SIGTERM"); }
    await new Promise((r) => setTimeout(r, 300));
  }
}
const get = (u, o = {}) => fetch(u, { redirect: "manual", ...o });

const configs = [
  ["A: 環境変数なし", {}, 3101],
  ["B: 接続先に到達できない", { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9", NEXT_PUBLIC_SUPABASE_ANON_KEY: "dummy-not-a-real-key" }, 3102],
];
for (const [label, env, port] of configs) {
  console.log(`\n== ${label}`);
  await withServer(env, port, async (base) => {
    await check("未ログインで / は /login へ（画面・履歴を出さない）", async () => {
      const r = await get(base + "/");
      assert.equal(r.status, 307); assert.match(r.headers.get("location"), /\/login$/);
      assert.ok(!(await r.text()).includes("みんなのお部屋（検証用）"));
    });
    await check("未ログインで任意のパスも /login へ（履歴API・送信エンドポイント含む）", async () => {
      for (const p of ["/api/messages", "/api/send", "/rest/v1/messages", "/admin"]) {
        const r = await get(base + p, { method: p === "/api/send" ? "POST" : "GET", body: p === "/api/send" ? "{}" : undefined });
        assert.ok([307, 308, 404].includes(r.status) && (r.status === 404 || /\/login$/.test(r.headers.get("location"))), `${p} → ${r.status}`);
      }
    });
    await check("/login: 200・no-store・サインアップ導線なし・マジックリンク/OTP/SMSなし", async () => {
      const r = await get(base + "/login"); const t = await r.text();
      assert.equal(r.status, 200);
      assert.match(r.headers.get("cache-control"), /no-store/);
      assert.ok(t.includes("ログイン"));
      assert.ok(!/新規登録|サインアップ|sign ?up|マジックリンク|認証コード|SMS/i.test(t));
      assert.ok(t.includes('type="password"'));
    });
    await check("PWA: manifest（standalone・アイコン）・apple-touch-icon・メタタグ。Service Worker は通知だけ（ログイン画面では登録しない・fetch/キャッシュなし）", async () => {
      const mr = await get(base + "/manifest.webmanifest");
      assert.equal(mr.status, 200);
      const m = await mr.json();
      assert.equal(m.display, "standalone"); assert.equal(m.start_url, "/");
      assert.ok(m.icons.length >= 3);
      for (const i of m.icons) { const r = await get(base + i.src); assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/png"); }
      assert.equal((await get(base + "/icons/apple-touch-icon.png")).status, 200);
      const t = await (await get(base + "/login")).text();
      assert.match(t, /rel="apple-touch-icon"/); assert.match(t, /rel="manifest"/);
      assert.match(t, /apple-mobile-web-app-capable|mobile-web-app-capable/);
      assert.match(t, /viewport-fit=cover/);
      assert.match(t, /noindex/);
      assert.ok(!/serviceWorker/.test(t));
      // 通知用の Service Worker（作業票 #17・PR B）: 中身は通知だけ。fetch を扱わず、キャッシュも使わない。キャッシュさせない
      const sw = await get(base + "/sw.js"); assert.equal(sw.status, 200);
      assert.match(sw.headers.get("cache-control") ?? "", /no-store/);
      const swText = await sw.text();
      assert.match(swText, /addEventListener\("push"/);
      assert.ok(!/addEventListener\("fetch"|\bcaches\b/.test(swText));
    });
    await check("manifest・アイコンは未ログインでも取得できる（個人情報なし）／本文系は no-store", async () => {
      const r = await get(base + "/");
      assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    });
  });
}

console.log("\n== ビルド成果物にサービスロール鍵の名前・値が入っていない");
await check("クライアント向け成果物(.next/static)に service_role / SERVICE_ROLE が無い", async () => {
  const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
  for (const f of walk(".next/static").filter((f) => /\.(js|css|html|json)$/.test(f))) {
    assert.ok(!/service_role|SERVICE_ROLE/i.test(readFileSync(f, "utf8")), f);
  }
});

console.log(failed ? `\n${failed} 件失敗` : "\nすべて成功");
process.exit(failed ? 1 : 0);
