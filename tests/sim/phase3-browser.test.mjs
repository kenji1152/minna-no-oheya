// フェーズ3の画面操作を、実ブラウザ（Chromium）× 専用ビルドの実アプリ × 代役サーバー（tests/sim/sim-backend.mjs）で確かめる。
// ⚠ 代役サーバーは本物のSupabaseではない（認証・REST・Realtimeが代役。DB・RLS・RPCは本物のPostgreSQL）。詳細は sim-backend.mjs の冒頭。
// ⚠ iPhone実機・Safari/WebKit ではない。Playwrightが無い環境では skip（REQUIRE_BROWSER=1 なら失敗）。
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createTestDb, seedFixture } from "../db/harness.mjs";
import { startSimBackend } from "./sim-backend.mjs";
import { makePng, fakeGifHead, fakeSvg } from "../fixtures/fake-image.mjs";
import { buildIsolated, cleanup, freePort, prepareIsolatedApp, startIsolated } from "../proxy/isolated-app.mjs";

let playwright = null;
try { playwright = createRequire(import.meta.url)("playwright"); } catch { /* skip */ }
const skip = playwright ? false : "playwright が無いため skip（ブラウザ検査は未実施）";
if (skip && process.env.REQUIRE_BROWSER === "1") throw new Error("REQUIRE_BROWSER=1 ですが playwright がありません");

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let db, f, sim, appDir, app, base, browser, users;
const ctxs = [];

before(async () => {
  if (skip) return;
  db = await createTestDb();
  f = await seedFixture(db);
  users = [
    { email: "a@example.test", password: "sim-pass-A-123456", authId: f.authA },
    { email: "b@example.test", password: "sim-pass-B-123456", authId: f.authB },
  ];
  sim = await startSimBackend({ db, users });
  const env = { NEXT_PUBLIC_SUPABASE_URL: sim.url, NEXT_PUBLIC_SUPABASE_ANON_KEY: sim.anonKey };
  appDir = prepareIsolatedApp(SRC);
  await buildIsolated(appDir, SRC, env);
  const port = await freePort();
  app = await startIsolated(appDir, SRC, port, env);
  base = `http://127.0.0.1:${port}`;
  browser = await playwright.chromium.launch();
});
after(async () => {
  for (const c of ctxs) await c.close().catch(() => {});
  await browser?.close(); app?.proc.kill("SIGTERM");
  await sleep(300);
  if (appDir) cleanup(appDir);
  await sim?.close(); await db?.drop();
});

afterEach(async () => { while (ctxs.length) await ctxs.pop().close().catch(() => {}); }); // 前のテストの画面が残って既読・通知を受けないよう、毎回閉じる

async function login(u) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 700 } });
  ctxs.push(ctx);
  const page = await ctx.newPage();
  await page.goto(`${base}/login`, { waitUntil: "networkidle" });
  await page.fill('input[name="email"]', u.email);
  await page.fill('input[name="password"]', u.password);
  await page.click('button[type="submit"]');
  await page.waitForURL(`${base}/`, { timeout: 15000 });
  await page.waitForSelector('[data-testid="chat-log"]');
  return { ctx, page };
}
const openPage = async (ctx) => {
  const page = await ctx.newPage();
  await page.goto(`${base}/`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="chat-log"]');
  return page;
};
const say = async (page, t) => { await page.fill("textarea", t); await page.click("button.btn"); };
const hasText = async (page, t, ms = 10000) => { try { await page.waitForFunction((x) => document.body.innerText.includes(x), t, { timeout: ms }); return true; } catch { return false; } };
const gone = async (page, t, ms = 10000) => { try { await page.waitForFunction((x) => !document.body.innerText.includes(x), t, { timeout: ms }); return true; } catch { return false; } };
async function sendAs(sub, body, reply = null) {
  await db.setup.query("begin");
  await db.setup.query("set local role authenticated");
  await db.setup.query("select set_config('request.jwt.claim.sub',$1,true)", [sub]);
  const r = await db.setup.query("select id, seq from public.send_message($1,$2,$3,$4)", [f.roomA, randomUUID(), body, reply]);
  await db.setup.query("commit");
  return r.rows[0];
}
const readOf = async (pid) => Number((await db.setup.query("select coalesce(max(last_read_seq),0) s from public.room_read_state where room_id=$1 and participant_id=$2", [f.roomA, pid])).rows[0].s);
const inView = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s), log = document.querySelector('[data-testid="chat-log"]');
  if (!el) return null;
  const a = el.getBoundingClientRect(), b = log.getBoundingClientRect();
  return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
}, sel);

