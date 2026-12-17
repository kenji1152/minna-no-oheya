// 管理者向けCLI（ローカルの検証スタック、または CLOUD_VERIFY_PROJECT_REF で明示したクラウド検証用プロジェクト専用）。使い方は docs/design.md §12.6 と README を参照。
//   SUPABASE_URL=http://127.0.0.1:54421 SUPABASE_SERVICE_ROLE_KEY=... node scripts/admin.mjs <command> [--option value]
//   invite       --room <uuid> --handle <id> --name <表示名> --email <架空アドレス> [--ttl-days 7]   （有効化はしない）
//   activate     --invitation <uuid>
//   revoke       --invitation <uuid>                    入室前の招待の取り消し
//   deactivate   --participant <uuid> [--left]          入室後の無効化（投稿は残る）
//   reactivate   --participant <uuid> --room <uuid>
//   expire-stale                                        期限切れの招待を整理
//   cleanup      --participant <uuid>                   テスト用アカウントの片付け
//   status       --room <uuid>                          内部IDと状態だけ表示
// 出力は 時刻・内部ID・変更種別 だけ。メール・パスワード・鍵は出さない（新規アカウントの初期パスワードは .local/test-accounts.txt に権限600で保存）。
import { appendFileSync, mkdirSync } from "node:fs";
import { activateInvitation, cleanupMember, createAdmin, deactivateMember, expireStale, inviteHuman, listState, logLine, reactivateMember, revokeInvitation } from "./admin-lib.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const ACCOUNTS_FILE = process.env.CLOUD_VERIFY_PROJECT_REF ? ".local/cloud-test-accounts.txt" : ".local/test-accounts.txt";
const opt = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) { const k = rest[i].slice(2); opt[k] = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true; }
const need = (...ks) => ks.forEach((k) => { if (!opt[k] || opt[k] === true) throw new Error(`--${k} が必要です`); });

try {
  const admin = createAdmin({ url: process.env.SUPABASE_URL || process.env.CLOUD_SUPABASE_URL, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, cloudRef: process.env.CLOUD_VERIFY_PROJECT_REF });
  if (cmd === "invite") {
    need("room", "handle", "name", "email");
    const r = await inviteHuman(admin, { roomId: opt.room, handle: opt.handle, displayName: opt.name, email: opt.email, ttlDays: Number(opt["ttl-days"] ?? 7) }, ({ handle, email, password }) => {
      mkdirSync(".local", { recursive: true });
      appendFileSync(ACCOUNTS_FILE, `${handle}\t${email}\t${password}\n`, { mode: 0o600 });
    });
    console.log(logLine(r.created ? "invite_prepared+auth_bound" : "invite_unchanged", { invitation: r.invitationId, participant: r.participantId, state: r.state }));
  } else if (cmd === "activate") {
    need("invitation");
    const r = await activateInvitation(admin, opt.invitation);
    console.log(logLine("activated", { invitation: r.invitationId, participant: r.participantId, state: r.state }));
  } else if (cmd === "revoke") {
    need("invitation");
    const r = await revokeInvitation(admin, opt.invitation);
    console.log(logLine("invite_revoked", { invitation: r.invitationId, participant: r.participantId, state: r.state }));
  } else if (cmd === "deactivate") {
    need("participant");
    const r = await deactivateMember(admin, opt.participant, { state: opt.left ? "left" : "revoked" });
    console.log(logLine("deactivated", { participant: opt.participant, rooms: r.rooms }));
  } else if (cmd === "reactivate") {
    need("participant", "room");
    const r = await reactivateMember(admin, opt.participant, opt.room);
    console.log(logLine("reactivated", { participant: opt.participant, room: opt.room, result: r.replace(/ /g, "_") }));
  } else if (cmd === "expire-stale") {
    console.log(logLine("invite_expired", { count: await expireStale(admin) }));
  } else if (cmd === "cleanup") {
    need("participant");
    const r = await cleanupMember(admin, opt.participant);
    console.log(logLine("auth_unbound", { participant: opt.participant, auth_user_removed: r.removedAuthUser }));
  } else if (cmd === "status") {
    need("room");
    const s = await listState(admin, opt.room);
    for (const i of s.invitations) console.log(`invitation=${i.id} handle=${i.handle} participant=${i.participant_id} state=${i.state} expires=${i.expires_at}`);
    for (const m of s.members) console.log(`member participant=${m.participant_id} kind=${m.kind} role=${m.role} room_state=${m.state} status=${m.status}`);
  } else {
    console.error("使い方: invite | activate | revoke | deactivate | reactivate | expire-stale | cleanup | status（先頭のコメント参照）");
    process.exit(2);
  }
} catch (e) {
  console.error(`中止: ${e.message}`);
  process.exit(1);
}
