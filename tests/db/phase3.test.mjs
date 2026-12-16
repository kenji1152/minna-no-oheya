// フェーズ3（既読・返信・送信取消・スタンプ）のDB検査。docs/design.md §13。
// 疑似Supabase（素のPostgreSQL＋RLS＋ロール切替）上の検査。本物のAuth/Realtimeの通信は含まない（それは test:real）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";
import { STAMP_KEYS } from "../../lib/stamps.ts";

let db, f;
before(async () => { db = await createTestDb(); f = await seedFixture(db); });
after(async () => { await db?.drop(); });

const rpc = (sub, sql, args = [], role = "authenticated") => asUser(db.setup, { sub, role }, (c) => c.query(sql, args).then((r) => r.rows));
const text = (sub, room, body, reply = null) => rpc(sub, "select * from public.send_message($1,$2,$3,$4)", [room, randomUUID(), body, reply]).then((r) => r[0]);
const stamp = (sub, room, key, reply = null) => rpc(sub, "select * from public.send_stamp($1,$2,$3,$4)", [room, randomUUID(), key, reply]).then((r) => r[0]);
const retract = (sub, room, id) => rpc(sub, "select * from public.retract_message($1,$2)", [room, id]).then((r) => r[0]);
const markRead = (sub, room, seq) => rpc(sub, "select public.mark_read($1,$2) s", [room, seq]).then((r) => Number(r[0].s));
const readStates = (sub, room) => rpc(sub, "select participant_id, last_read_seq::int s from public.room_read_state where room_id=$1 order by participant_id", [room]);
const denied = (p, re = /permission denied|row-level security|not a member|only the sender|violates|append-only|not found/i) => assert.rejects(p, re);
// 無効・退会・失効・他人・別部屋（フェーズ1・2と同じ「入れない人」の一覧）
const OUTSIDERS = ["authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"];

// ================================================================ スタンプ
test("スタンプ: 内蔵の一覧と同じ名前だけ送れる。種類は stamp。ほかの名前・空・本文っぽい文字列は拒否", async () => {
  for (const k of STAMP_KEYS) {
    const r = await stamp(f.authA, f.roomA, k);
    assert.equal(r.kind, "stamp"); assert.equal(r.body, k); assert.equal(r.sender_id, f.pA);
  }
  for (const bad of ["", "unknown", "OK", "ok ", "👍", "ok\nok", "x".repeat(2000)]) {
    await assert.rejects(stamp(f.authA, f.roomA, bad), /messages_content_valid|check/i, JSON.stringify(bad.slice(0, 10)));
  }
  // 本文として送れば、スタンプ名と同じ文字でもただの本文（kind=text）
  const t = await text(f.authA, f.roomA, "ok");
  assert.equal(t.kind, "text");
});

test("スタンプ: 同じclient_message_idの再送は同じ行（二重にならない）。返信先を付けられる", async () => {
  const cmid = randomUUID();
  const a = await rpc(f.authA, "select * from public.send_stamp($1,$2,'love')", [f.roomA, cmid]).then((r) => r[0]);
  const b = await rpc(f.authA, "select * from public.send_stamp($1,$2,'love')", [f.roomA, cmid]).then((r) => r[0]);
  assert.equal(a.id, b.id); assert.equal(a.seq, b.seq);
  const orig = await text(f.authB, f.roomA, "返信元");
  const r = await stamp(f.authA, f.roomA, "thanks", orig.id);
  assert.equal(r.reply_to_id, orig.id);
});

test("スタンプ: anon・非メンバー・無効・退会・失効・別部屋は送れない", async () => {
  await denied(rpc(null, "select * from public.send_stamp($1,$2,'ok')", [f.roomA, randomUUID()], "anon"));
  for (const k of OUTSIDERS) await denied(stamp(f[k], f.roomA, "ok"), /not a member/);
});

