import { test } from "node:test";
import assert from "node:assert/strict";
import nextConfig from "../../next.config.ts";

// Referrer-Policy: no-referrer だと、同一サイトへのPOSTにも Origin: null が付き、
// リバースプロキシ(x-forwarded-host)越しのServer Actionが拒否される。同一サイトにはOriginが付く方針にする。
test("全ページ共通ヘッダー: Referrer-Policy は same-origin（no-referrerにしない）。no-storeなど他のヘッダーも維持", async () => {
  const rules = await nextConfig.headers!();
  assert.equal(rules.length, 2);
  const h = Object.fromEntries(rules[0].headers.map((x) => [x.key, x.value]));
  assert.equal(h["Referrer-Policy"], "same-origin");
  assert.notEqual(h["Referrer-Policy"], "no-referrer");
  assert.equal(h["Cache-Control"], "private, no-store, max-age=0");
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["X-Frame-Options"], "DENY");
  // ラバちゃん用の返信の入口（§15.7）だけは下の専用のヘッダ（no-referrer）。ほかのパスは今までどおり。
  assert.equal(rules[0].source, "/((?!_next/static|icons/|api/agent-reply/lava$).*)");
});

test("ラバちゃん用の返信の入口（GET のみ・Server Action なし）だけは no-referrer・noindex・no-store", async () => {
  const rules = await nextConfig.headers!();
  assert.equal(rules[1].source, "/api/agent-reply/lava");
  const h = Object.fromEntries(rules[1].headers.map((x) => [x.key, x.value]));
  assert.equal(h["Referrer-Policy"], "no-referrer");
  assert.match(h["Cache-Control"], /no-store/);
  assert.match(h["X-Robots-Tag"], /noindex/);
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  // 全体のルールはこのパスに当たらない（当たると same-origin で上書きされる）
  const re = new RegExp(`^${rules[0].source}$`);
  assert.equal(re.test("/api/agent-reply/lava"), false);
  for (const p of ["/", "/login", "/api/agent-reply/lava/x", "/api/agent-reply/lavax", "/api/agent-dispatch"]) assert.equal(re.test(p), true, p);
});
