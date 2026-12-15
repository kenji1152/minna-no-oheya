import { test } from "node:test";
import assert from "node:assert/strict";
import nextConfig from "../../next.config.ts";

// Referrer-Policy: no-referrer だと、同一サイトへのPOSTにも Origin: null が付き、
// リバースプロキシ(x-forwarded-host)越しのServer Actionが拒否される。同一サイトにはOriginが付く方針にする。
test("全ページ共通ヘッダー: Referrer-Policy は same-origin（no-referrerにしない）。no-storeなど他のヘッダーも維持", async () => {
  const rules = await nextConfig.headers!();
  assert.equal(rules.length, 1);
  const h = Object.fromEntries(rules[0].headers.map((x) => [x.key, x.value]));
  assert.equal(h["Referrer-Policy"], "same-origin");
  assert.notEqual(h["Referrer-Policy"], "no-referrer");
  assert.equal(h["Cache-Control"], "private, no-store, max-age=0");
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["X-Frame-Options"], "DENY");
  assert.equal(rules[0].source, "/((?!_next/static|icons/).*)");
});
