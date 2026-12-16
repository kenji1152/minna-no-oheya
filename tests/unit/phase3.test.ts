// フェーズ3の画面ロジック（既読・未読の区切り・引用・取消・スタンプ）の単体検査。docs/design.md §13
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { firstUnreadSeq, mergeReads, othersReadSeq, readTarget, showRead } from "../../lib/read-state.ts";
import { canRetract, idsToRefresh, mergeQuoteCache, trackInflight, pickQuoteSource, quotePreview, QUOTE_MAX, RETRACTED_TEXT, RETRACT_WINDOW_MS } from "../../lib/quote.ts";
import { STAMPS, STAMP_KEYS, stampOf } from "../../lib/stamps.ts";
import { RoomController, type Message, type Outgoing } from "../../lib/room-controller.ts";
import { applyRows, createSyncState, visibleRows } from "../../lib/sync.ts";

const ME = "me", YOU = "you";
type M = Message & { sender_id: string; body: string; deleted_at: string | null; kind: string; reply_to_id: string | null; created_at: string };
const row = (seq: number, sender = YOU, extra: Partial<M> = {}): M => ({ id: `m${seq}`, seq, client_message_id: `c${seq}`, sender_id: sender, body: `本文${seq}`, deleted_at: null, kind: "text", reply_to_id: null, created_at: "2026-12-15T00:00:00Z", ...extra });

// ---------------------------------------------------------------- 既読
test("既読: 相手が読んだ位置までの「自分の投稿」にだけ出る。相手の投稿・取消済み・まだ読まれていない投稿には出ない", () => {
  const st = [{ participant_id: ME, last_read_seq: 9 }, { participant_id: YOU, last_read_seq: 4 }];
  const seq = othersReadSeq(st, ME);
  assert.equal(seq, 4, "自分の既読位置は数えない");
  assert.equal(showRead(row(3, ME), ME, seq), true);
  assert.equal(showRead(row(4, ME), ME, seq), true, "ちょうどその位置まで");
  assert.equal(showRead(row(5, ME), ME, seq), false, "まだ読まれていない");
  assert.equal(showRead(row(3, YOU), ME, seq), false, "相手の投稿には出さない");
  assert.equal(showRead(row(3, ME, { deleted_at: "2026-12-15T01:00:00Z" }), ME, seq), false, "取り消した投稿には出さない");
  assert.equal(othersReadSeq([], ME), 0, "相手の既読が無ければ0（何も出ない）");
});

test("既読の送信: 画面が見えていて・末尾にいて・新しい位置があるときだけ。確認できた連続位置までしか送らない", () => {
  assert.equal(readTarget({ visible: true, atBottom: true, lastContiguous: 10, sent: 7 }), 10);
  assert.equal(readTarget({ visible: false, atBottom: true, lastContiguous: 10, sent: 7 }), null, "裏にいる間は読んでいない");
  assert.equal(readTarget({ visible: true, atBottom: false, lastContiguous: 10, sent: 7 }), null, "遡って読んでいる間は末尾を読んだことにしない");
  assert.equal(readTarget({ visible: true, atBottom: true, lastContiguous: 7, sent: 7 }), null, "新しい位置が無ければ送らない");
  assert.equal(readTarget({ visible: true, atBottom: true, lastContiguous: 5, sent: 7 }), null, "戻る位置は送らない");
});

// ---------------------------------------------------------------- 未読の区切り
test("未読の区切り: 自分の既読の位置より後で、最初の「相手の投稿」の手前。自分の投稿・取消済みは未読にしない", () => {
  const msgs = [row(1), row(2, ME), row(3), row(4), row(5, ME), row(6)];
  assert.equal(firstUnreadSeq(msgs, ME, 2), 3);
  assert.equal(firstUnreadSeq(msgs, ME, 0), 1);
  assert.equal(firstUnreadSeq(msgs, ME, 1), 3, "間の自分の投稿(2)は飛ばす");
  assert.equal(firstUnreadSeq(msgs, ME, 6), null, "全部読んでいれば出さない");
  assert.equal(firstUnreadSeq([row(1), row(2, YOU, { deleted_at: "x" }), row(3, ME)], ME, 1), null, "取消済みと自分の投稿だけなら出さない");
  assert.equal(firstUnreadSeq([row(8), row(9)], ME, 3), 8, "読み込んだ窓の先頭より前が未読なら、窓の先頭に出す");
  assert.equal(firstUnreadSeq([], ME, 0), null);
});

