-- 黒板（部屋の「決まったこと」を貼る板。実輝さんの構想・2026-12-22。docs/design.md §19）。既存の表は書き換えず、足すだけ。
--  - 貼る・「済んだ」にする・戻す・はがすのは、その部屋の有効な人だけ。AI は貼れない（返事の中で「貼りますか？」と提案するだけ）。
--  - 貼ってあるもの（済んでいないもの）は1部屋10枚まで。1枚200文字まで。
--  - AI に届ける会話の先頭に、今の黒板を添える（agent_conversation の置き換え）。全体の長さは今までどおり 2000 文字まで。
-- 古いアプリと新しい DB: 古いアプリは黒板を出さない（AI には黒板が届く）。新しいアプリと古い DB: room_board が無ければ黒板を出さない。

create table public.board_notes (
  id                uuid primary key default gen_random_uuid(),
  room_id           uuid not null references public.rooms (id) on delete cascade,
  body              text not null,
  source_message_id uuid references public.messages (id) on delete set null,
  created_by        uuid not null references public.participants (id) on delete restrict,
  created_at        timestamptz not null default now(),
  done_at           timestamptz,
  done_by           uuid references public.participants (id) on delete restrict,
  constraint board_notes_body_valid check (char_length(body) between 1 and 200 and body !~ '^[[:space:]　]*$'),
  constraint board_notes_done_pair check ((done_at is null) = (done_by is null))
);
create index board_notes_room_idx on public.board_notes (room_id, done_at, created_at);
alter table public.board_notes enable row level security;
-- 画面からは直接読み書きさせない（ポリシーを作らない＝拒否）。読むのは room_board、書くのは board_add / board_set_done / board_remove だけ。
revoke all on public.board_notes from public, anon, authenticated, service_role;
-- 会話ログ（k Park の Mac で動く読み取り専用の道具）が、管理用キーで読めるように
grant select on public.board_notes to service_role;

-- ---------------------------------------------------------------- 部品
-- 前後の空白（全角も）を落とし、改行は1行にまとめる。
create function public.board_clean(p_body text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(coalesce(p_body, ''), '[\r\n\t]+', ' ', 'g'), '^[[:space:]　]+|[[:space:]　]+$', '', 'g')
$$;

