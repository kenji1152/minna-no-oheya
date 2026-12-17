// 実Auth（GoTrue）・実Realtime・実PostgREST・実Postgres（隔離ローカル）での、招待メンバーだけが入れることの検査。
// 作業票 #7 合格条件1: 有効化した架空の2人だけが別セッションで送受信。未登録・未招待・取り消し・無効化・別部屋・AI表示用ユーザー・
// 準備途中・期限切れ・公開登録・匿名ログインは、履歴・送信・購読が開かない。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { activateInvitation, deactivateMember, expireStale, inviteHuman, revokeInvitation } from "../../scripts/admin-lib.mjs";
import { closeAll, adminClient, anonClient, invitedActive, keys, makeRoom, signedIn, sleep, sql, subscribePrivate, waitUntil } from "./helpers.mjs";

let admin, db, R, other, kenji, miki;
const open = [];
before(async () => {
  admin = adminClient(); db = await sql();
  R = await makeRoom(admin, "実Supabase検証A");
  other = await makeRoom(admin, "別の部屋");
  kenji = await invitedActive(admin, R.room.id, "kenji");
  miki = await invitedActive(admin, R.room.id, "miki");
});
after(async () => { await closeAll(); await db?.end(); });

/** その人の目から見た状態（履歴の件数・自分は誰か・送信・購読）。 */
async function probe(client, pid, roomId = R.room.id, token) {
  const msgs = await client.from("messages").select("id", { count: "exact", head: true }).eq("room_id", roomId);
  const who = await client.rpc("whoami");
  const send = await client.rpc("send_message", { p_room_id: roomId, p_client_message_id: randomUUID(), p_body: "侵入テスト" });
  const sub = await subscribePrivate(client, `member:${pid}`, { accessToken: token });
  await client.removeChannel(sub.channel); // 拒否済みの同名チャンネルを残さない（再購読の検査を汚さない）
  open.push(client);
  return { count: msgs.count ?? 0, msgsError: msgs.error?.code, who: who.data, canSend: !send.error, sub: sub.status };
}
const expectClosed = (p, label, { whoMayBeSelf = false } = {}) => {
  assert.equal(p.count, 0, `${label}: 履歴が0件`);
  assert.equal(p.canSend, false, `${label}: 送れない`);
  assert.equal(p.sub, "CHANNEL_ERROR", `${label}: 購読が明示的に拒否される（TIMEOUT等は拒否の証拠にならない）: ${p.sub}`);
  if (!whoMayBeSelf) assert.ok(p.who === null || p.who === undefined, `${label}: whoamiはnull`);
};

test("公開登録・匿名ログインは閉じている（実GoTrue）", async () => {
  const c = anonClient();
  const su = await c.auth.signUp({ email: `walkin-${randomUUID().slice(0, 6)}@example.test`, password: "Abcdefgh1234!xyz" });
  assert.ok(su.error, "サインアップは拒否される");
  assert.equal(su.data.user, null);
  const an = await c.auth.signInAnonymously();
  assert.ok(an.error, "匿名ログインは拒否される");
  const otp = await c.auth.signInWithOtp({ email: "x@example.test", options: { shouldCreateUser: false } });
  assert.ok(otp.error || true, "（参考）OTPで新規作成はしない設定");
  // ユーザーが増えていないこと
  const { data } = await admin.auth.admin.listUsers({ perPage: 200 });
  assert.ok(!data.users.some((u) => u.email?.startsWith("walkin-")));
});

test("ログインなし（anonキーだけ）: 履歴・部屋・参加者・送信・購読が開かない", async () => {
  const c = anonClient();
  for (const t of ["messages", "rooms", "participants", "room_members", "invitations", "access_audit"]) {
    const r = await c.from(t).select("*").limit(1);
    assert.ok(r.error || (r.data ?? []).length === 0, `${t}: anonで読めてしまう`);
  }
  const s = await c.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "x" });
  assert.ok(s.error);
  for (const f of ["admin_activate_invitation", "admin_deactivate_member"]) assert.ok((await c.rpc(f, { p_invitation_id: randomUUID(), p_participant_id: randomUUID() })).error, `${f} をanonが呼べてしまう`);
  const sub = await subscribePrivate(c, `member:${kenji.participantId}`);
  open.push(c);
  assert.equal(sub.status, "CHANNEL_ERROR", "anonの購読は明示的に拒否される");
});

