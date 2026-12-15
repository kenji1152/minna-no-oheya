-- みんなのお部屋 フェーズ1: テーブル・RLS・送信関数・Realtime通知（docs/design.md §3, §4, §11）
-- 既定は拒否。全テーブルでRLSを有効にし、許可ポリシーだけを書く。
-- 実行先は「ローカルSupabase」または「隔離した検証用DB」のみ。既存の部屋・本番には適用しない。

-- ---------------------------------------------------------------- テーブル
create table public.participants (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('human', 'agent')),
  display_name text not null check (char_length(display_name) between 1 and 40),
  avatar_key   text not null default 'default',
  auth_user_id uuid unique references auth.users (id) on delete restrict,
  status       text not null,
  -- 人: active/disabled（auth_user_idを持てる）。AI: unconnected 固定でログイン不可。
  constraint participants_kind_status check (
    (kind = 'human' and status in ('active', 'disabled'))
    or (kind = 'agent' and status = 'unconnected' and auth_user_id is null)
  )
);

create table public.rooms (
  id       uuid primary key default gen_random_uuid(),
  name     text not null check (char_length(name) between 1 and 60),
  -- 部屋内の連番カウンタ。send_message が行ロックを取って進める（欠番なし・直列化）。
  last_seq bigint not null default 0 check (last_seq >= 0)
);

create table public.room_members (
  room_id        uuid not null references public.rooms (id) on delete cascade,
  participant_id uuid not null references public.participants (id) on delete restrict,
  role           text not null default 'member' check (role in ('owner', 'member')),
  state          text not null default 'active' check (state in ('active', 'left', 'revoked')),
  primary key (room_id, participant_id)
);

create table public.messages (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null references public.rooms (id) on delete restrict,
  sender_id         uuid not null references public.participants (id) on delete restrict,
  seq               bigint not null check (seq >= 1),
  body              text not null,
  created_at        timestamptz not null default now(),
  reply_to_id       uuid,
  client_message_id uuid not null,
  ai_share          boolean not null default false,
  constraint messages_room_seq_unique unique (room_id, seq),
  constraint messages_room_id_unique unique (room_id, id),
  -- 二重送信防止の最終防波堤（§11.1）
  constraint messages_idempotency unique (room_id, sender_id, client_message_id),
  -- 返信先は同じ部屋のみ（複合外部キー）
  constraint messages_reply_same_room foreign key (room_id, reply_to_id)
    references public.messages (room_id, id),
  -- 本文は1〜2,000文字。空白（全角含む）だけは不可。
  constraint messages_body_len check (char_length(body) between 1 and 2000),
  constraint messages_body_not_blank check (body !~ '^[\s　]*$')
);

-- 送信者は人間のみ（AIは表示専用）。直接INSERTされても弾く。
create function public.messages_require_human_sender() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from public.participants p where p.id = new.sender_id and p.kind = 'human') then
    raise exception 'sender must be a human participant' using errcode = '23514';
  end if;
  return new;
end $$;

create trigger messages_human_sender before insert on public.messages
  for each row execute function public.messages_require_human_sender();

-- 送信のみ・編集削除なし（フェーズ1）。変更・削除はDB側でも拒否する。
create function public.messages_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'messages are append-only in phase 1' using errcode = '42501';
end $$;

create trigger messages_no_update before update or delete on public.messages
  for each row execute function public.messages_immutable();

-- ---------------------------------------------------------------- 権限ヘルパー
-- 根拠は「auth.uid() → participants.auth_user_id → 有効な room_members」だけ。
create function public.current_participant_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select p.id from public.participants p
  where p.auth_user_id = (select auth.uid())
    and p.kind = 'human' and p.status = 'active'
$$;

create function public.is_active_human_member(p_room uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.participants p
    join public.room_members m on m.participant_id = p.id
    where p.auth_user_id = (select auth.uid())
      and p.kind = 'human' and p.status = 'active'
      and m.room_id = p_room and m.state = 'active'
  )
$$;

