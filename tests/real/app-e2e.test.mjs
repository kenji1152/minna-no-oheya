// 実アプリ（Next.js専用ビルド）× 実Supabase部品（隔離ローカル）× 実ブラウザ（Chromium）の通し検査。
// 作業票 #7 合格条件2: 「すでに部屋を開いていた画面」で、無効化後に新しい本文が出ないこと・画面が閉じるまでの時間、
// ログアウト後の再表示・キャッシュ・入り直し・再有効化を確認する。
// ⚠ iPhoneのホーム画面アプリ（実機）は、ここでは確認できない（未実施）。Chromium＝実機の代わりにはならない。
// Playwrightが無い環境では skip（REQUIRE_BROWSER=1 なら失敗）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { deactivateMember, reactivateMember } from "../../scripts/admin-lib.mjs";
import { buildIsolated, cleanup, freePort, prepareIsolatedApp, startIsolated } from "../proxy/isolated-app.mjs";
import { makePng } from "../fixtures/fake-image.mjs";
import { adminClient, invitedActive, keys, makeRoom, saveResult, signedIn, sleep } from "./helpers.mjs";

let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* skip */ }
const skip = playwright ? false : "playwright が無いため skip（ブラウザ検査は未実施）";
if (skip && process.env.REQUIRE_BROWSER === "1") throw new Error("REQUIRE_BROWSER=1 ですが playwright がありません");

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const result = { browser: "Chromium（Playwright同梱）。iPhone実機ではない" };
let admin, R, A, B, D, appDir, app, base, browser;

before(async () => {
  if (skip) return;
  admin = adminClient();
  R = await makeRoom(admin, "E2E検証");
  [A, B, D] = await Promise.all([invitedActive(admin, R.room.id, "e2e-a"), invitedActive(admin, R.room.id, "e2e-b"), invitedActive(admin, R.room.id, "e2e-d")]);
  const k = keys();
  const env = { NEXT_PUBLIC_SUPABASE_URL: k.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: k.anonKey }; // anonキーのみ。service_role鍵はアプリに渡さない
  appDir = prepareIsolatedApp(SRC);
  await buildIsolated(appDir, SRC, env);
  const port = await freePort();
  app = await startIsolated(appDir, SRC, port, env);
  base = `http://127.0.0.1:${port}`;
  browser = await playwright.chromium.launch();
});
after(async () => {
  await browser?.close(); app?.proc.kill("SIGTERM");
  await sleep(300);
  if (appDir) cleanup(appDir);
});