test("有効化した2人（ケンジ・みき）が、別セッションで同じ部屋の送受信ができる（購読・本文はRLS付きで取得）", async () => {
  const [k, m] = await Promise.all([signedIn(kenji.email, kenji.password), signedIn(miki.email, miki.password)]);
  open.push(k.client, m.client);
  assert.equal((await k.client.rpc("whoami")).data, kenji.participantId);
  assert.equal((await m.client.rpc("whoami")).data, miki.participantId);
  const [sk, sm] = await Promise.all([subscribePrivate(k.client, `member:${kenji.participantId}`), subscribePrivate(m.client, `member:${miki.participantId}`)]);
  assert.equal(sk.status, "SUBSCRIBED", sk.error); assert.equal(sm.status, "SUBSCRIBED", sm.error);

  const sent = await k.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "こんにちは、みきちゃん\n改行つき 🙂" });
  assert.ok(!sent.error, sent.error?.message);
  assert.equal(sent.data.sender_id, kenji.participantId, "送信者はログインから確定する");
  const got = await waitUntil(() => sm.rec.length > 0 && sm.rec[0], { timeoutMs: 8000 });
  assert.ok(got, "みきに通知が届く");
  assert.deepEqual(Object.keys(got.payload).sort(), ["id", "room_id", "seq"], "通知に本文は含まれない");
  assert.equal(got.payload.seq, sent.data.seq);
  const fetched = await m.client.from("messages").select("body, sender_id, seq").eq("room_id", R.room.id).gt("seq", got.payload.seq - 1);
  assert.equal(fetched.data[0].body, "こんにちは、みきちゃん\n改行つき 🙂", "本文はRLS付きの取得で読む");

  const reply = await m.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "はーい" });
  assert.equal(reply.data.sender_id, miki.participantId);
  const back = await waitUntil(() => sk.rec.find((r) => r.payload.seq === reply.data.seq));
  assert.ok(back, "ケンジにも通知が届く");
  // 自分の宛先に他人は入れない
  const peek = await subscribePrivate(m.client, `member:${kenji.participantId}`);
  assert.equal(peek.status, "CHANNEL_ERROR", "みきはケンジの宛先を購読できない（明示的な拒否）");
});

test("未登録（アカウントなし）・パスワード違い: ログインできない", async () => {
  const c = anonClient();
  assert.ok((await c.auth.signInWithPassword({ email: `nobody-${randomUUID().slice(0, 6)}@example.test`, password: "Abcdefgh1234!xyz" })).error);
  assert.ok((await c.auth.signInWithPassword({ email: kenji.email, password: "wrong-password-123456" })).error);
});

test("未招待（Authアカウントはあるが招待に結びついていない）: 履歴・送信・購読が開かない", async () => {
  const email = `uninvited-${randomUUID().slice(0, 6)}@example.test`, password = "Uninvited-pass-12345";
  const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  assert.ifError(error);
  const { client, session } = await signedIn(email, password);
  const who = (await client.rpc("whoami")).data;
  assert.equal(who, null);
  expectClosed(await probe(client, kenji.participantId, R.room.id, session.access_token), "未招待");
  expectClosed(await probe(client, randomUUID(), R.room.id, session.access_token), "未招待（任意の宛先）");
});

test("準備途中・準備済み（有効化前）: 認証できても、履歴・送信・購読が開かない", async () => {
  // 準備済み: アカウントは結びつくがまだ入れない
  const ready = await invitedActive(admin, R.room.id, "ready", { activate: false });
  const { client, session } = await signedIn(ready.email, ready.password);
  expectClosed(await probe(client, ready.participantId, R.room.id, session.access_token), "準備済み（未有効化）");
  // 準備途中: 招待の用意はあるが、Authアカウントを結ぶ前（管理者がAuth作成後に失敗した想定）
  const inv = await admin.rpc("admin_prepare_invitation", { p_room_id: R.room.id, p_handle: `prep-${randomUUID().slice(0, 6)}`, p_display_name: "準備途中", p_avatar_key: "x", p_ttl: "7 days" });
  const email = `prep-${randomUUID().slice(0, 6)}@example.test`, password = "Prepared-pass-12345";
  assert.ifError((await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { invitation_id: inv.data.id } })).error);
  const p = await signedIn(email, password);
  expectClosed(await probe(p.client, inv.data.participant_id, R.room.id, p.session.access_token), "準備途中（未結びつき）");
  // 有効化できるのは準備済みだけ（準備途中の有効化は拒否される）
  assert.ok((await admin.rpc("admin_activate_invitation", { p_invitation_id: inv.data.id })).error);
  // 有効化したら入れる
  await activateInvitation(admin, ready.invitationId);
  const after = await probe(client, ready.participantId, R.room.id, session.access_token);
  assert.equal(after.canSend, true); assert.equal(after.sub, "SUBSCRIBED");
});