// ================================================================ 返信（引用）
test("返信: 同じ部屋の投稿にだけ付けられる（別の部屋・存在しないIDは拒否）。引用は本文のコピーを持たない", async () => {
  const other = await text(f.authOtherRoom, f.roomB, "別部屋の投稿");
  await assert.rejects(text(f.authA, f.roomA, "越境", other.id), /messages_reply_same_room|foreign key/);
  await assert.rejects(text(f.authA, f.roomA, "存在しない", randomUUID()), /messages_reply_same_room|foreign key/);
  const cols = (await db.setup.query("select column_name from information_schema.columns where table_schema='public' and table_name='messages'")).rows.map((r) => r.column_name);
  assert.ok(!cols.some((c) => /quote|snapshot|reply_body|reply_text/.test(c)), "引用の本文を別の列に写していない: " + cols.join(","));
});

// ================================================================ 送信取消
test("取消: 自分の投稿を取り消すと、本文が空になり deleted_at が入る。順番・送信者・時刻は残り、欠番にならない", async () => {
  const m = await text(f.authA, f.roomA, "取り消す本文：秘密のメモ");
  const next = await text(f.authB, f.roomA, "次の投稿");
  const r = await retract(f.authA, f.roomA, m.id);
  assert.equal(r.body, ""); assert.ok(r.deleted_at);
  assert.equal(r.seq, m.seq); assert.equal(r.sender_id, f.pA); assert.equal(new Date(r.created_at).getTime(), new Date(m.created_at).getTime());
  // DBの生の行にも本文が無い（権限なしで直接見ても）
  const raw = (await db.setup.query("select body, kind, deleted_at from public.messages where id=$1", [m.id])).rows[0];
  assert.equal(raw.body, ""); assert.ok(raw.deleted_at);
  const dump = (await db.setup.query("select m::text t from public.messages m where id=$1", [m.id])).rows[0].t;
  assert.ok(!dump.includes("秘密のメモ"), "行の全文のどこにも本文が残らない");
  // 相手の画面（RLS付きの取得）でも空
  const seen = await rpc(f.authB, "select body, deleted_at from public.messages where id=$1", [m.id]);
  assert.equal(seen[0].body, ""); assert.ok(seen[0].deleted_at);
  assert.equal(Number(next.seq), Number(m.seq) + 1, "後ろの投稿の順番は変わらない");
  const seqs = (await db.setup.query("select seq::int s from public.messages where room_id=$1 order by seq", [f.roomA])).rows.map((x) => x.s);
  seqs.forEach((s, i) => assert.equal(s, i + 1));
});

test("取消: 2回目は何もせず同じ行（二重タップ・再送に安全）。取り消した投稿は元に戻せない・直接のUPDATE/DELETEも拒否", async () => {
  const m = await text(f.authA, f.roomA, "二重取消");
  const a = await retract(f.authA, f.roomA, m.id);
  const b = await retract(f.authA, f.roomA, m.id);
  assert.equal(a.deleted_at.getTime(), b.deleted_at.getTime(), "取消時刻は最初のまま");
  await assert.rejects(db.setup.query("update public.messages set deleted_at=null, body='復活' where id=$1", [m.id]), /append-only/);
  await assert.rejects(db.setup.query("update public.messages set body='' , deleted_at=now() where id=$1", [(await text(f.authA, f.roomA, "直接更新")).id]), /append-only/, "関数を通さない取消もスーパーユーザーで拒否");
  await assert.rejects(db.setup.query("delete from public.messages where id=$1", [m.id]), /append-only/);
  for (const sql of ["update public.messages set deleted_at=now(), body=''", "delete from public.messages"]) {
    await denied(rpc(f.authA, sql));
  }
});

test("取消: 他人の投稿は取り消せない。送信者以外・非メンバー・anonは拒否。別の部屋のIDを渡しても見つからない", async () => {
  const m = await text(f.authA, f.roomA, "Aの投稿");
  await denied(retract(f.authB, f.roomA, m.id), /only the sender/);
  for (const k of OUTSIDERS) await denied(retract(f[k], f.roomA, m.id), /not a member/);
  await denied(rpc(null, "select * from public.retract_message($1,$2)", [f.roomA, m.id], "anon"));
  const b = await text(f.authOtherRoom, f.roomB, "別部屋");
  await denied(retract(f.authA, f.roomA, b.id), /not found/);          // 自分の部屋の名目で別部屋の投稿IDを渡す
  await denied(retract(f.authOtherRoom, f.roomA, b.id), /not a member/); // 別部屋の人が、Aの部屋の名目で
  const still = (await db.setup.query("select body, deleted_at from public.messages where id=$1", [m.id])).rows[0];
  assert.equal(still.body, "Aの投稿"); assert.equal(still.deleted_at, null, "拒否された取消は何も変えない");
});