test("既読: 相手が画面を開いて末尾まで見ると、自分の投稿に「既読」が出る（リアルタイム）。見る前は出ない", { skip }, async () => {
  const a = await login(users[0]);
  await say(a.page, "既読テスト: こんにちは");
  assert.ok(await hasText(a.page, "既読テスト: こんにちは"));
  await sleep(600);
  assert.equal(await a.page.locator('[data-testid="read-mark"]').count(), 0, "相手はまだ開いていない → 既読なし");
  const b = await login(users[1]);
  assert.ok(await hasText(b.page, "既読テスト: こんにちは"));
  await a.page.waitForSelector('[data-testid="read-mark"]', { timeout: 10000 });
  assert.equal(await a.page.locator('[data-testid="read-mark"]').count(), 1);
});

test("既読（2026-12-21）: 他の人の投稿にも出る。数えるのは投稿した本人と自分以外。読み上げは部屋の表示名。左の吹き出しでも時刻のそばに収まる", { skip }, async () => {
  await db.setup.query("update public.participants set display_name='くろたん' where id=$1", [f.pClaude]);
  // どの参加者がどの AI か（room_agents の元）。届ける設定は無効のまま
  await db.setup.query("insert into public.agent_connections (participant_id, agent_key) values ($1,'claude'),($2,'lava') on conflict do nothing", [f.pClaude, f.pLava]);
  const tag = randomUUID().slice(0, 5);
  const long = `他の人の投稿-${tag}: ${"とても長い文章です。".repeat(12)}`;
  const m = await sendAs(f.authB, long);
  const setRead = (pid, seq) => db.setup.query(
    "insert into public.room_read_state (room_id, participant_id, last_read_seq) values ($1,$2,$3) on conflict (room_id, participant_id) do update set last_read_seq = greatest(public.room_read_state.last_read_seq, excluded.last_read_seq)",
    [f.roomA, pid, seq]);
  await setRead(f.pB, m.seq); // 投稿した本人(B)が読んでいても数えない
  const a = await login(users[0]);
  const row = a.page.locator(`.row[data-seq="${m.seq}"]`);
  await row.waitFor();
  assert.equal(await row.locator('[data-testid="read-mark"]').count(), 0, "本人と自分しか読んでいなければ出ない");
  await setRead(f.pClaude, m.seq);
  await setRead(f.pLava, m.seq);
  // AI がいる部屋では AI への届けを起こす通信が続くので、networkidle は待たない
  const p2 = await a.ctx.newPage();
  await p2.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await p2.waitForSelector('[data-testid="chat-log"]');
  const mark = p2.locator(`.row[data-seq="${m.seq}"] [data-testid="read-mark"]`);
  await mark.waitFor({ timeout: 10000 });
  assert.equal(await mark.getAttribute("data-read"), "both");
  assert.equal(await mark.getAttribute("aria-label"), "くろたんとラバちゃんが既読");
  // iPhone の幅（390px）で、左側の吹き出しの横に時刻と既読が収まり、はみ出さない
  const box = await p2.evaluate((seq) => {
    const r = document.querySelector(`.row[data-seq="${seq}"]`), meta = r.querySelector(".meta"), bub = r.querySelector(".bubble"), log = document.querySelector('[data-testid="chat-log"]');
    const a = meta.getBoundingClientRect(), b = bub.getBoundingClientRect(), l = log.getBoundingClientRect();
    return { metaLeft: a.left, metaRight: a.right, bubRight: b.right, logRight: l.right, metaBottom: a.bottom, bubBottom: b.bottom, metaW: a.width };
  }, m.seq);
  assert.ok(box.metaLeft >= box.bubRight, "時刻と既読は吹き出しの右");
  assert.ok(box.metaRight <= box.logRight, "画面からはみ出さない");
  assert.ok(Math.abs(box.metaBottom - box.bubBottom) <= 6, "吹き出しの下端にそろう");
  assert.ok(box.metaW < 60, "折り返さず、細い欄に収まる");
  await db.setup.query("update public.participants set display_name='Claude' where id=$1", [f.pClaude]);
  await db.setup.query("delete from public.agent_connections where participant_id in ($1,$2)", [f.pClaude, f.pLava]);
});

