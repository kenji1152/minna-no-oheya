import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser, seedFixture } from "./harness.mjs";

let db, f;
before(async () => { db = await createTestDb(); f = await seedFixture(db); });
after(async () => { await db?.drop(); });

const send = (client, sub, room, cmid, body, reply = null) =>
  asUser(client, { sub }, (c) => c.query("select * from public.send_message($1,$2,$3,$4)", [room, cmid, body, reply]).then((r) => r.rows[0]));
const denied = (p, re = /permission denied|row-level security|not a member|must be|violates|append-only|sender/i) => assert.rejects(p, re);

// ======================= §11.1 同時再送 =======================
test("11.1 同じclient_message_idを同時に8回送っても保存は1件、全応答のid・seqが同一", async () => {
  const cmid = randomUUID();
  const clients = await Promise.all(Array.from({ length: 8 }, () => db.connect()));
  try {
    const rows = await Promise.all(clients.map((c) => send(c, f.authA, f.roomA, cmid, "同時再送テスト")));
    assert.equal(rows.length, 8, "どの呼び出しも失敗せず返る");
    assert.equal(new Set(rows.map((r) => r.id)).size, 1, "全応答のidが同一");
    assert.equal(new Set(rows.map((r) => r.seq)).size, 1, "全応答のseqが同一");
    const { rows: saved } = await db.setup.query("select id, seq from public.messages where room_id=$1 and client_message_id=$2", [f.roomA, cmid]);
    assert.equal(saved.length, 1, "messagesの該当行は1件");
    assert.equal(saved[0].id, rows[0].id);
    const { rows: ev } = await db.setup.query("select topic from realtime.messages where payload->>'id'=$1 order by topic", [rows[0].id]);
    assert.deepEqual(ev.map((e) => e.topic).sort(), [`member:${f.pA}`, `member:${f.pB}`].sort(), "通知（疑似Broadcast）は有効な2人の宛先に1回ずつだけ");
  } finally { await Promise.all(clients.map((c) => c.end())); }
});

test("11.1 並行送信（2人×別ID×同時）でseqに欠番・重複がなく、再送が混ざっても1行ずつ", async () => {
  const before = (await db.setup.query("select last_seq from public.rooms where id=$1", [f.roomA])).rows[0].last_seq;
  const plan = [];
  for (let i = 0; i < 12; i++) plan.push({ who: i % 2 ? f.authB : f.authA, cmid: randomUUID(), body: `並行${i}` });
  const calls = [...plan, ...plan, ...plan.slice(0, 6)]; // 全件を2回、先頭6件は3回送る
  const clients = await Promise.all(calls.map(() => db.connect()));
  try {
    const rows = await Promise.all(calls.map((c, i) => send(clients[i], c.who, f.roomA, c.cmid, c.body)));
    const byCmid = new Map();
    rows.forEach((r) => { const s = byCmid.get(r.client_message_id) ?? new Set(); s.add(`${r.id}/${r.seq}`); byCmid.set(r.client_message_id, s); });
    for (const [, s] of byCmid) assert.equal(s.size, 1, "同じ送信IDの応答はすべて同じid/seq");
    const { rows: all } = await db.setup.query("select seq from public.messages where room_id=$1 order by seq", [f.roomA]);
    const seqs = all.map((r) => Number(r.seq));
    assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, i) => i + 1), "seqは1から欠番・重複なし");
    assert.equal(seqs.length - Number(before), 12, "新規保存はちょうど12件");
    const last = (await db.setup.query("select last_seq from public.rooms where id=$1", [f.roomA])).rows[0].last_seq;
    assert.equal(Number(last), seqs.length, "カウンタと最大seqが一致");
  } finally { await Promise.all(clients.map((c) => c.end())); }
});

test("11.1 ネットワーク切断後の再送（別接続・別トランザクション）も同じ行を返す", async () => {
  const cmid = randomUUID();
  const c1 = await db.connect(); const c2 = await db.connect();
  try {
    const first = await send(c1, f.authA, f.roomA, cmid, "切断前");
    await c1.end();
    const again = await send(c2, f.authA, f.roomA, cmid, "切断前");
    assert.equal(again.id, first.id); assert.equal(again.seq, first.seq);
  } finally { await c2.end(); }
});

test("同じclient_message_idでも送信者が違えば別の投稿（送信者ごとに一意）", async () => {
  const cmid = randomUUID();
  const a = await send(db.setup, f.authA, f.roomA, cmid, "A");
  const b = await send(db.setup, f.authB, f.roomA, cmid, "B");
  assert.notEqual(a.id, b.id);
  assert.equal(b.sender_id, f.pB);
});

