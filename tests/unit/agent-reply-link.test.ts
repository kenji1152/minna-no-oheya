// フェーズ4B: ラバちゃん用の返信の入口（GET・lib/agent-reply-link.ts・docs/design.md §15.7）。
// agent_reply は代役（呼ばれた回数と引数を数える）。DB と組み合わせた確認は tests/db/agent-reply-link.test.mjs、
// 組み上がったアプリ（認証ゲート・ヘッダ）は tests/proxy/agent-reply-entry.test.mjs。
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleLavaReply, jobKey, keyMatches, lavaReadUrl, lavaReplyUrl, renderPage, usableToken, PAGE_HEADERS, type AgentReadResult, type AgentReplyResult } from "../../lib/agent-reply-link.ts";

const TOKEN = "minna_agent_" + "t".repeat(40);
const JOB = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
function fake(result: AgentReplyResult | Error = { ok: true, message_id: "m1" }) {
  const calls: [string, string, string][] = [];
  return { calls, fn: async (t: string, j: string, b: string) => { calls.push([t, j, b]); if (result instanceof Error) throw result; return result; } };
}

test("環境変数が無い・「なし」・短すぎるときは入口が閉じる（null → 404）。DB は呼ばない", async () => {
  for (const raw of [undefined, "", "  ", "なし", "none", "short"]) assert.equal(usableToken(raw), null, String(raw));
  assert.equal(usableToken(` ${TOKEN}\n`), TOKEN);
  const f = fake();
  assert.equal(await handleLavaReply({ job: JOB, key: jobKey(TOKEN, JOB), body: "x" }, usableToken(undefined), f.fn), null);
  assert.equal(f.calls.length, 0);
});

test("鍵が違う・別のジョブの鍵・鍵なし・job が UUID でない → 403。DB は呼ばない", async () => {
  const f = fake();
  const cases = [
    { job: JOB, key: "wrong" },
    { job: JOB, key: jobKey(TOKEN, OTHER) },
    { job: JOB, key: jobKey("minna_agent_" + "x".repeat(40), JOB) },
    { job: JOB, key: "" },
    { job: JOB, key: null },
    { job: "not-a-uuid", key: jobKey(TOKEN, "not-a-uuid") },
  ];
  for (const c of cases) {
    const p = await handleLavaReply({ ...c, body: "返信" }, TOKEN, f.fn);
    assert.equal(p?.status, 403, JSON.stringify(c));
  }
  assert.equal(f.calls.length, 0);
  assert.equal(keyMatches(TOKEN, JOB, jobKey(TOKEN, JOB)), true);
  assert.equal(keyMatches(TOKEN, JOB.toUpperCase(), jobKey(TOKEN, JOB)), true, "大文字小文字は同じジョブ");
});

test("body が無い・空・空白だけなら書き込まない（使い方だけ）。DB は呼ばない", async () => {
  const f = fake();
  for (const body of [null, "", "   ", "\n"]) {
    const p = await handleLavaReply({ job: JOB, key: jobKey(TOKEN, JOB), body }, TOKEN, f.fn);
    assert.equal(p?.status, 200); assert.equal(p?.title, "まだ何も書き込んでいません");
  }
  assert.equal(f.calls.length, 0);
});

test("正しい URL＋本文 → agent_reply を1回だけ呼ぶ。結果は 書き込んだ／すでに返信済み／受け付けられない／一時的な失敗 に分かれる", async () => {
  const key = jobKey(TOKEN, JOB);
  const ok = fake();
  const p1 = await handleLavaReply({ job: JOB, key, body: "ラバちゃんの返信" }, TOKEN, ok.fn);
  assert.equal(p1?.title, "書き込みました"); assert.deepEqual(ok.calls, [[TOKEN, JOB, "ラバちゃんの返信"]]);
  const dup = await handleLavaReply({ job: JOB, key, body: "2回目" }, TOKEN, fake({ ok: true, duplicate: true, message_id: "m1" }).fn);
  assert.equal(dup?.title, "すでに返信済みです"); assert.equal(dup?.status, 200);
  const gone = await handleLavaReply({ job: JOB, key, body: "x" }, TOKEN, fake({ ok: false, error: "target_gone" }).fn);
  assert.equal(gone?.status, 409); assert.equal(gone?.title, "受け付けられません"); assert.match(gone!.lines[0], /取り消され/);
  const unknown = await handleLavaReply({ job: JOB, key, body: "x" }, TOKEN, fake({ ok: false, error: "???" }).fn);
  assert.equal(unknown?.status, 409);
  const down = await handleLavaReply({ job: JOB, key, body: "x" }, TOKEN, fake(new Error("network")).fn);
  assert.equal(down?.status, 503); assert.equal(down?.title, "一時的に失敗しました");
});

test("長さの上限は agent_reply と同じ 2000 文字（文字数で数える）。超えたら DB は呼ばない", async () => {
  const key = jobKey(TOKEN, JOB);
  const f = fake();
  assert.equal((await handleLavaReply({ job: JOB, key, body: "あ".repeat(2000) }, TOKEN, f.fn))?.status, 200);
  assert.equal((await handleLavaReply({ job: JOB, key, body: "😀".repeat(2000) }, TOKEN, f.fn))?.status, 200, "絵文字も1文字");
  assert.equal((await handleLavaReply({ job: JOB, key, body: "あ".repeat(2001) }, TOKEN, f.fn))?.status, 422);
  assert.equal(f.calls.length, 2);
});

