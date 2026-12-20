// ラバちゃん用の「URL を開くだけで返信できる入口」（フェーズ4B・docs/design.md §15.7）。
// 背景: ラバちゃん（ChatGPT）のコード実行環境からは Supabase への POST が届かず、フォーム送信は承認待ちで止まりうる。
// ブラウザで URL を開く（GET）ことはできたので、GET で1回だけ書き込める入口を用意する。
// 守ること:
//  - 返信用トークン（AGENT_LAVA_REPLY_TOKEN）はサーバーの中だけで使う。URL・画面・ログには出さない。
//  - URL の key は「ジョブごとの鍵」= HMAC-SHA256(返信用トークン, 用途の印 + job_id)。別のジョブには使えない。一定時間比較で照合する。
//  - body が無い・空なら何も書かない（メールのリンク検査や先読みで書き込まれないため）。使い方だけを表示する。
//  - 「読んだだけ」（作業票 #17・§16）: 同じ URL の最後に done=1 が付いているときだけ、agent_read を1回呼んで既読にする。
//    メールに載せる URL は「&done=」で終わる（値が空なので、リンク検査・先読みで開かれても既読にならない）。
//    返信（body あり）は agent_reply が既読も進めるので、返信するときは「読んだだけ」は要らない。
//  - 書き込みは既存の agent_reply / agent_read（anon キー＋返信用トークン）を1回呼ぶだけ。service_role は使わない。
//    1ジョブ1返信・取消済み・停止中などの判定は、これまでどおり DB が行う。
import { createHmac, timingSafeEqual } from "node:crypto";

export const LAVA_REPLY_PATH = "/api/agent-reply/lava";
const KEY_LABEL = "minna-no-oheya:agent-reply-link:v1:lava:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_REPLY = 2000; // agent_reply と同じ上限（文字数）

/** 返信用トークンが「使える値」のときだけ返す。未設定・「なし」・短すぎる値は閉じたまま（null）。 */
export function usableToken(raw: string | undefined): string | null {
  const t = (raw ?? "").trim();
  if (!t || t === "なし" || t.toLowerCase() === "none" || t.length < 32 || t.length > 256) return null;
  return t;
}

/** ジョブごとの鍵（URL に載せてよい。返信用トークンは復元できない）。 */
export function jobKey(token: string, jobId: string): string {
  return createHmac("sha256", token).update(KEY_LABEL + jobId.toLowerCase()).digest("base64url");
}

export function keyMatches(token: string, jobId: string, key: string): boolean {
  const want = Buffer.from(jobKey(token, jobId));
  const got = Buffer.from(key);
  // 長さが違っても同じだけ比べてから偽を返す
  return timingSafeEqual(want, got.length === want.length ? got : Buffer.alloc(want.length)) && got.length === want.length;
}

/** body の無い URL（ラバちゃんは最後に &body=<返信文> を足して開く）。 */
export function lavaReplyUrl(base: string, token: string, jobId: string): string {
  const u = new URL(LAVA_REPLY_PATH, base);
  u.searchParams.set("job", jobId);
  u.searchParams.set("key", jobKey(token, jobId));
  return u.toString();
}

