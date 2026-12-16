# フェーズ4A：招待制クラウド検証の手順（作業票 #12）

- 目的: 両方のMacを閉じても、招待された人だけが iPhone のホーム画面アプリから入室・読み書きできる検証環境を、**架空のアカウント・投稿・写真だけ**で用意する。
- 構成: 今の Next.js PWA ＋ 認証付きの HTTPS ホスト ＋ ホスト版 Supabase（Auth／Postgres／Realtime／非公開 Storage）。Mac・Docker・Tailscale には依存しない。
- 検証用だけの新しいプロジェクト・変数・鍵・DB を使う。本番・既存の部屋・既存の非公開環境・過去の履歴とは**共有しない・触れない**。
- このPRの時点で、**ホスト版での確認は1つも実施していない**（承認済みのクラウド環境・アカウントが無いため）。ここにあるのは、設定例・DB更新手順・停止と戻し方・検証の手順とテスト、そして隔離ローカルでのリハーサル結果まで。

## 1. 状態の区別（記録のルール）

| 区分 | 意味 | どこに残すか |
| --- | --- | --- |
| **ローカルで通過** | このリポジトリのテスト（疑似Supabase、または Docker の隔離ローカル実Supabase部品）で通った | PR の「ローカルで通過」欄。結果 JSON の `target` は `local-real-stack` |
| **実クラウドで確認** | ホスト版 Supabase ＋ HTTPS ホストに対して実行して通った | PR の「実クラウドで確認」欄。結果 JSON の `target` は `hosted`。日時・コミット・実行者を添える |
| **未確認** | どちらでも実行していない、または iPhone 実機が必要で未実施 | 「未確認」欄。合格とは書かない |

ローカルで通っても、実クラウドの欄には書かない。結果 JSON（`.local/cloud-results/`、Git管理外）には URL・鍵・メール・パスワードを書かない。

## 2. 合格条件と、その確かめ方

| # | 合格条件（#12） | 自動の確認 | 人の確認 |
| --- | --- | --- | --- |
| 1 | 両方の Mac を閉じたあと、iPhone のホーム画面アプリから入室・読み書きできる | なし（実機のみ） | §7 の記録表。**閉じた時刻と確認時刻**を残す。24時間の連続稼働は、実測した場合だけ合格にする |
| 2 | 有効ユーザーは写真を開ける。未ログイン・部外者・退室済み・無効化済みは、新たな取得も共有用URL（署名URL）の発行もできない。購読も拒否 | `npm run test:cloud`（`tests/cloud/access.test.mjs` の7項目） | 結果 JSON の `target=hosted` を確認。端末に保存済みのコピーの消去までは保証しない |
| 3 | フェーズ2相当の隔離DBの架空履歴を残し、リセットせず追加のマイグレーションだけを順に適用。既存投稿・投稿者・順番が変わらず、新規投稿が続く | `npm run db:update`（前後の指紋の一致を自動で確認）、`npm run cloud:seed -- history`（新規投稿の `seq` が続く） | §4 のログ（`unchanged=true`・`seq`）を PR に写す |
| 4 | PR に対象コミット・実行した検証・未検証点を明記し、レビュー待ちで止める | — | PR 本文 |

## 3. 人が用意するもの（アカウント・権限・費用）

すべて **ケンジ（または承認された担当者）が自分で作成し、鍵も自分で入力する**。Claude・Codex は作成・登録・鍵の入力をしない。鍵・検証URL・DBパスワードは、チャット・PR・Issue・コミット・ブラウザの画面共有に出さない。

### 3.1 Supabase（検証用プロジェクト・Free プラン）

1. 検証専用の新しいプロジェクトを作る（既存のプロジェクトは使わない）。プラン: **Free**。リージョン: 東京（Northeast Asia）を推奨。DB パスワードはパスワード管理ツールにだけ保存。
2. Authentication の設定:
   - 新規登録（Allow new users to sign up）: **オフ**
   - 匿名ログイン（Anonymous sign-ins）: **オフ**
   - 電話番号ログイン: オフ。メール＋パスワードだけ（ユーザーは管理用スクリプトが作る。招待メールは送らない）
   - パスワードの最小長: 12 以上
   - Site URL・Redirect URLs: 検証URL（決まったら。リポジトリには書かない）
