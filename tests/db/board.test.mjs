// 黒板（部屋の「決まったこと」を貼る板。docs/design.md §19）の、DB の検査。架空のデータだけを使う。
//  - 貼る・済んだ・戻す・はがすのは、その部屋の有効な人だけ。AI・部外者・anon は不可。表は直接読めない。
//  - 貼ってあるもの（済んでいないもの）は10枚まで・1枚200文字まで。
//  - AI に届ける会話の先頭に、今の黒板が付く（全体 2000 文字まで）。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
before(async () => { db = await createTestDb(); f = await seedFixture(db); });
after(async () => { await db?.drop(); });
beforeEach(async () => { await db.setup.query("delete from public.board_notes"); });

const q = (sub, sql, args = [], role = "authenticated") => asUser(db.setup, { sub, role }, (c) => c.query(sql, args).then((r) => r.rows));
const add = (sub, body, room = f.roomA, src = null) => q(sub, "select public.board_add($1,$2,$3) id", [room, body, src]).then((r) => r[0].id);
const board = (sub, room = f.roomA) => q(sub, "select * from public.room_board($1)", [room]);
const setDone = (sub, id, done) => q(sub, "select public.board_set_done($1,$2)", [id, done]);
const remove = (sub, id) => q(sub, "select public.board_remove($1)", [id]);
const send = (sub, body, room = f.roomA) => q(sub, "select id from public.send_message($1,$2,$3,null)", [room, randomUUID(), body]).then((r) => r[0].id);
const NOT_MEMBERS = ["authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"];

test("貼る・見る: 有効な人が貼ると、部屋の有効な人に見える。前後の空白と改行は整える。元の投稿も覚える", async () => {
  const mid = await send(f.authA, "2番でいこう");
  const id = await add(f.authA, "  セルフケアアプリ:\n最初の画面は2番　", f.roomA, mid);
  const rows = await board(f.authB);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, id);
  assert.equal(rows[0].body, "セルフケアアプリ: 最初の画面は2番");
  assert.equal(rows[0].created_by, f.pA);
  assert.equal(rows[0].source_message_id, mid);
  assert.equal(rows[0].done_at, null);
});

test("部外者・無効・退会・失効・別の部屋の人・anon は、貼れないし見えない", async () => {
  await add(f.authA, "決まったこと");
  for (const k of NOT_MEMBERS) {
    await assert.rejects(add(f[k], "勝手に"), /not a member/, k);
    assert.deepEqual(await board(f[k]), [], `${k} には見えない`);
  }
  await assert.rejects(q(null, "select public.room_board($1)", [f.roomA], "anon"), /permission denied/);
  await assert.rejects(q(null, "select public.board_add($1,'x',null)", [f.roomA], "anon"), /permission denied/);
  await assert.rejects(q(f.authA, "select * from public.board_notes"), /permission denied/, "表は直接読めない");
  await assert.rejects(q(f.authA, "insert into public.board_notes (room_id, body, created_by) values ($1,'x',$2)", [f.roomA, f.pA]), /permission denied/);
  assert.equal((await board(f.authA)).length, 1);
});

test("長さ: 空・空白だけ・200文字を超えるものは貼れない。ちょうど200文字は貼れる（絵文字は1文字）", async () => {
  for (const bad of ["", "   ", "　\n　", "あ".repeat(201)]) await assert.rejects(add(f.authA, bad), /1\.\.200/, JSON.stringify(bad).slice(0, 20));
  await add(f.authA, "😀".repeat(200));
});

test("元の投稿は同じ部屋のものだけ", async () => {
  const other = await send(f.authOtherRoom, "部屋Bの話", f.roomB);
  await assert.rejects(add(f.authA, "よその部屋", f.roomA, other), /not in this room/);
  await assert.rejects(add(f.authA, "無い投稿", f.roomA, randomUUID()), /not in this room/);
});

test("10枚まで: 11枚目は貼れない。済んだにすると、また貼れる。貼り直しも10枚まで", async () => {
  const ids = [];
  for (let i = 1; i <= 10; i++) ids.push(await add(f.authA, `決まったこと${i}`));
  await assert.rejects(add(f.authB, "11枚目"), /board is full/);
  await setDone(f.authB, ids[0], true);
  const id11 = await add(f.authB, "11枚目");
  await assert.rejects(setDone(f.authA, ids[0], false), /board is full/, "10枚貼ってあると、済んだものを戻せない");
  await setDone(f.authA, id11, true);
  await setDone(f.authA, ids[0], false);
  const rows = await board(f.authA);
  assert.equal(rows.filter((r) => !r.done_at).length, 10);
});