/** 「読んだだけ」の URL。最後が「&done=」（値なし）。ラバちゃんは最後に 1 を足して開く。 */
export function lavaReadUrl(base: string, token: string, jobId: string): string {
  return `${lavaReplyUrl(base, token, jobId)}&done=`;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export type AgentReplyResult = { ok: boolean; duplicate?: boolean; error?: string; message_id?: string };
export type AgentReadResult = { ok: boolean; duplicate?: boolean; error?: string; must_reply?: boolean };
export type ReplyPage = { status: number; title: string; lines: string[] };

const REASONS: Record<string, string> = {
  unauthorized: "この入口の設定が合っていません。",
  agent_disabled: "ラバちゃんの返信は、いま止められています。",
  job_not_found: "このジョブはありません。",
  room_disabled: "この部屋の AI 返信は、いま止められています。",
  not_member: "ラバちゃんは、いまこの部屋のメンバーではありません。",
  target_gone: "元の投稿は取り消されました。",
  expired: "受け付けの期限（24時間）を過ぎました。",
  job_cancelled: "このジョブは取り消されました。",
  invalid_body: "返信文が空か、長すぎます（2000文字まで）。",
  job_state: "この依頼は、まだ届けていません。",
};

/**
 * 入口の本体（HTTP から切り離した純粋な処理。テストで代役の agent_reply を渡す）。
 * 返すのは画面の中身だけ。返信用トークン・鍵・返信文そのものは画面に載せない。
 */
export async function handleLavaReply(
  params: { job: string | null; key: string | null; body: string | null; done?: string | null },
  token: string | null,
  agentReply: (token: string, jobId: string, body: string) => Promise<AgentReplyResult>,
  agentRead?: (token: string, jobId: string) => Promise<AgentReadResult>,
): Promise<ReplyPage | null> {
  if (!token) return null; // 入口は閉じている（404）
  const job = (params.job ?? "").trim();
  const key = (params.key ?? "").trim();
  if (!UUID.test(job) || !key || !keyMatches(token, job, key)) {
    return { status: 403, title: "受け付けられません", lines: ["この URL では返信できません（鍵が合いません）。届いたメールの URL をそのまま使ってください。"] };
  }
  const body = params.body ?? "";
  if (!body.trim() && (params.done ?? "").trim() === "1" && agentRead) return readOnly(token, job, agentRead);
  if (!body.trim()) {
    return {
      status: 200,
      title: "まだ何も書き込んでいません",
      lines: [
        "この URL の最後に「&body=」と、URL エンコードした返信文を付けて開くと、部屋に1回だけ返信します。",
        `返信文は ${MAX_REPLY} 文字まで。同じジョブに2回目を送っても、返信は増えません。`,
        "返信しないときは、届いたメールの「読んだだけURL」の最後に 1 を付けて開くと、既読だけを付けます。",
      ],
    };
  }
  if ([...body].length > MAX_REPLY) {
    return { status: 422, title: "受け付けられません", lines: [REASONS.invalid_body] };
  }
  let r: AgentReplyResult;
  try {
    r = await agentReply(token, job, body);
  } catch {
    return { status: 503, title: "一時的に失敗しました", lines: ["部屋に書き込めませんでした。少し待ってから、同じ URL をもう一度開いてください（二重には書き込まれません）。"] };
  }
  if (r.ok && r.duplicate) return { status: 200, title: "すでに返信済みです", lines: ["このジョブにはもう返信があります。二重には書き込みませんでした。"] };
  if (r.ok) return { status: 200, title: "書き込みました", lines: ["ラバちゃんの返信を、部屋に1件書き込みました。"] };
  return { status: 409, title: "受け付けられません", lines: [REASONS[r.error ?? ""] ?? "この返信は受け付けられませんでした。"] };
}

async function readOnly(token: string, job: string, agentRead: (token: string, jobId: string) => Promise<AgentReadResult>): Promise<ReplyPage> {
  let r: AgentReadResult;
  try {
    r = await agentRead(token, job);
  } catch {
    return { status: 503, title: "一時的に失敗しました", lines: ["既読を付けられませんでした。少し待ってから、同じ URL をもう一度開いてください（二重には付きません）。"] };
  }
  if (r.ok && r.duplicate) return { status: 200, title: "既読です", lines: ["この依頼は、もう読んだ（または返信した）ことになっています。"] };
  if (r.ok && r.must_reply) {
    return { status: 200, title: "既読にしました（返信が必要です）", lines: ["この依頼には @AI つきの投稿があるので、返信もしてください。専用URLの最後に「&body=」と返信文を付けて開きます。"] };
  }
  if (r.ok) return { status: 200, title: "既読にしました", lines: ["部屋の会話を読んだことにしました。返信は書き込んでいません。"] };
  return { status: 409, title: "受け付けられません", lines: [REASONS[r.error ?? ""] ?? "この依頼は受け付けられませんでした。"] };
}

export function renderPage(p: ReplyPage): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(p.title)}</title></head><body><h1>${escapeHtml(p.title)}</h1>${p.lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}</body></html>`;
}

export const PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store, max-age=0",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
