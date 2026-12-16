// フェーズ3（既読・返信・送信取消・スタンプ・画像）を、実Auth(GoTrue)・実Realtime・実PostgREST・実Storage（隔離ローカル）で検査する。
// 画像は実写真を使わず、生成した架空のPNGだけ。外部のサービスには接続しない。docs/design.md §13
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deactivateMember, reactivateMember } from "../../scripts/admin-lib.mjs";
import { makePng, fakeGifHead } from "../fixtures/fake-image.mjs";
import { adminClient, anonClient, closeAll, invitedActive, makeRoom, signedIn, sleep, sql, subscribePrivate, waitForRealtimePartition, waitUntil } from "./helpers.mjs";

let admin, db, R, other, kenji, miki, k, m, sk, sm;
const BUCKET = "room-images";
const events = (sub, name) => sub.rec.filter((r) => r.payload && r.payload.__e === name);

before(async () => {
  admin = adminClient(); db = await sql();
  await waitForRealtimePartition(db);
  R = await makeRoom(admin, "フェーズ3 実Supabase検証");
  other = await makeRoom(admin, "別の部屋");
  kenji = await invitedActive(admin, R.room.id, "p3-kenji");
  miki = await invitedActive(admin, R.room.id, "p3-miki");
  [k, m] = await Promise.all([signedIn(kenji.email, kenji.password), signedIn(miki.email, miki.password)]);
});
after(async () => {
  for (const c of [k, m]) { await c?.client.removeAllChannels().catch(() => {}); c?.client.realtime.disconnect(); } // 自前で開いた購読を閉じる（開いたままだとプロセスが終わらない）
  await closeAll(); await db?.end();
});

const EVENTS = ["message_created", "message_changed", "read_updated"];
async function listen(client, pid, token) {
  const r = await subscribePrivate(client, `member:${pid}`, { accessToken: token, events: EVENTS });
  return { got: r.rec.map ? r.rec : [], rec: r.rec, status: r.status === "SUBSCRIBED" ? r.status : `${r.status}: ${r.error ?? ""}` };
}
const rpc = (c, fn, args) => c.client.rpc(fn, args);

test("実Realtime: スタンプ・既読・取消の通知が、有効な2人の宛先にだけ届く（本文なし）", async () => {
  sk = await listen(k.client, kenji.participantId, k.session.access_token); sm = await listen(m.client, miki.participantId, m.session.access_token);
  assert.equal(sk.status, "SUBSCRIBED"); assert.equal(sm.status, "SUBSCRIBED");
  const st = await rpc(k, "send_stamp", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_stamp: "party" });
  assert.ok(!st.error, st.error?.message); assert.equal(st.data.kind, "stamp");
  assert.ok(await waitUntil(() => sm.got.find((e) => e.event === "message_created" && e.payload.seq === st.data.seq)), "みきにスタンプの通知");
  const rd = await rpc(m, "mark_read", { p_room_id: R.room.id, p_seq: st.data.seq });
  assert.equal(rd.data, st.data.seq);
  const ru = await waitUntil(() => sk.got.find((e) => e.event === "read_updated"));
  assert.ok(ru, "ケンジに既読の通知");
  assert.deepEqual(Object.keys(ru.payload).filter((x) => x !== "id").sort(), ["last_read_seq", "participant_id", "room_id"], "既読の通知は位置だけ（実Realtimeは id を足す）");
  assert.equal(ru.payload.participant_id, miki.participantId); assert.equal(ru.payload.last_read_seq, st.data.seq);
  const msg = await rpc(k, "send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "取り消す秘密の本文" });
  const rt = await rpc(k, "retract_message", { p_room_id: R.room.id, p_message_id: msg.data.id });
  assert.equal(rt.data.body, ""); assert.ok(rt.data.deleted_at);
  const ch = await waitUntil(() => sm.got.find((e) => e.event === "message_changed" && e.payload.seq === msg.data.seq));
  assert.ok(ch, `みきに取消の通知（受信したもの: ${JSON.stringify(sm.got.map((e) => [e.event, e.payload]))}）`);
  assert.ok(!JSON.stringify(sm.got).includes("取り消す秘密の本文"), "通知に本文は含まれない");
  const seen = await m.client.from("messages").select("body, deleted_at").eq("id", msg.data.id).single();
  assert.equal(seen.data.body, "");
  const raw = (await db.query("select m::text t from public.messages m where id=$1", [msg.data.id])).rows[0].t;
  assert.ok(!raw.includes("取り消す秘密の本文"));
});

