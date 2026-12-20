// 通知（作業票 #17・PR B・docs/design.md §17）に使う値を新しく作って、画面に出すだけ（どこにも保存・送信しない）。
//   npm run push:keys
// 出したものは、アプリのホスト（Netlify）の環境変数に入れる。リポジトリ・PR・チャットには貼らない。
//   NEXT_PUBLIC_VAPID_PUBLIC_KEY … 公開鍵（ブラウザに渡る。秘密ではない）
//   VAPID_PRIVATE_KEY            … 秘密鍵（サーバーだけ。作り直すと、今の端末の登録は使えなくなる＝もう一度オンにしてもらう）
//   PUSH_HOOK_SECRET             … DB からの呼び出しの合言葉（DB 側にも同じ値を admin.mjs push-hook で入れる）
// VAPID_SUBJECT（連絡先。mailto: か https: で始まる値）は自分で決めて入れる。料金のかかる鍵ではない。
import { randomBytes } from "node:crypto";
import { generateVAPIDKeys } from "web-push";

const k = generateVAPIDKeys();
console.log(`NEXT_PUBLIC_VAPID_PUBLIC_KEY=${k.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${k.privateKey}`);
console.log(`PUSH_HOOK_SECRET=${randomBytes(32).toString("base64url")}`);
