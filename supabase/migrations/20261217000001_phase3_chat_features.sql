-- みんなのお部屋 フェーズ3: 既読・返信（引用）・送信取消・スタンプ（docs/design.md §13）
-- 実行先は「ローカルSupabase」または「隔離した検証用DB」のみ。既存の部屋・本番には適用しない。
-- 原則（フェーズ1・2から変えない）: 既定は拒否。アクセスの根拠は
--   auth.uid() → participants.auth_user_id → participants.status='active' かつ room_members.state='active'
-- だけ。新しいテーブル・関数・通知も、必ずこの根拠を通す。無効化・退会・部外者・anon は、新機能でも何も見えず何もできない。

-- ---------------------------------------------------------------- 投稿の種類・取消の印
-- kind: text（本文）/ stamp（内蔵スタンプ。bodyにはスタンプの名前だけを入れる）
-- （画像は次のマイグレーションで 'image' を足す）
alter table public.messages
  add column kind       text not null default 'text' check (kind in ('text', 'stamp')),
  add column deleted_at timestamptz;

-- 本文の規則を「種類ごと」に作り直す。取り消した投稿は本文が空（= DBから本文が消える）。
alter table public.messages drop constraint messages_body_len;
alter table public.messages drop constraint messages_body_not_blank;
alter table public.messages add constraint messages_content_valid check (
  -- 取消済み: 本文は空
  (deleted_at is not null and body = '')
  -- 本文: 1〜2,000文字。空白（全角含む）だけは不可（フェーズ1と同じ規則）
  or (deleted_at is null and kind = 'text' and char_length(body) between 1 and 2000 and body !~ '^[\s　]*$')
  -- スタンプ: 内蔵の名前だけ（lib/stamps.ts と同じ並び。単体テストで一致を検査する）
  or (deleted_at is null and kind = 'stamp' and body in
      ('ok', 'thanks', 'love', 'laugh', 'sorry', 'tired', 'cheer', 'sleep', 'think', 'party', 'cry', 'goodnight'))
);

-- ---------------------------------------------------------------- 追記のみ → 「取消だけ」例外
-- フェーズ1は変更・削除をすべて拒否していた。フェーズ3は、retract_message が「取消」を行う間だけ、
-- 「deleted_at を入れて本文を空にする」更新を1種類だけ許す。ほかの列の変更・削除・直接のUPDATEは、
-- スーパーユーザーでも拒否のまま（セッション変数は関数の中で立てて、すぐ戻す）。
create or replace function public.messages_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE'
     and coalesce(current_setting('minna.retracting', true), '') = 'on'
     and old.deleted_at is null and new.deleted_at is not null and new.body = ''
     and (new.id, new.room_id, new.sender_id, new.seq, new.created_at, new.reply_to_id, new.client_message_id, new.ai_share, new.kind)
         is not distinct from
         (old.id, old.room_id, old.sender_id, old.seq, old.created_at, old.reply_to_id, old.client_message_id, old.ai_share, old.kind)
  then
    return new;
  end if;
  raise exception 'messages are append-only (only retraction through retract_message is allowed)' using errcode = '42501';
end $$;

