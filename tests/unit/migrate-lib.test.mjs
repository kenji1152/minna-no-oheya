// DB更新の手順（scripts/migrate-lib.mjs）とクラウド検証用の管理ガードの単体検査。ネットワーク・DBには触れない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { executableText, lintAdditive, listLocalMigrations, plan, rejectUnsupported, sha256, targetName } from "../../scripts/migrate-lib.mjs";
import { createAdmin, isAllowedAdminUrl } from "../../scripts/admin-lib.mjs";

const local = listLocalMigrations();
const rec = (m, sql = m.sql) => ({ version: m.version, name: m.name, statements: [sql] });

test("リポジトリのマイグレーションは版の昇順・名前の規則どおりで、どれも「追加だけ」の検査を通る", () => {
  assert.ok(local.length >= 6);
  for (let i = 1; i < local.length; i++) assert.ok(local[i - 1].version < local[i].version);
  for (const m of local) assert.deepEqual(lintAdditive(m.sql), [], m.file);
});

test("データを消す文・既存の名前や型を変える文は「追加だけ」ではないとして止める", () => {
  for (const bad of [
    "truncate public.messages;",
    "delete from public.messages where true;",
    "drop table public.messages;",
    "DROP SCHEMA public CASCADE;",
    "alter table public.messages drop column body;",
    "alter table public.messages drop body;",
    "alter table public.messages rename column body to text;",
    "alter table public.messages alter column body type varchar(10);",
    "update public.messages set body = '';",
    "drop view public.room_author_profiles;",
  ]) assert.ok(lintAdditive(bad).length > 0, bad);
});

test("置き換え（ポリシー・関数・制約の作り直し）と、関数本体・コメント・文字列の中の語は止めない", () => {
  for (const ok of [
    "drop policy p on public.messages; create policy p on public.messages for select using (true);",
    "drop function public.f(); create function public.f() returns void language sql as $$ select 1 $$;",
    "alter table public.messages drop constraint c; alter table public.messages add constraint c check (true);",
    "alter table public.messages alter column kind set default 'text';",
    "create function public.g() returns void language plpgsql as $body$ begin delete from public.image_purge_queue; end $body$;",
    "-- truncate は使わない\ncomment on table public.messages is 'drop table ではない';",
    "alter table public.messages add column x text;",
  ]) assert.deepEqual(lintAdditive(ok), [], ok);
  assert.ok(!executableText("select $$ delete from x $$").includes("delete"));
});

test("適用済みがリポジトリの先頭から隙間なく並んでいれば、残りを順番どおり流す計画になる", () => {
  const p = plan(local, local.slice(0, 3).map((m) => rec(m)));
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.pending.map((m) => m.version), local.slice(3).map((m) => m.version));
  const t = plan(local, local.slice(0, 3).map((m) => rec(m)), { through: local[4].version });
  assert.deepEqual(t.pending.map((m) => m.version), [local[3].version, local[4].version]);
  assert.deepEqual(plan(local, local.map((m) => rec(m))).pending, []);
});

test("順番違い・リポジトリに無い版・適用後の書き換え・存在しない --through は、流す前に止める", () => {
  assert.match(plan(local, [rec(local[0]), rec(local[2])]).problems.join("\n"), /順番違い/);
  assert.match(plan(local, [...local.slice(0, 2).map((m) => rec(m)), { version: "29991231000000", name: "x", statements: ["select 1"] }]).problems.join("\n"), /リポジトリに無い版/);
  assert.match(plan(local, [rec(local[0], local[0].sql + "\n-- changed")]).problems.join("\n"), /書き換えられています/);
  assert.match(plan(local, [], { through: "20000101000000" }).problems.join("\n"), /--through/);
  // Supabase CLI が分割して記録したもの（statements が複数）は中身の照合を省く（誤検知しない）
  assert.deepEqual(plan(local, [{ version: local[0].version, name: local[0].name, statements: ["a", "b"] }]).problems, []);
  assert.equal(sha256("a"), sha256("a"));
});

