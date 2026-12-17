// 隔離ローカル専用: 本物のSupabase部品（Auth/Realtime/PostgREST/Postgres）をDockerで起動・停止する。
//   node scripts/real-stack.mjs up        起動して待つ（鍵は実行ごとに乱数。.local/real-stack/ に権限600で保存）
//   node scripts/real-stack.mjs migrate [版]  supabase/migrations を（その版まで）流す（up直後に1回。記録は残さない）
//   node scripts/real-stack.mjs down      停止して、データ（ボリューム）ごと削除
//   node scripts/real-stack.mjs test      up → ホスト版と同じ既定権限 → postgres で migrate → tests/real を実行 → 必ず down
// 外部のSupabase・メール・課金サービスには一切接続しない。公開ポートは 127.0.0.1 のみ。
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STACK_DIR = path.join(ROOT, "supabase/real-stack");
const LOCAL = path.join(ROOT, ".local/real-stack");
const ENV_FILE = path.join(LOCAL, "stack.env");
const KEYS_FILE = path.join(LOCAL, "keys.json");
const PROJECT = "minna-real";
const REALTIME_IMAGE = "supabase/realtime:v2.34.47"; // compose.yaml と同じ版

const b64 = (b) => Buffer.from(b).toString("base64url");
const jwt = (secret, claims) => {
  const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b64(JSON.stringify(claims));
  return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
};
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", stdio: opts.inherit ? "inherit" : "pipe", ...opts });
const compose = (args, opts) => run("docker", ["compose", "-p", PROJECT, "--env-file", ENV_FILE, "-f", path.join(STACK_DIR, "compose.yaml"), ...args], opts);

