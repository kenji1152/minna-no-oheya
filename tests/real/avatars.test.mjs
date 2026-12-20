// アイコンの写真（docs/design.md §18.2）を、実Auth(GoTrue)・実Realtime・実PostgREST・実Storage（隔離ローカル）で検査する。
// 画像は架空のバイト列だけ（JPEG の先頭のしるしだけ付けたもの）。外部のサービスには接続しない。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fakeJpegHead } from "../fixtures/fake-image.mjs";
import { adminClient, anonClient, closeAll, invitedActive, makeRoom, signedIn, sql, subscribePrivate, waitForRealtimePartition, waitUntil } from "./helpers.mjs";

let admin, db, R, other, kenji, miki, outsider, k, m, o;
const BUCKET = "avatars";
const jpeg = (bytes = 2000) => new Blob([Buffer.concat([fakeJpegHead(), Buffer.alloc(bytes)])], { type: "image/jpeg" });
const pathOf = (pid) => `${pid}/${randomUUID()}.jpg`;
const up = (c, path, blob = jpeg(), type = "image/jpeg") => c.client.storage.from(BUCKET).upload(path, blob, { contentType: type, upsert: false });

before(async () => {
  admin = adminClient(); db = await sql();
  await waitForRealtimePartition(db);
  R = await makeRoom(admin, "アイコン 実Supabase検証");
  other = await makeRoom(admin, "アイコン 別の部屋");
  kenji = await invitedActive(admin, R.room.id, "av-kenji");
  miki = await invitedActive(admin, R.room.id, "av-miki");
  outsider = await invitedActive(admin, other.room.id, "av-other");
  [k, m, o] = await Promise.all([signedIn(kenji.email, kenji.password), signedIn(miki.email, miki.password), signedIn(outsider.email, outsider.password)]);
});
after(async () => {
  for (const c of [k, m, o]) { await c?.client.removeAllChannels().catch(() => {}); c?.client.realtime.disconnect(); }
  await closeAll(); await db?.end();
});

test("実Storage: 自分のアイコンを置いて登録すると、同じ部屋の人だけが取れる。別の部屋の人・anon・公開URL・署名URLでは取れない", async () => {
  const sub = await subscribePrivate(m.client, `member:${miki.participantId}`, { accessToken: m.session.access_token, events: ["avatar_changed"] });
  assert.equal(sub.status, "SUBSCRIBED");
  const p = pathOf(kenji.participantId);
  const u = await up(k, p);
  assert.ok(!u.error, u.error?.message);
  const set = await k.client.rpc("set_avatar", { p_participant: kenji.participantId, p_path: p });
  assert.ok(!set.error, set.error?.message);
  assert.equal(set.data, null);
  const ev = await waitUntil(() => sub.rec.find((e) => e.event === "avatar_changed"));
  assert.ok(ev, "みきの画面に「変わった」の知らせ（本文なし）");
  assert.equal(ev.payload.participant_id, kenji.participantId);
  const list = await m.client.rpc("room_avatars", { p_room_id: R.room.id });
  assert.deepEqual(list.data, [{ participant_id: kenji.participantId, path: p }]);
  assert.ok(!(await m.client.storage.from(BUCKET).download(p)).error, "同じ部屋の人は取れる");
  assert.ok((await o.client.storage.from(BUCKET).download(p)).error, "別の部屋の人は取れない");
  assert.ok((await anonClient().storage.from(BUCKET).download(p)).error, "anon は取れない");
  const pub = await fetch(`${new URL(k.client.storage.url).origin}/storage/v1/object/public/${BUCKET}/${p}`);
  assert.notEqual(pub.status, 200, "公開URLでは取れない（非公開のバケット）");
  assert.ok((await k.client.storage.from(BUCKET).createSignedUrl(p, 60)).error, "署名URLは作れない（本人でも）");
  assert.ok((await m.client.storage.from(BUCKET).createSignedUrl(p, 60)).error);
});

test("実Storage: 上限（256 KiB・JPEG だけ）と置き場の制限が実際の storage-api で効く。ほかの人のフォルダには置けない", async () => {
  assert.ok((await up(k, pathOf(kenji.participantId), jpeg(256 * 1024))).error, "256 KiB を超えると置けない");
  assert.ok((await up(k, pathOf(kenji.participantId), new Blob([Buffer.from("x")], { type: "image/png" }), "image/png")).error, "PNG は置けない（端末で JPEG に作り直す）");
  assert.ok((await up(k, pathOf(miki.participantId))).error, "ほかの人のフォルダには置けない");
  assert.ok((await up(o, pathOf(kenji.participantId))).error, "別の部屋の人も置けない");
  const theirs = pathOf(miki.participantId);
  assert.ok(!(await up(m, theirs)).error);
  const r = await k.client.rpc("set_avatar", { p_participant: miki.participantId, p_path: theirs });
  assert.match(r.error?.message ?? "", /not allowed to change this avatar/, "ほかの人の分は変えられない");
});

test("実Storage: 差し替えると古いパスが返り、本人が Storage API で消せる。今のアイコンは消せない。一覧で後片付けできる。頭文字に戻せる", async () => {
  const a = pathOf(kenji.participantId), b = pathOf(kenji.participantId);
  assert.ok(!(await up(k, a)).error);
  await k.client.rpc("set_avatar", { p_participant: kenji.participantId, p_path: a });
  assert.ok(!(await up(k, b)).error);
  const set = await k.client.rpc("set_avatar", { p_participant: kenji.participantId, p_path: b });
  assert.equal(set.data, a, "古いパスが返る");
  assert.equal((await m.client.storage.from(BUCKET).download(a)).error ? "denied" : "ok", "denied", "差し替え前の写真は、ほかの人には見えない");
  const list = await k.client.storage.from(BUCKET).list(kenji.participantId, { limit: 100 });
  assert.ok(!list.error, list.error?.message);
  assert.ok(list.data.some((x) => `${kenji.participantId}/${x.name}` === a), "本人は自分のフォルダを一覧できる");
  assert.equal((await m.client.storage.from(BUCKET).remove([a])).data?.length ?? 0, 0, "ほかの人は消せない");
  assert.equal((await k.client.storage.from(BUCKET).remove([b])).data?.length ?? 0, 0, "今のアイコンは消せない");
  const rm = await k.client.storage.from(BUCKET).remove([a]);
  assert.equal(rm.data?.length, 1, "古い写真は消せる");
  const cl = await k.client.rpc("clear_avatar", { p_participant: kenji.participantId });
  assert.equal(cl.data, b);
  assert.equal((await k.client.storage.from(BUCKET).remove([b])).data?.length, 1, "戻したあとは消せる");
  assert.deepEqual((await m.client.rpc("room_avatars", { p_room_id: R.room.id })).data, []);
});
