-- みんなのお部屋: 通知（Web Push。作業票 #17・PR B・docs/design.md §17）
-- 既存のマイグレーションは書き換えない。ここでは表・関数・トリガーの「追加」だけを行う。
--
-- 方針:
--  * 端末の登録（push_subscriptions）は、ログイン中の有効な人が自分の端末だけを登録・解除する（push_subscribe / push_unsubscribe）。
--    同じ端末（endpoint）は1件だけ。別の人がその端末で通知をオンにしたら付け替える（前の人宛ての通知が出ないように）。
--    人を無効化したら（participants.status が disabled・ログインの結びつきが外れた）、その人の登録をすべて消す。
--  * 新しい投稿（人・AI。本文・スタンプ・画像）ごとに、送信待ち（push_outbox）を1行足す。取り消し・既読では足さない。
--    Claude の返信は DB に直接入るので、アプリの画面ではなく DB の側で拾う必要がある（投稿のトリガー）。
--  * 送信そのものはアプリの入口（/api/push/hook）が行う。DB は送り先の一覧（push_claim）と結果の記録（push_finish）だけ。
--    送る前に取り消された投稿は送らない。届かなくなった端末（404・410）は結果の記録で消す。
--  * DB から入口を起こすのは pg_net（Supabase の拡張。無料枠で使える）。送り先（push_hook）が設定されていて、
--    pg_net が入っているときだけ呼ぶ。無い・失敗しても投稿は止めない（例外を握りつぶす。送信待ちは残る）。
--    本文は送らない（入口が DB から取り出す）。入口は合言葉（x-minna-push-secret）で確かめる。

-- ---------------------------------------------------------------- 端末の登録
create table public.push_subscriptions (
  id             uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.participants (id) on delete cascade,
  endpoint       text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 2048),
  p256dh         text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}=*$'),
  auth           text not null check (auth ~ '^[A-Za-z0-9_-]{16,30}=*$'),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index push_subscriptions_participant on public.push_subscriptions (participant_id);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- 送信待ち
