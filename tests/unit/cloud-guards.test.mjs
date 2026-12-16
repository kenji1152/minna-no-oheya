// クラウド検証の安全装置の単体検査（ネットワーク・DB・Dockerには触れない）。Codex指摘3・4。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { localOnlyEnv, presentCloudKeys } from "../../scripts/cloud-env.mjs";
import { target } from "../cloud/target.mjs";
import { assertDeliveredOnlyToActive } from "../cloud/delivery.mjs";

const cloudish = {
  PATH: "/usr/bin", HOME: "/root",
  CLOUD_VERIFY_PROJECT_REF: "abcdefghijklmnopqrst", CLOUD_SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co",
  CLOUD_SUPABASE_ANON_KEY: "a", CLOUD_SUPABASE_SERVICE_ROLE_KEY: "s", CLOUD_DATABASE_URL: "postgresql://x", CLOUD_SOMETHING_NEW: "1",
  DATABASE_URL: "postgresql://y", PGSSLROOTCERT: "/c", SUPABASE_URL: "https://z", SUPABASE_SERVICE_ROLE_KEY: "k",
};

test("Codex指摘3: リハーサルの子プロセスには、クラウドの接続設定を1つも渡さない（明示した値だけ足す）", () => {
  const env = localOnlyEnv(cloudish, { REAL_STACK: "1" });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "PATH", "REAL_STACK"]);
  assert.doesNotThrow(() => { const { REAL_STACK, ...rest } = env; assert.equal(target(rest), null); }, "子プロセスから見て、実クラウドの接続先は無い");
  const db = localOnlyEnv(cloudish, { DATABASE_URL: "postgresql://local" });
  assert.equal(db.DATABASE_URL, "postgresql://local");
  assert.equal(db.CLOUD_DATABASE_URL, undefined);
  assert.ok(presentCloudKeys(cloudish).includes("CLOUD_SUPABASE_URL"));
  assert.equal(cloudish.CLOUD_SUPABASE_URL.startsWith("https://"), true, "元の env は変えない");
});

test("Codex指摘3: 実クラウドと隔離ローカルの両方が指定されたら、どちらにも接続せず止める", () => {
  assert.throws(() => target({ ...cloudish, REAL_STACK: "1" }), /両方指定/);
  assert.equal(target({ PATH: "/usr/bin" }), null, "どちらも無ければ skip（接続しない）");
  assert.equal(target(cloudish).kind, "hosted");
});

test("Codex指摘3: リハーサルが子プロセスを起動する箇所は、すべて localOnlyEnv を通す", () => {
  const src = readFileSync(new URL("../../scripts/cloud-rehearsal.mjs", import.meta.url), "utf8");
  const spawns = src.match(/spawnSync\(/g)?.length ?? 0;
  assert.ok(spawns >= 2);
  assert.equal(src.match(/env: localOnlyEnv\(/g)?.length ?? 0, spawns);
  assert.ok(!/\.\.\.process\.env/.test(src), "process.env をそのまま広げない");
});

const fakeWait = async (fn) => fn();
const ev = (seq) => ({ event: "message_created", payload: { seq } });

test("Codex指摘4: 送信が失敗したら「届かない」とは判定しない", async () => {
  const control = { rec: [] }, target_ = { rec: [] };
  await assert.rejects(assertDeliveredOnlyToActive({ send: async () => ({ error: { message: "not a member" } }), control, target: target_, waitUntil: fakeWait, sleep: async () => {} }), /送信1が失敗/);
  await assert.rejects(assertDeliveredOnlyToActive({ send: async () => ({ data: null }), control, target: target_, waitUntil: fakeWait, sleep: async () => {} }), /seq が無い/);
});

test("Codex指摘4: 有効メンバーにも届いていなければ（配信全体の停止）、無効化の効果とは判定しない", async () => {
  let seq = 10;
  const control = { rec: [] }, target_ = { rec: [] };
  await assert.rejects(assertDeliveredOnlyToActive({ send: async () => ({ data: { seq: ++seq } }), control, target: target_, waitUntil: fakeWait, sleep: async () => {} }), /配信全体が止まっている/);
});

test("Codex指摘4: 有効メンバーに届き、対象者に届いたら失敗。届かなければ合格", async () => {
  let seq = 20;
  const control = { rec: [] };
  const leaky = { rec: [] };
  const send = async () => { const s = ++seq; control.rec.push(ev(s)); leaky.rec.push(ev(s)); return { data: { seq: s } }; };
  await assert.rejects(assertDeliveredOnlyToActive({ send, control, target: leaky, waitUntil: fakeWait, sleep: async () => {} }), /対象者の購読に通知が届いた/);
  const quiet = { rec: [ev(1)] }; // 確認を始める前に届いていた分は数えない
  const ok = await assertDeliveredOnlyToActive({ send: async () => { const s = ++seq; control.rec.push(ev(s)); return { data: { seq: s } }; }, control, target: quiet, waitUntil: fakeWait, sleep: async () => {} });
  assert.equal(ok.length, 3);
});

test("Codex 2回目の指摘: 新しいプロジェクトの DB 更新前は room-images が無くても NG にせず、更新後は無ければ NG", async () => {
  const { bucketChecks } = await import("../../scripts/cloud-preflight.mjs");
  const missing = { error: { message: "Bucket not found" }, data: null };
  assert.deepEqual(bucketChecks(missing, { beforeUpdate: true }).map((r) => r.pass), [null], "更新前: SKIP（未確認）");
  assert.deepEqual(bucketChecks(missing).map((r) => r.pass), [false], "更新後（既定）: NG");
  const good = { data: { public: false, file_size_limit: 5242880, allowed_mime_types: ["image/webp", "image/png", "image/jpeg"] } };
  assert.ok(bucketChecks(good).every((r) => r.pass === true));
  const pub = { data: { ...good.data, public: true } };
  assert.ok(bucketChecks(pub, { beforeUpdate: true }).some((r) => r.pass === false), "公開になっていれば、どちらの段階でも NG");
});
