// 作業票 #17・PR B: 通知の送信の部品（lib/push.ts）。外へは送らない（fetch は代役）。
// 暗号化した中身は、web-push とは別の実装（http_ece の復号）で、受け取る端末の鍵を使って戻せることまで確かめる。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { generateVAPIDKeys } from "web-push";
import {
  buildPushRequest, hookSecretOk, notificationText, payloadFor, runPushHook, vapidFromEnv,
  type PushRow,
} from "../../lib/push.ts";

const ece = createRequire(import.meta.url)("http_ece") as { decrypt: (b: Buffer, p: Record<string, unknown>) => Buffer };
const b64u = (b: Buffer) => b.toString("base64url");
const keys = generateVAPIDKeys();
const vapid = { publicKey: keys.publicKey, privateKey: keys.privateKey, subject: "https://app.example.test" };

/** 受け取る端末の代役（本物のブラウザと同じ P-256 の鍵と 16 バイトの auth） */
function device() {
  const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, p256dh: b64u(ecdh.getPublicKey()), authB64: b64u(auth) };
}
const row = (over: Partial<PushRow> = {}): PushRow => ({
  outbox_id: 1, message_id: "m-1", room_id: "r-1", sender_name: "テストA", sender_kind: "human", kind: "text", body: "架空のこんにちは",
  subscription_id: "s-1", endpoint: "https://push.example.test/send/1", p256dh: device().p256dh, auth: device().authB64, ...over,
});

// ======================================================================== 知らせの文
test("知らせの文: 送った人の名前と本文の先頭。改行・連続の空白は1つに。長い本文は 60 文字で切る", () => {
  assert.deepEqual(notificationText(row()), { title: "テストA", body: "架空のこんにちは" });
  assert.deepEqual(notificationText(row({ body: "1行目\n\n2行目　 3" })), { title: "テストA", body: "1行目 2行目 3" });
  const long = notificationText(row({ body: "あ".repeat(100) }));
  assert.equal([...long.body].length, 60);
  assert.ok(long.body.endsWith("…"));
  // 絵文字（サロゲートペア）を途中で切らない
  assert.equal([...notificationText(row({ body: "😀".repeat(80) })).body].length, 60);
});

test("知らせの文: AI は名前のあとに（AI）。画像・スタンプは種類だけ（本文は出さない）", () => {
  assert.deepEqual(notificationText(row({ sender_name: "Claude", sender_kind: "agent", body: "架空の返信" })), { title: "Claude（AI）", body: "架空の返信" });
  assert.deepEqual(notificationText(row({ kind: "image", body: "" })), { title: "テストA", body: "[画像]" });
  assert.deepEqual(notificationText(row({ kind: "stamp", body: "ok" })), { title: "テストA", body: "[スタンプ]" });
});

test("中身（payload）: 文・同じ投稿の重複をまとめる tag・開く場所（部屋）だけ。端末の鍵や ID は入れない", () => {
  const p = JSON.parse(payloadFor(row()));
  assert.deepEqual(Object.keys(p).sort(), ["body", "tag", "title", "url"]);
  assert.deepEqual([p.title, p.body, p.tag, p.url], ["テストA", "架空のこんにちは", "m-1", "/?room=r-1"]);
});

test("プロジェクトごとのお部屋（§20）: 部屋の名前が分かれば見出しに足す。開く場所はその部屋", () => {
  const p = JSON.parse(payloadFor(row(), "セルフケアアプリ"));
  assert.equal(p.title, "テストA・セルフケアアプリ");
  assert.equal(p.url, "/?room=r-1");
  const ai = JSON.parse(payloadFor(row({ sender_name: "Claude", sender_kind: "agent" }), "たけぽん"));
  assert.equal(ai.title, "Claude（AI）・たけぽん");
});

