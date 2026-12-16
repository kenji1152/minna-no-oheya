// 合格条件3（作業票 #12）: フェーズ2相当の隔離DBにある架空の履歴を残したまま、リセットせず、追加のマイグレーションだけを順に流す。
// 既存の投稿・投稿者・順番が変わらず、新しい投稿が続くことを、本物のPostgreSQL（疑似Supabase）で確かめる。
// ここで通るのは「手順とSQLの性質」まで。ホスト版Supabaseでの実行は docs/cloud-verification.md §4 の手順で別に記録する。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { MIGRATIONS_DIR, applyPending, baseline, consistentSnapshot, historyKept, lintAdditive, listLocalMigrations, plan, readApplied, sameHistory, snapshot } from "../../scripts/migrate-lib.mjs";
import { asUser, createTestDb, seedFixture } from "./harness.mjs";

const PHASE2_LAST = "20261216000002"; // フェーズ2の最後の版（author_profiles）
const local = listLocalMigrations();
let db, f, history;

const send = (sub, room, body, reply = null) => asUser(db.setup, { sub }, (c) =>
  c.query("select * from public.send_message($1, $2, $3, $4)", [room, randomUUID(), body, reply]).then((r) => r.rows[0]));
const rows = async () => (await db.setup.query("select id, room_id, sender_id, seq, created_at, body, reply_to_id from public.messages order by room_id, seq")).rows;

before(async () => {
  // real-stack（psql で流しただけ・記録なし）と同じ状態の、フェーズ2相当のDB
  db = await createTestDb({ migrateThrough: PHASE2_LAST });
  f = await seedFixture(db);
  // 架空の履歴: 2人の往復・返信・改行・日本語・別の部屋
  const m1 = await send(f.authA, f.roomA, "架空の投稿1：おはようございます");
  await send(f.authB, f.roomA, "架空の投稿2：おはよう！\n今日もよろしく", m1.id);
  for (let i = 3; i <= 12; i++) await send(i % 2 ? f.authA : f.authB, f.roomA, `架空の投稿${i}`);
  await send(f.authOtherRoom, f.roomB, "別の部屋の架空の投稿");
  history = await rows();
});
after(async () => { await db?.drop(); });

test("フェーズ2相当のDB（記録なし）: 目印で確かめて記録だけ付け、残りの追加マイグレーションを順に流しても履歴は1件も変わらない", async () => {
  assert.equal(history.length, 13);
  assert.equal((await readApplied(db.setup)).length, 0, "最初は記録が無い（real-stack と同じ）");
  // 記録だけ付ける（SQLは流さない）。DBより先・手前の --through は拒否される
  await assert.rejects(baseline(db.setup, local, "20261217000001"), /DBに見当たりません/);
  await assert.rejects(baseline(db.setup, local, "20261215000001"), /すでにDBにある/);
  assert.equal((await readApplied(db.setup)).length, 0, "拒否されたときは記録も残らない");
  const marked = await baseline(db.setup, local, PHASE2_LAST);
  assert.deepEqual(marked, local.filter((m) => m.version <= PHASE2_LAST).map((m) => m.version));

  const before = await snapshot(db.setup);
  const p = plan(local, await readApplied(db.setup));
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.pending.map((m) => m.version), local.filter((m) => m.version > PHASE2_LAST).map((m) => m.version));
  const log = [];
  const done = await applyPending(db.setup, p.pending, { log: (s) => log.push(s) });
  assert.deepEqual(done, p.pending.map((m) => m.version), "版の昇順に1本ずつ");
  const after = await snapshot(db.setup);
  assert.ok(sameHistory(before, after), "既存の投稿・投稿者・順番の指紋が同じ");
  assert.deepEqual(await rows(), history, "全行（id・部屋・投稿者・seq・時刻・本文・返信先）が同じ");
  const kinds = (await db.setup.query("select distinct kind, deleted_at is null as alive, image_path is null as noimg from public.messages")).rows;
  assert.deepEqual(kinds, [{ kind: "text", alive: true, noimg: true }], "既存の投稿は text・取消なし・画像なしとして読める");
});

