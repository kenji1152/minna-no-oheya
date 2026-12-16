-- みんなのお部屋 フェーズ2: 管理者による個別招待・有効化・無効化・購読の失効（docs/design.md §12）
-- 実行先は「ローカルSupabase」または「隔離した検証用DB」のみ。既存の部屋・本番には適用しない。
-- 原則: 既定は拒否。アクセスの根拠は今まで通り
--   auth.uid() → participants.auth_user_id → participants.status='active' かつ room_members.state='active'
-- だけ。招待・準備済み・取り消し・期限切れは、このどれも満たさないので自動的に拒否される。
-- 管理操作（招待〜無効化）は service_role だけが実行できる関数に閉じる。ブラウザ（anon/authenticated）からは呼べない。

-- ---------------------------------------------------------------- 部屋メンバーの状態に「招待中」を追加
-- invited: 招待を用意しただけ（アクセス不可）。active: 有効。left: 退会。revoked: 取り消し/無効化。
alter table public.room_members drop constraint room_members_state_check;
alter table public.room_members add constraint room_members_state_check
  check (state in ('invited', 'active', 'left', 'revoked'));

-- ---------------------------------------------------------------- 招待（管理者専用。RLSで全拒否）
-- 状態: preparing(準備途中) → ready(認証アカウントを結びつけ済み・まだ入れない) → activated(有効化済み)
--       preparing/ready → revoked(取り消し)。preparing/ready で期限が過ぎれば expired。
-- 「招待の取り消し」と「入室後の無効化」は別操作（activated になった後は取り消しではなく無効化を使う）。
create table public.invitations (
  id             uuid primary key default gen_random_uuid(),
  room_id        uuid not null references public.rooms (id) on delete restrict,
  -- 管理者が付ける識別子（人に見せない）。同じ (部屋, handle) の再処理は同じ招待を返す＝二重登録しない。
  handle         text not null check (handle ~ '^[a-z0-9][a-z0-9-]{1,38}$'),
  participant_id uuid not null unique references public.participants (id) on delete restrict,
  -- AuthのユーザーID（メールアドレスではない）。クリーンアップ後はNULLに戻る。
  auth_user_id   uuid unique references auth.users (id) on delete restrict,
  state          text not null default 'preparing'
                   check (state in ('preparing', 'ready', 'activated', 'revoked', 'expired')),
  expires_at     timestamptz not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint invitations_room_handle unique (room_id, handle),
  constraint invitations_preparing_unbound check (state <> 'preparing' or auth_user_id is null),
  constraint invitations_ready_bound check (state <> 'ready' or auth_user_id is not null)
);

-- ---------------------------------------------------------------- 変更ログ（時刻・内部ID・変更種別だけ）
-- メールアドレス・パスワード・鍵・本文は列として持たない。追記のみ。
create table public.access_audit (
  id             bigint generated always as identity primary key,
  at             timestamptz not null default now(),
  kind           text not null check (kind in (
                   'invite_prepared', 'auth_bound', 'activated', 'invite_revoked', 'invite_expired',
                   'deactivated', 'reactivated', 'auth_unbound')),
  participant_id uuid,
  room_id        uuid,
  invitation_id  uuid
);

create function public.access_audit_append_only() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'access_audit is append-only' using errcode = '42501';
end $$;
create trigger access_audit_no_change before update or delete on public.access_audit
  for each row execute function public.access_audit_append_only();

alter table public.invitations  enable row level security;
alter table public.access_audit enable row level security;
-- ポリシーは作らない（= authenticated/anon は読めない・書けない）。service_role の関数だけが触る。
revoke all on public.invitations, public.access_audit from public, anon, authenticated;
revoke all on function public.access_audit_append_only() from public, anon, authenticated;

-- ---------------------------------------------------------------- 管理操作（service_role 専用）
-- 共通: security definer + search_path 固定。失敗は例外で終わり、途中までの変更は残らない（未許可のまま止まる）。

create function public.admin_audit(p_kind text, p_participant uuid, p_room uuid, p_invitation uuid) returns void
language sql security definer set search_path = '' as $$
  insert into public.access_audit (kind, participant_id, room_id, invitation_id) values (p_kind, p_participant, p_room, p_invitation)
$$;