-- ---------------------------------------------------------------- 通知の共通部品
-- 「その部屋で、今この瞬間に有効な人メンバー」の宛先（member:<id>）だけへ非公開Broadcastで送る。
-- 本文は載せない。無効化された人の宛先には何も送られない（フェーズ2と同じ仕組み）。
create function public.notify_room_members(p_room uuid, p_event text, p_payload jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  for r in
    select p.id
    from public.room_members m
    join public.participants p on p.id = m.participant_id
    where m.room_id = p_room and m.state = 'active'
      and p.kind = 'human' and p.status = 'active' and p.auth_user_id is not null
  loop
    perform realtime.send(p_payload, p_event, 'member:' || r.id::text, true);
  end loop;
end $$;
revoke all on function public.notify_room_members(uuid, text, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------- 送信の共通部品と、スタンプ送信
-- send_message（本文）とsend_stamp（スタンプ）は同じ手順: 権限確認 → 部屋の行ロックで直列化 → 重複は同じ行を返す → 採番。
create function public.post_message(
  p_room_id uuid, p_client_message_id uuid, p_kind text, p_body text, p_reply_to_id uuid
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
    return v_row;  -- 再送: 保存し直さず既存行を返す
  end if;

  begin
    update public.rooms set last_seq = last_seq + 1 where id = p_room_id returning last_seq into v_seq;
    insert into public.messages (room_id, sender_id, seq, kind, body, reply_to_id, client_message_id)
    values (p_room_id, v_sender, v_seq, p_kind, p_body, p_reply_to_id, p_client_message_id)
    returning * into v_row;
  exception when unique_violation then
    select * into v_row from public.messages m
     where m.room_id = p_room_id and m.sender_id = v_sender and m.client_message_id = p_client_message_id;
    if not found then raise; end if;
  end;
  return v_row;
end $$;
revoke all on function public.post_message(uuid, uuid, text, text, uuid) from public, anon, authenticated;

-- フェーズ1と同じ署名・同じ振る舞い（本文）。
create or replace function public.send_message(
  p_room_id uuid, p_client_message_id uuid, p_body text, p_reply_to_id uuid default null
) returns public.messages
language sql security definer set search_path = '' as $$
  select * from public.post_message(p_room_id, p_client_message_id, 'text', p_body, p_reply_to_id)
$$;

create function public.send_stamp(
  p_room_id uuid, p_client_message_id uuid, p_stamp text, p_reply_to_id uuid default null
) returns public.messages
language sql security definer set search_path = '' as $$
  select * from public.post_message(p_room_id, p_client_message_id, 'stamp', p_stamp, p_reply_to_id)
$$;
revoke all on function public.send_stamp(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.send_stamp(uuid, uuid, text, uuid) to authenticated;

-- ---------------------------------------------------------------- 送信取消（自分の投稿・24時間以内）
-- 取消後: 本文を空にし deleted_at を入れる。行・順番(seq)・送信者・時刻は残す（欠番を作らない）。
-- 取消した本文は、この投稿にも、引用してきた返信にも残らない（引用は本文のコピーを持たず、いつも元の行を見る）。
-- すでに取り消してあれば何もせず同じ行を返す（再送・二重タップに安全）。
create function public.retract_message(p_room_id uuid, p_message_id uuid) returns public.messages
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

  perform set_config('minna.retracting', 'on', true);
  update public.messages set deleted_at = now(), body = '' where id = v_row.id returning * into v_row;
  perform set_config('minna.retracting', 'off', true);
  return v_row;
end $$;
revoke all on function public.retract_message(uuid, uuid) from public, anon, authenticated;
grant execute on function public.retract_message(uuid, uuid) to authenticated;

-- 取消を、その時点で有効なメンバーの宛先へ知らせる（IDとseqだけ。本文なし）。
create function public.notify_message_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.notify_room_members(new.room_id, 'message_changed',
    jsonb_build_object('room_id', new.room_id, 'id', new.id, 'seq', new.seq));
  return null;
end $$;
revoke all on function public.notify_message_changed() from public, anon, authenticated;
create trigger messages_notify_changed after update on public.messages
  for each row execute function public.notify_message_changed();

-- ---------------------------------------------------------------- 既読
-- 1人につき1部屋で1行: 「どこまで読んだか」（seq）。後ろには戻らない。書き込みは mark_read だけ。
-- 見えるのは、その部屋の今の有効メンバーだけ（無効化・退会・部外者・anon は0件）。
create table public.room_read_state (
  room_id        uuid   not null references public.rooms (id) on delete restrict,
  participant_id uuid   not null references public.participants (id) on delete restrict,
  last_read_seq  bigint not null default 0 check (last_read_seq >= 0),
  updated_at     timestamptz not null default now(),
  primary key (room_id, participant_id)
);
alter table public.room_read_state enable row level security;
create policy room_read_state_select on public.room_read_state
  for select to authenticated using (public.is_active_human_member(room_id));
revoke all on public.room_read_state from public, anon, authenticated;
grant select on public.room_read_state to authenticated;

-- 自分の「既読の位置」を進める。部屋の最新seqを超えては進めない（未来の既読を作れない）。戻さない。
-- 進んだときだけ、有効なメンバーの宛先へ知らせる（read_updated。本文なし）。進んだ位置を返す。
create function public.mark_read(p_room_id uuid, p_seq bigint) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  v_me  uuid;
  v_cap bigint;
  v_new bigint;
  v_cur bigint;
begin
  v_me := public.current_participant_id();
  if v_me is null or not public.is_active_human_member(p_room_id) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;
  if p_seq is null or p_seq < 0 then raise exception 'seq must be >= 0' using errcode = '22023'; end if;

  select r.last_seq into v_cap from public.rooms r where r.id = p_room_id;
  v_new := least(p_seq, v_cap);

  insert into public.room_read_state as s (room_id, participant_id, last_read_seq)
  values (p_room_id, v_me, v_new)
  on conflict (room_id, participant_id) do update
    set last_read_seq = excluded.last_read_seq, updated_at = now()
    where excluded.last_read_seq > s.last_read_seq
  returning s.last_read_seq into v_cur;

  if v_cur is null then  -- 進まなかった（すでにそれ以上読んでいる）: 現在の位置を返す
    select s.last_read_seq into v_cur from public.room_read_state s where s.room_id = p_room_id and s.participant_id = v_me;
    return coalesce(v_cur, 0);
  end if;
  if v_cur > 0 then
    perform public.notify_room_members(p_room_id, 'read_updated',
      jsonb_build_object('room_id', p_room_id, 'participant_id', v_me, 'last_read_seq', v_cur));
  end if;
  return v_cur;
end $$;
revoke all on function public.mark_read(uuid, bigint) from public, anon, authenticated;
grant execute on function public.mark_read(uuid, bigint) to authenticated;
