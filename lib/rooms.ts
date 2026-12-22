// プロジェクトごとのお部屋（docs/design.md §20）の、端末側の部品。純粋な関数だけ。
// 作る・名前を変えるの権限と上限（1〜40文字・同じ名前なし・1人30部屋）は DB が守る。ここは表示と入力の手助けだけ。

/** my_rooms の1行（最後の投稿が新しい順で届く） */
export type RoomRow = { id: string; name: string; created_at: string; last_at: string | null; unread: number };

export const ROOM_NAME_LEN = 40;

/** DB と同じ整え方: 改行・連続する空白（全角も）を空白1つに、前後の空白を落とす。 */
export function cleanRoomName(s: string): string {
  return s.replace(/[\s　]+/g, " ").replace(/^ | $/g, "");
}

export type RoomNameCheck = "ok" | "empty" | "too_long";
export function checkRoomName(s: string): RoomNameCheck {
  const n = [...cleanRoomName(s)].length;
  return n === 0 ? "empty" : n > ROOM_NAME_LEN ? "too_long" : "ok";
}

/** 同じ名前の部屋（大文字小文字は同じとみなす。DB と同じ）。 */
export function findRoomByName(rooms: RoomRow[], name: string): RoomRow | undefined {
  const k = cleanRoomName(name).toLowerCase();
  return rooms.find((r) => r.name.toLowerCase() === k);
}

/**
 * AI の提案を見つける: 「📁」のある行の、かぎかっこ「…」の中身（最初の1つ）。
 * 例: 「📁 お部屋を作りますか？「たけぽん注文」」→ 「たけぽん注文」。無ければ null。
 * 作るかどうかは人が決める（押さないと作られない）。
 */
export function roomSuggestionIn(body: string): string | null {
  for (const line of body.split("\n")) {
    if (!line.includes("📁")) continue;
    const m = /「([^「」]+)」/.exec(line.slice(line.indexOf("📁")));
    if (!m) continue;
    const s = cleanRoomName(m[1]);
    if (checkRoomName(s) === "ok") return s;
  }
  return null;
}

/** 開く部屋: 指定があって自分の部屋ならそれ、無ければ一覧の先頭（最後に話した部屋）。 */
export function pickRoom<T extends { id: string }>(rooms: T[], wanted: string | null | undefined): T | undefined {
  return (wanted ? rooms.find((r) => r.id === wanted) : undefined) ?? rooms[0];
}

/** 部屋を開くアドレス。 */
export function roomHref(id: string): string {
  return `/?room=${encodeURIComponent(id)}`;
}

/** 未読の数の表示（99 を超えたら 99+）。0 なら出さない。 */
export function unreadLabel(n: number): string | null {
  return n <= 0 ? null : n > 99 ? "99+" : String(n);
}

/** ほかの部屋の未読の合計（狭い画面の「部屋」ボタンに出す）。 */
export function otherUnread(rooms: RoomRow[], current: string): number {
  return rooms.reduce((a, r) => (r.id === current ? a : a + Math.max(0, r.unread)), 0);
}

/** DB のエラーを、画面に出す言葉に。 */
export function roomErrorText(err: { code?: string; message?: string } | null | undefined): string {
  if (err?.code === "23505" || /already used/.test(err?.message ?? "")) return "同じ名前のお部屋がもうあります";
  if (err?.code === "54000" || /too many rooms/.test(err?.message ?? "")) return "お部屋は30までです";
  if (err?.code === "22023") return `お部屋の名前は1〜${ROOM_NAME_LEN}文字にしてください`;
  if (err?.code === "42501") return "お部屋を作れませんでした（お部屋の権限を確かめています）";
  return "お部屋を作れませんでした。通信を確かめてもう一度お試しください";
}
