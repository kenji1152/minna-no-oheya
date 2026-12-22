// プロジェクトごとのお部屋（docs/design.md §20）の、端末側の部品の検査。
import { test } from "node:test";
import assert from "node:assert/strict";
import { byActivity, checkRoomName, cleanRoomName, findRoomByName, foldTree, hasSubRooms, otherUnread, pickRoom, roomErrorText, roomHref, roomSuggestionIn, roomTitle, roomTree, topRooms, unreadLabel, type RoomRow } from "../../lib/rooms.ts";

const row = (id: string, name: string, unread = 0, parent_id: string | null = null): RoomRow => ({ id, name, parent_id, created_at: "2026-12-22T00:00:00Z", last_at: null, unread });

test("名前の整え方は DB と同じ: 改行・連続する空白（全角も）は1つに、前後は落とす", () => {
  assert.equal(cleanRoomName("  セルフケア\nアプリ　"), "セルフケア アプリ");
  assert.equal(cleanRoomName("a　　b\t c"), "a b c");
});

test("名前の長さ: 空・空白だけは empty、41文字以上は too_long、40文字（絵文字は1文字）は ok", () => {
  assert.equal(checkRoomName(""), "empty");
  assert.equal(checkRoomName("　\n "), "empty");
  assert.equal(checkRoomName("あ".repeat(41)), "too_long");
  assert.equal(checkRoomName("😀".repeat(40)), "ok");
});

test("AI の提案（📁）: 📁 のある行のかぎかっこの中身。無い・空・長すぎるものは null", () => {
  assert.deepEqual(roomSuggestionIn("いいですね。\n📁 お部屋を作りますか？「たけぽん注文」"), { name: "たけぽん注文", parent: null });
  assert.deepEqual(roomSuggestionIn("「前の話」\n📁 作りますか？「 セルフケア アプリ 」"), { name: "セルフケア アプリ", parent: null }, "📁 より後ろのかっこだけ");
  assert.deepEqual(roomSuggestionIn("📁 お部屋を作りますか？「たけぽんハウス ＞ ネット注文」"), { name: "ネット注文", parent: "たけぽんハウス" }, "親 ＞ 子");
  assert.deepEqual(roomSuggestionIn("📁「セルフケアアプリ>分身RPG」"), { name: "分身RPG", parent: "セルフケアアプリ" }, "半角 > も");
  assert.equal(roomSuggestionIn("📁「a＞b＞c」"), null, "3段は作らない");
  assert.equal(roomSuggestionIn("📁「＞b」"), null, "親が空");
  assert.equal(roomSuggestionIn("📌 黒板に貼りますか？「2番」"), null, "黒板の提案とは別");
  assert.equal(roomSuggestionIn("📁 お部屋を作りましょう"), null);
  assert.equal(roomSuggestionIn(`📁「${"あ".repeat(41)}」`), null);
});

test("開く部屋: 指定が自分の部屋ならそれ、ちがえば先頭（最後に話した部屋）", () => {
  const rooms = [row("a", "A"), row("b", "B")];
  assert.equal(pickRoom(rooms, "b")?.id, "b");
  assert.equal(pickRoom(rooms, "zzz")?.id, "a");
  assert.equal(pickRoom(rooms, null)?.id, "a");
  assert.equal(pickRoom([], "a"), undefined);
  assert.equal(roomHref("a b"), "/?room=a%20b");
});

test("同じ名前（大文字小文字は同じとみなす）・未読の表示・ほかの部屋の未読の合計", () => {
  const rooms = [row("a", "Shop", 3), row("b", "部屋B", 120), row("c", "C", 0)];
  assert.equal(findRoomByName(rooms, " shop ")?.id, "a");
  assert.equal(findRoomByName(rooms, "なし"), undefined);
  assert.equal(unreadLabel(0), null);
  assert.equal(unreadLabel(5), "5");
  assert.equal(unreadLabel(100), "99+");
  assert.equal(otherUnread(rooms, "a"), 120);
  assert.equal(otherUnread(rooms, "b"), 3);
});

test("エラーの言葉", () => {
  assert.match(roomErrorText({ code: "23505" }), /同じ名前/);
  assert.match(roomErrorText({ code: "54000" }), /30/);
  assert.match(roomErrorText({ code: "22023" }), /1〜40/);
  assert.match(roomErrorText({ code: "42501" }), /権限/);
  assert.match(roomErrorText(null), /通信/);
});

