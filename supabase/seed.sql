-- 架空データのみ。実在の人物・メール・パスワードは入れない。
-- ローカルSupabase（supabase db reset）または隔離検証スタック専用。
-- 人間の参加者は、ここでは作らない。管理者の招待手順（scripts/admin.mjs invite → activate）で作る（docs/design.md §12.6）。
-- ここに入れるのは、部屋と、表示専用のAI2名（ログイン不可・「未接続」固定）だけ。
insert into public.rooms (id, name) values ('11111111-1111-4111-8111-111111111111', 'みんなのお部屋（検証用）');

insert into public.participants (id, kind, display_name, avatar_key, status) values
  ('aaaaaaaa-0000-4000-8000-000000000003', 'agent', 'ラバちゃん', 'lava', 'unconnected'),
  ('aaaaaaaa-0000-4000-8000-000000000004', 'agent', 'Claude',    'claude', 'unconnected');

insert into public.room_members (room_id, participant_id, role) values
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-0000-4000-8000-000000000003', 'member'),
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-0000-4000-8000-000000000004', 'member');