// ---------------------------------------------------------------- 引用・取消表示
test("引用: 短く切る（改行は空白）。スタンプ・取消済み・読み込めない元は専用の表示。取消後は元の本文を出さない", () => {
  assert.equal(quotePreview({ kind: "text", body: "こんにちは\n\n  世界" }), "こんにちは 世界");
  const long = "あ".repeat(QUOTE_MAX + 10);
  assert.equal(quotePreview({ kind: "text", body: long }), "あ".repeat(QUOTE_MAX) + "…");
  assert.equal([...quotePreview({ kind: "text", body: "😀".repeat(QUOTE_MAX + 5) })].length, QUOTE_MAX + 1, "絵文字もコードポイント単位で切り、文字を壊さない");
  assert.equal(quotePreview({ kind: "stamp", body: "thanks" }), "🙏 ありがとう（スタンプ）");
  assert.equal(quotePreview({ kind: "text", body: "", deleted_at: "2026-12-15T00:00:00Z" }), RETRACTED_TEXT);
  assert.equal(RETRACTED_TEXT, "メッセージの送信を取り消しました");
  assert.equal(quotePreview({ kind: "text", body: "秘密", deleted_at: "x" }).includes("秘密"), false);
  assert.equal(quotePreview(undefined), "元の投稿を読み込めません");
});

test("送信取消のボタン: 自分の投稿・取消前・24時間以内だけ。境界は24時間ちょうどまで", () => {
  const t0 = Date.parse("2026-12-15T00:00:00Z");
  const m = { sender_id: ME, created_at: "2026-12-15T00:00:00Z", deleted_at: null };
  assert.equal(canRetract(m, ME, t0 + 1000), true);
  assert.equal(canRetract(m, ME, t0 + RETRACT_WINDOW_MS), true);
  assert.equal(canRetract(m, ME, t0 + RETRACT_WINDOW_MS + 1), false);
  assert.equal(canRetract({ ...m, sender_id: YOU }, ME, t0), false, "他人の投稿は取り消せない");
  assert.equal(canRetract({ ...m, deleted_at: "x" }, ME, t0), false, "取消済みは再取消できない");
});

test("画面の24時間はDBの retract_message と同じ（マイグレーションの文面と突き合わせる）", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20261217000001_phase3_chat_features.sql", import.meta.url), "utf8");
  assert.match(sql, /interval '24 hours'/);
  assert.equal(RETRACT_WINDOW_MS, 24 * 3600 * 1000);
});

// ---------------------------------------------------------------- スタンプ
test("スタンプ: 名前は重複せず、すべて絵文字つき。ラベルあり。外部の画像は使わない", () => {
  assert.equal(new Set(STAMP_KEYS).size, STAMPS.length);
  assert.equal(STAMPS.length, 12);
  for (const s of STAMPS) { assert.match(s.key, /^[a-z]+$/); assert.ok(s.emoji.length > 0 && s.label.length > 0); assert.equal(stampOf(s.key), s); }
  assert.equal(stampOf("nope"), undefined);
  const src = readFileSync(new URL("../../lib/stamps.ts", import.meta.url), "utf8");
  assert.ok(!/https?:\/\/|\.png|\.jpe?g|\.svg|\.gif/i.test(src), "画像ファイルやURLを参照しない");
});

// ---------------------------------------------------------------- 取消の反映（コントローラー）
test("取消済みの行は、遅れて届いた古い応答（取消前の内容）で元に戻らない", () => {
  let s = applyRows(createSyncState<M>(), [row(1), row(2)]);
  s = applyRows(s, [row(2, YOU, { body: "", deleted_at: "2026-12-15T00:00:00Z" })]);
  s = applyRows(s, [row(2)]); // 取消前に取った古い行
  const r = visibleRows(s).find((x) => x.seq === 2)!;
  assert.equal(r.deleted_at, "2026-12-15T00:00:00Z"); assert.equal(r.body, "");
});

function ctlWith(over: { initial: M[]; retracted?: M[]; range?: M[]; rpc?: (cmid: string, out: Outgoing) => Promise<M> }) {
  const calls = { retracted: [] as number[], range: [] as [number, number][], sent: [] as Outgoing[] };
  const ctl = new RoomController<M>({
    initial: over.initial,
    newId: (() => { let i = 0; return () => `n${++i}`; })(),
    wait: async () => {},
    maxAttempts: 1,
    fetchAfter: async () => [],
    fetchRetracted: async (from) => { calls.retracted.push(from); return over.retracted ?? []; },
    fetchRange: async (a, b) => { calls.range.push([a, b]); return (over.range ?? []).filter((r) => r.seq >= a && r.seq < b); },
    rpcSend: async (cmid, out) => { calls.sent.push(out); return over.rpc ? over.rpc(cmid, out) : row(99, ME, { client_message_id: cmid, kind: out.kind, body: out.body, reply_to_id: out.replyToId ?? null }); },
  });
  return { ctl, calls };
}

