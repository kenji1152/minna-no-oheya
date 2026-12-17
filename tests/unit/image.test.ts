import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkImage, classifyImageError, downloadImageFresh, IMAGE_CACHE_CONTROL, IMAGE_MAX_BYTES, imagePath, sniffImage, uploadImageNoStore } from "../../lib/image.ts";
import { fakeGifHead, fakeJpegHead, fakeSvg, fakeWebpHead, makePng } from "../fixtures/fake-image.mjs";

test("画像の種類は、ブラウザの申告ではなく先頭のバイトで判定する（JPEG/PNG/WebPだけ）", () => {
  assert.equal(sniffImage(makePng()), "image/png");
  assert.equal(sniffImage(fakeJpegHead()), "image/jpeg");
  assert.equal(sniffImage(fakeWebpHead()), "image/webp");
  for (const bad of [fakeGifHead(), fakeSvg(), Buffer.from("MZ\x90\x00"), Buffer.alloc(0), Buffer.from("RIFF....WAVE")]) assert.equal(sniffImage(bad), null);
});

test("画像の検査: 空・5MB超・許可外の種類は拒否。ちょうど5MBは許可", () => {
  const png = makePng();
  assert.deepEqual(checkImage(png.length, png), { ok: true, mime: "image/png", ext: "png" });
  assert.deepEqual(checkImage(0, png), { ok: false, reason: "empty" });
  assert.deepEqual(checkImage(IMAGE_MAX_BYTES + 1, png), { ok: false, reason: "too_big" });
  assert.equal(checkImage(IMAGE_MAX_BYTES, png).ok, true);
  assert.deepEqual(checkImage(100, fakeSvg()), { ok: false, reason: "type" });
  assert.deepEqual(checkImage(100, fakeGifHead()), { ok: false, reason: "type" });
});

test("置き場のパスの形と上限は、マイグレーションの正規表現・バケット設定と一致する", () => {
  const p = imagePath("a".repeat(8) + "-aaaa-aaaa-aaaa-" + "a".repeat(12), "b".repeat(8) + "-bbbb-bbbb-bbbb-" + "b".repeat(12), "c".repeat(8) + "-cccc-cccc-cccc-" + "c".repeat(12), "png");
  const sql = readFileSync(new URL("../../supabase/migrations/20261217000002_phase3_images.sql", import.meta.url), "utf8");
  assert.match(sql, /file_size_limit, allowed_mime_types\)\s*values \('room-images', 'room-images', false, 5242880,/);
  assert.equal(IMAGE_MAX_BYTES, 5242880);
  assert.match(sql, /\\\.\(jpg\|png\|webp\)/);
  assert.match(p, /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/);
});

test("生成した架空のPNGは正しい形式（先頭・IHDR・IEND）", () => {
  const b = makePng(4, 3);
  assert.equal(b.subarray(12, 16).toString(), "IHDR");
  assert.equal(b.readUInt32BE(16), 4); assert.equal(b.readUInt32BE(20), 3);
  assert.equal(b.subarray(b.length - 8, b.length - 4).toString(), "IEND");
});

test("画像取得エラーの分類: 権限なし・無しは取り直さない／通信できない・5xx・429は取り直す", () => {
  for (const status of [400, 401, 403, 404, "403", "404"]) assert.equal(classifyImageError({ status }), "denied", String(status));
  assert.equal(classifyImageError({ statusCode: "400" }), "denied");
  for (const e of [{ status: 500 }, { status: 502 }, { status: 503 }, { status: 429 }, { status: 408 }, {}, null, undefined, new Error("Failed to fetch"), { originalError: new TypeError("net") }]) {
    assert.equal(classifyImageError(e), "retry", JSON.stringify(e) ?? String(e));
  }
});

test("写真はキャッシュさせない（PR #15 の実クラウドで、無効化の直後も直前に取った同じ URL の写真が取れた）", async () => {
  const calls: unknown[][] = [];
  const bucket = {
    upload: async (...a: unknown[]) => { calls.push(["upload", ...a]); return { error: null }; },
    download: (...a: unknown[]) => { calls.push(["download", ...a]); return Promise.resolve({ data: null, error: null }); },
  };
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  await uploadImageNoStore(bucket, "r/p/x.png", bytes, "image/png");
  // Blob（FormData）ではなく本体をそのまま送る: FormData だと cacheControl は「max-age=<秒>」にしかならない
  assert.deepEqual(calls[0], ["upload", "r/p/x.png", bytes, { contentType: "image/png", upsert: false, headers: { "cache-control": IMAGE_CACHE_CONTROL } }]);
  assert.match(IMAGE_CACHE_CONTROL, /no-store/);
  await downloadImageFresh(bucket, "r/p/x.png");
  await downloadImageFresh(bucket, "r/p/x.png");
  const [d1, d2] = calls.slice(1) as [string, string, { cacheNonce: string }, { cache: string }][];
  assert.equal(d1[3].cache, "no-store", "ブラウザのキャッシュも使わない");
  assert.ok(d1[2].cacheNonce && d1[2].cacheNonce !== d2[2].cacheNonce, "毎回ちがう問い合わせ（すでに max-age=3600 で保存された写真にも効く）");
});
