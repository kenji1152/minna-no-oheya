// 画像送信の規則（DB・バケット設定と同じ値）。docs/design.md §13.6
export const IMAGE_BUCKET = "room-images";
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024; // バケットの file_size_limit・send_image と同じ
export const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
export type ImageMime = keyof typeof IMAGE_TYPES;

/** ファイル先頭のバイト列から種類を判定する（ブラウザが言う type は信用しない）。SVG・GIF・HEIC などは null。 */
export function sniffImage(b: Uint8Array): ImageMime | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return "image/png";
  if (b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export type ImageCheck = { ok: true; mime: ImageMime; ext: "jpg" | "png" | "webp" } | { ok: false; reason: "empty" | "too_big" | "type" };
export function checkImage(size: number, head: Uint8Array): ImageCheck {
  if (size <= 0) return { ok: false, reason: "empty" };
  if (size > IMAGE_MAX_BYTES) return { ok: false, reason: "too_big" };
  const mime = sniffImage(head);
  return mime ? { ok: true, mime, ext: IMAGE_TYPES[mime] } : { ok: false, reason: "type" };
}
export const IMAGE_ERROR_TEXT = { empty: "空のファイルは送れません", too_big: "写真は5MBまでです", type: "送れるのはJPEG・PNG・WebPの写真だけです" } as const;

/** 置き場のパス。<部屋ID>/<自分のID>/<UUID>.<拡張子>（DBのポリシーと同じ形）。 */
export const imagePath = (roomId: string, participantId: string, id: string, ext: string) => `${roomId}/${participantId}/${id}.${ext}`;

/** 画像の取得結果。権限がない（取れない前提）のか、通信の一時的な失敗（取り直せる）のかを分ける。 */
export type ImageFetch = { kind: "ok"; blob: Blob } | { kind: "denied" } | { kind: "retry" };
/**
 * 置き場の応答エラーを分類する。HTTPの状態が 400/401/403/404 なら「権限がない（または無い）」＝取り直さない。
 * 状態が無い（通信できなかった）・5xx・408・429 などは一時的な失敗＝通信復帰・再表示・操作で取り直す。
 */
export function classifyImageError(err: unknown): "denied" | "retry" {
  const e = err as { status?: unknown; statusCode?: unknown } | null | undefined;
  const raw = e?.status ?? e?.statusCode;
  const s = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  return s === 400 || s === 401 || s === 403 || s === 404 ? "denied" : "retry";
}
