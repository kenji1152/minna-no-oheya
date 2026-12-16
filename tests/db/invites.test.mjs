// フェーズ2のDBテスト（疑似Supabase。本物のAuth/Realtimeの通信は含まない。それは tests/real/）。
// 招待 → 準備 → 有効化 → 無効化 の状態遷移、再処理の冪等性、失敗時の停止、通知の宛先、変更ログを本物のPostgreSQLで検査する。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestDb, asUser } from "./harness.mjs";

let db, room, otherRoom;
before(async () => {
  db = await createTestDb();
  room = randomUUID(); otherRoom = randomUUID();
  await db.setup.query("insert into public.rooms (id, name) values ($1,'部屋'),($2,'別の部屋')", [room, otherRoom]);
});
after(async () => { await db?.drop(); });

const svc = (fn, client = db.setup) => asUser(client, { role: "service_role" }, fn);
const rpc = (name, args, client = db.setup) => svc((c) => c.query(`select * from public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")})`, args).then((r) => r.rows[0]), client);
const denied = (p, re = /permission denied|row-level security|not a member|must be|violates|append-only|cannot|already|not created|expired|deactivate|invitation is|not found|no auth/i) => assert.rejects(p, re);

/** 認証ユーザーを用意（Supabase Auth側の管理者API相当。招待の印を app_metadata に持たせる）。 */
async function authUser(invitationId = null) {
  const id = randomUUID();
  await db.setup.query("insert into auth.users (id, raw_app_meta_data) values ($1, $2)", [id, invitationId ? { invitation_id: invitationId } : {}]);
  return id;
}
let n = 0;
const handle = () => `tester-${++n}-${randomUUID().slice(0, 4)}`;
async function prepare(opts = {}) {
  return rpc("admin_prepare_invitation", [opts.room ?? room, opts.handle ?? handle(), opts.name ?? "架空の人", "sun", opts.ttl ?? "7 days"]);
}
async function ready(opts = {}) {
  const inv = await prepare(opts);
  const au = await authUser(inv.id);
  const bound = await rpc("admin_bind_auth_user", [inv.id, au]);
  return { inv: bound, au };
}
async function active(opts = {}) {
  const r = await ready(opts);
  const inv = await rpc("admin_activate_invitation", [r.inv.id]);
  return { ...r, inv };
}

/** その認証ユーザーから見える状態: 履歴の件数・自分の参加者ID・送信できるか・自分の宛先が購読できるか */
async function view(au, pid, roomId = room) {
  const as = (fn) => asUser(db.setup, { sub: au, topic: `member:${pid}` }, fn);
  const msgs = await as((c) => c.query("select count(*)::int n from public.messages where room_id=$1", [roomId]).then((r) => r.rows[0].n));
  const who = await as((c) => c.query("select public.whoami() w").then((r) => r.rows[0].w));
  const sub = await as((c) => c.query("select count(*)::int n from realtime.messages where topic = realtime.topic()").then((r) => r.rows[0].n));
  let canSend = true;
  try { await as((c) => c.query("select * from public.send_message($1,$2,$3)", [roomId, randomUUID(), "試し"])); } catch { canSend = false; }
  return { msgs, who, sub, canSend };
}
const closed = (v, label) => { assert.equal(v.msgs, 0, `${label}: 履歴が見えない`); assert.equal(v.sub, 0, `${label}: 購読できない`); assert.equal(v.canSend, false, `${label}: 送れない`); };

