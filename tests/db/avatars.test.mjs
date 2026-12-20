// アイコンの写真（実輝さんの依頼・2026-12-21。docs/design.md §18.2）の、DB・Storageポリシーの検査。
// 疑似Storage（storage.objects の行とRLSだけ。ファイル本体・サイズ/MIMEの強制は本物の storage-api の役目）。
// 画像は架空のもの（パスとメタデータだけ。中身は見ない）。
//  - 人のアイコン: 変えられるのは本人だけ。
//  - AI のアイコン: その AI と同じ部屋にいる有効な人なら変えられる（AI の参加者は部屋をまたいで共通）。
//  - 見られるのは、その人・AI と同じ部屋の有効なメンバーだけ。公開URL・署名URLは作らない。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
before(async () => { db = await createTestDb(); f = await seedFixture(db); });
after(async () => { await db?.drop(); });
// テストごとに、アイコンと置き場を空にする（前のテストの登録を持ち越さない）
beforeEach(async () => {
  await db.setup.query("delete from public.participant_avatars");
  await db.setup.query("delete from storage.objects where bucket_id='avatars'");
});

const q = (sub, sql, args = [], role = "authenticated") => asUser(db.setup, { sub, role }, (c) => c.query(sql, args).then((r) => r.rows));
const pathOf = (pid, ext = "jpg") => `${pid}/${randomUUID()}.${ext}`;
// 実際のアップロード（storage-api が行う）の代わりに、管理権限でオブジェクトの行を置く
const put = (name, { size = 20_000, mime = "image/jpeg" } = {}) =>
  db.setup.query("insert into storage.objects (bucket_id, name, metadata) values ('avatars', $1, $2)", [name, JSON.stringify({ size, mimetype: mime })]).then(() => name);
const upload = (sub, name) => q(sub, "insert into storage.objects (bucket_id, name, metadata) values ('avatars', $1, '{\"size\":1,\"mimetype\":\"image/jpeg\"}')", [name]);
const setAvatar = (sub, pid, path) => q(sub, "select public.set_avatar($1,$2) old", [pid, path]).then((r) => r[0].old);
const clearAvatar = (sub, pid) => q(sub, "select public.clear_avatar($1) old", [pid]).then((r) => r[0].old);
const roomAvatars = (sub, room) => q(sub, "select participant_id, path from public.room_avatars($1) order by path", [room]);
const visible = (sub, name) => q(sub, "select name from storage.objects where bucket_id='avatars' and name=$1", [name]).then((r) => r.length);
const del = (sub, name) => q(sub, "delete from storage.objects where bucket_id='avatars' and name=$1 returning name", [name]).then((r) => r.length);
const current = async (pid) => (await db.setup.query("select path from public.participant_avatars where participant_id=$1", [pid])).rows[0]?.path ?? null;
const NOT_MEMBERS = ["authC", "authDisabled", "authLeft", "authRevoked"]; // 部屋Aの有効なメンバーではない人（authOtherRoom は部屋Bの有効メンバー）

test("バケット: 非公開・256 KiB・JPEG だけ（端末で 256px の JPEG に作り直してから送る）", async () => {
  const b = (await db.setup.query("select public, file_size_limit, allowed_mime_types from storage.buckets where id='avatars'")).rows[0];
  assert.equal(b.public, false);
  assert.equal(Number(b.file_size_limit), 256 * 1024);
  assert.deepEqual([...b.allowed_mime_types], ["image/jpeg"]);
});

