// 返信（引用）の表示用の抜粋と、取消の表示。引用は本文のコピーを保存せず、いつも元の行から作る（取り消すと引用からも消える）。docs/design.md §13.4
import { stampOf } from "./stamps.ts";

export const RETRACTED_TEXT = "メッセージの送信を取り消しました";
export const QUOTE_MAX = 40;
/** 送信取消ができる時間。DBの retract_message（24時間）と同じ。単体テストでマイグレーションとの一致を検査する。 */
export const RETRACT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type QuoteSrc = { kind?: string; body: string; deleted_at?: string | null };

/** 引用に出す短い文字列。改行は空白にして、QUOTE_MAX 文字（コードポイント単位）で切る。 */
export function quotePreview(src: QuoteSrc | undefined | null): string {
  if (!src) return "元の投稿を読み込めません";
  if (src.deleted_at) return RETRACTED_TEXT;
  if (src.kind === "stamp") { const s = stampOf(src.body); return s ? `${s.emoji} ${s.label}（スタンプ）` : "スタンプ"; }
  if (src.kind === "image") return "📷 写真";
  const flat = src.body.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > QUOTE_MAX ? `${chars.slice(0, QUOTE_MAX).join("")}…` : flat;
}

/** 取消ボタンを出すか（送信者本人・取消前・24時間以内）。最終判断はDB。 */
export function canRetract(m: { sender_id: string; created_at: string; deleted_at?: string | null }, meId: string, now: number): boolean {
  if (m.sender_id !== meId || m.deleted_at) return false;
  return now - new Date(m.created_at).getTime() <= RETRACT_WINDOW_MS;
}

/**
 * 引用元の控え（読み込み範囲の外にある投稿）に、取り直した行を入れる。取消は後戻りしない:
 * すでに取消済みの行を、取消前の古い行（遅れて届いた応答）で置き換えない（lib/sync.ts の applyRows と同じ規則）。
 */
export function mergeQuoteCache<T extends { id: string; deleted_at?: string | null }>(prev: Record<string, T>, rows: T[]): Record<string, T> {
  const next = { ...prev };
  for (const r of rows) {
    const cur = next[r.id];
    if (cur?.deleted_at && !r.deleted_at) continue;
    next[r.id] = r;
  }
  return next;
}

/** 控えと、いま読み込んでいる行のどちらかが取消済みなら、取消済みのほうを採る（どの順序で届いても、本文は戻らない）。 */
export function pickQuoteSource<T extends { deleted_at?: string | null }>(loaded: T | undefined, cached: T | undefined): T | undefined {
  if (loaded?.deleted_at) return loaded;
  if (cached?.deleted_at) return cached;
  return loaded ?? cached;
}

/** 取消の通知で取り直す引用元のID。控えに入っているものだけでなく、いま初回の取得中のものも含める（取得中に取り消されても、取消前の応答を残さないため）。 */
export function idsToRefresh(cached: Iterable<string>, inflight: Iterable<string>): string[] {
  return [...new Set([...cached, ...inflight])];
}

/**
 * 初回取得中の引用元の記録。取得ごとに自分の目印（token）で登録し、自分が登録したものだけを消す。
 * 古い取得が遅れて終わっても、同じIDで始まった新しい取得の記録は消えない。
 */
export type InflightMap = Map<string, object>;
export function trackInflight(map: InflightMap, ids: Iterable<string>, token: object): () => void {
  const mine = [...ids];
  for (const id of mine) map.set(id, token);
  let released = false;
  return () => { // 何度呼んでも、自分の登録だけを一度だけ消す
    if (released) return;
    released = true;
    for (const id of mine) if (map.get(id) === token) map.delete(id);
  };
}
