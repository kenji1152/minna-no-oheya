-- フェーズ3 追補: 画像の「署名URL」を発行させない（Codex 統合レビュー P1）。
-- 署名URLは、発行した時点の権限で作られ、有効期限までは誰でも（ログインなしでも）画像を取れてしまう。
-- そのため、メンバーが画像を見られる間に発行されると、無効化・退室の後も取れ続ける。設計書 §13.1「署名URLは作らない」を、画面の実装任せにせず置き場の側で守る。
--
-- 方式: storage-api は、各リクエストの操作名を DB のセッション変数 storage.operation に入れてからポリシーを評価する
-- （例: storage.object.get_authenticated / storage.object.sign / storage.object.sign_many / storage.object.sign_upload_url）。
-- 閲覧・アップロードのポリシーで、操作名に "sign" を含むものを拒否する。通常の認証付きダウンロード・アップロード・削除は、そのまま使える。
-- 変数が無い（storage-api を通らない接続）ときは空文字として扱い、拒否しない（その接続はポリシーの対象外の管理用）。
create function public.is_signing_operation() returns boolean
language sql stable set search_path = '' as $$
  select position('sign' in lower(coalesce(nullif(current_setting('storage.operation', true), ''), ''))) > 0
$$;
revoke all on function public.is_signing_operation() from public, anon, authenticated;
grant execute on function public.is_signing_operation() to authenticated;

drop policy room_images_select on storage.objects;
drop policy room_images_insert on storage.objects;
create policy room_images_select on storage.objects for select to authenticated
  using (bucket_id = 'room-images' and not public.is_signing_operation() and public.can_read_image(name));
create policy room_images_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'room-images' and not public.is_signing_operation() and public.can_upload_image(name));
-- 削除（room_images_delete）は署名の対象外（署名できるのは閲覧・アップロードだけ）。UPDATE のポリシーは引き続き作らない。
