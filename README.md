# minna-no-oheya
みんなのお部屋 | 架空データだけを使う共同開発テスト

## 架空投稿の読み取り（Issue #1）

固定JSON（`minna_room/data/fixture_post.json`）の架空投稿を1件だけ返す、読み取り専用の最小処理です。Python標準ライブラリのみ・追加設定なし。

- `minna_room.get_post(post_id)`
  - ID（文字列）が `four-room-fixture-01` と**完全一致**したときだけ、4項目（`id` / `body` / `createdAt` / `testOnly`）の dict を返します。
  - それ以外のID（別の文字列・空文字など）は例外にせず **`None`（見つからない）** を返します。
  - strip・小文字化などの正規化はしません。書き込みはありません。

### テストの実行

クローン直後にリポジトリのルートで:

```bash
python3 -m unittest
```
