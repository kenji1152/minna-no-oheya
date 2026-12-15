# みんなのお部屋

ケンジ・みきちゃんの2人が使う、非公開のチャットアプリ「みんなのお部屋」の本体です。
既存の二つの部屋とは別物で、既存の部屋・過去の履歴には触れません。

> **現在はフェーズ1（実装済み・検品待ち）です。** 架空データ・ローカル環境だけで動かす前提で、外部のSupabase/Vercelには未接続です。
> 作業票: [#3](https://github.com/kenji1152/minna-no-oheya/issues/3)・[#5](https://github.com/kenji1152/minna-no-oheya/issues/5) ／ 設計書: [docs/design.md](docs/design.md)（合格条件は §11）

## 必要なもの

- Node.js 22 系（`.nvmrc` は `22`。動作確認は v22.23.5）
- npm 10 系（動作確認は 10.9.9）

`.npmrc` で `engine-strict=true` と `save-exact=true` を指定しています。Node 22 系以外では `npm ci` が止まります。

## 再現手順（クリーンな状態から）

```bash
git clone https://github.com/kenji1152/minna-no-oheya.git
cd minna-no-oheya
npm ci            # package-lock.json のとおりに入れる（npm install は使わない）
npm run typecheck # 型検査
npm run build     # 本番ビルド
npm run dev       # 開発サーバー http://localhost:3000
```

## 検査コマンド

```bash
npm run typecheck   # 型検査
npm run build       # 本番ビルド
npm run test:unit   # 再同期・送受信コントローラー(§11.2)・JST/本文検査
npm run test:db     # 本物のPostgreSQLで: 同時再送(§11.1)・RLS・購読ポリシー（疑似Supabase。下記）
npm run smoke       # 要 build。未ログインの拒否・PWA・no-store・Service Workerなし
npm run test:proxy  # 要 Playwright（buildは不要）。専用にビルド・起動し、x-forwarded-host付きのプロキシ越しでもログイン(Server Action)が拒否されない。作業元の.env*・既存の.nextは使わない。ブラウザが無いと実ブラウザの検査は skip（REQUIRE_BROWSER=1 で失敗扱い）
```

`test:db` は素のPostgreSQL 16（既定: Unixソケットの `postgresql://root@localhost/postgres?host=/var/run/postgresql`。
変える場合は `TEST_DATABASE_URL`）に使い捨てDBを作り、`supabase/tests/00_supabase_shim.sql`（Auth/Realtimeの**疑似**）と
`supabase/migrations/` を流して、終わったら削除します。**本物のSupabase Auth/Realtimeの通信は含みません。**

## ローカルSupabaseで動かす（Dockerが使える環境。Cloudでは未実施）

1. `supabase start`（`supabase/config.jsonc`、`supabase/migrations` と `seed.sql` が入る）
2. `supabase status` の URL とキーを `.env.local`（Git管理外）に写す（`.env.example` は値が空の見本）
3. `SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=… node scripts/seed-local-users.mjs`（架空の2人。パスワードは `.local/` に出力）
4. `npm run dev` → http://localhost:3000 を別々のブラウザ2つで開き、それぞれログインして送受信

環境変数が無い・接続できないときは、画面は閉じたまま（/login に戻る）です。

実際の値は `.env.local` に各自で入れ、コミットしません（`.gitignore` で除外済み）。

## バージョン固定の方針

- `package.json` の依存はすべて範囲指定なしの完全一致（`^` `~` なし）。
- `package-lock.json` をコミットし、再現は `npm ci` で行う。
- 依存を上げるときは、理由と確認結果を書いた別PRにする。

| 項目 | 固定バージョン |
| --- | --- |
| next | 16.5.1 |
| react / react-dom | 19.3.1 |
| typescript | 7.0.2 |
| @supabase/supabase-js | 2.120.1 |
| @supabase/ssr | 0.12.7 |
| pg（テスト用） | 8.23.1 |
| @types/node | 22.20.8 |

## 構成

```
app/                 画面（/login、トーク /）、manifest（PWA）
proxy.ts             認証ゲート（未ログインは /login）。本当の拒否はDBのRLS
lib/sync.ts          受信の再同期（連続したseqだけ確定、抜けはDBから取り直す）
lib/room-controller.ts 送受信の状態管理（取得中に届いた行を消さない／抜けの先の送信は「送信済み・同期待ち」で仮表示）
lib/supabase/        ブラウザ/サーバーのクライアント（anonキー＋ログイン中ユーザーの権限のみ）
supabase/migrations  テーブル・RLS・send_message・Realtime通知・購読ポリシー
supabase/tests       疑似Supabase（テスト専用）
tests/               unit / db のテスト
public/icons         仮アイコン（scripts/make-icons.mjs で生成）
docs/design.md       設計書
```