test("未接続の表示（2026-12-21）: つながっている AI（room_agents にいる）には出ない。つながっていない AI には出る", { skip }, async () => {
  // AI の status は DB の制約でいつも unconnected。表示はつながり（agent_connections → room_agents）で決める
  await db.setup.query("insert into public.agent_connections (participant_id, agent_key) values ($1,'claude') on conflict do nothing", [f.pClaude]);
  await db.setup.query("delete from public.agent_connections where participant_id=$1", [f.pLava]);
  const a = await login(users[0]);
  const members = () => a.page.evaluate(() => Object.fromEntries([...document.querySelectorAll(".members .member")].map((el) => [
    el.querySelector("span")?.textContent ?? "", !!el.querySelector('[data-testid="unconnected"]')])));
  await a.page.waitForFunction(() => document.querySelectorAll(".members .member").length > 0);
  const names = (await db.setup.query("select id, display_name from public.participants where id in ($1,$2)", [f.pClaude, f.pLava])).rows;
  const nameOf = (id) => names.find((r) => r.id === id).display_name;
  // room_agents の取得は画面を開いた後にも走るので、表示が落ち着くまで待つ
  await a.page.waitForFunction((n) => {
    const el = [...document.querySelectorAll(".members .member")].find((e) => e.querySelector("span")?.textContent === n);
    return el && !el.querySelector('[data-testid="unconnected"]');
  }, nameOf(f.pClaude), { timeout: 10000 });
  const shown = await members();
  assert.equal(shown[nameOf(f.pClaude)], false, "つながっている AI には「未接続」を出さない");
  assert.equal(shown[nameOf(f.pLava)], true, "つながっていない AI には「未接続」を出す");
  assert.equal(Object.entries(shown).filter(([, v]) => v).length, 1, "人間には出ない");
  await db.setup.query("delete from public.agent_connections where participant_id=$1", [f.pClaude]);
});

test("未読の区切り: 開くと「ここから未読」が出て、そこへ移る。末尾に来るまでは既読を送らない。末尾へ行くと既読になる", { skip }, async () => {
  const b0 = await login(users[1]);
  const start = Number((await db.setup.query("select last_seq s from public.rooms where id=$1", [f.roomA])).rows[0].s);
  await b0.page.close(); // Bは画面を閉じる（Cookieは残る）
  const firstId = (await sendAs(f.authA, "未読その1: 区切りの直後に出るはず")).id;
  for (let i = 2; i <= 30; i++) await sendAs(f.authA, `未読その${i}: ${"あ".repeat(30)}`);
  const last = Number((await db.setup.query("select last_seq s from public.rooms where id=$1", [f.roomA])).rows[0].s);
  const before = await readOf(f.pB);
  assert.ok(before <= start);
  const page = await openPage(b0.ctx);
  await page.waitForSelector('[data-testid="unread-divider"]');
  assert.equal(await page.locator('[data-testid="unread-divider"]').count(), 1);
  assert.equal(await inView(page, '[data-testid="unread-divider"]'), true, "区切りが画面内にある（そこへスクロールした）");
  const nextRow = await page.evaluate(() => document.querySelector('[data-testid="unread-divider"]').nextElementSibling.innerText);
  assert.match(nextRow, /未読その1:/, "区切りの直後が最初の未読");
  await sleep(1200);
  assert.ok(await readOf(f.pB) <= start, "末尾まで見ていない間は、既読を進めない");
  assert.equal(await page.locator('[data-testid="to-bottom"]').count(), 1, "「最新へ」が出ている");
  await page.locator('[data-testid="to-bottom"]').click();
  const t0 = Date.now();
  while (Date.now() - t0 < 8000 && (await readOf(f.pB)) < last) await sleep(100);
  assert.equal(await readOf(f.pB), last, "末尾まで来たら既読が最新まで進む");
  assert.equal(await page.locator('[data-testid="unread-divider"]').count(), 1, "区切りはこの画面の間は残る");
  void firstId;
});

