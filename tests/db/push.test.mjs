// 作業票 #17・PR B: 通知（Web Push）の DB の決まり（20261221000001_push_notifications.sql）。
// 疑似Supabase（素のPostgreSQL＋ホスト版と同じ既定権限）で確かめる。外への送信は行わない。
// pg_net（net.http_post）は、このテストが作る「記録するだけの偽物」で置き換えて、呼ばれ方だけを見る。
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
const EP = (n) => `https://push.example.test/send/${n}-${randomUUID()}`;
// 形だけ正しい架空の鍵（base64url。p256dh は 65 バイト＝87文字、auth は 16 バイト＝22文字）
const P256 = "B" + "A".repeat(86);
const AUTH = "A".repeat(22);

const svc = (sql, params = []) => asUser(db.setup, { role: "service_role" }, (c) => c.query(sql, params));
const as = (sub, sql, params = []) => asUser(db.setup, { sub }, (c) => c.query(sql, params));
const anon = (sql, params = []) => asUser(db.setup, { role: "anon" }, (c) => c.query(sql, params));
const subscribe = (sub, endpoint, p256 = P256, auth = AUTH) => as(sub, "select public.push_subscribe($1,$2,$3) as r", [endpoint, p256, auth]).then((r) => r.rows[0].r);
const unsubscribe = (sub, endpoint) => as(sub, "select public.push_unsubscribe($1) as r", [endpoint]).then((r) => r.rows[0].r);
const send = (room, body, sub = f.authA) => as(sub, "select * from public.send_message($1,$2,$3,null)", [room, randomUUID(), body]).then((r) => r.rows[0]);
const stamp = (room, sub = f.authA) => as(sub, "select * from public.send_stamp($1,$2,'ok',null)", [room, randomUUID()]).then((r) => r.rows[0]);
const retract = (room, id, sub = f.authA) => as(sub, "select public.retract_message($1,$2)", [room, id]);
const claim = (limit = 50) => svc("select * from public.push_claim($1)", [limit]).then((r) => r.rows);
const finish = (ids, gone = []) => svc("select public.push_finish($1::bigint[], $2::uuid[])", [ids, gone]);
const subsOf = (pid) => db.setup.query("select * from public.push_subscriptions where participant_id=$1 order by created_at", [pid]).then((r) => r.rows);
const kicks = () => db.setup.query("select * from net.calls order by id").then((r) => r.rows);
/** 画像の投稿（ファイルの置き場の確認は images.test.mjs。ここでは投稿の行だけを直接作る） */
async function image(room, pid) {
  const seq = (await db.setup.query("update public.rooms set last_seq = last_seq + 1 where id=$1 returning last_seq", [room])).rows[0].last_seq;
  return (await db.setup.query(
    "insert into public.messages (room_id, sender_id, seq, kind, body, image_path, client_message_id) values ($1,$2,$3,'image','',$4,$5) returning *",
    [room, pid, seq, `${room}/${pid}/${randomUUID()}.png`, randomUUID()])).rows[0];
}
/** 届け先の一覧から、この投稿のぶんだけ（ほかのテストの投稿が混ざらないように） */
const rowsFor = (rows, messageId) => rows.filter((r) => r.message_id === messageId);

before(async () => {
  db = await createTestDb();
  f = await seedFixture(db);
  // 偽の pg_net: 呼ばれた引数を記録するだけ（本物の Supabase では拡張 pg_net が同じ名前で入る）
  await db.setup.query(`
    create schema net;
    create table net.calls (id bigserial primary key, url text, body jsonb, headers jsonb, timeout_milliseconds int);
    create function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
                                  headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000) returns bigint
    language sql as $$ insert into net.calls (url, body, headers, timeout_milliseconds) values (url, body, headers, timeout_milliseconds) returning id $$;
  `);
});
after(async () => { await db?.drop(); });
beforeEach(async () => {
  // 送信待ちを空にしてから始める（テストごとに数えやすく）
  await claim(50).then((rows) => finish([...new Set(rows.map((r) => r.outbox_id))]));
  await svc("select public.admin_set_push_hook(null, null)");
  await db.setup.query("truncate net.calls");
  await db.setup.query("truncate public.push_subscriptions");
});