test("実Storage: 画像の送受信。上限・種類・場所の制限が実際のstorage-apiで効く", async () => {
  const png = makePng(16, 16);
  const path = `${R.room.id}/${kenji.participantId}/${randomUUID()}.png`;
  const up = await k.client.storage.from(BUCKET).upload(path, new Blob([png], { type: "image/png" }), { contentType: "image/png" });
  assert.ok(!up.error, up.error?.message);
  // 送信前は相手に見えない
  assert.ok((await m.client.storage.from(BUCKET).download(path)).error, "送信前は相手には見えない");
  const sent = await rpc(k, "send_image", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_path: path });
  assert.ok(!sent.error, sent.error?.message); assert.equal(sent.data.kind, "image"); assert.equal(sent.data.image_path, path);
  const dl = await m.client.storage.from(BUCKET).download(path);
  assert.ok(!dl.error, dl.error?.message);
  assert.deepEqual(Buffer.from(await dl.data.arrayBuffer()), png, "相手が同じバイト列を受け取る");
  // 公開URLでは取れない（非公開バケット）
  const pub = await fetch(`${new URL(k.client.storage.url).origin}/storage/v1/object/public/${BUCKET}/${path}`);
  assert.notEqual(pub.status, 200, "公開URLでは見られない");
  // 拒否されるアップロード
  const tryUp = (c, p, body, type) => c.client.storage.from(BUCKET).upload(p, new Blob([body], { type }), { contentType: type });
  assert.ok((await tryUp(k, `${R.room.id}/${miki.participantId}/${randomUUID()}.png`, png, "image/png")).error, "他人の名前の場所には置けない");
  assert.ok((await tryUp(k, `${other.room.id}/${kenji.participantId}/${randomUUID()}.png`, png, "image/png")).error, "入っていない部屋には置けない");
  assert.ok((await tryUp(k, `${R.room.id}/${kenji.participantId}/${randomUUID()}.gif`, fakeGifHead(), "image/gif")).error, "GIFは置けない（バケットの許可MIME）");
  const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]);
  const bigRes = await tryUp(k, `${R.room.id}/${kenji.participantId}/${randomUUID()}.png`, big, "image/png");
  assert.ok(bigRes.error, "5MBを超えるものは置けない（バケットのfile_size_limit）");
  const anonUp = await tryUp({ client: anonClient() }, `${R.room.id}/${kenji.participantId}/${randomUUID()}.png`, png, "image/png");
  assert.ok(anonUp.error, "anonは置けない");
  // 取消 → 実ファイル削除 → 確認
  const rt = await rpc(k, "retract_message", { p_room_id: R.room.id, p_message_id: sent.data.id });
  assert.equal(rt.data.image_path, null);
  assert.ok((await m.client.storage.from(BUCKET).download(path)).error, "取消後は相手に見えない");
  const q = await k.client.from("image_purge_queue").select("path");
  assert.ok(q.data.some((r) => r.path === path));
  assert.ok((await m.client.storage.from(BUCKET).remove([path])).data?.length === 0, "他人は消せない");
  const rm = await k.client.storage.from(BUCKET).remove([path]);
  assert.ok(!rm.error && rm.data.length === 1, "本人は消せる");
  assert.equal((await rpc(k, "confirm_image_purged", { p_path: path })).data, true);
  assert.ok((await k.client.storage.from(BUCKET).download(path)).error, "実ファイルは残っていない");
});

test("未招待・anon・別部屋の人は、新機能の情報（既読・画像・宿題）を見られない", async () => {
  const email = `p3-uninvited-${randomUUID().slice(0, 6)}@example.test`, password = "Uninvited-pass-12345";
  assert.ifError((await admin.auth.admin.createUser({ email, password, email_confirm: true })).error);
  const u = await signedIn(email, password);
  const path = `${R.room.id}/${kenji.participantId}/${randomUUID()}.png`;
  assert.ok(!(await k.client.storage.from(BUCKET).upload(path, new Blob([makePng()], { type: "image/png" }), { contentType: "image/png" })).error);
  await rpc(k, "send_image", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_path: path });
  for (const c of [u, { client: anonClient() }]) {
    assert.equal(((await c.client.from("room_read_state").select("*")).data ?? []).length, 0, "既読の情報が見えない");
    assert.equal(((await c.client.from("image_purge_queue").select("*")).data ?? []).length, 0);
    assert.ok((await c.client.storage.from(BUCKET).download(path)).error, "画像を取れない");
    assert.ok((await c.client.rpc("mark_read", { p_room_id: R.room.id, p_seq: 1 })).error);
    assert.ok((await c.client.rpc("send_stamp", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_stamp: "ok" })).error);
  }
  const o = await invitedActive(admin, other.room.id, "p3-other");
  const os = await signedIn(o.email, o.password);
  assert.ok((await os.client.storage.from(BUCKET).download(path)).error, "別部屋の人は画像を取れない");
  assert.equal(((await os.client.from("room_read_state").select("*")).data ?? []).length, 0);
});

