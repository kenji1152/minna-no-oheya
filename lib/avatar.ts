// アイコンの写真（docs/design.md §18.2）。端末側の部品。
//  - 選んだ写真を真ん中の正方形に切り抜き、256px の JPEG に作り直してから送る（Canvas で描き直すので、位置情報などの付加情報は残らない）。
//  - 置き場は非公開バケット avatars の <参加者ID>/<UUID>.jpg。キャッシュさせない（lib/image.ts と同じ）。
//  - 変える・戻すたびに、外れた古い写真と、置いたまま使われなかった写真を消す（古い写真を残し続けない）。
import { IMAGE_CACHE_CONTROL, sniffImage } from "./image.ts";

export const AVATAR_BUCKET = "avatars";
export const AVATAR_PX = 256;
export const AVATAR_MAX_BYTES = 256 * 1024;          // バケットの file_size_limit・set_avatar と同じ
export const AVATAR_SOURCE_MAX_BYTES = 20 * 1024 * 1024; // 作り直す前の元の写真（iPhone の写真は 5MB を超えることがある）
export const avatarPath = (participantId: string, id: string) => `${participantId}/${id}.jpg`;

/** 真ん中の正方形（元の写真のどこを使うか）。 */
export function squareCrop(w: number, h: number): { sx: number; sy: number; side: number } {
  const side = Math.min(w, h);
  return { sx: Math.floor((w - side) / 2), sy: Math.floor((h - side) / 2), side };
}

export type AvatarSourceCheck = { ok: true } | { ok: false; reason: "empty" | "too_big" | "type" };
/** 元の写真の検査（中身の先頭で判定。ブラウザの申告は信用しない）。 */
export function checkAvatarSource(size: number, head: Uint8Array): AvatarSourceCheck {
  if (size <= 0) return { ok: false, reason: "empty" };
  if (size > AVATAR_SOURCE_MAX_BYTES) return { ok: false, reason: "too_big" };
  return sniffImage(head) ? { ok: true } : { ok: false, reason: "type" };
}
export const AVATAR_ERROR_TEXT = {
  empty: "空のファイルは使えません",
  too_big: "写真が大きすぎます",
  type: "使えるのはJPEG・PNG・WebPの写真だけです",
  decode: "写真を読み込めませんでした",
  denied: "このアイコンは変えられません",
  failed: "アイコンを変えられませんでした。通信を確かめて、もう一度お試しください",
} as const;

/** 置いたまま登録されなかった写真を「捨てられた」と見なすまでの時間。これより新しい写真は、ほかの人が登録中かもしれないので消さない。 */
export const AVATAR_ABANDONED_MS = 10 * 60_000;

/**
 * 消す写真: (1) 差し替え・戻すで外れた写真（old。今のアイコンでなければ）と、
 * (2) フォルダのうち、置かれてから AVATAR_ABANDONED_MS 以上たっていて、今のアイコンではないもの（登録に失敗して残ったもの）。
 * 置いたばかりの写真は、同じ AI のアイコンをほかの人が同時に変えている途中かもしれないので消さない（Codex の指摘）。
 * フォルダ・目印のファイル・形の違うもの・作られた時刻が分からないものは触らない。
 */
export function staleAvatarPaths(
  folder: string, entries: readonly { name: string; created_at?: string | null }[], keep: string | null, old: unknown, now: number,
): string[] {
  const out: string[] = [];
  if (typeof old === "string" && old !== keep && old.startsWith(`${folder}/`)) out.push(old);
  for (const e of entries) {
    if (!/^[^/]+\.jpg$/.test(e.name)) continue;
    const path = `${folder}/${e.name}`;
    const t = e.created_at ? Date.parse(e.created_at) : NaN;
    if (path === keep || out.includes(path) || !Number.isFinite(t) || now - t < AVATAR_ABANDONED_MS) continue;
    out.push(path);
  }
  return out;
}

/**
 * 選んだ写真を 256px の正方形の JPEG に作り直す（ブラウザだけ）。向きは写真の情報どおりに直してから描く。
 * 256 KiB に収まらなければ画質を下げて作り直す。読めない写真は null。
 */
export async function encodeAvatar(file: Blob): Promise<Blob | null> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { return null; }
  try {
    const { sx, sy, side } = squareCrop(bmp.width, bmp.height);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_PX; canvas.height = AVATAR_PX;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, AVATAR_PX, AVATAR_PX); // 透明な部分（PNG）は白にする（JPEG は透明を持てない）
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, sx, sy, side, side, 0, 0, AVATAR_PX, AVATAR_PX);
    for (const q of [0.85, 0.7, 0.5]) {
      const out = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", q));
      if (out && out.size <= AVATAR_MAX_BYTES && out.type === "image/jpeg") return out;
    }
    return null;
  } finally { bmp.close(); }
}

type Err = { status?: unknown; statusCode?: unknown; message?: string } | null | unknown;
/** 置き場と DB の操作（画面では supabase から作る。テストでは代役）。 */
export type AvatarStore = {
  upload(path: string, body: ArrayBuffer, opts: { contentType: string; upsert: boolean; headers: Record<string, string> }): PromiseLike<{ error: Err }>;
  list(folder: string): PromiseLike<{ data: { name: string; created_at?: string | null }[] | null; error: Err }>;
  remove(paths: string[]): PromiseLike<{ error: Err }>;
  setAvatar(participantId: string, path: string): PromiseLike<{ data: unknown; error: Err }>;
  clearAvatar(participantId: string): PromiseLike<{ data: unknown; error: Err }>;
};
export type AvatarResult = { ok: true } | { ok: false; reason: "too_big" | "denied" | "failed" };

const deniedError = (e: Err) => /not allowed to change this avatar|must be under the participant folder|row-level security/i.test(String((e as { message?: string })?.message ?? ""));

/** 外れた古い写真と、捨てられた写真を消す。一覧が取れないときは外れた写真だけ。失敗しても変更そのものは成功のまま。 */
async function sweep(store: AvatarStore, participantId: string, keep: string | null, old: unknown) {
  const { data, error } = await store.list(participantId);
  const stale = staleAvatarPaths(participantId, !error && data ? data : [], keep, old, Date.now());
  if (stale.length) await store.remove(stale);
}

/** アイコンを変える（自分、または同じ部屋の AI）。 */
export async function changeAvatar(store: AvatarStore, participantId: string, jpeg: Blob): Promise<AvatarResult> {
  if (jpeg.size <= 0 || jpeg.size > AVATAR_MAX_BYTES) return { ok: false, reason: "too_big" };
  const path = avatarPath(participantId, crypto.randomUUID());
  const up = await store.upload(path, await jpeg.arrayBuffer(), { contentType: "image/jpeg", upsert: false, headers: { "cache-control": IMAGE_CACHE_CONTROL } });
  if (up.error) return { ok: false, reason: deniedError(up.error) ? "denied" : "failed" };
  const set = await store.setAvatar(participantId, path);
  if (set.error) {
    await store.remove([path]); // 使われない写真は残さない
    return { ok: false, reason: deniedError(set.error) ? "denied" : "failed" };
  }
  await sweep(store, participantId, path, set.data).catch(() => {});
  return { ok: true };
}

/** 頭文字に戻す。 */
export async function clearAvatarOf(store: AvatarStore, participantId: string): Promise<AvatarResult> {
  const r = await store.clearAvatar(participantId);
  if (r.error) return { ok: false, reason: deniedError(r.error) ? "denied" : "failed" };
  await sweep(store, participantId, null, r.data).catch(() => {});
  return { ok: true };
}