test("更新後も新しい投稿が続く（seq は欠番・重複なく続き、フェーズ3の機能も使える）", async () => {
  const lastA = Math.max(...history.filter((r) => r.room_id === f.roomA).map((r) => Number(r.seq)));
  const n = await send(f.authB, f.roomA, "更新後の架空の投稿");
  assert.equal(Number(n.seq), lastA + 1);
  const st = await asUser(db.setup, { sub: f.authA }, (c) => c.query("select * from public.send_stamp($1, $2, 'party')", [f.roomA, randomUUID()]).then((r) => r.rows[0]));
  assert.equal(Number(st.seq), lastA + 2); assert.equal(st.kind, "stamp");
  const rd = await asUser(db.setup, { sub: f.authA }, (c) => c.query("select public.mark_read($1, $2) as v", [f.roomA, st.seq]).then((r) => r.rows[0].v));
  assert.equal(Number(rd), Number(st.seq));
  const seen = await asUser(db.setup, { sub: f.authB }, (c) => c.query("select seq from public.messages where room_id = $1 order by seq", [f.roomA]).then((r) => r.rows.map((x) => Number(x.seq))));
  assert.deepEqual(seen, Array.from({ length: lastA + 2 }, (_, i) => i + 1), "相手から見ても 1..N が欠けずに並ぶ");
  // 部外者・無効化済みは、更新後も履歴を読めない
  for (const sub of [f.authC, f.authDisabled, f.authLeft, f.authRevoked]) {
    const n2 = await asUser(db.setup, { sub }, (c) => c.query("select count(*)::int n from public.messages where room_id = $1", [f.roomA]).then((r) => r.rows[0].n));
    assert.equal(n2, 0);
  }
});

test("もう一度流しても何も起きない（適用済みは二度と流さない）", async () => {
  const s0 = await snapshot(db.setup);
  const p = plan(local, await readApplied(db.setup));
  assert.deepEqual(p.pending, []);
  assert.deepEqual(await applyPending(db.setup, p.pending), []);
  assert.ok(sameHistory(s0, await snapshot(db.setup)));
});

test("途中の1本が失敗したら、その1本は丸ごと巻き戻り、記録されず、後続も流れない", async () => {
  const d2 = await createTestDb({ migrateThrough: PHASE2_LAST });
  const dir = mkdtempSync(path.join(tmpdir(), "minna-mig-"));
  try {
    const f2 = await seedFixture(d2);
    await asUser(d2.setup, { sub: f2.authA }, (c) => c.query("select public.send_message($1, $2, '失敗テストの架空の投稿')", [f2.roomA, randomUUID()]));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    // 壊れた版（途中まで成功してから失敗する）と、その後ろの版
    writeFileSync(path.join(dir, "29990101000001_broken.sql"), "create table public.should_not_exist (x int);\nselect 1/0;\n");
    writeFileSync(path.join(dir, "29990101000002_after.sql"), "create table public.should_not_exist_either (x int);\n");
    const mine = listLocalMigrations(dir);
    await baseline(d2.setup, mine, PHASE2_LAST);
    const s0 = await snapshot(d2.setup);
    const p = plan(mine, await readApplied(d2.setup));
    await assert.rejects(applyPending(d2.setup, p.pending), (e) => /29990101000001_broken\.sql/.test(e.message) && e.done.length === local.length - 3);
    const applied = (await readApplied(d2.setup)).map((a) => a.version);
    assert.ok(!applied.includes("29990101000001") && !applied.includes("29990101000002"), "失敗した版も後続も記録されない");
    assert.equal(applied.at(-1), local.at(-1).version, "失敗の手前までは適用済み");
    const t = (await d2.setup.query("select to_regclass('public.should_not_exist') a, to_regclass('public.should_not_exist_either') b")).rows[0];
    assert.deepEqual(t, { a: null, b: null }, "失敗した1本の途中までの変更も残らない");
    assert.ok(sameHistory(s0, await snapshot(d2.setup)));
    // 指紋が本当に変化を捉えることの確認（追記のみの制約を管理者権限で外して、1文字だけ書き換える）
    await d2.setup.query("set session_replication_role = replica");
    await d2.setup.query("update public.messages set body = body || '!' where seq = 1 and room_id = $1", [f2.roomA]);
    await d2.setup.query("set session_replication_role = origin");
    assert.equal(sameHistory(s0, await snapshot(d2.setup)), false, "本文が1文字変わっても検出する");
  } finally { rmSync(dir, { recursive: true, force: true }); await d2.drop(); }
});