test("返信: 投稿を選んで返信すると、引用つきで送られ、相手の画面にも出る。引用を押すと元の投稿へ移る（古い投稿は取り込んで移る）", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  const tag = randomUUID().slice(0, 5);
  const origin = `返信元-${tag}: みきちゃん、今日は何時ごろ帰ってくる？`;
  await say(a.page, origin);
  assert.ok(await hasText(b.page, origin));
  await b.page.locator(".bubble", { hasText: origin }).click();
  await b.page.locator('[data-testid="act-reply"]').click();
  assert.match(await b.page.locator('[data-testid="reply-bar"]').innerText(), /返信元-/);
  await say(b.page, `返信です-${tag}`);
  assert.ok(await hasText(a.page, `返信です-${tag}`));
  const q = a.page.locator('[data-testid="quote"]', { hasText: `返信元-${tag}` });
  await q.waitFor();
  assert.equal(await b.page.locator('[data-testid="reply-bar"]').count(), 0, "送信後に返信バーは閉じる");
  // 画面外に出してから、引用を押して戻る
  for (let i = 0; i < 25; i++) await sendAs(f.authB, `間の投稿${i} ${"い".repeat(25)}`);
  await a.page.waitForFunction(() => document.body.innerText.includes("間の投稿24"));
  assert.equal(await inView(a.page, `[data-mid] .bubble:has-text("返信元-${tag}")`).catch(() => null) ?? false, false);
  await q.click();
  await a.page.waitForFunction((t) => { const e = [...document.querySelectorAll(".row")].find((r) => r.innerText.includes(t) && !r.querySelector(".quote")); if (!e) return false; const r = e.getBoundingClientRect(), l = document.querySelector('[data-testid="chat-log"]').getBoundingClientRect(); return r.top >= l.top && r.bottom <= l.bottom; }, `返信元-${tag}`, { timeout: 8000 });

  // 読み込み範囲（最新100件）より古い投稿への返信: 引用に元の抜粋が出て、押すと取り込んで移る
  const oldId = (await sendAs(f.authA, `とても古い投稿-${tag}`)).id;
  for (let i = 0; i < 110; i++) await sendAs(f.authA, `詰め物${i}`);
  await sendAs(f.authB, `古い投稿への返信-${tag}`, oldId);
  const page = await openPage(b.ctx);
  assert.equal(await page.evaluate((t) => document.body.innerText.includes(t) && ![...document.querySelectorAll(".bubble")].some((e) => e.innerText.startsWith(t) && !e.querySelector(".quote")), `とても古い投稿-${tag}`), true, "窓の外の元は、引用の抜粋としてだけ見えている");
  await page.locator('[data-testid="quote"]', { hasText: `とても古い投稿-${tag}` }).click();
  await page.waitForFunction((t) => [...document.querySelectorAll(".row")].some((r) => r.innerText.includes(t) && !r.querySelector(".quote")), `とても古い投稿-${tag}`, { timeout: 8000 });
});

