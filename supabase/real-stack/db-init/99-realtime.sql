-- 公式の自己ホスト構成と同じ: Realtime自身の管理用スキーマ（テナント用の realtime スキーマとは別）
\set pguser `echo "supabase_admin"`
create schema if not exists _realtime;
alter schema _realtime owner to :pguser;