// ======================================================================== 送る形
test("送る形: VAPID の署名つき・aes128gcm で暗号化。受け取る端末の鍵で復号すると中身に戻る", () => {
  const d = device();
  const r = row({ p256dh: d.p256dh, auth: d.authB64 });
  const req = buildPushRequest(r, vapid, payloadFor(r));
  assert.equal(req.url, r.endpoint);
  assert.equal(req.init.method, "POST");
  const h = req.init.headers as Record<string, string>;
  assert.equal(h["Content-Encoding"], "aes128gcm");
  assert.match(h.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  assert.ok(Number(h.TTL) > 0 && Number(h.TTL) <= 86400, "1日で消える（古い知らせを後から出さない）");
  const plain = ece.decrypt(Buffer.from(req.init.body as Uint8Array), { version: "aes128gcm", privateKey: d.ecdh, authSecret: d.auth });
  assert.deepEqual(JSON.parse(plain.toString("utf8")), JSON.parse(payloadFor(r)));
});

test("環境変数: 公開鍵・秘密鍵・連絡先の3つが揃っていなければ送らない（null）", () => {
  const env = { NEXT_PUBLIC_VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: "mailto:someone@example.test" };
  assert.deepEqual(vapidFromEnv(env), { publicKey: keys.publicKey, privateKey: keys.privateKey, subject: "mailto:someone@example.test" });
  for (const k of Object.keys(env)) assert.equal(vapidFromEnv({ ...env, [k]: "" }), null, k);
  assert.equal(vapidFromEnv({ ...env, VAPID_SUBJECT: "someone" }), null, "連絡先は mailto: か https:");
});

test("合言葉: 一致したときだけ。設定が無い・短い・違うときは通さない", () => {
  const s = "s".repeat(40);
  assert.equal(hookSecretOk(s, s), true);
  assert.equal(hookSecretOk("t".repeat(40), s), false);
  assert.equal(hookSecretOk(s.slice(1), s), false);
  assert.equal(hookSecretOk(null, s), false);
  assert.equal(hookSecretOk(s, undefined), false);
  assert.equal(hookSecretOk("short", "short"), false, "32 文字未満の設定は使わない");
});

// ======================================================================== 1回分の送信
function deps(rounds: PushRow[][], status: (url: string) => number | Error) {
  const finished: [Array<number | string>, string[]][] = [];
  const sent: string[] = [];
  let i = 0;
  return {
    finished, sent,
    claim: async () => rounds[i++] ?? [],
    finish: async (ids: Array<number | string>, gone: string[]) => { finished.push([ids, gone]); },
    fetch: (async (url: string) => {
      sent.push(url);
      const s = status(url);
      if (s instanceof Error) throw s;
      return new Response(null, { status: s });
    }) as unknown as typeof fetch,
  };
}

test("1回分: 取り出した端末へ送り、届かなくなった端末（404・410）だけを消す。ほかの失敗では消さない。送信待ちは終わりにする", async () => {
  const d = device();
  const base = { p256dh: d.p256dh, auth: d.authB64 };
  const rows = [
    row({ ...base, outbox_id: 1, subscription_id: "ok", endpoint: "https://push.example.test/ok" }),
    row({ ...base, outbox_id: 1, subscription_id: "gone410", endpoint: "https://push.example.test/gone410" }),
    row({ ...base, outbox_id: 2, subscription_id: "gone404", endpoint: "https://push.example.test/gone404" }),
    row({ ...base, outbox_id: 2, subscription_id: "busy", endpoint: "https://push.example.test/busy" }),
    row({ ...base, outbox_id: 2, subscription_id: "net", endpoint: "https://push.example.test/net" }),
  ];
  const st: Record<string, number | Error> = { ok: 201, gone410: 410, gone404: 404, busy: 429, net: new Error("offline") };
  const q = deps([rows], (u) => st[u.split("/").pop()!]);
  const s = await runPushHook({ ...q, vapid });
  assert.deepEqual(s, { configured: true, sent: 1, gone: 2, failed: 2 });
  assert.equal(q.sent.length, 5);
  assert.deepEqual(q.finished.map(([ids, gone]) => [[...ids].sort(), [...gone].sort()]), [[[1, 2], ["gone404", "gone410"]]]);
});

test("1回分: 送信待ちが多いときは、空になるまで（最大 5 回）取り出す。設定が無ければ取り出さない", async () => {
  const d = device();
  const r = (n: number) => row({ outbox_id: n, p256dh: d.p256dh, auth: d.authB64 });
  const q = deps([[r(1)], [r(2)], []], () => 201);
  assert.deepEqual(await runPushHook({ ...q, vapid }), { configured: true, sent: 2, gone: 0, failed: 0 });
  assert.equal(q.finished.length, 2);
  const many = deps(Array.from({ length: 9 }, (_, i) => [r(i + 1)]), () => 201);
  assert.equal((await runPushHook({ ...many, vapid })).sent, 5);
  const off = deps([[r(1)]], () => 201);
  assert.deepEqual(await runPushHook({ ...off, vapid: null }), { configured: false, sent: 0, gone: 0, failed: 0 });
  assert.equal(off.sent.length, 0);
});

test("1回分: 端末の鍵が壊れていても、その端末だけ失敗にして続ける", async () => {
  const d = device();
  const q = deps([[row({ subscription_id: "bad", p256dh: "B" + "A".repeat(86), auth: d.authB64 }), row({ subscription_id: "good", p256dh: d.p256dh, auth: d.authB64 })]], () => 201);
  assert.deepEqual(await runPushHook({ ...q, vapid }), { configured: true, sent: 1, gone: 0, failed: 1 });
});

test("1回分: 部屋の名前は1回だけまとめて聞く。名前が取れなくても通知は送る（§20）", async () => {
  const d = device();
  const r = (n: number, room: string) => row({ outbox_id: n, room_id: room, p256dh: d.p256dh, auth: d.authB64 });
  const asked: string[][] = [];
  const q = deps([[r(1, "r-1"), r(2, "r-1"), r(3, "r-2")]], () => 201);
  const s = await runPushHook({ ...q, vapid, roomNames: async (ids) => { asked.push(ids); return new Map([["r-1", "部屋1"]]); } });
  assert.equal(s.sent, 3);
  assert.deepEqual(asked.map((x) => [...x].sort()), [["r-1", "r-2"]]);
  const broken = deps([[r(1, "r-1")]], () => 201);
  assert.equal((await runPushHook({ ...broken, vapid, roomNames: async () => { throw new Error("db down"); } })).sent, 1);
});