// ---------------------------------------------------------------- 権限
test("管理関数はservice_roleだけ。anon/authenticatedは実行できず、招待・変更ログのテーブルも読めない", async () => {
  const fns = ["admin_audit(text,uuid,uuid,uuid)", "admin_prepare_invitation(uuid,text,text,text,interval)", "admin_bind_auth_user(uuid,uuid)", "admin_activate_invitation(uuid)",
    "admin_revoke_invitation(uuid)", "admin_expire_stale()", "admin_deactivate_member(uuid,text)", "admin_reactivate_member(uuid,uuid)", "admin_unbind_auth_user(uuid)"];
  for (const f of fns) {
    for (const role of ["anon", "authenticated"]) assert.equal((await db.setup.query("select has_function_privilege($1, $2::regprocedure, 'execute') ok", [role, `public.${f}`])).rows[0].ok, false, `${role} が ${f} を実行できてしまう`);
    assert.equal((await db.setup.query("select has_function_privilege('service_role', $1::regprocedure, 'execute') ok", [`public.${f}`])).rows[0].ok, true, f);
  }
  const { au, inv } = await active();
  for (const role of ["anon", "authenticated"]) {
    await denied(asUser(db.setup, { role, sub: au }, (c) => c.query("select * from public.invitations")));
    await denied(asUser(db.setup, { role, sub: au }, (c) => c.query("select * from public.access_audit")));
    await denied(asUser(db.setup, { role, sub: au }, (c) => c.query("select * from public.admin_activate_invitation($1)", [inv.id])));
  }
  // 有効メンバー本人でも、自分の状態を書き換えられない
  await denied(asUser(db.setup, { sub: au }, (c) => c.query("update public.participants set status='active'")));
  await denied(asUser(db.setup, { sub: au }, (c) => c.query("update public.room_members set role='owner'")));
});

// ---------------------------------------------------------------- 状態遷移とアクセス
test("招待→準備→有効化: 有効化するまで誰も入れない。有効化後に初めて履歴・送信・購読が開く", async () => {
  const inv = await prepare({ name: "一人目" });
  assert.equal(inv.state, "preparing");
  const p = (await db.setup.query("select status, auth_user_id from public.participants where id=$1", [inv.participant_id])).rows[0];
  assert.deepEqual(p, { status: "disabled", auth_user_id: null }, "参加者は無効・未結びつき");
  assert.equal((await db.setup.query("select state, role from public.room_members where participant_id=$1", [inv.participant_id])).rows[0].state, "invited");

  const au = await authUser(inv.id);
  // 準備途中（認証アカウントは存在するが未結びつき）: 入れない
  closed(await view(au, inv.participant_id), "準備途中（未結びつき）");
  const bound = await rpc("admin_bind_auth_user", [inv.id, au]);
  assert.equal(bound.state, "ready");
  // 準備済み（結びつけ済み・未有効化）: まだ入れない
  const v1 = await view(au, inv.participant_id);
  closed(v1, "準備済み（未有効化）");
  assert.equal(v1.who, null, "whoamiはnull（有効な参加者ではない）");

  const act = await rpc("admin_activate_invitation", [inv.id]);
  assert.equal(act.state, "activated");
  const v2 = await view(au, inv.participant_id);
  assert.equal(v2.who, inv.participant_id);
  assert.equal(v2.canSend, true, "有効化後は送れる");
  assert.equal((await db.setup.query("select role from public.room_members where participant_id=$1", [inv.participant_id])).rows[0].role, "member", "招待で得られる権限は常にmember");
});

test("取り消し済み・期限切れ・準備途中・別部屋: どれも入れない／別部屋の履歴は見えない", async () => {
  // 取り消し（準備済みから）
  const a = await ready();
  const rv = await rpc("admin_revoke_invitation", [a.inv.id]);
  assert.equal(rv.state, "revoked");
  closed(await view(a.au, a.inv.participant_id), "取り消し済み");
  await denied(rpc("admin_activate_invitation", [a.inv.id]), /revoked/);
  closed(await view(a.au, a.inv.participant_id), "取り消し後に有効化を試みても入れない");

  // 期限切れ（準備済みのまま期限を過ぎる）
  const b = await ready();
  await db.setup.query("update public.invitations set expires_at = now() - interval '1 second' where id=$1", [b.inv.id]);
  await denied(rpc("admin_activate_invitation", [b.inv.id]), /expired/);
  closed(await view(b.au, b.inv.participant_id), "期限切れ（有効化は拒否）");
  assert.equal(await rpc("admin_expire_stale", []).then((r) => r.admin_expire_stale), 1);
  const st = (await db.setup.query("select i.state, m.state mstate from public.invitations i join public.room_members m on m.participant_id=i.participant_id where i.id=$1", [b.inv.id])).rows[0];
  assert.deepEqual(st, { state: "expired", mstate: "revoked" });
  await denied(rpc("admin_activate_invitation", [b.inv.id]), /expired/);

  // 別の部屋への招待は、その部屋だけ。部屋Aの有効メンバーは部屋Bの履歴を見られない
  const c = await active();
  const d = await active({ room: otherRoom });
  await asUser(db.setup, { sub: d.au }, (x) => x.query("select * from public.send_message($1,$2,'別部屋の投稿')", [otherRoom, randomUUID()]));
  assert.equal((await view(c.au, c.inv.participant_id, otherRoom)).msgs, 0, "別部屋の履歴は見えない");
  assert.equal((await view(c.au, c.inv.participant_id, otherRoom)).canSend, false, "別部屋へは送れない");
});