test("取消: 24時間以内だけ。24時間を過ぎた投稿は取り消せず、そのまま残る", async () => {
  const young = await text(f.authA, f.roomA, "23時間59分前");
  const old = await text(f.authA, f.roomA, "24時間と少し前");
  // 時刻だけを過去へずらす（テスト用に、トリガーを止められるスーパーユーザーで）
  await db.setup.query("begin");
  await db.setup.query("set local session_replication_role = replica");
  await db.setup.query("update public.messages set created_at = now() - interval '23 hours 59 minutes' where id=$1", [young.id]);
  await db.setup.query("update public.messages set created_at = now() - interval '24 hours 1 minute' where id=$1", [old.id]);
  await db.setup.query("commit");
  const ok = await retract(f.authA, f.roomA, young.id);
  assert.ok(ok.deleted_at, "23時間59分前は取り消せる");
  await denied(retract(f.authA, f.roomA, old.id), /24 hours/);
  assert.equal((await db.setup.query("select body from public.messages where id=$1", [old.id])).rows[0].body, "24時間と少し前");
});

test("取消: スタンプも取り消せる。取消後は引用してきた返信にも元の本文は残らない", async () => {
  const orig = await text(f.authA, f.roomA, "引用される本文：ひみつ");
  const rep = await text(f.authB, f.roomA, "返信です", orig.id);
  const st = await stamp(f.authA, f.roomA, "party");
  await retract(f.authA, f.roomA, orig.id);
  await retract(f.authA, f.roomA, st.id);
  const via = await rpc(f.authB, "select r.id, r.reply_to_id, o.body ob, o.deleted_at od from public.messages r join public.messages o on o.id = r.reply_to_id where r.id=$1", [rep.id]);
  assert.equal(via[0].ob, ""); assert.ok(via[0].od);
  const all = (await db.setup.query("select string_agg(m::text, '|') t from public.messages m where room_id=$1", [f.roomA])).rows[0].t;
  assert.ok(!all.includes("ひみつ"), "返信を含め、DBのどこにも取り消した本文が残らない");
  assert.equal((await db.setup.query("select kind from public.messages where id=$1", [st.id])).rows[0].kind, "stamp");
});

test("取消の通知: その時点で有効な2人の宛先にだけ message_changed が届く（本文なし）。無効・失効・退会の宛先には送られない", async () => {
  const m = await text(f.authA, f.roomA, "通知テスト");
  const before = (await db.setup.query("select coalesce(max(id),0) i from realtime.messages")).rows[0].i;
  await retract(f.authA, f.roomA, m.id);
  const ev = (await db.setup.query("select topic, event, payload from realtime.messages where id > $1 order by topic", [before])).rows;
  assert.deepEqual(ev.map((e) => e.topic).sort(), [`member:${f.pA}`, `member:${f.pB}`].sort());
  for (const e of ev) {
    assert.equal(e.event, "message_changed");
    assert.deepEqual(Object.keys(e.payload).sort(), ["id", "room_id", "seq"]);
    assert.ok(!JSON.stringify(e.payload).includes("通知テスト"));
  }
});

