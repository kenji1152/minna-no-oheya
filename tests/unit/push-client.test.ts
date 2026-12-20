// 作業票 #17・PR B: 画面の「通知をオンにする」まわりの、ブラウザに頼らない部分（lib/push-client.ts）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { base64UrlToBytes, pushUi, subscriptionArgs } from "../../lib/push-client.ts";

test("公開鍵（base64url）をバイト列に戻す（pushManager.subscribe の applicationServerKey）", () => {
  const bytes = new Uint8Array(65).map((_, i) => i);
  const s = Buffer.from(bytes).toString("base64url");
  assert.deepEqual([...base64UrlToBytes(s)], [...bytes]);
  assert.deepEqual([...base64UrlToBytes("-_8")], [0xfb, 0xff]);
});

test("ボタンの出し方: 鍵が未設定なら出さない。使えない端末・拒否済みは理由を出す。オン／オフで文言が変わる", () => {
  const base = { configured: true, supported: true, standalone: true, ios: true, permission: "default" as const, subscribed: false };
  assert.equal(pushUi({ ...base, configured: false }), null);
  assert.deepEqual(pushUi(base), { label: "通知をオンにする", action: "enable" });
  assert.deepEqual(pushUi({ ...base, permission: "granted", subscribed: true }), { label: "通知をオフにする", action: "disable" });
  assert.deepEqual(pushUi({ ...base, permission: "granted", subscribed: false }), { label: "通知をオンにする", action: "enable" });
  assert.deepEqual(pushUi({ ...base, permission: "denied" }), { label: "通知は端末の設定で止まっています", action: null });
  assert.deepEqual(pushUi({ ...base, supported: false, standalone: false }), { label: "通知はホーム画面に追加したアプリで使えます", action: null });
  assert.deepEqual(pushUi({ ...base, supported: false, standalone: true }), { label: "この端末では通知を使えません", action: null });
  assert.deepEqual(pushUi({ ...base, supported: false, standalone: false, ios: false }), { label: "この端末では通知を使えません", action: null });
});

test("登録に渡すのは endpoint と2つの鍵だけ（ブラウザの購読の JSON から）", () => {
  const json = { endpoint: "https://push.example.test/x", expirationTime: null, keys: { p256dh: "P", auth: "A" } };
  assert.deepEqual(subscriptionArgs(json), { p_endpoint: "https://push.example.test/x", p_p256dh: "P", p_auth: "A" });
  assert.equal(subscriptionArgs({ endpoint: "https://push.example.test/x" }), null);
});