test("接続先の名前: Supabaseはプロジェクトref、ローカルは local:<DB名>。Transaction pooler は使わない", () => {
  const ref = "abcdefghijklmnopqrst";
  assert.equal(targetName(`postgresql://postgres:pw@db.${ref}.supabase.co:5432/postgres`), ref);
  assert.equal(targetName(`postgresql://postgres.${ref}:pw@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`), ref);
  assert.equal(targetName("postgresql://root@localhost/minna_x?host=/var/run/postgresql"), "local:minna_x");
  assert.equal(targetName("postgresql://u:p@127.0.0.1:54422/postgres"), "local:postgres");
  assert.match(targetName("postgresql://u:p@db.example.com:5432/app"), /^host:db\.example\.com\/app$/);
  assert.throws(() => rejectUnsupported(`postgresql://postgres.${ref}:pw@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres`), /Transaction pooler/);
  assert.doesNotThrow(() => rejectUnsupported(`postgresql://postgres.${ref}:pw@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres`));
});

test("管理用の鍵: クラウドは CLOUD_VERIFY_PROJECT_REF で明示した1つのプロジェクトだけ。指定が無ければ今までどおりローカルだけ", () => {
  const ref = "abcdefghijklmnopqrst";
  assert.equal(isAllowedAdminUrl(`https://${ref}.supabase.co`, undefined), false);
  assert.equal(isAllowedAdminUrl(`https://${ref}.supabase.co`, ref), true);
  assert.equal(isAllowedAdminUrl("http://127.0.0.1:54421", ref), true);
  for (const bad of [`https://zzzzzzzzzzzzzzzzzzzz.supabase.co`, `http://${ref}.supabase.co`, `https://${ref}.supabase.co.evil.example`, `https://${ref}.supabase.co:8443`, `https://evil.example/${ref}.supabase.co`]) {
    assert.equal(isAllowedAdminUrl(bad, ref), false, bad);
    assert.throws(() => createAdmin({ url: bad, serviceKey: "k", cloudRef: ref }), /一致しません/);
  }
  assert.throws(() => isAllowedAdminUrl(`https://${ref}.supabase.co`, "short"), /形が違います/);
  assert.doesNotThrow(() => createAdmin({ url: `https://${ref}.supabase.co`, serviceKey: "k", cloudRef: ref }));
});

test("Codex指摘1: 即時実行される DO ブロックの中の削除・動的SQL・解析できない形は、流す前に止める", () => {
  for (const bad of [
    "DO $$ BEGIN TRUNCATE public.messages; END $$;",
    "do $x$ begin delete from public.messages; end $x$;",
    "do language plpgsql $$ begin drop table public.messages; end $$;",
    "DO $$ BEGIN EXECUTE 'truncate public.messages'; END $$;",                       // 文字列の中の削除も見る
    "DO $$ BEGIN EXECUTE 'trun' || 'cate public.messages'; END $$;",                  // 組み立てた動的SQL
    "DO $$ DECLARE q text := 'truncate public.messages'; BEGIN EXECUTE q; END $$;",   // 変数の動的SQL
    "DO $$ BEGIN EXECUTE format('%s', 'x'); END $$;",                                 // 先頭が許可語でない
    "DO $$ BEGIN EXECUTE $q$ select 1 $q$; END $$;",                                  // 入れ子のドル引用
    "DO $$ BEGIN PERFORM 1; END",                                                      // 閉じていないドル引用
    "DO $$ BEGIN -- コメントで隠す\n TRUNCATE public.messages; END $$;",
  ]) assert.ok(lintAdditive(bad).length > 0, bad);
  // 既存のフェーズ2の形（権限の付け外しだけの動的SQL）は通る
  assert.deepEqual(lintAdditive("do $$ declare f text; begin foreach f in array array['public.f()'] loop execute format('revoke all on function %s from public', f); execute format('grant execute on function %s to service_role', f); end loop; end $$;"), []);
  // 関数定義の本体（その場では実行されない）は今までどおり見ない
  assert.deepEqual(lintAdditive("create function public.g() returns void language plpgsql as $$ begin delete from public.image_purge_queue; end $$;"), []);
  // 文字列の中の -- でコメント除去をずらしても、後ろの文は見える
  assert.ok(lintAdditive("comment on table public.messages is 'a--b'; truncate public.messages;").length > 0);
});

