// フェーズ3-6 画像送信の、DB・Storageポリシーの検査。docs/design.md §13.6
// 疑似Storage（storage.objects の行とRLSだけ。ファイル本体・サイズ/MIMEの強制は本物の storage-api の役目 → test:real）。
// 画像は実写真を使わず、バイト列を生成した架空のものだけ（ここでは中身は見ない。パスとメタデータだけ）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
before(async () => { db = await createTestDb(); f = await seedFixture(db); });
after(async () => { await db?.drop(); });

const q = (sub, sql, args = [], role = "authenticated") => asUser(db.setup, { sub, role }, (c) => c.query(sql, args).then((r) => r.rows));
const denied = (p, re = /row-level security|permission denied|not a member|must be|violates|only the sender|not uploaded|image/i) => assert.rejects(p, re);
const OUTSIDERS = ["authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"];
const pathFor = (room, pid, ext = "png") => `${room}/${pid}/${randomUUID()}.${ext}`;
// 実際のアップロード（storage-apiが行う）の代わりに、管理権限でオブジェクトの行を置く
const put = (name, { size = 1234, mime = "image/png" } = {}) =>
  db.setup.query("insert into storage.objects (bucket_id, name, metadata) values ('room-images', $1, $2)", [name, JSON.stringify({ size, mimetype: mime })]);
const upload = (sub, name) => q(sub, "insert into storage.objects (bucket_id, name, metadata) values ('room-images', $1, '{\"size\":1,\"mimetype\":\"image/png\"}')", [name]);
const sendImage = (sub, room, path, reply = null) => q(sub, "select * from public.send_image($1,$2,$3,$4)", [room, randomUUID(), path, reply]).then((r) => r[0]);
const visible = (sub, name) => q(sub, "select name from storage.objects where bucket_id='room-images' and name=$1", [name]).then((r) => r.length);

test("バケット: 非公開・5 MiB・JPEG/PNG/WebPだけ", async () => {
  const b = (await db.setup.query("select public, file_size_limit, allowed_mime_types from storage.buckets where id='room-images'")).rows[0];
  assert.equal(b.public, false); assert.equal(Number(b.file_size_limit), 5 * 1024 * 1024);
  assert.deepEqual([...b.allowed_mime_types].sort(), ["image/jpeg", "image/png", "image/webp"]);
});

test("アップロード: 自分のフォルダ（<部屋>/<自分>/<uuid>.<拡張子>）にだけ置ける。他人の場所・他の部屋・形の違うパスは拒否", async () => {
  await upload(f.authA, pathFor(f.roomA, f.pA));
  await denied(upload(f.authA, pathFor(f.roomA, f.pB)), /row-level security/);           // 他人の名前の場所
  await denied(upload(f.authA, pathFor(f.roomB, f.pA)), /row-level security/);           // 自分が入っていない部屋
  for (const bad of [`${f.roomA}/${f.pA}/x.png`, `${f.roomA}/${f.pA}/${randomUUID()}.gif`, `${f.roomA}/${f.pA}/../${randomUUID()}.png`, `${f.roomA}/${randomUUID()}.png`, "a.png", `${f.roomA}/${f.pA}/${randomUUID()}.png/extra`])
    await denied(upload(f.authA, bad), /row-level security/);
  await denied(q(f.authA, "insert into storage.objects (bucket_id, name) values ('other-bucket', $1)", [pathFor(f.roomA, f.pA)]), /violates|row-level/); // 別バケットは許可しない
  for (const k of OUTSIDERS) await denied(upload(f[k], pathFor(f.roomA, f.pA)), /row-level security/);
  await denied(q(null, "insert into storage.objects (bucket_id, name) values ('room-images', $1)", [pathFor(f.roomA, f.pA)], "anon"), /row-level security|permission denied/);
});

