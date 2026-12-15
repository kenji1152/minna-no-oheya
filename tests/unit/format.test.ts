import { test } from "node:test";
import assert from "node:assert/strict";
import { dayKeyJst, formatTimeJst, validateBody } from "../../lib/format.ts";

test("時刻はJST（UTC+9）。UTC 15:00 は翌日 0:00、日付の区切りもJST", () => {
  assert.equal(formatTimeJst("2026-12-15T15:00:00Z"), "00:00");
  assert.equal(formatTimeJst("2026-12-15T03:05:00Z"), "12:05");
  assert.equal(dayKeyJst("2026-12-15T14:59:59Z"), "2026-12-15");
  assert.equal(dayKeyJst("2026-12-15T15:00:00Z"), "2026-12-16");
});

test("本文の検査はDBと同じ: 空白・全角空白・改行だけは不可、2,000文字まで", () => {
  for (const b of ["", " ", "\n", "　", " \t\n　"]) assert.equal(validateBody(b), "empty");
  assert.equal(validateBody("あ"), "ok");
  assert.equal(validateBody("一行目\n二行目"), "ok");
  assert.equal(validateBody("長".repeat(2000)), "ok");
  assert.equal(validateBody("長".repeat(2001)), "too_long");
  assert.equal(validateBody("😀".repeat(2000)), "ok", "絵文字も1文字として数える（DBのchar_lengthと同じ）");
});
