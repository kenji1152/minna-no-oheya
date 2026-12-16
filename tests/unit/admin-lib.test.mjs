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
