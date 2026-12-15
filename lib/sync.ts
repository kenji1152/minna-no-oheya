// 受信側の再同期ロジック（docs/design.md §11.2）。UIにも通信にも依存しない純粋関数。
// 方針: Broadcastは「再取得の合図」にすぎない。表示・確定してよいのは、DBから取得した行だけで、
//       しかも seq が欠番なしで続く範囲（lastContiguous まで）だけ。抜けの先へは進めない。

export type Row = { id: string; seq: number };

export type SyncState<T extends Row> = {
  /** DBから取得済みの行（seq → 行）。抜けの先の行も保持するが、表示はしない。 */
  rows: ReadonlyMap<number, T>;
  /** 欠番なしで続く最大の seq。0 は「まだ何も確認できていない」。 */
  lastContiguous: number;
  /** 通知で存在が分かっている最大の seq（取得できたとは限らない）。 */
  knownMax: number;
};

export function createSyncState<T extends Row>(): SyncState<T> {
  return { rows: new Map(), lastContiguous: 0, knownMax: 0 };
}

/** DBから取得した行を取り込む。重複・順不同でも結果は同じ。 */
export function applyRows<T extends Row>(state: SyncState<T>, incoming: readonly T[], opts: { windowStart?: boolean } = {}): SyncState<T> {
  const rows = new Map(state.rows);
  for (const r of incoming) rows.set(r.seq, r);
  let last = state.lastContiguous;
  if (opts.windowStart && last === 0 && incoming.length > 0) {
    // 初回読み込み（最新N件）: 窓の先頭より前は「既に確認済みの履歴」として扱い、窓の中の連続性だけ見る。
    last = Math.min(...incoming.map((r) => r.seq)) - 1;
  }
  while (rows.has(last + 1)) last += 1;
  const knownMax = Math.max(state.knownMax, ...incoming.map((r) => r.seq));
  return { rows, lastContiguous: last, knownMax };
}

/** 通知（本文なし）を受けたことの記録。表示は変えない。 */
export function noteNotification<T extends Row>(state: SyncState<T>, seq: number): SyncState<T> {
  return seq > state.knownMax ? { ...state, knownMax: seq } : state;
}

/** 通知の seq が「次の値(+1)」でなければ抜け。 */
export function hasGap<T extends Row>(state: SyncState<T>): boolean {
  return state.knownMax > state.lastContiguous;
}

/** 画面に出してよい行。seq 昇順、欠番の手前まで。 */
export function visibleRows<T extends Row>(state: SyncState<T>): T[] {
  const out: T[] = [];
  for (const [seq, r] of state.rows) if (seq <= state.lastContiguous) out.push(r);
  return out.sort((a, b) => a.seq - b.seq);
}

export type FetchAfter<T extends Row> = (afterSeq: number) => Promise<T[]>;

export type SyncResult<T extends Row> =
  | { ok: true; state: SyncState<T>; attempts: number }
  | { ok: false; state: SyncState<T>; attempts: number; error: "gap" | "fetch" };

/**
 * 最後に連続して確認できた seq より後を DB から読み直し、抜けが埋まるまで繰り返す。
 * 抜けが埋まらなければ失敗を返す（欠けたまま先へ進めない）。
 * 通知が無くても（復帰・再接続）、1回は読み直す。
 */
export async function resync<T extends Row>(
  initial: SyncState<T>,
  fetchAfter: FetchAfter<T>,
  opts: { maxAttempts?: number; wait?: (attempt: number) => Promise<void> } = {},
): Promise<SyncResult<T>> {
  const maxAttempts = opts.maxAttempts ?? 4;
  let state = initial;
  let lastError: "gap" | "fetch" = "gap";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const fetched = await fetchAfter(state.lastContiguous);
      state = applyRows(state, fetched);
      lastError = "gap";
      if (!hasGap(state)) return { ok: true, state, attempts: attempt };
    } catch {
      lastError = "fetch";
    }
    if (attempt < maxAttempts && opts.wait) await opts.wait(attempt);
  }
  return { ok: false, state, attempts: maxAttempts, error: lastError };
}
