// クラウド検証の事前確認（何も変更しない）。docs/cloud-verification.md §3・§6。
//   node --env-file=.env.cloud.local scripts/cloud-preflight.mjs [--before-update] [--build]
//   --before-update: 新しいプロジェクトで DB 更新の前に実行するとき。マイグレーションが作るもの（room-images）が無くても NG にしない
// 確かめること:
//  1. 値の形: 公開用の値に管理用の鍵が混ざっていない／URLが CLOUD_VERIFY_PROJECT_REF のプロジェクトと一致
//  2. Auth: 公開登録・匿名ログインが閉じている（公開用キーで読める設定）
//  3. Storage: room-images が非公開で、上限・種類が想定どおり（管理用の鍵があれば）
//  4. DB: 適用済み・未適用の版（CLOUD_DATABASE_URL があれば）。storage.operation 関数の有無（署名URL拒否の前提の手がかり。実際の拒否は test:cloud で確かめる）
//  5. --build: .next/ に管理用の鍵・DB接続文字列が入っていない
// 出力に URL・鍵・接続文字列は出さない。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { PROJECT_REF } from "./admin-lib.mjs";

const results = [];
const ok = (name, pass, detail = "") => { results.push({ name, pass }); console.log(`${pass === true ? "OK  " : pass === null ? "SKIP" : "NG  "} ${name}${detail ? ` — ${detail}` : ""}`); };
const env = process.env;

