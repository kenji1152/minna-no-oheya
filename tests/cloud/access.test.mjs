// 合格条件2（作業票 #12）: 招待済みの有効ユーザーは写真を開ける。未ログイン・部外者・退室済み・無効化済みは、
// 新たな取得も共有用URL（署名URL）の発行もできず、チャットの購読も拒否される。
// 接続先は tests/cloud/target.mjs（ホスト版 or 隔離ローカルのリハーサル）。結果の JSON に接続先の種類を残し、両者を混ぜない。
// 架空のアカウント・架空の投稿・生成したPNGだけを使う。最後にテスト用アカウントを片付ける（投稿は追記のみなので架空の行として残る）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activateInvitation, cleanupMember, deactivateMember, inviteHuman } from "../../scripts/admin-lib.mjs";
import { makeRoom } from "../../scripts/cloud-seed.mjs";
import { makePng } from "../fixtures/fake-image.mjs";
import { closeAll, sleep, subscribePrivate, waitUntil } from "../real/helpers.mjs";
import { SKIP, T, adminClient, anonClient, check, signedIn, writeResults } from "./target.mjs";
import { downloadImageFresh, uploadImageNoStore } from "../../lib/image.ts";
import { assertDeliveredOnlyToActive } from "./delivery.mjs";

const BUCKET = "room-images";
const opts = { skip: SKIP };
let admin, room, otherRoom, png, path, imgMsg;
const people = {};
const extraAuthUsers = [];

async function person(label, roomId) {
  let password;
  const email = `cloud-${label}-${randomUUID().slice(0, 8)}@example.test`;
  const r = await inviteHuman(admin, { roomId, handle: `cloud-${label}-${randomUUID().slice(0, 8)}`, displayName: `${label}（架空）`, email, ttlDays: 1 }, (x) => { password = x.password; });
  await activateInvitation(admin, r.invitationId);
  const s = await signedIn(email, password);
  return { ...s, participantId: r.participantId, email, password };
}
const rpc = (p, fn, args) => p.client.rpc(fn, args);
const signAttempts = async (c, p) => {
  const one = await c.storage.from(BUCKET).createSignedUrl(p, 600);
  const many = await c.storage.from(BUCKET).createSignedUrls([p], 600);
  return { one: !!one.data?.signedUrl, many: (many.data ?? []).some((x) => x.signedUrl), oneUrl: one.data?.signedUrl, manyUrl: (many.data ?? []).find((x) => x.signedUrl)?.signedUrl };
};
/** 署名URLが万一発行されたら、ログインなしで本当に取れてしまうかまで確かめて、重大度を残す。 */
async function assertNoSignedUrl(c, p, who) {
  const s = await signAttempts(c, p);
  if (s.one || s.many) {
    const u = s.oneUrl ?? s.manyUrl;
    const abs = u.startsWith("http") ? u : `${T.url}/storage/v1${u}`;
    const res = await fetch(abs);
    assert.fail(`${who}: 署名URLが発行された（ログインなしでの取得 HTTP ${res.status}）。20261217000003 の storage.operation による拒否がこの接続先では効いていない`);
  }
}