-- 1) 招待を用意する。participants（無効）・room_members（invited）・invitations（preparing）を作る。
--    同じ (部屋, handle) をもう一度渡しても何も増やさず、今の招待をそのまま返す（取り消し済み・期限切れも復活させない）。
create function public.admin_prepare_invitation(
  p_room_id      uuid,
  p_handle       text,
  p_display_name text,
  p_avatar_key   text default 'default',
  p_ttl          interval default interval '7 days'
) returns public.invitations
language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.invitations;
  v_pid uuid;
begin
  if p_ttl <= interval '0' or p_ttl > interval '30 days' then
    raise exception 'ttl must be within 30 days' using errcode = '22023';
  end if;
  -- 同じ招待の同時処理を直列化する
  perform pg_advisory_xact_lock(hashtextextended(p_room_id::text || ':' || coalesce(p_handle, ''), 0));
  select * into v_inv from public.invitations i where i.room_id = p_room_id and i.handle = p_handle;
  if found then return v_inv; end if;
  if not exists (select 1 from public.rooms r where r.id = p_room_id) then
    raise exception 'room not found' using errcode = '23503';
  end if;

  insert into public.participants (kind, display_name, avatar_key, status)
    values ('human', p_display_name, coalesce(p_avatar_key, 'default'), 'disabled') returning id into v_pid;
  insert into public.room_members (room_id, participant_id, role, state) values (p_room_id, v_pid, 'member', 'invited');
  insert into public.invitations (room_id, handle, participant_id, expires_at)
    values (p_room_id, p_handle, v_pid, now() + p_ttl) returning * into v_inv;
  perform public.admin_audit('invite_prepared', v_pid, p_room_id, v_inv.id);
  return v_inv;
end $$;

-- 2) 認証アカウント（AuthのユーザーID）をこの招待に結びつける。メールアドレスは使わない。
--    そのAuthユーザーが「この招待のために作られた」印（app_metadata.invitation_id。ユーザー本人は書き換えられない）を持つときだけ通る。
--    すでに別のIDが結びついていたら上書きしない。同じIDなら何もしない。
create function public.admin_bind_auth_user(p_invitation_id uuid, p_auth_user_id uuid) returns public.invitations
language plpgsql security definer set search_path = '' as $$
declare v_inv public.invitations;
begin
  select * into v_inv from public.invitations i where i.id = p_invitation_id for update;
  if not found then raise exception 'invitation not found' using errcode = 'P0002'; end if;
  if v_inv.auth_user_id is not null then
    if v_inv.auth_user_id = p_auth_user_id and v_inv.state in ('ready', 'activated') then return v_inv; end if;
    raise exception 'invitation is already bound to a different auth user' using errcode = '42501';
  end if;
  if v_inv.state <> 'preparing' then raise exception 'invitation is %, cannot bind', v_inv.state using errcode = '42501'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation expired' using errcode = '42501'; end if;
  if not exists (
    select 1 from auth.users u
    where u.id = p_auth_user_id and u.raw_app_meta_data ->> 'invitation_id' = p_invitation_id::text
  ) then
    raise exception 'auth user was not created for this invitation' using errcode = '42501';
  end if;

  update public.participants set auth_user_id = p_auth_user_id where id = v_inv.participant_id;  -- 1人1アカウント（unique）
  update public.invitations set auth_user_id = p_auth_user_id, state = 'ready', updated_at = now()
    where id = v_inv.id returning * into v_inv;
  perform public.admin_audit('auth_bound', v_inv.participant_id, v_inv.room_id, v_inv.id);
  return v_inv;
end $$;

-- 3) 有効化。ready で期限内のときだけ。participants を active、room_members を active にする。権限は常に 'member'。
--    すでに activated なら何も変えずに返す（無効化した人を、この再処理で勝手に戻さない）。
create function public.admin_activate_invitation(p_invitation_id uuid) returns public.invitations
language plpgsql security definer set search_path = '' as $$
declare v_inv public.invitations; v_n int;
begin
  select * into v_inv from public.invitations i where i.id = p_invitation_id for update;
  if not found then raise exception 'invitation not found' using errcode = 'P0002'; end if;
  if v_inv.state = 'activated' then return v_inv; end if;
  if v_inv.state <> 'ready' then raise exception 'invitation is %, cannot activate', v_inv.state using errcode = '42501'; end if;
  if v_inv.expires_at <= now() then raise exception 'invitation expired' using errcode = '42501'; end if;

  update public.room_members set state = 'active'
    where room_id = v_inv.room_id and participant_id = v_inv.participant_id and state = 'invited';
  get diagnostics v_n = row_count;
  if v_n <> 1 then raise exception 'room membership is not in invited state' using errcode = '42501'; end if;
  update public.participants set status = 'active' where id = v_inv.participant_id;
  update public.invitations set state = 'activated', updated_at = now() where id = v_inv.id returning * into v_inv;
  perform public.admin_audit('activated', v_inv.participant_id, v_inv.room_id, v_inv.id);
  return v_inv;
