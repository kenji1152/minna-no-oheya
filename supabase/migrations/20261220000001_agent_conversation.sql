-- みんなのお部屋: @AI なしの会話参加と、AI の既読（作業票 #17・PR A・docs/design.md §16）
-- 0004・0005 は実クラウドに適用済みなので書き換えない。ここでは「追加」と「同じ名前での置き換え」だけを行う。
--
-- 方針:
--  * 部屋ごとに「合図つきだけ（signal）／全部の投稿（all）」を選ぶ。既定は今と同じ signal（列の既定値。既存の部屋も signal）。
--  * 投稿のたびに AI を呼ばない。部屋 × AI ごとに「動いている依頼」は1つまで（pending / delivering / delivered）。
--    その間の投稿は、次の依頼にまとめる（依頼を作らず、終わったときに「続きの依頼」を1つ作る）。
--    依頼の範囲（どこからどこまでの会話を渡すか）は、取り出す瞬間に決める（pending の間に来た投稿も自然に入る）。
--  * 上限は AI ごとに DB で守る（agent_limits。1時間・1日の取り出し回数）。超えた依頼は捨てずに pending のまま待ち、
--    空いたら、そのときの最新の会話をまとめて渡す。値は管理関数で変えられる。
--  * 届いたまま読まれない依頼は、決めた時間（stale_minutes。既定 15 分）を過ぎたら、次の投稿か次の取り出しのときに取り消す（部屋が止まらない）。
--  * 取り残さない: 取り消し・届けの失敗のあとは、その依頼の範囲より後の「きっかけになる投稿」だけで続きの依頼を作る。
--    取り出し（agent_claim_jobs）のたびにも探すので、新しい投稿が無くても届く。失敗した依頼そのものは送り直さない
--    （範囲は前の文脈としてだけ添える）。新しい投稿が無ければ依頼は増えないので、失敗が続いても起動し続けない。
--  * AI の投稿は文脈として渡すが、AI の投稿で AI を起こさない（連鎖なし。依頼を作るのは人の本文投稿だけ）。
--  * 既読は、AI が実際に受け取って処理したとき（agent_read / agent_reply を呼んだとき）だけ進める。届けた・200 が返っただけでは進めない。
--  * 合図（@AI）を含む依頼は返信が必要（must_reply）。読んだだけでは終わらず、返信が来るか期限切れまで「動いている依頼」のまま。
--  * 1つの依頼に返信は1つまで（今までどおり client_message_id = 依頼ID の一意制約）。取り消された投稿への返信は今までどおり拒否。
--  * ロックの順番: 投稿（send_message）は 部屋の行 → （依頼の行は skip locked で触るだけ）。
--    agent_read / agent_reply は 依頼 → 部屋の行 → AI の接続・部屋のスイッチ・所属（共有）→ 元の投稿（共有）。
--    agent_finish_delivery は 依頼 → 部屋の行。agent_claim_jobs は 依頼（skip locked）→ 部屋の行。
--    依頼の行を待つ（skip locked でない）のは、その依頼の行から始める処理だけなので輪にならない。
--    投稿の側は、ほかが持っている依頼の行を待たない（skip locked）ので輪にならない。

-- ---------------------------------------------------------------- 部屋の「参加のしかた」
alter table public.agent_room_settings
  add column mode text not null default 'signal' check (mode in ('signal', 'all'));

-- ---------------------------------------------------------------- AI ごとの上限
create table public.agent_limits (
  agent_key     text primary key check (agent_key in ('lava', 'claude')),
  per_hour      int  not null check (per_hour between 0 and 1000),
  per_day       int  not null check (per_day between 0 and 10000),
  stale_minutes int  not null check (stale_minutes between 5 and 1440),
  updated_at    timestamptz not null default now()
);
-- ラバちゃん: 待ち受けの 1時間 12件・Apps Script の 1日 50通。Claude: ルーティンの API 起動は 1時間 30回が上限で、
-- 実輝さんのプランの枠も使うので、余裕を残して 1時間 20回・1日 100回（値は admin_set_agent_limits で変えられる）。
insert into public.agent_limits (agent_key, per_hour, per_day, stale_minutes) values
  ('lava', 12, 50, 15),
  ('claude', 20, 100, 15);
alter table public.agent_limits enable row level security;
revoke all on public.agent_limits from public, anon, authenticated, service_role;
grant select on public.agent_limits to service_role;

