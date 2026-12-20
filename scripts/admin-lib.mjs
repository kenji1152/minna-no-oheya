// 管理者専用の操作（招待・有効化・取り消し・無効化・再有効化・片付け）。ブラウザ・アプリ本体からは使わない。
// service_role 鍵を使うので、実行できるのはローカル（127.0.0.1 / localhost）の検証スタックと、
// CLOUD_VERIFY_PROJECT_REF で明示したクラウド検証用プロジェクト1つだけ（docs/cloud-verification.md）。
// 守ること:
//  - AuthのユーザーIDで結びつける。メールアドレスだけで部屋に入れる経路はない（DB関数が app_metadata.invitation_id を照合）。
//  - 途中で失敗したら、未許可のまま止まる（アクセスは「有効化」まで開かない）。再実行しても二重登録・権限昇格しない。
//  - 出力・ログは 時刻・内部ID・変更種別 だけ。メール・パスワード・鍵・本文は出さない。
import { createClient } from "@supabase/supabase-js";
import { lavaReplyUrl, usableToken } from "../lib/agent-reply-link.ts";

export const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/;
// 架空の招待先だけ許可する（実在の人のメールを誤って入れない）。予約済みドメイン（RFC 2606）のみ。
export const FICTIONAL_EMAIL = /^[^@\s]+@([^@\s]+\.)?(example\.(com|org|net)|[^@\s.]+\.(test|invalid|example))$/i;
const BAN_FOREVER = "876000h"; // 約100年。reactivate で解除する

// クラウド検証用プロジェクト（フェーズ4A・docs/cloud-verification.md）。プロジェクトref（20文字）を CLOUD_VERIFY_PROJECT_REF で
// 明示したときだけ、その1つの https://<ref>.supabase.co を許す。ref を書かなければ、今までどおりローカルだけ。
export const PROJECT_REF = /^[a-z0-9]{20}$/;
export function isAllowedAdminUrl(url, cloudRef) {
  if (LOCAL_URL.test(url ?? "")) return true;
  if (!cloudRef) return false;
  if (!PROJECT_REF.test(cloudRef)) throw new Error("CLOUD_VERIFY_PROJECT_REF の形が違います（Supabaseのプロジェクトref・英小文字と数字の20文字）。中止。");
  return url === `https://${cloudRef}.supabase.co` || url === `https://${cloudRef}.supabase.co/`;
}

export function createAdmin({ url, serviceKey, cloudRef }) {
  if (!isAllowedAdminUrl(url, cloudRef)) {
    throw new Error(cloudRef
      ? "SUPABASE_URL が CLOUD_VERIFY_PROJECT_REF のプロジェクト（https://<ref>.supabase.co）と一致しません。中止。"
      : "SUPABASE_URL はローカル（127.0.0.1 / localhost）だけを許可します（クラウド検証用は CLOUD_VERIFY_PROJECT_REF を指定）。中止。");
  }
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_ROLE_KEY（ローカルの値）が必要です。中止。");
  return createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

const must = ({ data, error }, what) => {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
};

/** 状態の種類ごとに1行（時刻・内部ID・変更種別だけ）。 */
export const logLine = (kind, ids) => `${new Date().toISOString()} ${kind} ${Object.entries(ids).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(" ")}`;

async function findAuthUserByInvitation(admin, invitationId) {
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(`Auth一覧: ${error.message}`);
    const hit = data.users.find((u) => u.app_metadata?.invitation_id === invitationId);
    if (hit) return hit;
    if (data.users.length < 200) return null;
  }
  return null;
}

/**
 * 招待を用意して、認証アカウントを結びつけるところまで（有効化はしない）。何度呼んでも同じ結果。
 * @param passwordSink 新しく作ったアカウントの初期パスワードの受け渡し先（画面・ログには出さない）。
 */
