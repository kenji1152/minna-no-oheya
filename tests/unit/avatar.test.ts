// アイコンの写真（docs/design.md §18.2）: 端末側の部品（lib/avatar.ts）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AVATAR_ABANDONED_MS, AVATAR_BUCKET, AVATAR_MAX_BYTES, AVATAR_PX, AVATAR_SOURCE_MAX_BYTES, avatarPath, changeAvatar, checkAvatarSource, clearAvatarOf, squareCrop, staleAvatarPaths,
  type AvatarStore,
} from "../../lib/avatar.ts";
import { IMAGE_CACHE_CONTROL } from "../../lib/image.ts";
import { fakeGifHead, fakeJpegHead, fakeSvg, makePng } from "../fixtures/fake-image.mjs";

const PID = "11111111-2222-4333-8444-555555555555";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("切り抜き: 真ん中の正方形（横長・縦長・正方形・1px）", () => {
  assert.deepEqual(squareCrop(4032, 3024), { sx: 504, sy: 0, side: 3024 });
  assert.deepEqual(squareCrop(3024, 4032), { sx: 0, sy: 504, side: 3024 });
  assert.deepEqual(squareCrop(300, 300), { sx: 0, sy: 0, side: 300 });
  assert.deepEqual(squareCrop(5, 2), { sx: 1, sy: 0, side: 2 });
  assert.deepEqual(squareCrop(1, 1), { sx: 0, sy: 0, side: 1 });
});

test("元の写真の検査: JPEG/PNG/WebP だけ。空・大きすぎる（20MB 超）は拒否（作り直す前なので 5MB より大きくてよい）", () => {
  const png = makePng();
  assert.deepEqual(checkAvatarSource(png.length, png), { ok: true });
  assert.deepEqual(checkAvatarSource(100, fakeJpegHead()), { ok: true });
  assert.deepEqual(checkAvatarSource(8 * 1024 * 1024, fakeJpegHead()), { ok: true }, "iPhone の写真（5MB 超）も選べる");
  assert.deepEqual(checkAvatarSource(0, png), { ok: false, reason: "empty" });
  assert.deepEqual(checkAvatarSource(AVATAR_SOURCE_MAX_BYTES + 1, png), { ok: false, reason: "too_big" });
  assert.deepEqual(checkAvatarSource(100, fakeGifHead()), { ok: false, reason: "type" });
  assert.deepEqual(checkAvatarSource(100, fakeSvg()), { ok: false, reason: "type" });
});

