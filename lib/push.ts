// 通知（Web Push）を送る部品（作業票 #17・PR B・docs/design.md §17）。
// DB の送信待ち（push_claim）から送り先の端末を受け取り、VAPID の署名つき・aes128gcm で暗号化して送る。
// 送信は web-push（ライブラリ）で中身を作り、fetch で送る（外部の有料サービスは使わない。届け先は各ブラウザの通知サービス）。
// 届かなくなった端末（404・410）だけを消す。ほかの失敗（混雑・一時的な不調）では消さない（次の投稿でまた送る）。
import { timingSafeEqual, createHash } from "node:crypto";
import { generateRequestDetails } from "web-push";

/** push_claim の1行（送り先の端末ごと） */
export type PushRow = {
  outbox_id: number | string;
  message_id: string;
  room_id: string;
  sender_name: string;
  sender_kind: "human" | "agent";
  kind: "text" | "stamp" | "image";
  body: string;
  subscription_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};
export type Vapid = { publicKey: string; privateKey: string; subject: string };

const BODY_MAX = 60;
const TTL_SECONDS = 24 * 60 * 60; // 1日で消える（何日も後に古い知らせを出さない）
const ROUNDS = 5; // 1回の呼び出しで取り出す回数の上限（関数の実行時間を抑える）
const LIMIT = 20;

/** 知らせの文: 送った人の名前（AI は「（AI）」つき）と、本文の先頭。画像・スタンプは種類だけ。 */
export function notificationText(r: Pick<PushRow, "sender_name" | "sender_kind" | "kind" | "body">): { title: string; body: string } {
  const title = r.sender_kind === "agent" ? `${r.sender_name}（AI）` : r.sender_name;
  if (r.kind === "image") return { title, body: "[画像]" };
  if (r.kind === "stamp") return { title, body: "[スタンプ]" };
  const flat = [...r.body.replace(/[\s　]+/g, " ").trim()];
  return { title, body: flat.length > BODY_MAX ? flat.slice(0, BODY_MAX - 1).join("") + "…" : flat.join("") };
}

/**
 * 端末へ渡す中身（暗号化される）。tag は投稿ID（同じ投稿の知らせが重なったら1つにまとめる）。
 * 開く場所はその部屋（§20）。部屋の名前が分かれば、見出しに「・部屋の名前」を足す（どのプロジェクトの話か分かるように）。
 */
export function payloadFor(r: PushRow, roomName?: string | null): string {
  const t = notificationText(r);
  const title = roomName ? `${t.title}・${roomName}` : t.title;
  return JSON.stringify({ title, body: t.body, tag: r.message_id, url: `/?room=${encodeURIComponent(r.room_id)}` });
}

export function vapidFromEnv(env: Record<string, string | undefined>): Vapid | null {
  const publicKey = env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject || !/^(mailto:|https:\/\/)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

export function buildPushRequest(r: PushRow, vapid: Vapid, payload: string): { url: string; init: RequestInit } {
  const d = generateRequestDetails(
    { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } },
    payload,
    { vapidDetails: vapid, TTL: TTL_SECONDS, urgency: "high", contentEncoding: "aes128gcm" },
  );
  const headers = Object.fromEntries(Object.entries(d.headers).map(([k, v]) => [k, String(v)]));
  return { url: d.endpoint, init: { method: d.method, headers, body: d.body ? new Uint8Array(d.body) : null } };
}

/** DB から起こされた入口の合言葉。32 文字未満の設定は使わない。長さの違いも時間で漏らさない（ハッシュどうしを比べる）。 */
export function hookSecretOk(given: string | null | undefined, expected: string | null | undefined): boolean {
  if (!given || !expected || expected.length < 32) return false;
  const h = (s: string) => createHash("sha256").update(s, "utf8").digest();
  return timingSafeEqual(h(given), h(expected));
}

export type PushDeps = {
  claim: (limit: number) => Promise<PushRow[]>;
  finish: (outboxIds: Array<number | string>, gone: string[]) => Promise<void>;
  fetch: typeof fetch;
  vapid: Vapid | null;
  /** 部屋の名前（取れなければ見出しに足さないだけ。通知は送る） */
  roomNames?: (ids: string[]) => Promise<Map<string, string>>;
};
export type PushSummary = { configured: boolean; sent: number; gone: number; failed: number };

export async function runPushHook(deps: PushDeps): Promise<PushSummary> {
  const s: PushSummary = { configured: !!deps.vapid, sent: 0, gone: 0, failed: 0 };
  if (!deps.vapid) return s;
  for (let round = 0; round < ROUNDS; round++) {
    const rows = await deps.claim(LIMIT);
    if (!rows.length) break;
    const gone: string[] = [];
    let names = new Map<string, string>();
    if (deps.roomNames) { try { names = await deps.roomNames([...new Set(rows.map((r) => r.room_id))]); } catch { /* 名前なしで送る */ } }
    await Promise.all(rows.map(async (r) => {
      try {
        const { url, init } = buildPushRequest(r, deps.vapid!, payloadFor(r, names.get(r.room_id)));
        const res = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
        if (res.ok) s.sent++;
        else if (res.status === 404 || res.status === 410) { s.gone++; gone.push(r.subscription_id); }
        else s.failed++;
      } catch {
        s.failed++;
      }
    }));
    await deps.finish([...new Set(rows.map((r) => r.outbox_id))], gone);
  }
  return s;
}

type RpcClient = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }> };
export function supabasePushQueue(admin: RpcClient): Pick<PushDeps, "claim" | "finish"> {
  return {
    claim: async (limit) => {
      const { data, error } = await admin.rpc("push_claim", { p_limit: limit });
      if (error) throw new Error(`通知の取り出し: ${error.message}`);
      return (data ?? []) as PushRow[];
    },
    finish: async (ids, gone) => {
      const { error } = await admin.rpc("push_finish", { p_outbox_ids: ids, p_gone: gone });
      if (error) throw new Error(`通知の結果の記録: ${error.message}`);
    },
  };
}

/** 部屋の名前を管理用キーで読む（rooms は管理用キーで読める。20261216000003）。 */
export function supabaseRoomNames(admin: unknown): (ids: string[]) => Promise<Map<string, string>> {
  type Q = { from: (t: string) => { select: (c: string) => { in: (k: string, v: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }> } } };
  return async (ids) => {
    if (!ids.length) return new Map();
    const { data, error } = await (admin as Q).from("rooms").select("id, name").in("id", ids);
    if (error) throw new Error(`部屋の名前: ${error.message}`);
    return new Map(((data ?? []) as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  };
}