test("入れ子の一覧: 大きなお部屋は中のどれかが話された順、小部屋は親のすぐ下。親が見えない小部屋はいちばん上に", () => {
  // my_rooms は話された順に届く: 分身RPG（セルフケアの中）→ SNS → セルフケア → ネット注文（たけぽんの中）→ たけぽん → 迷子（親が見えない）
  const rooms = [row("rpg", "分身RPG", 0, "self"), row("sns", "SNS"), row("self", "セルフケアアプリ"), row("net", "ネット注文", 0, "take"), row("take", "たけぽんハウス"), row("lost", "迷子", 0, "gone")];
  assert.deepEqual(roomTree(rooms).map((l) => `${l.depth}:${l.room.id}`), ["0:self", "1:rpg", "0:sns", "0:take", "1:net", "0:lost"]);
  assert.deepEqual(topRooms(rooms).map((r) => r.id), ["self", "sns", "take"], "親を選ぶ候補は、本当にいちばん上の部屋だけ");
  assert.equal(hasSubRooms(rooms, "self"), true);
  assert.equal(hasSubRooms(rooms, "sns"), false);
  assert.equal(roomTitle(rooms, "rpg", "x"), "セルフケアアプリ ＞ 分身RPG");
  assert.equal(roomTitle(rooms, "sns", "x"), "SNS");
  assert.equal(roomTitle(rooms, "lost", "x"), "迷子");
  assert.equal(roomTitle(null, "rpg", "そのまま"), "そのまま");
});

test("畳んだ大きなお部屋: 小部屋を隠し、未読は親に足す。今いる小部屋は隠さない", () => {
  const rooms = [row("self", "セルフケアアプリ", 1), row("rpg", "分身RPG", 2, "self"), row("mini", "小さなアプリたち", 3, "self"), row("sns", "SNS")];
  const open = foldTree(rooms, new Set(), "sns");
  assert.deepEqual(open.map((l) => [l.room.id, l.kids, l.folded, l.hiddenUnread]), [["self", 2, false, 0], ["rpg", 0, false, 0], ["mini", 0, false, 0], ["sns", 0, false, 0]]);
  const shut = foldTree(rooms, new Set(["self"]), "sns");
  assert.deepEqual(shut.map((l) => [l.room.id, l.folded, l.hiddenUnread]), [["self", true, 5], ["sns", false, 0]]);
  const inside = foldTree(rooms, new Set(["self"]), "rpg");
  assert.deepEqual(inside.map((l) => [l.room.id, l.hiddenUnread]), [["self", 3], ["rpg", 0], ["sns", 0]]);
  // 小部屋の無い部屋を畳んだことになっていても、何も変わらない
  assert.deepEqual(foldTree(rooms, new Set(["sns"]), "self").map((l) => [l.room.id, l.folded]), [["self", false], ["rpg", false], ["mini", false], ["sns", false]]);
});

test("動きのある順: 話した部屋が上（新しい順）、まだ話していない部屋はその下に作った順。大きなお部屋は中の小部屋の動きでも上がる", () => {
  const at = (r: RoomRow, last: string | null, made: string) => ({ ...r, last_at: last, created_at: made });
  // DB は空の部屋を作った時刻で上に並べてくる（12-22 本番で起きたこと）
  const rooms = [
    at(row("line", "LINE公式アカウント"), null, "2026-12-22T07:00:04Z"),
    at(row("sns", "SNS"), null, "2026-12-22T07:00:03Z"),
    at(row("self", "セルフケアアプリ"), null, "2026-12-22T07:00:00Z"),
    at(row("mini", "小さなアプリたち", 0, "self"), null, "2026-12-22T07:00:02Z"),
    at(row("rpg", "分身RPG", 0, "self"), null, "2026-12-22T07:00:01Z"),
    at(row("main", "みんなのお部屋"), "2026-12-22T06:50:00Z", "2026-12-20T00:00:00Z"),
  ];
  assert.deepEqual(byActivity(rooms).map((r) => r.id), ["main", "self", "rpg", "mini", "sns", "line"]);
  assert.deepEqual(roomTree(rooms).map((l) => `${l.depth}:${l.room.id}`), ["0:main", "0:self", "1:rpg", "1:mini", "0:sns", "0:line"]);
  assert.equal(pickRoom(byActivity(rooms), null)?.id, "main", "開いたときは、いちばん動きのある部屋");
  // 小部屋で話すと、その大きなお部屋ごと一番上へ。小部屋も親の中で上へ
  const later = rooms.map((r) => (r.id === "mini" ? { ...r, last_at: "2026-12-22T08:00:00Z" } : r));
  assert.deepEqual(roomTree(later).map((l) => `${l.depth}:${l.room.id}`), ["0:self", "1:mini", "1:rpg", "0:main", "0:sns", "0:line"]);
});
