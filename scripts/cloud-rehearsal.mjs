// ホスト版で行う手順（docs/cloud-verification.md §4・§6）を、隔離ローカルの実Supabase部品（Docker）で通しで試すリハーサル。
// ここで通っても「ローカルで通った」だけ。ホスト版Supabaseでの確認の代わりにはならない（結果の JSON にも local-real-stack と残る）。
//   1. 起動 → ホスト版の新しいプロジェクトと同じ既定権限にする → フェーズ2までを postgres ロールで流す（記録なし。ホスト版のSQLエディタ・CLIと同じロール）
//   2. scripts/db-update.mjs で status → baseline → 管理用キーの権限（20261216000003）まで apply（postgres ロールで接続。ホスト版と同じく superuser ではない）
//      その前は管理用キーで部屋を作れないこと（実クラウドで起きた失敗）も確かめる
//   3. 架空の部屋・架空の2人・架空の履歴を作る（scripts/cloud-seed.mjs と同じ部品）
//   4. 残りを apply。既存の投稿・投稿者・順番が同じで、新しい投稿が続くことを確かめる
//   5. tests/cloud（アクセス制御）を実行 → 必ず停止・削除
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import pg from "pg";
import { createAdmin } from "./admin-lib.mjs";
import { invitePeople, makeRoom, postHistory } from "./cloud-seed.mjs";
import { down, hostedDefaults, loadKeys, migrate, up } from "./real-stack.mjs";
import { localOnlyEnv, presentCloudKeys } from "./cloud-env.mjs";
import { privilegeChecks, readPrivileges } from "./cloud-preflight.mjs";

const PHASE2_LAST = "20261216000002";
const GRANTS = "20261216000003"; // 管理用キーの表の権限（ホスト版の既定権限では付かない）
// クラウドの接続設定が残っているシェルでも、子プロセスには渡さない（実クラウドへ接続して local-real-stack と記録するのを防ぐ）
const leaked = presentCloudKeys();
if (leaked.length) console.log(`[rehearsal] クラウドの接続設定 ${leaked.length}件（${leaked.join(", ")}）は子プロセスに渡しません`);
const log = (s) => console.log(`[rehearsal] ${new Date().toISOString()} ${s}`);
const steps = [];
// 記録に残すのは件数・seq など。架空アカウントのメール・パスワードは r.accounts に入るが、記録からは除く。
const safeNote = (r) => (r && typeof r === "object" ? Object.fromEntries(Object.entries(r).filter(([k]) => k !== "accounts")) : r);
const step = async (name, fn) => { const t0 = Date.now(); try { const r = await fn(); steps.push({ name, ok: true, ms: Date.now() - t0, ...(r ? { note: safeNote(r) } : {}) }); return r; } catch (e) { steps.push({ name, ok: false, ms: Date.now() - t0, error: e.message }); throw e; } };

async function rows(dbUrl) {
  const c = new pg.Client({ connectionString: dbUrl }); await c.connect();
  try { return (await c.query("select id, room_id, sender_id, seq, created_at, md5(body) b, reply_to_id from public.messages order by room_id, seq")).rows; }
  finally { await c.end(); }
}