test("アップロード: 自分のフォルダと、同じ部屋の AI のフォルダにだけ置ける。他の人・別の部屋の AI・形の違うパス・部外者・anon は拒否", async () => {
  await upload(f.authA, pathOf(f.pA));
  await upload(f.authA, pathOf(f.pLava));
  await upload(f.authB, pathOf(f.pClaude));
  await assert.rejects(upload(f.authA, pathOf(f.pB)), /row-level security/, "ほかの人のフォルダ");
  await assert.rejects(upload(f.authOtherRoom, pathOf(f.pLava)), /row-level security/, "別の部屋の人は、部屋Aの AI のフォルダに置けない");
  await upload(f.authOtherRoom, pathOf(f.pOther)); // 部屋Bの有効メンバーは、自分のフォルダには置ける
  for (const bad of [`${f.pA}/x.jpg`, `${f.pA}/${randomUUID()}.png`, `${f.pA}/../${randomUUID()}.jpg`, `${randomUUID()}.jpg`, `${f.pA}/${randomUUID()}.jpg/extra`, `${f.pA.toUpperCase()}/${randomUUID()}.jpg`])
    await assert.rejects(upload(f.authA, bad), /row-level security/, bad);
  for (const k of NOT_MEMBERS) {
    await assert.rejects(upload(f[k], pathOf(f.pLava)), /row-level security/, `${k} は AI のフォルダに置けない`);
    await assert.rejects(upload(f[k], pathOf(f.pA)), /row-level security/, `${k} は他人のフォルダに置けない`);
  }
  await assert.rejects(upload(f.authDisabled, pathOf(f.pDisabled)), /row-level security/, "無効な人は自分のフォルダにも置けない");
  await assert.rejects(upload(f.authLeft, pathOf(f.pLeft)), /row-level security/, "退会した人は自分のフォルダにも置けない");
  await assert.rejects(q(null, "insert into storage.objects (bucket_id, name) values ('avatars', $1)", [pathOf(f.pA)], "anon"), /row-level security|permission denied/);
});

test("人は自分のアイコンを変えられる。最初は古いものなし、差し替えると古いパスが返る。部屋の有効なメンバーに知らせる", async () => {
  const p1 = await put(pathOf(f.pA));
  const before = (await db.setup.query("select coalesce(max(id),0) i from realtime.messages")).rows[0].i;
  assert.equal(await setAvatar(f.authA, f.pA, p1), null);
  assert.equal(await current(f.pA), p1);
  const ev = (await db.setup.query("select topic, event, payload from realtime.messages where id > $1 order by topic", [before])).rows;
  assert.deepEqual(ev.map((e) => e.topic).sort(), [`member:${f.pA}`, `member:${f.pB}`].sort(), "部屋Aの有効な人だけに知らせる（無効・退会・別部屋には送らない）");
  for (const e of ev) { assert.equal(e.event, "avatar_changed"); assert.deepEqual(e.payload, { room_id: f.roomA, participant_id: f.pA }); }
  const p2 = await put(pathOf(f.pA));
  assert.equal(await setAvatar(f.authA, f.pA, p2), p1, "差し替えると古いパスが返る（端末が置き場から消す）");
  assert.equal(await current(f.pA), p2);
  assert.equal(await setAvatar(f.authA, f.pA, p2), null, "同じものをもう一度選んでも、消すべき古いものはない");
});

test("ほかの人の分は変えられない（人のアイコンは本人だけ）。置き場が本人のフォルダでも・自分のフォルダの写真でも拒否", async () => {
  const theirs = await put(pathOf(f.pB));
  await assert.rejects(setAvatar(f.authA, f.pB, theirs), /not allowed to change this avatar/);
  const mine = await put(pathOf(f.pA));
  await assert.rejects(setAvatar(f.authA, f.pB, mine), /not allowed to change this avatar/);
  await setAvatar(f.authB, f.pB, theirs);
  await assert.rejects(clearAvatar(f.authA, f.pB), /not allowed to change this avatar/);
  assert.equal(await current(f.pB), theirs);
});

test("人は同じ部屋の AI のアイコンを変えられる・頭文字に戻せる（ほかの人が変えた AI の分も）", async () => {
  const l1 = await put(pathOf(f.pLava));
  assert.equal(await setAvatar(f.authA, f.pLava, l1), null);
  const l2 = await put(pathOf(f.pLava));
  assert.equal(await setAvatar(f.authB, f.pLava, l2), l1, "Bも、Aが変えた AI の分を差し替えられる");
  const c1 = await put(pathOf(f.pClaude));
  await setAvatar(f.authB, f.pClaude, c1);
  assert.deepEqual((await roomAvatars(f.authA, f.roomA)).map((r) => r.participant_id).sort(), [f.pLava, f.pClaude].sort());
  assert.equal(await clearAvatar(f.authA, f.pLava), l2, "頭文字に戻すと古いパスが返る");
  assert.equal(await current(f.pLava), null);
  assert.equal(await clearAvatar(f.authA, f.pLava), null, "もう一度戻しても何もない");
});