test("CLI（scripts/db-update.mjs）: 接続先の名前を --confirm で確かめないと流さない。status は何も変えない", async () => {
  const d3 = await createTestDb({ migrateThrough: null });
  try {
    const cli = (...args) => spawnSync(process.execPath, ["scripts/db-update.mjs", ...args], { encoding: "utf8", env: { ...process.env, DATABASE_URL: d3.url } });
    const st = cli("status");
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, new RegExp(`target=local:${d3.name}`));
    assert.match(st.stdout, /applied=\(なし\)/);
    assert.ok(!st.stdout.includes(d3.url), "接続文字列は表示しない");
    const no = cli("apply", "--confirm", "local:somewhere-else");
    assert.notEqual(no.status, 0); assert.match(no.stderr, /--confirm/);
    assert.equal((await readApplied(d3.setup)).length, 0);
    const yes = cli("apply", "--confirm", `local:${d3.name}`, "--through", PHASE2_LAST);
    assert.equal(yes.status, 0, yes.stderr + yes.stdout);
    assert.deepEqual((await readApplied(d3.setup)).map((a) => a.version), local.filter((m) => m.version <= PHASE2_LAST).map((m) => m.version));
    const rest = cli("apply", "--confirm", `local:${d3.name}`);
    assert.equal(rest.status, 0, rest.stderr + rest.stdout);
    assert.match(rest.stdout, /unchanged=true/);
    assert.equal((await readApplied(d3.setup)).length, local.length);
  } finally { await d3.drop(); }
});

test("Codex指摘1・2の実行時の守り: 検査を通っても、コミット前に履歴の変化・トランザクションの終了を見つけて止める", async () => {
  const d4 = await createTestDb({ migrateThrough: null });
  const dir = mkdtempSync(path.join(tmpdir(), "minna-mig-"));
  try {
    const all = listLocalMigrations();
    await applyPending(d4.setup, all);
    const f4 = await seedFixture(d4);
    await asUser(d4.setup, { sub: f4.authA }, (c) => c.query("select public.send_message($1, $2, '守りのテストの架空の投稿')", [f4.roomA, randomUUID()]));
    const s0 = await snapshot(d4.setup);
    // (a) 検査では見えない経路（同じ本で定義した関数を呼ぶ）で投稿を書き換える → コミット前に指紋の違いで巻き戻す
    writeFileSync(path.join(dir, "29990101000001_sneaky.sql"), "create table public.sneaky_probe (x int);\ncreate function public.sneaky() returns void language plpgsql as $$ begin set local session_replication_role = replica; update public.messages set body = body || '!'; end $$;\nselect public.sneaky();\n");
    const sneaky = listLocalMigrations(dir);
    assert.deepEqual(lintAdditive(sneaky[0].sql), [], "このすり抜けは検査では見えない（だから実行時の守りが要る）");
    await assert.rejects(applyPending(d4.setup, sneaky), (e) => e.contained === true && /指紋が変わる/.test(e.message));
    assert.ok(sameHistory(s0, await snapshot(d4.setup)), "投稿は変わっていない");
    assert.equal((await d4.setup.query("select to_regclass('public.sneaky_probe') t")).rows[0].t, null, "同じ本の他の変更も残らない");
    assert.ok(!(await readApplied(d4.setup)).some((a) => a.version === "29990101000001"));
    // (b) BEGIN/COMMIT 入り: 計画でも applyPending でも、1本も流さずに止める
    rmSync(path.join(dir, "29990101000001_sneaky.sql"));
    writeFileSync(path.join(dir, "29990101000002_txn.sql"), "BEGIN; CREATE TABLE public.rollback_probe(x int); COMMIT; SELECT 1/0;\n");
    const txn = listLocalMigrations(dir);
    assert.match(plan(txn, []).problems.join(" "), /トランザクション制御/);
    await assert.rejects(applyPending(d4.setup, txn), /1本も流していません/);
    assert.equal((await d4.setup.query("select to_regclass('public.rollback_probe') t")).rows[0].t, null, "検査で止まり、表は作られない");
    // (c) 検査を外して無理に流した場合も、「巻き戻った」と偽らない（途中で終わったことを報告する）
    await assert.rejects(applyPending(d4.setup, txn, { lint: false }), (e) => e.contained === false && /巻き戻っていない可能性/.test(e.message));
    assert.ok(!(await readApplied(d4.setup)).some((a) => a.version === "29990101000002"), "記録はしない");
  } finally { rmSync(dir, { recursive: true, force: true }); await d4.drop(); }
});

