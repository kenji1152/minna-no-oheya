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