test("メールアドレスだけでは入れない: 招待の印がない認証ユーザーは結びつけられず、準備途中のまま止まる", async () => {
  const inv = await prepare();
  const plain = await authUser(null);                       // 印なし（自分で作った/他の用途のアカウント）
  const other = await authUser(randomUUID());               // 別の招待の印
  for (const au of [plain, other]) {
    await denied(rpc("admin_bind_auth_user", [inv.id, au]), /not created for this invitation/);
  }
  await denied(rpc("admin_bind_auth_user", [inv.id, randomUUID()]), /not created for this invitation|foreign key/);
  const row = (await db.setup.query("select state, auth_user_id from public.invitations where id=$1", [inv.id])).rows[0];
  assert.deepEqual(row, { state: "preparing", auth_user_id: null }, "失敗しても未許可のまま（何も変わらない）");
  closed(await view(plain, inv.participant_id), "印なしアカウント");
  await denied(rpc("admin_activate_invitation", [inv.id]), /preparing/, "準備途中は有効化できない");
});

test("失敗時は未許可のまま止まる: 有効化の途中で失敗しても参加者は無効のまま（全部ロールバック）", async () => {
  const r = await ready();
  await db.setup.query("update public.room_members set state='revoked' where participant_id=$1", [r.inv.participant_id]); // 想定外の状態を作る
  await denied(rpc("admin_activate_invitation", [r.inv.id]), /not in invited state/);
  const p = (await db.setup.query("select status from public.participants where id=$1", [r.inv.participant_id])).rows[0];
  assert.equal(p.status, "disabled");
  assert.equal((await db.setup.query("select state from public.invitations where id=$1", [r.inv.id])).rows[0].state, "ready");
  closed(await view(r.au, r.inv.participant_id), "失敗後");
});

// ---------------------------------------------------------------- 冪等性・権限昇格
test("同じ人を再処理しても二重登録・権限昇格が起きない（用意・結びつけ・有効化を繰り返す）", async () => {
  const h = handle();
  const i1 = await prepare({ handle: h, name: "同じ人" });
  const i2 = await prepare({ handle: h, name: "別の名前で再処理" });
  assert.equal(i2.id, i1.id); assert.equal(i2.participant_id, i1.participant_id);
  assert.equal((await db.setup.query("select count(*)::int n from public.participants where display_name in ('同じ人','別の名前で再処理')")).rows[0].n, 1, "参加者は1人だけ");

  const au = await authUser(i1.id);
  const b1 = await rpc("admin_bind_auth_user", [i1.id, au]);
  const b2 = await rpc("admin_bind_auth_user", [i1.id, au]);
  assert.equal(b2.state, "ready"); assert.equal(b2.updated_at.getTime(), b1.updated_at.getTime(), "2回目は何も変えない");
  const au2 = await authUser(i1.id);
  await denied(rpc("admin_bind_auth_user", [i1.id, au2]), /already bound to a different/);   // 別アカウントでの上書き（乗っ取り）は不可

  const a1 = await rpc("admin_activate_invitation", [i1.id]);
  const a2 = await rpc("admin_activate_invitation", [i1.id]);
  assert.equal(a2.updated_at.getTime(), a1.updated_at.getTime());
  assert.equal((await db.setup.query("select count(*)::int n from public.room_members where participant_id=$1", [i1.participant_id])).rows[0].n, 1);
  assert.equal((await db.setup.query("select role from public.room_members where participant_id=$1", [i1.participant_id])).rows[0].role, "member");

  // 取り消し済み・期限切れの招待は、同じhandleで再処理しても復活しない
  const rv = await ready();
  await rpc("admin_revoke_invitation", [rv.inv.id]);
  const again = await rpc("admin_prepare_invitation", [room, rv.inv.handle, "復活させたい", "sun", "7 days"]);
  assert.equal(again.state, "revoked", "取り消し済みは復活しない");
});