end $$;

-- 4) 招待の取り消し（入室前だけ）。入室後の人は「無効化」を使う。
create function public.admin_revoke_invitation(p_invitation_id uuid) returns public.invitations
language plpgsql security definer set search_path = '' as $$
declare v_inv public.invitations;
begin
  select * into v_inv from public.invitations i where i.id = p_invitation_id for update;
  if not found then raise exception 'invitation not found' using errcode = 'P0002'; end if;
  if v_inv.state = 'revoked' then return v_inv; end if;
  if v_inv.state not in ('preparing', 'ready') then
    raise exception 'invitation is %, use deactivate for members who already joined', v_inv.state using errcode = '42501';
  end if;
  update public.room_members set state = 'revoked'
    where room_id = v_inv.room_id and participant_id = v_inv.participant_id and state = 'invited';
  update public.invitations set state = 'revoked', updated_at = now() where id = v_inv.id returning * into v_inv;
  perform public.admin_audit('invite_revoked', v_inv.participant_id, v_inv.room_id, v_inv.id);
  return v_inv;
end $$;

-- 5) 期限切れの掃除。preparing/ready で期限を過ぎた招待を expired にする（アクセスは元々できない）。
create function public.admin_expire_stale() returns int
language plpgsql security definer set search_path = '' as $$
declare r public.invitations; n int := 0;
begin
  for r in select * from public.invitations i where i.state in ('preparing', 'ready') and i.expires_at <= now() for update loop
    update public.room_members set state = 'revoked'
      where room_id = r.room_id and participant_id = r.participant_id and state = 'invited';
    update public.invitations set state = 'expired', updated_at = now() where id = r.id;
    perform public.admin_audit('invite_expired', r.participant_id, r.room_id, r.id);
    n := n + 1;
  end loop;
  return n;
end $$;

-- 6) 無効化（入室後）。人を disabled にし、有効な部屋メンバーをすべて revoked（または left）にする。
--    投稿・順番・表示名は残す（行は消さない）。これ以降、読み取り・送信・購読・通知の宛先から外れる。
create function public.admin_deactivate_member(p_participant_id uuid, p_state text default 'revoked') returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int; r record;
begin
  if p_state not in ('revoked', 'left') then raise exception 'state must be revoked or left' using errcode = '22023'; end if;
  perform 1 from public.participants p where p.id = p_participant_id and p.kind = 'human' for update;
  if not found then raise exception 'participant not found' using errcode = 'P0002'; end if;
  update public.participants set status = 'disabled' where id = p_participant_id and status <> 'disabled';
  v_n := 0;
  for r in
    update public.room_members set state = p_state
      where participant_id = p_participant_id and state = 'active' returning room_id
  loop
    v_n := v_n + 1;
    perform public.admin_audit('deactivated', p_participant_id, r.room_id, null);
  end loop;
  return v_n;
end $$;

