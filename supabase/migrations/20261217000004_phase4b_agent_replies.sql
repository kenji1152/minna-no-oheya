-- みんなのお部屋 フェーズ4B: ラバちゃん・Claude が、合図つきの人の投稿に、本人名義で1回ずつ返信する（作業票 #13・docs/design.md §15）
-- 実行先は「ローカルSupabase」または「隔離した検証用DB」のみ。既存の部屋は、明示的に有効にしない限り何も変わらない（既定は無効）。
--
-- 方針:
--  * AI は今までどおり Supabase Auth にはログインしない（participants_kind_status: kind='agent' は status='unconnected'・auth_user_id null のまま。
--    この制約は変えない）。AI 本人の確認は、別の口 agent_reply に渡す「AI ごとの返信用トークン」だけで行う。
--    トークンは DB には SHA-256 のハッシュだけを置く（平文は管理者の手元で作り、DB には送らない）。
--    表示名・アイコンは本人確認に使わない（トークン → agent_connections.participant_id だけが根拠）。
--  * AI ができることは「自分宛てのジョブ1件に、その元の投稿への返信を1回」だけ。部屋・投稿・送信者は引数で選べない（ジョブが決める）。
--  * ジョブは、人（kind='human'）の本文投稿で、本文が合図（先頭が「@AI 」）で始まり、部屋が有効なときだけ作られる。
--    AI の投稿からは作らない（AI 同士の連鎖なし）。同じ投稿 × 同じ AI のジョブは1件だけ（一意制約）。
--  * 返信は AI ごとに各1件まで: agent_jobs (message_id, agent_id) の一意制約と、返信の client_message_id = ジョブID
--    （messages_idempotency (room_id, sender_id, client_message_id)）の二重の一意制約で守る。
--  * 外へ届ける処理（webhook 等）は DB の外（lib/agent-dispatch.ts）。DB は「届ける対象の取り出し」と「結果の記録」だけを持つ。
--    外へ渡すのは、ジョブID と対象の投稿の本文だけ（履歴・添付・認証情報・送信者名は渡さない）。
--  * 失敗は種類を分けて agent_events に記録する（本文・トークンは記録しない）。停止は部屋ごと・AI ごとのスイッチ。
--  * ホスト版の既定権限には頼らない。表・関数の権限は、ここで全部明示する（PR #15）。

