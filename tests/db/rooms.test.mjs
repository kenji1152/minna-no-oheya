// プロジェクトごとのお部屋（docs/design.md §20）の、DB の検査。架空のデータだけを使う。
//  - 部屋を作れるのは、今いる部屋の有効な人だけ。メンバー（人も AI も）と AI の参加のしかたを引き継ぐ。
//  - 名前は1〜40文字。自分の部屋どうしで同じ名前は作れない。1人30部屋まで。
//  - 一覧（my_rooms）は自分の部屋だけ。最後の投稿が新しい順・未読の数つき。
//  - AI に届ける会話の先頭に部屋の名前が付く。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
before(async () => { db = await createTestDb(); f = await seedFixture(db); });
after(async () => { await db?.drop(); });
beforeEach(async () => {
  // テストで作った部屋だけを消す（部屋A・部屋B は残す）
  const keep = [f.roomA, f.roomB];
  // 投稿は取り消し以外で消せない作り（トリガー）なので、片づけのときだけトリガーを止める
  await db.setup.query("set session_replication_role = replica");
  await db.setup.query("delete from public.push_outbox where room_id <> all($1)", [keep]);
  await db.setup.query("delete from public.agent_jobs where room_id <> all($1)", [keep]);
  await db.setup.query("delete from public.messages where room_id <> all($1)", [keep]);
  await db.setup.query("delete from public.room_read_state where room_id <> all($1)", [keep]);
  await db.setup.query("delete from public.agent_room_settings where room_id <> all($1)", [keep]);
  await db.setup.query("delete from public.room_members where room_id <> all($1)", [keep]);
  await db.setup.query("delete from public.rooms where id <> all($1)", [keep]);
  await db.setup.query("delete from public.agent_room_settings");
  await db.setup.query("set session_replication_role = origin");
});

const q = (sub, sql, args = [], role = "authenticated") => asUser(db.setup, { sub, role }, (c) => c.query(sql, args).then((r) => r.rows));
const create = (sub, name, from = f.roomA) => q(sub, "select public.create_room($1,$2) id", [name, from]).then((r) => r[0].id);
const createIn = (sub, name, parent, from = f.roomA) => q(sub, "select public.create_room($1,$2,$3) id", [name, from, parent]).then((r) => r[0].id);
const move = (sub, id, parent) => q(sub, "select public.move_room($1,$2)", [id, parent]);
const parentOf = (id) => db.setup.query("select parent_id from public.rooms where id=$1", [id]).then((r) => r.rows[0].parent_id);
const mine = (sub) => q(sub, "select * from public.my_rooms()");
const send = (sub, body, room = f.roomA) => q(sub, "select id from public.send_message($1,$2,$3,null)", [room, randomUUID(), body]).then((r) => r[0].id);
const members = (room) => db.setup.query("select participant_id, role, state from public.room_members where room_id=$1 order by participant_id", [room]).then((r) => r.rows);
const NOT_MEMBERS = ["authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"];

test("作る: 今いる部屋の有効なメンバー（人も AI も）を引き継ぐ。作った人は owner。無効・退会・失効の人は入らない", async () => {
  const id = await create(f.authA, "  セルフケア\nアプリ　");
  const r = (await db.setup.query("select name from public.rooms where id=$1", [id])).rows[0];
  assert.equal(r.name, "セルフケア アプリ", "前後の空白を落とし、改行は空白1つに");
  const m = await members(id);
  const want = [f.pA, f.pB, f.pLava, f.pClaude, f.pDisabled].sort();
  assert.deepEqual(m.map((x) => x.participant_id).sort(), want, "部屋Aで active の行だけ（無効化された人の行も active なので入るが、ログインできない）");
  assert.ok(m.every((x) => x.state === "active"));
  assert.equal(m.find((x) => x.participant_id === f.pA).role, "owner");
  assert.equal(m.find((x) => x.participant_id === f.pB).role, "member");
});

test("作った部屋で、そのまま話せる。部屋Bの人には見えない", async () => {
  const id = await create(f.authA, "たけぽん");
  await send(f.authB, "よろしく", id);
  const rows = await q(f.authA, "select body from public.messages where room_id=$1", [id]);
  assert.deepEqual(rows.map((x) => x.body), ["よろしく"]);
  assert.deepEqual(await q(f.authOtherRoom, "select id from public.rooms where id=$1", [id]), []);
  await assert.rejects(send(f.authOtherRoom, "入れない", id), /not|permission|member/);
});

test("部外者・無効・退会・失効・別の部屋の人・anon は、その部屋をもとに作れない", async () => {
  for (const k of NOT_MEMBERS) await assert.rejects(create(f[k], "勝手に"), /not a member/, k);
  await assert.rejects(q(null, "select public.create_room('x',$1)", [f.roomA], "anon"), /permission denied/);
  await assert.rejects(q(null, "select * from public.my_rooms()", [], "anon"), /permission denied/);
  // 部屋Bの人は部屋Bをもとに作れる（メンバーは自分だけ）
  const id = await create(f.authOtherRoom, "ひとり部屋", f.roomB);
  assert.deepEqual((await members(id)).map((x) => x.participant_id), [f.pOther]);
});