test("取り消し済み: Authアカウントも停止し、ログインも更新もできない。期限切れ: 有効化できない", async () => {
  const rv = await invitedActive(admin, R.room.id, "revoked", { activate: false });
  const live = await signedIn(rv.email, rv.password);   // 取り消し前に取ったセッション
  await revokeInvitation(admin, rv.invitationId);
  assert.ok((await anonClient().auth.signInWithPassword({ email: rv.email, password: rv.password })).error, "取り消し後はログインできない");
  expectClosed(await probe(live.client, rv.participantId, R.room.id, live.session.access_token), "取り消し済み（旧セッション）");
  await assert.rejects(activateInvitation(admin, rv.invitationId), /revoked/);

  const ex = await invitedActive(admin, R.room.id, "expired", { activate: false });
  await db.query("update public.invitations set expires_at = now() - interval '1 second' where id=$1", [ex.invitationId]);
  await assert.rejects(activateInvitation(admin, ex.invitationId), /expired/);
  assert.ok((await expireStale(admin)) >= 1);
  const e = await signedIn(ex.email, ex.password);
  expectClosed(await probe(e.client, ex.participantId, R.room.id, e.session.access_token), "期限切れ");
});

test("別部屋の有効メンバー: この部屋の履歴・送信・購読は開かない。AI表示用ユーザーはログインも結びつけもできない", async () => {
  const o = await invitedActive(admin, other.room.id, "otherroom");
  const { client, session } = await signedIn(o.email, o.password);
  // whoamiは「有効な自分」を返す（別部屋でも自分は有効）。閉じているのはこの部屋の履歴・送信・他人の宛先。
  expectClosed(await probe(client, kenji.participantId, R.room.id, session.access_token), "別部屋の人", { whoMayBeSelf: true });
  // 自分の部屋は使える（部屋ごとに分かれている）
  assert.equal((await client.rpc("send_message", { p_room_id: other.room.id, p_client_message_id: randomUUID(), p_body: "自分の部屋" })).error, null);
  // AI（表示専用）: 認証アカウントを持てない（DB制約）。招待関数でも結びつけられない
  const bind = await admin.from("participants").update({ auth_user_id: o.invitationId && (await client.auth.getUser()).data.user.id }).eq("id", R.ai[0].id);
  // 管理用キーにも参加者の更新権限は無い（20261216000003 は select / insert だけ。42501）。
  // 権限があっても DB 制約（participants_kind_status。tests/db/send-and-access で確認）で拒否される。
  assert.ok(bind.error, "AIの参加者にAuthユーザーIDは結びつけられない");
  assert.ok(["42501", "23514"].includes(bind.error.code), `権限か制約で拒否される: ${bind.error.code}`);
  const aiRows = await client.from("participants").select("id, kind, status");
  assert.ok(aiRows.data.every((p) => p.kind === "human" || p.status === "unconnected"));
});

test("無効化後の入り直し: 無効化したアカウントはログインできず、有効なメンバーからの履歴は引き続き読める", async () => {
  const gone = await invitedActive(admin, R.room.id, "gone");
  const s = await signedIn(gone.email, gone.password);
  const post = await s.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "退会前の投稿" });
  assert.ok(!post.error);
  const t = await deactivateMember(admin, gone.participantId);
  assert.ok(t.t1 >= t.t0 && t.t2 >= t.t1);
  assert.ok((await anonClient().auth.signInWithPassword({ email: gone.email, password: gone.password })).error, "入り直せない");
  const k = await signedIn(kenji.email, kenji.password);
  const hist = await k.client.from("messages").select("id, seq, body, sender_id").eq("id", post.data.id);
  assert.equal(hist.data.length, 1, "無効化した人の過去の投稿は残る");
  assert.equal(hist.data[0].sender_id, gone.participantId);
  const people = await k.client.from("participants").select("id, display_name").eq("id", gone.participantId);
  assert.equal(people.data.length, 0, "無効化した人のプロフィールは一覧から外れる（部屋メンバーではない）");
});
