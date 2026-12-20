# みんなのお部屋

ケンジ・みきちゃんの2人が使う、非公開のチャットアプリ「みんなのお部屋」の本体です。
既存の二つの部屋とは別物で、既存の部屋・過去の履歴には触れません。

> **現在はフェーズ3（PR #8 のフェーズ2の上に積んだ作業・検品待ち）です。** フェーズ3: 既読・「ここから未読」・返信（引用）・送信取消・スタンプ・画像送信（設計書 §13）。プッシュ通知は作っていません。
>
> **フェーズ2（実装済み・検品待ち）:** 架空データ・隔離したローカル環境だけで動かす前提で、外部のSupabase/Vercelには未接続です。公開登録・招待メールの送信・本番公開はありません。
> 作業票: [#3](https://github.com/kenji1152/minna-no-oheya/issues/3)・[#5](https://github.com/kenji1152/minna-no-oheya/issues/5)（フェーズ1）・[#7](https://github.com/kenji1152/minna-no-oheya/issues/7)（フェーズ2） ／ 設計書: [docs/design.md](docs/design.md)（フェーズ1の合格条件は §11、フェーズ2は §12）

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
npm run test:unit   # 再同期・送受信コントローラー(§11.2)・JST/本文検査・管理ライブラリのガード
npm run test:db     # 本物のPostgreSQLで: 同時再送(§11.1)・RLS・購読ポリシー・招待/有効化/無効化の状態遷移（疑似Supabase。下記）
npm run test:real   # 要Docker。実Auth(GoTrue)・実Realtime・実PostgREST・実Postgresを隔離ローカルに起動し、アクセス制御・無効化の反映時間・実アプリ(ブラウザ)を検査して必ず片付ける（下記）
npm run smoke       # 要 build。未ログインの拒否・PWA・no-store・Service Worker は通知だけ
npm run test:sim    # 要 Playwright。実ブラウザ(Chromium)×専用ビルドの実アプリ×代役サーバー(tests/sim。本物のAuth/REST/Realtime/Storageではない)で、フェーズ3の画面操作を検査。ブラウザが無ければ skip
npm run test:proxy  # 要 Playwright（buildは不要）。専用にビルド・起動し、x-forwarded-host付きのプロキシ越しでもログイン(Server Action)が拒否されない。作業元の.env*・既存の.nextは使わない。ブラウザが無いと実ブラウザの検査は skip（REQUIRE_BROWSER=1 で失敗扱い）
```

`test:db` は素のPostgreSQL 16（既定: Unixソケットの `postgresql://root@localhost/postgres?host=/var/run/postgresql`。
変える場合は `TEST_DATABASE_URL`）に使い捨てDBを作り、`supabase/tests/00_supabase_shim.sql`（Auth/Realtimeの**疑似**）と
`supabase/migrations/` を流して、終わったら削除します。**本物のSupabase Auth/Realtimeの通信は含みません。**

## 実Supabase部品の隔離スタック（Docker。`test:real`・手動確認用）

`supabase/real-stack/compose.yaml` は、公式の自己ホスト構成（Docker Hub の `supabase/postgres`・`supabase/gotrue`・`supabase/realtime`・`postgrest/postgrest`）を最小にしたものです。
**外部のSupabaseには接続しません。** 公開ポートは `127.0.0.1` のみ、鍵・パスワードは起動のたびに乱数で作って `.local/real-stack/`（Git管理外・権限600）に置きます。メールは送りません（SMTP未設定）。

```bash
npm run stack:up       # 起動 + supabase/migrations を適用（URL: http://127.0.0.1:54421）
npm run stack:down     # 停止し、データごと削除
npm run test:real      # 起動 → 適用 → tests/real を実行 → 必ず削除
```

- Realtimeイメージは待ち受けをIPv6固定にしているため、IPv6の無い環境では起動できません。`scripts/real-stack.mjs` が、イメージ内の設定の写しで **待ち受けのアドレス族の1か所だけ** IPv4 にして差し替えます（認証・認可の処理は変えません）。
- 検証用ゲートウェイ（nginx）は、本物のSupabaseのKongが担うURL構成とCORS事前確認だけを模した最小のものです。
- 公式の `supabase start`（CLI）での起動は、この環境では試していません（**未確認**）。

## 管理者による招待・有効化・無効化（`scripts/admin.mjs`）

誰でも登録できる入口・公開の招待URL・一般メンバー向けの管理画面・招待メールの自動送信は **ありません**。管理者がローカルで次のコマンドを実行します（手順の全体と注意は [docs/design.md §12.6](docs/design.md)）。

```bash
export SUPABASE_URL=http://127.0.0.1:54421                      # ローカル（127.0.0.1 / localhost）以外は拒否されます
export SUPABASE_SERVICE_ROLE_KEY=$(node -e "import('./scripts/real-stack.mjs').then(m=>console.log(m.loadKeys().serviceKey))")
npm run admin -- invite --room <部屋ID> --handle kenji-test --name "ケンジ（検証）" --email kenji-test@example.test
npm run admin -- activate --invitation <招待ID>                 # 有効化するまで誰も入れない
npm run admin -- deactivate --participant <参加者ID>            # 入室後の無効化（投稿は残る）
npm run admin -- status --room <部屋ID>                         # 内部IDと状態だけ表示
```

招待先のメールは **架空のアドレス（`example.*` / `.test` / `.invalid`）だけ** 受け付けます。出力は時刻・内部ID・変更種別だけで、メール・パスワードは出しません（新規アカウントの初期パスワードは `.local/test-accounts.txt` にだけ書きます）。

## クラウド検証（フェーズ4A・作業票 #12）

手順の全体は [docs/cloud-verification.md](docs/cloud-verification.md)。値の見本は `.env.cloud.example`（実際の値は `.env.cloud.local`。Git管理外・コミットしない）。
ホスト版での確認はまだ実施していません（承認済みのクラウド環境が無いため）。

```bash
npm run cloud:preflight         # 設定の確認（何も変えない）
npm run db:status               # DB の適用済み・未適用・履歴の指紋（何も変えない）
npm run db:update -- apply --confirm <ref>   # 追加のマイグレーションだけを順に（リセットしない）
npm run cloud:seed -- room | people --room <id> | history --room <id>   # 架空の部屋・2人・履歴
npm run test:cloud              # 検証用プロジェクトに対するアクセス制御の検査（接続先が無ければ skip）
npm run test:cloud:rehearsal    # 要Docker。同じ手順を隔離ローカルの実Supabase部品で通す（実クラウドの代わりにはならない）
```

## AI の返信（フェーズ4B・作業票 #13）

検証用に明示的に有効にした部屋だけで、人が `@AI …` と送った投稿に、ラバちゃんと Claude がそれぞれ本人名義で1回ずつ返信できる仕組み（DB の決まり・届ける処理・返信の入口）。既定は無効。**本人接続は未確認**（テストは模擬）。設計・管理コマンド・止め方は [docs/design.md §15](docs/design.md)、クラウドへの適用は [docs/cloud-verification.md §10](docs/cloud-verification.md)。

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
supabase/migrations  テーブル・RLS・send_message・招待/有効化/無効化の管理関数・Realtime通知（宛先別）・購読ポリシー
supabase/real-stack  実Supabase部品の隔離スタック（Docker。ローカル専用）
supabase/tests       疑似Supabase（テスト専用）
scripts/admin*.mjs   管理者専用のCLIとライブラリ（service_role鍵を使う。ローカル専用。ブラウザ・アプリ本体は使わない）
scripts/real-stack.mjs 隔離スタックの起動・適用・削除
scripts/db-update.mjs DB更新（追加だけ・順番どおり・リセットなし）。scripts/migrate-lib.mjs が本体
scripts/cloud-*.mjs  クラウド検証の事前確認・架空データ作成・リハーサル
tests/               unit / db / real（実Supabase部品＋ブラウザ） / proxy / cloud（クラウド検証用プロジェクト向け）のテスト
public/icons         仮アイコン（scripts/make-icons.mjs で生成）
docs/design.md       設計書
```