// ======================================================================== 端末の登録
test("登録: ログイン中の有効な人だけ。同じ端末（endpoint）の登録は1つで、別の人がログインしたら付け替える", async () => {
  const ep = EP("a");
  assert.equal(await subscribe(f.authA, ep), true);
  assert.equal(await subscribe(f.authA, ep), true, "同じ端末の2回目は上書き（増えない）");
  assert.equal((await subsOf(f.pA)).length, 1);
  // 同じ端末で B がログインして通知をオンにしたら、A の登録ではなくなる（A 宛ての通知が B の端末に出ない）
  assert.equal(await subscribe(f.authB, ep), true);
  assert.equal((await subsOf(f.pA)).length, 0);
  assert.equal((await subsOf(f.pB)).length, 1);
  // 無効化済み・部屋の無い人・ログインしていない人は登録できない
  await assert.rejects(subscribe(f.authDisabled, EP("d")), /not an active member/);
  await assert.rejects(anon("select public.push_subscribe($1,$2,$3)", [EP("x"), P256, AUTH]), /permission denied/);
});

test("登録の形: https の endpoint・鍵の形と長さを確かめる（変な値は入れない）", async () => {
  await assert.rejects(subscribe(f.authA, "http://push.example.test/x"), /invalid subscription/);
  await assert.rejects(subscribe(f.authA, "https://" + "a".repeat(2100)), /invalid subscription/);
  await assert.rejects(subscribe(f.authA, EP("k"), "短い", AUTH), /invalid subscription/);
  await assert.rejects(subscribe(f.authA, EP("k"), P256, "!!"), /invalid subscription/);
  await assert.rejects(subscribe(f.authA, null), /invalid subscription/);
});

test("解除: 自分の端末の登録だけ消せる（ログアウトのとき）。他人の endpoint を渡しても消えない", async () => {
  const mine = EP("m"); const theirs = EP("t");
  await subscribe(f.authA, mine);
  await subscribe(f.authB, theirs);
  assert.equal(await unsubscribe(f.authA, theirs), false);
  assert.equal((await subsOf(f.pB)).length, 1);
  assert.equal(await unsubscribe(f.authA, mine), true);
  assert.equal((await subsOf(f.pA)).filter((s) => s.endpoint === mine).length, 0);
  assert.equal(await unsubscribe(f.authA, mine), false, "2回目は何もしない");
});

test("無効化: 人を無効化したら（admin_deactivate_member）、その人の端末の登録はすべて消える", async () => {
  const room = f.roomA;
  // 無効化の対象にする架空の人（ほかのテストに影響しないよう、ここで作る）
  const auth = randomUUID(); await db.setup.query("insert into auth.users (id) values ($1)", [auth]);
  const pid = randomUUID();
  await db.setup.query("insert into public.participants (id, kind, display_name, status, auth_user_id) values ($1,'human','無効化される人','active',$2)", [pid, auth]);
  await db.setup.query("insert into public.room_members (room_id, participant_id) values ($1,$2)", [room, pid]);
  await subscribe(auth, EP("1")); await subscribe(auth, EP("2"));
  assert.equal((await subsOf(pid)).length, 2);
  await svc("select public.admin_deactivate_member($1,'revoked')", [pid]);
  assert.equal((await subsOf(pid)).length, 0);
});

// ======================================================================== 何を、誰に知らせるか
test("知らせる相手: 同じ部屋の有効な人（自分以外）の端末だけ。無効化・退室・他の部屋の人には知らせない", async () => {
  const epA = EP("A"), epB = EP("B"), epOther = EP("O");
  await subscribe(f.authA, epA); await subscribe(f.authB, epB); await subscribe(f.authOtherRoom, epOther);
  const m = await send(f.roomA, "架空のこんにちは");
  const rows = rowsFor(await claim(), m.id);
  assert.deepEqual(rows.map((r) => r.endpoint), [epB], "送った本人（A）と他の部屋の人には知らせない");
  const r = rows[0];
  assert.deepEqual([r.sender_name, r.sender_kind, r.kind, r.body, r.room_id], ["テストA", "human", "text", "架空のこんにちは", f.roomA]);
  assert.deepEqual([r.p256dh, r.auth], [P256, AUTH]);
  // 2回目の取り出しでは同じものを渡さない
  assert.equal(rowsFor(await claim(), m.id).length, 0);
});