create table public.push_outbox (
  id         bigint generated always as identity primary key,
  message_id uuid not null unique references public.messages (id) on delete cascade,
  room_id    uuid not null references public.rooms (id) on delete cascade,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  attempts   int not null default 0,
  done_at    timestamptz
);
create index push_outbox_waiting on public.push_outbox (id) where done_at is null;
alter table public.push_outbox enable row level security;
revoke all on public.push_outbox from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- DB から起こす先（1行だけ）
create table public.push_hook (
  id         boolean primary key default true check (id),
  url        text check (url ~ '^https://' and char_length(url) <= 500),
  secret     text check (char_length(secret) between 32 and 200),
  updated_at timestamptz not null default now(),
  check ((url is null) = (secret is null))
);
alter table public.push_hook enable row level security;
revoke all on public.push_hook from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- 登録・解除（ログイン中の人）
create function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_me uuid;
begin
  select p.id into v_me
    from public.participants p
    where p.auth_user_id = (select auth.uid()) and p.kind = 'human' and p.status = 'active'
      and exists (select 1 from public.room_members m where m.participant_id = p.id and m.state = 'active');
  if v_me is null then raise exception 'not an active member' using errcode = '42501'; end if;
  if p_endpoint is null or p_endpoint !~ '^https://' or char_length(p_endpoint) > 2048
     or p_p256dh is null or p_p256dh !~ '^[A-Za-z0-9_-]{80,100}=*$'
     or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{16,30}=*$' then
    raise exception 'invalid subscription' using errcode = '22023';
  end if;
  insert into public.push_subscriptions as s (participant_id, endpoint, p256dh, auth)
  values (v_me, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set participant_id = excluded.participant_id, p256dh = excluded.p256dh, auth = excluded.auth, updated_at = now();
  return true;
end $$;

-- 自分の登録だけを消す（ログアウトのとき・通知をオフにしたとき）。消したら true。
create function public.push_unsubscribe(p_endpoint text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  delete from public.push_subscriptions s
    using public.participants p
    where s.endpoint = p_endpoint and p.id = s.participant_id and p.auth_user_id = (select auth.uid());
  get diagnostics v_n = row_count;
  return v_n > 0;
end $$;

-- 無効化（status が disabled）・ログインの結びつきが外れたら、その人の端末の登録をすべて消す。
create function public.push_forget_disabled() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'disabled' or new.auth_user_id is null then
    delete from public.push_subscriptions s where s.participant_id = new.id;
  end if;
  return null;
end $$;
create trigger participants_push_forget
  after update of status, auth_user_id on public.participants
  for each row execute function public.push_forget_disabled();

-- ---------------------------------------------------------------- 起こす（pg_net。DB の中からだけ呼ぶ）
create function public.push_kick() returns void
language plpgsql security definer set search_path = '' as $$
declare v_hook public.push_hook;
begin
  select * into v_hook from public.push_hook h where h.id;
  if v_hook.url is null then return; end if;
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then return; end if;
  begin
    perform net.http_post(
      url := v_hook.url,
      body := jsonb_build_object('reason', 'message'),
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-minna-push-secret', v_hook.secret),
      timeout_milliseconds := 5000);
  exception when others then
    null; -- 起こせなくても投稿は止めない（送信待ちは残り、次に起きたときに送る）
  end;
end $$;

-- 新しい投稿ごとに送信待ちを足し、入口を起こす（取り消し・既読は UPDATE なので対象外）
create function public.push_enqueue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.deleted_at is not null then return null; end if;
  insert into public.push_outbox (message_id, room_id) values (new.id, new.room_id) on conflict do nothing;
  perform public.push_kick();
  return null;
end $$;
create trigger messages_push_enqueue
  after insert on public.messages
  for each row execute function public.push_enqueue();

-- ---------------------------------------------------------------- 送り先の一覧（管理用キー。/api/push/hook）
-- 送信待ちを古い順に取り出す（ほかの入口が持っている行は飛ばす）。止まった送信は 2 分後にもう一度（3回まで・1日以内）。
-- 返すのは、送り先の端末ごとの行: 知らせる相手は、同じ部屋の有効な人（自分以外・ログインできる人）の端末。
-- 本文は先頭 120 文字だけ。画像・スタンプは種類だけ（本文は空）。取り消された投稿・相手の無い投稿は、ここで終わりにする。
create function public.push_claim(p_limit int default 20)
returns table (outbox_id bigint, message_id uuid, room_id uuid, sender_name text, sender_kind text, kind text, body text,
               subscription_id uuid, endpoint text, p256dh text, auth text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare o record; v_any boolean;
begin
  if p_limit is null or p_limit < 1 or p_limit > 100 then raise exception 'limit must be 1..100' using errcode = '22023'; end if;
  for o in
    select x.id, x.message_id, x.room_id
    from public.push_outbox x
    where x.done_at is null and x.attempts < 3 and x.created_at > now() - interval '1 day'
      and (x.claimed_at is null or x.claimed_at < now() - interval '2 minutes')
    order by x.id
    limit p_limit
    for update skip locked
  loop
    update public.push_outbox set claimed_at = now(), attempts = attempts + 1 where id = o.id;
    v_any := false;
    for outbox_id, message_id, room_id, sender_name, sender_kind, kind, body, subscription_id, endpoint, p256dh, auth in
      select o.id, m.id, m.room_id, sp.display_name, sp.kind, m.kind,
             case when m.kind = 'text' then left(m.body, 120) else '' end,
             s.id, s.endpoint, s.p256dh, s.auth
      from public.messages m
      join public.participants sp on sp.id = m.sender_id
      join public.room_members rm on rm.room_id = m.room_id and rm.state = 'active'
      join public.participants rp on rp.id = rm.participant_id
        and rp.kind = 'human' and rp.status = 'active' and rp.auth_user_id is not null and rp.id <> m.sender_id
      join public.push_subscriptions s on s.participant_id = rp.id
      where m.id = o.message_id and m.deleted_at is null
      order by s.created_at
    loop
      v_any := true;
      return next;
    end loop;
    if not v_any then
      update public.push_outbox set done_at = now() where id = o.id;
    end if;
  end loop;
end $$;

-- 送った結果の記録: 送り終えた送信待ちを終わりにし、届かなくなった端末（404・410）の登録を消す。
-- 終わってから 7 日を過ぎた送信待ちは、ここで片付ける（表が育ち続けないように）。
create function public.push_finish(p_outbox_ids bigint[], p_gone uuid[]) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.push_outbox set done_at = now() where id = any (coalesce(p_outbox_ids, '{}')) and done_at is null;
  delete from public.push_subscriptions where id = any (coalesce(p_gone, '{}'));
  delete from public.push_outbox where done_at < now() - interval '7 days'
     or (done_at is null and created_at < now() - interval '7 days');
end $$;

-- 起こす先の設定（管理 CLI: node scripts/admin.mjs push-hook）。null, null で止める。
create function public.admin_set_push_hook(p_url text, p_secret text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_url is not null and (p_url !~ '^https://' or char_length(p_url) > 500) then
    raise exception 'hook url must be https' using errcode = '22023';
  end if;
  if (p_url is null) <> (p_secret is null) or (p_secret is not null and char_length(p_secret) not between 32 and 200) then
    raise exception 'hook secret must be 32..200 characters (or both null)' using errcode = '22023';
  end if;
  insert into public.push_hook as h (id, url, secret) values (true, p_url, p_secret)
  on conflict (id) do update set url = excluded.url, secret = excluded.secret, updated_at = now();
end $$;

-- ---------------------------------------------------------------- 権限
do $$
declare f text;
begin
  foreach f in array array[
    'public.push_subscribe(text,text,text)',
    'public.push_unsubscribe(text)',
    'public.push_forget_disabled()',
    'public.push_kick()',
    'public.push_enqueue()',
    'public.push_claim(integer)',
    'public.push_finish(bigint[],uuid[])',
    'public.admin_set_push_hook(text,text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
  foreach f in array array['public.push_subscribe(text,text,text)', 'public.push_unsubscribe(text)'] loop
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['public.push_claim(integer)', 'public.push_finish(bigint[],uuid[])', 'public.admin_set_push_hook(text,text)'] loop
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