test("同時に同じ招待を処理しても1件だけ（用意・結びつけを並列で8回）", async () => {
  const h = handle();
  const clients = await Promise.all(Array.from({ length: 8 }, () => db.connect()));
  try {
    const invs = await Promise.all(clients.map((c) => rpc("admin_prepare_invitation", [room, h, "並列", "sun", "7 days"], c)));
    assert.equal(new Set(invs.map((i) => i.id)).size, 1);
    assert.equal((await db.setup.query("select count(*)::int n from public.invitations where room_id=$1 and handle=$2", [room, h])).rows[0].n, 1);
    assert.equal((await db.setup.query("select count(*)::int n from public.participants where id=$1", [invs[0].participant_id])).rows[0].n, 1);
    const au = await authUser(invs[0].id);
    const res = await Promise.allSettled(clients.map((c) => rpc("admin_bind_auth_user", [invs[0].id, au], c)));
    assert.ok(res.every((r) => r.status === "fulfilled"), "並列の結びつけはすべて同じ結果で成功");
    assert.equal((await db.setup.query("select state from public.invitations where id=$1", [invs[0].id])).rows[0].state, "ready");
  } finally { await Promise.all(clients.map((c) => c.end())); }
});

test("入室前の取り消しと入室後の無効化は別操作: 有効化後に取り消しを使うと拒否される", async () => {
  const r = await active();
  await denied(rpc("admin_revoke_invitation", [r.inv.id]), /use deactivate/);
  assert.equal((await view(r.au, r.inv.participant_id)).who, r.inv.participant_id, "拒否されたので有効のまま");
  assert.equal((await rpc("admin_prepare_invitation", [room, r.inv.handle, "x", "sun", "7 days"])).state, "activated");
});

