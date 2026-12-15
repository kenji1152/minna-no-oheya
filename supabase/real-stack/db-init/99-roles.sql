-- 公式の自己ホスト構成と同じ: 各サービス用ロールのパスワードをPOSTGRES_PASSWORDに揃える
\set pgpass `echo "$POSTGRES_PASSWORD"`
alter user authenticator with password :'pgpass';
alter user pgbouncer with password :'pgpass';
alter user supabase_auth_admin with password :'pgpass';
alter user supabase_storage_admin with password :'pgpass';