test("送信: アップロード済み・自分のフォルダ・上限内のときだけ。未アップロード・他人の画像・大きすぎる・型違いは拒否。同じ画像の再利用も不可", async () => {
  const p = pathFor(f.roomA, f.pA); await put(p);
  const r = await sendImage(f.authA, f.roomA, p);
  assert.equal(r.kind, "image"); assert.equal(r.body, ""); assert.equal(r.image_path, p); assert.equal(r.sender_id, f.pA);
  await denied(sendImage(f.authA, f.roomA, pathFor(f.roomA, f.pA)), /not uploaded/);                       // 置いていない
  const theirs = pathFor(f.roomA, f.pB); await put(theirs);
  await denied(sendImage(f.authA, f.roomA, theirs), /own folder/);                                          // 他人の画像を自分の投稿にできない
  await denied(sendImage(f.authA, f.roomA, pathFor(f.roomB, f.pA)), /own folder/);
  const big = pathFor(f.roomA, f.pA); await put(big, { size: 5 * 1024 * 1024 + 1 });
  await denied(sendImage(f.authA, f.roomA, big), /5 MiB/);
  const edge = pathFor(f.roomA, f.pA); await put(edge, { size: 5 * 1024 * 1024 });
  assert.ok((await sendImage(f.authA, f.roomA, edge)).id, "ちょうど5 MiBは通る");
  const zero = pathFor(f.roomA, f.pA); await put(zero, { size: 0 });
  await denied(sendImage(f.authA, f.roomA, zero), /5 MiB/);
  const gif = pathFor(f.roomA, f.pA); await put(gif, { mime: "image/gif" });
  await denied(sendImage(f.authA, f.roomA, gif), /jpeg, png or webp/);
  const svg = pathFor(f.roomA, f.pA, "webp"); await put(svg, { mime: "image/svg+xml" });
  await denied(sendImage(f.authA, f.roomA, svg), /jpeg, png or webp/);
  await denied(q(f.authA, "select * from public.send_image($1,$2,$3)", [f.roomA, randomUUID(), p]), /violates|unique/);   // 同じ画像を別の投稿に使い回せない
});

test("送信: 同じclient_message_idの再送は同じ行。返信先も付けられる。非メンバー・anonは拒否", async () => {
  const p = pathFor(f.roomA, f.pA); await put(p);
  const cmid = randomUUID();
  const a = await q(f.authA, "select * from public.send_image($1,$2,$3)", [f.roomA, cmid, p]).then((r) => r[0]);
  const b = await q(f.authA, "select * from public.send_image($1,$2,$3)", [f.roomA, cmid, p]).then((r) => r[0]);
  assert.equal(a.id, b.id);
  const orig = await q(f.authB, "select * from public.send_message($1,$2,'返信元')", [f.roomA, randomUUID()]).then((r) => r[0]);
  const p2 = pathFor(f.roomA, f.pA); await put(p2);
  assert.equal((await sendImage(f.authA, f.roomA, p2, orig.id)).reply_to_id, orig.id);
  const p3 = pathFor(f.roomA, f.pA); await put(p3);
  for (const k of OUTSIDERS) await denied(sendImage(f[k], f.roomA, p3), /not a member/);
  await denied(q(null, "select * from public.send_image($1,$2,$3)", [f.roomA, randomUUID(), p3], "anon"));
});

test("閲覧: 投稿された画像は部屋の有効メンバー2人だけ。送信前はアップロードした本人だけ。部外者・無効・退会・失効・別部屋・anonは見えない", async () => {
  const p = pathFor(f.roomA, f.pA); await put(p);
  assert.equal(await visible(f.authA, p), 1, "本人は送信前でも見える");
  assert.equal(await visible(f.authB, p), 0, "送信前は相手にも見えない");
  await sendImage(f.authA, f.roomA, p);
  assert.equal(await visible(f.authB, p), 1, "送信後は相手も見える");
  for (const k of OUTSIDERS) assert.equal(await visible(f[k], p), 0, `${k}: 見えない`);
  await denied(q(null, "select * from storage.objects", [], "anon"), /permission denied|row-level/).catch(async () => {
    assert.equal((await q(null, "select * from storage.objects", [], "anon")).length, 0);
  });
  assert.equal((await q(f.authOtherRoom, "select * from storage.objects")).length, 0, "絞り込みなしでも0件");
});