test("送信取消: 自分の投稿だけ取り消せる。双方に「メッセージの送信を取り消しました」。本文はDBから消え、引用からも消える。24時間後は出ない", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  const tag = randomUUID().slice(0, 5);
  const secret = `取り消す内容-${tag}`;
  await say(a.page, secret);
  assert.ok(await hasText(b.page, secret));
  // 相手の投稿には取消ボタンがない
  await b.page.locator(".bubble", { hasText: secret }).click();
  assert.equal(await b.page.locator('[data-testid="act-retract"]').count(), 0, "他人の投稿に取消は出ない");
  assert.equal(await b.page.locator('[data-testid="act-reply"]').count(), 1);
  // Bが引用返信しておく
  await b.page.locator('[data-testid="act-reply"]').click();
  await say(b.page, `引用して返信-${tag}`);
  assert.ok(await hasText(a.page, `引用して返信-${tag}`));
  // A: 取り消す
  await a.page.locator(".bubble", { hasText: secret }).first().click();
  await a.page.locator('[data-testid="act-retract"]').click();
  await a.page.locator('[data-testid="act-retract-confirm"]').click();
  assert.ok(await gone(a.page, secret), "自分の画面から本文が消える");
  assert.ok(await gone(b.page, secret), "相手の画面からも（リアルタイムで）本文が消える");
  for (const p of [a.page, b.page]) assert.ok((await p.locator('[data-testid="retracted"]').allInnerTexts()).some((t) => t === "メッセージの送信を取り消しました"));
  const raw = (await db.setup.query("select string_agg(m::text,'|') t from public.messages m where room_id=$1", [f.roomA])).rows[0].t;
  assert.ok(!raw.includes(secret), "DBのどこにも本文が残らない");
  await b.page.reload({ waitUntil: "networkidle" });
  assert.ok(!(await b.page.content()).includes(secret), "再読み込み後も本文は出ない（引用にも）");
  assert.ok(await hasText(b.page, "メッセージの送信を取り消しました"));
  // 24時間を過ぎた自分の投稿には、取消ボタンが出ない
  const old = await sendAs(f.authA, `古い投稿-${tag}`);
  await db.setup.query("begin"); await db.setup.query("set local session_replication_role = replica");
  await db.setup.query("update public.messages set created_at = now() - interval '25 hours' where id=$1", [old.id]);
  await db.setup.query("commit");
  await a.page.reload({ waitUntil: "networkidle" });
  await a.page.locator(".bubble", { hasText: `古い投稿-${tag}` }).click();
  assert.equal(await a.page.locator('[data-testid="act-retract"]').count(), 0);
});

test("スタンプ: パネルから選ぶと大きな絵文字で双方に出る。返信にも使える", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  await a.page.locator('[data-testid="stamp-btn"]').click();
  assert.equal(await a.page.locator('[data-testid="stamp-panel"] button').count(), 12);
  await a.page.locator('[data-testid="stamp-party"]').click();
  await b.page.locator('[data-testid="stamp"][aria-label="やったー"]').first().waitFor({ timeout: 10000 });
  assert.equal(await a.page.locator('[data-testid="stamp-panel"]').count(), 0, "送ったらパネルは閉じる");
  const size = await b.page.locator('[data-testid="stamp"]').first().evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
  assert.ok(size >= 48, `大きく表示: ${size}px`);
  await b.page.locator('[data-testid="stamp"]').first().click();
  await b.page.locator('[data-testid="act-reply"]').click();
  await b.page.locator('[data-testid="stamp-btn"]').click();
  await b.page.locator('[data-testid="stamp-thanks"]').click();
  await a.page.locator('[data-testid="quote"]', { hasText: "やったー" }).waitFor({ timeout: 10000 });
});

test("無効化: 開いたままの画面は閉じ、無効化の後の投稿・取消・既読は届かない（新機能にも同じ失効が効く）", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  await db.setup.query("select public.admin_deactivate_member($1)", [f.pB]);
  const secret = `無効化の後の秘密-${randomUUID().slice(0, 6)}`;
  await say(a.page, secret);
  await b.page.waitForSelector('[data-testid="locked"]', { timeout: 30000 });
  assert.ok(!(await b.page.content()).includes(secret));
  const n = (await db.setup.query("select count(*)::int n from public.room_read_state where participant_id=$1 and updated_at > now() - interval '1 second'", [f.pB])).rows[0].n;
  assert.equal(n, 0);
  await db.setup.query("select public.admin_reactivate_member($1,$2)", [f.pB, f.roomA]); // 後続のテストのため戻す
});