test("Codex指摘2: マイグレーションの中のトランザクション制御（BEGIN/COMMIT/ROLLBACK/SAVEPOINT 等）は、流す前に止める", () => {
  for (const bad of [
    "BEGIN; CREATE TABLE public.rollback_probe(x int); COMMIT; SELECT 1/0;",
    "create table public.a (x int); commit;",
    "rollback;",
    "start transaction; create table public.a (x int);",
    "savepoint s1; create table public.a (x int); release s1;",
    "create table public.a (x int); end;",
  ]) assert.match(lintAdditive(bad).join(" "), /トランザクション制御/, bad);
  // 関数本体の begin/end や、文字列・コメントの中の語は止めない
  assert.deepEqual(lintAdditive("create function public.f() returns void language plpgsql as $$ begin perform 1; end $$; -- commit\ncomment on table public.messages is 'commit';"), []);
});

test("Codex 2回目の指摘: execute は式全体を確かめる（許可したリテラルの後ろの連結・複数文・変数も止める）", () => {
  for (const bad of [
    "DO $$ BEGIN EXECUTE 'comment on table public.messages is ''x''; ' || 'trun' || 'cate public.invitations cascade'; END $$;", // 指摘の例
    "DO $$ BEGIN EXECUTE 'grant select on public.rooms to authenticated' || ''; END $$;",
    "DO $$ BEGIN EXECUTE format('revoke all on function %s from public', f) || '; select 1'; END $$;",
    "DO $$ BEGIN EXECUTE 'grant select on public.rooms to authenticated; select 1'; END $$;",                           // 1つのリテラルに複数文
    "DO $$ BEGIN EXECUTE format('grant execute on function %s to service_role', upper(f)); END $$;",                   // 引数に関数呼び出し
    "DO $$ BEGIN EXECUTE 'grant select on public.rooms to authenticated' END $$;",                                      // ; で終わらない
    "DO $$ DECLARE q text; BEGIN q := 'grant select on public.rooms to anon'; EXECUTE q; END $$;",
  ]) assert.ok(lintAdditive(bad).length > 0, bad);
  for (const ok of [
    "DO $$ BEGIN EXECUTE 'grant select on public.rooms to authenticated'; END $$;",
    "DO $$ DECLARE f text := 'public.f()'; BEGIN EXECUTE format('revoke all on function %s from public, anon', f); EXECUTE format('grant execute on function %s to service_role', f); END $$;",
  ]) assert.deepEqual(lintAdditive(ok), [], ok);
  const phase2 = listLocalMigrations().find((m) => m.version === "20261216000001");
  assert.deepEqual(lintAdditive(phase2.sql), [], "既存のフェーズ2（DO で権限の付け外し）は通る");
});

test("Codex 3回目の指摘: スキーマ省略・引用符・ONLY の形でも、既存の部屋・投稿などの書き換えを止める", () => {
  for (const bad of [
    "update rooms set last_seq = 0;",                       // 指摘の例（search_path で public.rooms を指す）
    "UPDATE ONLY rooms SET last_seq = 0;",
    "update \"public\".\"rooms\" set last_seq = 0;",
    "update public . rooms set last_seq = 0;",
    "update \"messages\" set body = '';",
    "update invitations set state = 'revoked';",
    "update room_read_state set last_read_seq = 0;",
    "DO $$ BEGIN UPDATE rooms SET last_seq = 0; END $$;",   // DO の中でも
  ]) assert.match(lintAdditive(bad).join(" "), /書き換え/, bad);
  // 別の名前の表（新しく作る表など）や、名前の一部が同じだけの表は止めない
  for (const ok of [
    "create table public.room_settings (x int); update public.room_settings set x = 1;",
    "create table public.rooms_archive (x int); update rooms_archive set x = 1;",
  ]) assert.deepEqual(lintAdditive(ok), [], ok);
});
