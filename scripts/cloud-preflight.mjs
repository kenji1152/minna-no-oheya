// クラウド検証の事前確認（何も変更しない）。docs/cloud-verification.md §3・§6。
//   node --env-file=.env.cloud.local scripts/cloud-preflight.mjs [--before-update] [--build]
//   --before-update: 新しいプロジェクトで DB 更新の前に実行するとき。マイグレーションが作るもの（room-images）が無くても NG にしない
// 確かめること:
//  1. 値の形: 公開用の値に管理用の鍵が混ざっていない／URLが CLOUD_VERIFY_PROJECT_REF のプロジェクトと一致
//  2. Auth: 公開登録・匿名ログインが閉じている（公開用キーで読める設定）
//  2'. 鍵が本当に有効か（形だけでなく、公開用キーは Auth の設定、管理用キーは Auth の管理APIを実際に読んで確かめる）
//  3. Storage: room-images が非公開で、上限・種類が想定どおり（管理用の鍵が有効なときだけ。無効なら「確認できない」NG）
//  4. DB: 適用済み・未適用の版（CLOUD_DATABASE_URL があれば）。storage.operation 関数の有無（署名URL拒否の前提の手がかり。実際の拒否は test:cloud で確かめる）
//     各ロール（service_role / authenticated / anon）の表の実効権限。ホスト版の既定権限では読み書きが付かないため（PR #15）
//     接続エラーの表示では、接続文字列のユーザー名・パスワード・ホストを伏せる
//  5. --build: .next/ に管理用の鍵・DB接続文字列が入っていない
// 出力に URL・鍵・接続文字列は出さない。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { PROJECT_REF } from "./admin-lib.mjs";
import { connectionStringProblems, redactDbError } from "./cloud-env.mjs";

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

/** 公開バケットの確認。一覧を読めなかった（鍵が無効など）ときは「無い」と見なさず NG にする。 */
export function publicBucketCheck(res) {
  if (res?.error || !Array.isArray(res?.data)) return { name: "Storage: 公開バケットが無い", pass: false, detail: `一覧を読めなかった${res?.error?.message ? `（${res.error.message}）` : ""}` };
  const pub = res.data.filter((x) => x.public).length;
  return { name: "Storage: 公開バケットが無い", pass: pub === 0, detail: pub ? `公開: ${pub}件` : "" };
}

/** 管理用キーが実際に有効か（Auth の管理APIで1件だけ読む。値は表示しない）。 */
export async function serviceKeyCheck(admin) {
  try {
    const r = await admin.auth.admin.listUsers({ page: 1, perPage: 1 });
    return { name: "管理用キーが有効（Auth の管理APIを読めた）", pass: !r.error, detail: r.error ? `${r.error.status ?? ""} ${r.error.message ?? ""}`.trim() : "" };
  } catch (e) { return { name: "管理用キーが有効（Auth の管理APIを読めた）", pass: false, detail: e.message }; }
}

/**
 * 各ロールの表の実効権限（マイグレーションが作る表だけ。人が管理画面で作った表は見ない）。
 * since: その権限を付けるマイグレーションの版。まだ適用していなければ「DB更新で付く」として SKIP にする。
 */
const T = { r1: "20261215000001", r2: "20261216000002", g: "20261216000003", p3a: "20261217000001", p3b: "20261217000002", p4b: "20261217000004" };
export const MANAGED_TABLES = { participants: T.r1, rooms: T.r1, room_members: T.r1, messages: T.r1, invitations: "20261216000001", access_audit: "20261216000001", room_author_profiles: T.r2, room_read_state: T.p3a, image_purge_queue: T.p3b,
  agent_room_settings: T.p4b, agent_connections: T.p4b, agent_jobs: T.p4b, agent_events: T.p4b };
export const REQUIRED_PRIVILEGES = [
  // 管理スクリプト・検証テスト（scripts/admin-lib.mjs・cloud-seed.mjs）
  ["service_role", "rooms", "SELECT", T.g], ["service_role", "rooms", "INSERT", T.g],
  ["service_role", "participants", "SELECT", T.g], ["service_role", "participants", "INSERT", T.g],
  ["service_role", "room_members", "SELECT", T.g], ["service_role", "room_members", "INSERT", T.g],
  ["service_role", "invitations", "SELECT", T.g], ["service_role", "messages", "SELECT", T.g],
  // AI の返信（フェーズ4B）: 状態の確認だけ。書き換えは関数経由
  ["service_role", "agent_room_settings", "SELECT", T.p4b], ["service_role", "agent_jobs", "SELECT", T.p4b],
  ["service_role", "agent_events", "SELECT", T.p4b], ["service_role", "agent_connections", "SELECT", T.p4b],
  // アプリ（ログイン中の人。行は RLS で絞る。participants は列単位）
  ["authenticated", "rooms", "SELECT", T.r1], ["authenticated", "room_members", "SELECT", T.r1], ["authenticated", "messages", "SELECT", T.r1],
  ["authenticated", "participants", "SELECT", T.r1], ["authenticated", "room_author_profiles", "SELECT", T.r2],
  ["authenticated", "room_read_state", "SELECT", T.p3a], ["authenticated", "image_purge_queue", "SELECT", T.p3b],
];
// 付いていてはいけない権限（書き換えは関数経由だけ）
export const FORBIDDEN_PRIVILEGES = [
  ...Object.keys(MANAGED_TABLES).flatMap((t) => ["SELECT", "INSERT", "UPDATE", "DELETE"].map((p) => ["anon", t, p])),
  ...Object.keys(MANAGED_TABLES).flatMap((t) => ["INSERT", "UPDATE", "DELETE"].map((p) => ["authenticated", t, p])),
  ...Object.keys(MANAGED_TABLES).flatMap((t) => ["UPDATE", "DELETE"].map((p) => ["service_role", t, p])),
];