// ================================================================ 既読
test("既読: 自分の位置を進められる。戻らない・最新seqを超えない・進んだ位置を返す", async () => {
  const a = await text(f.authA, f.roomA, "既読テスト1");
  const b = await text(f.authA, f.roomA, "既読テスト2");
  assert.equal(await markRead(f.authB, f.roomA, a.seq), Number(a.seq));
  assert.equal(await markRead(f.authB, f.roomA, b.seq), Number(b.seq));
  assert.equal(await markRead(f.authB, f.roomA, a.seq), Number(b.seq), "戻そうとしても現在の位置のまま");
  const cap = (await db.setup.query("select last_seq::int s from public.rooms where id=$1", [f.roomA])).rows[0].s;
  assert.equal(await markRead(f.authB, f.roomA, 999999), cap, "未来のseqは部屋の最新までに丸める");
  await denied(markRead(f.authB, f.roomA, -1), /seq must be/);
  const st = await readStates(f.authA, f.roomA);
  assert.equal(st.find((r) => r.participant_id === f.pB).s, cap, "Aから、Bの既読位置が見える（既読表示の根拠）");
  assert.ok(!st.find((r) => r.participant_id === f.pA), "Aはまだ読んでいない（行なし）");
});

test("既読: 同時に何度呼んでも位置は最大値になり、行は1つだけ", async () => {
  const msgs = [];
  for (let i = 0; i < 3; i++) msgs.push(await text(f.authA, f.roomA, `同時既読${i}`));
  const clients = await Promise.all(msgs.concat(msgs).map(() => db.connect()));
  try {
    await Promise.all(msgs.concat(msgs).map((m, i) => asUser(clients[i], { sub: f.authA }, (c) => c.query("select public.mark_read($1,$2)", [f.roomA, m.seq]))));
  } finally { await Promise.all(clients.map((c) => c.end())); }
  const last = msgs[msgs.length - 1].seq;
  const rows = (await db.setup.query("select last_read_seq::int s from public.room_read_state where room_id=$1 and participant_id=$2", [f.roomA, f.pA])).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].s, Number(last));
});

test("既読の通知: 進んだときだけ、有効な2人の宛先に read_updated（本文なし）。進まない呼び出しは通知しない", async () => {
  const m = await text(f.authA, f.roomA, "既読通知");
  const before = (await db.setup.query("select coalesce(max(id),0) i from realtime.messages")).rows[0].i;
  await markRead(f.authB, f.roomA, m.seq);
  await markRead(f.authB, f.roomA, m.seq); // 進まない
  const ev = (await db.setup.query("select topic, event, payload from realtime.messages where id > $1 and event='read_updated' order by topic", [before])).rows;
  assert.equal(ev.length, 2, "2人の宛先に1回ずつ（2回目は通知なし）");
  assert.deepEqual(ev.map((e) => e.topic).sort(), [`member:${f.pA}`, `member:${f.pB}`].sort());
  assert.deepEqual(Object.keys(ev[0].payload).sort(), ["last_read_seq", "participant_id", "room_id"]);
});

test("既読: anon・非メンバー・無効・退会・失効・別部屋は、既読を書けず、既読の情報も0件", async () => {
  await markRead(f.authB, f.roomA, 1); // 行が存在する状態にしておく（0件が「行が無いから」ではない証拠）
  assert.ok((await readStates(f.authA, f.roomA)).length > 0);
  await denied(rpc(null, "select public.mark_read($1,1)", [f.roomA], "anon"));
  await denied(rpc(null, "select * from public.room_read_state", [], "anon"));
  for (const k of OUTSIDERS) {
    await denied(markRead(f[k], f.roomA, 1), /not a member/);
    assert.equal((await readStates(f[k], f.roomA)).length, 0, `${k}: 既読の情報が見えない`);
    assert.equal((await rpc(f[k], "select * from public.room_read_state")).length, 0, `${k}: 絞り込みなしでも0件`);
  }
  assert.equal((await db.setup.query("select count(*)::int n from public.room_read_state where participant_id = any($1)", [[f.pC, f.pDisabled, f.pLeft, f.pRevoked, f.pOther]])).rows[0].n, 0, "拒否された呼び出しは行を作らない");
});

test("既読: 直接のINSERT/UPDATE/DELETEは誰でも拒否（メンバーでも）。他人の位置を書き換えられない", async () => {
  for (const sql of [
    "insert into public.room_read_state (room_id, participant_id, last_read_seq) values ($1, $2, 1)",
    "update public.room_read_state set last_read_seq = 999",
    "delete from public.room_read_state",
  ]) await denied(rpc(f.authA, sql, sql.startsWith("insert") ? [f.roomA, f.pB] : []));
});