test("別の部屋の人・無効な人・退会・失効・部外者・anon は、AI の分も自分の分も変えられない", async () => {
  const l = await put(pathOf(f.pLava));
  await assert.rejects(setAvatar(f.authOtherRoom, f.pLava, l), /not allowed to change this avatar/, "別の部屋の人");
  await assert.rejects(clearAvatar(f.authOtherRoom, f.pLava), /not allowed to change this avatar/);
  for (const k of NOT_MEMBERS) {
    await assert.rejects(setAvatar(f[k], f.pLava, l), /not allowed to change this avatar/, k);
    await assert.rejects(clearAvatar(f[k], f.pLava), /not allowed to change this avatar/, k);
  }
  const d = await put(pathOf(f.pDisabled));
  await assert.rejects(setAvatar(f.authDisabled, f.pDisabled, d), /not allowed to change this avatar/, "無効な人は自分の分も変えられない");
  const left = await put(pathOf(f.pLeft));
  await assert.rejects(setAvatar(f.authLeft, f.pLeft, left), /not allowed to change this avatar/, "退会した人は自分の分も変えられない");
  await assert.rejects(q(null, "select public.set_avatar($1,$2)", [f.pLava, l], "anon"), /permission denied/);
  await assert.rejects(q(null, "select public.clear_avatar($1)", [f.pLava], "anon"), /permission denied/);
  assert.equal(await current(f.pLava), null);
});

test("写真の確かめ: 置いていない・ほかのフォルダの写真・大きすぎる・JPEG 以外は拒否。ちょうど 256 KiB は通る", async () => {
  await assert.rejects(setAvatar(f.authA, f.pA, pathOf(f.pA)), /avatar was not uploaded/);
  const lavaPic = await put(pathOf(f.pLava));
  await assert.rejects(setAvatar(f.authA, f.pA, lavaPic), /must be under the participant folder/, "AI のフォルダの写真を自分のアイコンにできない");
  await assert.rejects(setAvatar(f.authA, f.pA, "../x.jpg"), /must be under the participant folder/);
  await assert.rejects(setAvatar(f.authA, f.pA, null), /must be under the participant folder/);
  const big = await put(pathOf(f.pA), { size: 256 * 1024 + 1 });
  await assert.rejects(setAvatar(f.authA, f.pA, big), /256 KiB/);
  const zero = await put(pathOf(f.pA), { size: 0 });
  await assert.rejects(setAvatar(f.authA, f.pA, zero), /256 KiB/);
  const png = await put(`${f.pA}/${randomUUID()}.jpg`, { mime: "image/png" });
  await assert.rejects(setAvatar(f.authA, f.pA, png), /jpeg/);
  const edge = await put(pathOf(f.pA), { size: 256 * 1024 });
  assert.equal(await setAvatar(f.authA, f.pA, edge), null);
});

test("見られるのは同じ部屋の有効なメンバーだけ。ほかの人には今のアイコンだけ（差し替え前・選ぶ前の写真は見えない）", async () => {
  const old = await put(pathOf(f.pA)), now = await put(pathOf(f.pA)), unused = await put(pathOf(f.pA));
  await setAvatar(f.authA, f.pA, old);
  await setAvatar(f.authA, f.pA, now);
  assert.equal(await visible(f.authB, now), 1, "同じ部屋の有効なメンバー");
  assert.equal(await visible(f.authB, old), 0, "差し替え前の写真は、ほかの人には見えない");
  assert.equal(await visible(f.authB, unused), 0, "選ぶ前の写真も見えない");
  for (const sub of [f.authA]) for (const p of [old, now, unused]) assert.equal(await visible(sub, p), 1, "本人は自分のフォルダを全部見られる（後片付けのため）");
  for (const k of [...NOT_MEMBERS, "authOtherRoom"]) assert.equal(await visible(f[k], now), 0, `${k} には見えない`);
  assert.equal((await q(null, "select name from storage.objects where bucket_id='avatars'", [], "anon")).length, 0);
  // AI のアイコン: 同じ部屋の有効な人に見える。部屋Aの AI は、部屋Bの人には見えない
  const l = await put(pathOf(f.pLava));
  await setAvatar(f.authB, f.pLava, l);
  assert.equal(await visible(f.authA, l), 1);
  assert.equal(await visible(f.authOtherRoom, l), 0);
  // room_avatars: 部屋の有効なメンバーだけが、今のメンバーの分だけ取れる
  assert.deepEqual((await roomAvatars(f.authB, f.roomA)).map((r) => [r.participant_id, r.path]).sort(), [[f.pA, now], [f.pLava, l]].sort());
  for (const k of [...NOT_MEMBERS, "authOtherRoom"]) assert.deepEqual(await roomAvatars(f[k], f.roomA), [], k);
  await assert.rejects(q(null, "select * from public.room_avatars($1)", [f.roomA], "anon"), /permission denied/);
  // アイコンの表は直接読めない（関数だけ）
  await assert.rejects(q(f.authA, "select * from public.participant_avatars"), /permission denied/);
});

