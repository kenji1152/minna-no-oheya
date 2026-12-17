// クラウド検証の接続先（docs/cloud-verification.md §6）。
//  - ホスト版: CLOUD_SUPABASE_URL / CLOUD_SUPABASE_ANON_KEY / CLOUD_SUPABASE_SERVICE_ROLE_KEY / CLOUD_VERIFY_PROJECT_REF（値は .env.cloud.local に。コミットしない）
//  - リハーサル: REAL_STACK=1（scripts/real-stack.mjs が起動した隔離ローカルの実Supabase部品）。ホスト版の代わりにはならない
// 結果は .local/cloud-results/<時刻>-<種類>.json（Git管理外）に書く。URL・鍵・メール・パスワードは書かない。
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { createAdmin } from "../../scripts/admin-lib.mjs";
import { loadKeys } from "../../scripts/real-stack.mjs";

export function target(env = process.env) {
  if (env.CLOUD_SUPABASE_URL && env.REAL_STACK === "1") {
    throw new Error("CLOUD_SUPABASE_URL（実クラウド）と REAL_STACK=1（隔離ローカル）が両方指定されています。どちらに接続するか曖昧なので実行しません。");
  }
  if (env.CLOUD_SUPABASE_URL) {
    const t = { kind: "hosted", url: env.CLOUD_SUPABASE_URL, anonKey: env.CLOUD_SUPABASE_ANON_KEY, serviceKey: env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, cloudRef: env.CLOUD_VERIFY_PROJECT_REF };
    for (const k of ["anonKey", "serviceKey", "cloudRef"]) if (!t[k]) throw new Error(`ホスト版の検証には ${k} に当たる環境変数が必要です（docs/cloud-verification.md §6）`);
    return t;
  }
  if (env.REAL_STACK === "1") { const k = loadKeys(); return { kind: "local-real-stack", url: k.url, anonKey: k.anonKey, serviceKey: k.serviceKey }; }
  return null;
}

export const T = target();
export const SKIP = T ? false : "接続先がありません（CLOUD_SUPABASE_URL 等、または REAL_STACK=1）。ホスト版の検証は未実施として扱う";

export const adminClient = () => createAdmin({ url: T.url, serviceKey: T.serviceKey, cloudRef: T.cloudRef });
export const anonClient = () => createClient(T.url, T.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
export async function signedIn(email, password) {
  const c = anonClient();
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`ログイン失敗: ${error.message}`);
  return { client: c, session: data.session, userId: data.user.id };
}

// 1項目ずつの結果（名前・合否・所要時間・メモ）。PRには「どの接続先で・いつ・どのコミットで」を添えて写す。
const results = [];
const startedAt = new Date().toISOString();
export async function check(name, fn) {
  const t0 = Date.now();
  try { const note = await fn(); results.push({ name, ok: true, ms: Date.now() - t0, note: note ?? null }); }
  catch (e) { results.push({ name, ok: false, ms: Date.now() - t0, error: e.message }); throw e; }
}
export function writeResults(file = "access") {
  if (!T) return;
  let commit = "unknown";
  try { commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
  mkdirSync(".local/cloud-results", { recursive: true, mode: 0o700 });
  const out = `.local/cloud-results/${startedAt.replace(/[:.]/g, "-")}-${T.kind}-${file}.json`;
  writeFileSync(out, JSON.stringify({ target: T.kind, commit, startedAt, finishedAt: new Date().toISOString(), results }, null, 2), { mode: 0o600 });
  console.log(`結果: ${out}（target=${T.kind} commit=${commit.slice(0, 7)} ok=${results.filter((r) => r.ok).length}/${results.length}）`);
}
