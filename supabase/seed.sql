-- 架空データのみ。実在の人物・メール・パスワードは入れない（認証ユーザーは scripts/seed-local-users.mjs が別に作る）。
-- ローカルSupabase（supabase db reset）専用。
insert into public.rooms (id, name) values ('11111111-1111-4111-8111-111111111111', 'みんなのお部屋（検証用）');

insert into public.participants (id, kind, display_name, avatar_key, status) values
  ('aaaaaaaa-0000-4000-8000-000000000001', 'human', 'ケンジ（検証）',   'sun',  'active'),
  ('aaaaaaaa-0000-4000-8000-000000000002', 'human', 'みきちゃん（検証）', 'moon', 'active'),
  ('aaaaaaaa-0000-4000-8000-000000000003', 'agent', 'ラバちゃん',       'lava', 'unconnected'),
  ('aaaaaaaa-0000-4000-8000-000000000004', 'agent', 'Claude',          'claude', 'unconnected');

insert into public.room_members (room_id, participant_id, role) values
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-0000-4000-8000-000000000001', 'owner'),
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-0000-4000-8000-000000000002', 'member'),
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-0000-4000-8000-000000000003', 'member'),
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-0000-4000-8000-000000000004', 'member');
