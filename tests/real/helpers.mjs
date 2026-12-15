// 実Supabase部品（隔離ローカルスタック）に対するテスト用の道具。scripts/real-stack.mjs test から実行する。
// 公開ポートは 127.0.0.1 のみ。外部のSupabase・メール・課金サービスには接続しない。
import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import pg from "pg";
import { loadKeys } from "../../scripts/real-stack.mjs";
import { createAdmin, inviteHuman, activateInvitation } from "../../scripts/admin-lib.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const keys = () => loadKeys();

export function adminClient() { const k = keys(); return createAdmin({ url: k.url, serviceKey: k.serviceKey }); }
export async function sql() { const c = new pg.Client({ connectionString: keys().dbUrl }); await c.connect(); return c; }

/** ブラウザ相当のクライアント（anonキー＋ログイン中ユーザーの権限だけ）。 */
export function anonClient() {
  const k = keys();
  return createClient(k.url, k.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
}
export async function signedIn(email, password) {
  const c = anonClient();
  const { data, error } = await c.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`ログイン失敗: ${error.message}`);
  return { client: c, session: data.session, userId: data.user.id };
}

/** 部屋と、表示専用のAI2名（未接続）を用意する。 */
export async function makeRoom(admin, name = "検証部屋") {
  const { data: room, error } = await admin.from("rooms").insert({ name }).select().single();
  if (error) throw new Error(error.message);
  const { data: ai, error: e2 } = await admin.from("participants").insert([
    { kind: "agent", display_name: "ラバちゃん", avatar_key: "lava", status: "unconnected" },
    { kind: "agent", display_name: "Claude", avatar_key: "claude", status: "unconnected" },
  ]).select();
  if (e2) throw new Error(e2.message);
  const { error: e3 } = await admin.from("room_members").insert(ai.map((a) => ({ room_id: room.id, participant_id: a.id })));
  if (e3) throw new Error(e3.message);
  return { room, ai };
}

/** 架空の人を招待→有効化まで進める（使い捨てのパスワードはメモリだけに持つ）。 */
export async function invitedActive(admin, roomId, label, { activate = true, displayName = label } = {}) {
  let password;
  const email = `${label}-${randomUUID().slice(0, 6)}@example.test`;
  const r = await inviteHuman(admin, { roomId, handle: `${label}-${randomUUID().slice(0, 6)}`, displayName, email }, (x) => { password = x.password; });
  if (activate) await activateInvitation(admin, r.invitationId);
  return { ...r, email, password, label };
}

// 購読に使ったクライアントを覚えておき、テストの最後にまとめてWebSocketを閉じる（開いたままだとプロセスが終了しない）。
const used = new Set();
export async function closeAll() {
  for (const c of used) { await c.removeAllChannels().catch(() => {}); c.realtime.disconnect(); }
  used.clear();
}

/** 非公開チャンネルを購読する。結果（SUBSCRIBED / CHANNEL_ERROR 等）を待って返す。受信は rec に時刻つきで貯める。 */
export async function subscribePrivate(client, topic, { accessToken, timeoutMs = 15000, events = ["message_created"] } = {}) {
  used.add(client);
  await client.realtime.setAuth(accessToken);
  const rec = [];
  const ch = client.channel(topic, { config: { private: true } });
  for (const event of events) ch.on("broadcast", { event }, (m) => rec.push({ at: Date.now(), event, payload: m.payload }));
  const status = await new Promise((resolve) => {
    const t = setTimeout(() => resolve({ status: "TIMEOUT" }), timeoutMs);
    ch.subscribe((s, err) => { if (["SUBSCRIBED", "CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(s)) { clearTimeout(t); resolve({ status: s, error: err?.message }); } });
  });
  return { channel: ch, rec, ...status };
}

export async function waitUntil(fn, { timeoutMs = 8000, everyMs = 50 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await sleep(everyMs);
  }
}

export function saveResult(name, obj) {
  mkdirSync(".local/real-results", { recursive: true });
  writeFileSync(`.local/real-results/${name}.json`, JSON.stringify(obj, null, 2));
}

/**
 * Realtimeの通知用テーブル（realtime.messages）は日付で分割されており、「今日の分」はRealtime自身のジョブが起動後しばらくして作る。
 * それより前に通知を書く（＝送信や既読のトリガー）と no partition エラーになり、購読も 1011 で落ちる。
 * 起動直後に最初の検査が走る場合に備えて、書き込めるようになるまで待つ。
 */
export async function waitForRealtimePartition(db, timeoutMs = 120000) {
  const ok = await waitUntil(async () => {
    try {
      await db.query("begin");
      await db.query("insert into realtime.messages (topic, extension, event, payload, private) values ('probe','broadcast','probe','{}',true)");
      return true;
    } catch { return false; } finally { await db.query("rollback").catch(() => {}); }
  }, { timeoutMs, everyMs: 1000 });
  if (!ok) throw new Error("Realtimeの通知用テーブルに今日の分の区画ができませんでした");
}
