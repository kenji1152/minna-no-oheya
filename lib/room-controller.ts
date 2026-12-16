// 1つの部屋の送受信の状態管理（Reactに依存しない。画面はこれを表示するだけ）。
// 守ること（docs/design.md §11.1 / §11.2）:
//  - 確定表示は、DBから取得した行のうち seq が欠番なしで続く範囲だけ。確認できた位置は仮表示で進めない。
//  - 自分の送信が成功しても、手前に未取得の抜けがあれば「送信済み・同期待ち」の仮表示で残す。
//    抜けが埋まって確定表示に入ったら仮表示は消える（同じ client_message_id なので二重にならない）。
//  - 履歴の再取得は、応答が返った時点の最新の状態に取り込む（取得中に届いた行を消さない）。
import { applyRows, createSyncState, hasGap, noteNotification, resyncLive, visibleRows, type Row, type SyncState } from "./sync.ts";

export type Message = Row & { client_message_id: string };
export type PendingStatus = "sending" | "sent" | "failed";
/** 送る内容。kind は text（本文）/ stamp（bodyにスタンプ名）/ image（imagePathに置き場のパス。フェーズ3-6）。 */
export type Outgoing = { kind: "text" | "stamp" | "image"; body: string; replyToId?: string | null; imagePath?: string | null };
export type Pending = { cmid: string; body: string; status: PendingStatus; out: Outgoing };
export type Snapshot<T extends Message> = { visible: T[]; pending: Pending[]; syncError: boolean; lastContiguous: number };

export type Deps<T extends Message> = {
  initial: T[];
  fetchAfter: (afterSeq: number) => Promise<T[]>;
  rpcSend: (cmid: string, out: Outgoing) => Promise<T>; // 失敗は throw
  /** 取消済みの行を、指定のseq以降について取り直す（取消は既存の行の変更で、seqでの取り直しでは届かないため）。省略可。 */
  fetchRetracted?: (fromSeq: number) => Promise<T[]>;
  /** 古い投稿の取り込み用: seq が [from, beforeSeq) の行を返す。省略可。 */
  fetchRange?: (fromSeq: number, beforeSeq: number) => Promise<T[]>;
  newId: () => string;
  wait?: (attempt: number) => Promise<void>;
  maxAttempts?: number;
  onChange?: () => void;
};

export class RoomController<T extends Message> {
  private state: SyncState<T>;
  private pending: Pending[] = [];
  private syncError = false;
  private running: Promise<void> | null = null;
  private rerun = false;

  private deps: Deps<T>;

  constructor(deps: Deps<T>) {
    this.deps = deps;
    this.state = applyRows(createSyncState<T>(), deps.initial, { windowStart: true });
  }

  snapshot(): Snapshot<T> {
    const visible = visibleRows(this.state);
    const confirmed = new Set(visible.map((m) => m.client_message_id));
    return {
      visible,
      pending: this.pending.filter((p) => !confirmed.has(p.cmid)), // 確定表示に入ったものは仮表示から外す
      syncError: this.syncError,
      lastContiguous: this.state.lastContiguous,
    };
  }

  private changed() { this.deps.onChange?.(); }

  /** 本文なしの通知。表示は変えず、取り直しの合図にする。 */
  notify(seq: number): Promise<void> {
    if (Number.isInteger(seq)) this.state = noteNotification(this.state, seq);
    return this.sync();
  }

  /** 最後の連続位置より後をDBから取り直す。同時に1本だけ走らせ、走行中の要求は終了後に1回だけ再実行する。 */
  sync(): Promise<void> {
    if (this.running) { this.rerun = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.rerun = false;
          const res = await resyncLive(
            { get: () => this.state, set: (s) => { this.state = s; this.changed(); } },
            this.deps.fetchAfter,
            { maxAttempts: this.deps.maxAttempts, wait: this.deps.wait },
          );
          this.syncError = !res.ok;
          if (res.ok) await this.refreshRetracted();
          this.changed();
        } while (this.rerun);
      } finally { this.running = null; }
    })();
    return this.running;
  }

  /** 取消の取り直し。通信に失敗しても表示はそのまま（次の機会に再取得）。 */
  async refreshRetracted(): Promise<void> {
    if (!this.deps.fetchRetracted) return;
    const seqs = [...this.state.rows.keys()];
    if (seqs.length === 0) return;
    try {
      const rows = await this.deps.fetchRetracted(Math.min(...seqs));
      this.applyChanged(rows);
    } catch { /* 次の同期でやり直す */ }
  }

  /** 既存の行が変わったもの（取消）を取り込む。まだ持っていない行は無視（連続性は sync が責任を持つ）。 */
  applyChanged(rows: T[]) {
    const known = rows.filter((r) => this.state.rows.has(r.seq));
    if (known.length === 0) return;
    this.state = applyRows(this.state, known);
    this.changed();
  }

  /** 引用元など、いま持っている窓より古い投稿を、指定のseqから窓の手前まで取り込む。 */
  async loadFrom(fromSeq: number): Promise<boolean> {
    if (!this.deps.fetchRange) return false;
    if (this.state.rows.has(fromSeq)) return true; // 実際に持っている行だけを「取得済み」とみなす（最小seqとの比較では、途中の未取得区間を見落とす）
    const seqs = [...this.state.rows.keys()];
    const above = seqs.filter((q) => q > fromSeq);
    const nextHeld = above.length ? Math.min(...above) : Number.MAX_SAFE_INTEGER; // fromSeq より後で、最初に持っている行まで（途中の穴を埋める）
    try {
      const rows = await this.deps.fetchRange(fromSeq, nextHeld);
      this.state = applyRows(this.state, rows);
      this.changed();
      // 取得中に、その範囲の投稿が取り消されていても、取消通知の取り直しは「取得前の最小seq」以降しか見ていない。
      // 取り込んだあと、いまの最小seq（= 取り込んだ範囲の先頭）から取消を取り直して、取消前の本文を残さない。
      await this.refreshRetracted();
      return this.state.rows.has(fromSeq);
    } catch { return false; }
  }

  /** 取消の結果（RPCの応答）を反映する。 */
  applyRetracted(row: T) { this.applyChanged([row]); }

  setSyncError(v: boolean) { this.syncError = v; this.changed(); }

  /** 送信。再送は同じ client_message_id（サーバーが重複を1件に畳む）。 */
  async send(input: string | Outgoing): Promise<void> {
    const out: Outgoing = typeof input === "string" ? { kind: "text", body: input } : input;
    const cmid = this.deps.newId();
    this.pending = [...this.pending, { cmid, body: out.body, out, status: "sending" }];
    this.changed();
    await this.deliver(cmid, out);
  }

  async retry(cmid: string): Promise<void> {
    const p = this.pending.find((x) => x.cmid === cmid);
    if (p) await this.deliver(cmid, p.out);
  }

  private setStatus(cmid: string, status: PendingStatus) {
    this.pending = this.pending.map((x) => (x.cmid === cmid ? { ...x, status } : x));
    this.changed();
  }

  private async deliver(cmid: string, out: Outgoing): Promise<void> {
    this.setStatus(cmid, "sending");
    let row: T;
    try { row = await this.deps.rpcSend(cmid, out); } catch { this.setStatus(cmid, "failed"); return; }
    this.state = applyRows(this.state, [row]); // 確定位置は進めない（手前に抜けがあれば保留される）
    this.setStatus(cmid, "sent");              // 確定表示に入るまでは「送信済み・同期待ち」
    if (hasGap(this.state)) await this.sync(); // 手前が未取得なら取り直す
  }
}
