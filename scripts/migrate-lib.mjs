// DB更新（マイグレーション）の共通部品。クラウド検証用DB・隔離ローカルDBの両方で同じ手順を使う（docs/cloud-verification.md §4）。
// 方針:
//  - リセットしない。適用済みは二度と流さない。順番は supabase/migrations のファイル名（14桁の版）だけで決める。
//  - 追加だけ（データを消す・表や列を落とす文を含むマイグレーションは、流す前に止める）。
//  - 1本ずつ1トランザクション。失敗したらその1本は丸ごと巻き戻り、記録もされず、そこで止まる（後続は流さない）。
//  - 適用の記録は Supabase CLI と同じ表 supabase_migrations.schema_migrations（version / statements / name）に残す。
//  - 前後で「既存の投稿・投稿者・順番」の指紋を取り、1件でも変わっていたら失敗にする（本文は md5 にしてから比べ、表示しない）。
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../supabase/migrations");
const FILE_RE = /^(\d{14})_([a-z0-9_]+)\.sql$/;

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** リポジトリのマイグレーション一覧（版の昇順）。名前の形が違うファイルがあれば止める。 */
export function listLocalMigrations(dir = MIGRATIONS_DIR) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  return files.map((file) => {
    const m = FILE_RE.exec(file);
    if (!m) throw new Error(`マイグレーションの名前が規則（14桁の版_英小文字.sql）と違います: ${file}`);
    const sql = readFileSync(path.join(dir, file), "utf8");
    return { version: m[1], name: m[2], file, sql, sha: sha256(sql) };
  });
}

/**
 * SQL を、文字列・コメント・ドル引用を区別しながら読む（正規表現で一括置換すると、文字列の中の -- などで検査をすり抜けうるため）。
 * 返すもの:
 *  - top: トップレベルの文だけ（コメントは除去、文字列は ''、ドル引用の本体は $body$ に置き換え）
 *  - doBodies: 即時実行される DO ブロックの本体（関数定義の本体と違い、適用時にその場で実行される）
 */
export function analyzeSql(sql) {
  let top = "", i = 0;
  const doBodies = [];
  const n = sql.length;
  while (i < n) {
    const c = sql[i], d = sql[i + 1];
    if (c === "-" && d === "-") { while (i < n && sql[i] !== "\n") i++; top += " "; continue; }
    if (c === "/" && d === "*") { let depth = 0; do { if (sql[i] === "/" && sql[i + 1] === "*") { depth++; i += 2; } else if (sql[i] === "*" && sql[i + 1] === "/") { depth--; i += 2; } else i++; } while (i < n && depth > 0); top += " "; continue; }
    if (c === "'" ) { i++; while (i < n) { if (sql[i] === "'" && sql[i + 1] === "'") i += 2; else if (sql[i] === "'") { i++; break; } else i++; } top += "''"; continue; }
    if (c === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close < 0) throw new Error(`閉じていないドル引用（${tag}）があります。解析できないため拒否します。`);
        const body = sql.slice(i + tag.length, close);
        const stmt = top.slice(top.lastIndexOf(";") + 1).replace(/\s+/g, " ").trim().toLowerCase();
        if (/^do(\s+language\s+[a-z_]+)?$/.test(stmt)) doBodies.push(body);
        top += " $body$ ";
        i = close + tag.length;
        continue;
      }
    }
    top += c; i++;
  }
  return { top: top.replace(/\s+/g, " ").toLowerCase(), doBodies };
}

/** トップレベルの、実行される文だけの文字列（コメントなし・文字列は ''・関数本体やDOの本体は $body$）。 */
export const executableText = (sql) => analyzeSql(sql).top;