test("既読: メンバーが無効化された後は、その人は既読の情報を見られず、書けない（残った人の画面には履歴として残る）", async () => {
  const m = await text(f.authA, f.roomA, "無効化前");
  await markRead(f.authB, f.roomA, m.seq);
  await db.setup.query("select public.admin_deactivate_member($1)", [f.pB]);
  assert.equal((await readStates(f.authB, f.roomA)).length, 0, "無効化後のBは既読を見られない");
  await denied(markRead(f.authB, f.roomA, m.seq), /not a member/);
  assert.ok((await readStates(f.authA, f.roomA)).some((r) => r.participant_id === f.pB), "Aには、Bが読んだ事実が残って見える");
  const before = (await db.setup.query("select coalesce(max(id),0) i from realtime.messages")).rows[0].i;
  await markRead(f.authA, f.roomA, Number(m.seq) + 5); // A自身の既読 → Bの宛先には送られない
  const sent = (await db.setup.query("select topic from realtime.messages where id > $1", [before])).rows.map((r) => r.topic);
  assert.ok(!sent.includes(`member:${f.pB}`), "無効化後は通知の宛先からも外れる");
  await db.setup.query("select public.admin_reactivate_member($1,$2)", [f.pB, f.roomA]);
});

// ================================================================ 権限の棚卸し
test("フェーズ3の関数: anonは呼べない。内部の部品（post_message・notify_*）は誰も直接呼べない", async () => {
  const exec = async (role, sig) => (await db.setup.query("select has_function_privilege($1, $2::regprocedure, 'execute') ok", [role, sig])).rows[0].ok;
  for (const sig of ["public.send_stamp(uuid,uuid,text,uuid)", "public.retract_message(uuid,uuid)", "public.mark_read(uuid,bigint)", "public.send_message(uuid,uuid,text,uuid)", "public.send_image(uuid,uuid,text,uuid)", "public.confirm_image_purged(text)"]) {
    assert.equal(await exec("anon", sig), false, `${sig}: anon`);
    assert.equal(await exec("public", sig), false, `${sig}: public`);
    assert.equal(await exec("authenticated", sig), true, `${sig}: authenticated`);
  }
  for (const sig of ["public.post_message(uuid,uuid,text,text,uuid,text)", "public.notify_room_members(uuid,text,jsonb)", "public.notify_message_changed()"]) {
    for (const role of ["anon", "authenticated", "public"]) assert.equal(await exec(role, sig), false, `${sig}: ${role}`);
  }
  await denied(rpc(f.authA, "select public.post_message($1,$2,'text','直接',null,null)", [f.roomA, randomUUID()]));
  await denied(rpc(f.authA, "select public.notify_room_members($1,'x','{}')", [f.roomA]));
});

test("フェーズ3のテーブル: room_read_state はRLS有効。anon・PUBLICには何も付いていない。authenticatedはSELECTだけ", async () => {
  const rls = (await db.setup.query("select relrowsecurity r from pg_class where oid='public.room_read_state'::regclass")).rows[0].r;
  assert.equal(rls, true);
  const priv = async (role, p) => (await db.setup.query("select has_table_privilege($1,'public.room_read_state',$2) ok", [role, p])).rows[0].ok;
  for (const p of ["select", "insert", "update", "delete"]) assert.equal(await priv("anon", p), false, `anon ${p}`);
  assert.equal(await priv("authenticated", "select"), true);
  for (const p of ["insert", "update", "delete"]) assert.equal(await priv("authenticated", p), false, `authenticated ${p}`);
});

test("スタンプ名の一覧は、画面側（lib/stamps.ts）とDBの制約で同じ", async () => {
  const def = (await db.setup.query("select pg_get_constraintdef(oid) d from pg_constraint where conname='messages_content_valid'")).rows[0].d;
  const inDb = [...def.matchAll(/'([a-z]+)'::text/g)].map((m) => m[1]).filter((k) => !["text", "stamp", "image"].includes(k));
  assert.deepEqual([...inDb].sort(), [...STAMP_KEYS].sort());
});
