// PR #15 の実クラウドで見つかった差: ホスト版 Supabase の新しいプロジェクトでは、postgres が作る表に
// anon / authenticated / service_role の読み書きの既定権限が付かない。harness.mjs はこの既定権限を再現している。
// ここでは、フェーズ2の状態で管理用キーが部屋を作れない（実クラウドと同じ失敗）こと、
// 20261216000003 で必要な分だけ付くこと（広げすぎない）、事前確認（cloud:preflight）の判定を確かめる。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { applyPending, listLocalMigrations } from "../../scripts/migrate-lib.mjs";
import { privilegeChecks, readPrivileges } from "../../scripts/cloud-preflight.mjs";
import { createTestDb } from "./harness.mjs";

const PHASE2_LAST = "20261216000002";
const GRANTS = "20261216000003";
const local = listLocalMigrations();
const dbs = [];
after(async () => { for (const d of dbs) await d.drop(); });

const asRole = async (c, role, sql, params = []) => {
  await c.query("begin");
  try { await c.query(`set local role ${role}`); return await c.query(sql, params); }
  finally { await c.query("rollback"); }
};
const byName = (checks) => Object.fromEntries(checks.map((x) => [x.name, x]));

test("フェーズ2の状態（ホスト版と同じ既定権限）では、管理用キーで部屋を作れない（実クラウドの失敗の再現）。事前確認は「DB更新で付く」と出し、適用済みなのに無ければ NG にする", async () => {
  const d = await createTestDb({ migrateThrough: PHASE2_LAST }); dbs.push(d);
  await assert.rejects(asRole(d.setup, "service_role", "insert into public.rooms (name) values ('架空の部屋') returning id"), /permission denied for table rooms/);
  await assert.rejects(asRole(d.setup, "service_role", "select id from public.invitations"), /permission denied for table invitations/);
  const rows = await readPrivileges(d.setup);
  const phase12 = local.filter((m) => m.version <= PHASE2_LAST).map((m) => m.version);
  const before = byName(privilegeChecks(rows, phase12));
  assert.equal(before["DB: 管理用キー（service_role）に必要な表の権限がある"].pass, null, "DB更新の前は SKIP（未適用の版で付く）");
  assert.match(before["DB: 管理用キー（service_role）に必要な表の権限がある"].detail, /rooms:INSERT/);
  assert.equal(before["DB: ログイン中の人（authenticated）に必要な表の権限がある"].pass, true, "フェーズ1〜2 の明示の grant だけで足りている");
  // 記録上は適用済みなのに権限が無い（手で消された・別の方法で流した）なら NG
  assert.equal(privilegeChecks(rows, [...phase12, GRANTS])[0].pass, false);
});

test("20261216000003 の後: 管理スクリプトが使う操作（部屋・AI参加者・メンバーの作成、一覧）はでき、更新・削除はできない。anon / authenticated は変わらない", async () => {
  const d = await createTestDb({ migrateThrough: PHASE2_LAST }); dbs.push(d);
  const anonBefore = (await readPrivileges(d.setup)).filter((x) => x.role !== "service_role");
  assert.deepEqual(await applyPending(d.setup, local.filter((m) => m.version === GRANTS)), [GRANTS]);
  const c = d.setup;
  await c.query("begin");
  try {
    await c.query("set local role service_role");
    const room = (await c.query("insert into public.rooms (name) values ('架空の部屋') returning id")).rows[0];
    const ai = (await c.query("insert into public.participants (kind, display_name, status) values ('agent', '架空のAI', 'unconnected') returning id")).rows[0];
    await c.query("insert into public.room_members (room_id, participant_id) values ($1, $2)", [room.id, ai.id]);
    await c.query("select id, state from public.invitations");
    await c.query("select id from public.messages");
  } finally { await c.query("rollback"); }
  for (const sql of [
    "update public.participants set display_name = 'x'",
    "delete from public.room_members",
    "update public.messages set body = 'x'",
    "delete from public.invitations",
    "insert into public.invitations (room_id, participant_id, handle) values (gen_random_uuid(), gen_random_uuid(), 'x')",
    "select id from public.access_audit",
  ]) await assert.rejects(asRole(c, "service_role", sql), /permission denied/, sql);
  const anonAfter = (await readPrivileges(c)).filter((x) => x.role !== "service_role");
  assert.deepEqual(anonAfter, anonBefore, "anon / authenticated の権限は変わらない");
});

test("全部を流した後: 事前確認の権限の項目がすべて OK。ログイン中の人に書き込み権限が付いていれば NG を出す", async () => {
  const d = await createTestDb(); dbs.push(d);
  const applied = local.map((m) => m.version);
  const checks = privilegeChecks(await readPrivileges(d.setup), applied);
  assert.deepEqual(checks.filter((x) => x.pass !== true), [], JSON.stringify(checks));
  // 失敗する例: 書き込み権限が付いてしまった（既定権限が「全部付与」の環境で、明示の revoke を忘れた場合など）
  await d.setup.query("begin");
  try {
    await d.setup.query("grant update on public.messages to authenticated; grant select on public.rooms to anon; grant delete on public.participants to service_role");
    const bad = byName(privilegeChecks(await readPrivileges(d.setup), applied));
    assert.equal(bad["DB: ログイン中の人は表を直接書き換えられない（関数経由だけ）"].pass, false);
    assert.match(bad["DB: ログイン中の人は表を直接書き換えられない（関数経由だけ）"].detail, /messages:UPDATE/);
    assert.equal(bad["DB: 未ログイン（anon）は表を読み書きできない"].pass, false);
    assert.equal(bad["DB: 管理用キーも表を直接更新・削除できない（関数経由だけ）"].pass, false);
  } finally { await d.setup.query("rollback"); }
});
