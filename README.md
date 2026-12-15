# みんなのお部屋

ケンジ・みきちゃんの2人が使う、非公開のチャットアプリ「みんなのお部屋」の本体です。
既存の二つの部屋とは別物で、既存の部屋・過去の履歴には触れません。

> **現在はフェーズ0（設計と土台）です。** ログイン・チャット送受信・DB接続・外部サービス接続はまだありません。
> 作業票: [#3](https://github.com/kenji1152/minna-no-oheya/issues/3) ／ 設計書: [docs/design.md](docs/design.md)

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

環境変数はフェーズ0では不要です。フェーズ1以降の見本は `.env.example`（値はすべて空）にあります。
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
| @types/node | 22.20.8 |

## 構成（フェーズ0）

```
app/            Next.js App Router の最小の骨組み（layout / page）
docs/design.md  設計書（データ構造・アクセス制御・懸念・フェーズ1前の判断事項）
.env.example    環境変数の見本（値は空）
```
