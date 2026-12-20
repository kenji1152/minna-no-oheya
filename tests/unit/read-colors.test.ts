// 作業票 #17: 既読の色（lib/read-state.ts の readMark と app/globals.css の色）。
// 二人の AI → 赤 / Claude だけ → 紫 / ラバちゃんだけ → 緑 / 人だけ → 黒。人と AI の両方なら AI の色。色だけに頼らず読み上げの文も付ける。
// 2026-12-21: 自分の投稿だけでなく、どの投稿にも出す（投稿した本人と自分以外で、その投稿まで読んだ人から決める）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readMark, type AgentKeyOf } from "../../lib/read-state.ts";

const ME = "me", HUMAN = "human-b", CLAUDE = "ai-claude", LAVA = "ai-lava", OTHER = "human-c";
const agents: AgentKeyOf = new Map([[CLAUDE, "claude"], [LAVA, "lava"]]);
// 読み上げの名前は固定の文字でなく、部屋の表示名から作る（作業票: Claude の表示名を「くろたん」に変えた）
const NAMES: Record<string, string> = { [CLAUDE]: "くろたん", [LAVA]: "ラバちゃん", [HUMAN]: "テストB", [ME]: "わたし", [OTHER]: "テストC" };
const nameOf = (id: string) => NAMES[id];
const mine = { seq: 5, sender_id: ME };

test("全部の組み合わせ（人・Claude・ラバちゃんが読んだ／読んでいない の 8 通り）で色と読み上げが決まる。名前は表示名から", () => {
  const want: Record<string, [string, string] | null> = {
    "---": null,
    "H--": ["human", "既読"],
    "-C-": ["claude", "くろたんが既読"],
    "--L": ["lava", "ラバちゃんが既読"],
    "-CL": ["both", "くろたんとラバちゃんが既読"],
    "HC-": ["claude", "くろたんが既読・メンバーも既読"],
    "H-L": ["lava", "ラバちゃんが既読・メンバーも既読"],
    "HCL": ["both", "くろたんとラバちゃんが既読・メンバーも既読"],
  };
  for (const [code, exp] of Object.entries(want)) {
    const states = [
      { participant_id: HUMAN, last_read_seq: code[0] === "H" ? 5 : 4 },
      { participant_id: CLAUDE, last_read_seq: code[1] === "C" ? 9 : 4 },
      { participant_id: LAVA, last_read_seq: code[2] === "L" ? 5 : 0 },
      { participant_id: ME, last_read_seq: 99 },
    ];
    const got = readMark(mine, ME, states, agents, nameOf);
    assert.deepEqual(got && [got.kind, got.label], exp, code);
  }
});

test("表示名が分からない AI は「AI」と読む（名前の取得に失敗しても、印は出る）", () => {
  const all = [{ participant_id: CLAUDE, last_read_seq: 9 }, { participant_id: LAVA, last_read_seq: 9 }];
  assert.equal(readMark(mine, ME, all, agents)?.label, "AIとAIが既読");
  assert.equal(readMark(mine, ME, [{ participant_id: LAVA, last_read_seq: 9 }], agents, () => undefined)?.label, "AIが既読");
  assert.equal(readMark(mine, ME, [{ participant_id: LAVA, last_read_seq: 9 }], agents, () => "  ")?.label, "AIが既読", "空白だけの名前も使わない");
});

test("どの投稿にも出す: 他の人・AI の投稿にも、投稿した本人と自分以外で、その投稿まで読んだ人から決める", () => {
  // 人Bの投稿 seq 5: 投稿した本人(B)と自分(ME)は数えない
  const fromB = { seq: 5, sender_id: HUMAN };
  assert.equal(readMark(fromB, ME, [{ participant_id: HUMAN, last_read_seq: 9 }, { participant_id: ME, last_read_seq: 9 }], agents, nameOf), null, "本人と自分しか読んでいなければ出さない");
  assert.deepEqual(readMark(fromB, ME, [{ participant_id: HUMAN, last_read_seq: 9 }, { participant_id: CLAUDE, last_read_seq: 5 }], agents, nameOf), { kind: "claude", label: "くろたんが既読" });
  assert.deepEqual(readMark(fromB, ME, [{ participant_id: OTHER, last_read_seq: 5 }], agents, nameOf), { kind: "human", label: "既読" }, "第三の人が読んだ");
  assert.equal(readMark(fromB, ME, [{ participant_id: OTHER, last_read_seq: 4 }], agents, nameOf), null, "その投稿まで読んでいなければ出さない");
  // AI(くろたん)の投稿: くろたん本人の既読は数えない。ラバちゃんが読めば緑
  const fromClaude = { seq: 7, sender_id: CLAUDE };
  assert.equal(readMark(fromClaude, ME, [{ participant_id: CLAUDE, last_read_seq: 9 }], agents, nameOf), null);
  assert.deepEqual(readMark(fromClaude, ME, [{ participant_id: CLAUDE, last_read_seq: 9 }, { participant_id: LAVA, last_read_seq: 7 }], agents, nameOf), { kind: "lava", label: "ラバちゃんが既読" });
  assert.deepEqual(readMark(fromClaude, ME, [{ participant_id: HUMAN, last_read_seq: 7 }, { participant_id: LAVA, last_read_seq: 8 }], agents, nameOf), { kind: "lava", label: "ラバちゃんが既読・メンバーも既読" });
});

test("取り消した投稿には出さない（自分の・他の人の）。自分の既読は数えない。AI だと分からない参加者は人として数える（古い DB）", () => {
  const all = [{ participant_id: CLAUDE, last_read_seq: 9 }, { participant_id: LAVA, last_read_seq: 9 }, { participant_id: OTHER, last_read_seq: 9 }];
  assert.equal(readMark({ ...mine, deleted_at: "2026-12-20T00:00:00Z" }, ME, all, agents, nameOf), null);
  assert.equal(readMark({ seq: 5, sender_id: HUMAN, deleted_at: "2026-12-20T00:00:00Z" }, ME, all, agents, nameOf), null);
  assert.equal(readMark(mine, ME, [{ participant_id: ME, last_read_seq: 9 }], agents, nameOf), null);
  assert.equal(readMark(mine, ME, all, new Map(), nameOf)?.kind, "human");
});

test("画面: 既読の印は、自分の投稿に限らず、どの投稿の時刻のそばにも出す（readMark に表示名を渡す）", () => {
  const src = readFileSync(new URL("../../app/chat.tsx", import.meta.url), "utf8");
  assert.match(src, /readMark\(m, meId, reads, agentKeys, nameOf\)/);
  assert.doesNotMatch(src, /mine && .*readMark/);
  const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.meta \{[^}]*flex: none/, "時刻と既読の欄は縮まない（iPhone の幅で吹き出しの側が折り返す）");
  assert.match(css, /\.row\.me \.meta \{ text-align: right; \}/, "右側の吹き出しでは右寄せ・左側では左寄せ（吹き出しの側にそろう）");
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
