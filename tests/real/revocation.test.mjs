// 作業票 #7 合格条件2: 有効中に購読していたテストアカウントを無効化し、反映時間と挙動を「既存の購読 / 新規接続 / 再接続」で分けて記録する。
// 実GoTrue・実Realtime・実PostgREST・実Postgres（隔離ローカル、127.0.0.1のみ）。結果は .local/real-results/revocation.json にも保存する。
//
// 計測の定義（すべてテストの Date.now()）:
//   t0 = 無効化の操作開始 / t1 = DBで無効化が確定した（RPC応答）時刻 / t2 = Auth側の停止（ban）が完了した時刻
//   「無効化後の投稿」= 送信の開始時刻が t1 以降のもの（t0〜t1 に開始した投稿は境界なので、数えるが合否には使わない）
//
// 対照実験（フェーズ1相当）: 部屋単位の共有トピック legacy-room:<部屋ID> を、フェーズ1と同じ「有効メンバーだけ購読可」のポリシーで
//   テスト内だけに作り、同じように無効化して通知が届き続けるかを記録する。本番のポリシーではない。終了時に削除する。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { deactivateMember } from "../../scripts/admin-lib.mjs";
import { closeAll, adminClient, anonClient, invitedActive, makeRoom, saveResult, signedIn, sleep, sql, subscribePrivate } from "./helpers.mjs";

const WINDOW_MS = 12_000;     // 無効化後に観察する時間
const EVERY_MS = 250;         // 送信の間隔
let admin, db, R, A, B, C, sa, sb, sc, subA, subB, subC;
const result = { env: { windowMs: WINDOW_MS, sendEveryMs: EVERY_MS, jwtExpSeconds: Number(process.env.REAL_JWT_EXP ?? 3600) } };

before(async () => {
  admin = adminClient(); db = await sql();
  R = await makeRoom(admin, "無効化の計測");
  [A, B, C] = await Promise.all([invitedActive(admin, R.room.id, "sender"), invitedActive(admin, R.room.id, "watcher"), invitedActive(admin, R.room.id, "legacy")]);
  [sa, sb, sc] = await Promise.all([signedIn(A.email, A.password), signedIn(B.email, B.password), signedIn(C.email, C.password)]);
  // 対照実験用（フェーズ1と同じ判定: 接続時に「有効メンバーか」を確認する共有トピック）。この部屋・このテストだけ。
  await db.query(`create function public.test_can_read_legacy(p_topic text) returns boolean language plpgsql stable security definer set search_path = '' as $$
    begin
      if p_topic is null or p_topic !~ '^legacy-room:[0-9a-f-]{36}$' then return false; end if;
      return public.is_active_human_member(substr(p_topic, 13)::uuid);
    end $$`);
  await db.query("grant execute on function public.test_can_read_legacy(text) to authenticated");
  await db.query(`create policy test_legacy_subscribe on realtime.messages for select to authenticated
    using (realtime.messages.extension = 'broadcast' and public.test_can_read_legacy((select realtime.topic())))`);
  subA = await subscribePrivate(sa.client, `member:${A.participantId}`);
  subB = await subscribePrivate(sb.client, `member:${B.participantId}`);
  subC = await subscribePrivate(sc.client, `legacy-room:${R.room.id}`);
});
after(async () => {
  await closeAll();
  await db?.query("drop policy if exists test_legacy_subscribe on realtime.messages").catch(() => {});
  await db?.query("drop function if exists public.test_can_read_legacy(text)").catch(() => {});
  await db?.end();
});

const legacySend = async (n) => (await db.query("select realtime.send(jsonb_build_object('n', $1::int), 'message_created', $2, true)", [n, `legacy-room:${R.room.id}`]), Date.now());

test("準備: 3人（送信者・新方式の観察者・旧方式の対照）が有効な状態で購読でき、通知が届く", async () => {
  assert.equal(subA.status, "SUBSCRIBED", subA.error); assert.equal(subB.status, "SUBSCRIBED", subB.error); assert.equal(subC.status, "SUBSCRIBED", subC.error);
  const t = Date.now();
  const sent = await sa.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "無効化の前" });
  assert.ok(!sent.error);
  await legacySend(0);
  for (let i = 0; i < 100 && (subB.rec.length < 1 || subC.rec.length < 1); i++) await sleep(50);
  assert.equal(subB.rec.length, 1, "有効中: 新方式の宛先に通知が届く");
  assert.equal(subC.rec.length, 1, "有効中: 旧方式の共有トピックにも届く");
  result.baseline = { newDesignDeliveryMs: subB.rec[0].at - t, legacyDeliveryMs: subC.rec[0].at - t };
  const body = await sb.client.from("messages").select("body").eq("room_id", R.room.id);
  assert.equal(body.data[0].body, "無効化の前", "有効中は本文を取得できる");
});