test("名前: 空・空白だけ・41文字以上は作れない。40文字（絵文字は1文字）は作れる。自分の部屋と同じ名前は作れない（大文字小文字も同じとみなす）", async () => {
  for (const bad of ["", "   ", "　\n", "あ".repeat(41)]) await assert.rejects(create(f.authA, bad), /1\.\.40/, JSON.stringify(bad));
  await create(f.authA, "😀".repeat(40));
  await create(f.authA, "Shop");
  await assert.rejects(create(f.authB, "shop"), /already used/, "同じ人たちの部屋どうしで重ならない");
  await assert.rejects(create(f.authA, "部屋A"), /already used/);
  // 部屋Bの人は、自分の部屋に無い名前なら同じ名前でもよい
  await create(f.authOtherRoom, "Shop", f.roomB);
});

test("上限: 1人30部屋まで（入っている部屋の数）", async () => {
  for (let i = 1; i <= 29; i++) await create(f.authA, `PJ${i}`);
  await assert.rejects(create(f.authB, "31部屋目"), /too many rooms/);
});

test("AI の参加のしかたを引き継ぐ。設定の無い部屋からは設定なし（AI は今までどおり無効）", async () => {
  const none = await create(f.authA, "設定なし");
  assert.equal((await db.setup.query("select count(*)::int n from public.agent_room_settings where room_id=$1", [none])).rows[0].n, 0);
  await db.setup.query("insert into public.agent_room_settings (room_id, enabled, mode) values ($1, true, 'all')", [f.roomA]);
  const id = await create(f.authA, "設定あり");
  const s = (await db.setup.query("select enabled, mode from public.agent_room_settings where room_id=$1", [id])).rows[0];
  assert.deepEqual(s, { enabled: true, mode: "all" });
});

test("一覧: 自分の部屋だけ。最後の投稿が新しい順。未読は自分以外の・取り消されていない投稿の数", async () => {
  const p1 = await create(f.authA, "プロジェクト1");
  const p2 = await create(f.authA, "プロジェクト2");
  await send(f.authA, "部屋Aで話す");
  await send(f.authB, "プロジェクト1で話す", p1);
  await send(f.authB, "もうひとつ", p1);
  await send(f.authA, "自分の投稿", p1);
  const list = await mine(f.authA);
  assert.deepEqual(list.map((x) => x.name), ["プロジェクト1", "部屋A", "プロジェクト2"]);
  assert.equal(list.find((x) => x.id === p1).unread, 2, "自分の投稿は数えない");
  assert.equal(list.find((x) => x.id === p2).unread, 0);
  assert.equal(list.find((x) => x.id === p2).last_at, null);
  // 読んだら 0
  await q(f.authA, "select public.mark_read($1, (select last_seq from public.rooms where id=$1))", [p1]);
  assert.equal((await mine(f.authA)).find((x) => x.id === p1).unread, 0);
  // 部屋Bの人には見えない
  assert.deepEqual((await mine(f.authOtherRoom)).map((x) => x.name), ["部屋B"]);
  for (const k of ["authC", "authDisabled", "authLeft", "authRevoked"]) {
    const names = (await mine(f[k])).map((x) => x.name);
    assert.ok(!names.includes("プロジェクト1"), k);
  }
});

test("名前を変える: メンバーだけ。重なる名前・長すぎる名前は不可", async () => {
  const id = await create(f.authA, "旧名");
  await q(f.authB, "select public.rename_room($1,$2)", [id, " 新しい名前 "]);
  assert.equal((await db.setup.query("select name from public.rooms where id=$1", [id])).rows[0].name, "新しい名前");
  await assert.rejects(q(f.authB, "select public.rename_room($1,$2)", [id, "部屋A"]), /already used/);
  await q(f.authB, "select public.rename_room($1,$2)", [id, "新しい名前"]); // 自分自身と同じ名前はよい
  await assert.rejects(q(f.authB, "select public.rename_room($1,$2)", [id, "あ".repeat(41)]), /1\.\.40/);
  for (const k of NOT_MEMBERS) await assert.rejects(q(f[k], "select public.rename_room($1,'x')", [id]), /not a member/, k);
});