test("無効化: 新機能にも即座に効く（既読の閲覧・書き込み・通知・画像・取消・スタンプ）。再有効化で戻る", async () => {
  const path = `${R.room.id}/${kenji.participantId}/${randomUUID()}.png`;
  assert.ok(!(await k.client.storage.from(BUCKET).upload(path, new Blob([makePng()], { type: "image/png" }), { contentType: "image/png" })).error);
  const img = await rpc(k, "send_image", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_path: path });
  assert.ok(!(await m.client.storage.from(BUCKET).download(path)).error, "無効化前は見える");
  const mine = await rpc(m, "send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "みきの投稿" });
  await deactivateMember(admin, miki.participantId);
  const mark = sm.got.length;
  assert.ok((await m.client.storage.from(BUCKET).download(path)).error, "無効化後は画像を取れない");
  assert.equal(((await m.client.from("room_read_state").select("*")).data ?? []).length, 0, "既読の情報が見えない");
  assert.ok((await rpc(m, "mark_read", { p_room_id: R.room.id, p_seq: img.data.seq })).error);
  assert.ok((await rpc(m, "retract_message", { p_room_id: R.room.id, p_message_id: mine.data.id })).error, "自分の投稿も取り消せない");
  assert.ok((await rpc(m, "send_stamp", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_stamp: "ok" })).error);
  await rpc(k, "send_stamp", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_stamp: "cheer" });
  await rpc(k, "mark_read", { p_room_id: R.room.id, p_seq: img.data.seq });
  await sleep(2500);
  assert.equal(sm.got.length, mark, "無効化後は、メッセージ・既読・取消のどの通知もみきの宛先に届かない");
  await reactivateMember(admin, miki.participantId, R.room.id);
  assert.ok(!(await m.client.storage.from(BUCKET).download(path)).error, "再有効化で画像が見える");
});

test("実Storage: 署名URLは発行できず（閲覧・複数・アップロード用）、無効化・未認証では画像を取れない。通常の認証付き取得は使える（Codex統合レビューP1）", async () => {
  const png = makePng(12, 12);
  const path = `${R.room.id}/${kenji.participantId}/${randomUUID()}.png`;
  assert.ok(!(await k.client.storage.from(BUCKET).upload(path, new Blob([png], { type: "image/png" }), { contentType: "image/png" })).error);
  const img = await rpc(k, "send_image", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_path: path });
  assert.ok(!img.error, img.error?.message);
  const origin = new URL(k.client.storage.url).origin;
  // 通常の認証付き取得は、送信者・相手の両方で使える
  for (const c of [k, m]) assert.ok(!(await c.client.storage.from(BUCKET).download(path)).error, "通常の認証付き取得は使える");
  // 署名URLの発行は、送信者・相手の両方で拒否される（有効メンバーでも発行できない）
  for (const [who, c] of [["送信者", k], ["相手", m]]) {
    const one = await c.client.storage.from(BUCKET).createSignedUrl(path, 600);
    assert.ok(one.error && !one.data?.signedUrl, `${who}: 署名URLの発行は拒否される (${one.error?.message})`);
    const many = await c.client.storage.from(BUCKET).createSignedUrls([path], 600);
    assert.ok(many.error || (many.data ?? []).every((x) => !x.signedUrl), `${who}: 複数の署名URLも発行されない`);
    const up = await c.client.storage.from(BUCKET).createSignedUploadUrl(`${R.room.id}/${c === k ? kenji.participantId : miki.participantId}/${randomUUID()}.png`);
    assert.ok(up.error && !up.data?.signedUrl, `${who}: 署名つきアップロードURLも発行できない`);
  }
  // 署名つきの取得経路（/object/sign/…?token=…）は、でたらめなトークンでは取れない
  const forged = await fetch(`${origin}/storage/v1/object/sign/${BUCKET}/${path}?token=forged`);
  assert.notEqual(forged.status, 200, "署名つきの経路は、トークンなしで取れない");
  // 未認証（anon）・ログインなしでは取れない
  assert.ok((await anonClient().storage.from(BUCKET).download(path)).error, "anonは取れない");
  assert.notEqual((await fetch(`${origin}/storage/v1/object/authenticated/${BUCKET}/${path}`)).status, 200, "ログインなしの直接アクセスは取れない");
  // 無効化後は、通常の取得も取れない。再有効化で戻る
  await deactivateMember(admin, miki.participantId);
  assert.ok((await m.client.storage.from(BUCKET).download(path)).error, "無効化後は取れない");
  assert.ok((await m.client.storage.from(BUCKET).createSignedUrl(path, 600)).error, "無効化後は署名も発行できない");
  await reactivateMember(admin, miki.participantId, R.room.id);
  assert.ok(!(await m.client.storage.from(BUCKET).download(path)).error, "再有効化で通常の取得が戻る");
});
