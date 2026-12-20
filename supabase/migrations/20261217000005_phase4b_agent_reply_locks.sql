-- フェーズ4B の修正（作業票 #13・PR #16 への Codex P2）: AI の返信と、停止・退室の競合。
-- 0004 の agent_reply は、部屋のスイッチ・AI のスイッチ・AI の所属を「ロックなしで」読んでから部屋の行のロックを待つため、
-- 待っている間に停止・退室がコミットされても、古い判定のまま返信を保存できた（停止後に書き込まれる）。
-- ここでは agent_reply だけを置き換える（0004 は実クラウドに適用済みなので書き換えない。追加だけ）:
--  * 部屋の行のロックを取ってから、停止・所属の状態を読み直し、その行を共有ロックで返信の保存（コミット）まで持つ。
--  * ロックの順番: ジョブ → 部屋の行 → AI の接続・部屋のスイッチ・所属の行（共有）→ 元の投稿（共有）。
--    管理関数は対象の1行だけを書き換えて他のロックを取らないので、変えずに済む（返信中の停止は、返信のコミットを待つ）。
-- 返り値・エラーの種類・記録の種類・権限は 0004 と同じ。

create or replace function public.agent_reply(p_token text, p_job_id uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_conn public.agent_connections;
  v_job  public.agent_jobs;
  v_dead timestamptz;
  v_on   boolean;
  v_state text;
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
  if v_job.created_at < now() - interval '24 hours' then
    perform public.agent_log('reply_rejected_expired', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'expired');
  end if;
  if p_body is null or char_length(p_body) not between 1 and 2000 or p_body ~ '^[\s　]*$' then
    perform public.agent_log('reply_rejected_invalid_body', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'invalid_body');
  end if;

  -- ロックの順番は既存の関数とそろえる: ジョブ → 部屋の行（send_message と同じ）→ 停止・所属の状態の行（共有ロック）→ 元の投稿（共有ロック）。
  --  - 管理関数（admin_set_agent_room / admin_set_agent_enabled / admin_set_agent_member_state）は、それぞれ対象の1行だけを書き換え、
  --    ほかのロックを取らないので、輪にならない。retract_message は元の投稿の行だけ、send_message は部屋の行だけを取る。
  --  - 停止・所属の状態は、部屋の行のロックを取った「後で」読み直し、共有ロックで返信の保存（コミット）まで持つ（Codex P2・0005）。
  --    ロック待ちの間に停止・退室がコミットされていれば、ここで最新の状態を読んで拒否する。逆にこちらが先なら、停止は返信の保存の後になる。
  perform 1 from public.rooms r where r.id = v_job.room_id for update;
  -- AI 自体のスイッチ（とトークン。待つ間に作り直されていれば、もう本人とは言えない）
  select * into v_conn from public.agent_connections c where c.participant_id = v_job.agent_id for share;
  if not found or v_conn.token_hash <> sha256(convert_to(p_token, 'UTF8')) then
    return v_no || jsonb_build_object('error', 'unauthorized');
  end if;
  if not v_conn.enabled then
    perform public.agent_log('reply_rejected_agent_disabled', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'agent_disabled');
  end if;
  -- 部屋のスイッチ
  select s.enabled into v_on from public.agent_room_settings s where s.room_id = v_job.room_id for share;
  if not coalesce(v_on, false) then
    perform public.agent_log('reply_rejected_room_disabled', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'room_disabled');
  end if;
  -- AI の部屋への所属（退室・無効化）
  select m.state into v_state from public.room_members m join public.participants p on p.id = m.participant_id
    where m.room_id = v_job.room_id and m.participant_id = v_job.agent_id and p.kind = 'agent' for share of m;
  if v_state is distinct from 'active' then
    perform public.agent_log('reply_rejected_not_member', v_job.room_id, v_job.agent_id, v_job.id);
    return v_no || jsonb_build_object('error', 'not_member');
  end if;
  -- 元の投稿の取消状態も、ロックを取ってから確かめ、返信の保存まで持つ（0004 の Codex P2 の修正と同じ）。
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

-- 権限は 0004 と同じ（create or replace は権限を保つが、明示しておく）。PUBLIC の既定の実行権限は付けない。anon には返信の入口だけ。
revoke all on function public.agent_reply(text, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.agent_reply(text, uuid, text) to anon;
