// プロジェクトごとのお部屋（docs/design.md §20）の、端末側の部品の検査。
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRoomName, cleanRoomName, findRoomByName, otherUnread, pickRoom, roomErrorText, roomHref, roomSuggestionIn, unreadLabel, type RoomRow } from "../../lib/rooms.ts";

const row = (id: string, name: string, unread = 0): RoomRow => ({ id, name, created_at: "2026-12-22T00:00:00Z", last_at: null, unread });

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
  assert.equal(roomSuggestionIn("いいですね。\n📁 お部屋を作りますか？「たけぽん注文」"), "たけぽん注文");
  assert.equal(roomSuggestionIn("「前の話」\n📁 作りますか？「 セルフケア アプリ 」"), "セルフケア アプリ", "📁 より後ろのかっこだけ");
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
