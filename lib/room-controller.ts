// 1つの部屋の送受信の状態管理（Reactに依存しない。画面はこれを表示するだけ）。
// 守ること（docs/design.md §11.1 / §11.2）:
//  - 確定表示は、DBから取得した行のうち seq が欠番なしで続く範囲だけ。確認できた位置は仮表示で進めない。
//  - 自分の送信が成功しても、手前に未取得の抜けがあれば「送信済み・同期待ち」の仮表示で残す。
//    抜けが埋まって確定表示に入ったら仮表示は消える（同じ client_message_id なので二重にならない）。
//  - 履歴の再取得は、応答が返った時点の最新の状態に取り込む（取得中に届いた行を消さない）。
import { applyRows, createSyncState, hasGap, noteNotification, resyncLive, visibleRows, type Row, type SyncState } from "./sync.ts";

export type Message = Row & { client_message_id: string };
export type PendingStatus = "sending" | "sent" | "failed";
export type Pending = { cmid: string; body: string; status: PendingStatus };
export type Snapshot<T extends Message> = { visible: T[]; pending: Pending[]; syncError: boolean; lastContiguous: number };

export type Deps<T extends Message> = {
  initial: T[];
  fetchAfter: (afterSeq: number) => Promise<T[]>;
  rpcSend: (cmid: string, body: string) => Promise<T>; // 失敗は throw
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
          this.changed();
        } while (this.rerun);
      } finally { this.running = null; }
    })();
    return this.running;
  }

  setSyncError(v: boolean) { this.syncError = v; this.changed(); }

  /** 送信。再送は同じ client_message_id（サーバーが重複を1件に畳む）。 */
  async send(body: string): Promise<void> {
    const cmid = this.deps.newId();
    this.pending = [...this.pending, { cmid, body, status: "sending" }];
    this.changed();
    await this.deliver(cmid, body);
  }

  async retry(cmid: string): Promise<void> {
    const p = this.pending.find((x) => x.cmid === cmid);
    if (p) await this.deliver(cmid, p.body);
  }

  private setStatus(cmid: string, status: PendingStatus) {
    this.pending = this.pending.map((x) => (x.cmid === cmid ? { ...x, status } : x));
    this.changed();
  }

  private async deliver(cmid: string, body: string): Promise<void> {
    this.setStatus(cmid, "sending");
    let row: T;
    try { row = await this.deps.rpcSend(cmid, body); } catch { this.setStatus(cmid, "failed"); return; }
    this.state = applyRows(this.state, [row]); // 確定位置は進めない（手前に抜けがあれば保留される）
    this.setStatus(cmid, "sent");              // 確定表示に入るまでは「送信済み・同期待ち」
    if (hasGap(this.state)) await this.sync(); // 手前が未取得なら取り直す
  }
}