-- ---------------------------------------------------------------- 依頼の列（追加だけ。既存の行は null のまま）
-- message_id: 依頼を作るきっかけになった投稿（今までどおり 投稿 × AI で一意）
-- reply_to_id: 返信先（取り出しのときに決める。合図つきがあれば最新の合図つき、なければ最新の人の本文投稿）。null なら message_id（0004 の依頼）
-- from_seq / to_seq: 渡した会話の範囲（from_seq より後、to_seq まで）。既読は to_seq まで進む
alter table public.agent_jobs
  add column claimed_at  timestamptz,
  add column read_at     timestamptz,
  add column from_seq    bigint check (from_seq is null or from_seq >= 0),
  add column to_seq      bigint check (to_seq is null or to_seq >= 0),
  add column must_reply  boolean,
  add column reply_to_id uuid;
alter table public.agent_jobs
  add constraint agent_jobs_reply_to_same_room foreign key (room_id, reply_to_id) references public.messages (room_id, id);
-- 状態に read（読んだだけで終わり）を足す
alter table public.agent_jobs drop constraint agent_jobs_state_check;
alter table public.agent_jobs add constraint agent_jobs_state_check
  check (state in ('pending', 'delivering', 'delivered', 'failed', 'read', 'replied', 'cancelled'));
create index agent_jobs_room_agent_state on public.agent_jobs (room_id, agent_id, state);
create index agent_jobs_agent_claimed on public.agent_jobs (agent_id, claimed_at) where claimed_at is not null;

-- 記録の種類を足す（既存の種類はそのまま）
alter table public.agent_events drop constraint agent_events_kind_check;
alter table public.agent_events add constraint agent_events_kind_check check (kind in (
  'delivered', 'delivery_failed_http', 'delivery_failed_network', 'delivery_unknown',
  'job_cancelled_target_gone', 'job_cancelled_expired',
  'replied', 'reply_duplicate',
  'reply_rejected_agent_disabled', 'reply_rejected_wrong_agent', 'reply_rejected_room_disabled',
  'reply_rejected_not_member', 'reply_rejected_target_gone', 'reply_rejected_expired',
  'reply_rejected_job_state', 'reply_rejected_invalid_body',
  'room_enabled', 'room_disabled', 'agent_enabled', 'agent_disabled', 'agent_token_set', 'agent_member_state',
  -- ここから追加
  'read', 'read_duplicate', 'read_rejected',
  'job_cancelled_stale', 'job_merged', 'room_mode_set', 'agent_limits_set'));

-- ---------------------------------------------------------------- 共通部品
-- AI の既読を進める（戻さない。部屋の最新 seq を超えない）。進んだときだけ、部屋の有効な人へ read_updated を知らせる（本文なし）。
create function public.agent_advance_read(p_room uuid, p_agent uuid, p_seq bigint) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_cap bigint; v_new bigint; v_cur bigint;
begin
  select r.last_seq into v_cap from public.rooms r where r.id = p_room;
  v_new := least(coalesce(p_seq, 0), coalesce(v_cap, 0));
  if v_new <= 0 then return 0; end if;
  insert into public.room_read_state as s (room_id, participant_id, last_read_seq)
  values (p_room, p_agent, v_new)
  on conflict (room_id, participant_id) do update
    set last_read_seq = excluded.last_read_seq, updated_at = now()
    where excluded.last_read_seq > s.last_read_seq
  returning s.last_read_seq into v_cur;
  if v_cur is null then
    select s.last_read_seq into v_cur from public.room_read_state s where s.room_id = p_room and s.participant_id = p_agent;
    return coalesce(v_cur, 0);
  end if;
  perform public.notify_room_members(p_room, 'read_updated',
    jsonb_build_object('room_id', p_room, 'participant_id', p_agent, 'last_read_seq', v_cur));
  return v_cur;
end $$;

-- 部屋 × AI の「動いている依頼」があるか（pending / delivering / delivered）
create function public.agent_has_open_job(p_room uuid, p_agent uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.agent_jobs j
                 where j.room_id = p_room and j.agent_id = p_agent and j.state in ('pending', 'delivering', 'delivered'))
$$;

-- 依頼のきっかけになる投稿か（人の本文投稿・取消なし・部屋の参加のしかたに合う）
create function public.agent_wakes(p_mode text, p_kind text, p_body text, p_deleted timestamptz, p_sender_kind text) returns boolean
language sql immutable set search_path = '' as $$
  select p_sender_kind = 'human' and p_kind = 'text' and p_deleted is null
     and (p_mode = 'all' or public.agent_signal(p_body))
$$;