test("対照実験: ロックも重複確認もない素朴な送信関数では、同じ並行テストが失敗する（テストが弱くない証拠）", async () => {
  await db.setup.query(`
    create function public.naive_send(p_room uuid, p_cmid uuid, p_body text) returns public.messages
    language plpgsql security definer set search_path = '' as $$
    declare v bigint; r public.messages;
    begin
      select coalesce(max(seq),0)+1 into v from public.messages where room_id=p_room;
      perform pg_sleep(0.2);
      insert into public.messages (room_id, sender_id, seq, body, client_message_id)
        values (p_room, public.current_participant_id(), v, p_body, p_cmid) returning * into r;
      return r;
    end $$;
    grant execute on function public.naive_send(uuid,uuid,text) to authenticated;`);
  // 他のテストを汚さないよう、対照実験専用の部屋を使う
  const ctrlRoom = randomUUID();
  await db.setup.query("insert into public.rooms (id, name) values ($1, '対照実験用')", [ctrlRoom]);
  await db.setup.query("insert into public.room_members (room_id, participant_id) values ($1,$2)", [ctrlRoom, f.pA]);
  const cmid = randomUUID();
  const clients = await Promise.all(Array.from({ length: 4 }, () => db.connect()));
  try {
    const results = await Promise.allSettled(clients.map((c) =>
      asUser(c, { sub: f.authA }, (x) => x.query("select * from public.naive_send($1,$2,$3)", [ctrlRoom, cmid, "naive"]).then((r) => r.rows[0]))));
    const ok = results.filter((r) => r.status === "fulfilled").length;
    assert.ok(ok < 4, `素朴な実装では全員成功しない（成功=${ok}/4、残りは制約違反）`);
  } finally { await Promise.all(clients.map((c) => c.end())); await db.setup.query("drop function public.naive_send(uuid,uuid,text)"); }
});

// ======================= §4.5 アクセス拒否 =======================
test("正常系: 有効メンバーA・Bは送信でき、sender_idはログインから確定する", async () => {
  const r = await send(db.setup, f.authA, f.roomA, randomUUID(), "こんにちは\nはじめまして　🙂");
  assert.equal(r.sender_id, f.pA);
  assert.equal(r.body, "こんにちは\nはじめまして　🙂");
  const seen = await asUser(db.setup, { sub: f.authB }, (c) => c.query("select count(*)::int n from public.messages where room_id=$1", [f.roomA]).then((x) => x.rows[0].n));
  assert.ok(seen > 0, "Bは履歴を読める");
});

test("ログインなし（anon）: 履歴・部屋・参加者の読み取り、送信が拒否される", async () => {
  await denied(asUser(db.setup, { role: "anon" }, (c) => c.query("select * from public.messages")));
  await denied(asUser(db.setup, { role: "anon" }, (c) => c.query("select * from public.rooms")));
  await denied(asUser(db.setup, { role: "anon" }, (c) => c.query("select * from public.participants")));
  await denied(asUser(db.setup, { role: "anon" }, (c) => c.query("select * from public.send_message($1,$2,'x')", [f.roomA, randomUUID()])));
});

test("ログイン済みだが部屋の非メンバー/無効/退会/失効/別部屋: 読み取り0件・送信拒否", async () => {
  for (const key of ["authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"]) {
    const n = await asUser(db.setup, { sub: f[key] }, (c) => c.query("select count(*)::int n from public.messages where room_id=$1", [f.roomA]).then((x) => x.rows[0].n));
    assert.equal(n, 0, `${key}: 履歴は見えない`);
    const members = await asUser(db.setup, { sub: f[key] }, (c) => c.query("select count(*)::int n from public.room_members where room_id=$1", [f.roomA]).then((x) => x.rows[0].n));
    assert.equal(members, 0, `${key}: メンバー一覧も見えない`);
    await denied(send(db.setup, f[key], f.roomA, randomUUID(), "侵入"), /not a member/);
  }
});

test("認証はあるがサインアップで増えた他人（participantsに行がない）: 何も見えず送れない", async () => {
  const stranger = randomUUID();
  await db.setup.query("insert into auth.users (id) values ($1)", [stranger]);
  const n = await asUser(db.setup, { sub: stranger }, (c) => c.query("select (select count(*) from public.messages)::int m, (select count(*) from public.participants)::int p, (select count(*) from public.rooms)::int r").then((x) => x.rows[0]));
  assert.deepEqual(n, { m: 0, p: 0, r: 0 });
  await denied(send(db.setup, stranger, f.roomA, randomUUID(), "x"), /not a member/);
});

