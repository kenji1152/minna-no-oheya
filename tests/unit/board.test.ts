// 黒板（docs/design.md §19）: 端末側の部品（lib/board.ts）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { BOARD_LEN, BOARD_MAX, boardErrorText, checkNote, cleanNote, draftFrom, splitBoard, suggestionIn, type BoardNote } from "../../lib/board.ts";

test("整え方: 改行・タブは空白1つ、前後の空白（全角も）を落とす（DB の board_clean と同じ）", () => {
  assert.equal(cleanNote("  セルフケア:\n最初の画面は2番　"), "セルフケア: 最初の画面は2番");
  assert.equal(cleanNote("a\r\n\r\nb\tc"), "a b c");
  assert.equal(cleanNote("　\n "), "");
});

test("長さ: 空・空白だけは empty、200文字を超えると too_long。絵文字は1文字", () => {
  assert.equal(checkNote(""), "empty");
  assert.equal(checkNote(" 　\n"), "empty");
  assert.equal(checkNote("あ".repeat(BOARD_LEN)), "ok");
  assert.equal(checkNote("😀".repeat(BOARD_LEN)), "ok");
  assert.equal(checkNote("あ".repeat(BOARD_LEN + 1)), "too_long");
});

test("投稿からの下書き: 1行にして、200文字に収める（はみ出すと「…」）", () => {
  assert.equal(draftFrom("2番で\nいこう"), "2番で いこう");
  const long = draftFrom("い".repeat(300));
  assert.equal([...long].length, BOARD_LEN);
  assert.ok(long.endsWith("…"));
  assert.equal(checkNote(long), "ok");
});

test("AI の提案: 📌 のある行の「」の中身。無い・空・📌 より前の「」は拾わない", () => {
  assert.equal(suggestionIn("いいですね！\n📌 黒板に貼りますか？「最初の画面は2番でいく」"), "最初の画面は2番でいく");
  assert.equal(suggestionIn("📌「インスタは実輝さんが決める」を貼りましょうか"), "インスタは実輝さんが決める");
  assert.equal(suggestionIn("「前のかっこ」📌 黒板に貼りますか？「後のかっこ」"), "後のかっこ");
  assert.equal(suggestionIn("黒板に貼りますか？「📌なしの行は拾わない」"), null);
  assert.equal(suggestionIn("📌 黒板に貼りますか？"), null);
  assert.equal(suggestionIn("📌「」"), null);
  assert.equal(suggestionIn("ふつうの返事です"), null);
  assert.equal([...suggestionIn(`📌「${"長".repeat(300)}」`)!].length, BOARD_LEN, "長すぎる提案は200文字に");
});

test("分け方: 貼ってあるものは古い順、済んだものは済んだのが新しい順", () => {
  const n = (id: string, created: string, done: string | null): BoardNote =>
    ({ id, body: id, created_by: "p", created_at: created, done_at: done, done_by: done ? "p" : null, source_message_id: null });
  const { open, done } = splitBoard([
    n("b", "2026-12-22T02:00:00Z", null), n("x", "2026-12-20T00:00:00Z", "2026-12-21T00:00:00Z"),
    n("a", "2026-12-22T01:00:00Z", null), n("y", "2026-12-19T00:00:00Z", "2026-12-22T00:00:00Z"),
  ]);
  assert.deepEqual(open.map((r) => r.id), ["a", "b"]);
  assert.deepEqual(done.map((r) => r.id), ["y", "x"]);
});

test("エラーの言葉: 満杯・長さ・権限・そのほか", () => {
  assert.match(boardErrorText({ code: "54000", message: "board is full" }), new RegExp(`${BOARD_MAX}枚まで`));
  assert.match(boardErrorText({ code: "22023" }), /1〜200文字/);
  assert.match(boardErrorText({ code: "42501" }), /権限/);
  assert.match(boardErrorText(null), /通信/);
});

test("札の日付: 日本時間の 月/日（日付をまたぐ時刻も日本時間で）", async () => {
  const { shortDay } = await import("../../lib/board.ts");
  assert.equal(shortDay("2026-12-21T15:30:00Z"), "12/22");
  assert.equal(shortDay("2026-12-22T14:59:00Z"), "12/22");
  assert.equal(shortDay("bad"), "");
});