/** DO の本体（PL/pgSQL）から、コメントだけを除く。文字列の中身は残す（execute 'truncate …' を見逃さないため）。 */
function doBodyText(body) {
  let out = "", i = 0;
  const n = body.length;
  while (i < n) {
    const c = body[i], d = body[i + 1];
    if (c === "-" && d === "-") { while (i < n && body[i] !== "\n") i++; out += " "; continue; }
    if (c === "/" && d === "*") { const e = body.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; out += " "; continue; }
    if (c === "'") { let j = i + 1; while (j < n) { if (body[j] === "'" && body[j + 1] === "'") j += 2; else if (body[j] === "'") { j++; break; } else j++; } out += body.slice(i, j); i = j; continue; }
    out += c; i++;
  }
  return out.replace(/\s+/g, " ").toLowerCase();
}

// 「追加だけ」の検査。データや表を消す文は、流す前に止める。
// 置き換え（drop policy / drop function / drop trigger / drop constraint → 同じ名前で作り直す）は、データを消さないので許す。
const DESTRUCTIVE = [
  [/\btruncate\b/, "TRUNCATE（全行削除）"],
  [/\bdelete\s+from\b/, "DELETE（行の削除）"],
  [/\bdrop\s+(table|schema|database|view|materialized\s+view|sequence|type|domain|extension|owned)\b/, "DROP TABLE/SCHEMA/VIEW 等（入れ物ごと削除）"],
  [/\balter\s+table\b[^;]*\bdrop\s+(column\b|(?!constraint\b)(?!default\b)(?!not\b)[a-z_"])/, "ALTER TABLE … DROP COLUMN（列の削除）"],
  [/\balter\s+table\b[^;]*\brename\b/, "RENAME（既存の名前の変更。古いアプリが動かなくなる）"],
  [/\balter\s+table\b[^;]*\balter\s+(column\s+)?[a-z_"]+\s+(set\s+data\s+)?type\b/, "列の型の変更（既存データを書き換える）"],
  // スキーマ省略（search_path で public を指す）・引用符つき・ONLY も含めて拾う（Codex 3回目の指摘: update rooms set last_seq = 0 がすり抜けた）
  [/\bupdate\s+(only\s+)?("?public"?\s*\.\s*)?"?(messages|participants|rooms|room_members|invitations|access_audit|room_read_state|image_purge_queue|agent_room_settings|agent_connections|agent_jobs|agent_events)"?(\s|$|\*)/, "既存の投稿・参加者・部屋・招待などの書き換え"],
  [/\breset\b|\bdb\s+reset\b/, "RESET"],
  [/\bvacuum\s+full\b|\bcluster\b/, "表の作り直し（長時間のロック）"],
];
// トランザクションの境界はスクリプトが持つ。マイグレーションの中で始めたり終えたりさせない。
const TX_CONTROL = /^(begin|commit|rollback|end|abort|start\s+transaction|savepoint|release|prepare\s+transaction|commit\s+prepared|rollback\s+prepared)\b/;
// DO の中の動的SQL（execute）は、中身を事前に読める形だけ許す: リテラル（または format の第1引数のリテラル）で、権限の付け外し・コメントだけ。
const DO_EXECUTE_OK = /^(grant|revoke|comment)\b/;

/**
 * DO 本体の execute を、式全体で確かめる（Codex 2回目の指摘: 先頭のリテラルだけ見ると、後ろの連結 'trun' || 'cate …' を見逃す）。
 * 許す形は次の2つだけで、直後は必ず ; で終わる（連結・変数・関数呼び出しの続きなし）:
 *   execute '<リテラル>';
 *   execute format('<リテラル>', 変数名, …);
 * リテラルは1文だけ（; を含まない）・先頭が grant / revoke / comment。
 */
function doExecutesAreStatic(t) {
  const outside = t.replace(/'(?:[^']|'')*'/g, (m) => "'" + "x".repeat(m.length - 2) + "'"); // 位置を保ったまま文字列の中身を消す
  const re = /\bexecute\b/g;
  let m;
  while ((m = re.exec(outside))) {
    const rest = t.slice(m.index);
    const shape = /^execute\s+(?:'((?:[^']|'')*)'|format\s*\(\s*'((?:[^']|'')*)'\s*(?:,\s*[a-z_][a-z0-9_]*\s*)*\))\s*;/.exec(rest);
    if (!shape) return false;
    const lit = (shape[1] ?? shape[2]).replace(/''/g, "'").trim();
    if (!DO_EXECUTE_OK.test(lit) || lit.includes(";")) return false;
  }
  return true;
}

export function lintAdditive(sql) {
  let a;
  try { a = analyzeSql(sql); } catch (e) { return [e.message]; }
  const out = DESTRUCTIVE.filter(([re]) => re.test(a.top)).map(([, why]) => why);
  const stmts = a.top.split(";").map((x) => x.trim()).filter(Boolean);
  if (stmts.some((x) => TX_CONTROL.test(x))) out.push("トランザクション制御（BEGIN/COMMIT/ROLLBACK/SAVEPOINT 等。境界は db-update が持つ）");
  for (const body of a.doBodies) {
    const t = doBodyText(body);
    for (const [re, why] of DESTRUCTIVE) if (re.test(t)) out.push(`DO ブロックの中: ${why}`);
    if (/\$[a-z_]*\$/.test(t)) out.push("DO ブロックの中のドル引用（中身を事前に検査できない）");
    if (!doExecutesAreStatic(t)) out.push("DO ブロックの中の動的SQL（execute）。中身を事前に検査できる grant/revoke/comment の、1文だけのリテラル（連結・変数なし）だけ許す");
  }
  return [...new Set(out)];
}

// 既に手で流してあり、記録が無いDB（例: real-stack の psql で作ったフェーズ2相当のDB）を、記録だけ合わせるための目印。
// 目印が無い版は「記録だけ付ける（baseline）」ことができない（必ず流す）。
export const PROBES = {
  "20261215000001": "select to_regclass('public.messages') is not null and to_regprocedure('public.whoami()') is not null",
  "20261216000001": "select to_regclass('public.invitations') is not null",
  "20261216000002": "select to_regclass('public.room_author_profiles') is not null",
  // 管理用キーの表の権限（ホスト版の既定権限では付かない。supabase_admin が作ったローカルDBでは既定で付いているので「ある」になる）
  "20261216000003": "select case when to_regclass('public.invitations') is null then false else has_table_privilege('service_role', 'public.rooms', 'INSERT') and has_table_privilege('service_role', 'public.invitations', 'SELECT') end",
  "20261217000001": "select to_regclass('public.room_read_state') is not null",
  "20261217000002": "select to_regclass('public.image_purge_queue') is not null",
  "20261217000003": "select to_regprocedure('public.is_signing_operation()') is not null",
  "20261217000004": "select to_regclass('public.agent_jobs') is not null",
  // 0005 は agent_reply の置き換えだけ（表は増えない）。置き換え後の関数にある共有ロックを目印にする。
  "20261217000005": "select coalesce(position('for share of m' in pg_get_functiondef(to_regprocedure('public.agent_reply(text,uuid,text)'))) > 0, false)",
  // 作業票 #17（@AI なしの会話参加・AI の既読）: 上限の表を目印にする
  "20261220000001": "select to_regclass('public.agent_limits') is not null",
  // 作業票 #17・PR B（通知）: 端末の登録の表を目印にする
  "20261221000001": "select to_regclass('public.push_subscriptions') is not null",
  // アイコンの写真（2026-12-21）: 今のアイコンの表を目印にする
  "20261222000001": "select to_regclass('public.participant_avatars') is not null",
  // 黒板（2026-12-22）: 黒板の表を目印にする
  "20261223000001": "select to_regclass('public.board_notes') is not null",
  // プロジェクトごとのお部屋（2026-12-22）: 部屋を作る関数を目印にする
  "20261224000001": "select to_regprocedure('public.create_room(text,uuid)') is not null",
};

const TRACK_DDL = `
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text not null primary key, statements text[], name text);`;

export async function readApplied(client) {
  const exists = (await client.query("select to_regclass('supabase_migrations.schema_migrations') is not null as e")).rows[0].e;
  if (!exists) return [];
  return (await client.query("select version, name, statements from supabase_migrations.schema_migrations order by version")).rows;
}

/**
 * 適用済みとリポジトリを突き合わせる。
 * - 適用済みは、リポジトリの先頭から隙間なく並んでいなければならない（途中に抜け・順番違い・リポジトリに無い版 → 止める）。
 * - このスクリプトが記録したもの（statements が1要素）は、中身が今のファイルと同じでなければならない（適用後の書き換え → 止める）。
 */
export function plan(local, applied, { through } = {}) {
  const problems = [];
  const localByVersion = new Map(local.map((m) => [m.version, m]));
  for (const a of applied) if (!localByVersion.has(a.version)) problems.push(`DBに記録があるが、リポジトリに無い版: ${a.version}（別のブランチ・別の環境のDBの可能性）`);
  const appliedSet = new Set(applied.map((a) => a.version));
  let seenGap = false;
  for (const m of local) {
    if (appliedSet.has(m.version)) {
      if (seenGap) problems.push(`順番違い: ${m.version} は適用済みなのに、それより前の版が未適用`);
    } else seenGap = true;
  }
  for (const a of applied) {
    const m = localByVersion.get(a.version);
    if (m && Array.isArray(a.statements) && a.statements.length === 1 && sha256(a.statements[0]) !== m.sha) {
      problems.push(`適用後にファイルが書き換えられています: ${m.file}（既存の版は書き換えず、新しい版を足してください）`);
    }
  }
  if (through && !localByVersion.has(through)) problems.push(`--through の版がリポジトリにありません: ${through}`);
  const pending = local.filter((m) => !appliedSet.has(m.version) && (!through || m.version <= through));
  const lint = pending.map((m) => ({ file: m.file, violations: lintAdditive(m.sql) })).filter((x) => x.violations.length);
  for (const l of lint) problems.push(`追加だけではない文があります: ${l.file}: ${l.violations.join(" / ")}`);
  return { pending, problems, applied: applied.map((a) => a.version) };
}

/**
 * 既存の投稿・投稿者・順番の指紋（本文は md5 にして混ぜる。本文そのものは返さない）。
 * messages が無いDB（何も流していない）では null。
 */
const PROTECTED_TABLES = [
  ["rooms", "concat_ws('|', t.id, t.name, t.last_seq)"], // last_seq は次の seq の採番に使う（巻き戻ると新しい投稿が seq の重複で送れなくなる）
  ["room_members", "concat_ws('|', t.room_id, t.participant_id, t.state)"],
  ["invitations", "concat_ws('|', t.id, t.room_id, t.participant_id, t.state)"],
  ["access_audit", "t.id::text"],
  ["room_read_state", "concat_ws('|', t.room_id, t.participant_id, t.last_read_seq)"],
  ["image_purge_queue", "t.path"],
];
export async function snapshot(client) {
  const has = (await client.query("select to_regclass('public.messages') is not null as e")).rows[0].e;
  if (!has) return null;
  const r = (await client.query(`
    select count(*)::int as messages,
           coalesce(md5(string_agg(concat_ws('|', id, room_id, sender_id, seq, extract(epoch from created_at)::text, md5(body), reply_to_id), ',' order by room_id, seq)), '') as digest
    from public.messages`)).rows[0];
  const p = (await client.query(`
    select count(*)::int as participants,
           coalesce(md5(string_agg(concat_ws('|', id, kind, display_name, auth_user_id), ',' order by id)), '') as digest
    from public.participants`)).rows[0];
  const rooms = (await client.query(`
    select coalesce(json_agg(json_build_object('room_id', room_id, 'count', n, 'max_seq', mx) order by room_id), '[]'::json) as v
    from (select room_id, count(*)::int n, max(seq)::int mx from public.messages group by room_id) x`)).rows[0].v;
  // 投稿・参加者以外の既存の記録（部屋・メンバー・招待・変更ログ・既読・画像の宿題）も、行の鍵と状態で指紋を取る（Codex 2回目の指摘）。
  // 列の追加では変わらないよう、全列ではなく鍵と主要な列だけを使う。まだ無い表は対象外。
  const tables = {};
  for (const [name, expr] of PROTECTED_TABLES) {
    if (!(await client.query(`select to_regclass('public.${name}') is not null as e`)).rows[0].e) continue;
    const q = (await client.query(`select count(*)::int as n, coalesce(md5(string_agg(${expr}, ',' order by ${expr})), '') as d from public.${name} t`)).rows[0];
    tables[name] = `${q.n}:${q.d}`;
  }
  // 処理全体の前後比較（historyKept）用: 開始時にあった参加者と、部屋ごとの採番カウンタ
  const participantIds = (await client.query("select coalesce(array_agg(id::text order by id), '{}') as v from public.participants")).rows[0].v;
  const lastSeq = Object.fromEntries((await client.query("select id::text as id, last_seq::bigint::text as v from public.rooms")).rows.map((x) => [x.id, Number(x.v)]));
  return { messages: r.messages, messagesDigest: r.digest, participants: p.participants, participantsDigest: p.digest, rooms, tables, participantIds, lastSeq };
}

/**
 * 処理全体の前後比較（Codex 4回目の指摘）。更新前のアプリを動かしたまま流すと、その間の通常の投稿・既読・退室などで
 * 表全体の指紋は変わる。ここでは「開始時にあった行」だけを比べる:
 *  - 開始時の各部屋の最大 seq 以下の投稿（seq は部屋ごとに増える一方なので、これが開始時にあった投稿の全部）が1件も変わらない
 *  - 開始時にいた参加者が1人も消えず・変わらない
 *  - 部屋の採番カウンタ（last_seq）が減っていない（増えるのは通常の投稿）
 * 1本ごとの厳密な比較は applyPending が同じスナップショットの中で行う。
 */
export async function historyKept(client, before) {
  return consistentSnapshot(client, (c) => historyKeptIn(c, before));
}

/**
 * トランザクションの外で指紋を取るとき用（db-update の開始時など）。snapshot() は複数の問い合わせなので、
 * 読み取り専用の REPEATABLE READ にまとめ、途中で投稿がコミットされても件数・ダイジェスト・部屋ごとの最大 seq が
 * 同じ時点のものになるようにする（Codex 5回目の指摘）。
 */
export async function consistentSnapshot(client, fn = snapshot) {
  await client.query("begin isolation level repeatable read read only");
  try {
    const v = await fn(client);
    await client.query("commit");
    return v;
  } catch (e) { await client.query("rollback").catch(() => {}); throw e; }
}

async function historyKeptIn(client, before) {
  if (!before) return { ok: true, problems: [], newMessages: 0 };
  const problems = [];
  const bounds = JSON.stringify(before.rooms.map((x) => ({ room_id: x.room_id, max_seq: x.max_seq })));
  const m = (await client.query(`
    select count(*)::int as n,
           coalesce(md5(string_agg(concat_ws('|', m.id, m.room_id, m.sender_id, m.seq, extract(epoch from m.created_at)::text, md5(m.body), m.reply_to_id), ',' order by m.room_id, m.seq)), '') as d
    from public.messages m join json_to_recordset($1::json) as b(room_id uuid, max_seq bigint) on b.room_id = m.room_id and m.seq <= b.max_seq`, [bounds])).rows[0];
  if (m.n !== before.messages || m.d !== before.messagesDigest) problems.push("開始時にあった投稿が変わった・消えた");
  const p = (await client.query(`
    select count(*)::int as n, coalesce(md5(string_agg(concat_ws('|', id, kind, display_name, auth_user_id), ',' order by id)), '') as d
    from public.participants where id = any($1::uuid[])`, [before.participantIds ?? []])).rows[0];
  if (p.n !== before.participants || p.d !== before.participantsDigest) problems.push("開始時にいた参加者が変わった・消えた");
  const now = Object.fromEntries((await client.query("select id::text as id, last_seq::bigint::text as v from public.rooms")).rows.map((x) => [x.id, Number(x.v)]));
  for (const [id, v] of Object.entries(before.lastSeq ?? {})) if (!(id in now) || now[id] < v) problems.push(`部屋 ${id} の採番カウンタが消えた・減った`);
  const total = (await client.query("select count(*)::int as n from public.messages")).rows[0].n;
  return { ok: problems.length === 0, problems, newMessages: total - m.n };
}

export function sameHistory(before, after) {
  if (!before) return true; // 何も無かったDB
  if (!after || before.messages !== after.messages || before.messagesDigest !== after.messagesDigest
    || before.participants !== after.participants || before.participantsDigest !== after.participantsDigest) return false;
  // 前にあった表は、後でも同じでなければならない（新しく作られた表は比べない）
  return Object.entries(before.tables ?? {}).every(([k, v]) => (after.tables ?? {})[k] === v);
}

/**
 * 1本ずつ1トランザクションで流す。失敗した1本は丸ごと巻き戻り、そこで止める。
 * 二重の守り:
 *  - 流す前: lintAdditive（追加だけ・トランザクション制御なし）を、計画（plan）とは別にここでも必ず確かめる
 *  - 流した後・コミットの前: 自分のトランザクションの中にまだいること（目印）と、既存の投稿・投稿者の指紋が同じことを確かめ、違えば巻き戻す
 * 指紋の前後は REPEATABLE READ の同じスナップショットで取る。更新前のアプリが動いていて、その間に誰かの投稿がコミットされても
 * それは見えず、違いはマイグレーション自身の変更だけになる（Codex 4回目の指摘）。
 * 二重実行を防ぐロックは、トランザクションより前にセッション単位で取る（スナップショットが他の実行の適用済みの記録を必ず含むように）。
 */
export async function applyPending(client, pending, { log = () => {}, lockTimeout = "10s", statementTimeout = "5min", lint = true } = {}) {
  if (lint) {
    const bad = pending.map((m) => ({ file: m.file, v: lintAdditive(m.sql) })).filter((x) => x.v.length);
    if (bad.length) throw Object.assign(new Error(`追加だけではない文があるため、1本も流していません: ${bad.map((b) => `${b.file}: ${b.v.join(" / ")}`).join("; ")}`), { done: [] });
  }
  const done = [];
  const inOurTx = async () => {
    try { return (await client.query("select current_setting('minna.migrating', true) as v")).rows[0].v === "on"; }
    catch (e) { return e.code === "25P02"; } // 失敗した自分のトランザクションの中（まだ巻き戻せる）
  };
  if (!pending.length) return done;
  // 同時に2人が流さないように（同じDBへの二重実行は、片方が待ってから「適用済み」を見て何もしない）
  const prevLockTimeout = (await client.query("select current_setting('lock_timeout') as v")).rows[0].v;
  try {
    await client.query("select set_config('lock_timeout', $1, false)", [lockTimeout]);
    await client.query(`select pg_advisory_lock(${MIGRATE_LOCK})`);
  } catch (e) {
    throw Object.assign(new Error(`ほかの更新が実行中のため、1本も流していません: ${e.message}`), { done: [] });
  } finally {
    await client.query("select set_config('lock_timeout', $1, false)", [prevLockTimeout]).catch(() => {});
  }
  try {
    await client.query(TRACK_DDL); // 記録の表の用意もロックの後（同時に2つ流したときの作成の競合を避ける）
    for (const m of pending) {
      const t0 = Date.now();
      await client.query("begin isolation level repeatable read");
      try {
        await client.query("select set_config('minna.migrating', 'on', true)");
        await client.query(`set local lock_timeout = '${lockTimeout}'`);
        await client.query(`set local statement_timeout = '${statementTimeout}'`);
        const already = (await client.query("select 1 from supabase_migrations.schema_migrations where version = $1", [m.version])).rowCount;
        if (already) { await client.query("rollback"); log(`skip ${m.file}（他の実行が先に適用済み）`); continue; }
        const s0 = await snapshot(client);
        await client.query(m.sql);
        if (!(await inOurTx())) throw Object.assign(new Error("マイグレーションの中でトランザクションが終わりました"), { escaped: true });
        if (!sameHistory(s0, await snapshot(client))) throw new Error("既存の投稿・投稿者・順番の指紋が変わるため、コミットせずに巻き戻しました");
        await client.query("insert into supabase_migrations.schema_migrations (version, statements, name) values ($1, $2, $3)", [m.version, [m.sql], m.name]);
        await client.query("commit");
        done.push(m.version);
        log(`applied ${m.file} (${Date.now() - t0}ms)`);
      } catch (e) {
        const contained = !e.escaped && (await inOurTx());
        await client.query("rollback").catch(() => {});
        const err = new Error(contained
          ? `${m.file} の適用に失敗しました。この1本は巻き戻り、記録もしていません。後続は流していません: ${e.message}`
          : `${m.file} の適用に失敗しました。マイグレーションの中でトランザクションが終わったため、途中の変更が巻き戻っていない可能性があります（記録はしていません。後続は流していません）。docs/cloud-verification.md §5 で止めてください: ${e.message}`);
        err.version = m.version; err.done = done; err.contained = contained;
        throw err;
      }
    }
  } finally {
    await client.query(`select pg_advisory_unlock(${MIGRATE_LOCK})`).catch(() => {});
  }
  return done;
}
const MIGRATE_LOCK = "hashtext('minna-no-oheya:migrate')";

/** 記録の無いDBに、目印で確かめた版だけ「適用済み」の記録を付ける（SQLは流さない）。 */
export async function baseline(client, local, through, { log = () => {} } = {}) {
  const applied = await readApplied(client);
  if (applied.length) throw new Error("すでに適用の記録があります。baseline は記録の無いDBにだけ使えます。");
  const targets = local.filter((m) => m.version <= through);
  if (!targets.length || targets.at(-1).version !== through) throw new Error(`--through の版がリポジトリにありません: ${through}`);
  for (const m of local) {
    const probe = PROBES[m.version];
    const present = probe ? Object.values((await client.query(probe)).rows[0])[0] : null;
    if (m.version <= through) {
      if (!probe) throw new Error(`${m.file} には目印が無いため、記録だけを付けられません（流して適用してください）。`);
      if (present !== true) throw new Error(`${m.file} がDBに見当たりません。--through が実際のDBより先です。`);
    } else if (present === true) {
      throw new Error(`${m.file} がすでにDBにあるようです。--through が実際のDBより手前です。`);
    }
  }
  await client.query("begin");
  try {
    await client.query(TRACK_DDL);
    for (const m of targets) await client.query("insert into supabase_migrations.schema_migrations (version, statements, name) values ($1, $2, $3)", [m.version, [m.sql], m.name]);
    await client.query("commit");
  } catch (e) { await client.query("rollback").catch(() => {}); throw e; }
  for (const m of targets) log(`baseline ${m.file}`);
  return targets.map((m) => m.version);
}

/**
 * 接続先の「名前」（確認用）。誤った接続先に流さないため、CLIは --confirm にこの値を要求する。
 *  - Supabase の直接接続 db.<ref>.supabase.co → <ref>
 *  - Supabase の Session pooler（ユーザー名 postgres.<ref>）→ <ref>
 *  - 127.0.0.1 / localhost / Unixソケット → local:<DB名>
 */
export function targetName(connectionString) {
  const u = new URL(connectionString);
  const host = decodeURIComponent(u.hostname || u.searchParams.get("host") || "");
  const db = decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres";
  const direct = /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(host);
  if (direct) return direct[1];
  const pooled = /^postgres\.([a-z0-9]{20})$/.exec(decodeURIComponent(u.username));
  if (pooled && /\.pooler\.supabase\.com$/.test(host)) return pooled[1];
  if (!host || host === "127.0.0.1" || host === "localhost" || host.startsWith("/")) return `local:${db}`;
  return `host:${host}/${db}`;
}

/** Transaction pooler（:6543）は1本を1トランザクションで流す前提と合わないので使わない。 */
export function rejectUnsupported(connectionString) {
  const u = new URL(connectionString);
  if (/\.pooler\.supabase\.com$/.test(u.hostname) && u.port === "6543") {
    throw new Error("Transaction pooler（ポート6543）には対応しません。Session pooler（5432）か直接接続を使ってください。");
  }
}