before(async () => {
  if (SKIP) return;
  admin = adminClient();
  room = await makeRoom(admin, `クラウド検証 ${new Date().toISOString()}`);
  otherRoom = await makeRoom(admin, `クラウド検証（別の部屋） ${new Date().toISOString()}`);
  people.a = await person("a", room.id);           // 有効（送信者）
  people.b = await person("b", room.id);           // 有効（相手）
  people.c = await person("outsider", otherRoom.id); // 部外者（別の部屋の有効メンバー）
  people.d = await person("revoked", room.id);     // あとで無効化
  people.e = await person("left", room.id);        // あとで退室
  // Realtime の準備待ち（起動直後の隔離ローカルでは、今日の区画ができるまで購読が 1011 で閉じることがある）。ホスト版ではすぐ通る。
  const ready = await waitUntil(async () => {
    const s = await subscribePrivate(people.b.client, `member:${people.b.participantId}`, { accessToken: people.b.session.access_token, timeoutMs: 5000 });
    await people.b.client.removeChannel(s.channel).catch(() => {});
    return s.status === "SUBSCRIBED";
  }, { timeoutMs: 120000, everyMs: 2000 });
  if (!ready) throw new Error("有効メンバーの購読が120秒以内に通りませんでした（Realtimeの設定・Realtime Authorization を確認）");
  png = makePng(16, 16, [40, 120, 200]);
  path = `${room.id}/${people.a.participantId}/${randomUUID()}.png`;
});
after(async () => {
  if (SKIP) return;
  try {
    // 取消 → 実ファイルの削除 → 確認（置き場に架空の画像を残さない）
    if (imgMsg) {
      await rpc(people.a, "retract_message", { p_room_id: room.id, p_message_id: imgMsg.id });
      await people.a.client.storage.from(BUCKET).remove([path]);
      await rpc(people.a, "confirm_image_purged", { p_path: path });
    }
    for (const p of Object.values(people)) await cleanupMember(admin, p.participantId).catch((e) => console.error(`片付け失敗 ${p.participantId}: ${e.message}`));
    for (const id of extraAuthUsers) await admin.auth.admin.deleteUser(id).catch(() => {});
  } finally {
    for (const p of Object.values(people)) { await p.client.removeAllChannels().catch(() => {}); p.client.realtime.disconnect(); }
    await closeAll();
    writeResults("access");
  }
});

test("Auth: 公開登録と匿名ログインは閉じている（設定と実際の拒否の両方）", opts, () => check("auth-closed", async () => {
  const s = await fetch(`${T.url}/auth/v1/settings`, { headers: { apikey: T.anonKey } }).then((r) => r.json());
  assert.equal(s.disable_signup, true, "Allow new users to sign up が無効");
  assert.notEqual(s.external?.anonymous_users, true, "Anonymous sign-ins が無効");
  const su = await anonClient().auth.signUp({ email: `cloud-signup-${randomUUID().slice(0, 8)}@example.test`, password: `Signup-${randomUUID()}` });
  assert.ok(su.error, "公開登録は拒否される");
  const an = await anonClient().auth.signInAnonymously();
  assert.ok(an.error, "匿名ログインは拒否される");
  return { disable_signup: s.disable_signup, anonymous_users: s.external?.anonymous_users ?? null };
}));

test("有効な2人: 本文の送受信・購読・写真の送信と取得ができる", opts, () => check("members-read-write", async () => {
  const { a, b } = people;
  const sub = await subscribePrivate(b.client, `member:${b.participantId}`, { accessToken: b.session.access_token });
  assert.equal(sub.status, "SUBSCRIBED", `相手の購読: ${sub.status} ${sub.error ?? ""}`);
  const t0 = Date.now();
  const m = await rpc(a, "send_message", { p_room_id: room.id, p_client_message_id: randomUUID(), p_body: "クラウド検証の架空の投稿" });
  assert.ok(!m.error, m.error?.message);
  const got = await waitUntil(() => sub.rec.find((r) => r.payload?.seq === m.data.seq), { timeoutMs: 10000 });
  assert.ok(got, "相手に通知が届く");
  const seen = await b.client.from("messages").select("body").eq("id", m.data.id).single();
  assert.equal(seen.data?.body, "クラウド検証の架空の投稿");
  // アプリと同じ送り方（キャッシュさせない。lib/image.ts）
  const up = await uploadImageNoStore(a.client.storage.from(BUCKET), path, new Uint8Array(png).buffer, "image/png");
  assert.ok(!up.error, `アップロード: ${up.error?.message}`);
  const sent = await rpc(a, "send_image", { p_room_id: room.id, p_client_message_id: randomUUID(), p_path: path });
  assert.ok(!sent.error, sent.error?.message);
  imgMsg = sent.data;
  const dl = await downloadImageFresh(b.client.storage.from(BUCKET), path);
  assert.ok(!dl.error, `相手の取得: ${dl.error?.message}`);
  assert.deepEqual(Buffer.from(await dl.data.arrayBuffer()), png, "同じバイト列");
  // 応答に no-store が付く（途中のキャッシュ・ブラウザに残さない。PR #15 の実クラウドで、既定の max-age=3600 の写真が無効化後も取れた）
  const raw = await fetch(`${T.url}/storage/v1/object/authenticated/${BUCKET}/${path}`, { headers: { apikey: T.anonKey, Authorization: `Bearer ${b.session.access_token}` }, cache: "no-store" });
  const cc = raw.headers.get("cache-control") ?? "";
  assert.equal(raw.status, 200);
  assert.match(cc, /no-store/, `写真の応答の Cache-Control: ${cc}`);
  return { notify_ms: got.at - t0, image_cache_control: cc };
}));