test("無効化: 既存の購読・本文取得・送信・トークン更新・新規接続・再接続を分けて計測する", async (t) => {
  // 送信ループを無効化の前から走らせ、無効化の前後をまたいで通知が届くかを見る（A=新方式、legacy=対照）
  const sends = [];     // { n, start, end, seq }
  let stop = false;
  const loop = (async () => {
    for (let n = 1; !stop; n++) {
      const start = Date.now();
      const r = await sa.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: `計測 ${n}` });
      const end = Date.now();
      sends.push({ n, start, end, seq: r.data?.seq, err: r.error?.message });
      const lstart = Date.now(); await legacySend(n);
      sends[sends.length - 1].legacy = { start: lstart, end: Date.now() };
      await sleep(EVERY_MS);
    }
  })();
  await sleep(1000);

  // --- 無効化（B=新方式の観察者、C=旧方式の対照。同じ操作）
  const dB = await deactivateMember(admin, B.participantId);
  const dC = await deactivateMember(admin, C.participantId);
  const t1 = dB.t1;
  result.deactivate = { dbCommitMs: dB.t1 - dB.t0, authBanMs: dB.t2 - dB.t1, t1Iso: new Date(t1).toISOString() };

  // --- 本文の取得・送信（無効な人の既存画面からの操作）。無効化の確定直後から繰り返し確認し、初めて拒否された時刻を記録する
  let fetchDeniedAt = null, firstProbeCount = null;
  for (let i = 0; i < 200 && !fetchDeniedAt; i++) {
    const r = await sb.client.from("messages").select("id", { count: "exact", head: true }).eq("room_id", R.room.id);
    if (i === 0) firstProbeCount = r.count;
    if (!r.error && r.count === 0) fetchDeniedAt = Date.now(); else await sleep(20);
  }
  const sendTry = await sb.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "無効化後に送る" });
  const bodyTry = await sb.client.from("messages").select("body").eq("room_id", R.room.id).gt("seq", 0);
  const who = await sb.client.rpc("whoami");
  result.existingScreen = {
    bodyFetchDeniedAfterMs: fetchDeniedAt ? fetchDeniedAt - t1 : null,
    firstProbeAfterCommitRows: firstProbeCount,
    bodyRowsReturnedAfterRevoke: bodyTry.data?.length ?? null,
    sendErrorCode: sendTry.error?.code ?? null, sendAllowed: !sendTry.error,
    whoamiAfterRevoke: who.data ?? null,
  };

  // --- 購読の状態（接続自体はしばらく生きていることがある。何が届くかが重要）
  const states = {};
  for (const ms of [500, 3000, WINDOW_MS - 1500]) { await sleep(Math.max(0, t1 + ms - Date.now())); states[`+${ms}ms`] = { newDesign: subB.channel.state, legacy: subC.channel.state }; }
  result.channelStates = states;

  await sleep(Math.max(0, t1 + WINDOW_MS - Date.now()));
  stop = true; await loop;
  await sleep(1500); // 遅れて届く分を待つ

  // --- 通知の集計: 無効化確定(t1)の後に開始した投稿の通知が、無効な購読に届いたか
  const after = sends.filter((s) => s.start >= t1 && !s.err);
  const border = sends.filter((s) => s.start >= dB.t0 && s.start < t1 && !s.err);
  const seqsAfter = new Set(after.map((s) => s.seq));
  const newDesignLeaks = subB.rec.filter((r) => seqsAfter.has(r.payload.seq));
  const newDesignBorder = subB.rec.filter((r) => border.some((s) => s.seq === r.payload.seq));
  const legacyAfterN = new Set(after.map((s) => s.n));
  const legacyLeaks = subC.rec.filter((r) => legacyAfterN.has(r.payload.n));
  const legacyLast = legacyLeaks.length ? legacyLeaks[legacyLeaks.length - 1].at - t1 : null;
  result.notifications = {
    messagesSentAfterRevoke: after.length, messagesInBoundary: border.length,
    newDesign: { receivedAfterRevoke: newDesignLeaks.length, receivedInBoundary: newDesignBorder.length, totalReceived: subB.rec.length },
    legacySharedTopic: { receivedAfterRevoke: legacyLeaks.length, lastReceivedAfterRevokeMs: legacyLast, totalReceived: subC.rec.length },
    senderStillReceives: { sent: sends.filter((s) => !s.err).length, received: subA.rec.length },
  };

  // --- 再接続・新規接続（まだ有効期限内の旧アクセストークンで）
  const oldB = sb.session, oldC = sc.session;
  const refresh = await sb.client.auth.refreshSession({ refresh_token: oldB.refresh_token });
  const relogin = await anonClient().auth.signInWithPassword({ email: B.email, password: B.password });
  // 再接続: 同じクライアントで一度閉じて、旧トークンのまま購読し直す
  await sb.client.removeChannel(subB.channel);
  const resubB = await subscribePrivate(sb.client, `member:${B.participantId}`, { accessToken: oldB.access_token });
  // 新規接続: 別のクライアント（新しいWebSocket）から、旧トークンで購読する
  const fresh = anonClient();
  const freshB = await subscribePrivate(fresh, `member:${B.participantId}`, { accessToken: oldB.access_token });
  // 対照: 旧方式の共有トピックも、いま新規に購読し直すと拒否されるか
  const freshC = await subscribePrivate(anonClient(), `legacy-room:${R.room.id}`, { accessToken: oldC.access_token });
  result.reconnect = {
    tokenRefreshAfterBan: refresh.error ? `拒否: ${refresh.error.message}` : "成功してしまった",
    passwordLoginAfterBan: relogin.error ? `拒否: ${relogin.error.message}` : "成功してしまった",
    resubscribeSameClientOldToken: { newDesign: resubB.status },
    newConnectionOldToken: { newDesign: freshB.status, legacySharedTopic: freshC.status },
  };
  await fresh.removeAllChannels();

  // 旧方式: アクセストークンの再設定（setAuth）でサーバーが認可を取り直すか（再認可のきっかけの確認）
  const legacyBefore = subC.rec.length;
  await sc.client.realtime.setAuth(oldC.access_token);
  await sleep(500);
  const afterSetAuthSendAt = Date.now();
  await legacySend(9001); await legacySend(9002);
  await sleep(1500);
  result.legacyReauthorize = { channelStateAfterSetAuth: subC.channel.state, receivedAfterSetAuth: subC.rec.filter((r) => r.at >= afterSetAuthSendAt).length, extraReceivedTotal: subC.rec.length - legacyBefore, sentAfterSetAuth: 2 };

  saveResult("revocation", result);
  t.diagnostic(JSON.stringify(result));

  // ---- 合否（新方式の約束）
  assert.equal(result.notifications.newDesign.receivedAfterRevoke, 0, "無効化の確定後に開始した投稿の通知が、無効な既存購読に1件も届かない");
  assert.ok(after.length >= 20, `十分な件数（${after.length}件）の無効化後の投稿で確認した`);
  assert.ok(result.existingScreen.firstProbeAfterCommitRows === 0, "確定直後の最初の本文取得から、すでに0件（拒否）");
  assert.equal(result.existingScreen.bodyRowsReturnedAfterRevoke, 0, "新しい本文は取得できない");
  assert.equal(result.existingScreen.sendAllowed, false, "送信は拒否される");
  assert.equal(result.existingScreen.whoamiAfterRevoke, null);
  assert.ok(refresh.error, "更新トークンでアクセストークンを取り直せない");
  assert.ok(relogin.error, "パスワードでも入り直せない");
  assert.equal(resubB.status, "CHANNEL_ERROR", "再接続（旧トークン）は購読が拒否される");
  assert.equal(freshB.status, "CHANNEL_ERROR", "新規接続（旧トークン）は購読が拒否される");
  assert.equal(result.notifications.senderStillReceives.received >= result.notifications.senderStillReceives.sent, true, "有効な送信者への通知は止まらない");
});

test("参考: 有効な2人（送信者と、無効化していない別の人）の受信は、他の人の無効化に影響されない", async () => {
  const D = await invitedActive(admin, R.room.id, "bystander");
  const sd = await signedIn(D.email, D.password);
  const sub = await subscribePrivate(sd.client, `member:${D.participantId}`);
  assert.equal(sub.status, "SUBSCRIBED", sub.error);
  const r = await sa.client.rpc("send_message", { p_room_id: R.room.id, p_client_message_id: randomUUID(), p_body: "別の人への通知" });
  for (let i = 0; i < 100 && sub.rec.length < 1; i++) await sleep(50);
  assert.equal(sub.rec[0]?.payload.seq, r.data.seq);
  await sd.client.removeAllChannels();
});
