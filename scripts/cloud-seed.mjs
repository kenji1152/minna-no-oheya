// クラウド検証用プロジェクトに、架空の部屋・架空の2人・架空の履歴を作る（docs/cloud-verification.md §3・§4）。
// 実在の人・実データは使わない。メールは予約済みドメイン（example.test）だけ。招待メールは送らない（管理APIで作るだけ）。
//   値は .env.cloud.local（CLOUD_*）から読む: node --env-file=.env.cloud.local scripts/cloud-seed.mjs <command>
//     node scripts/cloud-seed.mjs room  [--name "クラウド検証の部屋"]          部屋＋表示専用AI2名（未接続）を作る
//     node scripts/cloud-seed.mjs people --room <id>                            架空の2人を招待→有効化（初期パスワードは .local/cloud-test-accounts.txt・600）
//     node scripts/cloud-seed.mjs history --room <id> [--count 12]              架空の2人として、交互に架空の投稿をする（本人のログインで送る）
// 出力は 時刻・内部ID・件数 だけ。URL・鍵・メール・パスワードは表示しない。
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { activateInvitation, createAdmin, inviteHuman, logLine } from "./admin-lib.mjs";

export const FICTIONAL_PEOPLE = [
  { handle: "kenji-cloud-test", name: "ケンジ（検証）", email: "kenji-cloud-test@example.test" },
  { handle: "miki-cloud-test", name: "みき（検証）", email: "miki-cloud-test@example.test" },
];

export async function makeRoom(admin, name) {
  const { data: room, error } = await admin.from("rooms").insert({ name }).select().single();
  if (error) throw new Error(`部屋の作成: ${error.message}`);
  const { data: ai, error: e2 } = await admin.from("participants").insert([
    { kind: "agent", display_name: "ラバちゃん", avatar_key: "lava", status: "unconnected" },
    { kind: "agent", display_name: "Claude", avatar_key: "claude", status: "unconnected" },
  ]).select();
  if (e2) throw new Error(`AIの表示用プロフィール: ${e2.message}`);
  const { error: e3 } = await admin.from("room_members").insert(ai.map((a) => ({ room_id: room.id, participant_id: a.id })));
  if (e3) throw new Error(`AIの部屋メンバー: ${e3.message}`);
  return room;
}

/** 架空の2人を招待→有効化。何度実行しても増えない（同じ handle は今の状態を返す）。新しく作ったときだけパスワードを sink に渡す。 */
export async function invitePeople(admin, roomId, passwordSink, people = FICTIONAL_PEOPLE) {
  const out = [];
  for (const p of people) {
    const r = await inviteHuman(admin, { roomId, handle: p.handle, displayName: p.name, email: p.email, ttlDays: 30 }, passwordSink);
    const a = r.state === "ready" ? await activateInvitation(admin, r.invitationId) : r;
    out.push({ ...p, participantId: a.participantId, invitationId: a.invitationId, state: a.state, created: r.created });
  }
  return out;
}

/** 本人としてログインし、交互に架空の投稿を送る（送信者はDBがログインから決める）。 */
export async function postHistory({ url, anonKey }, roomId, accounts, count = 12) {
  const clients = [];
  for (const a of accounts) {
    const c = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await c.auth.signInWithPassword({ email: a.email, password: a.password });
    if (error) throw new Error(`架空アカウントのログイン: ${error.message}`);
    clients.push(c);
  }
  const sent = [];
  for (let i = 0; i < count; i++) {
    const c = clients[i % clients.length];
    const reply = i === 1 ? sent[0]?.id ?? null : null;
    const { data, error } = await c.rpc("send_message", { p_room_id: roomId, p_client_message_id: randomUUID(), p_body: `架空の投稿${i + 1}（クラウド検証）${i === 1 ? "\n改行と返信つき" : ""}`, p_reply_to_id: reply });
    if (error) throw new Error(`架空の投稿: ${error.message}`);
    sent.push({ id: data.id, seq: data.seq });
  }
  for (const c of clients) await c.auth.signOut().catch(() => {});
  return sent;
}

export function readAccounts(file = ".local/cloud-test-accounts.txt") {
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { const [handle, email, password] = l.split("\t"); return { handle, email, password }; });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) { const k = rest[i].slice(2); opt[k] = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true; }
  try {
    const url = process.env.SUPABASE_URL || process.env.CLOUD_SUPABASE_URL;
    const anonKey = process.env.SUPABASE_ANON_KEY || process.env.CLOUD_SUPABASE_ANON_KEY;
    const admin = createAdmin({ url, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, cloudRef: process.env.CLOUD_VERIFY_PROJECT_REF });
    if (cmd === "room") {
      const room = await makeRoom(admin, opt.name && opt.name !== true ? opt.name : "クラウド検証の部屋");
      console.log(logLine("room_created", { room: room.id }));
    } else if (cmd === "people") {
      if (!opt.room) throw new Error("--room が必要です");
      mkdirSync(".local", { recursive: true, mode: 0o700 });
      const people = await invitePeople(admin, opt.room, ({ handle, email, password }) => appendFileSync(".local/cloud-test-accounts.txt", `${handle}\t${email}\t${password}\n`, { mode: 0o600 }));
      for (const p of people) console.log(logLine(p.created ? "invited+activated" : "unchanged", { handle: p.handle, participant: p.participantId, state: p.state }));
    } else if (cmd === "history") {
      if (!opt.room) throw new Error("--room が必要です");
      if (!anonKey) throw new Error("CLOUD_SUPABASE_ANON_KEY（公開用のキー）が必要です");
      const accounts = readAccounts().filter((a) => FICTIONAL_PEOPLE.some((p) => p.handle === a.handle));
      if (accounts.length < 2) throw new Error(".local/cloud-test-accounts.txt に架空の2人がいません（先に people を実行）");
      const sent = await postHistory({ url, anonKey }, opt.room, accounts, Number(opt.count ?? 12));
      console.log(logLine("history_posted", { room: opt.room, count: sent.length, first_seq: sent[0]?.seq, last_seq: sent.at(-1)?.seq }));
    } else {
      console.error("使い方: room [--name] | people --room <id> | history --room <id> [--count 12]");
      process.exitCode = 2;
    }
  } catch (e) { console.error(`中止: ${e.message}`); process.exitCode = 1; }
}