-- Realtimeのトピック名 'room:<uuid>' から部屋を取り出して権限を確認する。
-- 形式が違うトピックは常にfalse（既定拒否）。
create function public.can_read_room_topic(p_topic text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_room uuid;
begin
  if p_topic is null or p_topic !~ '^room:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_room := substr(p_topic, 6)::uuid;
  return public.is_active_human_member(v_room);
end $$;

-- ---------------------------------------------------------------- RLS（既定拒否）
alter table public.participants enable row level security;
alter table public.rooms        enable row level security;
alter table public.room_members enable row level security;
alter table public.messages     enable row level security;

-- 読み取り: 有効な人メンバーだけ。書き込みポリシーは作らない（= 拒否）。
create policy rooms_select on public.rooms
  for select to authenticated using (public.is_active_human_member(id));

create policy room_members_select on public.room_members
  for select to authenticated using (public.is_active_human_member(room_id));

-- 同じ部屋のメンバー（人・AI）のプロフィールだけ見える。
create policy participants_select on public.participants
  for select to authenticated using (
    exists (
      select 1 from public.room_members m
      where m.participant_id = participants.id
        and m.state = 'active'
        and public.is_active_human_member(m.room_id)
    )
  );

create policy messages_select on public.messages
  for select to authenticated using (public.is_active_human_member(room_id));

-- anon・PUBLICには何も渡さない。authenticatedにも書き込み権限は渡さない。
revoke all on public.participants, public.rooms, public.room_members, public.messages from public, anon, authenticated;
grant select on public.rooms, public.room_members, public.messages to authenticated;
-- 認証ユーザーID(auth_user_id)は見せない。列を指定して読む（select * は拒否される）。
grant select (id, kind, display_name, avatar_key, status) on public.participants to authenticated;

-- ヘルパー関数は内部用。クライアントから直接呼ばせない（RLSポリシー内の評価はテーブル所有者権限）。
revoke all on function public.current_participant_id()     from public, anon, authenticated;
revoke all on function public.is_active_human_member(uuid) from public, anon, authenticated;
revoke all on function public.can_read_room_topic(text)    from public, anon, authenticated;
revoke all on function public.messages_require_human_sender() from public, anon, authenticated;
revoke all on function public.messages_immutable()            from public, anon, authenticated;
-- ポリシー式の中で呼ばれるため、authenticatedには実行権限が必要。
grant execute on function public.is_active_human_member(uuid) to authenticated;
grant execute on function public.can_read_room_topic(text)    to authenticated;

-- 「自分はどの参加者か」だけを返す（クライアントが左右の吹き出しを決めるため）。
create function public.whoami() returns uuid
language sql stable security definer set search_path = '' as $$
  select public.current_participant_id()
$$;
revoke all on function public.whoami() from public, anon, authenticated;
grant execute on function public.whoami() to authenticated;

-- ---------------------------------------------------------------- 送信関数（§4.3 / §11.1）
-- 送信者は auth.uid() から確定する。引数にsender_idは無い。
-- 同じ (room, sender, client_message_id) は同じ行を返す（並行2回でも1行・同じid/seq）。
create function public.send_message(
  p_room_id           uuid,
  p_client_message_id uuid,
  p_body              text,
  p_reply_to_id       uuid default null
) returns public.messages
language plpgsql security definer set search_path = '' as $$
declare
  v_sender uuid;
  v_row    public.messages;
  v_seq    bigint;
begin
  v_sender := public.current_participant_id();
  if v_sender is null or not public.is_active_human_member(p_room_id) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  if p_client_message_id is null then
    raise exception 'client_message_id is required' using errcode = '22023';
  end if;

  -- 部屋の行ロックで直列化（§7-2）。以降の重複確認と採番は競合しない。
  perform 1 from public.rooms r where r.id = p_room_id for update;

  select * into v_row from public.messages m
   where m.room_id = p_room_id and m.sender_id = v_sender and m.client_message_id = p_client_message_id;
  if found then
    return v_row;  -- 再送: 保存し直さず既存行を返す
  end if;

  begin
    update public.rooms set last_seq = last_seq + 1 where id = p_room_id returning last_seq into v_seq;
    insert into public.messages (room_id, sender_id, seq, body, reply_to_id, client_message_id)
    values (p_room_id, v_sender, v_seq, p_body, p_reply_to_id, p_client_message_id)
    returning * into v_row;
  exception when unique_violation then
    -- 最終防波堤: 制約違反になった側は読み直して既存行を返す。
    -- （サブトランザクションが巻き戻るので、進めたlast_seqも元に戻り欠番にならない）
    select * into v_row from public.messages m
     where m.room_id = p_room_id and m.sender_id = v_sender and m.client_message_id = p_client_message_id;
    if not found then raise; end if;
  end;
  return v_row;
end $$;

revoke all on function public.send_message(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.send_message(uuid, uuid, text, uuid) to authenticated;

-- ---------------------------------------------------------------- Realtime（§4.4）
-- 保存後に「変更があった」ことだけを非公開Broadcastで送る。本文は載せない（IDとseqのみ）。
create function public.notify_message_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(
    jsonb_build_object('id', new.id, 'seq', new.seq),
    'message_created',
    'room:' || new.room_id::text,
    true  -- private
  );
  return null;
end $$;

revoke all on function public.notify_message_created() from public, anon, authenticated;

create trigger messages_notify after insert on public.messages
  for each row execute function public.notify_message_created();

-- 購読（SELECT）はその部屋の有効な人メンバーだけ。INSERT（クライアントからのBroadcast送信）のポリシーは作らない。
create policy realtime_room_subscribe on realtime.messages
  for select to authenticated
  using (realtime.messages.extension = 'broadcast' and public.can_read_room_topic((select realtime.topic())));