test("Codex 2回目の指摘: 投稿以外の既存の記録（招待・メンバー・部屋・変更ログ）が消える・変わる場合も、コミット前に巻き戻す", async () => {
  const d5 = await createTestDb({ migrateThrough: null });
  const dir = mkdtempSync(path.join(tmpdir(), "minna-mig-"));
  try {
    await applyPending(d5.setup, listLocalMigrations());
    const f5 = await seedFixture(d5);
    await d5.setup.query("select public.admin_prepare_invitation($1, 'fictional-invite', '架空の招待')", [f5.roomA]);
    const s0 = await snapshot(d5.setup);
    assert.ok(s0.tables.invitations.startsWith("1:") && s0.tables.room_members && s0.tables.rooms && s0.tables.access_audit, "招待・メンバー・部屋・変更ログも指紋に入る");
    const cases = {
      invitations: "update public.invitations set state = 'revoked'",
      room_members: "update public.room_members set state = 'left' where state = 'active'",
      rooms: "update public.rooms set name = name || '!'",
      rooms_last_seq: "update rooms set last_seq = last_seq + 5", // Codex 3回目の指摘: 採番カウンタの変更（この部屋は投稿0件なので増やして確かめる）
      access_audit: "delete from public.access_audit",
    };
    let n = 0;
    for (const [table, body] of Object.entries(cases)) {
      const v = `2999010100001${n++}`;
      writeFileSync(path.join(dir, `${v}_sneaky.sql`), `create function public.sneaky_${n}() returns void language plpgsql as $$ begin set local session_replication_role = replica; ${body}; end $$;\nselect public.sneaky_${n}();\n`);
      const mine = listLocalMigrations(dir);
      assert.deepEqual(lintAdditive(mine[0].sql), [], `${table}: 検査では見えない経路（関数本体の中）`);
      await assert.rejects(applyPending(d5.setup, mine), (e) => e.contained === true && /指紋が変わる/.test(e.message), table);
      rmSync(path.join(dir, `${v}_sneaky.sql`));
    }
    assert.ok(sameHistory(s0, await snapshot(d5.setup)), "どの書き換えも残っていない");
    // 列の追加だけなら指紋は変わらない（追加のマイグレーションは通る）
    writeFileSync(path.join(dir, "29990101000020_add_column.sql"), "alter table public.invitations add column note text;\nalter table public.rooms add column theme text default 'default';\n");
    assert.deepEqual(await applyPending(d5.setup, listLocalMigrations(dir)), ["29990101000020"]);
  } finally { rmSync(dir, { recursive: true, force: true }); await d5.drop(); }
});

test("Codex 3回目の指摘: 採番カウンタ（rooms.last_seq）を巻き戻すマイグレーションは、計画で止まり、検査を外してもコミット前に巻き戻る。新しい投稿は続く", async () => {
  const d6 = await createTestDb({ migrateThrough: null });
  const dir = mkdtempSync(path.join(tmpdir(), "minna-mig-"));
  try {
    await applyPending(d6.setup, listLocalMigrations());
    const f6 = await seedFixture(d6);
    for (let i = 0; i < 3; i++) await asUser(d6.setup, { sub: f6.authA }, (c) => c.query("select public.send_message($1, $2, $3)", [f6.roomA, randomUUID(), `採番テストの架空の投稿${i}`]));
    const s0 = await snapshot(d6.setup);
    assert.ok(s0.tables.rooms, "部屋の指紋がある");
    writeFileSync(path.join(dir, "29990101000030_reset_seq.sql"), "update rooms set last_seq = 0;\n");
    const mine = listLocalMigrations(dir);
    assert.match(plan(mine, []).problems.join(" "), /書き換え/, "計画の段階で止まる（指摘の例そのもの）");
    await assert.rejects(applyPending(d6.setup, mine), /1本も流していません/);
    await assert.rejects(applyPending(d6.setup, mine, { lint: false }), (e) => e.contained === true && /指紋が変わる/.test(e.message), "検査を外しても、コミット前に巻き戻る");
    assert.ok(sameHistory(s0, await snapshot(d6.setup)));
    const last = Number((await d6.setup.query("select last_seq from public.rooms where id = $1", [f6.roomA])).rows[0].last_seq);
    assert.equal(last, 3, "採番カウンタは元のまま");
    const n = await asUser(d6.setup, { sub: f6.authB }, (c) => c.query("select * from public.send_message($1, $2, '続きの架空の投稿')", [f6.roomA, randomUUID()]).then((r) => r.rows[0]));
    assert.equal(Number(n.seq), 4, "新しい投稿が seq の重複なく続く");
  } finally { rmSync(dir, { recursive: true, force: true }); await d6.drop(); }
});