// ---------------------------------------------------------------- 無効化・再有効化・投稿の保持
test("無効化: 投稿と順番は残り、無効化した人は履歴・送信・購読ができない。再有効化で戻り、取り消し済みの人は戻せない", async () => {
  const a = await active({ name: "ひとり目" });
  const b = await active({ name: "ふたり目" });
  const post = (au, body) => asUser(db.setup, { sub: au }, (c) => c.query("select * from public.send_message($1,$2,$3)", [room, randomUUID(), body]).then((r) => r.rows[0]));
  const m1 = await post(a.au, "無効化の前の投稿");
  const before = (await db.setup.query("select id, seq, sender_id, body, created_at from public.messages where room_id=$1 order by seq", [room])).rows;

  assert.equal(await rpc("admin_deactivate_member", [a.inv.participant_id, "revoked"]).then((r) => r.admin_deactivate_member), 1);
  closed(await view(a.au, a.inv.participant_id), "無効化後");
  const after = (await db.setup.query("select id, seq, sender_id, body, created_at from public.messages where room_id=$1 order by seq", [room])).rows;
  assert.deepEqual(after, before, "既存の投稿・seq・送信者・時刻は変わらない");
  assert.equal((await db.setup.query("select display_name from public.participants where id=$1", [a.inv.participant_id])).rows[0].display_name, "ひとり目", "表示名も残る");
  // 他のメンバーからは、無効化した人の過去の投稿が引き続き見える（表示順も同じ）
  const seenByB = await asUser(db.setup, { sub: b.au }, (c) => c.query("select id, seq from public.messages where room_id=$1 and id=$2", [room, m1.id]).then((r) => r.rows));
  assert.equal(seenByB.length, 1);
  // 再処理しても二重に処理しない／有効化の再実行で勝手に戻らない
  assert.equal(await rpc("admin_deactivate_member", [a.inv.participant_id, "revoked"]).then((r) => r.admin_deactivate_member), 0);
  await rpc("admin_activate_invitation", [a.inv.id]);
  closed(await view(a.au, a.inv.participant_id), "activateの再実行では戻らない");
  assert.deepEqual(
    (await db.setup.query("select p.status, m.state from public.participants p join public.room_members m on m.participant_id=p.id where p.id=$1", [a.inv.participant_id])).rows[0],
    { status: "disabled", state: "revoked" }, "activateの再実行で、参加者・部屋メンバーのどちらの状態も変わらない");

  assert.equal(await rpc("admin_reactivate_member", [a.inv.participant_id, room]).then((r) => r.admin_reactivate_member), "reactivated");
  assert.equal((await view(a.au, a.inv.participant_id)).canSend, true, "再有効化後は送れる");
  assert.equal(await rpc("admin_reactivate_member", [a.inv.participant_id, room]).then((r) => r.admin_reactivate_member), "already active");

  // 退会（left）も同様
  await rpc("admin_deactivate_member", [b.inv.participant_id, "left"]);
  assert.equal((await db.setup.query("select state from public.room_members where participant_id=$1", [b.inv.participant_id])).rows[0].state, "left");
  closed(await view(b.au, b.inv.participant_id), "退会後");

  // 取り消し・期限切れで一度も入っていない人、認証未結びつきの人は再有効化できない
  const c = await ready();
  await rpc("admin_revoke_invitation", [c.inv.id]);
  await denied(rpc("admin_reactivate_member", [c.inv.participant_id, room]), /revoked|cannot reactivate/);
  const d = await prepare();
  await denied(rpc("admin_reactivate_member", [d.participant_id, room]), /invited|use activate/);
  closed(await view(c.au, c.inv.participant_id), "取り消し済みは戻れない");
});

// ---------------------------------------------------------------- Realtime宛先（購読の失効）
test("通知の宛先は、送信の瞬間に有効なメンバーだけ。無効化した人・準備済み・取り消し済みには送られない", async () => {
  const a = await active(); const b = await active(); const dis = await active(); const rdy = await ready();
  const rev = await ready(); await rpc("admin_revoke_invitation", [rev.inv.id]);
  await rpc("admin_deactivate_member", [dis.inv.participant_id, "revoked"]);
  const sent = await asUser(db.setup, { sub: a.au }, (c) => c.query("select * from public.send_message($1,$2,$3)", [room, randomUUID(), "宛先テスト"]).then((r) => r.rows[0]));
  const topics = (await db.setup.query("select topic, payload from realtime.messages where payload->>'id'=$1", [sent.id])).rows;
  const got = new Set(topics.map((t) => t.topic));
  assert.ok(got.has(`member:${a.inv.participant_id}`) && got.has(`member:${b.inv.participant_id}`), "有効な2人には届く");
  for (const x of [dis, rdy, rev]) assert.ok(!got.has(`member:${x.inv.participant_id}`), "無効化・準備済み・取り消し済みには送られない");
  for (const t of topics) assert.deepEqual(Object.keys(t.payload).sort(), ["id", "room_id", "seq"]);

  // 防御の二重化: 部屋メンバーは active のまま参加者だけが disabled になっていても、宛先にも購読にも入らない（フェーズ1の「無効化済み」と同じ状態）
  const half = await active();
  await db.setup.query("update public.participants set status='disabled' where id=$1", [half.inv.participant_id]);
  const sent2 = await asUser(db.setup, { sub: a.au }, (c) => c.query("select * from public.send_message($1,$2,$3)", [room, randomUUID(), "半端な状態"]).then((r) => r.rows[0]));
  assert.equal((await db.setup.query("select count(*)::int n from realtime.messages where payload->>'id'=$1 and topic=$2", [sent2.id, `member:${half.inv.participant_id}`])).rows[0].n, 0, "participants.status='disabled' だけでも通知は送られない");
  closed(await view(half.au, half.inv.participant_id), "participants.statusだけ無効");

  // 購読の可否: 無効化した人は、自分の宛先でも購読できない（新規・再接続の拒否）。無効化前に届いた通知も、無効化後は読めない
  const bView = await view(b.au, b.inv.participant_id);
  assert.ok(bView.sub > 0);
  await rpc("admin_deactivate_member", [b.inv.participant_id, "revoked"]);
  assert.equal((await view(b.au, b.inv.participant_id)).sub, 0, "無効化後は自分の宛先も購読できない");
  const before = (await db.setup.query("select count(*)::int n from realtime.messages where topic=$1", [`member:${b.inv.participant_id}`])).rows[0].n;
  await asUser(db.setup, { sub: a.au }, (c) => c.query("select * from public.send_message($1,$2,$3)", [room, randomUUID(), "無効化の後の投稿"]));
  const afterN = (await db.setup.query("select count(*)::int n from realtime.messages where topic=$1", [`member:${b.inv.participant_id}`])).rows[0].n;
  assert.equal(afterN, before, "無効化の後は、その人の宛先に新しい通知が作られない");
});

