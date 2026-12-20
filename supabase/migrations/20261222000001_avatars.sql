-- アイコンの写真（実輝さんの依頼・2026-12-21。docs/design.md §18.2）。既存の表・関数は書き換えず、足すだけ。
--  - 人のアイコン: 変えられるのは本人だけ（その人が、どこかの部屋の有効な人メンバーのとき）。
--  - AI のアイコン: その AI と同じ部屋にいる有効な人なら変えられる。AI の参加者は部屋をまたいで共通なので、ほかの部屋の見え方も変わる。
--  - 見られるのは、その人・AI と同じ部屋の有効なメンバーだけ。置き場は非公開バケット avatars。公開URL・署名URLは作らない（room-images と同じ考え方）。
--  - 置き場のパスは  <参加者ID>/<UUID>.jpg  に固定。端末で 256px の正方形の JPEG に作り直してから送る（位置情報などの付加情報は残らない）。
--  - 古い写真は、差し替え・頭文字に戻すときに、端末が Storage API で消す（DB から storage.objects の行は消さない。
--    ホスト版の storage は SQL からの直接削除を止めているため）。消せる条件は「変えられる人」で「今のアイコンではない」もの。
-- 古いアプリと新しい DB: 古いアプリはこの表・関数を使わない（頭文字のまま）。新しいアプリと古い DB: room_avatars が無ければ頭文字のまま、変更の操作は出さない。

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 262144, array['image/jpeg'])
on conflict (id) do update
  set public = false, file_size_limit = 262144, allowed_mime_types = array['image/jpeg'];

-- ---------------------------------------------------------------- 今のアイコン（参加者ごとに1つまで。無ければ頭文字）
create table public.participant_avatars (
  participant_id uuid primary key references public.participants (id) on delete restrict,
  path           text not null unique,
  updated_at     timestamptz not null default now(),
  constraint participant_avatars_path_valid check (
    path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$'
    and split_part(path, '/', 1) = participant_id::text
  )
);
alter table public.participant_avatars enable row level security;
-- 直接は読み書きさせない（ポリシーを作らない＝拒否）。読むのは room_avatars、書くのは set_avatar / clear_avatar だけ。
revoke all on public.participant_avatars from public, anon, authenticated;

-- ---------------------------------------------------------------- 部品
-- パスの先頭（参加者ID）を安全に取り出す。形が違えば null（→ 常に拒否）。
create function public.avatar_folder_owner(p_name text) returns uuid
language plpgsql immutable set search_path = '' as $$
begin
  if p_name is null or p_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$' then
    return null;
  end if;
  return split_part(p_name, '/', 1)::uuid;
end $$;