-- AI に渡し終えた位置: 既読の位置と、終わった依頼（読んだ・返信・失敗・取り消し）の範囲の終わりの大きいほう。
-- 失敗・取り消しの依頼の範囲は、もう一度「まだ読んでいない投稿」としては渡さない（送り直さない）。
create function public.agent_seen_seq(p_room uuid, p_agent uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select greatest(
    coalesce((select max(s.last_read_seq) from public.room_read_state s where s.room_id = p_room and s.participant_id = p_agent), 0),
    coalesce((select max(j.to_seq) from public.agent_jobs j
              where j.room_id = p_room and j.agent_id = p_agent and j.state in ('read', 'replied', 'failed', 'cancelled')), 0))
$$;

-- 続きの依頼: 動いている依頼が無く、AI に渡し終えた位置より後に「きっかけになる投稿」があれば、pending を1つ作る。
-- 呼ぶ側が部屋の行のロックを持っていること（投稿・ほかの続きの依頼と直列になる）。
create function public.agent_wake_next(p_room uuid, p_agent uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_mode text; v_read bigint; v_msg uuid; v_job uuid;
begin
  select s.mode into v_mode from public.agent_room_settings s where s.room_id = p_room and s.enabled;
  if v_mode is null then return null; end if;
  if not exists (select 1 from public.agent_connections c where c.participant_id = p_agent and c.enabled) then return null; end if;
  if not exists (select 1 from public.room_members m where m.room_id = p_room and m.participant_id = p_agent and m.state = 'active') then return null; end if;
  if public.agent_has_open_job(p_room, p_agent) then return null; end if;
  v_read := public.agent_seen_seq(p_room, p_agent);
  select m.id into v_msg
    from public.messages m join public.participants p on p.id = m.sender_id
    where m.room_id = p_room and m.seq > v_read and public.agent_wakes(v_mode, m.kind, m.body, m.deleted_at, p.kind)
      -- 同じ投稿の依頼がもう（取り消し済みなどで）あるときは、その投稿をきっかけにはできない（一意制約）。範囲は取り出しで決まるので、ほかの投稿でよい
      and not exists (select 1 from public.agent_jobs x where x.message_id = m.id and x.agent_id = p_agent)
    order by m.seq desc limit 1;
  if v_msg is null then return null; end if;
  insert into public.agent_jobs (room_id, message_id, agent_id) values (p_room, v_msg, p_agent)
    on conflict do nothing returning id into v_job;
  return v_job;
end $$;

-- 渡す会話の文（送った人の名前つき。取り消した投稿は入れない。画像・スタンプは種類だけ）。
-- 少し前の文脈（既読の位置より前の最大 3 件）も添える。全体で 2000 文字（コードポイント）まで。新しい投稿を優先して残す。
create function public.agent_conversation(p_room uuid, p_from bigint, p_to bigint) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  c_total   constant int := 2000;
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
    -- 未読を全部入れられたときだけ、前の文脈を添える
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

-- 1件分の行: 「名前: 本文」（AI は名前のあとに「（AI）」）。改行は字下げして続ける。長すぎる本文は切って「…」。
create function public.agent_line(p_name text, p_sender_kind text, p_kind text, p_body text, p_max int) returns text
language sql immutable set search_path = '' as $$
  select p_name || case when p_sender_kind = 'agent' then '（AI）' else '' end || ': ' ||
    case p_kind
      when 'image' then '[画像]'
      when 'stamp' then '[スタンプ]'
      else replace(case when char_length(p_body) > p_max then left(p_body, p_max - 1) || '…' else p_body end, E'\n', E'\n  ')
    end
$$;

-- ---------------------------------------------------------------- 依頼を作る（投稿の保存と同じトランザクション。0004 の関数を置き換え）
-- 人の本文投稿だけ。AI の投稿からは作らない（連鎖なし）。部屋 × AI で動いている依頼があれば作らない（終わったときにまとめる）。
-- 動いている依頼が古すぎる（stale_minutes を過ぎて届いたまま・届け中のまま）なら取り消して作り直す。
-- 投稿の側は、ほかの処理が持っている依頼の行を待たない（skip locked: 返信・既読の処理中なら、まだ古くない扱い）。
create or replace function public.enqueue_agent_jobs() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_mode text; v_kind text; c record; j record;
begin
  if new.kind <> 'text' or new.deleted_at is not null then return null; end if;
  select p.kind into v_kind from public.participants p where p.id = new.sender_id;
  if v_kind is distinct from 'human' then return null; end if;
  select s.mode into v_mode from public.agent_room_settings s where s.room_id = new.room_id and s.enabled;
  if v_mode is null or not public.agent_wakes(v_mode, new.kind, new.body, new.deleted_at, v_kind) then return null; end if;
  -- 部屋の行のロック（send_message がすでに持っている。直接の INSERT でも、依頼づくりを部屋ごとに直列にする）
  perform 1 from public.rooms r where r.id = new.room_id for update;
  for c in
    select cn.participant_id, cn.agent_key, coalesce(l.stale_minutes, 15) as stale_minutes
    from public.agent_connections cn
    join public.participants p on p.id = cn.participant_id and p.kind = 'agent'
    join public.room_members m on m.participant_id = cn.participant_id and m.room_id = new.room_id and m.state = 'active'
    left join public.agent_limits l on l.agent_key = cn.agent_key
    where cn.enabled
  loop
    for j in
      select x.id from public.agent_jobs x
      where x.room_id = new.room_id and x.agent_id = c.participant_id and x.state in ('delivering', 'delivered')
        and x.updated_at < now() - make_interval(mins => c.stale_minutes)
      for update skip locked
    loop
      update public.agent_jobs set state = 'cancelled', updated_at = now() where id = j.id;
      perform public.agent_log('job_cancelled_stale', new.room_id, c.participant_id, j.id);
    end loop;
    if not public.agent_has_open_job(new.room_id, c.participant_id) then
      insert into public.agent_jobs (room_id, message_id, agent_id) values (new.room_id, new.id, c.participant_id)
        on conflict do nothing;
    end if;
  end loop;
  return null;
end $$;

-- ---------------------------------------------------------------- 取り出し（service_role 専用。lib/agent-dispatch.ts）
-- 返り値に must_reply（返信が必要か）を足すため、同じ名前・同じ引数で作り直す（返り値の形が変わるので drop → create）。
-- 取り出しは1つずつ直列（上限の数え方がずれないように）。上限を超えた AI の依頼は pending のまま残す（捨てない）。
-- 範囲はここで決める: AI に渡し終えた位置（agent_seen_seq）より後 〜 部屋の最新。返信先は、最新の合図つき（あれば必ず返信）か、最新の人の本文投稿。
drop function public.agent_claim_jobs(text[], integer);
create function public.agent_claim_jobs(p_agent_keys text[], p_limit int default 10)
returns table (job_id uuid, agent_key text, body text, must_reply boolean)
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  v_n int := 0;
  v_mode text;
  v_from bigint;
  v_to bigint;
  v_anchor uuid;
  v_must boolean;
  v_hour int;
  v_day int;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then raise exception 'limit must be 1..50' using errcode = '22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('minna.agent_claim_jobs', 0));

  -- 1) 古くなった動いている依頼（届いたまま・届け中のまま stale_minutes を過ぎた）を取り消す。
  --    ほかの処理（返信・既読・届けの記録）が持っている依頼は待たずに飛ばす（skip locked: まだ古くない扱い）。
  for r in
    select j.id, j.room_id, j.agent_id
    from public.agent_jobs j
    join public.agent_connections c on c.participant_id = j.agent_id
    left join public.agent_limits l on l.agent_key = c.agent_key
    where j.state in ('delivering', 'delivered') and c.agent_key = any (coalesce(p_agent_keys, '{}'))
      and j.updated_at < now() - make_interval(mins => coalesce(l.stale_minutes, 15))
    order by j.created_at
    for update of j skip locked
  loop
    update public.agent_jobs set state = 'cancelled', updated_at = now() where id = r.id;
    perform public.agent_log('job_cancelled_stale', r.room_id, r.agent_id, r.id);
  end loop;

  -- 2) 取り残された「きっかけになる投稿」（取り消し・届けの失敗のあとに入った投稿）から、続きの依頼を作る。
  --    部屋の最新が渡し終えた位置より先のときだけ、部屋の行をロックして確かめる（投稿・ほかの続きの依頼と直列）。
  for r in
    select s.room_id, c.participant_id as agent_id
    from public.agent_room_settings s
    join public.rooms rm on rm.id = s.room_id
    join public.room_members m on m.room_id = s.room_id and m.state = 'active'
    join public.agent_connections c on c.participant_id = m.participant_id and c.enabled
    where s.enabled and c.agent_key = any (coalesce(p_agent_keys, '{}'))
      and not public.agent_has_open_job(s.room_id, c.participant_id)
      and rm.last_seq > public.agent_seen_seq(s.room_id, c.participant_id)
    order by s.room_id, c.participant_id
  loop
    perform 1 from public.rooms x where x.id = r.room_id for update;
    perform public.agent_wake_next(r.room_id, r.agent_id);
  end loop;

  -- 3) 取り出し
  for r in
    select j.id, j.room_id, j.agent_id, j.created_at, c.agent_key as key, s.mode,
           coalesce(l.per_hour, 0) as per_hour, coalesce(l.per_day, 0) as per_day
    from public.agent_jobs j
    join public.agent_connections c on c.participant_id = j.agent_id
    join public.agent_room_settings s on s.room_id = j.room_id and s.enabled
    left join public.agent_limits l on l.agent_key = c.agent_key
    where j.state = 'pending' and c.enabled and c.agent_key = any (coalesce(p_agent_keys, '{}'))
      and exists (select 1 from public.room_members rm where rm.room_id = j.room_id and rm.participant_id = j.agent_id and rm.state = 'active')
    order by j.created_at
    for update of j skip locked
  loop
    exit when v_n >= p_limit;
    -- 同じ部屋 × AI に、ほかの動いている依頼があるとき（ふだんは1つまでなので起きない。0005 までの DB＝合図つきの投稿
    -- 1件ごとに依頼、から更新したときに残っていた依頼）。同じ会話の範囲を別の依頼IDで何度も渡さない（Codex の指摘）:
    --  * もっと新しい pending があれば、これは取り消す（まとめる。最後の1つだけが残る）。
    --  * 届け中・届いたままの依頼があれば、これは pending のまま待つ（その依頼が終わったあとに、新しい範囲で渡す）。
    if exists (select 1 from public.agent_jobs x
               where x.room_id = r.room_id and x.agent_id = r.agent_id and x.state = 'pending'
                 and (x.created_at, x.id) > (r.created_at, r.id)) then
      update public.agent_jobs set state = 'cancelled', updated_at = now() where id = r.id;
      perform public.agent_log('job_merged', r.room_id, r.agent_id, r.id);
      continue;
    end if;
    continue when exists (select 1 from public.agent_jobs x
                          where x.room_id = r.room_id and x.agent_id = r.agent_id and x.state in ('delivering', 'delivered'));
    -- 上限（取り出した回数。失敗した届けも1回に数える＝相手の起動の回数）
    select count(*) filter (where x.claimed_at > now() - interval '1 hour'), count(*)
      into v_hour, v_day
      from public.agent_jobs x
      where x.agent_id = r.agent_id and x.claimed_at > now() - interval '1 day';
    continue when v_hour >= r.per_hour or v_day >= r.per_day;

    v_from := public.agent_seen_seq(r.room_id, r.agent_id);
    select rm.last_seq into v_to from public.rooms rm where rm.id = r.room_id;
    v_anchor := null; v_must := false;
    select m.id into v_anchor
      from public.messages m join public.participants p on p.id = m.sender_id
      where m.room_id = r.room_id and m.seq > v_from and m.seq <= v_to and public.agent_wakes('signal', m.kind, m.body, m.deleted_at, p.kind)
      order by m.seq desc limit 1;
    if v_anchor is not null then
      v_must := true;
    elsif r.mode = 'all' then
      select m.id into v_anchor
        from public.messages m join public.participants p on p.id = m.sender_id
        where m.room_id = r.room_id and m.seq > v_from and m.seq <= v_to and public.agent_wakes('all', m.kind, m.body, m.deleted_at, p.kind)
        order by m.seq desc limit 1;
    end if;
    if v_anchor is null then
      -- 渡すきっかけが無くなった（取り消された・参加のしかたが合図つきだけに戻った・もう読んである）
      update public.agent_jobs set state = 'cancelled', updated_at = now() where id = r.id;
      perform public.agent_log('job_cancelled_target_gone', r.room_id, r.agent_id, r.id);
      continue;
    end if;
    update public.agent_jobs
      set state = 'delivering', attempts = attempts + 1, claimed_at = now(), updated_at = now(),
          from_seq = v_from, to_seq = v_to, must_reply = v_must, reply_to_id = v_anchor
      where id = r.id;
    v_n := v_n + 1;
    job_id := r.id; agent_key := r.key; must_reply := v_must;
    body := public.agent_conversation(r.room_id, v_from, v_to);
    return next;
  end loop;