3. Realtime: 非公開チャンネルだけを許可する設定（公開チャンネルへのアクセスを許可しない）があればオンにする。アプリは非公開チャンネル（`member:<参加者ID>`）だけを使う。※ 設定の名前・場所はダッシュボードで要確認
4. Storage: 何も作らない（バケット `room-images` は DB 更新で作られる。§4）
5. 控える値（`.env.cloud.local` にだけ書く。見本は `.env.cloud.example`）: プロジェクト ref、Project URL、公開用キー（anon / publishable）、管理用キー（service_role / secret）、DB 接続文字列（直接接続 か Session pooler の 5432）、必要なら DB 用 CA 証明書
6. 注意: **Free プランは約7日間アクセスが無いと一時停止される**（再開はダッシュボードから）。検証の間は数日おきに触るか、止まったら再開してから確認する。容量など Free の上限は、作成時にダッシュボード・料金ページで確認する

### 3.2 HTTPS ホスト（未決定。ケンジが選ぶ）

このプロジェクトは事業（kPark）のものなので、**Vercel Hobby は使わない**（Hobby は個人・非商用に限られる）。次のどちらかを選ぶ。Claude は選ばず、登録もしない。

| | A. Vercel Pro（有料） | B. 商用利用を認める無料ホスト |
| --- | --- | --- |
| 費用 | 新規の有料契約が必要（メンバー単位の月額。金額は契約時に料金ページで確認） | 無料の範囲で使う。カード登録が必要なサービスは「契約」に当たるかケンジが判断 |
| 承認 | **新規有料契約のため、ケンジの明示の承認が必要**（今回の指示では未承認） | 規約で商用利用が認められていることを、契約時点の規約でケンジが確認 |
| Next.js 16 | そのまま（追加の設定なし） | 多くは Next.js 用のアダプター（OpenNext 系など）や設定の追加が必要。**このPRには含めない**（選んだ後に別PR） |
| 保護 | アプリ側のログイン＋RLS が本来の保護。ホスト側の閲覧保護（Deployment Protection）は追加の層。ホーム画面アプリ（Safari とセッションを共有しない）で保護を通れるかは**要確認** | 同左。ホスト側の閲覧保護の有無・方式はサービスごとに確認 |
| 停止 | プロジェクトの一時停止・削除 | 同様の手段があるか確認 |

どちらでも共通に必要な条件:

- Node.js 22 系で `npm ci && npm run build` → `npm run start`（または同等の Next.js 実行）ができる
- HTTPS の URL（独自ドメインは不要。一般公開・検索エンジンへの登録はしない）
- 環境変数は **`NEXT_PUBLIC_SUPABASE_URL` と `NEXT_PUBLIC_SUPABASE_ANON_KEY` の2つだけ**。管理用キー・DB 接続文字列は入れない（`npm run cloud:preflight -- --build` で確認）
- `next.config.ts` の応答ヘッダー（`no-store` など）がそのまま返る。プロキシ越しのログイン（`x-forwarded-host`）が通る（`npm run test:proxy` 相当）
- Git 連携で自動デプロイする場合も、リポジトリは**非公開のまま**。外部に公開しない
- 検証用 URL はリポジトリ・PR に書かない

## 4. DB の更新手順（追加だけ・リセットしない・順番どおり）

道具: `scripts/db-update.mjs`（`npm run db:status` / `npm run db:update -- apply ...`）。

- 版は `supabase/migrations/` のファイル名（14桁）の昇順だけで決まる。適用済みは二度と流さない（Supabase CLI と同じ表 `supabase_migrations.schema_migrations` に記録）
- 流す前に止める: 順番違い・DB にだけある版・適用後のファイルの書き換え・「追加だけ」ではない文（`TRUNCATE`・`DELETE`・`DROP TABLE/SCHEMA/VIEW`・列の削除や型変更・名前の変更・既存の投稿や参加者の書き換え）
- 1本ずつ1トランザクション。失敗したらその1本は丸ごと巻き戻り、記録もされず、後続は流れない
- 前後で、既存の投稿（id・部屋・投稿者・`seq`・時刻・本文の md5・返信先）と参加者の指紋を取り、1件でも変われば失敗にする（本文は表示しない）
- `--confirm <接続先名>` が無いと流さない。接続先名は `db:status` が表示する（Supabase はプロジェクト ref）
- 接続ロールは `postgres`（Session pooler なら `postgres.<ref>`）。**最初から最後まで同じロールで流す**（リハーサルで、`supabase_admin` が作った表を `postgres` で変更しようとして `must be owner of table messages` で止まることを確認した。この場合も1本目で巻き戻って止まり、履歴は変わらなかった）

### 4.1 条件3の検証（新しい検証用プロジェクトに、フェーズ2相当の架空履歴を作ってから更新する）

