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
// フェーズ4B（AI の返信。docs/design.md §15）:
//   agent-token  --participant <AIのID> --agent lava|claude   返信用トークンを作る（作り直すと古いものは無効）。平文は .local/agent-tokens/ にだけ保存
//   agent-on / agent-off   --participant <AIのID>             AI ごとのスイッチ
//   agent-room   --room <uuid> --on | --off                    部屋ごとのスイッチ（既定は無効）
//   agent-room-mode --room <uuid> --mode signal|all            部屋の参加のしかた: 合図つきだけ（既定）／全部の投稿（作業票 #17）
//   agent-limits --agent lava|claude [--per-hour N] [--per-day N] [--stale-minutes N]   AI ごとの上限（1時間・1日の回数、読まれない依頼の期限）
//   agent-member --room <uuid> --participant <AIのID> --state active|left|revoked   AI の退室・無効化・戻す
//   agent-status --room <uuid>                                 スイッチ・ジョブ・記録（内部IDと状態だけ）
// 作業票 #17・PR B（通知。docs/design.md §17）:
//   push-hook --url <アプリのURL>/api/push/hook | --off      DB が新しい投稿のたびに起こす入口。合言葉は環境変数 PUSH_HOOK_SECRET から読む（画面に出さない）
//   agent-reply-url --job <ジョブID> --base <アプリのURL>     ラバちゃん用の返信の入口の URL（body なし・§15.7）を .local/agent-reply-urls/ にだけ保存
//                       トークンは AGENT_LAVA_REPLY_TOKEN、無ければ agent-token で保存したファイルから読む。URL・鍵は画面に出さない
// 出力は 時刻・内部ID・変更種別 だけ。メール・パスワード・鍵は出さない（新規アカウントの初期パスワードは .local/test-accounts.txt に権限600で保存）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { agentStatus, lavaReplyLink, setAgentEnabled, setAgentLimits, setAgentMemberState, setAgentRoom, setAgentRoomMode, setAgentToken, setPushHook } from "./admin-lib.mjs";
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
  } else if (cmd === "agent-token") {
    need("participant", "agent");
    const dir = process.env.CLOUD_VERIFY_PROJECT_REF ? ".local/agent-tokens-cloud" : ".local/agent-tokens";
    await setAgentToken(admin, opt.participant, opt.agent, ({ agentKey, token }) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(`${dir}/${agentKey}.txt`, `${token}\n`, { mode: 0o600 });
    });
    console.log(logLine("agent_token_set", { participant: opt.participant, agent: opt.agent, saved_to: `${dir}/${opt.agent}.txt` }));
  } else if (cmd === "agent-on" || cmd === "agent-off") {
    need("participant");
    console.log(logLine(cmd === "agent-on" ? "agent_enabled" : "agent_disabled", { participant: opt.participant, enabled: String(await setAgentEnabled(admin, opt.participant, cmd === "agent-on")) }));
  } else if (cmd === "agent-room") {
    need("room");
    if (!!opt.on === !!opt.off) throw new Error("--on か --off のどちらか1つを付けてください");
    console.log(logLine(opt.on ? "room_enabled" : "room_disabled", { room: opt.room, enabled: String(await setAgentRoom(admin, opt.room, !!opt.on)) }));
  } else if (cmd === "agent-room-mode") {
    need("room", "mode");
    console.log(logLine("room_mode_set", { room: opt.room, mode: await setAgentRoomMode(admin, opt.room, opt.mode) }));
  } else if (cmd === "agent-limits") {
    need("agent");
    const r = await setAgentLimits(admin, opt.agent, { perHour: opt["per-hour"], perDay: opt["per-day"], staleMinutes: opt["stale-minutes"] });
    console.log(logLine("agent_limits_set", { agent: r.agentKey, per_hour: String(r.perHour), per_day: String(r.perDay), stale_minutes: String(r.staleMinutes ?? "-") }));
  } else if (cmd === "push-hook") {
    if (!!opt.url === !!opt.off) throw new Error("--url <アプリのURL>/api/push/hook か --off のどちらか1つを付けてください");
    const r = await setPushHook(admin, opt.off ? { off: true } : { url: opt.url, secret: process.env.PUSH_HOOK_SECRET });
    console.log(logLine(r.on ? "push_hook_on" : "push_hook_off", {}));
  } else if (cmd === "agent-member") {
    need("room", "participant", "state");
    console.log(logLine("agent_member_state", { room: opt.room, participant: opt.participant, state: await setAgentMemberState(admin, opt.room, opt.participant, opt.state) }));
  } else if (cmd === "agent-status") {
    need("room");
    const s = await agentStatus(admin, opt.room);
    console.log(`room=${opt.room} agent_replies=${s.roomEnabled ? "on" : "off"}${s.mode ? ` mode=${s.mode}` : ""}`);
    for (const l of s.limits) console.log(`limits agent=${l.agent_key} per_hour=${l.per_hour} per_day=${l.per_day} stale_minutes=${l.stale_minutes}`);
    for (const c of s.connections) console.log(`agent participant=${c.participant_id} key=${c.agent_key} enabled=${c.enabled}`);
    for (const j of s.jobs) console.log(`job=${j.id} agent=${j.agent_id} message=${j.message_id} state=${j.state} attempts=${j.attempts} at=${j.created_at}${j.to_seq != null ? ` range=${j.from_seq}..${j.to_seq} must_reply=${j.must_reply}` : ""}`);
    for (const e of s.events) console.log(`event at=${e.at} kind=${e.kind} agent=${e.agent_id ?? "-"} job=${e.job_id ?? "-"}${e.http_status ? ` http=${e.http_status}` : ""}`);
  } else if (cmd === "agent-reply-url") {
    need("job", "base");
    const cloud = !!process.env.CLOUD_VERIFY_PROJECT_REF;
    const tokenFile = `${cloud ? ".local/agent-tokens-cloud" : ".local/agent-tokens"}/lava.txt`;
    const token = process.env.AGENT_LAVA_REPLY_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : "");
    const r = await lavaReplyLink(admin, opt.job, opt.base, token);
    const dir = cloud ? ".local/agent-reply-urls-cloud" : ".local/agent-reply-urls";
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${dir}/${r.jobId}.txt`, `${r.url}\n`, { mode: 0o600 });
    console.log(logLine("agent_reply_url_saved", { job: r.jobId, state: r.state, saved_to: `${dir}/${r.jobId}.txt` }));
  } else {
    console.error("使い方: invite | activate | revoke | deactivate | reactivate | expire-stale | cleanup | status | agent-token | agent-on | agent-off | agent-room | agent-room-mode | agent-limits | agent-member | agent-status | agent-reply-url | push-hook（先頭のコメント参照）");
    process.exit(2);
  }
} catch (e) {
  console.error(`中止: ${e.message}`);
  process.exit(1);
}
