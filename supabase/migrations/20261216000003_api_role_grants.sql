-- 管理用キー（service_role）の表の権限を、明示的に付ける（追加だけ）。
--
-- なぜ: ホスト版 Supabase の新しいプロジェクトでは、postgres ロールが public に作る表の既定権限が
-- anon / authenticated / service_role に REFERENCES / TRIGGER / TRUNCATE しか付かない（読み書きなし）。
-- ローカルの検証環境（supabase_admin が作る表は全部付与）ではこの差が出ず、実クラウドで
-- 「permission denied for table rooms」（架空の部屋の作成）で止まった（PR #15）。
--
-- 方針:
--  - フェーズ1〜2 は適用済みなので書き換えない。この1本で、管理スクリプト（scripts/admin-lib.mjs・
--    scripts/cloud-seed.mjs）と検証テストが service_role で使う表と操作だけを付ける。広げない。
--  - 番号はフェーズ2の直後。DB更新の手順（docs/cloud-verification.md §4.1）で、フェーズ3の前に
--    架空の部屋・2人・履歴を作るため、そこまでに必要。
--  - anon / authenticated は、各マイグレーションの明示の grant だけで決まる（既定権限に頼っていない）。
--    ここでは付けない。
--  - service_role は RLS をまたぐ（BYPASSRLS）。そのため、使わない操作（更新・削除）は付けない。
--    招待・有効化・無効化などの書き換えは、service_role に実行権限を付けた関数（フェーズ2）だけで行う。
--  - シーケンス: service_role が行を足す表（rooms・participants・room_members）は uuid の既定値で、
--    シーケンスを使わない。access_audit の採番は関数の中（所有者の権限）なので不要。

-- 架空の部屋を作る（cloud-seed room / テストの部屋作成）。insert ... returning のため select も要る
grant select, insert on public.rooms to service_role;
-- AI表示用（未接続）の参加者を作る・参加者の確認（無効化の前の auth_user_id の確認、一覧）
grant select, insert on public.participants to service_role;
-- AI表示用の参加者を部屋に入れる・メンバー一覧
grant select, insert on public.room_members to service_role;
-- 招待一覧（admin:cloud list）
grant select on public.invitations to service_role;
-- 検証テストで、拒否された送信が保存されていないことを管理側から確かめる
grant select on public.messages to service_role;
