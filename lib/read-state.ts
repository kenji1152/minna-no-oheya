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