let code = 1;
try {
  await step("stack-up", () => up());
  await step("hosted-default-privileges", () => { hostedDefaults(); }); // ホスト版の新しいプロジェクトと同じ既定権限（PR #15 の実クラウドで見つかった差）
  await step("migrate-through-phase2-as-postgres", () => { migrate(PHASE2_LAST, "postgres"); });
  const k = loadKeys();
  const admin = createAdmin({ url: k.url, serviceKey: k.serviceKey });
  const cli = (...args) => {
    const r = spawnSync(process.execPath, ["scripts/db-update.mjs", ...args], { encoding: "utf8", env: localOnlyEnv(process.env, { DATABASE_URL: k.dbUrlAsPostgres }) });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr);
    if (r.status !== 0) throw new Error(`db-update ${args[0]} が失敗 (exit ${r.status})`);
    return r.stdout;
  };
  await step("db-update-status", () => { cli("status"); });
  await step("db-update-baseline-phase2", () => { cli("baseline", "--confirm", "local:postgres", "--through", PHASE2_LAST); });
  // ホスト版と同じ既定権限では、管理用キーの表の権限（20261216000003）が無いと架空の部屋を作れない（PR #15 の実クラウドの失敗）
  await step("seed-blocked-before-grants", async () => {
    const r = await admin.from("rooms").insert({ name: "権限の確認" }).select().single();
    if (!r.error || !/permission denied/.test(r.error.message)) throw new Error(`権限が無いはずが作れた: ${r.error?.message ?? "成功"}`);
    return { error: r.error.message };
  });
  await step("db-update-apply-grants", () => { const out = cli("apply", "--confirm", "local:postgres", "--through", GRANTS); if (!/unchanged=true/.test(out)) throw new Error("指紋の一致が確認できない"); });
  const seeded = await step("seed-fictional-history", async () => {
    const room = await makeRoom(admin, "リハーサルの部屋");
    const pw = {};
    const ppl = await invitePeople(admin, room.id, ({ handle, password }) => { pw[handle] = password; });
    const accounts = ppl.map((p) => ({ ...p, password: pw[p.handle] }));
    const sent = await postHistory({ url: k.url, anonKey: k.anonKey }, room.id, accounts, 12);
    return { room: room.id, accounts, count: sent.length };
  });
  const before = await rows(k.dbUrl);
  await step("db-update-apply", () => { const out = cli("apply", "--confirm", "local:postgres"); if (!/unchanged=true/.test(out)) throw new Error("指紋の一致が確認できない"); });
  await step("preflight-privileges", async () => {
    // cloud:preflight の権限の項目と同じ判定を、更新後の実DB（ホスト版と同じ既定権限）にかける
    const c = new pg.Client({ connectionString: k.dbUrl }); await c.connect();
    try {
      const applied = (await c.query("select version from supabase_migrations.schema_migrations")).rows.map((r) => r.version);
      const checks = privilegeChecks(await readPrivileges(c), applied);
      const bad = checks.filter((x) => x.pass !== true);
      if (bad.length) throw new Error(`権限の確認が通らない: ${bad.map((x) => `${x.name} ${x.detail}`).join(" / ")}`);
      return { checks: checks.length };
    } finally { await c.end(); }
  });
  await step("history-unchanged", async () => {
    const after = await rows(k.dbUrl);
    if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error("既存の投稿が変わった");
    return { messages: after.length };
  });
  await step("new-post-continues", async () => {
    const last = Math.max(...before.filter((r) => r.room_id === seeded.room).map((r) => Number(r.seq)));
    const sent = await postHistory({ url: k.url, anonKey: k.anonKey }, seeded.room, seeded.accounts.map(({ email, password }) => ({ email, password })), 2);
    if (Number(sent[0].seq) !== last + 1 || Number(sent[1].seq) !== last + 2) throw new Error(`seq が続かない: ${last} → ${sent.map((s) => s.seq)}`);
    return { last_before: last, new: sent.map((s) => Number(s.seq)) };
  });
  await step("db-update-rerun-noop", () => { const out = cli("apply", "--confirm", "local:postgres"); if (!/未適用はありません/.test(out)) throw new Error("二度目に何か流れた"); });
  const t = await step("tests-cloud-access", () => {
    const r = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "tests/cloud/*.test.mjs"], { stdio: "inherit", env: localOnlyEnv(process.env, { REAL_STACK: "1" }) });
    if (r.status !== 0) throw new Error(`tests/cloud が失敗 (exit ${r.status})`);
  });
  code = 0;
} catch (e) {
  console.error(`[rehearsal] 失敗: ${e.message}`);
} finally {
  down();
  let commit = "unknown";
  try { commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
  mkdirSync(".local/cloud-results", { recursive: true, mode: 0o700 });
  const out = `.local/cloud-results/${new Date().toISOString().replace(/[:.]/g, "-")}-local-real-stack-rehearsal.json`;
  writeFileSync(out, JSON.stringify({ target: "local-real-stack", commit, steps }, null, 2), { mode: 0o600 });
  log(`結果: ${out} ok=${steps.filter((s) => s.ok).length}/${steps.length}`);
  process.exit(code);
}
