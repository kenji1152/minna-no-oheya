// ローカルSupabase専用: 架空のログインユーザー2人を作り、seed.sql の「人」2名に結びつける。
// ⚠ Cloudでは実行していない（ローカルSupabaseが動かないため）。外部のSupabaseには接続しない。
// パスワードはGitに入れない。実行時にランダム生成し、.local/test-accounts.txt（git管理外・権限600）にだけ書く。
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=<`supabase status` の値> node scripts/seed-local-users.mjs
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const url = process.env.SUPABASE_URL ?? "";
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(url)) {
  console.error("SUPABASE_URL はローカル（127.0.0.1 / localhost）だけを許可します。中止。");
  process.exit(1);
}
if (!key) { console.error("SUPABASE_SERVICE_ROLE_KEY（ローカルの値）が必要です。中止。"); process.exit(1); }

const admin = createClient(url, key, { auth: { persistSession: false } });
const accounts = [
  { participant: "aaaaaaaa-0000-4000-8000-000000000001", email: "kenji-test@example.test" },
  { participant: "aaaaaaaa-0000-4000-8000-000000000002", email: "miki-test@example.test" },
];
const lines = [];
for (const a of accounts) {
  const password = randomBytes(18).toString("base64url");
  const { data, error } = await admin.auth.admin.createUser({ email: a.email, password, email_confirm: true });
  if (error) { console.error(`${a.email}: ${error.message}`); process.exit(1); }
  const { error: e2 } = await admin.from("participants").update({ auth_user_id: data.user.id }).eq("id", a.participant);
  if (e2) { console.error(`participants更新に失敗: ${e2.message}`); process.exit(1); }
  lines.push(`${a.email}\t${password}`);
}
mkdirSync(".local", { recursive: true });
writeFileSync(".local/test-accounts.txt", lines.join("\n") + "\n", { mode: 0o600 });
console.log("架空アカウントを2件作成しました。メールとパスワードは .local/test-accounts.txt（画面には出しません）。");