-- ログイン中の人が、この参加者のアイコンを変えてよいか。
--  本人: 有効な人で、どこかの部屋の有効なメンバー。 AI: その AI が有効なメンバーの部屋に、ログイン中の人も有効な人メンバーとしている。
create function public.can_edit_avatar(p_target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_target is not null and public.current_participant_id() is not null and (
    (p_target = public.current_participant_id()
      and exists (select 1 from public.room_members m where m.participant_id = p_target and m.state = 'active'))
    or exists (
      select 1 from public.participants t
      join public.room_members tm on tm.participant_id = t.id and tm.state = 'active'
      where t.id = p_target and t.kind = 'agent' and public.is_active_human_member(tm.room_id)
    )
  )
$$;

-- ログイン中の人と、この参加者が、同じ部屋の有効なメンバーか（アイコンを見てよいか）。
create function public.avatar_shares_room(p_target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.room_members tm
    where tm.participant_id = p_target and tm.state = 'active' and public.is_active_human_member(tm.room_id)
  )
$$;

-- 見てよい写真: (a) 変えられる人は、そのフォルダの全部（後片付けのため） (b) 同じ部屋の有効なメンバーは、今のアイコンだけ。
create function public.can_read_avatar(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.avatar_folder_owner(p_name) is not null and (
    public.can_edit_avatar(public.avatar_folder_owner(p_name))
    or exists (
      select 1 from public.participant_avatars a
      where a.path = p_name and a.participant_id = public.avatar_folder_owner(p_name)
        and public.avatar_shares_room(a.participant_id)
    )
  )
$$;
-- 置いてよい場所: 変えられる参加者のフォルダ。
create function public.can_upload_avatar(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.avatar_folder_owner(p_name) is not null and public.can_edit_avatar(public.avatar_folder_owner(p_name))
$$;
-- 消してよい写真: 変えられる参加者のフォルダにあり、今のアイコンではないもの。
create function public.can_delete_avatar(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.can_upload_avatar(p_name)
     and not exists (select 1 from public.participant_avatars a where a.path = p_name)
$$;

create policy avatars_select on storage.objects for select to authenticated
  using (bucket_id = 'avatars' and not public.is_signing_operation() and public.can_read_avatar(name));
create policy avatars_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and not public.is_signing_operation() and public.can_upload_avatar(name));
create policy avatars_delete on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and public.can_delete_avatar(name));
-- UPDATE（上書き・移動）のポリシーは作らない = 拒否。anon にはどのポリシーも作らない = 拒否。

-- 変わったことを、その参加者がいる部屋の有効な人へ知らせる（本文なし。受け取った画面は room_avatars を取り直す）。
create function public.notify_avatar_changed(p_participant uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in select m.room_id from public.room_members m where m.participant_id = p_participant and m.state = 'active' loop
    perform public.notify_room_members(r.room_id, 'avatar_changed', jsonb_build_object('room_id', r.room_id, 'participant_id', p_participant));
  end loop;
end $$;

-- ---------------------------------------------------------------- 変える・戻す・取る
-- アイコンを変える。アップロード済みで、その参加者のフォルダにあり、256 KiB 以下の JPEG であることを確かめる。
-- 戻り値: 差し替えた古い写真のパス（端末が置き場から消す）。古いものが無い・同じものなら null。
create function public.set_avatar(p_participant uuid, p_path text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_obj storage.objects;
  v_old text;
begin
  if not public.can_edit_avatar(p_participant) then
    raise exception 'not allowed to change this avatar' using errcode = '42501';
  end if;
  if public.avatar_folder_owner(p_path) is distinct from p_participant then
    raise exception 'avatar path must be under the participant folder' using errcode = '42501';
  end if;
  select * into v_obj from storage.objects o where o.bucket_id = 'avatars' and o.name = p_path;
  if not found then raise exception 'avatar was not uploaded' using errcode = '22023'; end if;
  if coalesce((v_obj.metadata ->> 'size')::bigint, 0) <= 0 or (v_obj.metadata ->> 'size')::bigint > 262144 then
    raise exception 'avatar size must be within 256 KiB' using errcode = '22023';
  end if;
  if coalesce(v_obj.metadata ->> 'mimetype', '') <> 'image/jpeg' then
    raise exception 'avatar type must be jpeg' using errcode = '22023';
  end if;
  -- 同じ参加者の変更を順番に（二人が同時に AI のアイコンを変えても、古いパスを取りこぼさない）
  perform 1 from public.participants p where p.id = p_participant for update;
  select a.path into v_old from public.participant_avatars a where a.participant_id = p_participant;
  insert into public.participant_avatars as a (participant_id, path) values (p_participant, p_path)
  on conflict (participant_id) do update set path = excluded.path, updated_at = now();
  perform public.notify_avatar_changed(p_participant);
  return case when v_old is distinct from p_path then v_old end;
end $$;

-- 頭文字に戻す。戻り値: 外した写真のパス（端末が置き場から消す）。無ければ null。
create function public.clear_avatar(p_participant uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_old text;
begin
  if not public.can_edit_avatar(p_participant) then
    raise exception 'not allowed to change this avatar' using errcode = '42501';
  end if;
  perform 1 from public.participants p where p.id = p_participant for update;
  delete from public.participant_avatars a where a.participant_id = p_participant returning a.path into v_old;
  if v_old is not null then perform public.notify_avatar_changed(p_participant); end if;
  return v_old;
end $$;

-- 部屋の今のメンバー（人・AI）のアイコン。ログイン中の、その部屋の有効な人だけが取れる。退会した人の分は返さない（頭文字）。
create function public.room_avatars(p_room_id uuid) returns table (participant_id uuid, path text)
language sql stable security definer set search_path = '' as $$
  select a.participant_id, a.path
  from public.participant_avatars a
  join public.room_members m on m.participant_id = a.participant_id and m.room_id = p_room_id and m.state = 'active'
  where public.is_active_human_member(p_room_id)
$$;

-- ---------------------------------------------------------------- 権限（既定は拒否。ホスト版の既定権限にも頼らない）
revoke all on function public.avatar_folder_owner(text) from public, anon, authenticated, service_role;
revoke all on function public.can_edit_avatar(uuid) from public, anon, authenticated, service_role;
revoke all on function public.avatar_shares_room(uuid) from public, anon, authenticated, service_role;
revoke all on function public.can_read_avatar(text) from public, anon, authenticated, service_role;
revoke all on function public.can_upload_avatar(text) from public, anon, authenticated, service_role;
revoke all on function public.can_delete_avatar(text) from public, anon, authenticated, service_role;
revoke all on function public.notify_avatar_changed(uuid) from public, anon, authenticated, service_role;
revoke all on function public.set_avatar(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.clear_avatar(uuid) from public, anon, authenticated, service_role;
revoke all on function public.room_avatars(uuid) from public, anon, authenticated, service_role;
-- Storage のポリシーは呼び出した人の権限で評価されるので、ポリシーから呼ぶ部品は authenticated に開く（中身は定義者権限で、真偽しか返さない）
grant execute on function public.avatar_folder_owner(text) to authenticated;
grant execute on function public.can_edit_avatar(uuid) to authenticated;
grant execute on function public.avatar_shares_room(uuid) to authenticated;
grant execute on function public.can_read_avatar(text) to authenticated;
grant execute on function public.can_upload_avatar(text) to authenticated;
grant execute on function public.can_delete_avatar(text) to authenticated;
grant execute on function public.set_avatar(uuid, text) to authenticated;
grant execute on function public.clear_avatar(uuid) to authenticated;
grant execute on function public.room_avatars(uuid) to authenticated;