```bash
cp .env.cloud.example .env.cloud.local && chmod 600 .env.cloud.local   # 値はケンジが入力
npm run cloud:preflight                                    # 何も変えない。NG が無いこと
npm run db:status                                          # target=<ref>、applied=(なし) を確認
npm run db:update -- apply --confirm <ref> --through 20261216000002   # フェーズ2まで
npm run cloud:seed -- room                                 # 架空の部屋（表示用AI2名は「未接続」）。出た部屋IDを控える
npm run cloud:seed -- people --room <部屋ID>               # 架空の2人を招待→有効化（初期パスワードは .local/cloud-test-accounts.txt・600）
npm run cloud:seed -- history --room <部屋ID> --count 12   # 架空の履歴（本人のログインで送信）
npm run db:status                                          # 更新前の指紋（messages=12 digest=...）を記録
# （任意だが推奨）更新前のバックアップ: §5.3
npm run db:update -- apply --confirm <ref>                 # 残りのマイグレーションを順に。最後に unchanged=true
npm run cloud:seed -- history --room <部屋ID> --count 2    # 新しい投稿の seq が 13, 14 と続くこと
npm run db:update -- apply --confirm <ref>                 # 二度目は「未適用はありません」
npm run cloud:preflight                                    # room-images が非公開・上限どおり、RLS 全有効
```

### 4.2 記録の無い既存のフェーズ2隔離DBを更新する場合

`scripts/real-stack.mjs` などで psql から直接流した DB には記録が無い。中身を目印で確かめて、記録だけを付けてから更新する（SQL は流さない。DB より先・手前の版を指定すると拒否される）。

```bash
DATABASE_URL=<そのDB> node scripts/db-update.mjs status
DATABASE_URL=<そのDB> node scripts/db-update.mjs baseline --confirm <接続先名> --through 20261216000002
DATABASE_URL=<そのDB> node scripts/db-update.mjs apply --confirm <接続先名>
```

既存の非公開環境（実輝さんの Mac の検証スタックなど）には、今回は**適用しない**。

### 4.3 アプリとの順番

1. DB を先に更新する（フェーズ3の追加は「追加だけ」なので、更新前のアプリもそのまま動く）
2. その後でアプリ（このPRのコミット）をホストにデプロイする。このコミットのアプリは、6本すべてが適用済みであることが前提

## 5. 停止・戻し方

### 5.1 すぐ止める（誰も入れなくする）

1. 架空の2人を無効化する: `npm run admin:cloud -- deactivate --participant <ID>`（読み取り・送信・購読・写真の取得がその場で止まり、再ログインもできなくなる）
2. ホスト側: デプロイを停止・削除するか、環境変数を消して再デプロイしない
3. Supabase: プロジェクトを一時停止（Pause）する。不要なら削除する
4. 鍵が漏れた疑いがあるとき: Supabase の管理用キー・公開用キーを作り直し（新形式のキーは個別に失効できる）、`.env.cloud.local` を更新。DB パスワードも変更

### 5.2 DB 更新がうまくいかなかったとき

- 1本の途中で失敗: その1本は自動で巻き戻っている。記録も無い。原因を直すときは**既存のファイルを書き換えず、新しい版を足す**（書き換えると次の `db:status` で止まる）
- `unchanged=false`（指紋が変わった）: アプリを切り替えない。§5.1 で止め、`db:status` の出力を PR に記録してケンジに相談
- 逆向きのマイグレーション（down）は用意しない。戻すときは §5.3 のバックアップから**新しい検証用プロジェクト**に復元する（架空データなので、作り直しでもよい）

### 5.3 更新前のバックアップ（架空データのみ）

Free プランには、自分で取り出せる自動バックアップや時点復元が無い前提で、更新の直前に手元に取る（保存先は `.local/`。Git管理外）。

```bash
mkdir -p .local/backup && chmod 700 .local/backup
pg_dump "$CLOUD_DATABASE_URL" --schema=public --schema=supabase_migrations --no-owner --format=custom --file=.local/backup/before-update.dump
```

`pg_dump` はサーバーと同じかそれより新しいメジャー版を使う。`storage` スキーマの中身（写真の実体）はこのバックアップに含まれない（架空のテスト画像だけなので作り直す）。

### 5.4 アプリを戻す

前のデプロイに戻す。DB は「追加だけ」なので、前のアプリ（`2ac7e80` 以前のフェーズ3まで）も更新後の DB で動く。

## 6. 検証の手順（実クラウド）

