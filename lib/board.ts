// 黒板（部屋の「決まったこと」を貼る板。docs/design.md §19）の、端末側の部品。純粋な関数だけ。
// 貼る・済んだ・戻す・はがすの権限と上限（10枚・200文字）は DB が守る。ここは表示と入力の手助けだけ。

export type BoardNote = {
  id: string; body: string; created_by: string; created_at: string;
  done_at: string | null; done_by: string | null; source_message_id: string | null;
};

export const BOARD_MAX = 10;   // 貼っておける枚数（済んでいないもの）
export const BOARD_LEN = 200;  // 1枚の文字数（コードポイント）
/** この幅以上（Mac・iPad の横など）では、黒板を左にずっと出す。CSS の @media と同じ値。 */
export const BOARD_WIDE_QUERY = "(min-width: 900px)";

/** DB と同じ整え方: 改行・タブは空白1つに、前後の空白（全角も）を落とす。 */
export function cleanNote(s: string): string {
  return s.replace(/[\r\n\t]+/g, " ").replace(/^[\s　]+|[\s　]+$/g, "");
}

export type NoteCheck = "ok" | "empty" | "too_long";
export function checkNote(s: string): NoteCheck {
  const n = [...cleanNote(s)].length;
  return n === 0 ? "empty" : n > BOARD_LEN ? "too_long" : "ok";
}

/** 投稿から貼るときの下書き: 本文を1行にして、200文字に収める（はみ出す分は「…」）。 */
export function draftFrom(body: string): string {
  const one = [...cleanNote(body)];
  return one.length <= BOARD_LEN ? one.join("") : one.slice(0, BOARD_LEN - 1).join("") + "…";
}

/**
 * AI の提案を見つける: 「📌」のある行の、かぎかっこ「…」の中身（最初の1つ）。
 * 例: 「📌 黒板に貼りますか？「最初の画面は2番」」→ 「最初の画面は2番」。無ければ null。
 * 提案は貼る前の下書き。貼るかどうかは人が決める（押さないと貼られない）。
 */
export function suggestionIn(body: string): string | null {
  for (const line of body.split("\n")) {
    if (!line.includes("📌")) continue;
    const m = /「([^「」]+)」/.exec(line.slice(line.indexOf("📌")));
    if (!m) continue;
    const s = draftFrom(m[1]);
    if (checkNote(s) === "ok") return s;
  }
  return null;
}

/** 貼ってあるもの（古い順）と、済んだもの（新しい順）に分ける。 */
export function splitBoard(rows: BoardNote[]): { open: BoardNote[]; done: BoardNote[] } {
  const open = rows.filter((r) => !r.done_at).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const done = rows.filter((r) => r.done_at).sort((a, b) => b.done_at!.localeCompare(a.done_at!) || a.id.localeCompare(b.id));
  return { open, done };
}

/** DB のエラーを、画面に出す言葉に。 */
export function boardErrorText(err: { code?: string; message?: string } | null | undefined): string {
  if (err?.code === "54000" || /board is full/.test(err?.message ?? "")) return `黒板は${BOARD_MAX}枚までです。済んだものを「済んだ」にしてから貼ってください`;
  if (err?.code === "22023") return `黒板には1〜${BOARD_LEN}文字で書いてください`;
  if (err?.code === "42501") return "黒板を変えられませんでした（お部屋の権限を確かめています）";
  return "黒板を変えられませんでした。通信を確かめてもう一度お試しください";
}

/** 札に出す日付（日本時間の 月/日）。 */
export function shortDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric" }).formatToParts(d);
  return `${p.find((x) => x.type === "month")?.value}/${p.find((x) => x.type === "day")?.value}`;
}