-- 部屋の行をロックして、その部屋の黒板の変更を順番にする。ログイン中の人が有効な人メンバーでなければ拒否。
create function public.board_lock_room(p_room uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := public.current_participant_id();
begin
  if v_me is null or p_room is null or not public.is_active_human_member(p_room) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  perform 1 from public.rooms r where r.id = p_room for update;
  return v_me;
end $$;

-- 貼ってある枚数（済んでいないもの）
create function public.board_open_count(p_room uuid) returns int
language sql stable security definer set search_path = '' as $$
  select count(*)::int from public.board_notes n where n.room_id = p_room and n.done_at is null
$$;

-- ---------------------------------------------------------------- 見る
-- 貼ってあるもの（古い順）と、済んだもの（新しい順に20枚）。その部屋の有効な人だけが取れる（ほかの人には空）。
create function public.room_board(p_room_id uuid)
returns table (id uuid, body text, created_by uuid, created_at timestamptz, done_at timestamptz, done_by uuid, source_message_id uuid)
language sql stable security definer set search_path = '' as $$
  select * from (
    (select n.id, n.body, n.created_by, n.created_at, n.done_at, n.done_by, n.source_message_id
       from public.board_notes n where n.room_id = p_room_id and n.done_at is null order by n.created_at, n.id)
    union all
    (select n.id, n.body, n.created_by, n.created_at, n.done_at, n.done_by, n.source_message_id
       from public.board_notes n where n.room_id = p_room_id and n.done_at is not null order by n.done_at desc, n.id limit 20)
  ) x
  where public.is_active_human_member(p_room_id)
$$;

-- ---------------------------------------------------------------- 貼る・済んだ・戻す・はがす
-- 貼る。元の投稿（任意）は同じ部屋のものだけ。戻り値: 貼った札の id。
create function public.board_add(p_room_id uuid, p_body text, p_source_message_id uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid;
  v_body text := public.board_clean(p_body);
  v_id uuid;
begin
  v_me := public.board_lock_room(p_room_id);
  if char_length(v_body) < 1 or char_length(v_body) > 200 then
    raise exception 'board note must be 1..200 characters' using errcode = '22023';
  end if;
  if p_source_message_id is not null and not exists (
    select 1 from public.messages m where m.id = p_source_message_id and m.room_id = p_room_id) then
    raise exception 'source message is not in this room' using errcode = '22023';
  end if;
  if public.board_open_count(p_room_id) >= 10 then
    raise exception 'board is full' using errcode = '54000';
  end if;
  insert into public.board_notes (room_id, body, source_message_id, created_by)
  values (p_room_id, v_body, p_source_message_id, v_me) returning board_notes.id into v_id;
  perform public.notify_room_members(p_room_id, 'board_changed', jsonb_build_object('room_id', p_room_id));
  return v_id;
end $$;

-- 「済んだ」にする（p_done = true）・貼り直す（false）。同じ状態なら何もしない。貼り直しも10枚まで。
create function public.board_set_done(p_note_id uuid, p_done boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_room uuid;
  v_me uuid;
  v_done timestamptz;
begin
  select n.room_id into v_room from public.board_notes n where n.id = p_note_id;
  -- 見つからない札と、ほかの部屋の札は、区別せず「権限なし」にする
  v_me := public.board_lock_room(v_room);
  select n.done_at into v_done from public.board_notes n where n.id = p_note_id for update;
  if not found then raise exception 'not a member of this room' using errcode = '42501'; end if;
  if p_done and v_done is null then
    update public.board_notes set done_at = now(), done_by = v_me where id = p_note_id;
  elsif not coalesce(p_done, false) and v_done is not null then
    if public.board_open_count(v_room) >= 10 then
      raise exception 'board is full' using errcode = '54000';
    end if;
    update public.board_notes set done_at = null, done_by = null where id = p_note_id;
  else
    return;
  end if;
  perform public.notify_room_members(v_room, 'board_changed', jsonb_build_object('room_id', v_room));
end $$;

-- はがす（間違えて貼ったもの）。
create function public.board_remove(p_note_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_room uuid;
begin
  select n.room_id into v_room from public.board_notes n where n.id = p_note_id;
  perform public.board_lock_room(v_room);
  delete from public.board_notes n where n.id = p_note_id;
  if not found then raise exception 'not a member of this room' using errcode = '42501'; end if;
  perform public.notify_room_members(v_room, 'board_changed', jsonb_build_object('room_id', v_room));
end $$;

-- ---------------------------------------------------------------- AI に届ける会話に、黒板を添える
-- 今の黒板（貼ってあるもの・古い順）の文。1枚120文字まで、全体で600文字まで。無ければ null。
create function public.agent_board_text(p_room uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  c_total constant int := 600;
  c_each  constant int := 120;
  h       constant text := '（黒板: この部屋で決まったこと。部屋の人が貼ったもの・参考）';
  v_lines text[] := '{}';
  v_used  int := char_length(h);
  v_line  text;
  v_left  int := 0;
  r record;
begin
  for r in
    select n.body, p.display_name, n.created_at
    from public.board_notes n join public.participants p on p.id = n.created_by
    where n.room_id = p_room and n.done_at is null
    order by n.created_at, n.id
  loop
    v_line := '・' || case when char_length(r.body) > c_each then left(r.body, c_each - 1) || '…' else r.body end
      || '（' || r.display_name || '・' || to_char(r.created_at at time zone 'Asia/Tokyo', 'FMMM/FMDD') || '）';
    if v_used + 1 + char_length(v_line) > c_total - 20 then
      v_left := v_left + 1;
    else
      v_lines := v_lines || v_line;
      v_used := v_used + 1 + char_length(v_line);
    end if;
  end loop;
  if array_length(v_lines, 1) is null and v_left = 0 then return null; end if;
  if v_left > 0 then v_lines := v_lines || format('（ほか %s 枚は長さの上限のため省略）', v_left); end if;
  return array_to_string(array_prepend(h, v_lines), E'\n');
end $$;

-- 会話の文（0006 の agent_conversation と同じ作り）。全体の長さの上限を引数で受け取る。
create function public.agent_conversation_within(p_room uuid, p_from bigint, p_to bigint, p_total int) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  c_total   constant int := p_total;
  c_each    constant int := 400;
  c_new     constant int := 40;
  c_ctx     constant int := 3;
  h_ctx     constant text := '（前の会話・参考）';
  h_new     constant text := '（ここから、まだ読んでいない投稿）';
  v_new     text[] := '{}';
  v_ctx     text[] := '{}';
  v_used    int;
  v_skipped int := 0;
  v_line    text;
  v_note    text;
  r record;
begin
  v_used := char_length(h_new) + 1;
  for r in
    select m.kind, m.body, p.display_name, p.kind as pkind
    from public.messages m join public.participants p on p.id = m.sender_id
    where m.room_id = p_room and m.seq > p_from and m.seq <= p_to and m.deleted_at is null
    order by m.seq desc
  loop
    v_line := public.agent_line(r.display_name, r.pkind, r.kind, r.body, c_each);
    if array_length(v_new, 1) >= c_new or v_used + char_length(v_line) + 1 > c_total - 40 then
      v_skipped := v_skipped + 1;
    else
      v_new := array_prepend(v_line, v_new);
      v_used := v_used + char_length(v_line) + 1;
    end if;
  end loop;
  if v_skipped > 0 then
    v_note := format('（これより前の未読 %s 件は長さの上限のため省略）', v_skipped);
    v_new := array_prepend(v_note, v_new);
    v_used := v_used + char_length(v_note) + 1;
  else
    v_used := v_used + char_length(h_ctx) + 1;
    for r in
      select m.kind, m.body, p.display_name, p.kind as pkind
      from public.messages m join public.participants p on p.id = m.sender_id
      where m.room_id = p_room and m.seq <= p_from and m.deleted_at is null
      order by m.seq desc limit c_ctx
    loop
      v_line := public.agent_line(r.display_name, r.pkind, r.kind, r.body, c_each);
      exit when v_used + char_length(v_line) + 1 > c_total;
      v_ctx := array_prepend(v_line, v_ctx);
      v_used := v_used + char_length(v_line) + 1;
    end loop;
  end if;
  return array_to_string(
    case when array_length(v_ctx, 1) > 0 then array_prepend(h_ctx, v_ctx) else '{}'::text[] end
      || array_prepend(h_new, v_new), E'\n');
end $$;

-- 置き換え: 黒板（あれば）＋ 会話。全体で 2000 文字まで（ラバちゃんのメールの上限と同じ）。黒板が無ければ今までと同じ文。
create or replace function public.agent_conversation(p_room uuid, p_from bigint, p_to bigint) returns text
language plpgsql stable security definer set search_path = '' as $$
declare v_board text := public.agent_board_text(p_room);
begin
  if v_board is null then return public.agent_conversation_within(p_room, p_from, p_to, 2000); end if;
  return v_board || E'\n' || public.agent_conversation_within(p_room, p_from, p_to, 2000 - char_length(v_board) - 1);
end $$;

-- ---------------------------------------------------------------- 権限（既定は拒否。PUBLIC の既定の実行権限も外す）
revoke all on function public.board_clean(text) from public, anon, authenticated, service_role;
revoke all on function public.board_lock_room(uuid) from public, anon, authenticated, service_role;
revoke all on function public.board_open_count(uuid) from public, anon, authenticated, service_role;
revoke all on function public.room_board(uuid) from public, anon, authenticated, service_role;
revoke all on function public.board_add(uuid, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.board_set_done(uuid, boolean) from public, anon, authenticated, service_role;
revoke all on function public.board_remove(uuid) from public, anon, authenticated, service_role;
revoke all on function public.agent_board_text(uuid) from public, anon, authenticated, service_role;
revoke all on function public.agent_conversation_within(uuid, bigint, bigint, integer) from public, anon, authenticated, service_role;
revoke all on function public.agent_conversation(uuid, bigint, bigint) from public, anon, authenticated, service_role;
-- 画面（ログイン中の人）用。中で有効な人メンバーかを確かめる。
grant execute on function public.room_board(uuid) to authenticated;
grant execute on function public.board_add(uuid, text, uuid) to authenticated;
grant execute on function public.board_set_done(uuid, boolean) to authenticated;
grant execute on function public.board_remove(uuid) to authenticated;