test("画像: 選んだ写真が相手の画面に出る。GIF・SVG・5MB超は送れない。取り消すと双方から消え、実ファイルも消える", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  const png = makePng(40, 30);
  await a.page.locator('[data-testid="image-input"]').setInputFiles({ name: "なんでもない.png", mimeType: "image/png", buffer: png });
  await a.page.waitForSelector('[data-testid="chat-image"]', { timeout: 10000 });
  await b.page.waitForSelector('[data-testid="chat-image"]', { timeout: 10000 });
  assert.ok(await b.page.locator('[data-testid="chat-image"]').first().evaluate((i) => i.naturalWidth === 40 && i.naturalHeight === 30), "相手の画面で、画像が実際に表示されている");
  const row = (await db.setup.query("select kind, body, image_path from public.messages where kind='image' order by seq desc limit 1")).rows[0];
  assert.equal(row.body, ""); assert.match(row.image_path, new RegExp(`^${f.roomA}/${f.pA}/`));
  // キャッシュさせない（PR #15 の実クラウド）: アプリは Cache-Control: no-store で保存する
  const cc = (await db.setup.query("select metadata->>'cacheControl' as v from storage.objects where name = $1", [row.image_path])).rows[0]?.v;
  assert.match(cc ?? "", /no-store/, `保存された Cache-Control: ${cc}`);
  // 送れないもの
  for (const [name, mimeType, buffer, re] of [
    ["x.gif", "image/gif", fakeGifHead(), /JPEG・PNG・WebP/],
    ["x.png", "image/png", fakeSvg(), /JPEG・PNG・WebP/], // 拡張子・申告がPNGでも、中身がSVGなら拒否
    ["big.png", "image/png", Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]), /5MB/],
  ]) {
    const before = (await db.setup.query("select count(*)::int n from storage.objects")).rows[0].n;
    await a.page.locator('[data-testid="image-input"]').setInputFiles({ name, mimeType, buffer });
    await a.page.locator('[data-testid="toast"]').filter({ hasText: re }).waitFor({ timeout: 5000 });
    assert.equal((await db.setup.query("select count(*)::int n from storage.objects")).rows[0].n, before, `${name}: アップロードされない`);
  }
  // 取消
  await a.page.locator('[data-testid="chat-image"]').first().click();
  await a.page.locator('[data-testid="act-retract"]').click();
  await a.page.locator('[data-testid="act-retract-confirm"]').click();
  await a.page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-image"]').length === 0, null, { timeout: 8000 });
  await b.page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-image"]').length === 0, null, { timeout: 8000 });
  const t0 = Date.now();
  while (Date.now() - t0 < 8000 && (await db.setup.query("select 1 from storage.objects where name=$1", [row.image_path])).rowCount) await sleep(150);
  assert.equal((await db.setup.query("select 1 from storage.objects where name=$1", [row.image_path])).rowCount, 0, "実ファイルが消えた");
  while (Date.now() - t0 < 8000 && (await db.setup.query("select 1 from public.image_purge_queue where path=$1", [row.image_path])).rowCount) await sleep(150);
  assert.equal((await db.setup.query("select 1 from public.image_purge_queue where path=$1", [row.image_path])).rowCount, 0, "消したことが確認されて宿題が外れた");
});

test("取消の反映: 返信しようとしている投稿を相手が取り消すと、返信バーが閉じて本文が残らない（Codex指摘の再現）", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  const tag = randomUUID().slice(0, 5);
  const secret = `返信予定の本文-${tag}`;
  await say(a.page, secret);
  assert.ok(await hasText(b.page, secret));
  await b.page.locator(".bubble", { hasText: secret }).click();
  await b.page.locator('[data-testid="act-reply"]').click();
  await a.page.locator(".bubble", { hasText: secret }).first().click();
  await a.page.locator('[data-testid="act-retract"]').click();
  await a.page.locator('[data-testid="act-retract-confirm"]').click();
  assert.ok(await gone(b.page, secret), "返信バーを含め、Bの画面に取消前の本文が残らない");
  assert.ok(await hasText(b.page, "返信しようとしていた投稿は取り消されました"));
});

