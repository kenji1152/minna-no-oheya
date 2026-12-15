// 仮アイコン（新規に描いた簡単な図形。既存アプリのアイコンは使っていない）をPNGに書き出す。
// 使い方: node scripts/make-icons.mjs   （Playwrightのchromiumを使う。依存には追加しない）
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");

const svg = (pad) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect width="512" height="512" fill="#3f7f5f"/>
  <g transform="translate(256 256) scale(${1 - pad}) translate(-256 -256)">
    <path d="M118 150a40 40 0 0 1 40-40h196a40 40 0 0 1 40 40v128a40 40 0 0 1-40 40H236l-62 54v-54h-16a40 40 0 0 1-40-40z" fill="#fff"/>
    <circle cx="204" cy="214" r="17" fill="#3f7f5f"/><circle cx="256" cy="214" r="17" fill="#3f7f5f"/><circle cx="308" cy="214" r="17" fill="#3f7f5f"/>
  </g></svg>`;

const jobs = [
  ["public/icons/icon-192.png", 192, 0],
  ["public/icons/icon-512.png", 512, 0],
  ["public/icons/apple-touch-icon.png", 180, 0],          // iOSは角丸を自動で付けるので正方形・全面塗り
  ["public/icons/icon-maskable-512.png", 512, 0.2],        // maskableは安全領域(中央80%)に収める
];
mkdirSync("public/icons", { recursive: true });
const browser = await chromium.launch();
for (const [path, size, pad] of jobs) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>html,body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg(pad)}`);
  writeFileSync(path, await page.screenshot({ type: "png", omitBackground: false }));
  await page.close();
}
await browser.close();
console.log("wrote", jobs.map((j) => j[0]).join(", "));