-- ---------------------------------------------------------------- 合図
-- 先頭が「@AI」（半角/全角の @・A・I。大文字小文字どちらも）＋空白（全角含む）＋本文。lib/agent-signal.ts と同じ規則（単体テストで一致を検査）。
create function public.agent_signal(p_body text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(p_body ~ '^[@＠][AaＡａ][IiＩｉ][[:space:]　]+[^[:space:]　]', false)
$$;

-- ---------------------------------------------------------------- 表
-- 部屋ごとの許可（停止スイッチ）。行が無い部屋・enabled=false の部屋では何も起きない（既定は無効）。
create table public.agent_room_settings (
  room_id    uuid primary key references public.rooms (id) on delete restrict,
  enabled    boolean not null default false,
  updated_at timestamptz not null default now()
);

-- AI ごとの接続（本人確認と停止スイッチ）。agent_key は届け先の設定（環境変数の名前）を選ぶための固定の名前。
create table public.agent_connections (
  participant_id uuid primary key references public.participants (id) on delete restrict,
  agent_key      text not null unique check (agent_key in ('lava', 'claude')),
  token_hash     bytea check (token_hash is null or octet_length(token_hash) = 32),  -- SHA-256。平文は持たない
  enabled        boolean not null default false,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint agent_connections_enabled_has_token check (not enabled or token_hash is not null)
);
create unique index agent_connections_token_hash_unique on public.agent_connections (token_hash) where token_hash is not null;

-- 届ける仕事（1つの合図つき投稿 × 1人の AI につき1件）。本文はコピーしない（取り消されたら届けない）。
--  pending: まだ届けていない / delivering: 届け中（取り出し済み） / delivered: 届けた / failed: 届けられなかった（自動の再送はしない）
--  replied: 返信済み（終わり） / cancelled: 届けない（元の投稿の取消・期限切れ）
create table public.agent_jobs (
  id               uuid primary key default gen_random_uuid(),
  room_id          uuid not null references public.rooms (id) on delete restrict,
  message_id       uuid not null,
  agent_id         uuid not null references public.participants (id) on delete restrict,
  state            text not null default 'pending'
                     check (state in ('pending', 'delivering', 'delivered', 'failed', 'replied', 'cancelled')),
  attempts         int not null default 0 check (attempts >= 0),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  delivered_at     timestamptz,
  replied_at       timestamptz,
  reply_message_id uuid unique,
  constraint agent_jobs_once unique (message_id, agent_id),
  constraint agent_jobs_message_same_room foreign key (room_id, message_id) references public.messages (room_id, id),
  constraint agent_jobs_reply_same_room foreign key (room_id, reply_message_id) references public.messages (room_id, id),
  constraint agent_jobs_replied_has_reply check ((state = 'replied') = (reply_message_id is not null))
);

-- 記録（時刻・種類・内部ID・HTTPの状態番号だけ。本文・トークン・URL は持たない）。追記のみ。
create table public.agent_events (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  kind        text not null check (kind in (
                -- 届け（lib/agent-dispatch.ts からの報告）
                'delivered', 'delivery_failed_http', 'delivery_failed_network', 'delivery_unknown',
                'job_cancelled_target_gone', 'job_cancelled_expired',
                -- 返信（agent_reply）
                'replied', 'reply_duplicate',
                'reply_rejected_agent_disabled', 'reply_rejected_wrong_agent', 'reply_rejected_room_disabled',
                'reply_rejected_not_member', 'reply_rejected_target_gone', 'reply_rejected_expired',
                'reply_rejected_job_state', 'reply_rejected_invalid_body',
                -- 管理操作
                'room_enabled', 'room_disabled', 'agent_enabled', 'agent_disabled', 'agent_token_set', 'agent_member_state')),
  room_id     uuid,
  agent_id    uuid,
  job_id      uuid,
  http_status int
);
create function public.agent_events_append_only() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'agent_events is append-only' using errcode = '42501';
end $$;
create trigger agent_events_no_change before update or delete on public.agent_events
  for each row execute function public.agent_events_append_only();

create function public.agent_log(p_kind text, p_room uuid, p_agent uuid, p_job uuid, p_http int default null) returns void
language sql security definer set search_path = '' as $$
  insert into public.agent_events (kind, room_id, agent_id, job_id, http_status) values (p_kind, p_room, p_agent, p_job, p_http)
$$;

-- RLS: ポリシーは作らない（= anon / authenticated は読めない・書けない）。
alter table public.agent_room_settings enable row level security;
alter table public.agent_connections   enable row level security;
alter table public.agent_jobs          enable row level security;
alter table public.agent_events        enable row level security;
revoke all on public.agent_room_settings, public.agent_connections, public.agent_jobs, public.agent_events from public, anon, authenticated, service_role;
-- 管理用キー（状態の確認・届ける処理）は読むだけ。トークンのハッシュの列は読ませない。書き換えは下の関数だけ。
grant select on public.agent_room_settings, public.agent_jobs, public.agent_events to service_role;
grant select (participant_id, agent_key, enabled, created_at, updated_at) on public.agent_connections to service_role;

-- ---------------------------------------------------------------- 送信者の規則（人だけ → 「agent_reply の中の、その AI 本人」だけ例外）
-- フェーズ1の「送信者は人だけ」は、直接の INSERT ではそのまま。agent_reply が、その場で確かめた AI の ID を
-- セッション変数に入れている間だけ、その AI の行を1つ通す（フェーズ3の取消と同じ作り。関数の中で立てて、すぐ戻す）。
create or replace function public.messages_require_human_sender() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from public.participants p where p.id = new.sender_id and p.kind = 'human') then
    return new;
  end if;
  if coalesce(current_setting('minna.agent_replying', true), '') = new.sender_id::text
     and exists (select 1 from public.participants p where p.id = new.sender_id and p.kind = 'agent') then
    return new;
  end if;
  raise exception 'sender must be a human participant' using errcode = '23514';
