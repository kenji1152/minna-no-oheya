-- みんなのお部屋 フェーズ3-6: 画像送信（docs/design.md §13.6）。ローカルのSupabase Storageだけを使う。
-- 置き場は非公開バケット room-images。見られるのは「その部屋の今の有効メンバー」だけ（RLS）。
-- 画像のパスは  <部屋ID>/<送信者のID>/<UUID>.<jpg|png|webp>  に固定する（他人の場所・他の部屋の場所には置けない）。
-- 上限: 1枚 5 MiB、JPEG/PNG/WebP だけ（バケット設定＋send_image での再確認）。

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('room-images', 'room-images', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = false, file_size_limit = 5242880, allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

-- ---------------------------------------------------------------- 投稿に画像を足す
alter table public.messages add column image_path text;
create unique index messages_image_path_unique on public.messages (image_path) where image_path is not null;

alter table public.messages drop constraint messages_kind_check;
alter table public.messages add constraint messages_kind_check check (kind in ('text', 'stamp', 'image'));
alter table public.messages drop constraint messages_content_valid;
alter table public.messages add constraint messages_content_valid check (
  -- 取消済み: 本文も画像の場所も空
  (deleted_at is not null and body = '' and image_path is null)
  or (deleted_at is null and image_path is null and kind = 'text' and char_length(body) between 1 and 2000 and body !~ '^[\s　]*$')
  or (deleted_at is null and image_path is null and kind = 'stamp' and body in
      ('ok', 'thanks', 'love', 'laugh', 'sorry', 'tired', 'cheer', 'sleep', 'think', 'party', 'cry', 'goodnight'))
  -- 画像: 本文は空。場所は <部屋>/<送信者>/<uuid>.<拡張子> の形で、部屋・送信者がこの投稿と一致するものだけ
  or (deleted_at is null and kind = 'image' and body = ''
      and image_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$'
      and split_part(image_path, '/', 1) = room_id::text and split_part(image_path, '/', 2) = sender_id::text)
);

-- 取消では image_path も空にする（それ以外の列は変えない）。
create or replace function public.messages_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE'
     and coalesce(current_setting('minna.retracting', true), '') = 'on'
     and old.deleted_at is null and new.deleted_at is not null and new.body = '' and new.image_path is null
     and (new.id, new.room_id, new.sender_id, new.seq, new.created_at, new.reply_to_id, new.client_message_id, new.ai_share, new.kind)
         is not distinct from
         (old.id, old.room_id, old.sender_id, old.seq, old.created_at, old.reply_to_id, old.client_message_id, old.ai_share, old.kind)
  then
    return new;
  end if;
  raise exception 'messages are append-only (only retraction through retract_message is allowed)' using errcode = '42501';
end $$;

-- ---------------------------------------------------------------- 取消後に消すべき画像の控え
-- 取消で投稿から画像の場所は消える。実ファイルの削除はStorage API（送信者本人の権限）で行うので、
-- 消し終わるまでの「宿題」を残す。確認（confirm_image_purged）で、実際にオブジェクトが無いことを見てから消す。
create table public.image_purge_queue (
  path       text primary key,
  room_id    uuid not null references public.rooms (id) on delete restrict,
  sender_id  uuid not null references public.participants (id) on delete restrict,
  queued_at  timestamptz not null default now()
);
alter table public.image_purge_queue enable row level security;
-- ポリシーの中で current_participant_id() を直接呼べない（authenticated に実行権限が無い）ので、定義者権限の小さな関数を挟む。
create function public.is_purge_owner(p_sender uuid, p_room uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_sender = public.current_participant_id() and public.is_active_human_member(p_room)
$$;
revoke all on function public.is_purge_owner(uuid, uuid) from public, anon, authenticated;
grant execute on function public.is_purge_owner(uuid, uuid) to authenticated;
create policy image_purge_queue_select on public.image_purge_queue
  for select to authenticated using (public.is_purge_owner(sender_id, room_id));
revoke all on public.image_purge_queue from public, anon, authenticated;
grant select on public.image_purge_queue to authenticated;

create or replace function public.retract_message(p_room_id uuid, p_message_id uuid) returns public.messages
language plpgsql security definer set search_path = '' as $$
declare
  v_me  uuid;
  v_row public.messages;
begin
  v_me := public.current_participant_id();
  if v_me is null or not public.is_active_human_member(p_room_id) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  select * into v_row from public.messages m where m.id = p_message_id and m.room_id = p_room_id for update;
  if not found then raise exception 'message not found' using errcode = 'P0002'; end if;
  if v_row.sender_id <> v_me then raise exception 'only the sender can retract a message' using errcode = '42501'; end if;
  if v_row.deleted_at is not null then return v_row; end if;
  if now() - v_row.created_at > interval '24 hours' then
    raise exception 'retraction window (24 hours) has passed' using errcode = '42501';
  end if;

  if v_row.image_path is not null then
    insert into public.image_purge_queue (path, room_id, sender_id) values (v_row.image_path, v_row.room_id, v_row.sender_id)
      on conflict (path) do nothing;
  end if;
  perform set_config('minna.retracting', 'on', true);
  update public.messages set deleted_at = now(), body = '', image_path = null where id = v_row.id returning * into v_row;
  perform set_config('minna.retracting', 'off', true);
  return v_row;
end $$;

-- 実ファイルが消えたことを確認して、宿題を外す（まだ残っていれば何もしない）。戻り値: 外したら true。
create function public.confirm_image_purged(p_path text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_me uuid;
begin
  v_me := public.current_participant_id();
  if v_me is null then raise exception 'not a member of this room' using errcode = '42501'; end if;
  if not exists (select 1 from public.image_purge_queue q where q.path = p_path and q.sender_id = v_me) then return false; end if;
  if exists (select 1 from storage.objects o where o.bucket_id = 'room-images' and o.name = p_path) then return false; end if;
  delete from public.image_purge_queue where path = p_path and sender_id = v_me;
  return true;
end $$;
revoke all on function public.confirm_image_purged(text) from public, anon, authenticated;
grant execute on function public.confirm_image_purged(text) to authenticated;

-- ---------------------------------------------------------------- 送信の共通部品に画像を足す
drop function public.send_message(uuid, uuid, text, uuid);
drop function public.send_stamp(uuid, uuid, text, uuid);
drop function public.post_message(uuid, uuid, text, text, uuid);

create function public.post_message(
  p_room_id uuid, p_client_message_id uuid, p_kind text, p_body text, p_reply_to_id uuid, p_image_path text default null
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

  perform 1 from public.rooms r where r.id = p_room_id for update;

  select * into v_row from public.messages m
   where m.room_id = p_room_id and m.sender_id = v_sender and m.client_message_id = p_client_message_id;
  if found then
    return v_row;
  end if;

  begin
    update public.rooms set last_seq = last_seq + 1 where id = p_room_id returning last_seq into v_seq;
    insert into public.messages (room_id, sender_id, seq, kind, body, reply_to_id, client_message_id, image_path)
    values (p_room_id, v_sender, v_seq, p_kind, p_body, p_reply_to_id, p_client_message_id, p_image_path)
    returning * into v_row;
  exception when unique_violation then
    select * into v_row from public.messages m
     where m.room_id = p_room_id and m.sender_id = v_sender and m.client_message_id = p_client_message_id;
    if not found then raise; end if;
  end;
  return v_row;
end $$;
revoke all on function public.post_message(uuid, uuid, text, text, uuid, text) from public, anon, authenticated;

create function public.send_message(
  p_room_id uuid, p_client_message_id uuid, p_body text, p_reply_to_id uuid default null
) returns public.messages
language sql security definer set search_path = '' as $$
  select * from public.post_message(p_room_id, p_client_message_id, 'text', p_body, p_reply_to_id)
$$;
revoke all on function public.send_message(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.send_message(uuid, uuid, text, uuid) to authenticated;

create function public.send_stamp(
  p_room_id uuid, p_client_message_id uuid, p_stamp text, p_reply_to_id uuid default null
) returns public.messages
language sql security definer set search_path = '' as $$
  select * from public.post_message(p_room_id, p_client_message_id, 'stamp', p_stamp, p_reply_to_id)
$$;
revoke all on function public.send_stamp(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.send_stamp(uuid, uuid, text, uuid) to authenticated;

-- 画像の投稿。アップロード済みのオブジェクトが本当にあり、送信者本人の場所で、サイズとMIMEが上限内であることを確かめてから保存する。
create function public.send_image(
  p_room_id uuid, p_client_message_id uuid, p_path text, p_reply_to_id uuid default null
) returns public.messages
language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid;
  v_obj storage.objects;
begin
  v_me := public.current_participant_id();
  if v_me is null or not public.is_active_human_member(p_room_id) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  if p_path is null or split_part(p_path, '/', 1) <> p_room_id::text or split_part(p_path, '/', 2) <> v_me::text then
    raise exception 'image path must be under your own folder in this room' using errcode = '42501';
  end if;
  -- 再送（同じclient_message_id）は、画像の再確認なしで同じ行を返す
  if exists (select 1 from public.messages m where m.room_id = p_room_id and m.sender_id = v_me and m.client_message_id = p_client_message_id) then
    return public.post_message(p_room_id, p_client_message_id, 'image', '', p_reply_to_id, p_path);
  end if;
  select * into v_obj from storage.objects o where o.bucket_id = 'room-images' and o.name = p_path;
  if not found then raise exception 'image was not uploaded' using errcode = '22023'; end if;
  if coalesce((v_obj.metadata ->> 'size')::bigint, 0) <= 0 or (v_obj.metadata ->> 'size')::bigint > 5242880 then
    raise exception 'image size must be within 5 MiB' using errcode = '22023';
  end if;
  if coalesce(v_obj.metadata ->> 'mimetype', '') not in ('image/jpeg', 'image/png', 'image/webp') then
    raise exception 'image type must be jpeg, png or webp' using errcode = '22023';
  end if;
  return public.post_message(p_room_id, p_client_message_id, 'image', '', p_reply_to_id, p_path);
end $$;
revoke all on function public.send_image(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.send_image(uuid, uuid, text, uuid) to authenticated;

-- ---------------------------------------------------------------- Storageのポリシー（room-images だけ。既定は拒否）
-- パスの先頭2階層（部屋ID・送信者ID）を安全に取り出す（形が違えば null → 常に拒否）。
create function public.image_path_parts(p_name text, out room_id uuid, out sender_id uuid) returns record
language plpgsql immutable set search_path = '' as $$
begin
  if p_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$' then
    return;
  end if;
  room_id := split_part(p_name, '/', 1)::uuid;
  sender_id := split_part(p_name, '/', 2)::uuid;
end $$;
revoke all on function public.image_path_parts(text) from public, anon, authenticated;
grant execute on function public.image_path_parts(text) to authenticated;

-- 見てよい画像: その部屋の有効メンバーで、(a) 自分がアップロードしたもの、または (b) 取消されていない投稿に付いているもの。
create function public.can_read_image(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.image_path_parts(p_name) p
    where p.room_id is not null and public.is_active_human_member(p.room_id)
      and (p.sender_id = public.current_participant_id()
           or exists (select 1 from public.messages m where m.image_path = p_name and m.room_id = p.room_id and m.deleted_at is null))
  )
$$;
-- 置いてよい場所: 自分のフォルダ（<部屋>/<自分>/...）で、その部屋の有効メンバーのとき。
create function public.can_upload_image(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.image_path_parts(p_name) p
    where p.room_id is not null and public.is_active_human_member(p.room_id) and p.sender_id = public.current_participant_id()
  )
$$;
-- 消してよい画像: 自分のフォルダのもので、まだ生きている投稿に使われていないもの（取消後・送信前の後始末）。
-- 退会・無効化された人は、自分の画像を消すこともできない（管理者の掃除に任せる）。
create function public.can_delete_image(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.image_path_parts(p_name) p
    where p.room_id is not null and public.is_active_human_member(p.room_id) and p.sender_id = public.current_participant_id()
      and not exists (select 1 from public.messages m where m.image_path = p_name and m.deleted_at is null)
  )
$$;
revoke all on function public.can_read_image(text), public.can_upload_image(text), public.can_delete_image(text) from public, anon, authenticated;
grant execute on function public.can_read_image(text), public.can_upload_image(text), public.can_delete_image(text) to authenticated;

create policy room_images_select on storage.objects for select to authenticated
  using (bucket_id = 'room-images' and public.can_read_image(name));
create policy room_images_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'room-images' and public.can_upload_image(name));
create policy room_images_delete on storage.objects for delete to authenticated
  using (bucket_id = 'room-images' and public.can_delete_image(name));
-- UPDATE（上書き・移動）のポリシーは作らない = 拒否。anon にはどのポリシーも作らない = 拒否。