test("知らせ: 作る・名前を変えると、新しい部屋の有効な人に rooms_changed（部屋のIDだけ）", async () => {
  const before = (await db.setup.query("select coalesce(max(id),0) m from realtime.messages")).rows[0].m;
  const id = await create(f.authA, "知らせ");
  await q(f.authA, "select public.rename_room($1,'知らせ2')", [id]);
  const ev = (await db.setup.query("select topic, payload from realtime.messages where id > $1 and event = 'rooms_changed'", [before])).rows;
  assert.equal(ev.length, 4, "2回 × 有効な人2人（AI と無効の人には送らない）");
  assert.deepEqual([...new Set(ev.map((e) => e.topic))].sort(), [`member:${f.pA}`, `member:${f.pB}`].sort());
  for (const e of ev) assert.deepEqual(e.payload, { room_id: id });
});

test("AI に届ける会話: 先頭に部屋の名前が付く", async () => {
  const id = await create(f.authA, "たけぽん注文");
  await send(f.authA, "はじめよう", id);
  const t = (await db.setup.query("select public.agent_conversation($1, 0, (select last_seq from public.rooms where id=$1)) t", [id])).rows[0].t;
  const lines = t.split("\n");
  assert.equal(lines[0], "（部屋: たけぽん注文）");
  assert.ok(t.endsWith("テストA: はじめよう"));
});

test("表を直接は作れない・変えられない（関数を通す）", async () => {
  await assert.rejects(q(f.authA, "insert into public.rooms (name) values ('x')"), /permission denied/);
  await assert.rejects(q(f.authA, "update public.rooms set name='x' where id=$1", [f.roomA]), /permission denied/);
  for (const fn of ["public.room_name_clean(text)", "public.room_count_of(uuid)"]) {
    const ok = (await db.setup.query("select has_function_privilege('authenticated', $1, 'execute') a", [fn])).rows[0].a;
    assert.equal(ok, false, fn);
  }
});

test("小部屋: 大きなお部屋の中に作れる。一覧に parent_id が付く。AI の会話の先頭は「親 ＞ 子」", async () => {
  const self = await create(f.authA, "セルフケアアプリ");
  const rpg = await createIn(f.authA, "分身RPG", self, self);
  assert.equal(await parentOf(rpg), self);
  assert.equal((await mine(f.authB)).find((x) => x.id === rpg).parent_id, self, "メンバーもそのまま");
  await send(f.authA, "はじめよう", rpg);
  const t = (await db.setup.query("select public.agent_conversation($1, 0, (select last_seq from public.rooms where id=$1)) t", [rpg])).rows[0].t;
  assert.equal(t.split("\n")[0], "（部屋: セルフケアアプリ ＞ 分身RPG）");
});

test("小部屋: 2段まで。小部屋の中・自分の入っていない部屋の中には作れない", async () => {
  const self = await create(f.authA, "セルフケアアプリ");
  const rpg = await createIn(f.authA, "分身RPG", self);
  await assert.rejects(createIn(f.authA, "孫", rpg), /parent must be/);
  await assert.rejects(createIn(f.authA, "よその中", f.roomB), /parent must be/, "部屋Bには入っていない");
  await assert.rejects(createIn(f.authA, "ないところ", randomUUID()), /parent must be/);
});

test("置き場所を変える: いちばん上⇔大きなお部屋の中。小部屋のある部屋は中へ移せない。自分自身の中も不可。部外者は不可。知らせが届く", async () => {
  const take = await create(f.authA, "たけぽんハウス");
  const net = await create(f.authA, "ネット注文");
  const before = (await db.setup.query("select coalesce(max(id),0) m from realtime.messages")).rows[0].m;
  await move(f.authB, net, take);
  assert.equal(await parentOf(net), take);
  const ev = (await db.setup.query("select count(*)::int n from realtime.messages where id > $1 and event = 'rooms_changed'", [before])).rows[0].n;
  assert.equal(ev, 2, "有効な人2人に");
  await assert.rejects(move(f.authA, take, net), /parent must be|sub rooms/, "小部屋の中へは移せない");
  const sns = await create(f.authA, "SNS");
  await assert.rejects(move(f.authA, take, sns), /sub rooms/, "中に小部屋がある部屋は、ほかの中へ移せない");
  await assert.rejects(move(f.authA, sns, sns), /parent must be/, "自分自身の中");
  await move(f.authA, net, null);
  assert.equal(await parentOf(net), null, "いちばん上へ戻せる");
  for (const k of NOT_MEMBERS) await assert.rejects(move(f[k], net, take), /not a member/, k);
  await assert.rejects(move(f.authA, f.roomA, f.roomB), /parent must be/, "入っていない部屋の中へは移せない");
});

test("置き場所の部品は画面から直接呼べない。move_room は呼べる", async () => {
  const has = (fn) => db.setup.query("select has_function_privilege('authenticated', $1, 'execute') a", [fn]).then((r) => r.rows[0].a);
  assert.equal(await has("public.room_parent_ok(uuid)"), false);
  assert.equal(await has("public.move_room(uuid,uuid)"), true);
  await assert.rejects(q(f.authA, "update public.rooms set parent_id=null where id=$1", [f.roomA]), /permission denied/);
});