test("AI の投稿も知らせる。画像・スタンプは種類だけ（本文は渡さない）。長い本文は先頭だけ", async () => {
  const epA = EP("A2"), epB = EP("B2");
  await subscribe(f.authA, epA); await subscribe(f.authB, epB);
  const seq = (await db.setup.query("update public.rooms set last_seq = last_seq + 1 where id=$1 returning last_seq", [f.roomA])).rows[0].last_seq;
  await db.setup.query("select set_config('minna.agent_replying', $1, false)", [f.pClaude]);
  const ai = (await db.setup.query("insert into public.messages (room_id, sender_id, seq, kind, body, client_message_id) values ($1,$2,$3,'text','AI の架空の返信',$4) returning *", [f.roomA, f.pClaude, seq, randomUUID()])).rows[0];
  await db.setup.query("select set_config('minna.agent_replying', '', false)");
  const st = await stamp(f.roomA, f.authB);
  const im = await image(f.roomA, f.pB);
  const long = await send(f.roomA, "あ".repeat(500), f.authB);
  const rows = await claim();
  assert.deepEqual(rowsFor(rows, ai.id).map((r) => [r.endpoint, r.sender_name, r.sender_kind]).sort(), [[epA, "Claude", "agent"], [epB, "Claude", "agent"]].sort());
  assert.deepEqual(rowsFor(rows, st.id).map((r) => [r.endpoint, r.kind, r.body]), [[epA, "stamp", ""]]);
  assert.deepEqual(rowsFor(rows, im.id).map((r) => [r.endpoint, r.kind, r.body]), [[epA, "image", ""]]);
  assert.equal(rowsFor(rows, long.id)[0].body.length, 120, "本文は 120 文字まで（残りは渡さない）");
});

test("知らせないもの: 取り消し・既読は知らせない。送る前に取り消された投稿も知らせない", async () => {
  await subscribe(f.authB, EP("B3"));
  const m = await send(f.roomA, "すぐ取り消す架空の投稿");
  await retract(f.roomA, m.id);
  await as(f.authB, "select public.mark_read($1,$2)", [f.roomA, m.seq]);
  const rows = await claim();
  assert.equal(rowsFor(rows, m.id).length, 0, "送る前に取り消された");
  assert.equal(rows.length, 0, "取り消し・既読では、新しい知らせを作らない");
});

test("端末の無い人だけの部屋でも投稿は止まらない。届かなくなった端末（410 等）は、結果の記録で消す", async () => {
  const gone = EP("gone"), ok = EP("ok");
  await subscribe(f.authB, gone); await subscribe(f.authB, ok);
  const m = await send(f.roomA, "架空の投稿（端末の掃除）");
  const rows = rowsFor(await claim(), m.id);
  assert.equal(rows.length, 2);
  const goneId = rows.find((r) => r.endpoint === gone).subscription_id;
  await finish([rows[0].outbox_id], [goneId]);
  assert.deepEqual((await subsOf(f.pB)).map((s) => s.endpoint).filter((e) => e === gone || e === ok), [ok]);
});

test("途中で止まった送信は、少し待ってからもう一度取り出せる（3回まで）。終わった送信は取り出さない", async () => {
  await subscribe(f.authB, EP("retry"));
  const m = await send(f.roomA, "架空の投稿（やり直し）");
  const first = rowsFor(await claim(), m.id);
  assert.equal(first.length, 1);
  assert.equal(rowsFor(await claim(), m.id).length, 0, "すぐには取り出さない");
  for (let i = 2; i <= 3; i++) {
    await db.setup.query("update public.push_outbox set claimed_at = now() - interval '3 minutes' where message_id=$1", [m.id]);
    assert.equal(rowsFor(await claim(), m.id).length, 1, `${i}回目`);
  }
  await db.setup.query("update public.push_outbox set claimed_at = now() - interval '3 minutes' where message_id=$1", [m.id]);
  assert.equal(rowsFor(await claim(), m.id).length, 0, "3回でやめる");
});