test("置き場のパス・大きさ・種類は、マイグレーションの正規表現・バケット設定と一致する", () => {
  const p = avatarPath(PID, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  assert.equal(p, `${PID}/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg`);
  const sql = readFileSync(new URL("../../supabase/migrations/20261222000001_avatars.sql", import.meta.url), "utf8");
  assert.match(sql, /values \('avatars', 'avatars', false, 262144, array\['image\/jpeg'\]\)/);
  assert.equal(AVATAR_BUCKET, "avatars");
  assert.equal(AVATAR_MAX_BYTES, 262144);
  assert.equal(AVATAR_PX, 256);
});

test("古い写真の後片付け: 外れた古い写真と、しばらく前に置かれたまま使われていない写真だけ。置いたばかりの写真（ほかの人が登録中かもしれない）は消さない", () => {
  const now = Date.parse("2026-12-21T10:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const e = (name: string, ms: number) => ({ name, created_at: ago(ms) });
  const keep = `${PID}/keep.jpg`;
  // old.jpg: 差し替えで外れた（作られた時刻にかかわらず消す）／abandoned.jpg: 置いたまま使われなかった（古い）／fresh.jpg: 置いたばかり（登録中かもしれない）
  assert.deepEqual(
    staleAvatarPaths(PID, [e("keep.jpg", 3e6), e("old.jpg", 1000), e("abandoned.jpg", AVATAR_ABANDONED_MS + 1), e("fresh.jpg", 5000)], keep, `${PID}/old.jpg`, now),
    [`${PID}/old.jpg`, `${PID}/abandoned.jpg`]);
  assert.deepEqual(staleAvatarPaths(PID, [e("a.jpg", 5000)], null, `${PID}/a.jpg`, now), [`${PID}/a.jpg`], "頭文字に戻したら外れた写真は消す");
  assert.deepEqual(staleAvatarPaths(PID, [], null, null, now), []);
  assert.deepEqual(staleAvatarPaths(PID, [], keep, keep, now), [], "今のアイコンは消さない");
  assert.deepEqual(staleAvatarPaths(PID, [], keep, `${PID}/x.jpg`, now), [`${PID}/x.jpg`], "一覧が取れなくても外れた写真は消す");
  assert.deepEqual(staleAvatarPaths(PID, [{ name: "nodate.jpg" }, e("sub/", 9e9), e(".emptyFolderPlaceholder", 9e9), e("x.png", 9e9)], null, null, now), [], "時刻が分からない・フォルダ・目印・形の違うものは触らない");
  assert.deepEqual(staleAvatarPaths("other", [e("a.jpg", 9e9)], null, `${PID}/a.jpg`, now), ["other/a.jpg"], "ほかのフォルダの古いパスは混ぜない");
  assert.ok(AVATAR_ABANDONED_MS >= 5 * 60_000, "登録までの時間（写真の作り直し・通信）より十分長い");
});

// 置き場と DB の代役（呼ばれた順に記録する）
function fakeStore(opts: { setError?: string; listError?: boolean; uploadError?: boolean; files?: string[]; old?: string | null } = {}) {
  const calls: string[] = [];
  let files = [...(opts.files ?? [])];
  const born = new Map<string, number>(files.map((n) => [n, Date.now() - 3_600_000])); // 前から置いてあるもの: 1時間前
  let current: string | null = null;
  const store: AvatarStore = {
    upload: async (path, body, o) => {
      calls.push(`upload ${path} ${o.contentType} ${o.upsert} ${o.headers["cache-control"]} ${body.byteLength}`);
      if (opts.uploadError) return { error: { status: 500 } };
      files.push(path.split("/")[1]); born.set(path.split("/")[1], Date.now()); return { error: null };
    },
    list: async (folder) => {
      calls.push(`list ${folder}`);
      if (opts.listError) return { data: null, error: { status: 500 } };
      return { data: files.map((name) => ({ name, created_at: new Date(born.get(name) ?? Date.now()).toISOString() })), error: null };
    },
    remove: async (paths) => { calls.push(`remove ${paths.join(",")}`); files = files.filter((n) => !paths.includes(`${PID}/${n}`)); return { error: null }; },
    setAvatar: async (pid, path) => {
      calls.push(`set ${pid} ${path}`);
      if (opts.setError) return { data: null, error: { message: opts.setError } };
      const old = opts.old ?? current; current = path; return { data: old, error: null };
    },
    clearAvatar: async (pid) => { calls.push(`clear ${pid}`); const old = current ?? opts.old ?? null; current = null; return { data: old, error: null }; },
  };
  const addFile = (name: string, at = Date.now()) => { files.push(name); born.set(name, at); };
  return { store, calls, files: () => files, addFile };
}

test("変える: 作り直した JPEG を自分（または AI）のフォルダへキャッシュさせずに送り、登録し、フォルダの古い写真を消す", async () => {
  const s = fakeStore({ files: ["old.jpg", "leftover.jpg"], old: `${PID}/old.jpg` });
  const jpeg = new Blob([new Uint8Array(1000)], { type: "image/jpeg" });
  const r = await changeAvatar(s.store, PID, jpeg);
  assert.equal(r.ok, true);
  const [up, set, list, rm] = s.calls;
  const path = up.split(" ")[1];
  assert.match(path.split("/")[1], new RegExp(`${UUID.source.slice(1, -1)}\\.jpg$`));
  assert.equal(up, `upload ${path} image/jpeg false ${IMAGE_CACHE_CONTROL} 1000`);
  assert.equal(set, `set ${PID} ${path}`);
  assert.equal(list, `list ${PID}`);
  assert.equal(rm, `remove ${PID}/old.jpg,${PID}/leftover.jpg`);
  assert.deepEqual(s.files(), [path.split("/")[1]], "残るのは今のアイコンだけ");
});

test("変える: 大きすぎる（256 KiB 超）は送らない。登録に失敗したら送った写真を消す。一覧が取れなくても古いものは消す", async () => {
  const big = new Blob([new Uint8Array(AVATAR_MAX_BYTES + 1)], { type: "image/jpeg" });
  const s0 = fakeStore();
  assert.deepEqual(await changeAvatar(s0.store, PID, big), { ok: false, reason: "too_big" });
  assert.deepEqual(s0.calls, []);

  const s1 = fakeStore({ setError: "not allowed to change this avatar" });
  const r1 = await changeAvatar(s1.store, PID, new Blob([new Uint8Array(10)], { type: "image/jpeg" }));
  assert.deepEqual(r1, { ok: false, reason: "denied" });
  assert.equal(s1.calls.length, 3);
  assert.match(s1.calls[2], new RegExp(`^remove ${PID}/`), "使われない写真は残さない");

  const s2 = fakeStore({ uploadError: true });
  assert.deepEqual(await changeAvatar(s2.store, PID, new Blob([new Uint8Array(10)], { type: "image/jpeg" })), { ok: false, reason: "failed" });
  assert.equal(s2.calls.length, 1);

  const s3 = fakeStore({ listError: true, old: `${PID}/old.jpg`, files: ["old.jpg"] });
  assert.equal((await changeAvatar(s3.store, PID, new Blob([new Uint8Array(10)], { type: "image/jpeg" }))).ok, true);
  assert.equal(s3.calls.at(-1), `remove ${PID}/old.jpg`);

  const s4 = fakeStore({ setError: "network" });
  assert.deepEqual(await changeAvatar(s4.store, PID, new Blob([new Uint8Array(10)], { type: "image/jpeg" })), { ok: false, reason: "failed" });
});

test("頭文字に戻す: 登録を外し、フォルダの写真を全部消す", async () => {
  const s = fakeStore({ files: ["a.jpg", "b.jpg"], old: `${PID}/a.jpg` });
  assert.equal((await clearAvatarOf(s.store, PID)).ok, true);
  assert.deepEqual(s.calls, [`clear ${PID}`, `list ${PID}`, `remove ${PID}/a.jpg,${PID}/b.jpg`]);
  assert.deepEqual(s.files(), []);
});

test("同時に同じ AI のアイコンを変えても、ほかの人が登録中の写真を消さない（Codex の指摘）", async () => {
  // A が登録して後片付けをする間に、B が置いたばかりでまだ登録していない写真がフォルダにある
  const s = fakeStore({ files: ["old.jpg"], old: `${PID}/old.jpg` });
  s.addFile("b-inflight.jpg"); // B が今置いた
  assert.equal((await changeAvatar(s.store, PID, new Blob([new Uint8Array(10)], { type: "image/jpeg" }))).ok, true);
  assert.ok(s.files().includes("b-inflight.jpg"), "B の写真は残る（このあと B が登録できる）");
  assert.ok(!s.files().includes("old.jpg"), "外れた写真は消える");
});