export async function inviteHuman(admin, { roomId, handle, displayName, email, avatarKey = "default", ttlDays = 7 }, passwordSink) {
  if (!FICTIONAL_EMAIL.test(email ?? "")) throw new Error("架空の招待先（example.* / .test / .invalid ドメイン）だけを許可します。");
  let inv = must(await admin.rpc("admin_prepare_invitation", { p_room_id: roomId, p_handle: handle, p_display_name: displayName, p_avatar_key: avatarKey, p_ttl: `${ttlDays} days` }), "招待の用意");
  if (inv.state === "revoked" || inv.state === "expired") throw new Error(`この招待は ${inv.state} です。新しい handle で用意し直してください。`);
  if (inv.state !== "preparing") return { ...pick(inv), created: false }; // ready / activated: 何もしない（再処理で増えない）

  // 準備途中: この招待のために作った認証ユーザーがすでにあれば再利用（前回の途中失敗からの復旧）。なければ作る。
  let user = await findAuthUserByInvitation(admin, inv.id);
  let createdNow = false;
  if (!user) {
    const password = randomPassword();
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: { invitation_id: inv.id } });
    if (error) throw new Error(`認証アカウントの作成に失敗（未許可のまま停止）: ${error.message}`);
    user = data.user; createdNow = true;
    await passwordSink?.({ handle, email, password });
  }
  const bound = await admin.rpc("admin_bind_auth_user", { p_invitation_id: inv.id, p_auth_user_id: user.id });
  if (bound.error) {
    if (createdNow) await admin.auth.admin.deleteUser(user.id).catch(() => {}); // 作ったばかりの孤児は片付ける
    throw new Error(`結びつけに失敗（未許可のまま停止）: ${bound.error.message}`);
  }
  inv = bound.data;
  return { ...pick(inv), created: createdNow };
}

export async function activateInvitation(admin, invitationId) {
  return pick(must(await admin.rpc("admin_activate_invitation", { p_invitation_id: invitationId }), "有効化"));
}

export async function revokeInvitation(admin, invitationId) {
  const inv = must(await admin.rpc("admin_revoke_invitation", { p_invitation_id: invitationId }), "招待の取り消し");
  if (inv.auth_user_id) must(await admin.auth.admin.updateUserById(inv.auth_user_id, { ban_duration: BAN_FOREVER }).then((r) => ({ data: r.data, error: r.error })), "認証アカウントの停止");
  return pick(inv);
}

/**
 * 無効化。先にDBで権限を切り（読み取り・送信・購読・通知の宛先から即時に外れる）、次にAuth側を停止する（更新トークンでの再取得を止める）。
 * 戻り値の時刻は、反映時間の記録用（t0=操作開始, t1=DB確定, t2=Auth停止）。
 */
export async function deactivateMember(admin, participantId, { state = "revoked" } = {}) {
  const p = must(await admin.from("participants").select("auth_user_id").eq("id", participantId).single(), "参加者の確認");
  const t0 = Date.now();
  const rooms = must(await admin.rpc("admin_deactivate_member", { p_participant_id: participantId, p_state: state }), "無効化");
  const t1 = Date.now();
  if (p.auth_user_id) must(await admin.auth.admin.updateUserById(p.auth_user_id, { ban_duration: BAN_FOREVER }), "認証アカウントの停止（DBの権限は切断済み。再実行してください）");
  return { rooms, t0, t1, t2: Date.now() };
}

export async function reactivateMember(admin, participantId, roomId) {
  const p = must(await admin.from("participants").select("auth_user_id").eq("id", participantId).single(), "参加者の確認");
  const res = must(await admin.rpc("admin_reactivate_member", { p_participant_id: participantId, p_room_id: roomId }), "再有効化");
  if (p.auth_user_id) must(await admin.auth.admin.updateUserById(p.auth_user_id, { ban_duration: "none" }), "認証アカウントの停止解除");
  return res;
}

/** 片付け（テスト用アカウントの期限後・終了後）: 無効化 → 結びつけを外す → 認証ユーザーを削除。投稿・表示名は残る。 */
export async function cleanupMember(admin, participantId) {
  await deactivateMember(admin, participantId);
  const authId = must(await admin.rpc("admin_unbind_auth_user", { p_participant_id: participantId }), "結びつけの解除");
  if (authId) must(await admin.auth.admin.deleteUser(authId), "認証ユーザーの削除");
  return { removedAuthUser: !!authId };
}