test("再同期のたびに取消済みの行を取り直し、取消を相手の画面にも反映する（取消の通知を取り逃しても追いつく）", async () => {
  const { ctl, calls } = ctlWith({ initial: [row(5), row(6), row(7)], retracted: [row(6, YOU, { body: "", deleted_at: "2026-12-15T00:00:00Z" })] });
  await ctl.sync();
  assert.deepEqual(calls.retracted, [5], "窓の先頭(5)以降を取り直す");
  const v = ctl.snapshot().visible;
  assert.equal(v.find((x) => x.seq === 6)!.body, "");
  assert.equal(v.find((x) => x.seq === 5)!.body, "本文5");
});

test("取消の結果（RPCの応答）を反映できる。持っていない行は取り込まない（連続性を壊さない）", () => {
  const { ctl } = ctlWith({ initial: [row(1), row(2)] });
  ctl.applyRetracted(row(2, ME, { body: "", deleted_at: "x" }));
  ctl.applyRetracted(row(50, ME, { body: "", deleted_at: "x" }));
  assert.deepEqual(ctl.snapshot().visible.map((x) => [x.seq, x.deleted_at]), [[1, null], [2, "x"]]);
});

test("古い引用元を取り込む: 窓の手前まで読み込み、順番どおりに並ぶ。取得に失敗しても表示は壊れない", async () => {
  const { ctl, calls } = ctlWith({ initial: [row(10), row(11)], range: [row(3), row(4), row(5), row(6), row(7), row(8), row(9)] });
  assert.equal(await ctl.loadFrom(5), true);
  assert.deepEqual(calls.range, [[5, 10]]);
  assert.deepEqual(ctl.snapshot().visible.map((x) => x.seq), [5, 6, 7, 8, 9, 10, 11]);
  assert.equal(await ctl.loadFrom(8), true, "すでにある範囲は取りに行かない");
  assert.equal(calls.range.length, 1);
  const bad = new RoomController<M>({ initial: [row(10)], newId: () => "x", fetchAfter: async () => [], fetchRange: async () => { throw new Error("net"); }, rpcSend: async () => row(1) });
  assert.equal(await bad.loadFrom(2), false);
  assert.deepEqual(bad.snapshot().visible.map((x) => x.seq), [10]);
});

test("古い引用元が2回続いても、途中の未取得区間を取りこぼさない（Codex指摘: 1〜1000だけ取って1500を飛ばす）", async () => {
  const all = [1, 2, 3, 1500, 1501, 2001].map((n) => row(n));
  // 上限（fetchRange の1000件）で 1〜3 しか来なかった状況を再現: 1500 は未取得のまま、最小seqだけが小さくなる
  const { ctl, calls } = ctlWith({ initial: [row(2001), row(2002)], range: [row(1), row(2), row(3)] });
  assert.equal(await ctl.loadFrom(1), true);
  assert.equal(ctl.snapshot().visible.some((x) => x.seq === 1500), false);
  calls.range.length = 0;
  const { ctl: c2, calls: k2 } = ctlWith({ initial: [row(2001), row(2002)], range: all });
  assert.equal(await c2.loadFrom(1), true);
  assert.equal(await c2.loadFrom(1500), true);
  assert.equal(c2.snapshot().visible.some((x) => x.seq === 1500), true);
  // 最小seqが小さい（行1を持つ）状態で 1500 を押しても、持っていなければ取りに行く
  const r = await ctl.loadFrom(1500);
  assert.equal(r, false, "取得できなかった（範囲に無い）なら成功にしない");
  assert.deepEqual(calls.range[0], [1500, 2001], "最小seqとの比較で省略せず、未取得の区間を取りに行く");
  assert.ok(k2.range.length >= 1);
});