test("画像の取り直し: 通信障害で取れなくても、回線が戻る（online）・再表示・「再読み込み」で表示される。権限なしは表示せず、取り直さない", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  const png = makePng(24, 18);
  const sendPng = async () => a.page.locator('[data-testid="image-input"]').setInputFiles({ name: "p.png", mimeType: "image/png", buffer: png });
  const STORE = /\/storage\/v1\/object\//;
  const shown = (p) => p.locator('[data-testid="chat-image"]').evaluateAll((l) => l.filter((i) => i.naturalWidth === 24).length);
  // 1) 通信障害（接続できない）→ 失敗表示 → 回線が戻って online で取れる
  await b.page.route(STORE, (r) => r.abort("internetdisconnected"));
  await sendPng();
  await b.page.waitForSelector('[data-testid="image-failed"]', { timeout: 10000 });
  assert.equal(await b.page.locator('[data-testid="chat-image"]').count(), 0);
  await b.page.unroute(STORE);
  await b.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await b.page.waitForSelector('[data-testid="chat-image"]', { timeout: 10000 });
  assert.equal(await shown(b.page), 1, "online で取り直して表示された");
  assert.equal(await b.page.locator('[data-testid="image-failed"]').count(), 0);
  // 2) 5xx → 失敗表示 → 回線が戻ってから「再読み込み」の操作で取れる（画面の再表示では取り直さない場面の保険）
  await b.page.route(STORE, (r) => r.fulfill({ status: 503, contentType: "application/json", body: '{"message":"unavailable"}' }));
  await sendPng();
  await b.page.waitForFunction(() => document.querySelectorAll('[data-testid="image-failed"]').length === 1, null, { timeout: 10000 });
  await b.page.unroute(STORE);
  await b.page.locator('[data-testid="image-retry"]').click();
  await b.page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-image"]').length === 2, null, { timeout: 10000 });
  assert.equal(await shown(b.page), 2, "再読み込みの操作で取れた。先に出ていた写真は消えない");
  // 3) 権限がない（404/403）→ 表示しない・再読み込みの操作も出さない・online でも取りに行かない
  let hits = 0;
  await b.page.route(STORE, (r) => { hits += 1; return r.fulfill({ status: 403, contentType: "application/json", body: '{"statusCode":"403","error":"Unauthorized","message":"denied"}' }); });
  await sendPng();
  await b.page.waitForSelector('[data-testid="image-denied"]', { timeout: 10000 });
  assert.equal(await b.page.locator('[data-testid="image-retry"]').count(), 0, "権限なしに再読み込みは出さない");
  assert.equal(await shown(b.page), 2, "権限なしの写真は表示されない");
  const before = hits;
  await b.page.evaluate(() => { window.dispatchEvent(new Event("online")); window.dispatchEvent(new Event("pageshow")); });
  await sleep(1200);
  assert.equal(hits, before, "権限なしの写真は、通信が戻っても取りに行かない");
  assert.equal(await b.page.locator('[data-testid="image-denied"]').count(), 1);
});