export async function expireStale(admin) {
  return must(await admin.rpc("admin_expire_stale"), "期限切れの整理");
}

/** 一覧（内部IDと状態だけ。メール・パスワードは出さない）。 */
export async function listState(admin, roomId) {
  const invitations = must(await admin.from("invitations").select("id, handle, participant_id, state, expires_at").eq("room_id", roomId).order("created_at"), "招待一覧");
  const members = must(await admin.from("room_members").select("participant_id, role, state").eq("room_id", roomId), "メンバー一覧");
  const people = must(await admin.from("participants").select("id, kind, status"), "参加者一覧");
  const st = new Map(people.map((p) => [p.id, p]));
  return {
    invitations,
    members: members.map((m) => ({ ...m, kind: st.get(m.participant_id)?.kind, status: st.get(m.participant_id)?.status })),
  };
}

const pick = (i) => ({ invitationId: i.id, participantId: i.participant_id, state: i.state, expiresAt: i.expires_at });

import { randomBytes } from "node:crypto";
const randomPassword = () => randomBytes(18).toString("base64url");

// ---------------------------------------------------------------- フェーズ4B: AI の返信（docs/design.md §15）
import { createHash } from "node:crypto";

/** AI ごとの返信用トークンを作る。平文は呼び出し側に渡すだけで、DB には SHA-256 のハッシュだけを送る。作り直すと古いトークンは使えない。 */
export async function setAgentToken(admin, participantId, agentKey, tokenSink) {
  if (!["lava", "claude"].includes(agentKey)) throw new Error("--agent は lava か claude です");
  const token = `minna_agent_${randomBytes(32).toString("base64url")}`;
  const hash = createHash("sha256").update(token, "utf8").digest("hex");
  must(await admin.rpc("admin_set_agent_token", { p_participant_id: participantId, p_agent_key: agentKey, p_token_hash: `\\x${hash}` }), "トークンの設定");
  await tokenSink?.({ participantId, agentKey, token });
  return { participantId, agentKey };
}
export async function setAgentEnabled(admin, participantId, enabled) {
  return must(await admin.rpc("admin_set_agent_enabled", { p_participant_id: participantId, p_enabled: enabled }), "AI のスイッチ");
}
export async function setAgentRoom(admin, roomId, enabled) {
  return must(await admin.rpc("admin_set_agent_room", { p_room_id: roomId, p_enabled: enabled }), "部屋のスイッチ");
}
export async function setAgentMemberState(admin, roomId, participantId, state) {
  return must(await admin.rpc("admin_set_agent_member_state", { p_room_id: roomId, p_participant_id: participantId, p_state: state }), "AI の出入り");
}
/**
 * ラバちゃん用の返信の入口の URL（body なし。docs/design.md §15.7）を作る。ラバちゃん宛てのジョブにだけ作る。
 * URL には job_id とジョブごとの鍵だけが載る（返信用トークンは載らない）。呼び出し側は URL を画面に出さずファイルへ保存する。
 */