test("上書き・移動（UPDATE）はできない。他人の画像は消せない。送信済みの画像は消せない", async () => {
  const p = pathFor(f.roomA, f.pA); await put(p); await sendImage(f.authA, f.roomA, p);
  assert.equal((await q(f.authA, "update storage.objects set name = name || 'x' where name=$1 returning 1", [p])).length, 0, "UPDATEのポリシーが無い＝0行");
  assert.equal((await q(f.authB, "delete from storage.objects where name=$1 returning 1", [p])).length, 0, "他人は消せない");
  assert.equal((await q(f.authA, "delete from storage.objects where name=$1 returning 1", [p])).length, 0, "送信済み（生きている投稿に使用中）は本人も消せない");
  assert.equal((await db.setup.query("select 1 from storage.objects where name=$1", [p])).rowCount, 1);
});

test("取消: 投稿から画像の場所が消え、相手には見えなくなる。本人は実ファイルを消せて、消えたことを確認すると宿題が外れる", async () => {
  const p = pathFor(f.roomA, f.pA); await put(p);
  const m = await sendImage(f.authA, f.roomA, p);
  const r = await q(f.authA, "select * from public.retract_message($1,$2)", [f.roomA, m.id]).then((x) => x[0]);
  assert.equal(r.image_path, null); assert.equal(r.body, ""); assert.ok(r.deleted_at);
  assert.equal((await db.setup.query("select count(*)::int n from public.messages where image_path=$1", [p])).rows[0].n, 0, "DBの投稿に画像の場所が残らない");
  assert.equal(await visible(f.authB, p), 0, "取消後は相手に見えない");
  assert.equal(await visible(f.authA, p), 1, "本人は後始末のために見える");
  assert.deepEqual((await q(f.authA, "select path from public.image_purge_queue")).map((x) => x.path).includes(p), true, "宿題が残る");
  assert.equal((await q(f.authB, "select * from public.image_purge_queue")).length, 0, "宿題は本人にだけ見える");
  assert.equal((await q(f.authA, "select public.confirm_image_purged($1) ok", [p]))[0].ok, false, "まだファイルがあるので外れない");
  assert.equal((await q(f.authB, "delete from storage.objects where name=$1 returning 1", [p])).length, 0, "他人は消せない");
  assert.equal((await q(f.authA, "delete from storage.objects where name=$1 returning 1", [p])).length, 1, "本人は消せる");
  assert.equal((await q(f.authB, "select public.confirm_image_purged($1) ok", [p]))[0].ok, false, "他人は宿題を外せない");
  assert.equal((await q(f.authA, "select public.confirm_image_purged($1) ok", [p]))[0].ok, true, "消えたことを確認して外れる");
  assert.equal((await q(f.authA, "select * from public.image_purge_queue where path=$1", [p])).length, 0);
});

test("取消の通知・既読など他の機能と同じ失効: 無効化された人は、画像の閲覧も宿題も見られず、画像を置けない", async () => {
  const p = pathFor(f.roomA, f.pB); await put(p);
  const m = await sendImage(f.authB, f.roomA, p);
  assert.equal(await visible(f.authA, p), 1);
  await db.setup.query("select public.admin_deactivate_member($1)", [f.pB]);
  assert.equal(await visible(f.authB, p), 0, "無効化したBは、自分の画像も見えない");
  await denied(upload(f.authB, pathFor(f.roomA, f.pB)), /row-level security/);
  await denied(sendImage(f.authB, f.roomA, p), /not a member/);
  assert.equal((await q(f.authB, "delete from storage.objects where name=$1 returning 1", [p])).length, 0);
  assert.equal((await q(f.authB, "select * from public.image_purge_queue")).length, 0);
  assert.equal(await visible(f.authA, p), 1, "残ったAには、投稿済みの画像が引き続き見える");
  await db.setup.query("select public.admin_reactivate_member($1,$2)", [f.pB, f.roomA]);
  void m;
});