test("アイコン（2026-12-21）: 自分と AI のアイコンを写真に変えられ、相手の画面にも開き直さずに出る。256px の JPEG に作り直して送る。古い写真は残らない。頭文字に戻せる", { skip }, async () => {
  const a = await login(users[0]), b = await login(users[1]);
  const files = async (pid) => (await db.setup.query("select name, metadata from storage.objects where bucket_id='avatars' and name like $1 order by name", [`${pid}/%`])).rows;
  const tag = randomUUID().slice(0, 5);
  await sendAs(f.authA, `アイコンの確認-${tag}`);
  assert.ok(await hasText(b.page, `アイコンの確認-${tag}`));
  const memberAvatar = (page, name) => page.locator(".members .member", { hasText: name }).locator('[data-testid="avatar"]');
  // B の画面では、A のアイコンを変える操作は出ない（人のアイコンは本人だけ）。自分と AI だけ押せる
  const editable = await b.page.locator('[data-testid="member-edit"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-pid")));
  assert.deepEqual(editable.sort(), [f.pB, f.pLava, f.pClaude].sort());
  // A: 自分のアイコンを写真に（横長の PNG → 真ん中の正方形 256px の JPEG）
  const pick = async (page, pid, png) => {
    await page.locator('[data-testid="toast"]').waitFor({ state: "detached", timeout: 8000 }); // 前の知らせが消えてから（同じ文の知らせを取り違えない）
    await page.locator(`[data-testid="member-edit"][data-pid="${pid}"]`).click();
    await page.locator('[data-testid="avatar-menu"]').waitFor();
    const chooser = page.waitForEvent("filechooser");
    await page.locator('[data-testid="avatar-pick"]').click();
    await (await chooser).setFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
    await page.locator('[data-testid="toast"]', { hasText: "アイコンを変えました" }).waitFor({ timeout: 15000 });
  };
  await pick(a.page, f.pA, makePng(600, 400, [30, 140, 200]));
  const mine = await files(f.pA);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].metadata.mimetype, "image/jpeg");
  assert.ok(mine[0].metadata.size <= 256 * 1024);
  const bytes = sim.files.get(`avatars/${mine[0].name}`);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], "JPEG");
  assert.equal(bytes.includes(Buffer.from("Exif")), false, "付加情報（Exif）は残さない");
  const size = await a.page.evaluate(async (src) => { const i = new Image(); i.src = src; await i.decode(); return [i.naturalWidth, i.naturalHeight]; },
    await memberAvatar(a.page, "テストA").locator("img").getAttribute("src"));
  assert.deepEqual(size, [256, 256], "256px の正方形");
  // B の画面: 開き直さなくても、メンバー一覧と A の投稿の横のアイコンが写真になる
  await memberAvatar(b.page, "テストA").locator("img").waitFor({ timeout: 10000 });
  await b.page.locator(".row", { hasText: `アイコンの確認-${tag}` }).locator('[data-testid="avatar"] img').waitFor({ timeout: 10000 });
  // 差し替えると古い写真は置き場から消える（残るのは今の1枚だけ）
  await pick(a.page, f.pA, makePng(300, 500, [200, 60, 60]));
  const after = await files(f.pA);
  assert.equal(after.length, 1);
  assert.notEqual(after[0].name, mine[0].name);
  // A: AI（ラバちゃん）のアイコンも変えられ、B に出る
  await pick(a.page, f.pLava, makePng(64, 64, [40, 160, 80]));
  assert.equal((await files(f.pLava)).length, 1);
  await memberAvatar(b.page, "ラバちゃん").locator("img").waitFor({ timeout: 10000 });
  // 頭文字に戻す: 置き場は空になり、両方の画面で頭文字に戻る
  for (const [pid, name] of [[f.pA, "テストA"], [f.pLava, "ラバちゃん"]]) {
    await a.page.locator('[data-testid="toast"]').waitFor({ state: "detached", timeout: 8000 });
    await a.page.locator(`[data-testid="member-edit"][data-pid="${pid}"]`).click();
    await a.page.locator('[data-testid="avatar-reset"]').click();
    await a.page.locator('[data-testid="toast"]', { hasText: "頭文字のアイコンに戻しました" }).waitFor({ timeout: 15000 });
    assert.equal((await files(pid)).length, 0);
    await b.page.waitForFunction((n) => [...document.querySelectorAll(".members .member")].find((m) => m.textContent.includes(n))?.querySelector('[data-avatar="initial"]'), name, { timeout: 10000 });
  }
  // GIF は選べない（元の写真の検査）
  await a.page.locator('[data-testid="toast"]').waitFor({ state: "detached", timeout: 8000 });
  await a.page.locator(`[data-testid="member-edit"][data-pid="${f.pA}"]`).click();
  const chooser = a.page.waitForEvent("filechooser");
  await a.page.locator('[data-testid="avatar-pick"]').click();
  await (await chooser).setFiles({ name: "x.gif", mimeType: "image/gif", buffer: fakeGifHead() });
  await a.page.locator('[data-testid="toast"]', { hasText: "JPEG・PNG・WebP" }).waitFor({ timeout: 5000 });
  assert.equal((await files(f.pA)).length, 0);
});
