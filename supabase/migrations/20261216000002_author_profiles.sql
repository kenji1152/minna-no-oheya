-- 無効化・退会した人の過去の投稿に、名前とアイコンを残すための閲覧口。
--
-- 背景: participants の読み取りは「今も有効なメンバー」に限られるため、
-- 投稿済みの人を無効化・退会させると、残った有効メンバーの画面でその人の投稿が「不明」になる。
--
-- 方針: participants のポリシーは広げない（状態・種別・認証ユーザーIDは見せない）。
-- 代わりに、列を (id, display_name, avatar_key) だけに絞った読み取り専用ビューを1つ足す。
--   * 見える相手 = 呼び出した人が今も有効メンバーの部屋で、実際に投稿したことがある人だけ。
--   * 投稿していない無効化済みの人、別の部屋の人、招待中の人は含まれない。
--   * 呼び出した人が有効メンバーでなければ（無効化された本人・部外者・anon）、0件。
--   * 履歴(messages)・送信・購読の権限には一切触れない。
create view public.room_author_profiles as
  select distinct p.id, p.display_name, p.avatar_key
  from public.participants p
  join public.messages m on m.sender_id = p.id
  where public.is_active_human_member(m.room_id);

revoke all on public.room_author_profiles from public, anon, authenticated;
grant select on public.room_author_profiles to authenticated;
