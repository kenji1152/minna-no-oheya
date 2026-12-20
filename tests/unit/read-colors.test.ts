// 作業票 #17: 既読の色（lib/read-state.ts の readMark と app/globals.css の色）。
// 二人の AI → 赤 / Claude だけ → 紫 / ラバちゃんだけ → 緑 / 人だけ → 黒。人と AI の両方なら AI の色。色だけに頼らず読み上げの文も付ける。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readMark, type AgentKeyOf } from "../../lib/read-state.ts";

const ME = "me", HUMAN = "human-b", CLAUDE = "ai-claude", LAVA = "ai-lava";
const agents: AgentKeyOf = new Map([[CLAUDE, "claude"], [LAVA, "lava"]]);
const mine = { seq: 5, sender_id: ME };

test("全部の組み合わせ（人・Claude・ラバちゃんが読んだ／読んでいない の 8 通り）で色と読み上げが決まる", () => {
  const want: Record<string, [string, string] | null> = {
    "---": null,
    "H--": ["human", "既読"],
    "-C-": ["claude", "Claude が既読"],
    "--L": ["lava", "ラバちゃんが既読"],
    "-CL": ["both", "Claude とラバちゃんが既読"],
    "HC-": ["claude", "Claude が既読・メンバーも既読"],
    "H-L": ["lava", "ラバちゃんが既読・メンバーも既読"],
    "HCL": ["both", "Claude とラバちゃんが既読・メンバーも既読"],
  };
  for (const [code, exp] of Object.entries(want)) {
    const states = [
      { participant_id: HUMAN, last_read_seq: code[0] === "H" ? 5 : 4 },
      { participant_id: CLAUDE, last_read_seq: code[1] === "C" ? 9 : 4 },
      { participant_id: LAVA, last_read_seq: code[2] === "L" ? 5 : 0 },
      { participant_id: ME, last_read_seq: 99 },
    ];
    const got = readMark(mine, ME, states, agents);
    assert.deepEqual(got && [got.kind, got.label], exp, code);
  }
});

test("自分以外の投稿・取り消した投稿には出さない。自分の既読は数えない。AI だと分からない参加者は人として数える（古い DB）", () => {
  const all = [{ participant_id: CLAUDE, last_read_seq: 9 }, { participant_id: LAVA, last_read_seq: 9 }];
  assert.equal(readMark({ seq: 5, sender_id: HUMAN }, ME, all, agents), null);
  assert.equal(readMark({ ...mine, deleted_at: "2026-12-20T00:00:00Z" }, ME, all, agents), null);
  assert.equal(readMark(mine, ME, [{ participant_id: ME, last_read_seq: 9 }], agents), null);
  assert.equal(readMark(mine, ME, all, new Map())?.kind, "human");
});

test("色: 4色とも背景（--bg）に対して 4.5:1 以上。人だけは黒（--ink と同じ）。前の既読の色（--accent）は使わない", () => {
  const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
  const v = (name: string) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))![1];
  const lum = (h: string) => {
    const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const colors = { human: v("read-human"), claude: v("read-claude"), lava: v("read-lava"), both: v("read-both") };
  for (const [k, c] of Object.entries(colors)) assert.ok(ratio(c, v("bg")) >= 4.5, `${k} ${c} ${ratio(c, v("bg")).toFixed(2)}`);
  assert.equal(colors.human.toLowerCase(), v("ink").toLowerCase());
  assert.equal(new Set(Object.values(colors).map((c) => c.toLowerCase())).size, 4, "4色は全部違う");
  assert.match(css, /\.meta \.read \{ color: var\(--read-human\)/);
  for (const k of ["claude", "lava", "both"]) assert.match(css, new RegExp(`\\.meta \\.read\\.${k} \\{ color: var\\(--read-${k}\\)`));
  assert.doesNotMatch(css, /\.meta \.read \{ color: var\(--accent\)/);
  // 色相: 赤・紫・緑であること（おおまかに）
  const hue = (h: string) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); return { r, g, b }; };
  const red = hue(colors.both), pur = hue(colors.claude), grn = hue(colors.lava);
  assert.ok(red.r > red.g * 2 && red.r > red.b * 2, "赤");
  assert.ok(pur.r > pur.g && pur.b > pur.g, "紫");
  assert.ok(grn.g > grn.r && grn.g > grn.b, "緑");
});