```bash
npm run cloud:preflight                 # 設定の確認（NG が無いこと。SKIP は未確認）
npm run build && npm run cloud:preflight -- --build   # ビルド結果に管理用の鍵・DB接続文字列が無い
npm run test:cloud                      # tests/cloud を、.env.cloud.local の検証用プロジェクトに対して実行
```

- `test:cloud` は、テストのたびに架空の部屋・架空の5人（有効2・部外者1・無効化1・退室1）と未招待の1人・生成した PNG を作り、最後にアカウントを片付ける（投稿は追記のみなので、架空の行として残る）
- 結果は `.local/cloud-results/<時刻>-hosted-access.json`（接続先の種類・コミット・各項目の合否と所要時間。URL・鍵は無し）。PR にはこの要約を写す
- 項目: ①公開登録・匿名ログインが閉じている ②有効な2人が本文・購読・写真を使える ③有効メンバーでも署名URL（閲覧・複数・アップロード用）を発行できない ④未ログインは取得も署名もできない ⑤部外者・未招待は取得・署名・履歴・送信・他人の購読ができない ⑥無効化済み ⑦退室済み は、既存の購読が止まり、取得・署名・履歴・送信・新しい購読・再ログインができない
- **③はホスト版で最初に確かめる重要項目**。署名URLの拒否（`20261217000003`）は、storage-api が操作名をセッション変数 `storage.operation` に入れることに頼っている。隔離ローカル（storage-api v1.14.6）では効くことを確認済みだが、ホスト版の Storage の版で同じかは未確認。効いていなければテストは「署名URLが発行された（ログインなしでの取得 HTTP …）」で失敗する（このマイグレーションを外したリハーサルで、実際にそう失敗することを確認済み）。その場合は合格にせず、写真の機能を止めて別PRで対処する

### 6.1 リハーサル（ローカル。実クラウドの代わりにはならない）

```bash
npm run test:cloud:rehearsal   # 要 Docker。隔離ローカルの実Supabase部品で §4.1 と §6 を通しで行い、必ず片付ける
```

起動 → フェーズ2までを `postgres` ロールで適用（記録なし）→ 架空の部屋・2人・12件の履歴 → `db-update` で status・baseline・apply → 履歴が同じ・新しい投稿が 13, 14 と続く → 二度目は何もしない → `tests/cloud` の7項目。

## 7. iPhone 実機の確認（条件1）

前提: §4.1・§6 が済み、検証URLがホストで動いている。iPhone の Safari で検証URLを開き、共有メニューから「ホーム画面に追加」。架空アカウント（`.local/cloud-test-accounts.txt`）でログイン。パスワードの受け渡し方法はケンジが決める（メールでは送らない）。

| 記録項目 | 値 |
| --- | --- |
| 対象コミット | |
| 両方の Mac を閉じた時刻（JST） | 賢治の Mac： ／ 実輝の Mac： |
| iPhone での確認時刻（JST） | |
| 操作 | ホーム画面から起動 → 入室 → 架空の本文を送信 → 相手（もう1台または別アカウント）に届く → 写真を開く → 再起動後も履歴が残る |
| 結果 | |
| 24時間の連続稼働 | 実測した場合だけ「開始時刻・終了時刻・途中の確認時刻」を書く。実測していなければ「未測定」 |
| Supabase Free の一時停止 | 確認期間中に止まっていないか（止まった場合はその時刻） |

## 8. やらないこと（このフェーズ）

新規有料契約・一般公開・自己登録・既存データの移行・本番デプロイ・既存の非公開環境や履歴への適用・マージ。AI参加（#13）・Gemini（#14）・ファイル添付と動画（#11）・画像や動画の自動生成は含めない。

## 9. 未確認（このPRの時点）

- ホスト版 Supabase に対する §4・§6 の実行すべて（承認済みのクラウド環境が無いため未実施）
- ホスト版 Storage での署名URL拒否（`storage.operation`）の有効性
- ホスト版で `postgres` ロールが `storage.objects` のポリシー作成・`storage.buckets` への追加・`realtime.messages` のポリシー作成をできること（隔離ローカルの `supabase/postgres:15.8.1.060` の `postgres` ロールではできた）
- HTTPS ホストでのビルド・実行（ホスト未決定）。ホスト側の閲覧保護とホーム画面アプリの相性
- iPhone 実機（条件1）・24時間の連続稼働
- Supabase の DB 用 CA 証明書での TLS 検証、Session pooler 経由での `db-update`（どちらも未実施）
