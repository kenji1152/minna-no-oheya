// プロジェクトごとのお部屋（docs/design.md §20）の、端末側の部品。純粋な関数だけ。
// 作る・名前を変えるの権限と上限（1〜40文字・同じ名前なし・1人30部屋）は DB が守る。ここは表示と入力の手助けだけ。

/** my_rooms の1行（届く順はそのまま使わず、byActivity で並べ直す） */
export type RoomRow = { id: string; name: string; parent_id?: string | null; created_at: string; last_at: string | null; unread: number };

/** 一覧に並べる1行: depth 0 が大きなお部屋、1 がその中の小部屋。 */
export type RoomLine = { room: RoomRow; depth: 0 | 1 };

/**
 * 入れ子の一覧に並べ替える。大きなお部屋は「自分か中の小部屋のどれかが最後に話された」順、
 * 小部屋は親のすぐ下に、話された順（届いた順）。親が一覧に無い小部屋は、いちばん上として出す。
 */
export function roomTree(list: RoomRow[]): RoomLine[] {
  const rooms = byActivity(list);
  const ids = new Set(rooms.map((r) => r.id));
  const top = (r: RoomRow) => (r.parent_id && ids.has(r.parent_id) ? r.parent_id : r.id);
  const order: string[] = [];
  for (const r of rooms) { const t = top(r); if (!order.includes(t)) order.push(t); }
  const out: RoomLine[] = [];
  for (const t of order) {
    const parent = rooms.find((r) => r.id === t);
    if (parent) out.push({ room: parent, depth: 0 });
    for (const r of rooms) if (r.id !== t && top(r) === t) out.push({ room: r, depth: 1 });
  }
  return out;
}

/**
 * 動きのある順（実輝さん 12-22「今一番アクティブなお部屋を上部に」）: 最後の投稿が新しい部屋ほど上。
 * まだ誰も話していない部屋は、話した部屋の下に、作った順。同じなら届いた順のまま。
 * （DB の my_rooms は話していない部屋を「作った時刻」で並べるので、作ったばかりの空の部屋が上に来てしまう）
 */
export function byActivity<T extends Pick<RoomRow, "last_at" | "created_at">>(rooms: T[]): T[] {
  const t = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);
  return rooms.map((r, i) => ({ r, i })).sort((a, b) => {
    const x = t(a.r.last_at), y = t(b.r.last_at);
    if (!isNaN(x) && !isNaN(y)) return y - x || a.i - b.i;
    if (!isNaN(x)) return -1;
    if (!isNaN(y)) return 1;
    return (t(a.r.created_at) || 0) - (t(b.r.created_at) || 0) || a.i - b.i;
  }).map((o) => o.r);
}

export type FoldLine = RoomLine & { kids: number; folded: boolean; hiddenUnread: number };

/** 畳んだ大きなお部屋の小部屋を隠した一覧（実輝さん 12-22「トグルでしまえるように」）。
 * 今いる小部屋だけは、畳んでいても見せる。畳んだ部屋には、隠した小部屋の未読を足して出す。 */
export function foldTree(rooms: RoomRow[], folded: ReadonlySet<string>, currentId: string): FoldLine[] {
  const lines = roomTree(rooms);
  const kids = new Map<string, number>();
  for (const l of lines) if (l.depth && l.room.parent_id) kids.set(l.room.parent_id, (kids.get(l.room.parent_id) ?? 0) + 1);
  const hidden = (l: RoomLine) => l.depth === 1 && !!l.room.parent_id && folded.has(l.room.parent_id) && l.room.id !== currentId;
  const hiddenUnread = new Map<string, number>();
  for (const l of lines) if (hidden(l)) hiddenUnread.set(l.room.parent_id!, (hiddenUnread.get(l.room.parent_id!) ?? 0) + Math.max(0, l.room.unread ?? 0));
  return lines.filter((l) => !hidden(l)).map((l) => {
    const n = l.depth ? 0 : kids.get(l.room.id) ?? 0;
    return { ...l, kids: n, folded: n > 0 && folded.has(l.room.id), hiddenUnread: l.depth ? 0 : hiddenUnread.get(l.room.id) ?? 0 };
  });
}

/** いちばん上の部屋（大きなお部屋）だけ。置き場所を選ぶときに使う。 */
export function topRooms(rooms: RoomRow[]): RoomRow[] {
  // DB は小部屋を親にさせないので、親の見えない小部屋も候補にしない
  return roomTree(rooms).filter((l) => l.depth === 0 && !l.room.parent_id).map((l) => l.room);
}

/** 中に小部屋があるか（あれば、ほかの部屋の中へは移せない）。 */
export function hasSubRooms(rooms: RoomRow[], id: string): boolean {
  return rooms.some((r) => r.parent_id === id);
}

/** 見出しに出す名前: 小部屋なら「親 ＞ 子」。 */
export function roomTitle(rooms: RoomRow[] | null, id: string, fallback: string): string {
  const r = rooms?.find((x) => x.id === id);
  if (!r) return fallback;
  const p = r.parent_id ? rooms!.find((x) => x.id === r.parent_id) : undefined;
  return p ? `${p.name} ＞ ${r.name}` : r.name;
}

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

export type RoomSuggestion = { name: string; parent: string | null };

/**
 * AI の提案を見つける: 「📁」のある行の、かぎかっこ「…」の中身（最初の1つ）。
 * 例: 「📁 お部屋を作りますか？「たけぽん注文」」→ { name: "たけぽん注文", parent: null }。
 * 「親 ＞ 子」（> も可）なら、親の中に作る提案。無ければ null。作るかどうかは人が決める（押さないと作られない）。
 */
export function roomSuggestionIn(body: string): RoomSuggestion | null {
  for (const line of body.split("\n")) {
    if (!line.includes("📁")) continue;
    const m = /「([^「」]+)」/.exec(line.slice(line.indexOf("📁")));
    if (!m) continue;
    const parts = m[1].split(/[＞>]/).map(cleanRoomName);
    if (parts.length > 2 || parts.some((x) => checkRoomName(x) !== "ok")) continue;
    return parts.length === 2 ? { name: parts[1], parent: parts[0] } : { name: parts[0], parent: null };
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
  if (/sub rooms/.test(err?.message ?? "")) return "中に小部屋があるお部屋は、ほかのお部屋の中へは移せません";
  if (/parent must be/.test(err?.message ?? "")) return "その置き場所は選べません（大きなお部屋の中だけです）";
  if (err?.code === "22023") return `お部屋の名前は1〜${ROOM_NAME_LEN}文字にしてください`;
  if (err?.code === "42501") return "お部屋を作れませんでした（お部屋の権限を確かめています）";
  return "お部屋を作れませんでした。通信を確かめてもう一度お試しください";
}
