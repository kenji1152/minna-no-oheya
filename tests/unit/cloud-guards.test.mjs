// クラウド検証の安全装置の単体検査（ネットワーク・DB・Dockerには触れない）。Codex指摘3・4。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connectionStringProblems, localOnlyEnv, presentCloudKeys, redactDbError } from "../../scripts/cloud-env.mjs";
import { publicBucketCheck, serviceKeyCheck } from "../../scripts/cloud-preflight.mjs";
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

// ---- PR #15 の実クラウドで見つかった、事前確認の見落とし ----

test("事前確認: 一覧を読めない（管理用キーが無効など）ときは「公開バケットが無い」を OK にしない", () => {
  assert.equal(publicBucketCheck({ data: null, error: { message: "Invalid Compact JWS" } }).pass, false, "失敗する例（以前は data が無いと0件扱いで OK だった）");
  assert.equal(publicBucketCheck({ data: undefined }).pass, false);
  assert.equal(publicBucketCheck({ data: [] }).pass, true);
  assert.equal(publicBucketCheck({ data: [{ id: "x", public: true }, { id: "y", public: false }] }).pass, false);
});

test("事前確認: 管理用キーは形ではなく、Auth の管理APIを実際に読めるかで確かめる", async () => {
  const fake = (res) => ({ auth: { admin: { listUsers: async () => res } } });
  assert.equal((await serviceKeyCheck(fake({ data: { users: [] }, error: null }))).pass, true);
  const bad = await serviceKeyCheck(fake({ data: null, error: { status: 401, message: "Invalid API key" } }));
  assert.equal(bad.pass, false);
  assert.match(bad.detail, /401/);
  assert.equal((await serviceKeyCheck({ auth: { admin: { listUsers: async () => { throw new Error("fetch failed"); } } } })).pass, false);
});

test("DB接続エラーの表示: 区切りが全角「：」でパスワードがユーザー名に入り込んでも、ユーザー名・パスワード・ホストを出さない", () => {
  const pw = "Fict10nal-Pw!";
  const cs = `postgresql://postgres.abcdefghijklmnopqrst：${pw}@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`;
  const msgs = [
    `password authentication failed for user "postgres.abcdefghijklmnopqrst：${pw}"`,
    `getaddrinfo ENOTFOUND aws-0-ap-northeast-1.pooler.supabase.com`,
    `connect failed: ${cs}`,
  ];
  for (const m of msgs) {
    const out = redactDbError(m, cs);
    assert.ok(!out.includes(pw) && !out.includes("abcdefghijklmnopqrst") && !out.includes("pooler.supabase.com"), out);
  }
  assert.match(redactDbError(msgs[0], cs), /user "<伏せた値>"/);
  assert.equal(connectionStringProblems(cs).length, 1, "全角の区切りを形の問題として知らせる");
  // 正しい形では、ふつうのユーザー名はそのまま（原因が分かるように）。パスワード・ホストは伏せる
  const good = "postgresql://postgres:Fict10nal-Pw@db.abcdefghijklmnopqrst.supabase.co:5432/postgres";
  assert.equal(redactDbError('password authentication failed for user "postgres"', good), 'password authentication failed for user "postgres"');
  assert.ok(!redactDbError("bad Fict10nal-Pw at db.abcdefghijklmnopqrst.supabase.co", good).match(/Fict10nal|abcdefghij/));
  assert.deepEqual(connectionStringProblems(good), []);
  assert.equal(redactDbError("timeout", ""), "timeout");
});
