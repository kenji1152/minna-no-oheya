-- ⚠ 疑似環境（本物のSupabaseではない）。
-- Dockerが使えないCloudで、素のPostgreSQLに対してマイグレーションとRLSを検査するための代用品。
-- Supabase Auth / Realtime の実装そのものは含まない。ここで通っても「実通信の合格」ではない。
-- 本物との差: auth.uid() は JWT ではなく設定値 request.jwt.claim.sub を読む。
--            realtime.send() はBroadcastを配信せず、realtime.messages に行を書くだけ。
--            realtime.topic() は設定値 realtime.topic を返す。
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), raw_app_meta_data jsonb not null default '{}');  -- 本物のauth.usersの一部の列だけ
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

create schema realtime;
create table realtime.messages (
  id         bigserial primary key,
  topic      text not null,
  extension  text not null,
  event      text,
  payload    jsonb,
  private    boolean default false,
  inserted_at timestamptz not null default now()
);
alter table realtime.messages enable row level security;
create function realtime.topic() returns text language sql stable as $$
  select nullif(current_setting('realtime.topic', true), '')
$$;
create function realtime.send(payload jsonb, event text, topic text, private boolean default true)
returns void language sql as $$
  insert into realtime.messages (topic, extension, event, payload, private)
  values (topic, 'broadcast', event, payload, private)
$$;

-- Supabaseの既定: publicスキーマの新規オブジェクトに anon/authenticated/service_role へ全権限が付く。
-- これを再現した上で、マイグレーションの revoke が効くことを検査する。
grant usage on schema public, auth, realtime to anon, authenticated, service_role;
grant select on realtime.messages to authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
-- Supabaseでは新規関数のEXECUTEが PUBLIC にも付く（PostgreSQLの標準動作）。