test("画像の関数・テーブル権限: anonは呼べない。内部の部品は直接呼べない。宿題テーブルはRLS有効で書き込み不可", async () => {
  const exec = async (role, sig) => (await db.setup.query("select has_function_privilege($1,$2::regprocedure,'execute') ok", [role, sig])).rows[0].ok;
  for (const sig of ["public.send_image(uuid,uuid,text,uuid)", "public.confirm_image_purged(text)", "public.can_read_image(text)", "public.can_upload_image(text)", "public.can_delete_image(text)", "public.is_purge_owner(uuid,uuid)"]) {
    assert.equal(await exec("anon", sig), false, sig); assert.equal(await exec("public", sig), false, sig);
  }
  assert.equal((await db.setup.query("select relrowsecurity r from pg_class where oid='public.image_purge_queue'::regclass")).rows[0].r, true);
  await denied(q(f.authA, "insert into public.image_purge_queue (path, room_id, sender_id) values ('x', $1, $2)", [f.roomA, f.pA]), /permission denied/);
  await denied(q(f.authA, "delete from public.image_purge_queue"), /permission denied/);
  await denied(q(f.authA, "update public.messages set image_path = null"), /permission denied/);
});

// storage-api は、各リクエストの操作名を DB のセッション変数 storage.operation に入れてからポリシーを評価する。
// ここではその値を手で入れて、ポリシー側の拒否を確かめる（本物の署名発行は tests/real/phase3.test.mjs）。
const asOp = (sub, op, sql, args = []) => asUser(db.setup, { sub }, async (c) => { await c.query("select set_config('storage.operation', $1, true)", [op]); return (await c.query(sql, args)).rows; });

test("署名URL: 発行・利用の操作（sign / sign_many / sign_upload_url）はポリシーが拒否する。通常の取得・アップロードは通る（Codex統合レビューP1）", async () => {
  const p = pathFor(f.roomA, f.pA); await put(p);
  await sendImage(f.authA, f.roomA, p); // 送信済みにして、相手（有効メンバー）にも見える状態にする
  const sel = "select name from storage.objects where bucket_id='room-images' and name=$1";
  for (const op of ["storage.object.get_authenticated", "storage.object.info_authenticated", "storage.object.list", ""]) {
    assert.equal((await asOp(f.authA, op, sel, [p])).length, 1, `通常の操作 ${JSON.stringify(op)} は見える`);
    assert.equal((await asOp(f.authB, op, sel, [p])).length, 1, `相手（有効メンバー）も、通常の操作なら見える`);
  }
  for (const op of ["storage.object.sign", "storage.object.sign_many", "storage.object.sign_upload_url", "storage.object.get_signed", "storage.render.image_sign"]) {
    assert.equal((await asOp(f.authA, op, sel, [p])).length, 0, `署名の操作 ${op} は、自分のものでも見えない = 署名を発行できない`);
    assert.equal((await asOp(f.authB, op, sel, [p])).length, 0, `署名の操作 ${op} は、相手でも見えない`);
  }
  const ins = "insert into storage.objects (bucket_id, name, metadata) values ('room-images', $1, '{\"size\":1,\"mimetype\":\"image/png\"}')";
  await asOp(f.authA, "storage.object.upload_authenticated", ins, [pathFor(f.roomA, f.pA)]); // 通常のアップロード
  await denied(asOp(f.authA, "storage.object.sign_upload_url", ins, [pathFor(f.roomA, f.pA)]), /row-level security/); // 署名つきアップロードURLの発行
  await denied(asOp(f.authA, "storage.object.upload_signed", ins, [pathFor(f.roomA, f.pA)]), /row-level security/);
});