test("画面: 返信文・トークン・鍵は載せない。文字は必ずエスケープ。noindex・no-referrer・no-store", async () => {
  const key = jobKey(TOKEN, JOB);
  const body = "<script>alert(1)</script>";
  for (const r of [{ ok: true }, { ok: true, duplicate: true }, { ok: false, error: "target_gone" }] as AgentReplyResult[]) {
    const html = renderPage((await handleLavaReply({ job: JOB, key, body }, TOKEN, fake(r).fn))!);
    assert.ok(!html.includes(TOKEN) && !html.includes(key) && !html.includes(body) && !html.includes("<script"), html);
    assert.match(html, /name="robots" content="noindex/); assert.match(html, /name="referrer" content="no-referrer"/);
  }
  assert.equal(renderPage({ status: 200, title: "<b>&\"'", lines: ["<i>"] }).includes("<b>"), false);
  assert.equal(PAGE_HEADERS["cache-control"].includes("no-store"), true);
  assert.equal(PAGE_HEADERS["referrer-policy"], "no-referrer");
  assert.match(PAGE_HEADERS["x-robots-tag"], /noindex/);
});

test("管理コマンド用の URL: job と key だけ（body なし・トークンなし）", () => {
  const u = new URL(lavaReplyUrl("https://example.invalid", TOKEN, JOB));
  assert.equal(u.pathname, "/api/agent-reply/lava");
  assert.deepEqual([...u.searchParams.keys()].sort(), ["job", "key"]);
  assert.equal(u.searchParams.get("key"), jobKey(TOKEN, JOB));
  assert.ok(!u.toString().includes(TOKEN));
});

// ---------------------------------------------------------------- 作業票 #17: 「読んだだけ」（done=1）
function fakeRead(result: AgentReadResult | Error = { ok: true, duplicate: false, must_reply: false }) {
  const calls: [string, string][] = [];
  return { calls, fn: async (t: string, j: string) => { calls.push([t, j]); if (result instanceof Error) throw result; return result; } };
}

test("読んだだけ: URL の最後が「&done=」のまま（値が空）なら何もしない。done=1 のときだけ agent_read を1回呼ぶ（返信は呼ばない）", async () => {
  const key = jobKey(TOKEN, JOB);
  const rep = fake(), rd = fakeRead();
  const url = new URL(lavaReadUrl("https://room.example.invalid", TOKEN, JOB));
  assert.equal(url.search.endsWith("&done="), true, "メールに載せる URL は値が空（先読み・リンク検査では既読にならない）");
  for (const done of [null, "", "0", "yes", " "]) {
    const p = await handleLavaReply({ job: JOB, key, body: null, done }, TOKEN, rep.fn, rd.fn);
    assert.equal(p?.title, "まだ何も書き込んでいません", String(done));
  }
  assert.equal(rd.calls.length + rep.calls.length, 0);
  const p = await handleLavaReply({ job: JOB, key, body: null, done: "1" }, TOKEN, rep.fn, rd.fn);
  assert.deepEqual([p?.status, p?.title], [200, "既読にしました"]);
  assert.deepEqual(rd.calls, [[TOKEN, JOB]]);
  assert.equal(rep.calls.length, 0, "返信は書き込まない");
  // 本文があれば返信（返信でも既読になる）。done は無視
  await handleLavaReply({ job: JOB, key, body: "返信", done: "1" }, TOKEN, rep.fn, rd.fn);
  assert.deepEqual([rep.calls.length, rd.calls.length], [1, 1]);
  // 鍵が違えば、読んだだけも受け付けない
  const bad = await handleLavaReply({ job: JOB, key: jobKey(TOKEN, OTHER), body: null, done: "1" }, TOKEN, rep.fn, rd.fn);
  assert.equal(bad?.status, 403);
  assert.equal(rd.calls.length, 1);
});

test("読んだだけの結果: 既読にした／もう読んだ／返信が必要（@AI つき）／受け付けられない／一時的な失敗。画面に鍵・トークンは載せない", async () => {
  const key = jobKey(TOKEN, JOB);
  const open = (r: AgentReadResult | Error) => handleLavaReply({ job: JOB, key, body: null, done: "1" }, TOKEN, fake().fn, fakeRead(r).fn);
  assert.equal((await open({ ok: true, duplicate: true }))?.title, "既読です");
  const must = await open({ ok: true, duplicate: false, must_reply: true });
  assert.equal(must?.title, "既読にしました（返信が必要です）");
  assert.match(must!.lines[0], /&body=/);
  const gone = await open({ ok: false, error: "job_cancelled" });
  assert.deepEqual([gone?.status, gone?.title], [409, "受け付けられません"]);
  assert.equal((await open({ ok: false, error: "job_state" }))?.lines[0], "この依頼は、まだ届けていません。");
  assert.equal((await open(new Error("network")))?.status, 503);
  for (const r of [{ ok: true }, { ok: true, must_reply: true }, { ok: false, error: "expired" }] as AgentReadResult[]) {
    const html = renderPage((await open(r))!);
    assert.ok(!html.includes(TOKEN) && !html.includes(key));
  }
});