async function login(user) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${base}/login`, { waitUntil: "networkidle" });
  await page.fill('input[name="email"]', user.email);
  await page.fill('input[name="password"]', user.password);
  // 画面側の最初の権限確認（whoami）まで済んでから「開いた状態」とする。これより前の無効化は、開く前の拒否になってしまう。
  const firstCheck = page.waitForResponse((r) => r.url().includes("/rest/v1/rpc/whoami") && r.request().method() === "POST", { timeout: 15000 });
  await page.click('button[type="submit"]');
  await page.waitForURL(`${base}/`, { timeout: 15000 });
  await page.waitForSelector('[data-testid="chat-log"]', { timeout: 15000 });
  await firstCheck;
  return { ctx, page };
}
async function say(page, text) {
  await page.fill("textarea", text);
  await page.click("button.btn");
}
async function waitText(page, text, ms = 15000) {
  try { await page.waitForFunction((t) => document.body.innerText.includes(t), text, { timeout: ms }); return true; } catch { return false; }
}

test("有効な2人が別のブラウザでログインし、画面から送受信できる（リアルタイム）", { skip }, async (t) => {
  const a = await login(A), b = await login(B);
  const t0 = Date.now();
  await say(a.page, "E2E: こんにちは");
  assert.ok(await waitText(b.page, "E2E: こんにちは"), "相手の画面に届く");
  result.liveDeliveryMs = Date.now() - t0;
  await say(b.page, "E2E: はーい");
  assert.ok(await waitText(a.page, "E2E: はーい"));
  // 画面のリロードでも保存されている
  await b.page.reload({ waitUntil: "networkidle" });
  assert.ok(await waitText(b.page, "E2E: こんにちは", 8000));
  await a.ctx.close(); await b.ctx.close();
  t.diagnostic(`liveDeliveryMs=${result.liveDeliveryMs}`);
});

test("通信復帰（フェーズ1の維持）: オフライン中に届いた分は、復帰後に欠けず順番どおり出る。通信エラーでは画面は閉じない", { skip }, async (t) => {
  const a = await login(A), b = await login(B);
  const tag = randomUUID().slice(0, 6);
  const m1 = `オフライン中その1-${tag}`, m2 = `オフライン中その2-${tag}`;
  await b.ctx.setOffline(true);
  await say(a.page, m1); await say(a.page, m2);
  await sleep(2500);
  assert.ok(!(await b.page.content()).includes(m1), "オフライン中は届かない");
  assert.equal(await b.page.locator('[data-testid="locked"]').count(), 0, "通信エラーだけでは画面を閉じない");
  const t0 = Date.now();
  await b.ctx.setOffline(false);
  assert.ok(await waitText(b.page, m2, 25000), "復帰後に取り直して表示される");
  result.reconnectResyncMs = Date.now() - t0;
  const text = await b.page.locator("body").innerText();
  assert.ok(text.includes(m1) && text.indexOf(m1) < text.indexOf(m2), "欠けず、順番どおり");
  assert.equal(await b.page.locator('[data-testid="locked"]').count(), 0);
  await a.ctx.close(); await b.ctx.close();
  t.diagnostic(`復帰から表示まで ${result.reconnectResyncMs}ms`);
});

test("フェーズ3（実Auth・実Realtime・実Storage・実ブラウザ）: 既読・スタンプ・返信・送信取消・画像が2人の画面で動く", { skip }, async () => {
  const a = await login(A), b = await login(B);
  const tag = randomUUID().slice(0, 6);
  // 既読: Bが開いている間に送ると、Aの投稿に「既読」が付く
  await say(a.page, `P3既読-${tag}`);
  assert.ok(await waitText(b.page, `P3既読-${tag}`));
  await a.page.waitForSelector('[data-testid="read-mark"]', { timeout: 15000 });
  // 返信（引用）
  await b.page.locator(".bubble", { hasText: `P3既読-${tag}` }).click();
  await b.page.locator('[data-testid="act-reply"]').click();
  await say(b.page, `P3返信-${tag}`);
  await a.page.locator('[data-testid="quote"]', { hasText: `P3既読-${tag}` }).waitFor({ timeout: 15000 });
  // スタンプ
  await a.page.locator('[data-testid="stamp-btn"]').click();
  await a.page.locator('[data-testid="stamp-love"]').click();
  await b.page.locator('[data-testid="stamp"][aria-label="大好き"]').first().waitFor({ timeout: 15000 });
  // 画像（実Storage。架空のPNG）
  const imgGet = b.page.waitForResponse((r) => r.url().includes("/storage/v1/object/") && r.request().method() === "GET", { timeout: 20000 });
  await a.page.locator('[data-testid="image-input"]').setInputFiles({ name: "x.png", mimeType: "image/png", buffer: makePng(24, 18) });
  await b.page.waitForSelector('[data-testid="chat-image"]', { timeout: 20000 });
  assert.ok(await b.page.locator('[data-testid="chat-image"]').first().evaluate((i) => i.naturalWidth === 24 && i.naturalHeight === 18));
  // 写真はキャッシュさせない（PR #15 の実クラウド）: 画面の取得は毎回ちがう問い合わせ（cacheNonce）、応答は no-store（送るときに保存）
  const ig = await imgGet;
  assert.match(ig.url(), /[?&]cacheNonce=/, "画面の取得に cacheNonce が付く");
  assert.match((await ig.allHeaders())["cache-control"] ?? "", /no-store/, "写真の応答が no-store");
  // 送信取消（本文・画像とも）
  await a.page.locator(".bubble", { hasText: `P3既読-${tag}` }).first().click();
  await a.page.locator('[data-testid="act-retract"]').click();
  await a.page.locator('[data-testid="act-retract-confirm"]').click();
  assert.ok(await (async () => { try { await b.page.waitForFunction((t) => !document.querySelector(".row .bubble:not(.retracted)")?.parentElement?.innerText.startsWith(t), `P3既読-${tag}`, { timeout: 15000 }); return true; } catch { return false; } })());
  assert.ok(await waitText(b.page, "メッセージの送信を取り消しました"));
  await a.page.locator('[data-testid="chat-image"]').first().click();
  await a.page.locator('[data-testid="act-retract"]').click();
  await a.page.locator('[data-testid="act-retract-confirm"]').click();
  await b.page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-image"]').length === 0, null, { timeout: 15000 });
  await a.ctx.close(); await b.ctx.close();
});

test("開いたままの画面（既存画面）: 無効化の後、新しい本文は画面に出ず、一定時間内に画面が閉じる", { skip }, async (t) => {
  const a = await login(A), b = await login(B);
  assert.ok(await (async () => { await say(a.page, "E2E: 無効化の前の投稿"); return waitText(b.page, "E2E: 無効化の前の投稿"); })());

  const secret = `無効化の後の秘密-${randomUUID().slice(0, 8)}`;
  const d = await deactivateMember(admin, B.participantId);
  const t1 = d.t1;
  await say(a.page, secret);                 // 有効なAが、無効化の後に投稿
  await say(a.page, `${secret}-2`);

  let lockedAfterMs = null, leaked = false, sawOldUntilLock = null;
  const tStart = Date.now();
  while (Date.now() - tStart < 40000) {
    const html = await b.page.content();
    if (html.includes(secret)) leaked = true;
    if (await b.page.locator('[data-testid="locked"]').count()) { lockedAfterMs = Date.now() - t1; break; }
    sawOldUntilLock = html.includes("E2E: 無効化の前の投稿");
    await sleep(200);
  }
  assert.equal(leaked, false, "無効化の後の新しい本文が、閉じた画面のDOMに一度も出ない");
  assert.ok(lockedAfterMs !== null, "画面が閉じた（40秒以内）");
  const afterHtml = await b.page.content();
  assert.ok(!afterHtml.includes("E2E: 無効化の前の投稿") && !afterHtml.includes(secret), "閉じた後は、表示していた本文もDOMから消える");
  // 端末のログイン状態: Cookieの認証情報が消えている／再読み込みはログイン画面へ（消去の完了を最大5秒待つ）
  const tLock = Date.now();
  let authCookies = [];
  for (let i = 0; i < 50; i++) { authCookies = (await b.ctx.cookies()).filter((c) => /^sb-.*auth-token/.test(c.name)); if (!authCookies.length) break; await sleep(100); }
  const cookieClearedMs = Date.now() - tLock;
  await b.page.goto(`${base}/`, { waitUntil: "networkidle" });
  const urlAfterReload = b.page.url();
  result.existingScreen = { lockedAfterMs, uiAccessCheckIntervalMs: 10000, oldMessageStillVisibleBeforeLock: sawOldUntilLock, authCookiesAfterLock: authCookies.length, cookieClearedAfterLockMs: cookieClearedMs, urlAfterReload };
  assert.equal(authCookies.length, 0, "ログアウトされ、認証Cookieが消える");
  assert.ok(urlAfterReload.endsWith("/login"), `再読み込みはログイン画面へ（${urlAfterReload}）`);
  assert.ok(lockedAfterMs <= 20000, `画面が閉じるまで ${lockedAfterMs}ms（目安: 確認間隔10秒＋通信）`);
  // 入り直しは拒否される
  await b.page.fill('input[name="email"]', B.email); await b.page.fill('input[name="password"]', B.password);
  await b.page.click('button[type="submit"]');
  await b.page.waitForSelector('p.err[role="alert"]', { timeout: 10000 });
  assert.match(await b.page.locator('p.err[role="alert"]').innerText(), /ログインできませんでした/);
  await a.ctx.close(); await b.ctx.close();
  t.diagnostic(`既存画面が閉じるまで ${lockedAfterMs}ms`);
});

test("開いたままの画面で、無効化の直後に送信しようとすると、送信が拒否されて即座に画面が閉じる", { skip }, async (t) => {
  const d = await login(D);
  await deactivateMember(admin, D.participantId);
  const t1 = Date.now();
  await say(d.page, "無効化の後に送る本文");
  await d.page.waitForSelector('[data-testid="locked"]', { timeout: 10000 });
  const ms = Date.now() - t1;
  result.lockedBySendMs = ms;
  assert.ok(ms < 5000, `${ms}ms`);
  const rows = await admin.from("messages").select("id").eq("body", "無効化の後に送る本文");
  assert.equal(rows.data.length, 0, "本文は保存されていない");
  await d.ctx.close();
  t.diagnostic(`送信操作で閉じるまで ${ms}ms`);
});

test("ログアウト後: 戻る・再読み込みで会話が再表示されない。ブラウザの保存領域・キャッシュに本文が残らない。再ログインできる", { skip }, async () => {
  const a = await login(A);
  const body = `ログアウト確認-${randomUUID().slice(0, 8)}`;
  await say(a.page, body);
  assert.ok(await waitText(a.page, body));
  // 認証済みの応答は共有・端末キャッシュに残さない（no-store）
  const res = await a.ctx.request.get(`${base}/`);
  assert.match(res.headers()["cache-control"] ?? "", /no-store/);
  // 保存領域に本文・トークンの平文が無いか（Service Worker/Cache Storage/Web Storage）
  const store = await a.page.evaluate(async () => ({
    ls: JSON.stringify({ ...localStorage }), ss: JSON.stringify({ ...sessionStorage }),
    caches: await caches.keys(), sw: (await navigator.serviceWorker.getRegistrations()).length,
  }));
  assert.ok(!store.ls.includes("ログアウト確認") && !store.ss.includes("ログアウト確認"), "Web Storageに本文がない");
  assert.deepEqual(store.caches, [], "Cache Storageは空"); assert.equal(store.sw, 0, "Service Workerなし");

  await a.page.click("text=ログアウト");
  await a.page.waitForURL(`${base}/login`, { timeout: 10000 });
  assert.equal((await a.ctx.cookies()).filter((c) => /^sb-.*auth-token/.test(c.name)).length, 0, "認証Cookieが消える");
  await a.page.goBack().catch(() => {});
  await sleep(1500);
  const htmlBack = await a.page.content();
  assert.ok(!htmlBack.includes(body), "「戻る」で会話が再表示されない");
  assert.equal(await a.page.locator('[data-testid="chat-log"]').count(), 0);
  await a.page.goto(`${base}/`, { waitUntil: "networkidle" });
  assert.ok(a.page.url().endsWith("/login"), "未ログインの再読み込みはログイン画面へ");
  // 再ログイン
  await a.page.fill('input[name="email"]', A.email); await a.page.fill('input[name="password"]', A.password);
  await a.page.click('button[type="submit"]');
  await a.page.waitForSelector('[data-testid="chat-log"]', { timeout: 15000 });
  assert.ok(await waitText(a.page, body, 8000), "再ログイン後は履歴が読める");
  result.logout = { backShowsConversation: false, reloadRedirectsToLogin: true, noStoreHeader: true, webStorageClean: true, cacheStorage: "empty", serviceWorkers: 0, relogin: "ok" };
  await a.ctx.close();
});

test("過去の投稿者を無効化・退会しても、残ったメンバーが開き直すと名前が残る。無効化された本人・部外者にはプロフィールも履歴も戻らない", { skip }, async () => {
  const room = await makeRoom(admin, "投稿者プロフィール検証");
  const other = await makeRoom(admin, "別の部屋");
  const [keep, gone, left, outsider] = await Promise.all([
    invitedActive(admin, room.room.id, "prof-keep", { displayName: "のこる人" }), invitedActive(admin, room.room.id, "prof-gone", { displayName: "無効になる人" }),
    invitedActive(admin, room.room.id, "prof-left", { displayName: "退会する人" }), invitedActive(admin, other.room.id, "prof-outsider", { displayName: "部外者" })]);
  const g = await login(gone), l = await login(left), k = await login(keep);
  await say(g.page, "無効になる人の投稿"); assert.ok(await waitText(k.page, "無効になる人の投稿"));
  await say(l.page, "退会する人の投稿"); assert.ok(await waitText(k.page, "退会する人の投稿"));
  await g.ctx.close(); await l.ctx.close(); await k.ctx.close();
  // 無効化の前にログインしておき、そのトークンのまま（まだ期限内）で拒否されることを確かめる
  const held = { gone: await signedIn(gone.email, gone.password), left: await signedIn(left.email, left.password), outsider: await signedIn(outsider.email, outsider.password) };
  await deactivateMember(admin, gone.participantId);
  await deactivateMember(admin, left.participantId, { state: "left" });

  // 残ったメンバーが開き直す（新しいブラウザ文脈=再読み込み相当）
  const k2 = await login(keep);
  const log = await k2.page.locator('[data-testid="chat-log"]').innerText();
  assert.ok(log.includes("無効になる人の投稿") && log.includes("退会する人の投稿"), "過去の投稿は残る");
  assert.ok(log.includes("無効になる人") && log.includes("退会する人"), "投稿に名前が残る");
  assert.ok(!log.includes("不明"), "「不明」にならない");
  const members = await k2.page.locator("header, .members, main").first().innerText();
  assert.equal((members.match(/無効になる人$/gm) ?? []).length, 0, "メンバー一覧には出ない（投稿の名前表示だけ）");
  await k2.page.reload({ waitUntil: "networkidle" });
  assert.ok((await k2.page.locator('[data-testid="chat-log"]').innerText()).includes("無効になる人"), "再読み込み後も名前が残る");
  await k2.ctx.close();

  // 無効化された本人・退会した本人・部外者: プロフィール（旧メンバーも自分以外）・履歴・送信は戻らない
  const rest = async ({ client }) => {
    const [prof, msgs, ppl, send] = await Promise.all([
      client.from("room_author_profiles").select("id"), client.from("messages").select("id").eq("room_id", room.room.id),
      client.from("participants").select("id").eq("id", keep.participantId), client.rpc("send_message", { p_room_id: room.room.id, p_client_message_id: randomUUID(), p_body: "戻ってはいけない" }),
    ]);
    return { profiles: prof.data?.length ?? 0, messages: msgs.data?.length ?? 0, people: ppl.data?.length ?? 0, sendDenied: !!send.error };
  };
  const out = { gone: await rest(held.gone), left: await rest(held.left), outsider: await rest(held.outsider) };
  for (const [who, r] of Object.entries(out)) {
    assert.deepEqual({ profiles: r.profiles, messages: r.messages, people: r.people, sendDenied: r.sendDenied }, { profiles: 0, messages: 0, people: 0, sendDenied: true }, who);
  }
  result.authorProfiles = { remainingMemberSeesNames: true, noUnknownLabel: true, notInMemberList: true, afterReload: true, deniedWhenRetried: out };
});

test("再有効化: 管理者が戻すと、同じ人が入り直せ、履歴（無効だった間の投稿を含む）が読める", { skip }, async () => {
  await reactivateMember(admin, B.participantId, R.room.id);
  const b = await login(B);
  assert.ok(await waitText(b.page, "E2E: 無効化の前の投稿", 8000));
  const gap = await waitText(b.page, "無効化の後の秘密", 3000);
  result.reactivation = { loginOk: true, historyBeforeVisible: true, postsDuringGapVisible: gap };
  assert.equal(gap, true, "仕様どおり: メンバーは部屋の全履歴を読める（無効だった間の投稿も。範囲を限る場合は別設計）");
  await b.ctx.close();
  saveResult("app-e2e", result);
});