test("DB直アクセス: メンバーでも messages/rooms/room_members/participants への直接 INSERT/UPDATE/DELETE は拒否", async () => {
  const as = (sql, args = []) => asUser(db.setup, { sub: f.authA }, (c) => c.query(sql, args));
  await denied(as("insert into public.messages (room_id, sender_id, seq, body, client_message_id) values ($1,$2,9999,'直接',$3)", [f.roomA, f.pA, randomUUID()]));
  await denied(as("update public.messages set body='改ざん'"));
  await denied(as("delete from public.messages"));
  await denied(as("update public.rooms set last_seq = 0"));
  await denied(as("insert into public.room_members (room_id, participant_id) values ($1,$2)", [f.roomA, f.pC]));
  await denied(as("update public.participants set status='disabled'"));
  await denied(as("update public.room_members set state='active'"));
});

test("sender_idを偽れない: 関数にsender引数が無く、他人名義で送る手段がない", async () => {
  const { rows } = await db.setup.query("select pg_get_function_arguments('public.send_message(uuid,uuid,text,uuid)'::regprocedure) a");
  assert.ok(!/sender/i.test(rows[0].a), rows[0].a);
  const r = await send(db.setup, f.authA, f.roomA, randomUUID(), "なりすまし不可");
  assert.equal(r.sender_id, f.pA);
});

test("AI（agent）は送信者になれない（ログイン不可＋DB制約）", async () => {
  await assert.rejects(db.setup.query("insert into public.messages (room_id, sender_id, seq, body, client_message_id) values ($1,$2,99998,'AIの投稿',$3)", [f.roomA, f.pLava, randomUUID()]), /human participant/);
  await assert.rejects(db.setup.query("insert into public.participants (kind, display_name, status, auth_user_id) values ('agent','偽AI','unconnected',$1)", [f.authC]), /participants_kind_status/);
});

test("メッセージは追記のみ（スーパーユーザーでも UPDATE/DELETE はトリガーで拒否）", async () => {
  await assert.rejects(db.setup.query("update public.messages set body='x'"), /append-only/);
  await assert.rejects(db.setup.query("delete from public.messages"), /append-only/);
});

test("返信先は同じ部屋のみ（他の部屋の投稿へのreply_toは拒否）", async () => {
  // 部屋Bに投稿を1件（管理者権限で用意）
  const other = await send(db.setup, f.authOtherRoom, f.roomB, randomUUID(), "別部屋の投稿");
  await assert.rejects(send(db.setup, f.authA, f.roomA, randomUUID(), "越境返信", other.id), /messages_reply_same_room|foreign key/);
  const mine = await send(db.setup, f.authA, f.roomA, randomUUID(), "返信元");
  const reply = await send(db.setup, f.authB, f.roomA, randomUUID(), "同じ部屋への返信", mine.id);
  assert.equal(reply.reply_to_id, mine.id);
});

test("本文: 空・空白のみ（全角含む）・2,001文字は拒否。2,000文字・改行・日本語は保存できる", async () => {
  for (const bad of ["", "   ", "\n\n", "　　", " \t\n　 ", "あ".repeat(2001)]) {
    await assert.rejects(send(db.setup, f.authA, f.roomA, randomUUID(), bad), /messages_body|check/i, JSON.stringify(bad.slice(0, 10)));
  }
  const long = "長".repeat(2000);
  const r = await send(db.setup, f.authA, f.roomA, randomUUID(), long);
  assert.equal(r.body.length, 2000);
  const nl = await send(db.setup, f.authA, f.roomA, randomUUID(), "一行目\n\n三行目\n  インデント");
  assert.equal(nl.body, "一行目\n\n三行目\n  インデント");
});

test("失敗した送信は欠番を作らない（拒否後もseqは連続）", async () => {
  const { rows } = await db.setup.query("select seq from public.messages where room_id=$1 order by seq", [f.roomA]);
  rows.forEach((r, i) => assert.equal(Number(r.seq), i + 1));
  assert.equal(Number((await db.setup.query("select last_seq from public.rooms where id=$1", [f.roomA])).rows[0].last_seq), rows.length);
});

test("関数・ヘルパーの実行権限: anonはsend_messageを呼べず、内部関数は誰も直接呼べない", async () => {
  const exec = async (role, sig) => (await db.setup.query("select has_function_privilege($1, $2::regprocedure, 'execute') ok", [role, sig])).rows[0].ok;
  assert.equal(await exec("anon", "public.send_message(uuid,uuid,text,uuid)"), false);
  assert.equal(await exec("authenticated", "public.send_message(uuid,uuid,text,uuid)"), true);
  assert.equal(await exec("anon", "public.is_active_human_member(uuid)"), false);
  assert.equal(await exec("anon", "public.can_subscribe_member_topic(text)"), false);
  assert.equal(await exec("authenticated", "public.notify_message_created()"), false);
  assert.equal(await exec("authenticated", "public.current_participant_id()"), false);
});