export function keyKind(k) {
  if (!k) return "none";
  if (k.startsWith("sb_publishable_")) return "publishable";
  if (k.startsWith("sb_secret_")) return "secret";
  const parts = k.split(".");
  if (parts.length === 3) {
    try { return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")).role ?? "jwt-unknown"; } catch { return "jwt-unreadable"; }
  }
  return "unknown";
}

/**
 * room-images の確認。DB更新（マイグレーション）が作るので、DB更新の前（--before-update）は「無い」のが正常で SKIP（未確認）にする。
 * DB更新の後（既定）は、無ければ NG。あれば非公開・上限・種類を確かめる。どちらの段階でも、公開になっていれば NG。
 */
export function bucketChecks(b, { beforeUpdate = false } = {}) {
  if (b.error || !b.data) {
    return [{ name: beforeUpdate ? "Storage: room-images はまだ無い（DB更新で作られる。更新前は正常）" : "Storage: room-images がある（DB更新の後）", pass: beforeUpdate ? null : false, detail: b.error?.message ?? "" }];
  }
  return [
    { name: "Storage: room-images は非公開", pass: b.data.public === false },
    { name: "Storage: 上限 5MiB・JPEG/PNG/WebP のみ", pass: b.data.file_size_limit === 5242880 && JSON.stringify([...(b.data.allowed_mime_types ?? [])].sort()) === JSON.stringify(["image/jpeg", "image/png", "image/webp"]) },
  ];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const beforeUpdate = process.argv.includes("--before-update");
  if (beforeUpdate) console.log("段階: DB更新の前（マイグレーションが作るものは、無くても SKIP）");
  const ref = env.CLOUD_VERIFY_PROJECT_REF;
  const expectUrl = ref ? `https://${ref}.supabase.co` : null;
  ok("CLOUD_VERIFY_PROJECT_REF の形", !!ref && PROJECT_REF.test(ref));
  for (const k of ["NEXT_PUBLIC_SUPABASE_URL", "CLOUD_SUPABASE_URL"]) if (env[k] !== undefined) ok(`${k} が検証用プロジェクトのURL`, env[k].replace(/\/$/, "") === expectUrl);
  for (const k of ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "CLOUD_SUPABASE_ANON_KEY"]) if (env[k] !== undefined) {
    const kind = keyKind(env[k]); ok(`${k} は公開用キー`, kind === "anon" || kind === "publishable", `種類=${kind}`);
  }
  if (env.CLOUD_SUPABASE_SERVICE_ROLE_KEY !== undefined) { const kind = keyKind(env.CLOUD_SUPABASE_SERVICE_ROLE_KEY); ok("CLOUD_SUPABASE_SERVICE_ROLE_KEY は管理用キー", kind === "service_role" || kind === "secret", `種類=${kind}`); }
  ok("NEXT_PUBLIC_ で始まる値に管理用の鍵・DB接続文字列が無い", !Object.entries(env).some(([k, v]) => k.startsWith("NEXT_PUBLIC_") && v && (["service_role", "secret"].includes(keyKind(v)) || /^postgres(ql)?:\/\//.test(v))));

  const url = env.CLOUD_SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = env.CLOUD_SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (url && anon) {
    try {
      const s = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: anon } }).then((r) => r.json());
      ok("Auth: 公開登録が無効（Allow new users to sign up = off）", s.disable_signup === true);
      ok("Auth: 匿名ログインが無効", s.external?.anonymous_users !== true);
      ok("Auth: 電話番号ログインが無効", s.external?.phone !== true);
    } catch (e) { ok("Auth の設定を読めた", false, e.message); }
  } else ok("Auth の設定（URLと公開用キーが必要）", null);

  if (url && env.CLOUD_SUPABASE_SERVICE_ROLE_KEY && expectUrl && url.replace(/\/$/, "") === expectUrl) {
    const admin = createClient(url, env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const b = await admin.storage.getBucket("room-images");
    for (const r of bucketChecks(b, { beforeUpdate })) ok(r.name, r.pass, r.detail);
    const pub = (await admin.storage.listBuckets()).data?.filter((x) => x.public).map((x) => x.id) ?? [];
    ok("Storage: 公開バケットが無い", pub.length === 0, pub.length ? `公開: ${pub.length}件` : "");
  } else ok("Storage の設定（検証用プロジェクトの管理用キーが必要）", null);

  if (env.CLOUD_DATABASE_URL) {
    const { default: pg } = await import("pg");
    const { listLocalMigrations, plan, readApplied, rejectUnsupported, targetName } = await import("./migrate-lib.mjs");
    try {
      rejectUnsupported(env.CLOUD_DATABASE_URL);
      ok("CLOUD_DATABASE_URL が検証用プロジェクト", targetName(env.CLOUD_DATABASE_URL) === ref);
      const ssl = env.PGSSLROOTCERT ? { ca: readFileSync(env.PGSSLROOTCERT, "utf8"), rejectUnauthorized: true } : { rejectUnauthorized: false };
      const c = new pg.Client({ connectionString: env.CLOUD_DATABASE_URL, ssl }); await c.connect();
      try {
        const p = plan(listLocalMigrations(), await readApplied(c));
        ok("DB: 適用の記録とリポジトリが矛盾しない", p.problems.length === 0, `適用済み ${p.applied.length} / 未適用 ${p.pending.length}`);
        const op = (await c.query("select to_regprocedure('storage.operation()') is not null as v")).rows[0].v;
        ok("DB: storage.operation() がある（署名URL拒否の前提の手がかり）", op === true, op ? "" : "無い場合、20261217000003 が効かない可能性。test:cloud の結果で判断");
        const ver = (await c.query("select current_setting('server_version') v, current_user u")).rows[0];
        ok("DB: 接続ロール", ver.u === "postgres" || ver.u.startsWith("postgres"), `role=${ver.u} server=${ver.v}`);
        const rls = (await c.query("select count(*)::int n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity")).rows[0].n; // 表がまだ無い（DB更新の前）なら 0 件で通る
        ok("DB: public の全テーブルで RLS が有効", rls === 0, rls ? `${rls}件が無効` : "");
      } finally { await c.end(); }
    } catch (e) { ok("DB に接続できた", false, e.message); }
  } else ok("DB の確認（CLOUD_DATABASE_URL が必要）", null);

  if (process.argv.includes("--build")) {
    const secrets = [env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, env.CLOUD_DATABASE_URL].filter(Boolean);
    const dir = path.resolve(".next");
    if (!existsSync(dir)) ok(".next がある（先に build）", false);
    else {
      let hit = 0;
      const walk = (d) => { for (const f of readdirSync(d)) { const p = path.join(d, f); const st = statSync(p); if (st.isDirectory()) { if (f !== "cache") walk(p); } else if (st.size < 20e6) { const t = readFileSync(p, "latin1"); if (secrets.some((s) => t.includes(s)) || /service_role/.test(t) && p.includes(`${path.sep}static${path.sep}`)) hit++; } } };
      walk(dir);
      ok("ビルド結果に管理用の鍵・DB接続文字列が無い", hit === 0, hit ? `${hit}ファイル` : "");
    }
  }
  const ng = results.filter((r) => r.pass === false).length;
  console.log(`\n${ng ? `NG ${ng}件。docs/cloud-verification.md の該当手順を確認してください。` : "NGなし（SKIPは未確認として扱う）"}`);
  process.exitCode = ng ? 1 : 0;
}