test("スタンプ・返信つきの送信: 内容がそのままRPCに渡り、失敗後の再試行でも同じ内容・同じIDで送る", async () => {
  let ok = false; const ids: string[] = [];
  const { ctl, calls } = ctlWith({ initial: [row(1)], rpc: async (cmid, out) => { ids.push(cmid); if (!ok) throw new Error("net"); return row(2, ME, { client_message_id: cmid, kind: out.kind, body: out.body, reply_to_id: out.replyToId ?? null }); } });
  await ctl.send({ kind: "stamp", body: "party", replyToId: "m1" });
  assert.equal(ctl.snapshot().pending[0].status, "failed");
  assert.deepEqual(ctl.snapshot().pending[0].out, { kind: "stamp", body: "party", replyToId: "m1" });
  ok = true;
  await ctl.retry(ids[0]);
  assert.equal(ids[0], ids[1], "再送は同じ client_message_id");
  assert.deepEqual(calls.sent.map((s) => [s.kind, s.body, s.replyToId]), [["stamp", "party", "m1"], ["stamp", "party", "m1"]]);
  await ctl.send("ふつうの本文");
  assert.deepEqual(calls.sent[2], { kind: "text", body: "ふつうの本文" }, "文字列は本文として送る（従来どおり）");
});

test("引用の控え: 応答が「取消後→取消前」の順に届いても、取消済みは後戻りしない。どの更新経路でも本文は戻らない（Codex統合レビューP2）", () => {
  type Q = { id: string; body: string; kind: string; deleted_at: string | null };
  const live: Q = { id: "m1", body: "取消前の本文", kind: "text", deleted_at: null };
  const gone: Q = { id: "m1", body: "", kind: "text", deleted_at: "2026-12-16T00:00:00Z" };
  // 取消後の応答 → あとから取消前の応答（遅れて到着）
  let cache = mergeQuoteCache<Q>({}, [gone]);
  cache = mergeQuoteCache(cache, [live]);
  assert.equal(cache.m1.deleted_at, gone.deleted_at, "取消前の古い行で上書きされない");
  assert.equal(quotePreview(cache.m1), RETRACTED_TEXT);
  assert.ok(!JSON.stringify(cache).includes("取消前の本文"));
  // 通常の順序（取消前 → 取消後）は取消が反映される。取消前どうし・別IDは普通に更新される
  assert.equal(mergeQuoteCache<Q>({ m1: live }, [gone]).m1.deleted_at, gone.deleted_at);
  assert.equal(mergeQuoteCache<Q>({ m1: live }, [{ ...live, body: "同じ" }]).m1.body, "同じ");
  assert.equal(mergeQuoteCache<Q>({ m1: gone }, [{ ...live, id: "m2" }]).m2.body, "取消前の本文");
  // 読み込み中の行と控えのどちらかが取消済みなら、取消済みを採る（返信プレビューも同じ参照元）
  assert.equal(pickQuoteSource(live, gone)?.deleted_at, gone.deleted_at);
  assert.equal(pickQuoteSource(gone, live)?.deleted_at, gone.deleted_at);
  assert.equal(pickQuoteSource(live, undefined)?.body, "取消前の本文");
  assert.equal(pickQuoteSource(undefined, live)?.body, "取消前の本文");
  assert.equal(pickQuoteSource(undefined, undefined), undefined);
});

test("初回取得中の引用元: 取消通知の取り直しの対象に含まれ、取消前の初回応答が遅れて届いても本文が出ない（Codex指摘P2）", () => {
  type Q = { id: string; body: string; kind: string; deleted_at: string | null };
  // 控えに無く、いま取得中のID（m9）も、取り直しの対象になる。重複は1つにまとまる
  assert.deepEqual(idsToRefresh(["m1", "m2"], ["m9", "m2"]).sort(), ["m1", "m2", "m9"]);
  assert.deepEqual(idsToRefresh([], ["m9"]), ["m9"]);
  assert.deepEqual(idsToRefresh([], []), []);
  // 順序: 取り直し（取消済み）が先に届き、取消前に読んだ初回応答があとから届く
  const gone: Q = { id: "m9", body: "", kind: "text", deleted_at: "2026-12-16T00:00:00Z" };
  const stale: Q = { id: "m9", body: "取消前の本文", kind: "text", deleted_at: null };
  let cache = mergeQuoteCache<Q>({}, [gone]);
  cache = mergeQuoteCache(cache, [stale]);
  assert.equal(quotePreview(pickQuoteSource(undefined, cache.m9)), RETRACTED_TEXT);
  assert.ok(!JSON.stringify(cache).includes("取消前の本文"));
});

