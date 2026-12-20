// 既読・未読の判定（Reactにも通信にも依存しない純粋関数）。docs/design.md §13.2 / §13.3
export type ReadMsg = { seq: number; sender_id: string; deleted_at?: string | null };

/**
 * 「ここから未読」を出す位置: 自分の既読の位置(base)より後で、最初の「他の人の投稿」のseq。なければ null。
 * 自分の投稿は未読にならない（自分で送ったものだから）。取り消された投稿は数えない（読むものが無いため）。
 */
export function firstUnreadSeq(msgs: readonly ReadMsg[], meId: string, base: number): number | null {
  let best: number | null = null;
  for (const m of msgs) {
    if (m.seq <= base || m.sender_id === meId || m.deleted_at) continue;
    if (best === null || m.seq < best) best = m.seq;
  }
  return best;
}

/** 相手（自分以外）の既読の位置のうち最大。2人部屋なら相手1人の位置。 */
export function othersReadSeq(states: readonly { participant_id: string; last_read_seq: number }[], meId: string): number {
  let max = 0;
  for (const s of states) if (s.participant_id !== meId && s.last_read_seq > max) max = s.last_read_seq;
  return max;
}

/** 自分の投稿に「既読」を出すか: 相手が読んだ位置に届いていて、取り消されていないとき。 */
export function showRead(m: ReadMsg, meId: string, othersSeq: number): boolean {
  return m.sender_id === meId && !m.deleted_at && m.seq <= othersSeq;
}

/**
 * 既読として送る位置。画面が見えていて、末尾付近まで読んでいて、まだ送っていない新しい位置があるときだけ。
 * 確認できた連続位置(lastContiguous)までしか送らない（抜けの先は読んでいない）。
 */
export function readTarget(opts: { visible: boolean; atBottom: boolean; lastContiguous: number; sent: number }): number | null {
  if (!opts.visible || !opts.atBottom) return null;
  return opts.lastContiguous > opts.sent ? opts.lastContiguous : null;
}

/**
 * 既読の位置を取り込む。参加者ごとに last_read_seq の最大値を保つ（既読は増えるだけ）。
 * 取得の応答と read_updated の通知のどちらが先に届いても、新しい位置が古い位置で後戻りしない。
 */
export function mergeReads<T extends { participant_id: string; last_read_seq: number }>(prev: readonly T[], incoming: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const r of [...prev, ...incoming]) {
    const cur = byId.get(r.participant_id);
    if (!cur || r.last_read_seq > cur.last_read_seq) byId.set(r.participant_id, r);
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------- 既読の色（作業票 #17・docs/design.md §16.6）
/** AI の参加者 → どの AI か（DB の room_agents が返す）。ここに無い参加者は人として扱う。 */
export type AgentKeyOf = ReadonlyMap<string, "claude" | "lava">;
/** 既読の色の種類: both＝二人の AI（赤）/ claude（紫）/ lava（緑）/ human＝人だけ（黒） */
export type ReadKind = "both" | "claude" | "lava" | "human";
export type ReadMark = { kind: ReadKind; label: string };

/** 参加者の ID → 表示名（読み上げの文に使う）。分からなければ undefined。 */
export type NameOf = (participantId: string) => string | undefined;

/**
 * 投稿の既読の印（2026-12-21: 自分の投稿だけでなく、どの投稿にも出す）。
 * 数えるのは「投稿した本人」と「見ている自分」以外で、その投稿まで読んだ人。誰も読んでいなければ null。
 *  - 二人の AI が読んだ → 赤 / Claude だけ → 紫 / ラバちゃんだけ → 緑 / 人だけ → 黒。人と AI の両方なら AI の色。
 *  - 色だけに頼らない: label は読み上げ用の文。AI の名前は部屋の表示名から作る（固定の文字にしない）。
 * 取り消した投稿には出さない。
 */
export function readMark(
  m: ReadMsg, meId: string, states: readonly { participant_id: string; last_read_seq: number }[], agents: AgentKeyOf, nameOf?: NameOf,
): ReadMark | null {
  if (m.deleted_at) return null;
  const claude: string[] = [], lava: string[] = [];
  let human = false;
  const name = (id: string) => { const n = nameOf?.(id)?.trim(); return n ? n : "AI"; };
  for (const s of states) {
    if (s.participant_id === meId || s.participant_id === m.sender_id || s.last_read_seq < m.seq) continue;
    const k = agents.get(s.participant_id);
    if (k === "claude") claude.push(name(s.participant_id));
    else if (k === "lava") lava.push(name(s.participant_id));
    else human = true;
  }
  const also = human ? "・メンバーも既読" : "";
  const who = [...claude, ...lava].join("と");
  if (claude.length && lava.length) return { kind: "both", label: `${who}が既読${also}` };
  if (claude.length) return { kind: "claude", label: `${who}が既読${also}` };
  if (lava.length) return { kind: "lava", label: `${who}が既読${also}` };
  if (human) return { kind: "human", label: "既読" };
  return null;
}