export async function lavaReplyLink(admin, jobId, base, token) {
  const t = usableToken(token);
  if (!t) throw new Error("ラバちゃんの返信用トークンがありません（agent-token --agent lava で作るか、AGENT_LAVA_REPLY_TOKEN を設定）");
  const b = new URL(base);
  if (!(b.protocol === "https:" || (b.protocol === "http:" && ["localhost", "127.0.0.1"].includes(b.hostname)))) throw new Error("--base は https（ローカルは http://localhost）にしてください");
  const job = must(await admin.from("agent_jobs").select("id, agent_id, state").eq("id", jobId).maybeSingle(), "ジョブ");
  if (!job) throw new Error("ジョブがありません");
  const conn = must(await admin.from("agent_connections").select("agent_key").eq("participant_id", job.agent_id).maybeSingle(), "AI の接続");
  if (conn?.agent_key !== "lava") throw new Error("このジョブはラバちゃん宛てではありません");
  return { url: lavaReplyUrl(b.origin, t, job.id), jobId: job.id, state: job.state };
}
/** 部屋の参加のしかた（作業票 #17）: signal＝合図つきだけ（既定）/ all＝全部の投稿。 */
export async function setAgentRoomMode(admin, roomId, mode) {
  if (!["signal", "all"].includes(mode)) throw new Error("--mode は signal（合図つきだけ）か all（全部の投稿）です");
  return must(await admin.rpc("admin_set_agent_room_mode", { p_room_id: roomId, p_mode: mode }), "部屋の参加のしかた");
}
/** AI ごとの上限（1時間・1日の取り出し回数、読まれない依頼を取り消すまでの分）。指定しなかった値は今のまま。 */
export async function setAgentLimits(admin, agentKey, { perHour, perDay, staleMinutes } = {}) {
  if (!["lava", "claude"].includes(agentKey)) throw new Error("--agent は lava か claude です");
  const cur = must(await admin.from("agent_limits").select("per_hour, per_day, stale_minutes").eq("agent_key", agentKey).maybeSingle(), "上限");
  const num = (v, name) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} は 0 以上の整数です`);
    return n;
  };
  const h = num(perHour, "--per-hour") ?? cur?.per_hour, d = num(perDay, "--per-day") ?? cur?.per_day, st = num(staleMinutes, "--stale-minutes") ?? cur?.stale_minutes ?? null;
  if (h === undefined || d === undefined) throw new Error("--per-hour と --per-day を指定してください");
  must(await admin.rpc("admin_set_agent_limits", { p_agent_key: agentKey, p_per_hour: h, p_per_day: d, p_stale_minutes: st }), "上限");
  return { agentKey, perHour: h, perDay: d, staleMinutes: st };
}
/** AI の返信の状態（内部ID・状態・件数だけ。本文・トークンは出さない）。 */
export async function agentStatus(admin, roomId) {
  const room = must(await admin.from("agent_room_settings").select("enabled").eq("room_id", roomId).maybeSingle(), "部屋のスイッチ");
  // 参加のしかた・上限は作業票 #17 の DB 更新のあとだけある（無ければ表示しない）
  const modeRes = await admin.from("agent_room_settings").select("mode").eq("room_id", roomId).maybeSingle();
  const limRes = await admin.from("agent_limits").select("agent_key, per_hour, per_day, stale_minutes").order("agent_key");
  const conns = must(await admin.from("agent_connections").select("participant_id, agent_key, enabled"), "AI の接続");
  const jobs = must(await admin.from("agent_jobs").select("*").eq("room_id", roomId).order("created_at"), "ジョブ");
  const events = must(await admin.from("agent_events").select("at, kind, agent_id, job_id, http_status").or(`room_id.eq.${roomId},room_id.is.null`).order("id", { ascending: false }).limit(50), "記録");
  return {
    roomEnabled: !!room?.enabled, connections: conns, jobs, events,
    mode: modeRes.error ? null : (modeRes.data?.mode ?? "signal"),
    limits: limRes.error ? [] : limRes.data ?? [],
  };
}

/**
 * 通知（作業票 #17・PR B）: DB が新しい投稿のたびに起こす入口（/api/push/hook）と合言葉を設定する。off で止める。
 * 合言葉はアプリの環境変数 PUSH_HOOK_SECRET と同じ値。戻り値・ログには出さない。
 */
export async function setPushHook(admin, { url, secret, off } = {}) {
  if (off) {
    must(await admin.rpc("admin_set_push_hook", { p_url: null, p_secret: null }), "通知の入口");
    return { on: false };
  }
  let u;
  try { u = new URL(String(url ?? "")); } catch { throw new Error("--url は https の URL です"); }
  if (u.protocol !== "https:") throw new Error("--url は https の URL です");
  if (u.pathname !== "/api/push/hook" || u.search || u.hash) throw new Error("--url は <アプリのURL>/api/push/hook です");
  if (typeof secret !== "string" || secret.length < 32 || secret.length > 200) throw new Error("合言葉（PUSH_HOOK_SECRET）は 32 文字以上 200 文字以下です");
  must(await admin.rpc("admin_set_push_hook", { p_url: u.toString(), p_secret: secret }), "通知の入口");
  return { on: true };
}
