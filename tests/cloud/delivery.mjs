// 「無効化・退室した人に通知が届かない」を正しく判定するための部品（Codex指摘4）。
// 届かなかった理由が「送信の失敗」や「通知の配信全体が止まっていた」ではないことを先に確かめてから、対象者に届かないことを判定する:
//  1. 送信が1件ずつ成功し、seq が返ること
//  2. 同じ投稿の通知が、有効メンバーの購読（control）には全部届くこと
//  3. そのうえで、対象者の購読（target）には、確認を始めてから1件も届かないこと（それらの seq に限らず、何も）
import assert from "node:assert/strict";

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {(i: number) => Promise<{ data?: any, error?: any }>} o.send     1件送る（supabase の rpc の戻り値）
 * @param {{ rec: any[] }} o.control  有効メンバーの購読の受信記録
 * @param {{ rec: any[] }} o.target   対象者（無効化・退室）の購読の受信記録
 * @param {number} [o.count]  送る件数
 * @param {(fn: () => any, opts?: object) => Promise<any>} o.waitUntil
 */
export async function assertDeliveredOnlyToActive({ send, control, target, count = 3, waitUntil, sleep = defaultSleep, timeoutMs = 10000, quietMs = 3000 }) {
  const mark = target.rec.length;
  const seqs = [];
  for (let i = 0; i < count; i++) {
    const r = await send(i);
    assert.ok(!r?.error, `送信${i + 1}が失敗した（届かないことの証拠にならない）: ${r?.error?.message ?? ""}`);
    assert.ok(r?.data && r.data.seq != null, `送信${i + 1}の結果に seq が無い`);
    seqs.push(r.data.seq);
  }
  const reached = await waitUntil(() => seqs.every((q) => control.rec.some((e) => e.payload?.seq === q)), { timeoutMs });
  assert.ok(reached, `有効メンバーの購読に、送った ${seqs.length} 件の通知が届かない（配信全体が止まっている可能性。無効化の効果とは判定しない）`);
  await sleep(quietMs);
  const leaked = target.rec.slice(mark);
  assert.equal(leaked.length, 0, `対象者の購読に通知が届いた: ${JSON.stringify(leaked.map((e) => e.payload?.seq ?? e.event))}`);
  return seqs;
}