test("署名URL（共有用URL）: 有効メンバーでも発行できない。閲覧用・複数・アップロード用のすべて", opts, () => check("no-signed-urls-for-members", async () => {
  const { a, b } = people;
  await assertNoSignedUrl(b.client, path, "相手");
  await assertNoSignedUrl(a.client, path, "送信者");
  const up = await a.client.storage.from(BUCKET).createSignedUploadUrl(`${room.id}/${a.participantId}/${randomUUID()}.png`);
  assert.ok(up.error && !up.data?.signedUrl, "署名つきアップロードURLも発行できない");
  const forged = await fetch(`${T.url}/storage/v1/object/sign/${BUCKET}/${path}?token=forged`);
  assert.notEqual(forged.status, 200);
}));

test("未ログイン（anon）・公開URL・ログインなしの直接アクセスでは写真を取れず、署名URLも発行できない", opts, () => check("anonymous-denied", async () => {
  const anon = anonClient();
  assert.ok((await anon.storage.from(BUCKET).download(path)).error, "anon は取得できない");
  await assertNoSignedUrl(anon, path, "anon");
  assert.notEqual((await fetch(`${T.url}/storage/v1/object/public/${BUCKET}/${path}`)).status, 200, "公開URLでは取れない");
  assert.notEqual((await fetch(`${T.url}/storage/v1/object/authenticated/${BUCKET}/${path}`, { headers: { apikey: T.anonKey } })).status, 200, "ログインなしでは取れない");
  assert.equal(((await anon.from("messages").select("id").eq("room_id", room.id)).data ?? []).length, 0, "履歴も読めない");
  const s = await subscribePrivate(anon, `member:${people.a.participantId}`, { accessToken: T.anonKey, timeoutMs: 10000 });
  assert.notEqual(s.status, "SUBSCRIBED", "購読もできない");
}));

test("部外者（別の部屋の有効メンバー）・未招待のログインユーザー: 取得・署名・履歴・送信・他人の購読はできない", opts, () => check("outsiders-denied", async () => {
  const email = `cloud-uninvited-${randomUUID().slice(0, 8)}@example.test`, password = `Uninvited-${randomUUID()}`;
  const cu = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  assert.ifError(cu.error); extraAuthUsers.push(cu.data.user.id);
  const u = await signedIn(email, password);
  for (const [who, p] of [["部外者", people.c], ["未招待", u]]) {
    assert.ok((await p.client.storage.from(BUCKET).download(path)).error, `${who}: 取得できない`);
    await assertNoSignedUrl(p.client, path, who);
    assert.equal(((await p.client.from("messages").select("id").eq("room_id", room.id)).data ?? []).length, 0, `${who}: 履歴を読めない`);
    assert.ok((await p.client.rpc("send_message", { p_room_id: room.id, p_client_message_id: randomUUID(), p_body: "入れないはず" })).error, `${who}: 送信できない`);
    const s = await subscribePrivate(p.client, `member:${people.a.participantId}`, { accessToken: p.session.access_token, timeoutMs: 10000 });
    assert.notEqual(s.status, "SUBSCRIBED", `${who}: 他人の宛先は購読できない（${s.status}）`);
  }
  // 部外者が自分の宛先を購読していても、この部屋の通知は届かない
  const own = await subscribePrivate(people.c.client, `member:${people.c.participantId}`, { accessToken: people.c.session.access_token });
  await rpc(people.a, "send_message", { p_room_id: room.id, p_client_message_id: randomUUID(), p_body: "部外者には届かない架空の投稿" });
  await sleep(3000);
  assert.equal(own.rec.length, 0, "部外者の宛先には届かない");
}));