/** DB から実効権限を読む（SELECT は列単位の権限も含めて見る）。表がまだ無ければ exists=false。 */
export async function readPrivileges(client) {
  const items = [...REQUIRED_PRIVILEGES.map(([r, t, p]) => [r, t, p]), ...FORBIDDEN_PRIVILEGES];
  const out = [];
  for (const [role, table, priv] of items) {
    const q = await client.query(`select to_regclass($2) is not null as e,
      case when to_regclass($2) is null or not exists (select 1 from pg_roles where rolname = $1) then null
           when $3 = 'SELECT' then has_any_column_privilege($1, $2, 'SELECT')
           else has_table_privilege($1, $2, $3) end as h`, [role, `public.${table}`, priv]);
    out.push({ role, table, priv, exists: q.rows[0].e, has: q.rows[0].h });
  }
  return out;
}

/** 実効権限の判定（純粋関数）。applied: 適用済みの版。 */
export function privilegeChecks(rows, applied = []) {
  const has = (r, t, p) => rows.find((x) => x.role === r && x.table === t && x.priv === p);
  const res = [];
  for (const [role, label] of [["service_role", "管理用キー（service_role）"], ["authenticated", "ログイン中の人（authenticated）"]]) {
    const need = REQUIRED_PRIVILEGES.filter(([r]) => r === role);
    const missing = need.filter(([r, t, p]) => { const x = has(r, t, p); return x && x.exists && x.has !== true; });
    const pendingOnly = missing.every(([, , , since]) => !applied.includes(since));
    const notYet = need.filter(([r, t, p]) => !has(r, t, p)?.exists).length;
    if (!missing.length) res.push({ name: `DB: ${label}に必要な表の権限がある`, pass: true, detail: notYet ? `まだ無い表 ${notYet}件はDB更新の後に確認` : "" });
    else res.push({ name: `DB: ${label}に必要な表の権限がある`, pass: pendingOnly ? null : false, detail: `${pendingOnly ? "DB更新（未適用の版）で付く: " : "足りない: "}${missing.map(([, t, p]) => `${t}:${p}`).join(" ")}` });
  }
  for (const [role, label] of [["anon", "未ログイン（anon）は表を読み書きできない"], ["authenticated", "ログイン中の人は表を直接書き換えられない（関数経由だけ）"], ["service_role", "管理用キーも表を直接更新・削除できない（関数経由だけ）"]]) {
    const bad = FORBIDDEN_PRIVILEGES.filter(([r]) => r === role).filter(([r, t, p]) => has(r, t, p)?.has === true);
    res.push({ name: `DB: ${label}`, pass: bad.length === 0, detail: bad.map(([, t, p]) => `${t}:${p}`).join(" ") });
  }
  return res;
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
      const r = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: anon } });
      ok("公開用キーが有効（Auth の設定を読めた）", r.status === 200, r.status === 200 ? "" : `HTTP ${r.status}`);
      const s = r.status === 200 ? await r.json() : {};
      ok("Auth: 公開登録が無効（Allow new users to sign up = off）", s.disable_signup === true);
      ok("Auth: 匿名ログインが無効", s.external?.anonymous_users !== true);
      ok("Auth: 電話番号ログインが無効", s.external?.phone !== true);
    } catch (e) { ok("Auth の設定を読めた", false, e.message); }
  } else ok("Auth の設定（URLと公開用キーが必要）", null);

  if (url && env.CLOUD_SUPABASE_SERVICE_ROLE_KEY && expectUrl && url.replace(/\/$/, "") === expectUrl) {
    const admin = createClient(url, env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    const kc = await serviceKeyCheck(admin);
    ok(kc.name, kc.pass, kc.detail);
    if (kc.pass) {
      const b = await admin.storage.getBucket("room-images");
      for (const r of bucketChecks(b, { beforeUpdate })) ok(r.name, r.pass, r.detail);
      const pb = publicBucketCheck(await admin.storage.listBuckets());
      ok(pb.name, pb.pass, pb.detail);
    } else ok("Storage の設定を確認できた（管理用キーが無効のため確認できない）", false);
  } else ok("Storage の設定（検証用プロジェクトの管理用キーが必要）", null);

  if (env.CLOUD_DATABASE_URL) {
    const { default: pg } = await import("pg");
    const { listLocalMigrations, plan, readApplied, rejectUnsupported, targetName } = await import("./migrate-lib.mjs");
    const shape = connectionStringProblems(env.CLOUD_DATABASE_URL);
    ok("CLOUD_DATABASE_URL の形（区切りは半角の : と @）", shape.length === 0, shape.join(" / "));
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
        for (const r of privilegeChecks(await readPrivileges(c), p.applied)) ok(r.name, r.pass, r.detail);
      } finally { await c.end(); }
    } catch (e) { ok("DB に接続できた", false, redactDbError(e.message, env.CLOUD_DATABASE_URL)); }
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
