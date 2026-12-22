-- プロジェクトごとのお部屋（実輝さんの構想・2026-12-22。docs/design.md §20）。既存の表は書き換えず、足すだけ。
--  - 部屋は、その時いる部屋の有効な人が、アプリから作れる（create_room）。メンバーは「今いる部屋の有効なメンバー」をそのまま引き継ぐ
--    （人も AI も。今は4人。増えたら招待で足す）。AI の参加のしかた（agent_room_settings）も引き継ぐ。
--  - AI は部屋を作れない。返事の中で「📁 お部屋を作りますか？「…」」と提案し、人がボタンを押して作る（黒板と同じ考え方）。
--  - 名前は1〜40文字。同じ人が入っている部屋どうしで同じ名前は作らない（二度押しで2つできないように）。1人30部屋まで。
--  - 自分の部屋の一覧（my_rooms）は、最後の投稿が新しい順。未読の数つき（自分以外の、取り消されていない投稿）。
--  - AI に届ける会話の先頭に、部屋の名前を添える（agent_conversation の置き換え。全体は今までどおり 2000 文字まで）。
--  - 大きなお部屋の中に小部屋を置ける（2段まで。実輝さん 12-22「大きなプロジェクトをお部屋として作って、サブ要素もわかるような感じ」）。
--    rooms.parent_id が親。親は「いちばん上の部屋」だけ（小部屋の中に小部屋は作らない）。小部屋のある部屋は、ほかの部屋の中へは移せない。
--    置き場所は後から変えられる（move_room）。どちらの部屋にも自分が入っていることが条件。
-- 古いアプリと新しい DB: 古いアプリは最初の1部屋だけを出す（今までどおり）。新しいアプリと古い DB: my_rooms が無ければ一覧を出さない。

alter table public.rooms add column created_at timestamptz not null default now();
alter table public.rooms add column parent_id uuid references public.rooms(id);
alter table public.rooms add constraint rooms_parent_not_self check (parent_id is null or parent_id <> id);

-- ---------------------------------------------------------------- 部品
-- 前後の空白（全角も）を落とし、改行・連続する空白は1つにまとめる。
create function public.room_name_clean(p_name text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(coalesce(p_name, ''), '[[:space:]　]+', ' ', 'g'), '^ | $', '', 'g')
$$;

-- 自分（ログイン中の有効な人）が、有効なメンバーとして入っている部屋の数。
create function public.room_count_of(p_me uuid) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.room_members m where m.participant_id = p_me and m.state = 'active'
$$;

