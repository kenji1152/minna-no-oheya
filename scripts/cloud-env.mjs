// クラウド検証の接続設定（.env.cloud.local の CLOUD_* など）を、ローカル専用の処理に持ち込まないための部品。
// リハーサル（隔離ローカル）の子プロセスにこれらが残ると、tests/cloud/target.mjs が実クラウドへ接続しうるため（Codex指摘3）。
export const CLOUD_ENV_KEYS = ["CLOUD_VERIFY_PROJECT_REF", "CLOUD_SUPABASE_URL", "CLOUD_SUPABASE_ANON_KEY", "CLOUD_SUPABASE_SERVICE_ROLE_KEY", "CLOUD_DATABASE_URL", "PGSSLROOTCERT", "DATABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"];
export const isCloudKey = (k) => k.startsWith("CLOUD_") || CLOUD_ENV_KEYS.includes(k);

/** 子プロセス用: クラウドの接続設定を除いた環境変数（元の env は変えない）。 */
export function localOnlyEnv(env = process.env, extra = {}) {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !isCloudKey(k)));
  return { ...out, ...extra };
}
export const presentCloudKeys = (env = process.env) => Object.keys(env).filter((k) => isCloudKey(k) && env[k]);