export function loadKeys() {
  const env = Object.fromEntries(readFileSync(ENV_FILE, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const keys = JSON.parse(readFileSync(KEYS_FILE, "utf8"));
  return { ...keys, dbPassword: env.DB_PASSWORD, jwtSecret: env.JWT_SECRET, dbUrl: `postgresql://supabase_admin:${env.DB_PASSWORD}@127.0.0.1:${env.DB_PORT}/postgres`, dbPort: Number(env.DB_PORT), dbUrlAsPostgres: `postgresql://postgres:${env.DB_PASSWORD}@127.0.0.1:${env.DB_PORT}/postgres` };
}

// Realtimeは待ち受けを IPv6 固定（socket_opts: [:inet6]）にしている。IPv6の無い環境（このCloudのカーネルなど）では
// 起動できないため、イメージ内の runtime.exs をコピーして「待ち受けのアドレス族」1か所だけ IPv4 にして差し替える。
// 認証・認可（RLSでの購読判定）やBroadcastの処理には触れない。
function preparedRuntimeExs() {
  const r = run("docker", ["run", "--rm", "--entrypoint", "cat", REALTIME_IMAGE, "/app/releases/2.34.47/runtime.exs"]);
  if (r.status !== 0) throw new Error(`Realtimeイメージから runtime.exs を取り出せません: ${r.stderr}`);
  const patched = r.stdout.replace("socket_opts: [:inet6]", "socket_opts: [:inet]");
  if (patched === r.stdout) throw new Error("runtime.exs の想定箇所が見つかりません（Realtimeの版が変わった可能性）。");
  const file = path.join(LOCAL, "realtime-runtime.exs");
  writeFileSync(file, patched, { mode: 0o644 }); // 秘密を含まない（イメージ内の設定の写し）。コンテナ内の別ユーザーが読めるよう644
  chmodSync(file, 0o644);
  return file;
}

function prepareSecrets() {
  mkdirSync(LOCAL, { recursive: true, mode: 0o700 });
  const apiPort = process.env.REAL_API_PORT ?? "54421";
  const dbPort = process.env.REAL_DB_PORT ?? "54422";
  const secret = randomBytes(32).toString("hex"); // 実行ごとの乱数。コミットしない
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 60 * 60 * 24 * 2; // 管理用キーは2日で失効
  const jwtExp = process.env.REAL_JWT_EXP ?? "3600";
  const anonKey = jwt(secret, { role: "anon", iss: "minna-local", iat: now, exp });
  const serviceKey = jwt(secret, { role: "service_role", iss: "minna-local", iat: now, exp });
  writeFileSync(ENV_FILE, [
    `DB_PASSWORD=${randomBytes(24).toString("hex")}`,
    `JWT_SECRET=${secret}`,
    `JWT_EXP=${jwtExp}`,
    `REALTIME_SECRET_KEY_BASE=${randomBytes(48).toString("hex")}`,
    `API_PORT=${apiPort}`,
    `DB_PORT=${dbPort}`,
    `ANON_KEY=${anonKey}`,
    `SERVICE_KEY=${serviceKey}`,
    `REALTIME_RUNTIME_EXS=${preparedRuntimeExs()}`,
  ].join("\n") + "\n", { mode: 0o600 });
  writeFileSync(KEYS_FILE, JSON.stringify({ url: `http://127.0.0.1:${apiPort}`, anonKey, serviceKey }), { mode: 0o600 });
}

async function waitFor(label, fn, ms = 180000) {
  const t0 = Date.now();
  let last = "";
  while (Date.now() - t0 < ms) {
    try { const r = await fn(); if (r === true) return; last = String(r); } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`${label} が時間内に起動しませんでした: ${last}`);
}

const psql = (sql) => compose(["exec", "-T", "-e", "PGOPTIONS=-c client_min_messages=warning", "db", "psql", "-U", "supabase_admin", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-tA", "-c", sql]);

export async function up() {
  if (run("docker", ["info"]).status !== 0) throw new Error("Dockerデーモンに接続できません。");
  prepareSecrets();
  const r = compose(["up", "-d", "--quiet-pull"], { inherit: true });
  if (r.status !== 0) throw new Error("docker compose up に失敗しました。");
  const { url, anonKey } = loadKeys();
  await waitFor("Auth", async () => (await fetch(`${url}/auth/v1/health`, { headers: { apikey: anonKey } })).ok);
  await waitFor("REST", async () => (await fetch(`${url}/rest/v1/`, { headers: { apikey: anonKey } })).status < 500);
  // 画像の置き場（storage-api）が自分のスキーマ（storage.buckets / storage.objects）を作り終えるまで待つ。マイグレーションはその後に流す。
  await waitFor("Storage", async () => {
    const q = psql("select to_regclass('storage.objects') is not null and to_regclass('storage.buckets') is not null");
    return q.stdout.trim() === "t" ? true : `storage.objects 未作成 ${q.stderr.trim()}`;
  }, 240000);
  // Realtimeのテナント（公式の自己ホスト構成が seed する realtime-dev）の移行が終わり、realtime.messages ができるまで待つ。
  await waitFor("Realtime", async () => {
    const h = await fetch(`${url}/realtime/v1/api/tenants/realtime-dev/health`, { headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` } });
    if (!h.ok) return `health ${h.status}`;
    const q = psql("select to_regclass('realtime.messages') is not null and exists (select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='realtime' and p.proname='send')");
    return q.stdout.trim() === "t" ? true : `realtime.messages/send 未作成 ${q.stderr.trim()}`;
  }, 240000);
  console.log(`起動しました: ${url}（127.0.0.1のみ）`);
}

/** @param {string} [through] その版（14桁）まで流す。省略時は全部。記録は残さない（フェーズ2までの環境と同じ状態を作るため）。 */
/** @param {string} [user] 流すロール。既定は supabase_admin。ホスト版と同じ条件で試すときは postgres（superuser ではない）。 */
export function migrate(through, user = "supabase_admin") {
  const dir = path.join(ROOT, "supabase/migrations");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql") && (!through || x.slice(0, 14) <= through)).sort()) {
    const r = compose(["exec", "-T", "db", "psql", "-U", user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q", "-1"], { input: readFileSync(path.join(dir, f), "utf8") });
    if (r.status !== 0) throw new Error(`マイグレーション ${f} に失敗:\n${r.stderr}`);
    console.log(`適用: ${f}（${user}）`);
  }
}

/**
 * ホスト版 Supabase（新しいプロジェクト）の既定権限を、隔離ローカルで再現する（実クラウドで見つかった差: PR #15）。
 * ホスト版では postgres ロールが public に作る表・シーケンス・関数に、anon / authenticated / service_role への
 * 読み書き・実行の既定権限が付かない（表は REFERENCES / TRIGGER / TRUNCATE だけ。シーケンス・関数は postgres だけ）。
 * ローカルの supabase_admin の既定権限（全部付与）に頼ったマイグレーションは、ここで流すと権限不足で止まる。
 * この後のマイグレーションは postgres（superuser ではない）で流すこと。
 */
export const hostedDefaultAclSql = (role = "postgres") => `
alter default privileges for role ${role} in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges for role ${role} in schema public grant references, trigger, truncate on tables to anon, authenticated, service_role;
alter default privileges for role ${role} in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role ${role} in schema public revoke all on functions from anon, authenticated, service_role;
alter default privileges for role ${role} revoke execute on functions from public;
`;
export function hostedDefaults() {
  const r = psql(hostedDefaultAclSql("postgres"));
  if (r.status !== 0) throw new Error(`ホスト版の既定権限の再現に失敗:\n${r.stderr}`);
  console.log("ホスト版と同じ既定権限にしました（postgres が作る表・シーケンス・関数）");
}

export function down() {
  if (!existsSync(ENV_FILE)) return;
  compose(["down", "-v", "--remove-orphans", "-t", "3"], { inherit: true });
}

const cmd = process.argv[2];
if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    if (cmd === "up") await up();
    else if (cmd === "migrate") migrate(process.argv[3]);
    else if (cmd === "down") down();
    else if (cmd === "test") {
      let code = 1;
      try {
        await up();
        // ホスト版と同じ条件: 既定権限をそろえ、postgres（superuser ではない）で流す
        hostedDefaults();
        migrate(undefined, "postgres");
        const t = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...(process.argv.slice(3).length ? process.argv.slice(3) : ["tests/real/*.test.mjs"])], { cwd: ROOT, stdio: "inherit", env: { ...process.env, REAL_STACK: "1" } });
        code = t.status ?? 1;
      } finally { down(); }
      process.exit(code);
    } else { console.error("使い方: up | migrate | down | test"); process.exit(2); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
