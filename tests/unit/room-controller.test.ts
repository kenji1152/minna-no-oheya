import { test } from "node:test";
import assert from "node:assert/strict";
import { RoomController, type Message } from "../../lib/room-controller.ts";
import { applyRows, createSyncState, resync, visibleRows } from "../../lib/sync.ts";

const m = (seq: number, cmid = `c${seq}`): Message => ({ id: `m${seq}`, seq, client_message_id: cmid });
const deferred = <V>() => { let res!: (v: V) => void; let rej!: (e: unknown) => void; const p = new Promise<V>((a, b) => { res = a; rej = b; }); return { p, res, rej }; };
const seqs = (c: RoomController<Message>) => c.snapshot().visible.map((x) => x.seq);
const noWait = async () => {};

// DBの代役。committed は「いまDBにある行」。取得は after より後を返す。
function setup(opts: { initial: number[]; db: number[]; fetch?: (after: number, db: Message[]) => Promise<Message[]> }) {
  const db = opts.db.map((s) => m(s));
  const calls: number[] = [];
  const sent: { cmid: string; seq: number }[] = [];
  let nextSendSeq = 0;
  const ctl = new RoomController<Message>({
    initial: opts.initial.map((s) => m(s)),
    newId: (() => { let i = 0; return () => `mine${++i}`; })(),
    wait: noWait,
    maxAttempts: 2,
    fetchAfter: async (after) => { calls.push(after); return opts.fetch ? opts.fetch(after, db) : db.filter((r) => r.seq > after); },
    rpcSend: async (cmid) => {
      const row = m(nextSendSeq, cmid);
      db.push(row); db.sort((a, b) => a.seq - b.seq); sent.push({ cmid, seq: row.seq });
      return row;
    },
  });
  return { ctl, db, calls, sent, willSendAs: (n: number) => { nextSendSeq = n; } };
}

// ================= 指摘1: 取得中に届いた送信成功行を、古い応答で消さない =================
test("指摘1: 1・2表示中に再取得を開始 → 送信成功で3を表示 → 古い空の応答が返っても3は消えない（送信の通知は届かない）", async () => {
  const slow = deferred<Message[]>();
  let first = true;
  const t = setup({ initial: [1, 2], db: [1, 2], fetch: (after, db) => { if (first) { first = false; return slow.p; } return Promise.resolve(db.filter((r) => r.seq > after)); } });
  const syncing = t.ctl.sync();               // 再取得を開始（seq>2 を要求。応答はまだ）
  assert.deepEqual(t.calls, [2]);
  t.willSendAs(3);
  await t.ctl.send("こんにちは");              // 送信成功: seq=3。通知(notify)は一切呼ばない
  assert.deepEqual(seqs(t.ctl), [1, 2, 3], "3を表示した");
  assert.equal(t.ctl.snapshot().lastContiguous, 3);
  slow.res([]);                                // 開始時点では何も無かった、古い空の応答が今ごろ返る
  await syncing;
  assert.deepEqual(seqs(t.ctl), [1, 2, 3], "3は消えない");
  assert.equal(t.ctl.snapshot().lastContiguous, 3, "確認できた位置も戻らない");
  assert.equal(t.ctl.snapshot().pending.length, 0);
});

test("指摘1（対照）: 旧方式（開始時点の状態に応答を取り込んで丸ごと置き換え）だと3が消える＝このテストの条件は不具合を再現できる", async () => {
  let held = applyRows(createSyncState<Message>(), [m(1), m(2)]);
  const startSnapshot = held;                  // 取得開始時点の状態
  const stale = await resync(startSnapshot, async () => []);   // 古い空の応答
  held = applyRows(held, [m(3)]);              // その間に送信成功で3
  held = stale.state;                          // 旧実装: 応答後の状態で上書き
  assert.deepEqual(visibleRows(held).map((x) => x.seq), [1, 2], "旧方式では3が消える");
});

test("指摘1: 取得中に3の通知が届き、最初の応答が空/古くても、再取得で3が確定し、既存の1・2は消えない", async () => {
  const slow = deferred<Message[]>();
  let first = true;
  const t = setup({ initial: [1, 2], db: [1, 2, 3], fetch: (after, db) => { if (first) { first = false; return slow.p; } return Promise.resolve(db.filter((r) => r.seq > after)); } });
  const syncing = t.ctl.sync();
  const viaNotify = t.ctl.notify(3);           // 走行中の要求は終了後に1回だけ再実行される
  slow.res([]);
  await Promise.all([syncing, viaNotify]);
  assert.deepEqual(seqs(t.ctl), [1, 2, 3]);
  assert.deepEqual(t.calls, [2, 2, 3], "空応答で抜けが残るため同じ位置(2)から再試行→3を取得。走行中の要求の再実行は最新の位置(3)から");
});