end $$;

-- ---------------------------------------------------------------- ジョブを作る（投稿の保存と同じトランザクション）
create function public.enqueue_agent_jobs() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind <> 'text' or new.deleted_at is not null or not public.agent_signal(new.body) then return null; end if;
  -- AI の投稿からは作らない（連鎖なし）。人の投稿だけ。
  if not exists (select 1 from public.participants p where p.id = new.sender_id and p.kind = 'human') then return null; end if;
  if not exists (select 1 from public.agent_room_settings s where s.room_id = new.room_id and s.enabled) then return null; end if;
  insert into public.agent_jobs (room_id, message_id, agent_id)
    select new.room_id, new.id, c.participant_id
    from public.agent_connections c
    join public.participants p on p.id = c.participant_id and p.kind = 'agent'
    join public.room_members m on m.participant_id = c.participant_id and m.room_id = new.room_id and m.state = 'active'
    where c.enabled
  on conflict (message_id, agent_id) do nothing;
  return null;
end $$;
create trigger messages_enqueue_agent_jobs after insert on public.messages
  for each row execute function public.enqueue_agent_jobs();

-- ---------------------------------------------------------------- AI の返信の入口（anon キー＋AI ごとのトークン）
-- 返り値は jsonb: { ok: true, message_id, seq, duplicate } / { ok: false, error }。
-- 拒否も記録を残したいので、例外ではなく結果で返す（例外にすると記録ごと巻き戻る）。
-- トークンが誰のものでもないときは記録しない（誰のものとも言えず、記録を溢れさせられるため）。
create function public.agent_reply(p_token text, p_job_id uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_conn public.agent_connections;
  v_job  public.agent_jobs;
  v_dead timestamptz;
  v_seq  bigint;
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
    -- 無いジョブ・別の AI 宛てのジョブ（なりすまし）は同じ答え（他の AI のジョブがあるかどうかを教えない）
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
  if not exists (select 1 from public.agent_room_settings s where s.room_id = v_job.room_id and s.enabled) then
    perform public.agent_log('reply_rejected_room_disabled', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'room_disabled');
  end if;
  if not exists (select 1 from public.room_members m join public.participants p on p.id = m.participant_id
                 where m.room_id = v_job.room_id and m.participant_id = v_job.agent_id and m.state = 'active' and p.kind = 'agent') then
    perform public.agent_log('reply_rejected_not_member', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'not_member');
  end if;
  if v_job.created_at < now() - interval '24 hours' then
    perform public.agent_log('reply_rejected_expired', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'expired');
  end if;
  if p_body is null or char_length(p_body) not between 1 and 2000 or p_body ~ '^[\s　]*$' then
    perform public.agent_log('reply_rejected_invalid_body', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'invalid_body');
  end if;

  -- ロックの順番は既存の関数とそろえる: ジョブ → 部屋の行（send_message と同じ）→ 元の投稿（send_message の返信先の外部キーと同じ向き）。
  -- retract_message は元の投稿の行だけをロックし、部屋の行は取らないので、輪にならない。
  perform 1 from public.rooms r where r.id = v_job.room_id for update;
  -- 元の投稿の取消状態は、ロックを取ってから確かめ、返信の保存（コミット）まで持つ（Codex P2）。
  -- ロック待ちの間に取消がコミットされていれば、ここで最新の状態を読んで拒否する。逆にこちらが先なら、取消は返信の保存の後になる。
  select m.deleted_at into v_dead from public.messages m where m.room_id = v_job.room_id and m.id = v_job.message_id for share;
  if not found or v_dead is not null then
    perform public.agent_log('reply_rejected_target_gone', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'target_gone');
  end if;
  -- 採番 → 保存（返信先は元の投稿、client_message_id はジョブID）
  update public.rooms set last_seq = last_seq + 1 where id = v_job.room_id returning last_seq into v_seq;
  perform set_config('minna.agent_replying', v_job.agent_id::text, true);
  insert into public.messages (room_id, sender_id, seq, kind, body, reply_to_id, client_message_id)
  values (v_job.room_id, v_job.agent_id, v_seq, 'text', p_body, v_job.message_id, v_job.id)
  returning * into v_row;
  perform set_config('minna.agent_replying', '', true);
  update public.agent_jobs set state = 'replied', reply_message_id = v_row.id, replied_at = now(), updated_at = now()
    where id = v_job.id;
  perform public.agent_log('replied', v_job.room_id, v_job.agent_id, v_job.id);
  return jsonb_build_object('ok', true, 'duplicate', false, 'message_id', v_row.id, 'seq', v_row.seq);
end $$;

-- ---------------------------------------------------------------- 届ける処理（service_role 専用。lib/agent-dispatch.ts が使う）
-- 取り出し: 指定した AI（届け先の設定がある AI だけ）の pending のジョブを、届け中にして返す。返すのは ジョブID・AI の名前・対象の本文だけ。
-- 同時に呼ばれても同じジョブを2回渡さない（skip locked）。元の投稿が取り消されたもの・24時間を過ぎたものは届けずに cancelled。
create function public.agent_claim_jobs(p_agent_keys text[], p_limit int default 10)
returns table (job_id uuid, agent_key text, body text)
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 then raise exception 'limit must be 1..50' using errcode = '22023'; end if;
  for r in
    select j.id, j.room_id, j.agent_id, j.created_at, c.agent_key, m.body, m.deleted_at
    from public.agent_jobs j
    join public.agent_connections c on c.participant_id = j.agent_id
    join public.messages m on m.room_id = j.room_id and m.id = j.message_id
    where j.state = 'pending' and c.enabled and c.agent_key = any (coalesce(p_agent_keys, '{}'))
      and exists (select 1 from public.agent_room_settings s where s.room_id = j.room_id and s.enabled)
      and exists (select 1 from public.room_members rm where rm.room_id = j.room_id and rm.participant_id = j.agent_id and rm.state = 'active')
    order by j.created_at
    limit p_limit
    for update of j skip locked
  loop
    if r.deleted_at is not null then
      update public.agent_jobs set state = 'cancelled', updated_at = now() where id = r.id;
      perform public.agent_log('job_cancelled_target_gone', r.room_id, r.agent_id, r.id);
    elsif r.created_at < now() - interval '24 hours' then
      update public.agent_jobs set state = 'cancelled', updated_at = now() where id = r.id;
      perform public.agent_log('job_cancelled_expired', r.room_id, r.agent_id, r.id);
    else
      update public.agent_jobs set state = 'delivering', attempts = attempts + 1, updated_at = now() where id = r.id;
      job_id := r.id; agent_key := r.agent_key; body := r.body;
      return next;
    end if;
  end loop;
end $$;

-- 届けた結果の記録。届け中のジョブだけ。返信が先に来ていれば（replied）状態は変えず記録だけ残す。
-- 失敗は自動では送り直さない（Claude のルーティンは冪等キーが無く、送り直すと別の作業が増えるため）。
create function public.agent_finish_delivery(p_job_id uuid, p_outcome text, p_http_status int default null) returns text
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
  elsif v_job.state <> 'replied' then
    raise exception 'job is %, not delivering', v_job.state using errcode = '42501';
  end if;
  perform public.agent_log(p_outcome, v_job.room_id, v_job.agent_id, v_job.id, p_http_status);
  return v_job.state;
end $$;

-- ---------------------------------------------------------------- 管理操作（service_role 専用。scripts/admin.mjs）
-- 部屋のスイッチ（既定は無効）
create function public.admin_set_agent_room(p_room_id uuid, p_enabled boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_enabled is null then raise exception 'enabled is required' using errcode = '22023'; end if;
  if not exists (select 1 from public.rooms r where r.id = p_room_id) then raise exception 'room not found' using errcode = 'P0002'; end if;
  insert into public.agent_room_settings as s (room_id, enabled) values (p_room_id, p_enabled)
  on conflict (room_id) do update set enabled = excluded.enabled, updated_at = now();
  perform public.agent_log(case when p_enabled then 'room_enabled' else 'room_disabled' end, p_room_id, null, null);
  return p_enabled;
end $$;

-- AI の返信用トークンを設定する（作り直すと古いトークンは使えなくなる）。受け取るのはハッシュ（32バイト）だけ。
-- 新しく接続を作るときは無効のまま（有効化は admin_set_agent_enabled）。
create function public.admin_set_agent_token(p_participant_id uuid, p_agent_key text, p_token_hash bytea) returns void
language plpgsql security definer set search_path = '' as $$
declare v_key text;
begin
  if p_token_hash is null or octet_length(p_token_hash) <> 32 then raise exception 'token hash must be 32 bytes' using errcode = '22023'; end if;
  if not exists (select 1 from public.participants p where p.id = p_participant_id and p.kind = 'agent') then
    raise exception 'participant is not an agent' using errcode = '42501';
  end if;
  select c.agent_key into v_key from public.agent_connections c where c.participant_id = p_participant_id for update;
  if found then
    if v_key <> p_agent_key then raise exception 'agent_key cannot be changed' using errcode = '42501'; end if;
    update public.agent_connections set token_hash = p_token_hash, updated_at = now() where participant_id = p_participant_id;
  else
    insert into public.agent_connections (participant_id, agent_key, token_hash) values (p_participant_id, p_agent_key, p_token_hash);
  end if;
  perform public.agent_log('agent_token_set', null, p_participant_id, null);
end $$;

-- AI のスイッチ
create function public.admin_set_agent_enabled(p_participant_id uuid, p_enabled boolean) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_enabled is null then raise exception 'enabled is required' using errcode = '22023'; end if;
  update public.agent_connections set enabled = p_enabled, updated_at = now() where participant_id = p_participant_id;
  if not found then raise exception 'agent connection not found (set a token first)' using errcode = 'P0002'; end if;
  perform public.agent_log(case when p_enabled then 'agent_enabled' else 'agent_disabled' end, null, p_participant_id, null);
  return p_enabled;
end $$;

-- AI の部屋への出入り（退室・無効化・戻す）。人の無効化（admin_deactivate_member）は人だけが対象なので、AI 用はこれ。
create function public.admin_set_agent_member_state(p_room_id uuid, p_participant_id uuid, p_state text) returns text
language plpgsql security definer set search_path = '' as $$
begin
  if p_state not in ('active', 'left', 'revoked') then raise exception 'state must be active, left or revoked' using errcode = '22023'; end if;
  if not exists (select 1 from public.participants p where p.id = p_participant_id and p.kind = 'agent') then
    raise exception 'participant is not an agent' using errcode = '42501';
  end if;
  update public.room_members set state = p_state where room_id = p_room_id and participant_id = p_participant_id;
  if not found then raise exception 'not a member of this room' using errcode = 'P0002'; end if;
  perform public.agent_log('agent_member_state', p_room_id, p_participant_id, null);
  return p_state;
end $$;

-- ---------------------------------------------------------------- 関数の権限（全部明示。PUBLIC の既定の実行権限も外す）
do $$
declare f text;
begin
  foreach f in array array[
    'public.agent_signal(text)',
    'public.agent_events_append_only()',
    'public.agent_log(text,uuid,uuid,uuid,integer)',
    'public.enqueue_agent_jobs()',
    'public.agent_reply(text,uuid,text)',
    'public.agent_claim_jobs(text[],integer)',
    'public.agent_finish_delivery(uuid,text,integer)',
    'public.admin_set_agent_room(uuid,boolean)',
    'public.admin_set_agent_token(uuid,text,bytea)',
    'public.admin_set_agent_enabled(uuid,boolean)',
    'public.admin_set_agent_member_state(uuid,uuid,text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
  foreach f in array array[
    'public.agent_claim_jobs(text[],integer)',
    'public.agent_finish_delivery(uuid,text,integer)',
    'public.admin_set_agent_room(uuid,boolean)',
    'public.admin_set_agent_token(uuid,text,bytea)',
    'public.admin_set_agent_enabled(uuid,boolean)',
    'public.admin_set_agent_member_state(uuid,uuid,text)'
  ] loop
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
-- AI の返信の入口だけは、ログインしていない（anon キーの）呼び出しに開く。本人確認はトークンで関数の中が行う。
grant execute on function public.agent_reply(text, uuid, text) to anon;