for (const [key, state, label] of [["d", "revoked", "無効化済み"], ["e", "left", "退室済み"]]) {
  test(`${label}: 既存の購読は止まり、取得・署名・履歴・送信・新しい購読・再ログインはできない`, opts, () => check(`${state}-denied`, async () => {
    const p = people[key];
    let knownLimitation;
    const sub = await subscribePrivate(p.client, `member:${p.participantId}`, { accessToken: p.session.access_token });
    assert.equal(sub.status, "SUBSCRIBED", "無効化前は購読できる");
    // 無効化前に、アプリの取り方と、同じ URL への素の取得の両方で取る（途中にキャッシュがあれば、ここで載る）
    assert.ok(!(await downloadImageFresh(p.client.storage.from(BUCKET), path)).error, "無効化前は写真を取れる");
    assert.ok(!(await p.client.storage.from(BUCKET).download(path)).error, "無効化前は同じ URL でも取れる");
    // 無効化の直前に、ほかのメンバーが別の写真を送る。外される本人はこれを一度も取っていない
    const unseen = `${room.id}/${people.a.participantId}/${randomUUID()}.png`;
    const up = await uploadImageNoStore(people.a.client.storage.from(BUCKET), unseen, new Uint8Array(png).buffer, "image/png");
    assert.ok(!up.error, `別の写真のアップロード: ${up.error?.message}`);
    const sentUnseen = await rpc(people.a, "send_image", { p_room_id: room.id, p_client_message_id: randomUUID(), p_path: unseen });
    assert.ok(!sentUnseen.error, sentUnseen.error?.message);
    // 同じ投稿が有効メンバーに届くことの見張り役（b の別のログイン。b の既存の購読とは別の接続）
    const watcher = await signedIn(people.b.email, people.b.password);
    let timing;
    try {
      const control = await subscribePrivate(watcher.client, `member:${people.b.participantId}`, { accessToken: watcher.session.access_token });
      assert.equal(control.status, "SUBSCRIBED", "有効メンバーの見張りの購読");
      const r = await deactivateMember(admin, p.participantId, { state });
      assert.ok((await downloadImageFresh(p.client.storage.from(BUCKET), path)).error, "取得できない（アプリの取り方: 毎回新しい問い合わせ・no-store）");
      assert.ok((await p.client.storage.from(BUCKET).download(unseen)).error, "まだ一度も取っていない別の写真は、同じ URL の素の取得でも取れない");
      // 既知の制限（合否に入れず記録だけ）: 本人が無効化前に自分で取ったのと同じ URL を、同じログインのトークンで素で取ると、
      // ホスト版の CDN が保存された no-store を無視して Authorization ごとに保持した応答を返すことがある（docs/cloud-verification.md §6）
      const sameUrl = await p.client.storage.from(BUCKET).download(path);
      knownLimitation = { same_url_after_removal: sameUrl.error ? "denied" : "served_from_cache" };
      await assertNoSignedUrl(p.client, path, label);
      assert.equal(((await p.client.from("messages").select("id").eq("room_id", room.id)).data ?? []).length, 0, "履歴を読めない");
      assert.ok((await rpc(p, "send_message", { p_room_id: room.id, p_client_message_id: randomUUID(), p_body: "送れないはず" })).error, "送信できない");
      // 送信の成功と、有効メンバーへの到達を確かめてから、既存の購読に届かないことを判定する（Codex指摘4）
      const seqs = await assertDeliveredOnlyToActive({
        send: (i) => rpc(people.a, "send_message", { p_room_id: room.id, p_client_message_id: randomUUID(), p_body: `無効化後の架空の投稿${i}` }),
        control, target: sub, count: 3, waitUntil, sleep, quietMs: 4000,
      });
      timing = { db_ms: r.t1 - r.t0, auth_ms: r.t2 - r.t1, checked_seqs: seqs, known_limitation: knownLimitation };
    } finally { await watcher.client.removeAllChannels().catch(() => {}); watcher.client.realtime.disconnect(); }
    const fresh = anonClient();
    const re = await subscribePrivate(fresh, `member:${p.participantId}`, { accessToken: p.session.access_token, timeoutMs: 10000 });
    assert.notEqual(re.status, "SUBSCRIBED", `新しい購読は拒否（${re.status}）`);
    assert.ok((await anonClient().auth.signInWithPassword({ email: p.email, password: p.password })).error, "再ログインできない");
    return timing;
  }));
}