-- 親にしてよい部屋か: 自分が人として入っている、いちばん上の部屋（null は「いちばん上に置く」なので可）。
create function public.room_parent_ok(p_parent uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_parent is null or (
    public.is_active_human_member(p_parent)
    and exists (select 1 from public.rooms r where r.id = p_parent and r.parent_id is null))
$$;

-- ---------------------------------------------------------------- 自分の部屋の一覧
create function public.my_rooms()
returns table (id uuid, name text, parent_id uuid, created_at timestamptz, last_at timestamptz, unread int)
language plpgsql stable security definer set search_path = '' as $$
declare v_me uuid := public.current_participant_id();
begin
  if v_me is null then return; end if;
  return query
    select r.id, r.name, r.parent_id, r.created_at,
      (select max(x.created_at) from public.messages x where x.room_id = r.id) as last_at,
      (select count(*)::int from public.messages x
        where x.room_id = r.id and x.seq > coalesce(rs.last_read_seq, 0)
          and x.sender_id <> v_me and x.deleted_at is null) as unread
    from public.room_members m
    join public.rooms r on r.id = m.room_id
    left join public.room_read_state rs on rs.room_id = r.id and rs.participant_id = v_me
    where m.participant_id = v_me and m.state = 'active'
    order by coalesce((select max(x.created_at) from public.messages x where x.room_id = r.id), r.created_at) desc, r.name, r.id;
end $$;

-- ---------------------------------------------------------------- 部屋を作る
-- p_from_room: 今いる部屋。そこの有効なメンバー（人も AI も）と、AI の参加のしかたを引き継ぐ。作った人は owner。
-- p_parent: 置き場所（大きなお部屋）。null ならいちばん上。
create function public.create_room(p_name text, p_from_room uuid, p_parent uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_me   uuid := public.current_participant_id();
  v_name text := public.room_name_clean(p_name);
  v_id   uuid;
begin
  if v_me is null or not public.is_active_human_member(p_from_room) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  if char_length(v_name) not between 1 and 40 then
    raise exception 'room name must be 1..40 characters' using errcode = '22023';
  end if;
  if not public.room_parent_ok(p_parent) then
    raise exception 'parent must be a top-level room you are in' using errcode = '22023';
  end if;
  -- 同じ人が同時に2つ作ろうとしたときも、名前の重なりと上限を正しく数えられるように、自分の行で順番待ちにする
  perform 1 from public.participants p where p.id = v_me for update;
  if exists (
    select 1 from public.room_members m join public.rooms r on r.id = m.room_id
    where m.participant_id = v_me and m.state = 'active' and lower(r.name) = lower(v_name)
  ) then
    raise exception 'room name already used' using errcode = '23505';
  end if;
  if public.room_count_of(v_me) >= 30 then
    raise exception 'too many rooms' using errcode = '54000';
  end if;

  insert into public.rooms (name, parent_id) values (v_name, p_parent) returning rooms.id into v_id;
  insert into public.room_members (room_id, participant_id, role, state)
    select v_id, m.participant_id, case when m.participant_id = v_me then 'owner' else 'member' end, 'active'
    from public.room_members m
    where m.room_id = p_from_room and m.state = 'active';
  insert into public.agent_room_settings (room_id, enabled, mode)
    select v_id, s.enabled, s.mode from public.agent_room_settings s where s.room_id = p_from_room;

  perform public.notify_room_members(v_id, 'rooms_changed', jsonb_build_object('room_id', v_id));
  return v_id;
end $$;

-- ---------------------------------------------------------------- 名前を変える
create function public.rename_room(p_room_id uuid, p_name text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_me   uuid := public.current_participant_id();
  v_name text := public.room_name_clean(p_name);
begin
  if v_me is null or not public.is_active_human_member(p_room_id) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  if char_length(v_name) not between 1 and 40 then
    raise exception 'room name must be 1..40 characters' using errcode = '22023';
  end if;
  perform 1 from public.participants p where p.id = v_me for update;
  if exists (
    select 1 from public.room_members m join public.rooms r on r.id = m.room_id
    where m.participant_id = v_me and m.state = 'active' and r.id <> p_room_id and lower(r.name) = lower(v_name)
  ) then
    raise exception 'room name already used' using errcode = '23505';
  end if;
  update public.rooms set name = v_name where id = p_room_id;
  perform public.notify_room_members(p_room_id, 'rooms_changed', jsonb_build_object('room_id', p_room_id));
  return true;
end $$;

-- ---------------------------------------------------------------- 置き場所を変える
-- p_parent: 新しい親（いちばん上の部屋）。null ならいちばん上へ。小部屋のある部屋は、ほかの部屋の中へは移せない（2段まで）。
create function public.move_room(p_room_id uuid, p_parent uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := public.current_participant_id();
begin
  if v_me is null or not public.is_active_human_member(p_room_id) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  if p_parent = p_room_id or not public.room_parent_ok(p_parent) then
    raise exception 'parent must be a top-level room you are in' using errcode = '22023';
  end if;
  perform 1 from public.rooms r where r.id = p_room_id for update;
  if p_parent is not null and exists (select 1 from public.rooms c where c.parent_id = p_room_id) then
    raise exception 'room has sub rooms' using errcode = '22023';
  end if;
  update public.rooms set parent_id = p_parent where id = p_room_id;
  perform public.notify_room_members(p_room_id, 'rooms_changed', jsonb_build_object('room_id', p_room_id));
  return true;
end $$;

-- ---------------------------------------------------------------- AI に届ける会話（部屋の名前を先頭に）
create or replace function public.agent_conversation(p_room uuid, p_from bigint, p_to bigint) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_head  text;
  v_board text := public.agent_board_text(p_room);
begin
  select '（部屋: ' || coalesce(pr.name || ' ＞ ', '') || r.name || '）' into v_head
    from public.rooms r left join public.rooms pr on pr.id = r.parent_id where r.id = p_room;
  if v_board is not null then v_head := coalesce(v_head || E'\n', '') || v_board; end if;
  if v_head is null then return public.agent_conversation_within(p_room, p_from, p_to, 2000); end if;
  return v_head || E'\n' || public.agent_conversation_within(p_room, p_from, p_to, 2000 - char_length(v_head) - 1);
end $$;

-- ---------------------------------------------------------------- 権限（既定は拒否。PUBLIC の既定の実行権限も外す）
revoke all on function public.room_name_clean(text) from public, anon, authenticated, service_role;
revoke all on function public.room_count_of(uuid) from public, anon, authenticated, service_role;
revoke all on function public.my_rooms() from public, anon, authenticated, service_role;
revoke all on function public.room_parent_ok(uuid) from public, anon, authenticated, service_role;
revoke all on function public.move_room(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.create_room(text, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.rename_room(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.agent_conversation(uuid, bigint, bigint) from public, anon, authenticated, service_role;
-- 画面（ログイン中の人）用。中で有効な人メンバーかを確かめる。
grant execute on function public.my_rooms() to authenticated;
grant execute on function public.create_room(text, uuid, uuid) to authenticated;
grant execute on function public.move_room(uuid, uuid) to authenticated;
grant execute on function public.rename_room(uuid, text) to authenticated;