end $$;

-- 届けた結果の記録（0004 の置き換え）。届け中のときだけ状態を変える。
-- 届けが失敗したら、その依頼は送り直さず、届け中に入った投稿があれば続きの依頼を作る（依頼 → 部屋の行の順でロック）。
-- 届けの結果が記録される前に AI が読んだ・返信した・期限切れで取り消された依頼は、状態を変えず記録だけ残す（例外にしない）。
create or replace function public.agent_finish_delivery(p_job_id uuid, p_outcome text, p_http_status int default null) returns text
language plpgsql security definer set search_path = '' as $$
declare v_job public.agent_jobs;
begin
  if p_outcome not in ('delivered', 'delivery_failed_http', 'delivery_failed_network', 'delivery_unknown') then
    raise exception 'unknown outcome' using errcode = '22023';
  end if;
  select * into v_job from public.agent_jobs j where j.id = p_job_id for update;
  if not found then raise exception 'job not found' using errcode = 'P0002'; end if;
  if v_job.state = 'delivering' then
    update public.agent_jobs
      set state = case when p_outcome = 'delivered' then 'delivered' else 'failed' end,
          delivered_at = case when p_outcome = 'delivered' then now() else delivered_at end,
          updated_at = now()
      where id = v_job.id returning * into v_job;
    if v_job.state = 'failed' then
      perform 1 from public.rooms r where r.id = v_job.room_id for update;
      perform public.agent_log(p_outcome, v_job.room_id, v_job.agent_id, v_job.id, p_http_status);
      perform public.agent_wake_next(v_job.room_id, v_job.agent_id);
      return v_job.state;
    end if;
  elsif v_job.state = 'pending' then
    raise exception 'job is pending, not delivering' using errcode = '42501';
  end if;
  perform public.agent_log(p_outcome, v_job.room_id, v_job.agent_id, v_job.id, p_http_status);
  return v_job.state;
