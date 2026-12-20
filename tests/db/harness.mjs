// 使い捨てDBを作り、疑似Supabase（supabase/tests/00_supabase_shim.sql）とマイグレーションを流す。
// 接続先は TEST_DATABASE_URL（管理権限のある接続。既定: ローカルPostgresのUnixソケット）。
// 本番・外部のDBには絶対に向けないこと（使い捨てDBを作って最後に削除する）。
import { readFileSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { hostedDefaultAclSql } from "../../scripts/real-stack.mjs";

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgresql://root@localhost/postgres?host=/var/run/postgresql";
const ROOT = new URL("../../supabase/", import.meta.url);

/** @param {{ migrateThrough?: string | null }} [opts] migrateThrough: その版まで流す（null なら何も流さない。省略時は全部）。 */
export async function createTestDb({ migrateThrough } = {}) {
  const name = `minna_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const connect = async () => {
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    return c;
  };
  const setup = await connect();
  // ロール(anon等)はクラスタ全体。使い回し可能なので存在確認して作る。
  const shim = readFileSync(new URL("tests/00_supabase_shim.sql", ROOT), "utf8")
    .replace(/^create role (\w+)(.*);$/gm, (_m, r, rest) =>
      `do $$ begin if not exists (select 1 from pg_roles where rolname='${r}') then create role ${r}${rest}; end if; end $$;`);
  await setup.query(shim);
  // 疑似Supabase は古いローカルの既定（全部付与）を作るので、ホスト版 Supabase（新しいプロジェクト）の既定権限に置き換える（このDBだけ）。
  // 表は anon / authenticated / service_role に読み書きなし、シーケンス・関数は所有者だけ。
  // マイグレーションが既定権限に頼っていれば、ここで権限不足として現れる（PR #15 の実クラウドで見つかった差）。
  await setup.query(hostedDefaultAclSql((await setup.query("select current_user as u")).rows[0].u));
  const migrations = readdirSync(new URL("migrations/", ROOT)).filter((f) => f.endsWith(".sql")).sort()
    .filter((f) => migrateThrough === undefined || (migrateThrough !== null && f.slice(0, 14) <= migrateThrough));
  for (const f of migrations) await setup.query(readFileSync(new URL(`migrations/${f}`, ROOT), "utf8"));

  return {
    name,
    url: url.toString(),
    migrations,
    connect,
    async drop() {
      await setup.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`drop database ${name} with (force)`);
      await a.end();
    },
    setup,
  };
}

/** 本物のPostgREST同様、1回の呼び出し＝1トランザクション。role と JWT sub を設定して実行する。 */
export async function asUser(client, { role = "authenticated", sub = null, topic = null }, fn) {
  await client.query("begin");
  try {
    await client.query(`set local role ${role}`);
    await client.query("select set_config('request.jwt.claim.sub', $1, true)", [sub ?? ""]);
    await client.query("select set_config('realtime.topic', $1, true)", [topic ?? ""]);
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback");
    throw e;
  }
}

/** 架空データ: 部屋2つ、人3名（A,B=部屋1の有効メンバー、C=どの部屋にも入っていない他人）、AI2名。 */
export async function seedFixture(db) {
  const s = db.setup;
  const id = () => randomUUID();
  const f = { roomA: id(), roomB: id(), authA: id(), authB: id(), authC: id(), authDisabled: id(), authLeft: id(), authRevoked: id(), authOtherRoom: id() };
  for (const k of ["authA", "authB", "authC", "authDisabled", "authLeft", "authRevoked", "authOtherRoom"]) await s.query("insert into auth.users (id) values ($1)", [f[k]]);
  await s.query("insert into public.rooms (id, name) values ($1,'部屋A'),($2,'部屋B')", [f.roomA, f.roomB]);
  const mk = async (key, name, kind, status, auth) => {
    const pid = id();
    f[key] = pid;
    await s.query("insert into public.participants (id, kind, display_name, status, auth_user_id) values ($1,$2,$3,$4,$5)", [pid, kind, name, status, auth]);
    return pid;
  };
  await mk("pA", "テストA", "human", "active", f.authA);
  await mk("pB", "テストB", "human", "active", f.authB);
  await mk("pC", "テストC（他人）", "human", "active", f.authC);
  await mk("pDisabled", "無効化済み", "human", "disabled", f.authDisabled);
  await mk("pLeft", "退会済み", "human", "active", f.authLeft);
  await mk("pRevoked", "失効済み", "human", "active", f.authRevoked);
  await mk("pOther", "別部屋の人", "human", "active", f.authOtherRoom);
  await mk("pLava", "ラバちゃん", "agent", "unconnected", null);
  await mk("pClaude", "Claude", "agent", "unconnected", null);
  const mem = (room, p, state = "active") => s.query("insert into public.room_members (room_id, participant_id, state) values ($1,$2,$3)", [room, p, state]);
  for (const p of [f.pA, f.pB, f.pLava, f.pClaude]) await mem(f.roomA, p);
  await mem(f.roomA, f.pDisabled);
  await mem(f.roomA, f.pLeft, "left");
  await mem(f.roomA, f.pRevoked, "revoked");
  await mem(f.roomB, f.pOther);
  return f;
}

/**
 * 0004 の形のジョブ（投稿1件 × AI 1人）を用意する。無ければ直接作る（管理接続）。
 * 作業票 #17（0006）からは、部屋 × AI で動いている依頼が1つまでになり、合図つきの投稿ごとにジョブができるとは限らない。
 * 返信の入口（agent_reply）の守り（本人確認・停止・取消・競合）を投稿ごとに確かめる古いテストは、これでジョブを用意する。
 * 依頼の作り方そのもの（まとめる・上限・連鎖なし）は tests/db/agent-conversation.test.mjs で確かめる。
 */
export async function ensureJob(client, messageId, agentId) {
  const got = await client.query("select * from public.agent_jobs where message_id=$1 and agent_id=$2", [messageId, agentId]);
  if (got.rows[0]) return got.rows[0];
  const ins = await client.query(
    "insert into public.agent_jobs (room_id, message_id, agent_id) select m.room_id, m.id, $2 from public.messages m where m.id=$1 returning *",
    [messageId, agentId]);
  return ins.rows[0];
}
