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

-- ---- Storage（疑似）: 本物の storage-api が作る storage.buckets / storage.objects の、ポリシー検査に必要な列だけ。
-- 本物との差: ファイル本体は持たない。サイズ・MIMEの強制（bucketのfile_size_limit/allowed_mime_types）は storage-api が行うので、ここでは行われない。
create schema storage;
create table storage.buckets (
  id text primary key, name text not null, public boolean not null default false,
  file_size_limit bigint, allowed_mime_types text[]
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text, owner uuid, metadata jsonb, created_at timestamptz not null default now(),
  unique (bucket_id, name)
);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]
$$;
grant usage on schema storage to anon, authenticated, service_role;
grant select, insert, update, delete on storage.objects to anon, authenticated;  -- 本物のstorage-apiと同じ。実際の可否はポリシーだけが決める
grant select on storage.buckets to anon, authenticated;
