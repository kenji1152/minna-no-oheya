import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRows, createSyncState, hasGap, noteNotification, resync, visibleRows, type Row } from "../../lib/sync.ts";

const r = (seq: number): Row => ({ id: `m${seq}`, seq });
const seqs = (s: ReturnType<typeof createSyncState<Row>>) => visibleRows(s).map((x) => x.seq);
// DBの代役: 指定したseqだけを持ち、afterSeqより後を昇順で返す。呼ばれた引数を記録する。
const fakeDb = (have: number[]) => {
  const calls: number[] = [];
  return { calls, fetch: async (after: number) => { calls.push(after); return have.filter((s) => s > after).sort((a, b) => a - b).map(r); } };
};

test("11.2 例: 1,2,4の順に通知 → 4は表示せず、seq>2 から読み直して3を取得し1〜4が揃う", async () => {
  let s = applyRows(createSyncState<Row>(), [r(1)]);
  s = applyRows(s, [r(2)]);
  assert.deepEqual(seqs(s), [1, 2]);
  s = noteNotification(s, 4);                 // 通知4が先に届く（3が抜けている）
  assert.equal(hasGap(s), true);
  assert.deepEqual(seqs(s), [1, 2], "4は確定・表示しない");
  assert.equal(s.lastContiguous, 2, "確認済みの位置は抜けの先へ進めない");
  const db = fakeDb([1, 2, 3, 4]);
  const res = await resync(s, db.fetch);
  assert.ok(res.ok);
  assert.deepEqual(db.calls, [2], "読み直しは seq > 2 から");
  assert.deepEqual(seqs(res.state), [1, 2, 3, 4]);
  assert.equal(res.state.lastContiguous, 4);
});

test("11.2 通知が逆順（4,3）・重複で届いても、最終的な表示は同じ", async () => {
  const final = async (order: number[]) => {
    let s = applyRows(createSyncState<Row>(), [r(1), r(2)]);
    for (const n of order) s = noteNotification(s, n);
    const res = await resync(s, fakeDb([1, 2, 3, 4]).fetch);
    assert.ok(res.ok);
    return seqs(res.state);
  };
  const expected = [1, 2, 3, 4];
  assert.deepEqual(await final([3, 4]), expected);
  assert.deepEqual(await final([4, 3]), expected);
  assert.deepEqual(await final([4, 4, 3, 3, 4]), expected);
});

test("11.2 DBから取得した行が順不同・重複でも結果は同じ（冪等）", () => {
  const a = applyRows(createSyncState<Row>(), [r(3), r(1), r(2), r(2), r(1)]);
  const b = applyRows(applyRows(createSyncState<Row>(), [r(1), r(2)]), [r(3), r(3)]);
  assert.deepEqual(seqs(a), [1, 2, 3]);
  assert.deepEqual(seqs(b), [1, 2, 3]);
});

test("11.2 読み直しても3が見つからない間は『確認できた位置』を進めず、再試行後に失敗を返す", async () => {
  let s = applyRows(createSyncState<Row>(), [r(1), r(2)]);
  s = noteNotification(s, 4);
  const db = fakeDb([1, 2, 4]); // 3は（反映遅れなどで）まだ見えない
  const waits: number[] = [];
  const res = await resync(s, db.fetch, { maxAttempts: 3, wait: async (n) => { waits.push(n); } });
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.error, "gap");
  assert.equal(db.calls.length, 3, "再試行した");
  assert.deepEqual(db.calls, [2, 2, 2], "毎回、最後に連続して確認できた位置(2)から");
  assert.deepEqual(seqs(res.state), [1, 2], "欠けたまま4を表示しない");
  assert.equal(res.state.lastContiguous, 2);
  assert.deepEqual(waits, [1, 2]);
});

test("11.2 再試行で3が見えるようになれば成功し、そこから4まで進む", async () => {
  let s = applyRows(createSyncState<Row>(), [r(1), r(2)]);
  s = noteNotification(s, 4);
  let n = 0;
  const flaky = async (after: number) => (++n < 3 ? [r(4)] : [r(3), r(4)]).filter((x) => x.seq > after);
  const res = await resync(s, flaky, { maxAttempts: 4 });
  assert.ok(res.ok);
  assert.equal(res.attempts, 3);
  assert.deepEqual(seqs(res.state), [1, 2, 3, 4]);
});

test("取得エラーも再試行し、続けて失敗なら fetch エラーを返す（表示は進めない）", async () => {
  let s = applyRows(createSyncState<Row>(), [r(1)]);
  s = noteNotification(s, 2);
  const res = await resync(s, async () => { throw new Error("offline"); }, { maxAttempts: 2 });
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.error, "fetch");
  assert.deepEqual(seqs(res.state), [1]);
});

test("復帰・再接続: 通知が無くても最後の連続位置より後を取り直す（通知を取りこぼした分が埋まる）", async () => {
  const s = applyRows(createSyncState<Row>(), [r(1), r(2)]);
  const db = fakeDb([1, 2, 3, 4, 5]);
  const res = await resync(s, db.fetch);
  assert.ok(res.ok);
  assert.deepEqual(db.calls, [2]);
  assert.deepEqual(seqs(res.state), [1, 2, 3, 4, 5]);
});

test("本文なしの通知だけでは行は増えない（Broadcastだけで表示・確定しない）", () => {
  let s = applyRows(createSyncState<Row>(), [r(1)]);
  s = noteNotification(s, 2);
  assert.deepEqual(seqs(s), [1]);
  assert.equal(s.rows.has(2), false);
});

test("自分の送信結果(RPC応答)が先に来ても、相手の抜けを飛ばして確定しない", async () => {
  let s = applyRows(createSyncState<Row>(), [r(1), r(2)]);
  s = applyRows(s, [r(5)]); // 自分のseq=5が返った。3,4は未取得
  assert.deepEqual(seqs(s), [1, 2]);
  assert.equal(hasGap(s), true);
  const res = await resync(s, fakeDb([1, 2, 3, 4, 5]).fetch);
  assert.ok(res.ok);
  assert.deepEqual(seqs(res.state), [1, 2, 3, 4, 5]);
});

test("初回の読み込み（最新N件）: 窓の先頭より前は確認済みとして扱い、その後の抜けは検出する", async () => {
  let s = applyRows(createSyncState<Row>(), [r(98), r(99), r(100)], { windowStart: true });
  assert.deepEqual(seqs(s), [98, 99, 100]);
  assert.equal(s.lastContiguous, 100);
  s = noteNotification(s, 102);
  assert.equal(hasGap(s), true);
  const res = await resync(s, fakeDb([98, 99, 100, 101, 102]).fetch);
  assert.ok(res.ok);
  assert.deepEqual(visibleRows(res.state).map((x) => x.seq), [98, 99, 100, 101, 102]);
});
