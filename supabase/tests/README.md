# DBテスト（疑似Supabase）
`00_supabase_shim.sql` は素のPostgreSQLでマイグレーションを検査するための代用品で、本物のSupabase Auth/Realtimeではありません。
実行: `npm run test:db`（`TEST_DATABASE_URL` に管理権限のあるローカルPostgres。使い捨てDBを作って最後に削除）。