-- 7) 再有効化（無効化・退会した人を戻す）。結びつき済みの認証アカウントがあり、招待が activated（または招待を介さない既存メンバー）のときだけ。
--    招待の取り消し・期限切れで一度も入っていない人は戻せない（新しい招待を用意する）。
create function public.admin_reactivate_member(p_participant_id uuid, p_room_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_p public.participants; v_m public.room_members; v_inv public.invitations; v_inv_id uuid;
begin
  select * into v_p from public.participants p where p.id = p_participant_id and p.kind = 'human' for update;
  if not found then raise exception 'participant not found' using errcode = 'P0002'; end if;
  select * into v_m from public.room_members m where m.room_id = p_room_id and m.participant_id = p_participant_id for update;
  if not found then raise exception 'not a member of this room' using errcode = 'P0002'; end if;
  if v_m.state = 'active' and v_p.status = 'active' then return 'already active'; end if;
  if v_m.state not in ('left', 'revoked') then raise exception 'member is %, use activate for invitations', v_m.state using errcode = '42501'; end if;
  if v_p.auth_user_id is null then raise exception 'no auth account is bound' using errcode = '42501'; end if;
  select * into v_inv from public.invitations i where i.participant_id = p_participant_id;
  if found then
    v_inv_id := v_inv.id;
    if v_inv.state <> 'activated' then raise exception 'invitation is %, cannot reactivate', v_inv.state using errcode = '42501'; end if;
  end if;
  update public.participants set status = 'active' where id = p_participant_id;
  update public.room_members set state = 'active' where room_id = p_room_id and participant_id = p_participant_id;
  perform public.admin_audit('reactivated', p_participant_id, p_room_id, v_inv_id);
  return 'reactivated';
end $$;

-- 8) 片付け用: 認証アカウントとの結びつきを外す（無効な人だけ）。投稿は残る。この後で認証側のユーザーを削除できる。
create function public.admin_unbind_auth_user(p_participant_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_p public.participants; v_old uuid;
begin
  select * into v_p from public.participants p where p.id = p_participant_id and p.kind = 'human' for update;
  if not found then raise exception 'participant not found' using errcode = 'P0002'; end if;
  if v_p.status <> 'disabled' or exists (select 1 from public.room_members m where m.participant_id = p_participant_id and m.state = 'active') then
    raise exception 'deactivate the member first' using errcode = '42501';
  end if;
  v_old := v_p.auth_user_id;
  if v_old is null then return null; end if;
  update public.participants set auth_user_id = null where id = p_participant_id;
  update public.invitations set auth_user_id = null, updated_at = now() where participant_id = p_participant_id;
  perform public.admin_audit('auth_unbound', p_participant_id, null, null);
  return v_old;
end $$;

-- 関数はservice_roleだけが実行できる（Supabaseは新規関数にanon/authenticatedの実行権限を自動で付けるので、明示的に外す）。
do $$
declare f text;
begin
  foreach f in array array[
    'public.admin_audit(text,uuid,uuid,uuid)',
    'public.admin_prepare_invitation(uuid,text,text,text,interval)',
    'public.admin_bind_auth_user(uuid,uuid)',
    'public.admin_activate_invitation(uuid)',
    'public.admin_revoke_invitation(uuid)',
    'public.admin_expire_stale()',
    'public.admin_deactivate_member(uuid,text)',
    'public.admin_reactivate_member(uuid,uuid)',
    'public.admin_unbind_auth_user(uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ---------------------------------------------------------------- Realtime: 購読の失効（フェーズ1から変わる点）
-- フェーズ1: 部屋ごとの共有トピック room:<id>。購読の可否は接続時に確認され、接続中はキャッシュされうる
--            → 無効化後も、すでに購読中の画面に通知（IDとseq）が届き続ける恐れがある。
-- フェーズ2: 宛先ごとのトピック member:<participant_id>。通知を送るたびに、その瞬間に有効なメンバーだけへ送る。
--            無効化した瞬間（コミット）から、その人の宛先には何も送られない。購読の認可キャッシュに依存しない。
--            新規・再接続の購読も、無効化後はRLSで拒否される。
drop policy realtime_room_subscribe on realtime.messages;
drop function public.can_read_room_topic(text);

create function public.can_subscribe_member_topic(p_topic text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_pid uuid;
begin
  if p_topic is null or p_topic !~ '^member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_pid := substr(p_topic, 8)::uuid;
  return exists (
    select 1
    from public.participants p
    where p.id = v_pid
      and p.auth_user_id = (select auth.uid())      -- 自分の宛先だけ
      and p.kind = 'human' and p.status = 'active'
      and exists (select 1 from public.room_members m where m.participant_id = p.id and m.state = 'active')
  );
end $$;
revoke all on function public.can_subscribe_member_topic(text) from public, anon, authenticated;
grant execute on function public.can_subscribe_member_topic(text) to authenticated;

-- 通知は本文なし（部屋ID・投稿ID・seqだけ）。その部屋で今有効な人メンバー全員の宛先へ送る。
create or replace function public.notify_message_created() returns trigger
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in
    select p.id
    from public.room_members m
    join public.participants p on p.id = m.participant_id
    where m.room_id = new.room_id and m.state = 'active'
      and p.kind = 'human' and p.status = 'active' and p.auth_user_id is not null
  loop
    perform realtime.send(
      jsonb_build_object('room_id', new.room_id, 'id', new.id, 'seq', new.seq),
      'message_created',
      'member:' || r.id::text,
      true  -- private
    );
  end loop;
  return null;
end $$;

create policy realtime_member_subscribe on realtime.messages
  for select to authenticated
  using (realtime.messages.extension = 'broadcast' and public.can_subscribe_member_topic((select realtime.topic())));