test("Codex 4回目の指摘: 更新前のアプリを動かしたまま流し、その途中で通常の投稿・既読がコミットされても、正常な追加マイグレーションは巻き戻らず、処理全体の比較も誤検知しない。壊すマイグレーションは同じ状況でも巻き戻る", async () => {
  const d7 = await createTestDb({ migrateThrough: null });
  const dir = mkdtempSync(path.join(tmpdir(), "minna-mig-"));
  const gate = new pg.Client({ connectionString: d7.url });
  const app = new pg.Client({ connectionString: d7.url });
  const GATE = 424242;
  const waitForMigrationAtGate = async () => {
    for (let i = 0; i < 200; i++) {
      if ((await app.query("select count(*)::int n from pg_locks where locktype = 'advisory' and objid = $1 and not granted", [GATE])).rows[0].n > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("マイグレーションが待ちに入らない");
  };
  const post = (sub, body) => asUser(app, { sub }, (c) => c.query("select * from public.send_message($1, $2, $3)", [f7.roomA, randomUUID(), body]).then((r) => r.rows[0]));
  let f7;
  try {
    await gate.connect(); await app.connect();
    await applyPending(d7.setup, listLocalMigrations());
    f7 = await seedFixture(d7);
    await post(f7.authA, "更新前の架空の投稿1");
    await post(f7.authB, "更新前の架空の投稿2");
    const before = await snapshot(d7.setup);

    // 1) 正常な追加マイグレーション。途中（指紋の1回目の後）で止め、その間にアプリが投稿・既読をコミットする
    await gate.query("select pg_advisory_lock($1)", [GATE]);
    writeFileSync(path.join(dir, "29990101000040_add_table.sql"), `create table public.room_notes (id bigint primary key);\nselect pg_advisory_xact_lock_shared(${GATE});\n`);
    const run = applyPending(d7.setup, listLocalMigrations(dir));
    await waitForMigrationAtGate();
    const during = await post(f7.authB, "更新中の架空の投稿");
    await asUser(app, { sub: f7.authA }, (c) => c.query("select public.mark_read($1, $2)", [f7.roomA, during.seq]));
    await gate.query("select pg_advisory_unlock($1)", [GATE]);
    assert.deepEqual(await run, ["29990101000040"], "通常の投稿を「既存の履歴の変更」と誤認して巻き戻さない");
    assert.equal(Number(during.seq), 3);
    assert.ok((await d7.setup.query("select to_regclass('public.room_notes') is not null as e")).rows[0].e, "追加はコミットされている");
    assert.equal(sameHistory(before, await snapshot(d7.setup)), false, "表全体の指紋では変わって見える（だから処理全体は開始時にあった行だけで比べる）");
    const k = await historyKept(d7.setup, before);
    assert.deepEqual([k.ok, k.problems, k.newMessages], [true, [], 1], "処理全体の比較: 開始時にあった投稿・参加者は同じで、更新中の投稿は新しい投稿として数える");
    rmSync(path.join(dir, "29990101000040_add_table.sql"));

    // 2) 同じ状況でも、既存の投稿を消すマイグレーション（検査を外した場合）は巻き戻る
    const s1 = await snapshot(d7.setup);
    await gate.query("select pg_advisory_lock($1)", [GATE]);
    writeFileSync(path.join(dir, "29990101000041_sneaky.sql"), `create function public.sneaky_concurrent() returns void language plpgsql as $$ begin set local session_replication_role = replica; delete from public.messages where seq = 1; end $$;\nselect pg_advisory_xact_lock_shared(${GATE});\nselect public.sneaky_concurrent();\n`);
    const bad = applyPending(d7.setup, listLocalMigrations(dir), { lint: false });
    const badSettled = bad.then(() => null, (e) => e);
    await waitForMigrationAtGate();
    await post(f7.authA, "壊すマイグレーションの最中の架空の投稿");
    await gate.query("select pg_advisory_unlock($1)", [GATE]);
    const e = await badSettled;
    assert.ok(e && e.contained === true && /指紋が変わる/.test(e.message), `巻き戻る: ${e?.message}`);
    const k2 = await historyKept(d7.setup, s1);
    assert.deepEqual([k2.ok, k2.newMessages], [true, 1], "消されかけた投稿は残り、最中の投稿も残る");

    // 3) 処理全体の比較は、開始時にあった投稿の書き換え・採番カウンタの巻き戻しを見逃さない
    const s2 = await snapshot(d7.setup);
    await d7.setup.query("begin; set local session_replication_role = replica; update public.messages set body = '書き換え' where seq = 2 and room_id = '" + f7.roomA + "'; commit;");
    assert.deepEqual((await historyKept(d7.setup, s2)).problems, ["開始時にあった投稿が変わった・消えた"]);
    const s3 = await snapshot(d7.setup);
    await d7.setup.query("update public.rooms set last_seq = 1 where id = $1", [f7.roomA]);
    assert.match((await historyKept(d7.setup, s3)).problems.join(" "), /採番カウンタが消えた・減った/);
    assert.deepEqual((await historyKept(d7.setup, null)).ok, true, "何も無かったDB");
  } finally {
    await gate.end().catch(() => {}); await app.end().catch(() => {});
    rmSync(dir, { recursive: true, force: true }); await d7.drop();
  }
});

test("同じDBへ2つの更新を同時に流しても、1本は1回だけ適用され、もう片方は待ってから「適用済み」として何もしない", async () => {
  const d8 = await createTestDb({ migrateThrough: null });
  const second = new pg.Client({ connectionString: d8.url });
  try {
    await second.connect();
    const all = listLocalMigrations();
    const [a, b] = await Promise.all([applyPending(d8.setup, all), applyPending(second, all)]);
    assert.deepEqual([...a, ...b].sort(), all.map((m) => m.version), "どの版も1回だけ");
    assert.equal((await readApplied(d8.setup)).length, all.length);
    const held = (await d8.setup.query("select count(*)::int n from pg_locks where locktype = 'advisory'")).rows[0].n;
    assert.equal(held, 0, "終わったらロックは残らない");
  } finally { await second.end().catch(() => {}); await d8.drop(); }
});

test("Codex 5回目の指摘: 開始時の指紋を取る途中（件数の後・最大 seq の前）で投稿がコミットされても、開始時の指紋は1つの時点にそろい、処理全体の比較は誤検知しない", async () => {
  const d9 = await createTestDb({ migrateThrough: null });
  const app = new pg.Client({ connectionString: d9.url });
  try {
    await app.connect();
    await applyPending(d9.setup, listLocalMigrations());
    const f9 = await seedFixture(d9);
    const post = (body) => asUser(app, { sub: f9.authA }, (c) => c.query("select * from public.send_message($1, $2, $3)", [f9.roomA, randomUUID(), body]));
    await post("開始前の架空の投稿1");
    // 投稿件数・ダイジェストを読んだ直後に、更新前のアプリからの投稿が1件コミットされる接続
    const racing = () => {
      let fired = false;
      return { query: async (...a) => {
        const r = await d9.setup.query(...a);
        if (!fired && /count\(\*\)::int as messages/.test(String(a[0]))) { fired = true; await post("指紋の途中にコミットされた架空の投稿"); }
        return r;
      } };
    };
    // 修正前の取り方（トランザクションの外で snapshot）: 件数は1件分、最大 seq は2 にずれ、比較が誤検知する
    const torn = await snapshot(racing());
    assert.deepEqual([torn.messages, torn.rooms.find((x) => x.room_id === f9.roomA).max_seq], [1, 2], "ずれた指紋（指摘の再現）");
    assert.equal((await historyKept(d9.setup, torn)).ok, false, "ずれた指紋では、何も壊していないのに unchanged=false になる");
    // 修正後（db-update の開始時と同じ取り方）: 途中のコミットは見えず、件数と最大 seq が同じ時点
    const before = await consistentSnapshot(racing());
    assert.deepEqual([before.messages, before.rooms.find((x) => x.room_id === f9.roomA).max_seq], [2, 2]);
    const k = await historyKept(d9.setup, before);
    assert.deepEqual([k.ok, k.newMessages], [true, 1], "途中の投稿は新しい投稿として数え、誤検知しない");
    assert.equal((await d9.setup.query("select current_setting('transaction_isolation') as v")).rows[0].v, "read committed", "取り終えたらトランザクションは閉じている");
  } finally { await app.end().catch(() => {}); await d9.drop(); }
});
