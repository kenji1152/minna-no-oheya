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