test("退会した人の過去の投稿のアイコンは返さない（頭文字のまま）。退会した人の写真もほかの人には見えない", async () => {
  const p = await put(pathOf(f.pLeft));
  await db.setup.query("insert into public.participant_avatars (participant_id, path) values ($1,$2)", [f.pLeft, p]); // 退会前に登録していた想定
  assert.equal((await roomAvatars(f.authA, f.roomA)).some((r) => r.participant_id === f.pLeft), false);
  assert.equal(await visible(f.authA, p), 0);
});

test("削除: 今のアイコンは消せない。差し替え前・選ぶ前の写真は、変えられる人だけが消せる", async () => {
  const old = await put(pathOf(f.pA)), now = await put(pathOf(f.pA));
  await setAvatar(f.authA, f.pA, old);
  await setAvatar(f.authA, f.pA, now);
  assert.equal(await del(f.authB, old), 0, "ほかの人は消せない");
  assert.equal(await del(f.authA, now), 0, "今のアイコンは消せない（先に頭文字に戻す）");
  assert.equal(await del(f.authA, old), 1);
  const lOld = await put(pathOf(f.pLava)), lNow = await put(pathOf(f.pLava));
  await setAvatar(f.authA, f.pLava, lOld);
  await setAvatar(f.authA, f.pLava, lNow);
  assert.equal(await del(f.authOtherRoom, lOld), 0, "別の部屋の人は消せない");
  assert.equal(await del(f.authB, lNow), 0);
  assert.equal(await del(f.authB, lOld), 1, "同じ部屋の人は、AI の古い写真を消せる");
  await clearAvatar(f.authA, f.pA);
  assert.equal(await del(f.authA, now), 1, "頭文字に戻したあとは消せる");
});

test("署名URL（期限つきの共有URL）は作らせない。上書き（UPDATE）もできない", async () => {
  const p = await put(pathOf(f.pA));
  await setAvatar(f.authA, f.pA, p);
  const sign = (sub) => asUser(db.setup, { sub }, async (c) => {
    await c.query("select set_config('storage.operation', 'storage.object.sign', true)");
    return (await c.query("select name from storage.objects where bucket_id='avatars' and name=$1", [p])).rows.length;
  });
  assert.equal(await sign(f.authB), 0);
  assert.equal(await sign(f.authA), 0);
  const upd = await q(f.authA, "update storage.objects set name=$2 where bucket_id='avatars' and name=$1 returning name", [p, pathOf(f.pA)]);
  assert.equal(upd.length, 0);
});

test("関数の権限: 変える・戻す・取る は authenticated だけ。中の部品は呼べない", async () => {
  const fns = (await db.setup.query(`
    select p.oid::regprocedure::text sig,
           has_function_privilege('authenticated', p.oid, 'execute') auth,
           has_function_privilege('anon', p.oid, 'execute') anon
    from pg_proc p where p.pronamespace='public'::regnamespace
      and p.proname in ('set_avatar','clear_avatar','room_avatars','avatar_folder_owner','can_edit_avatar','avatar_shares_room','notify_avatar_changed')`)).rows;
  const by = Object.fromEntries(fns.map((r) => [r.sig.split("(")[0], r]));
  for (const n of ["set_avatar", "clear_avatar", "room_avatars"]) { assert.equal(by[n].auth, true, n); assert.equal(by[n].anon, false, n); }
  assert.equal(by.notify_avatar_changed.auth, false);
  assert.equal(by.notify_avatar_changed.anon, false);
});