test("済んだ・戻す: 済んだものは後ろに（新しい順）。誰が済んだにしたかを覚える。同じ状態にしても何も起きない", async () => {
  const a = await add(f.authA, "一つ目");
  const b = await add(f.authA, "二つ目");
  const c = await add(f.authA, "三つ目");
  await setDone(f.authB, a, true);
  await setDone(f.authB, c, true);
  await setDone(f.authB, c, true);
  const rows = await board(f.authA);
  assert.deepEqual(rows.map((r) => r.id), [b, c, a], "貼ってあるもの → 済んだもの（新しい順）");
  assert.equal(rows[1].done_by, f.pB);
  await setDone(f.authA, a, false);
  const again = await board(f.authA);
  assert.deepEqual(again.filter((r) => !r.done_at).map((r) => r.id), [a, b], "戻すと、貼ってある側に（貼った順）");
  assert.equal(again.find((r) => r.id === a).done_by, null);
});

test("はがす: 部屋の有効な人なら、誰が貼ったものでもはがせる。部外者・別の部屋の人ははがせない", async () => {
  const a = await add(f.authA, "まちがい");
  for (const k of NOT_MEMBERS) await assert.rejects(remove(f[k], a), /not a member/, k);
  await assert.rejects(setDone(f.authOtherRoom, a, true), /not a member/);
  await assert.rejects(remove(f.authA, randomUUID()), /not a member/, "無い札も同じ答え");
  await remove(f.authB, a);
  assert.deepEqual(await board(f.authA), []);
});

test("知らせ: 変わるたびに、部屋の有効な人へ本文なしの合図（board_changed）を送る", async () => {
  const before = (await db.setup.query("select coalesce(max(id),0) i from realtime.messages")).rows[0].i;
  const id = await add(f.authA, "知らせの確認");
  await setDone(f.authA, id, true);
  await remove(f.authA, id);
  const ev = (await db.setup.query("select topic, event, payload from realtime.messages where id > $1 and event = 'board_changed'", [before])).rows;
  assert.equal(ev.length, 6, "3回 × 有効な人2人");
  assert.deepEqual([...new Set(ev.map((e) => e.topic))].sort(), [`member:${f.pA}`, `member:${f.pB}`].sort());
  for (const e of ev) assert.deepEqual(e.payload, { room_id: f.roomA }, "本文は送らない");
});

test("AI に届ける会話: 黒板が無ければ今までと同じ。あれば先頭に貼ってあるものだけが付く。全体は 2000 文字まで", async () => {
  const conv = async () => (await db.setup.query("select public.agent_conversation($1, 0, (select last_seq from public.rooms where id=$1)) t", [f.roomA])).rows[0].t;
  await send(f.authA, "こんにちは");
  const plain = await conv();
  assert.ok(!plain.includes("黒板"), "黒板が無ければ付かない");
  assert.ok(plain.includes("テストA: こんにちは"));
  const a = await add(f.authA, "最初の画面は2番");
  const b = await add(f.authB, "済んだこと");
  await setDone(f.authA, b, true);
  const withBoard = await conv();
  const lines = withBoard.split("\n");
  assert.equal(lines[0], "（部屋: 部屋A）", "先頭は部屋の名前（§20）");
  assert.match(lines[1], /^（黒板: /);
  assert.match(lines[2], /^・最初の画面は2番（テストA・\d{1,2}\/\d{1,2}）$/);
  assert.ok(!withBoard.includes("済んだこと"), "済んだものは付けない");
  assert.ok(withBoard.endsWith("テストA: こんにちは"), "会話は今までどおり後ろに");
  // 長い黒板と長い会話でも 2000 文字を超えない
  await remove(f.authA, a);
  for (let i = 0; i < 10; i++) await add(f.authA, `${i}`.repeat(200));
  for (let i = 0; i < 12; i++) await send(f.authB, "長".repeat(400));
  const big = await conv();
  assert.ok([...big].length <= 2000, `長さ ${[...big].length}`);
  assert.ok(big.split("\n")[1].startsWith("（黒板: "));
  assert.ok((big.match(/^・/gm) ?? []).length >= 3, "黒板の札がいくつか入る");
  assert.match(big, /省略/, "入りきらない分は省略と書く");
});

test("会話ログの道具（管理用キー）は黒板の表を読める。書き込みはできない", async () => {
  await add(f.authA, "管理用キーで読む");
  const rows = await q(null, "select body from public.board_notes", [], "service_role");
  assert.equal(rows[0].body, "管理用キーで読む");
  await assert.rejects(q(null, "update public.board_notes set body='x'", [], "service_role"), /permission denied/);
});
