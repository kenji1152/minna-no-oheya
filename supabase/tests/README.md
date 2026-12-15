# DBテスト（疑似Supabase）
`00_supabase_shim.sql` は素のPostgreSQLでマイグレーションを検査するための代用品で、本物のSupabase Auth/Realtimeではありません。
実行: `npm run test:db`（`TEST_DATABASE_URL` に管理権限のあるローカルPostgres。使い捨てDBを作って最後に削除）。
フェーズ2の変更: `auth.users` に `raw_app_meta_data` 列だけ足した（招待の印の照合のため）。本物はもっと多くの列・機能を持つ。
本物のAuth/Realtimeでの検査は `supabase/real-stack`（`npm run test:real`）が担当する。