test("取得中の記録: 古い取得が遅れて終わっても、同じIDで始まった新しい取得の記録は消えない（Codex指摘P2）", () => {
  const map = new Map<string, object>();
  const releaseA = trackInflight(map, ["m1", "m2"], {}); // 取得A
  const releaseB = trackInflight(map, ["m1", "m3"], {}); // 同じIDで始まった取得B（Aの登録を引き継ぐ）
  // Aの破棄（cleanup）→ Aの完了が遅れて届く、の順で release が呼ばれても
  releaseA(); releaseA();
  assert.deepEqual([...map.keys()].sort(), ["m1", "m3"], "Bが登録した m1・m3 は残る。Aだけの m2 は消える");
  // その状態で取消通知が来ても、m1 は取り直しの対象に入る
  assert.deepEqual(idsToRefresh([], map.keys()).sort(), ["m1", "m3"]);
  releaseB();
  assert.equal(map.size, 0, "Bが終われば消える");
  releaseB();
  assert.equal(map.size, 0);
  // 通常: 1つの取得は、終わったら自分の分だけ消える
  const r1 = trackInflight(map, ["a"], {}); const r2 = trackInflight(map, ["b"], {});
  r1(); assert.deepEqual([...map.keys()], ["b"]); r2(); assert.equal(map.size, 0);
});

test("既読の取り込み: 古い取得応答が通知より後に届いても、新しい既読位置は後戻りしない（Codex指摘P2）", () => {
  type R = { participant_id: string; last_read_seq: number };
  const me = "p-me", other = "p-other";
  // 取得（位置5を読んだ）→ そのあと read_updated（位置9）が反映 → 古い取得応答（5）が遅れて届く
  let reads: R[] = [{ participant_id: me, last_read_seq: 3 }];
  const stale: R[] = [{ participant_id: me, last_read_seq: 3 }, { participant_id: other, last_read_seq: 5 }];
  reads = mergeReads(reads, [{ participant_id: other, last_read_seq: 9 }]);   // 通知
  reads = mergeReads(reads, stale);                                           // 遅れて届いた古い応答
  assert.equal(othersReadSeq(reads, me), 9, "相手の既読位置は9のまま（5に戻らない）");
  assert.equal(showRead({ seq: 8, sender_id: me }, me, othersReadSeq(reads, me)), true, "表示済みの「既読」は消えない");
  // 通常の順序: 取得（5）→ 通知（9）で更新される。新しい取得（12）でも更新される
  assert.equal(othersReadSeq(mergeReads(mergeReads([], stale), [{ participant_id: other, last_read_seq: 9 }]), me), 9);
  assert.equal(othersReadSeq(mergeReads(reads, [{ participant_id: other, last_read_seq: 12 }]), me), 12);
  // 同じ位置は重複しない。参加者ごとに1行
  assert.equal(mergeReads(reads, reads).length, 2);
  // 自分の位置も、後戻りしない
  assert.equal(mergeReads([{ participant_id: me, last_read_seq: 7 }], [{ participant_id: me, last_read_seq: 4 }])[0].last_read_seq, 7);
});

test("古い履歴の取り込み中に取り消された投稿も、取り込み後に反映する（Codex指摘P2）", async () => {
  // 最新 2001〜2002 を保持。seq=1〜3 の履歴を取得する間に seq=2 が取り消された（取得した行は取消前、取消の取り直しには取消済みが返る）
  const gone = row(2, YOU, { body: "", deleted_at: "2026-12-16T00:00:00Z" });
  const { ctl, calls } = ctlWith({ initial: [row(2001), row(2002)], range: [row(1), row(2, YOU, { body: "取消前の本文" }), row(3)], retracted: [gone] });
  assert.equal(await ctl.loadFrom(1), true);
  const seq2 = ctl.snapshot().visible.find((x) => x.seq === 2)!;
  assert.ok(seq2.deleted_at, "取り込んだ行のうち、取消済みのものは取消のまま");
  assert.equal(seq2.body, "", "取消前の本文は残らない");
  assert.ok(!JSON.stringify(ctl.snapshot().visible).includes("取消前の本文"));
  assert.equal(calls.retracted.at(-1), 1, "取り込んだ範囲の先頭（seq=1）から取消を取り直している");
  // 取消がなければ、そのまま表示される
  const { ctl: c2 } = ctlWith({ initial: [row(2001)], range: [row(1), row(2, YOU, { body: "ふつうの本文" })] });
  await c2.loadFrom(1);
  assert.equal(c2.snapshot().visible.find((x) => x.seq === 2)!.body, "ふつうの本文");
  // 取り直しに失敗しても、取り込みは成功のまま（表示は壊れない）
  const bad = new RoomController<M>({ initial: [row(2001)], newId: () => "x", fetchAfter: async () => [], fetchRange: async () => [row(1)], fetchRetracted: async () => { throw new Error("net"); }, rpcSend: async () => row(1) });
  assert.equal(await bad.loadFrom(1), true);
});