// ---------------------------------------------------------------- 変更ログ・片付け
test("変更ログは 時刻・変更種別・内部ID だけ。メール・パスワード・本文の列は無く、追記のみ", async () => {
  const cols = (await db.setup.query("select column_name, data_type from information_schema.columns where table_schema='public' and table_name='access_audit' order by ordinal_position")).rows;
  assert.deepEqual(cols.map((c) => c.column_name), ["id", "at", "kind", "participant_id", "room_id", "invitation_id"]);
  assert.deepEqual(cols.filter((c) => c.data_type === "text").map((c) => c.column_name), ["kind"], "文字列の列は変更種別だけ");
  const r = await active();
  await rpc("admin_deactivate_member", [r.inv.participant_id, "revoked"]);
  await rpc("admin_reactivate_member", [r.inv.participant_id, room]);
  const kinds = (await db.setup.query("select kind from public.access_audit where participant_id=$1 order by id", [r.inv.participant_id])).rows.map((x) => x.kind);
  assert.deepEqual(kinds, ["invite_prepared", "auth_bound", "activated", "deactivated", "reactivated"]);
  await assert.rejects(db.setup.query("update public.access_audit set kind='activated'"), /append-only/);
  await assert.rejects(db.setup.query("delete from public.access_audit"), /append-only/);
  // 失敗した操作はログも残さない（ロールバック）
  const before = (await db.setup.query("select count(*)::int n from public.access_audit")).rows[0].n;
  await denied(rpc("admin_activate_invitation", [randomUUID()]), /not found/);
  assert.equal((await db.setup.query("select count(*)::int n from public.access_audit")).rows[0].n, before);
});

test("片付け: 無効化した人だけ結びつけを外せる。認証ユーザーを削除しても、投稿・表示名は残る", async () => {
  const r = await active({ name: "片付け対象" });
  const p = (au) => asUser(db.setup, { sub: au }, (c) => c.query("select * from public.send_message($1,$2,$3)", [room, randomUUID(), "残る投稿"]).then((x) => x.rows[0]));
  const msg = await p(r.au);
  await denied(rpc("admin_unbind_auth_user", [r.inv.participant_id]), /deactivate the member first/);
  await assert.rejects(db.setup.query("delete from auth.users where id=$1", [r.au]), /violates foreign key/, "結びつけたままでは認証ユーザーを消せない（投稿の持ち主を守る）");
  await rpc("admin_deactivate_member", [r.inv.participant_id, "revoked"]);
  assert.equal((await rpc("admin_unbind_auth_user", [r.inv.participant_id])).admin_unbind_auth_user, r.au);
  await db.setup.query("delete from auth.users where id=$1", [r.au]);
  assert.equal((await db.setup.query("select count(*)::int n from public.messages where id=$1", [msg.id])).rows[0].n, 1);
  assert.equal((await db.setup.query("select display_name from public.participants where id=$1", [r.inv.participant_id])).rows[0].display_name, "片付け対象");
  assert.equal((await db.setup.query("select auth_user_id from public.participants where id=$1", [r.inv.participant_id])).rows[0].auth_user_id, null);
  await denied(rpc("admin_reactivate_member", [r.inv.participant_id, room]), /no auth account/);
});