// ================= 指摘2: 抜けの先で成功した自分の送信は「送信済み・同期待ち」で残す =================
test("指摘2: 1・2表示中に自分の送信が4で成功し3が未取得 → 4は仮表示で残り、確定位置は2のまま", async () => {
  const slow = deferred<Message[]>();
  const t = setup({ initial: [1, 2], db: [1, 2, 3], fetch: () => slow.p });   // 履歴取得が遅い
  t.willSendAs(4);
  const sending = t.ctl.send("四番目");
  await new Promise((r) => setImmediate(r));
  let s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2], "4は確定表示に出さない");
  assert.equal(s.lastContiguous, 2, "確定位置を進めない（§11.2）");
  assert.deepEqual(s.pending.map((p) => [p.cmid, p.status]), [["mine1", "sent"]], "「送信済み・同期待ち」の仮表示で残る");
  slow.res([m(3), m(4, "mine1")]);             // 遅れて履歴が返る
  await sending;
  s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2, 3, 4], "3が届いたら4まで確定");
  assert.equal(s.pending.length, 0, "仮表示は消える");
  assert.equal(s.visible.filter((x) => x.client_message_id === "mine1").length, 1, "4は重複しない");
});

test("指摘2: 履歴取得が失敗し続けても、4は仮表示で残り、確定表示は進まず、同期失敗が出る。その後3が届けば重複なく確定", async () => {
  let fail = true;
  const t = setup({ initial: [1, 2], db: [1, 2, 3], fetch: async (after, db) => { if (fail) throw new Error("offline"); return db.filter((r) => r.seq > after); } });
  t.willSendAs(4);
  await t.ctl.send("四番目");
  let s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2]);
  assert.equal(s.lastContiguous, 2);
  assert.equal(s.syncError, true, "失敗を表示できる状態");
  assert.deepEqual(s.pending.map((p) => p.status), ["sent"], "仮表示のまま残る（消えない）");
  assert.deepEqual(t.calls, [2, 2], "毎回、最後に連続して確認できた位置(2)から再試行");
  fail = false;                                // 回復し、3の通知が届く
  await t.ctl.notify(3);
  s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2, 3, 4]);
  assert.equal(s.pending.length, 0);
  assert.equal(s.syncError, false);
  assert.equal(s.visible.filter((x) => x.client_message_id === "mine1").length, 1);
});

test("指摘2: 取得は成功するが3がまだ見えない（4だけ返る）間は、4を確定せず仮表示のまま。3が見えたら切り替わる", async () => {
  let threeVisible = false;
  const t = setup({ initial: [1, 2], db: [1, 2, 3], fetch: async (after, db) => db.filter((r) => r.seq > after && (threeVisible || r.seq !== 3)) });
  t.willSendAs(4);
  await t.ctl.send("四番目");
  let s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2]);
  assert.equal(s.syncError, true, "抜けが埋まらないので失敗表示");
  assert.equal(s.pending[0].status, "sent");
  threeVisible = true;
  await t.ctl.sync();
  s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2, 3, 4]);
  assert.equal(s.pending.length, 0);
});

test("指摘2: 3が通知で先に届いたあとに4の送信が成功する場合は、そのまま確定表示（仮表示は残らない）", async () => {
  const t = setup({ initial: [1, 2], db: [1, 2, 3] });
  await t.ctl.notify(3);
  t.willSendAs(4);
  await t.ctl.send("四番目");
  const s = t.ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2, 3, 4]);
  assert.equal(s.pending.length, 0);
});

// ================= 送信失敗・再送 =================
test("送信失敗は『送信失敗』で残り、再試行は同じclient_message_idで送る。成功すれば確定表示に1件だけ", async () => {
  const ids: string[] = [];
  let ok = false;
  const ctl = new RoomController<Message>({
    initial: [m(1), m(2)], newId: () => "same-id", wait: noWait, maxAttempts: 1,
    fetchAfter: async () => [],
    rpcSend: async (cmid) => { ids.push(cmid); if (!ok) throw new Error("net"); return m(3, cmid); },
  });
  await ctl.send("再送テスト");
  assert.deepEqual(ctl.snapshot().pending.map((p) => p.status), ["failed"]);
  ok = true;
  await ctl.retry("same-id");
  assert.deepEqual(ids, ["same-id", "same-id"], "再送は同じID");
  const s = ctl.snapshot();
  assert.deepEqual(s.visible.map((x) => x.seq), [1, 2, 3]);
  assert.equal(s.pending.length, 0);
});