end $$;

-- ---------------------------------------------------------------- AI の「読んだ」入口（anon キー＋AI ごとのトークン。agent_reply と同じ鍵）
-- 既読を、渡した範囲の終わり（to_seq）まで進める。返信が要らない依頼はここで終わり（read）、続きの依頼があれば作る。
-- 返信が必要な依頼（must_reply）は、読んだ記録だけ付けて、返信が来るまで動いている依頼のまま。
-- 返り値: { ok: true, must_reply, duplicate } / { ok: false, error }（agent_reply と同じ種類のエラー）。
create function public.agent_read(p_token text, p_job_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_conn  public.agent_connections;
  v_job   public.agent_jobs;
  v_on    boolean;
  v_state text;
  v_to    bigint;
  v_no    constant jsonb := jsonb_build_object('ok', false);
begin
  if p_token is null or char_length(p_token) not between 32 and 256 then
    return v_no || jsonb_build_object('error', 'unauthorized');
  end if;
  select * into v_conn from public.agent_connections c where c.token_hash = sha256(convert_to(p_token, 'UTF8'));
  if not found then return v_no || jsonb_build_object('error', 'unauthorized'); end if;
  if not v_conn.enabled then
    perform public.agent_log('read_rejected', null, v_conn.participant_id, p_job_id);
    return v_no || jsonb_build_object('error', 'agent_disabled');
  end if;
  select * into v_job from public.agent_jobs j where j.id = p_job_id for update;
  if not found or v_job.agent_id <> v_conn.participant_id then
    perform public.agent_log('read_rejected', null, v_conn.participant_id, p_job_id);
    return v_no || jsonb_build_object('error', 'job_not_found');
  end if;
  if v_job.state in ('read', 'replied') then
    perform public.agent_log('read_duplicate', v_job.room_id, v_job.agent_id, v_job.id);
    return jsonb_build_object('ok', true, 'duplicate', true, 'must_reply', false);
  end if;
  if v_job.state = 'cancelled' then
    perform public.agent_log('read_rejected', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'job_cancelled');
  end if;
  if v_job.state = 'pending' then
    perform public.agent_log('read_rejected', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'job_state');
  end if;
  if coalesce(v_job.claimed_at, v_job.created_at) < now() - interval '24 hours' then
    perform public.agent_log('read_rejected', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'expired');
  end if;

  -- ロックの順番は agent_reply と同じ: 依頼 → 部屋の行 → AI の接続・部屋のスイッチ・所属（共有）
  perform 1 from public.rooms r where r.id = v_job.room_id for update;
  select * into v_conn from public.agent_connections c where c.participant_id = v_job.agent_id for share;
  if not found or v_conn.token_hash <> sha256(convert_to(p_token, 'UTF8')) then
    return v_no || jsonb_build_object('error', 'unauthorized');
  end if;
  if not v_conn.enabled then
    perform public.agent_log('read_rejected', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'agent_disabled');
  end if;
  select s.enabled into v_on from public.agent_room_settings s where s.room_id = v_job.room_id for share;
  if not coalesce(v_on, false) then
    perform public.agent_log('read_rejected', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'room_disabled');
  end if;
  select m.state into v_state from public.room_members m join public.participants p on p.id = m.participant_id
    where m.room_id = v_job.room_id and m.participant_id = v_job.agent_id and p.kind = 'agent' for share of m;
  if v_state is distinct from 'active' then
    perform public.agent_log('read_rejected', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'not_member');
  end if;

  -- 0004 の依頼（範囲なし）は、元の投稿までを読んだことにする
  v_to := coalesce(v_job.to_seq, (select m.seq from public.messages m where m.room_id = v_job.room_id and m.id = v_job.message_id));
  perform public.agent_advance_read(v_job.room_id, v_job.agent_id, v_to);
  if v_job.to_seq is null or v_job.must_reply then
    -- 返信が必要な依頼（合図つきを含む・0004 の依頼）: 読んだ記録だけ付け、返信が来るまで動いている依頼のまま
    update public.agent_jobs set read_at = coalesce(read_at, now()), updated_at = now() where id = v_job.id;
    perform public.agent_log('read', v_job.room_id, v_job.agent_id, v_job.id);
    return jsonb_build_object('ok', true, 'duplicate', false, 'must_reply', true);
  end if;
  update public.agent_jobs set state = 'read', read_at = coalesce(read_at, now()), updated_at = now() where id = v_job.id;
  perform public.agent_log('read', v_job.room_id, v_job.agent_id, v_job.id);
  perform public.agent_wake_next(v_job.room_id, v_job.agent_id);
  return jsonb_build_object('ok', true, 'duplicate', false, 'must_reply', false);
end $$;

-- ---------------------------------------------------------------- AI の返信の入口（0005 の置き換え）
-- 0005 との違い: 読んだだけで終わった依頼（read）にも返信できる（1回だけ）。返信先は reply_to_id（無ければ message_id）。
-- 期限は取り出した時刻から24時間（0004 の依頼は作った時刻から）。返信と同時に既読を to_seq まで進め、続きの依頼があれば作る。
-- ロックの順番・返り値・エラーの種類・権限は 0005 と同じ。
create or replace function public.agent_reply(p_token text, p_job_id uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_conn public.agent_connections;
  v_job  public.agent_jobs;
  v_dead timestamptz;
  v_on   boolean;
  v_state text;
  v_seq  bigint;
  v_tseq bigint;
  v_target uuid;
  v_row  public.messages;
  v_no   constant jsonb := jsonb_build_object('ok', false);
begin
  if p_token is null or char_length(p_token) not between 32 and 256 then
    return v_no || jsonb_build_object('error', 'unauthorized');
  end if;
  select * into v_conn from public.agent_connections c where c.token_hash = sha256(convert_to(p_token, 'UTF8'));
  if not found then return v_no || jsonb_build_object('error', 'unauthorized'); end if;
  if not v_conn.enabled then
    perform public.agent_log('reply_rejected_agent_disabled', null, v_conn.participant_id, p_job_id);
    return v_no || jsonb_build_object('error', 'agent_disabled');
  end if;

  select * into v_job from public.agent_jobs j where j.id = p_job_id for update;
  if not found or v_job.agent_id <> v_conn.participant_id then
    perform public.agent_log('reply_rejected_wrong_agent', null, v_conn.participant_id, p_job_id);
    return v_no || jsonb_build_object('error', 'job_not_found');
  end if;
  if v_job.state = 'replied' then
    perform public.agent_log('reply_duplicate', v_job.room_id, v_job.agent_id, v_job.id);
    return jsonb_build_object('ok', true, 'duplicate', true, 'message_id', v_job.reply_message_id);
  end if;
  if v_job.state = 'cancelled' then
    perform public.agent_log('reply_rejected_job_state', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'job_cancelled');
  end if;
  if coalesce(v_job.claimed_at, v_job.created_at) < now() - interval '24 hours' then
    perform public.agent_log('reply_rejected_expired', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'expired');
  end if;
  if p_body is null or char_length(p_body) not between 1 and 2000 or p_body ~ '^[\s　]*$' then
    perform public.agent_log('reply_rejected_invalid_body', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'invalid_body');
  end if;

  perform 1 from public.rooms r where r.id = v_job.room_id for update;
  select * into v_conn from public.agent_connections c where c.participant_id = v_job.agent_id for share;
  if not found or v_conn.token_hash <> sha256(convert_to(p_token, 'UTF8')) then
    return v_no || jsonb_build_object('error', 'unauthorized');
  end if;
  if not v_conn.enabled then
    perform public.agent_log('reply_rejected_agent_disabled', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'agent_disabled');
  end if;
  select s.enabled into v_on from public.agent_room_settings s where s.room_id = v_job.room_id for share;
  if not coalesce(v_on, false) then
    perform public.agent_log('reply_rejected_room_disabled', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'room_disabled');
  end if;
  select m.state into v_state from public.room_members m join public.participants p on p.id = m.participant_id
    where m.room_id = v_job.room_id and m.participant_id = v_job.agent_id and p.kind = 'agent' for share of m;
  if v_state is distinct from 'active' then
    perform public.agent_log('reply_rejected_not_member', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'not_member');
  end if;
  v_target := coalesce(v_job.reply_to_id, v_job.message_id);
  select m.deleted_at, m.seq into v_dead, v_tseq from public.messages m where m.room_id = v_job.room_id and m.id = v_target for share;
  if not found or v_dead is not null then
    perform public.agent_log('reply_rejected_target_gone', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'target_gone');
  end if;
  update public.rooms set last_seq = last_seq + 1 where id = v_job.room_id returning last_seq into v_seq;
  perform set_config('minna.agent_replying', v_job.agent_id::text, true);
  insert into public.messages (room_id, sender_id, seq, kind, body, reply_to_id, client_message_id)
  values (v_job.room_id, v_job.agent_id, v_seq, 'text', p_body, v_target, v_job.id)
  returning * into v_row;
  perform set_config('minna.agent_replying', '', true);
  update public.agent_jobs set state = 'replied', reply_message_id = v_row.id, replied_at = now(),
         read_at = coalesce(read_at, now()), updated_at = now()
    where id = v_job.id;
  -- 返信した＝渡した範囲を読んだ（返信の URL を開いただけのラバちゃんも、ここで既読になる）
  perform public.agent_advance_read(v_job.room_id, v_job.agent_id, coalesce(v_job.to_seq, v_tseq));
  perform public.agent_log('replied', v_job.room_id, v_job.agent_id, v_job.id);
  perform public.agent_wake_next(v_job.room_id, v_job.agent_id);
  return jsonb_build_object('ok', true, 'duplicate', false, 'message_id', v_row.id, 'seq', v_row.seq);
end $$;

-- ---------------------------------------------------------------- 画面用: この部屋の AI（どの参加者がどの AI か）。有効な人メンバーだけが見られる。
-- 既読の色（Claude は紫・ラバちゃんは緑）を決めるために使う。トークンや設定は返さない。
create function public.room_agents(p_room_id uuid) returns table (participant_id uuid, agent_key text)
language sql stable security definer set search_path = '' as $$
  select c.participant_id, c.agent_key
  from public.agent_connections c
  join public.room_members m on m.participant_id = c.participant_id and m.room_id = p_room_id
  where public.is_active_human_member(p_room_id)
$$;

-- ---------------------------------------------------------------- 管理操作（service_role 専用。scripts/admin.mjs）
create function public.admin_set_agent_room_mode(p_room_id uuid, p_mode text) returns text
language plpgsql security definer set search_path = '' as $$
begin
  if p_mode is null or p_mode not in ('signal', 'all') then raise exception 'mode must be signal or all' using errcode = '22023'; end if;
  if not exists (select 1 from public.rooms r where r.id = p_room_id) then raise exception 'room not found' using errcode = 'P0002'; end if;
  insert into public.agent_room_settings as s (room_id, mode) values (p_room_id, p_mode)
  on conflict (room_id) do update set mode = excluded.mode, updated_at = now();
  perform public.agent_log('room_mode_set', p_room_id, null, null);
  return p_mode;
end $$;

create function public.admin_set_agent_limits(p_agent_key text, p_per_hour int, p_per_day int, p_stale_minutes int default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_agent_key is null or p_agent_key not in ('lava', 'claude') then raise exception 'agent_key must be lava or claude' using errcode = '22023'; end if;
  insert into public.agent_limits as l (agent_key, per_hour, per_day, stale_minutes)
  values (p_agent_key, p_per_hour, p_per_day, coalesce(p_stale_minutes, 15))
  on conflict (agent_key) do update
    set per_hour = excluded.per_hour, per_day = excluded.per_day,
        stale_minutes = coalesce(p_stale_minutes, l.stale_minutes), updated_at = now();
  perform public.agent_log('agent_limits_set', null, null, null);
end $$;

-- ---------------------------------------------------------------- 関数の権限（全部明示。PUBLIC の既定の実行権限も外す）
do $$
declare f text;
begin
  foreach f in array array[
    'public.agent_advance_read(uuid,uuid,bigint)',
    'public.agent_has_open_job(uuid,uuid)',
    'public.agent_wakes(text,text,text,timestamp with time zone,text)',
    'public.agent_wake_next(uuid,uuid)',
    'public.agent_seen_seq(uuid,uuid)',
    'public.agent_conversation(uuid,bigint,bigint)',
    'public.agent_line(text,text,text,text,integer)',
    'public.enqueue_agent_jobs()',
    'public.agent_claim_jobs(text[],integer)',
    'public.agent_finish_delivery(uuid,text,integer)',
    'public.agent_read(text,uuid)',
    'public.agent_reply(text,uuid,text)',
    'public.room_agents(uuid)',
    'public.admin_set_agent_room_mode(uuid,text)',
    'public.admin_set_agent_limits(text,integer,integer,integer)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
  foreach f in array array[
    'public.agent_claim_jobs(text[],integer)',
    'public.agent_finish_delivery(uuid,text,integer)',
    'public.admin_set_agent_room_mode(uuid,text)',
    'public.admin_set_agent_limits(text,integer,integer,integer)'
  ] loop
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
-- AI の入口（返信・読んだ）だけは、ログインしていない（anon キーの）呼び出しに開く。本人確認はトークンで関数の中が行う。
grant execute on function public.agent_reply(text, uuid, text) to anon;
grant execute on function public.agent_read(text, uuid) to anon;
-- 画面（ログイン中の人）用。中で有効な人メンバーかを確かめる。
grant execute on function public.room_agents(uuid) to authenticated;