// ---------------------------------------------------------------- 過去の投稿者のプロフィール（Codex指摘の修正）
test("無効化・退会した投稿者: 残った有効メンバーには名前とアイコンだけが見え、本人・部外者・未投稿者には何も戻らない", async () => {
  const r = await db.setup.query("insert into public.rooms (id, name) values ($1,'プロフィール部屋') returning id", [randomUUID()]);
  const rm = r.rows[0].id;
  const mk = (name) => active({ room: rm, name });
  const keep = await mk("のこる人"), gone = await mk("無効にする人"), left = await mk("退会する人"), quiet = await mk("投稿しない人");
  const post = (au, body) => asUser(db.setup, { sub: au }, (c) => c.query("select * from public.send_message($1,$2,$3)", [rm, randomUUID(), body]));
  await post(gone.au, "無効化前の投稿"); await post(left.au, "退会前の投稿"); await post(keep.au, "のこる人の投稿");
  await rpc("admin_deactivate_member", [gone.inv.participant_id, "revoked"]);
  await rpc("admin_deactivate_member", [left.inv.participant_id, "left"]);
  await rpc("admin_deactivate_member", [quiet.inv.participant_id, "revoked"]);

  const profiles = (au) => asUser(db.setup, { sub: au }, (c) => c.query("select * from public.room_author_profiles order by display_name").then((x) => x.rows));
  const rows = await profiles(keep.au);
  const byId = new Map(rows.map((x) => [x.id, x]));
  assert.equal(byId.get(gone.inv.participant_id)?.display_name, "無効にする人", "無効化した投稿者の名前が残る");
  assert.equal(byId.get(left.inv.participant_id)?.display_name, "退会する人", "退会した投稿者の名前が残る");
  assert.ok(byId.has(gone.inv.participant_id) && "avatar_key" in rows[0], "アイコンの鍵も返る");
  assert.ok(!byId.has(quiet.inv.participant_id), "一度も投稿していない無効化済みの人は含まれない");
  assert.deepEqual(Object.keys(rows[0]).sort(), ["avatar_key", "display_name", "id"], "名前・アイコン・IDだけ（状態・種別・認証ユーザーIDは返らない）");
  // participants本体は広がっていない: 無効化した人の行は直接は読めない
  const direct = await asUser(db.setup, { sub: keep.au }, (c) => c.query("select id from public.participants where id=$1", [gone.inv.participant_id]).then((x) => x.rows.length));
  assert.equal(direct, 0, "participantsの権限は戻していない");
  await assert.rejects(asUser(db.setup, { sub: keep.au }, (c) => c.query("select auth_user_id, status from public.room_author_profiles")), /does not exist/);

  // 無効化された本人・退会した本人・部外者・anon には何も見えず、履歴・送信・購読も戻らない
  for (const [label, who] of [["無効化された本人", gone], ["退会した本人", left], ["投稿しない無効化済み", quiet]]) {
    assert.equal((await profiles(who.au)).length, 0, `${label}にプロフィールは見えない`);
    closed(await view(who.au, who.inv.participant_id, rm), label);
  }
  const quietRoom = (await db.setup.query("insert into public.rooms (id, name) values ($1,'空の別部屋') returning id", [randomUUID()])).rows[0].id;
  const outsider = await active({ room: quietRoom, name: "部外者" });
  assert.equal((await profiles(outsider.au)).length, 0, "別の部屋の人には見えない");
  const sameRoomOnly = (await profiles(outsider.au)).some((x) => x.id === gone.inv.participant_id);
  assert.equal(sameRoomOnly, false);
  await denied(asUser(db.setup, { role: "anon" }, (c) => c.query("select * from public.room_author_profiles")));
});