test("プロフィール: メンバーはname/avatar/statusを読めるが、auth_user_idは読めない。AIは「未接続」。whoamiは自分だけ", async () => {
  const rows = await asUser(db.setup, { sub: f.authA }, (c) => c.query("select id, kind, display_name, status from public.participants order by display_name").then((x) => x.rows));
  const ids = rows.map((r) => r.id);
  for (const id of [f.pA, f.pB, f.pLava, f.pClaude]) assert.ok(ids.includes(id));
  assert.ok(!ids.includes(f.pC) && !ids.includes(f.pOther), "部屋に居ない他人のプロフィールは見えない");
  assert.deepEqual(rows.filter((r) => r.kind === "agent").map((r) => r.status), ["unconnected", "unconnected"]);
  await denied(asUser(db.setup, { sub: f.authA }, (c) => c.query("select auth_user_id from public.participants")));
  await denied(asUser(db.setup, { sub: f.authA }, (c) => c.query("select * from public.participants")));
  assert.equal(await asUser(db.setup, { sub: f.authA }, (c) => c.query("select public.whoami() w").then((x) => x.rows[0].w)), f.pA);
  assert.equal(await asUser(db.setup, { sub: f.authC }, (c) => c.query("select public.whoami() w").then((x) => x.rows[0].w)), f.pC, "Cは自分の行を持つが部屋には入っていない");
  assert.equal(await asUser(db.setup, { sub: f.authDisabled }, (c) => c.query("select public.whoami() w").then((x) => x.rows[0].w)), null, "無効化済みはnull");
  await denied(asUser(db.setup, { role: "anon" }, (c) => c.query("select public.whoami()")));
});

test("全テーブルでRLSが有効", async () => {
  const { rows } = await db.setup.query("select relname, relrowsecurity from pg_class where relnamespace='public'::regnamespace and relkind='r'");
  assert.deepEqual(rows.map((r) => r.relname).sort(), ["access_audit", "agent_connections", "agent_events", "agent_jobs", "agent_limits", "agent_room_settings", "board_notes", "image_purge_queue", "invitations", "messages", "participant_avatars", "participants", "push_hook", "push_outbox", "push_subscriptions", "room_members", "room_read_state", "rooms"]);
  for (const r of rows) assert.equal(r.relrowsecurity, true, r.relname);
});

// ======================= §4.4 / §12.7 Realtime（疑似） =======================
test("Realtime購読ポリシー（疑似）: 自分の宛先 member:<自分のID> だけを購読できる。旧 room:<部屋> は誰も購読できない", async () => {
  const visible = (sub, topic, role = "authenticated") => asUser(db.setup, { sub, role, topic }, (c) =>
    c.query("select count(*)::int n from realtime.messages where topic = realtime.topic()").then((x) => x.rows[0].n));
  await send(db.setup, f.authA, f.roomA, randomUUID(), "宛先テスト");
  assert.ok(await visible(f.authA, `member:${f.pA}`) > 0, "Aは自分の宛先を購読できる");
  assert.ok(await visible(f.authB, `member:${f.pB}`) > 0, "Bは自分の宛先を購読できる");
  assert.equal(await visible(f.authA, `member:${f.pB}`), 0, "Aは他人（B）の宛先を購読できない");
  assert.equal(await visible(f.authB, `member:${f.pA}`), 0, "Bは他人（A）の宛先を購読できない");
  for (const k of ["authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"]) {
    assert.equal(await visible(f[k], `member:${f.pA}`), 0, `${k}はAの宛先を購読できない`);
  }
  assert.equal(await visible(f.authA, `room:${f.roomA}`), 0, "旧方式の部屋トピックは誰も購読できない（共有トピックの認可キャッシュに頼らない）");
  assert.equal(await visible(f.authA, "member:not-a-uuid"), 0, "不正なトピックは拒否");
  assert.equal(await visible(f.authA, ""), 0, "トピックなしは拒否");
  await denied(visible(null, `member:${f.pA}`, "anon"));
});

test("Realtime: クライアントからのBroadcast送信（INSERT）は許可されない。通知にmessage本文は含まれない", async () => {
  await denied(asUser(db.setup, { sub: f.authA, topic: `member:${f.pA}` }, (c) =>
    c.query("insert into realtime.messages (topic, extension, event, payload, private) values ($1,'broadcast','message_created','{}',true)", [`member:${f.pA}`])));
  const { rows } = await db.setup.query("select payload, topic, private from realtime.messages");
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r.payload).sort(), ["id", "room_id", "seq"], "通知は部屋ID・投稿ID・seqだけ");
    assert.equal(r.private, true);
    assert.match(r.topic, /^member:/);
  }
});