// ======================================================================== 起こす（pg_net）
test("起こす: 送り先が設定されていれば、投稿のたびに pg_net で知らせの入口を呼ぶ（合言葉つき）。設定が無ければ呼ばない", async () => {
  await send(f.roomA, "設定なしの架空の投稿");
  assert.equal((await kicks()).length, 0);
  await svc("select public.admin_set_push_hook($1,$2)", ["https://app.example.test/api/push/hook", "s".repeat(40)]);
  await send(f.roomA, "設定ありの架空の投稿");
  const k = await kicks();
  assert.equal(k.length, 1);
  assert.equal(k[0].url, "https://app.example.test/api/push/hook");
  assert.equal(k[0].headers["x-minna-push-secret"], "s".repeat(40));
  assert.equal(JSON.stringify(k[0].body).includes("架空"), false, "本文は送らない（入口が DB から取り出す）");
  // 取り消しでは呼ばない
  await retract(f.roomA, (await send(f.roomA, "取り消す架空の投稿")).id);
  assert.equal((await kicks()).length, 2);
});

test("起こす: pg_net が無い・失敗しても、投稿は止まらない", async () => {
  await svc("select public.admin_set_push_hook($1,$2)", ["https://app.example.test/api/push/hook", "s".repeat(40)]);
  await db.setup.query("alter function net.http_post(text,jsonb,jsonb,jsonb,int) rename to http_post_saved");
  try {
    const m = await send(f.roomA, "pg_net なしの架空の投稿");
    assert.ok(m.id);
  } finally { await db.setup.query("alter function net.http_post_saved(text,jsonb,jsonb,jsonb,int) rename to http_post"); }
  await db.setup.query("create or replace function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000) returns bigint language plpgsql as $$ begin raise exception 'boom'; end $$");
  try {
    const m = await send(f.roomA, "pg_net が失敗する架空の投稿");
    assert.ok(m.id);
  } finally {
    await db.setup.query("create or replace function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb, headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000) returns bigint language sql as $$ insert into net.calls (url, body, headers, timeout_milliseconds) values (url, body, headers, timeout_milliseconds) returning id $$");
  }
});

test("送り先の設定: https だけ。合言葉は 32 文字以上。null で止める", async () => {
  await assert.rejects(svc("select public.admin_set_push_hook($1,$2)", ["http://app.example.test/api/push/hook", "s".repeat(40)]), /hook url must be https/);
  await assert.rejects(svc("select public.admin_set_push_hook($1,$2)", ["https://app.example.test/api/push/hook", "short"]), /secret/);
  await svc("select public.admin_set_push_hook(null, null)");
  await send(f.roomA, "止めた後の架空の投稿");
  assert.equal((await kicks()).length, 0);
});

// ======================================================================== 権限
test("権限: 人は登録・解除だけ。表は誰も直接読めない。取り出し・結果・設定は管理用キーだけ。anon は何もできない", async () => {
  for (const t of ["push_subscriptions", "push_outbox", "push_hook"]) {
    for (const [who, run] of [["anon", (s) => anon(s)], ["人", (s) => as(f.authA, s)], ["管理用キー", (s) => svc(s)]]) {
      await assert.rejects(run(`select * from public.${t} limit 1`), /permission denied/, `${who} が ${t} を読めてしまう`);
    }
  }
  for (const [fn, args] of [["push_claim(1)", []], ["push_finish('{}'::bigint[], '{}'::uuid[])", []], ["admin_set_push_hook(null, null)", []], ["push_kick()", []]]) {
    await assert.rejects(as(f.authA, `select public.${fn}`, args), /permission denied/, `人が ${fn} を呼べてしまう`);
    await assert.rejects(anon(`select public.${fn}`, args), /permission denied/, `anon が ${fn} を呼べてしまう`);
  }
  await assert.rejects(svc("select public.push_kick()"), /permission denied/, "起こすのは DB の中（投稿・定期実行）だけ");
  await assert.rejects(anon("select public.push_unsubscribe($1)", [EP("z")]), /permission denied/);
});
