"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createBrowserSupabase } from "@/lib/supabase/browser";
import { RoomController, type Outgoing } from "@/lib/room-controller";
import { dayKeyJst, formatDayJst, formatTimeJst, MAX_BODY, validateBody } from "@/lib/format";
import { MSG_COLS } from "@/lib/columns";
import { STAMPS, stampOf } from "@/lib/stamps";
import { checkImage, classifyImageError, downloadImageFresh, IMAGE_BUCKET, IMAGE_ERROR_TEXT, imagePath, uploadImageNoStore, type ImageFetch } from "@/lib/image";
import { canRetract, idsToRefresh, mergeQuoteCache, trackInflight, type InflightMap, pickQuoteSource, quotePreview, RETRACTED_TEXT } from "@/lib/quote";
import { firstUnreadSeq, mergeReads, readMark, readTarget, type AgentKeyOf } from "@/lib/read-state";
import { forgetPushDevice } from "@/lib/push-client";
import { AVATAR_BUCKET, AVATAR_ERROR_TEXT, changeAvatar, checkAvatarSource, clearAvatarOf, encodeAvatar, type AvatarStore } from "@/lib/avatar";
import { BOARD_WIDE_QUERY, BOARD_LEN, boardErrorText, checkNote, cleanNote, draftFrom, shortDay, splitBoard, suggestionIn, type BoardNote } from "@/lib/board";
import { checkRoomName, cleanRoomName, findRoomByName, foldTree, hasSubRooms, otherUnread, ROOM_NAME_LEN, roomErrorText, roomHref, roomSuggestionIn, roomTitle, topRooms, unreadLabel, type RoomRow } from "@/lib/rooms";
import { PushToggle } from "./push-toggle";

export type Person = { id: string; kind: "human" | "agent"; display_name: string; avatar_key: string; status: string; former?: boolean };
export type Msg = {
  id: string; seq: number; sender_id: string; body: string; created_at: string; client_message_id: string;
  kind: "text" | "stamp" | "image"; reply_to_id: string | null; deleted_at: string | null; image_path: string | null;
};
export type ReadRow = { participant_id: string; last_read_seq: number };
export type AgentRow = { participant_id: string; agent_key: "claude" | "lava" };
/** 今のアイコンの写真（room_avatars）。無い人は頭文字。 */
export type AvatarRow = { participant_id: string; path: string };

// 開いたままの画面が「権限を失ったこと」に気づくまでの上限の目安（表示中のみ。復帰・送信失敗・認証切れでは即時に確認する）。docs/design.md §12.7
export const ACCESS_CHECK_MS = 10_000;
// AI に届ける処理を起こす間隔（作業票 #17）: 続けて起こすのは 15 秒に1回まで。上限で待つ依頼のため、見えている間は 5 分ごと。
const DISPATCH_GAP_MS = 15_000;
const DISPATCH_POLL_MS = 5 * 60_000;
const PALETTE = ["#d9822b", "#4a7fb5", "#8a5fb0", "#3f7f5f", "#b5503f", "#6b7b8c"];
const colorOf = (key: string) => PALETTE[[...key].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];

// アイコン: 写真があれば写真、無い・取れない・読み込み中は頭文字（今までの表示）。
function Avatar({ p, small, url }: { p: Person; small?: boolean; url?: string | null }) {
  const [broken, setBroken] = useState<string | null>(null);
  const showImg = !!url && broken !== url;
  return (
    <div className={`avatar${small ? " sm" : ""}`} style={{ background: colorOf(p.avatar_key) }} aria-hidden data-testid="avatar" data-avatar={showImg ? "photo" : "initial"}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {showImg ? <img src={url} alt="" onError={() => setBroken(url)} /> : [...p.display_name][0]}
    </div>
  );
}

// 画像は非公開の置き場から、ログイン中の自分の権限でダウンロードして表示する（長く使える公開URLは作らない）。
// 一時的な通信障害で失敗したら、通信復帰・画面の再表示（tick が増える）や「再読み込み」の操作で取り直す。権限がない場合は取り直さず、表示しないままにする。
function ChatImage({ path, download, tick }: { path: string; download: (p: string) => Promise<ImageFetch>; tick: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "retry" | "denied" | "ok">("loading");
  const [manual, setManual] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(() => {
    if (stateRef.current === "ok" || stateRef.current === "denied") return; // 取れた・権限なしのものは取り直さない
    let off = false;
    setState("loading");
    void download(path).then((r) => {
      if (off) return;
      if (r.kind !== "ok") { setState(r.kind); return; }
      setUrl(URL.createObjectURL(r.blob)); setState("ok");
    });
    return () => { off = true; };
  }, [path, download, tick, manual]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]); // 表示中の画像のURLは、差し替え・画面を閉じるときだけ解放する
  if (state === "denied") return <div className="bubble retracted" data-testid="image-denied">写真を表示できません</div>;
  if (state === "retry") return (
    <div className="bubble retracted" data-testid="image-failed">
      写真を読み込めませんでした <button type="button" className="linkbtn" data-testid="image-retry" onClick={() => setManual((n) => n + 1)}>再読み込み</button>
    </div>
  );
  // eslint-disable-next-line @next/next/no-img-element
  return url ? <img className="chat-image" data-testid="chat-image" src={url} alt="送られた写真" /> : <div className="chat-image loading" data-testid="image-loading">写真を読み込み中…</div>;
}

export function Chat(props: {
  room: { id: string; name: string };
  meId: string;
  people: Person[];
  initial: Msg[];
  initialReads: ReadRow[];
  initialAgents?: AgentRow[];
  /** null: 古い DB でアイコンの写真が使えない（頭文字だけ・変える操作も出さない） */
  initialAvatars?: AvatarRow[] | null;
  /** null: 古い DB で黒板が使えない（出さない）。docs/design.md §19 */
  initialBoard?: BoardNote[] | null;
  /** null: 古い DB で部屋の一覧が使えない（出さない）。docs/design.md §20 */
  initialRooms?: RoomRow[] | null;
  signOutAction: () => Promise<void>;
}) {
  const { room, meId, people } = props;
  const supabase = useMemo(() => createBrowserSupabase(), []);
  const [, force] = useState(0);
  const logRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(false); // 最初の位置合わせが終わるまでは「末尾にいる」と見なさない（未読を見る前に既読にしない）
  const [visible, setVisible] = useState(true);
  const [text, setText] = useState("");
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);
  const [replyTo, setReplyTo] = useState<Msg | null>(null);
  const [stampOpen, setStampOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [reads, setReads] = useState<ReadRow[]>(props.initialReads);
  // どの参加者がどの AI か（既読の色に使う。DB の room_agents。取れなければ空＝AI の既読も黒で出す）
  const [agentRows, setAgentRows] = useState<AgentRow[]>(props.initialAgents ?? []);
  const agentKeys: AgentKeyOf = useMemo(() => new Map(agentRows.map((a) => [a.participant_id, a.agent_key])), [agentRows]);
  const agentKeysRef = useRef(agentKeys);
  useEffect(() => { agentKeysRef.current = agentKeys; }, [agentKeys]);
  // アイコンの写真（§18.2）。取れなければ頭文字のまま。avatarsReady: この DB で写真が使えるか（変える操作を出すか）
  const [avatarRows, setAvatarRows] = useState<AvatarRow[]>(props.initialAvatars ?? []);
  const [avatarsReady, setAvatarsReady] = useState(Array.isArray(props.initialAvatars));
  const [avatarUrls, setAvatarUrls] = useState<Record<string, string>>({}); // 写真のパス → 端末の中だけの URL
  // 黒板（§19）。null: 古い DB で使えない（出さない）。貼る・済んだ・はがすの権限と上限は DB が守る
  const [boardRows, setBoardRows] = useState<BoardNote[] | null>(props.initialBoard ?? null);
  const [boardOpen, setBoardOpen] = useState(false);
  // Mac など広い画面では、黒板を左にずっと出しておく（実輝さんの希望・2026-12-22）。狭い画面では上の帯（押すと開く）
  const [boardWide, setBoardWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(BOARD_WIDE_QUERY);
    const on = () => setBoardWide(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const [boardSel, setBoardSel] = useState<string | null>(null);       // 操作を開いている札
  const [boardDraft, setBoardDraft] = useState<{ text: string; source: string | null } | null>(null); // 貼る前の下書き
  const [boardBusy, setBoardBusy] = useState(false);
  // プロジェクトごとのお部屋（§20）。null: 古い DB で使えない（一覧を出さない）。作る・名前を変えるの権限と上限は DB が守る
  const [roomRows, setRoomRows] = useState<RoomRow[] | null>(props.initialRooms ?? null);
  // 畳んだ大きなお部屋（この端末に覚える）
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    try { const v = JSON.parse(localStorage.getItem("oheya.folded") ?? "[]"); if (Array.isArray(v)) setFolded(new Set(v.filter((x) => typeof x === "string"))); } catch {}
  }, []);
  const toggleFold = (id: string) => setFolded((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { localStorage.setItem("oheya.folded", JSON.stringify([...next])); } catch {}
    return next;
  });
  const [roomName, setRoomName] = useState(room.name);
  const [roomsOpen, setRoomsOpen] = useState(false); // 狭い画面: 部屋の一覧を開いているか
  useEffect(() => {
    if (!roomsOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setRoomsOpen(false); setRoomForm(null); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [roomsOpen]);
  // parent: 置き場所（大きなお部屋の id。"" はいちばん上）
  const [roomForm, setRoomForm] = useState<{ mode: "new" | "rename"; text: string; parent: string } | null>(null);
  const [roomBusy, setRoomBusy] = useState(false);
  const [extra, setExtra] = useState<Record<string, Msg>>({}); // 引用元のうち、いま読み込んでいる範囲の外にあるもの
  const myRead0 = props.initialReads.find((r) => r.participant_id === meId)?.last_read_seq ?? 0;
  const [readBase, setReadBase] = useState(myRead0); // 「ここから未読」の基準（画面を開いた時／裏から戻った時の自分の既読位置）
  const [imgTick, setImgTick] = useState(0);            // 通信復帰・再表示のたびに増やし、取れなかった写真を取り直す
  const [readTick, setReadTick] = useState(0);        // 既読の送信を、失敗・通信復帰のあとにやり直すための合図
  const sentReadRef = useRef(myRead0);                // 既読として送った最大の位置

  const flashNotice = useCallback((t: string) => { setNotice(t); setTimeout(() => setNotice((n) => (n === t ? null : n)), 3500); }, []);

  // 権限を失った（無効化・退会・取り消し・認証切れ）ときは、表示中の内容を閉じて購読をやめ、この端末のログインも外す。
  // ※ 端末にすでに表示された内容を遠隔で消せるとは約束しない。ここで閉じるのは、この画面が持っている表示と購読だけ。
  const lock = useCallback(async () => {
    if (lockedRef.current) return;
    lockedRef.current = true;
    setLocked(true);
    await supabase.removeAllChannels();
    // この端末の通知の購読と Service Worker も外す（DB の登録は、無効化のときに DB 側で消えている）
    await forgetPushDevice(null).catch(() => {});
    // サーバーへの通信なしで、この端末のログイン情報（Cookie）を確実に消す。通信が失敗しても残さない。
    // （サーバー側の取り消しは管理者の無効化でAuth側も停止済み。ここは端末側の後始末）
    await supabase.auth.signOut({ scope: "local" });
  }, [supabase]);

  // RLSは「見えない」を空の結果で返すだけなので、拒否と「新着なし」を区別するために whoami で確かめる。
  // 通信エラーは判断を保留（閉じない）。認証切れ（PostgREST の JWT エラー）と、自分と違う/null は閉じる。
  const verifyAccess = useCallback(async () => {
    if (lockedRef.current) return;
    const { data, error } = await supabase.rpc("whoami");
    if (error) { if (/^PGRST30\d$/.test(error.code)) await lock(); return; }
    if (data !== meId) await lock();
  }, [supabase, meId, lock]);

  // アイコンの写真の一覧を取り直す（開いたとき・再接続・復帰・ほかの人が変えた知らせ）。取れなければ今の表示のまま。
  const fetchAvatars = useCallback(async () => {
    const av = await supabase.rpc("room_avatars", { p_room_id: room.id });
    if (!av.error && Array.isArray(av.data)) { setAvatarRows(av.data as AvatarRow[]); setAvatarsReady(true); }
  }, [supabase, room.id]);

  // 黒板を取り直す（開いたとき・再接続・復帰・ほかの人が変えた知らせ）。取れなければ今の表示のまま。
  const fetchBoard = useCallback(async () => {
    const r = await supabase.rpc("room_board", { p_room_id: room.id });
    if (!r.error && Array.isArray(r.data)) setBoardRows(r.data as BoardNote[]);
  }, [supabase, room.id]);
  const fetchRooms = useCallback(async () => {
    const r = await supabase.rpc("my_rooms");
    if (r.error || !Array.isArray(r.data)) return;
    const rows = r.data as RoomRow[];
    setRoomRows(rows);
    const cur = rows.find((x) => x.id === room.id);
    if (cur) setRoomName(cur.name);
  }, [supabase, room.id]);
  // ほかの部屋に投稿が続いても、一覧の取り直しは少しまとめてから（未読の数）
  const roomsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshRoomsSoon = useCallback(() => {
    if (roomsTimer.current) return;
    roomsTimer.current = setTimeout(() => { roomsTimer.current = null; void fetchRooms(); }, 800);
  }, [fetchRooms]);
  useEffect(() => () => { if (roomsTimer.current) clearTimeout(roomsTimer.current); }, []);

  const fetchReads = useCallback(async () => {
    const { data, error } = await supabase.from("room_read_state").select("participant_id, last_read_seq").eq("room_id", room.id);
    if (!error && data) setReads((rs) => mergeReads(rs, data as ReadRow[])); // 最大値で取り込む（古い応答で後戻りしない）
    const ag = await supabase.rpc("room_agents", { p_room_id: room.id });
    if (!ag.error && Array.isArray(ag.data)) setAgentRows(ag.data as AgentRow[]);
    await fetchAvatars();
    await fetchBoard();
  }, [supabase, room.id, fetchAvatars, fetchBoard]);

  // AI に届ける処理（/api/agent-dispatch）を起こす（作業票 #17）。届けるかどうか・まとめ方・上限は DB が決めるので、
  // ここは「起こすだけ」。続けて呼ばれても 15 秒に1回にまとめる（最後の1回は必ず後で起こす）。設定の無い環境では何もしない。
  const kickRef = useRef<{ last: number; timer: ReturnType<typeof setTimeout> | null }>({ last: 0, timer: null });
  const kickDispatch = useCallback(function kick() {
    const k = kickRef.current;
    const wait = k.last + DISPATCH_GAP_MS - Date.now();
    if (wait > 0) { if (!k.timer) k.timer = setTimeout(() => { k.timer = null; kick(); }, wait); return; }
    k.last = Date.now();
    void fetch("/api/agent-dispatch", { method: "POST" }).catch(() => {});
  }, []);

  // 読み込み範囲の外から取った引用元も、取消されうる。通知・再接続・復帰のたびに取り直して、取消前の本文を残さない。
  const extraIdsRef = useRef<string[]>([]);
  const inflightRef = useRef<InflightMap>(new Map()); // 初回の取得中の引用元。取得中に取り消されても取り直しの対象にする
  const refreshExtra = useCallback(async () => {
    const ids = idsToRefresh(extraIdsRef.current, inflightRef.current.keys());
    if (ids.length === 0) return;
    const { data, error } = await supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).in("id", ids);
    if (!error && data) setExtra((e) => mergeQuoteCache(e, data as Msg[]));
  }, [supabase, room.id]);

  const downloadImage = useCallback(async (path: string): Promise<ImageFetch> => {
    try {
      const { data, error } = await downloadImageFresh(supabase.storage.from(IMAGE_BUCKET), path); // キャッシュを使わない（lib/image.ts）
      if (error) return { kind: classifyImageError(error) };
      return data ? { kind: "ok", blob: data } : { kind: "retry" };
    } catch { return { kind: "retry" }; } // fetch自体が投げた＝通信できなかった
  }, [supabase]);

  // ---- アイコンの写真（§18.2）。非公開の置き場から、ログイン中の自分の権限でキャッシュせずに取る（公開URL・署名URLは作らない）
  const avatarOf = useMemo(() => new Map(avatarRows.map((r) => [r.participant_id, r.path])), [avatarRows]);
  const avatarRowsRef = useRef(avatarRows);
  avatarRowsRef.current = avatarRows;
  const avatarUrlsRef = useRef<Record<string, string>>({});
  const avatarLoadingRef = useRef(new Set<string>());
  useEffect(() => {
    const want = new Set(avatarRows.map((r) => r.path));
    const cur = avatarUrlsRef.current;
    const kept: Record<string, string> = {};
    let dropped = false;
    for (const [path, url] of Object.entries(cur)) {
      if (want.has(path)) kept[path] = url; else { URL.revokeObjectURL(url); dropped = true; } // 差し替え・戻したものは端末からも解放する
    }
    if (dropped) { avatarUrlsRef.current = kept; setAvatarUrls(kept); }
    for (const path of want) {
      if (kept[path] || avatarLoadingRef.current.has(path)) continue;
      avatarLoadingRef.current.add(path);
      void Promise.resolve(downloadImageFresh(supabase.storage.from(AVATAR_BUCKET), path)).then(({ data, error }) => {
        // 取れなければ頭文字のまま（通信復帰・再表示の imgTick で取り直す）
        if (error || !data || !avatarRowsRef.current.some((r) => r.path === path)) return;
        avatarUrlsRef.current = { ...avatarUrlsRef.current, [path]: URL.createObjectURL(data) };
        setAvatarUrls(avatarUrlsRef.current);
      }).catch(() => {}).finally(() => { avatarLoadingRef.current.delete(path); });
    }
  }, [avatarRows, supabase, imgTick]);
  useEffect(() => () => { for (const u of Object.values(avatarUrlsRef.current)) URL.revokeObjectURL(u); }, []);
  const urlOf = (pid: string) => { const path = avatarOf.get(pid); return path ? avatarUrls[path] ?? null : null; };

  const avatarStore: AvatarStore = useMemo(() => {
    const b = supabase.storage.from(AVATAR_BUCKET);
    return {
      upload: (path, body, o) => b.upload(path, body, o),
      list: (folder) => b.list(folder, { limit: 100 }),
      remove: (paths) => b.remove(paths),
      setAvatar: (pid, path) => supabase.rpc("set_avatar", { p_participant: pid, p_path: path }),
      clearAvatar: (pid) => supabase.rpc("clear_avatar", { p_participant: pid }),
    };
  }, [supabase]);
  const [avatarMenu, setAvatarMenu] = useState<string | null>(null); // アイコンの操作を開いている参加者
  const [avatarBusy, setAvatarBusy] = useState(false);
  const avatarFileRef = useRef<HTMLInputElement>(null);
  const avatarTargetRef = useRef<string | null>(null);
  // 変えられるのは自分と、同じ部屋の AI（判定は DB が行う。ここは操作を出すかどうかだけ）
  const canEditAvatar = (p: Person) => avatarsReady && !p.former && (p.id === meId || p.kind === "agent");
  const pickAvatar = async (file: File | undefined) => {
    const target = avatarTargetRef.current;
    if (avatarFileRef.current) avatarFileRef.current.value = "";
    if (!file || !target) return;
    const chk = checkAvatarSource(file.size, new Uint8Array(await file.slice(0, 16).arrayBuffer()));
    if (!chk.ok) { flashNotice(AVATAR_ERROR_TEXT[chk.reason]); return; }
    setAvatarBusy(true);
    try {
      const jpeg = await encodeAvatar(file); // 256px の正方形の JPEG に作り直す（付加情報は残らない）
      if (!jpeg) { flashNotice(AVATAR_ERROR_TEXT.decode); return; }
      const r = await changeAvatar(avatarStore, target, jpeg);
      if (!r.ok) { flashNotice(AVATAR_ERROR_TEXT[r.reason]); if (r.reason === "denied") void verifyAccess(); return; }
      await fetchAvatars();
      flashNotice("アイコンを変えました");
    } finally { setAvatarBusy(false); }
  };
  const resetAvatar = async (pid: string) => {
    setAvatarBusy(true);
    try {
      const r = await clearAvatarOf(avatarStore, pid);
      if (!r.ok) { flashNotice(AVATAR_ERROR_TEXT[r.reason]); if (r.reason === "denied") void verifyAccess(); return; }
      await fetchAvatars();
      flashNotice("頭文字のアイコンに戻しました");
    } finally { setAvatarBusy(false); }
  };

  // ---- 黒板（§19）
  const boardCall = async (fn: string, args: Record<string, unknown>, ok: string) => {
    setBoardBusy(true);
    try {
      const { error } = await supabase.rpc(fn, args);
      if (error) { flashNotice(boardErrorText(error)); if (error.code === "42501") void verifyAccess(); return false; }
      setBoardSel(null);
      await fetchBoard();
      flashNotice(ok);
      return true;
    } catch { flashNotice(boardErrorText(null)); return false; } finally { setBoardBusy(false); }
  };
  const startPin = (text: string, source: string | null) => { setBoardDraft({ text, source }); setSelectedId(null); setConfirmId(null); setStampOpen(false); };
  const pinDraft = async () => {
    if (!boardDraft || checkNote(boardDraft.text) !== "ok") return;
    const ok = await boardCall("board_add", { p_room_id: room.id, p_body: cleanNote(boardDraft.text), p_source_message_id: boardDraft.source }, "黒板に貼りました");
    if (ok) { setBoardDraft(null); setBoardOpen(true); }
  };

  // ---- 部屋（§20）。開くのは画面ごと読み直す（その部屋の投稿・黒板・既読を最初から取る）
  const openRoom = (id: string) => { if (id !== room.id) location.assign(roomHref(id)); else setRoomsOpen(false); };
  // parentName: 提案の「親 ＞ 子」のように、親を名前で指すとき。その名前の部屋が無ければ、先に親をいちばん上に作る。
  const createRoom = async (name: string, parent: string | null, parentName?: string | null) => {
    if (checkRoomName(name) !== "ok" || roomBusy) return;
    setRoomBusy(true);
    try {
      let p = parent;
      if (parentName) {
        const had = roomRows ? findRoomByName(roomRows, parentName) : undefined;
        if (had) p = had.parent_id ?? had.id; // 小部屋を指していたら、その親の中に
        else {
          const made = await supabase.rpc("create_room", { p_name: cleanRoomName(parentName), p_from_room: room.id });
          if (made.error) { flashNotice(roomErrorText(made.error)); return; }
          p = String(made.data);
        }
      }
      const { data, error } = await supabase.rpc("create_room", { p_name: cleanRoomName(name), p_from_room: room.id, p_parent: p || null });
      if (error) {
        const same = error.code === "23505" && roomRows ? findRoomByName(roomRows, name) : undefined;
        if (same) { flashNotice("同じ名前のお部屋があるので、そちらを開きます"); openRoom(same.id); return; }
        flashNotice(roomErrorText(error)); if (error.code === "42501") void verifyAccess(); return;
      }
      setRoomForm(null);
      location.assign(roomHref(String(data)));
    } catch { flashNotice(roomErrorText(null)); } finally { setRoomBusy(false); }
  };
  // 名前と置き場所を変える（変わったほうだけ）
  const saveRoom = async (name: string, parent: string) => {
    if (checkRoomName(name) !== "ok" || roomBusy) return;
    const cur = roomRows?.find((r) => r.id === room.id);
    setRoomBusy(true);
    try {
      if (cleanRoomName(name) !== roomName) {
        const { error } = await supabase.rpc("rename_room", { p_room_id: room.id, p_name: cleanRoomName(name) });
        if (error) { flashNotice(roomErrorText(error).replace("作れませんでした", "名前を変えられませんでした")); if (error.code === "42501") void verifyAccess(); return; }
        setRoomName(cleanRoomName(name));
      }
      if (cur && parent !== (cur.parent_id ?? "")) {
        const { error } = await supabase.rpc("move_room", { p_room_id: room.id, p_parent: parent || null });
        if (error) { flashNotice(roomErrorText(error).replace("作れませんでした", "置き場所を変えられませんでした")); if (error.code === "42501") void verifyAccess(); return; }
      }
      setRoomForm(null); flashNotice("お部屋を変えました");
      await fetchRooms();
    } catch { flashNotice("お部屋を変えられませんでした。通信を確かめてもう一度お試しください"); } finally { setRoomBusy(false); }
  };

  // 取り消した画像の実ファイルを消す（送信者本人の権限）。消えたことをDBが確かめてから宿題を外す。失敗しても次回の起動で再試行する。
  const purgeRef = useRef(false);
  const purgeImages = useCallback(async () => {
    if (purgeRef.current) return;
    purgeRef.current = true;
    try {
      const { data } = await supabase.from("image_purge_queue").select("path").limit(50);
      const paths = ((data ?? []) as { path: string }[]).map((r) => r.path);
      if (paths.length === 0) return;
      await supabase.storage.from(IMAGE_BUCKET).remove(paths);
      for (const p of paths) await supabase.rpc("confirm_image_purged", { p_path: p });
    } catch { /* 次回やり直す */ } finally { purgeRef.current = false; }
  }, [supabase]);
  useEffect(() => { void purgeImages(); }, [purgeImages]);

  // 送受信の状態はコントローラーが持つ（lib/room-controller.ts）。画面は表示するだけ。
  const ctl = useMemo(
    () =>
      new RoomController<Msg>({
        initial: props.initial,
        newId: () => crypto.randomUUID(),
        wait: (n) => new Promise((r) => setTimeout(r, 400 * n)),
        onChange: () => force((n) => n + 1),
        rpcSend: async (cmid, out: Outgoing) => {
          const { data, error } = out.kind === "image"
            ? await supabase.rpc("send_image", { p_room_id: room.id, p_client_message_id: cmid, p_path: out.imagePath, p_reply_to_id: out.replyToId ?? null })
            : out.kind === "stamp"
            ? await supabase.rpc("send_stamp", { p_room_id: room.id, p_client_message_id: cmid, p_stamp: out.body, p_reply_to_id: out.replyToId ?? null })
            : await supabase.rpc("send_message", { p_room_id: room.id, p_client_message_id: cmid, p_body: out.body, p_reply_to_id: out.replyToId ?? null });
          if (error?.code === "42501") void verifyAccess(); // 権限がない（無効化など）: 画面を閉じる判断へ
          if (error || !data) throw error ?? new Error("empty");
          // 本文（作業票 #17）: 部屋が「全部の投稿」なら合図なしでも AI に届くので、本文を送るたびに届ける処理を起こす。
          // 結果は待たない・失敗しても送信には影響しない（届けるかどうか・まとめ方・上限は DB が決める）。
          if (out.kind === "text") kickDispatch();
          return data as Msg;
        },
        fetchAfter: async (after) => {
          const out: Msg[] = [];
          let cursor = after;
          for (;;) {
            const { data, error } = await supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).gt("seq", cursor).order("seq", { ascending: true }).limit(200);
            if (error) throw error;
            out.push(...(data as Msg[]));
            if (!data || data.length < 200) return out;
            cursor = data[data.length - 1].seq;
          }
        },
        // 取消は既存の行の変更なので、窓の先頭以降の「取消済みの行」を取り直して反映する
        fetchRetracted: async (from) => {
          const out: Msg[] = [];
          let cursor = from - 1;
          for (;;) { // 500件ごとに続きも取る（取消が多くても、保持範囲の取消をすべて反映する）
            const { data, error } = await supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).gt("seq", cursor).not("deleted_at", "is", null).order("seq", { ascending: true }).limit(500);
            if (error) throw error;
            out.push(...((data ?? []) as Msg[]));
            if (!data || data.length < 500) return out;
            cursor = data[data.length - 1].seq;
          }
        },
        fetchRange: async (from, before) => {
          const { data, error } = await supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).gte("seq", from).lt("seq", before).order("seq", { ascending: true }).limit(1000);
          if (error) throw error;
          return (data ?? []) as Msg[];
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [supabase, room.id, verifyAccess],
  );
  const snap = ctl.snapshot();
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);
  const nameOf = useCallback((id: string) => byId.get(id)?.display_name, [byId]); // 既読の読み上げに使う表示名

  // 受信: 自分宛ての非公開Broadcast（member:<自分のID>。本文なし）は「取り直しの合図」。表示は常にDBから取った行だけ。
  // 通知はサーバーが送信の瞬間に「有効なメンバー」だけの宛先へ送る。無効化されると、この購読には何も届かなくなる（§12.7）。
  useEffect(() => {
    let channel: RealtimeChannel | null = null;
    let cancelled = false;
    (async () => {
      await supabase.realtime.setAuth();
      if (cancelled) return;
      channel = supabase
        .channel(`member:${meId}`, { config: { private: true } })
        .on("broadcast", { event: "message_created" }, ({ payload }) => {
          const p = payload as { seq?: unknown; room_id?: unknown };
          if (p.room_id !== room.id) { refreshRoomsSoon(); return; } // ほかの部屋: 一覧の未読を取り直す
          refreshRoomsSoon(); // 今の部屋でも: 話した部屋を一覧の上へ
          void ctl.notify(Number(p.seq));
        })
        // 取消: 本文のない合図。取消済みの行を取り直す（取消した本文は、取り直した行には含まれない）
        .on("broadcast", { event: "message_changed" }, ({ payload }) => {
          if ((payload as { room_id?: unknown }).room_id !== room.id) return;
          void ctl.refreshRetracted();
          void refreshExtra();
        })
        // 既読: 相手が読んだ位置。値は検査してから反映する
        .on("broadcast", { event: "read_updated" }, ({ payload }) => {
          const p = payload as { room_id?: unknown; participant_id?: unknown; last_read_seq?: unknown };
          if (p.room_id !== room.id || typeof p.participant_id !== "string" || typeof p.last_read_seq !== "number") return;
          const row: ReadRow = { participant_id: p.participant_id, last_read_seq: p.last_read_seq };
          setReads((rs) => mergeReads(rs, [row]));
          // AI が読んだ・返信した（返信でも AI の既読が進む）: 待っていた続きの依頼があれば届ける（作業票 #17）
          if (agentKeysRef.current.has(p.participant_id)) kickDispatch();
        })
        // アイコン: 誰かが変えた・戻した（本文なし）。一覧を取り直す
        .on("broadcast", { event: "avatar_changed" }, ({ payload }) => {
          if ((payload as { room_id?: unknown }).room_id !== room.id) return;
          void fetchAvatars();
        })
        // 黒板: 誰かが貼った・済んだにした・はがした（本文なし）。取り直す
        .on("broadcast", { event: "board_changed" }, ({ payload }) => {
          if ((payload as { room_id?: unknown }).room_id !== room.id) return;
          void fetchBoard();
        })
        // 部屋: 作られた・名前が変わった（本文なし）。一覧を取り直す
        .on("broadcast", { event: "rooms_changed" }, () => { refreshRoomsSoon(); })
        .subscribe((status) => {
          if (status === "SUBSCRIBED") { refreshRoomsSoon(); void verifyAccess(); void ctl.sync(); void fetchReads(); void refreshExtra(); setReadTick((t) => t + 1); setImgTick((t) => t + 1); } // 初回接続・再接続のたびに確認して取り直す
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") { ctl.setSyncError(true); void verifyAccess(); }
        });
    })();
    const wake = () => {
      const v = document.visibilityState === "visible";
      setVisible(v);
      // 裏から戻ったときは、その時点の自分の既読位置を「未読の基準」にする（離れている間に届いた分に区切りが出る）
      if (!v) setReadBase(sentReadRef.current);
      if (v) { refreshRoomsSoon(); void verifyAccess(); void ctl.sync(); void fetchReads(); void refreshExtra(); setReadTick((t) => t + 1); setImgTick((t) => t + 1); }
    };
    const timer = setInterval(() => { if (document.visibilityState === "visible") void verifyAccess(); }, ACCESS_CHECK_MS);
    // 上限で待っている依頼は、時間がたてば届けられる。画面が見えている間だけ、ときどき起こす（作業票 #17。閉じている間は PR B）
    const dispatchTimer = setInterval(() => { if (document.visibilityState === "visible" && agentKeysRef.current.size > 0) kickDispatch(); }, DISPATCH_POLL_MS);
    if (agentKeysRef.current.size > 0) kickDispatch();
    const { data: sub } = supabase.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") void lock(); });
    const online = () => { if (document.visibilityState === "visible") { void verifyAccess(); void ctl.sync(); void fetchReads(); void refreshExtra(); setReadTick((t) => t + 1); setImgTick((t) => t + 1); } };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", online);
    window.addEventListener("pageshow", online);
    return () => {
      cancelled = true;
      clearInterval(timer);
      clearInterval(dispatchTimer);
      sub.subscription.unsubscribe();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", online);
      window.removeEventListener("pageshow", online);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, room.id, meId, ctl, verifyAccess, lock, fetchReads, fetchAvatars, fetchBoard, refreshExtra, kickDispatch, refreshRoomsSoon]);

  // 通知を押したとき、もう開いている画面は Service Worker から「この部屋を開いて」と頼まれる（public/sw.js）
  useEffect(() => {
    const sw = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (!sw) return;
    const on = (e: MessageEvent) => {
      const d = e.data as { type?: unknown; url?: unknown } | null;
      if (!d || d.type !== "open" || typeof d.url !== "string" || !d.url.startsWith("/") || d.url.startsWith("//")) return;
      const want = new URL(d.url, location.origin);
      if (want.searchParams.get("room") === room.id) return;
      location.assign(want.pathname + want.search);
    };
    sw.addEventListener("message", on);
    return () => sw.removeEventListener("message", on);
  }, [room.id]);

  // キーボードで送信欄が隠れないよう、見えている高さに合わせる（iOSはvisualViewportだけが縮む）。
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => {
      document.documentElement.style.setProperty("--vh", `${vv.height}px`);
      window.scrollTo(0, 0);
      if (stickRef.current) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => { vv.removeEventListener("resize", fit); vv.removeEventListener("scroll", fit); document.documentElement.style.removeProperty("--vh"); };
  }, []);

  const shown = snap.visible;
  const livePending = snap.pending;

  // 末尾にいるか（既読を送る条件）と、末尾付近にいる間だけの自動追従
  const measure = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickRef.current = near;
    setAtBottom(near);
  }, []);

  // 最新の投稿から開く。ただし「まだ読んでいない投稿」があれば、その手前（「ここから未読」）へ移る。
  const firstUnread = firstUnreadSeq(shown, meId, readBase);
  const positionedRef = useRef(false);
  useEffect(() => {
    if (stickRef.current && positionedRef.current) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [shown.length, livePending.length]);
  useEffect(() => {
    if (positionedRef.current) return;
    positionedRef.current = true;
    const el = logRef.current;
    if (!el) return;
    const d = el.querySelector<HTMLElement>('[data-testid="unread-divider"]');
    if (d) {
      stickRef.current = false;
      el.scrollTop = Math.max(0, d.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 8);
    } else {
      el.scrollTo({ top: el.scrollHeight });
    }
    measure();
  }, [measure]);

  // 既読: 画面が見えていて、末尾まで来ていて、確認できた連続位置が新しいときだけ送る（抜けの先は読んだことにしない）
  useEffect(() => {
    if (locked) return;
    const target = readTarget({ visible, atBottom, lastContiguous: snap.lastContiguous, sent: sentReadRef.current });
    if (target === null) return;
    const prev = sentReadRef.current;
    sentReadRef.current = target;
    void supabase.rpc("mark_read", { p_room_id: room.id, p_seq: target }).then(({ error }) => {
      if (error) {
        sentReadRef.current = Math.min(sentReadRef.current, prev);
        if (error.code === "42501") void verifyAccess();
        else setTimeout(() => setReadTick((t) => t + 1), 3000); // 通信エラーなどは少し待ってやり直す
      }
    });
  }, [visible, atBottom, snap.lastContiguous, locked, supabase, room.id, verifyAccess, readTick]);

  // 引用元が、いま読み込んでいる範囲の外にあるときは、その行だけ取りに行く（RLS付き）
  const loadedById = useMemo(() => new Map(shown.map((m) => [m.id, m])), [shown]);
  useEffect(() => {
    const want = new Set<string>();
    for (const m of shown) if (m.reply_to_id && !loadedById.has(m.reply_to_id) && !extra[m.reply_to_id]) want.add(m.reply_to_id);
    for (const p of livePending) { const id = p.out.replyToId; if (id && !loadedById.has(id) && !extra[id]) want.add(id); }
    if (want.size === 0) return;
    let off = false;
    const done = trackInflight(inflightRef.current, want, {}); // 取得ごとの目印。古い取得の完了で、新しい取得の記録を消さない
    void supabase.from("messages").select(MSG_COLS).eq("room_id", room.id).in("id", [...want]).then(({ data }) => {
      done();
      if (off || !data) return;
      setExtra((e) => mergeQuoteCache(e, data as Msg[]));
    }, done);
    return () => { off = true; done(); };
  }, [shown, livePending, loadedById, extra, supabase, room.id]);
  extraIdsRef.current = Object.keys(extra);
  const lookup = (id: string): Msg | undefined => pickQuoteSource(loadedById.get(id), extra[id]);
  // 返信しようとしている投稿が、相手に取り消されたら、返信バーを閉じる（取消前の本文を残さない）
  const replyLive = replyTo ? lookup(replyTo.id) : undefined;
  const replyGone = !!replyLive?.deleted_at;
  useEffect(() => { if (replyGone) { setReplyTo(null); flashNotice("返信しようとしていた投稿は取り消されました"); } }, [replyGone, flashNotice]);

  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (text === "" && taRef.current) taRef.current.style.height = "auto"; }, [text]);

  const state = validateBody(text);
  const canSend = state === "ok";
  const submit = () => {
    if (!canSend) return;
    const body = text;
    const out: Outgoing = { kind: "text", body, replyToId: replyTo?.id ?? null };
    setText(""); setReplyTo(null); setStampOpen(false);
    stickRef.current = true;
    void ctl.send(out);
  };
  const sendStamp = (key: string) => {
    const out: Outgoing = { kind: "stamp", body: key, replyToId: replyTo?.id ?? null };
    setReplyTo(null); setStampOpen(false);
    stickRef.current = true;
    void ctl.send(out);
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const pickImage = async (file: File | undefined) => {
    if (!file) return;
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const chk = checkImage(file.size, head);
    if (!chk.ok) { flashNotice(IMAGE_ERROR_TEXT[chk.reason]); return; }
    setUploading(true);
    try {
      const path = imagePath(room.id, meId, crypto.randomUUID(), chk.ext);
      const { error } = await uploadImageNoStore(supabase.storage.from(IMAGE_BUCKET), path, await file.arrayBuffer(), chk.mime); // 申告ではなく中身で判定した種類で送る。キャッシュさせない（lib/image.ts）
      if (error) { flashNotice("写真を送れませんでした。通信を確かめてもう一度お試しください"); return; }
      const out: Outgoing = { kind: "image", body: "", imagePath: path, replyToId: replyTo?.id ?? null };
      setReplyTo(null); setStampOpen(false);
      stickRef.current = true;
      void ctl.send(out);
    } finally { setUploading(false); if (fileRef.current) fileRef.current.value = ""; }
  };
  const startReply = (m: Msg) => { setReplyTo(m); setSelectedId(null); setConfirmId(null); setStampOpen(false); taRef.current?.focus(); };

  const retract = async (m: Msg) => {
    setConfirmId(null); setSelectedId(null);
    const { data, error } = await supabase.rpc("retract_message", { p_room_id: room.id, p_message_id: m.id });
    if (error || !data) {
      if (error?.code === "42501") void verifyAccess();
      flashNotice(/24 hours/.test(error?.message ?? "") ? "送信から24時間をすぎたので、取り消せません" : "取り消せませんでした。通信を確かめてもう一度お試しください");
      return;
    }
    ctl.applyRetracted(data as Msg);
    if (replyTo?.id === m.id) setReplyTo(null);
    if (m.kind === "image") void purgeImages();
  };

  // 引用を押すと元の投稿へ移る。読み込み範囲より古ければ、その分を取り込んでから移る。
  const jumpTo = async (id: string) => {
    let el = logRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(id)}"]`);
    if (!el) {
      const src = lookup(id);
      if (!src || !(await ctl.loadFrom(src.seq))) { flashNotice("元の投稿を読み込めませんでした"); return; }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      el = logRef.current?.querySelector<HTMLElement>(`[data-mid="${CSS.escape(id)}"]`);
    }
    if (!el) { flashNotice("元の投稿を読み込めませんでした"); return; }
    stickRef.current = false;
    el.scrollIntoView({ block: "center" });
    setFlashId(id);
    setTimeout(() => setFlashId((f) => (f === id ? null : f)), 1400);
    measure();
  };

  if (locked) {
    return (
      <main className="login">
        <div role="alert" data-testid="locked">
          <h1>みんなのお部屋</h1>
          <p className="notice">このお部屋は、いまご利用いただけません。表示していた内容は閉じました。</p>
          <a href="/login">ログイン画面へ</a>
        </div>
      </main>
    );
  }


  const now = Date.now();
  const quoteView = (id: string | null | undefined) => {
    if (!id) return null;
    const src = lookup(id);
    const who = src ? byId.get(src.sender_id)?.display_name ?? "不明" : "";
    return (
      <button type="button" className="quote" data-testid="quote" onClick={(e) => { e.stopPropagation(); void jumpTo(id); }} aria-label="元の投稿へ移動">
        {who && <b>{who}</b>}
        <span>{quotePreview(src)}</span>
      </button>
    );
  };
  const content = (m: { kind: string; body: string; deleted_at?: string | null; image_path?: string | null }, replyId: string | null | undefined) => {
    if (m.kind === "image" && !m.deleted_at && m.image_path) {
      return (
        <>
          {quoteView(replyId)}
          <ChatImage path={m.image_path} download={downloadImage} tick={imgTick} />
        </>
      );
    }
    if (m.deleted_at) return <div className="bubble retracted" data-testid="retracted">{RETRACTED_TEXT}</div>;
    if (m.kind === "stamp") {
      const st = stampOf(m.body);
      return (
        <>
          {quoteView(replyId)}
          <div className="stamp" data-testid="stamp" role="img" aria-label={st?.label ?? "スタンプ"}>{st?.emoji ?? "❔"}</div>
        </>
      );
    }
    return (
      <div className="bubble">
        {quoteView(replyId)}
        {m.body}
      </div>
    );
  };

  const pinnedFrom = new Set((boardRows ?? []).map((n) => n.source_message_id).filter(Boolean));
  let lastDay = "";
  const items = shown.map((m) => ({ key: m.id, m }));

  return (
    <div className={`chat${boardRows && boardWide ? " with-board" : ""}${roomRows && boardWide ? " with-rooms" : ""}`}>
      <header className="chat-head">
        {roomRows && !boardWide && (() => {
          const badge = unreadLabel(otherUnread(roomRows, room.id));
          return (
            <button type="button" className="rooms-toggle" data-testid="rooms-toggle" aria-expanded={roomsOpen} aria-label={`お部屋の一覧${badge ? `（ほかのお部屋に未読 ${badge}）` : ""}`}
              onClick={() => { setRoomsOpen((v) => !v); setRoomForm(null); }}>
              ☰{badge && <span className="badge" data-testid="rooms-unread">{badge}</span>}
            </button>
          );
        })()}
        <h1>{roomRows ? roomTitle(roomRows, room.id, roomName) : roomName}</h1>
        <PushToggle supabase={supabase} />
        {/* ログアウトの前に、この端末の通知の登録を消す（DB の自分の分・ブラウザの購読・Service Worker） */}
        <form action={async () => { await forgetPushDevice(supabase).catch(() => {}); await props.signOutAction(); }}><button className="link" type="submit">ログアウト</button></form>
      </header>
      {/* 狭い画面: 左からすべり出る一覧（実輝さん 12-22「Slide Over みたいな」）。後ろを押すか ✕ / Esc で閉じる */}
      {roomRows && !boardWide && (
        <div className={`rooms-backdrop${roomsOpen ? " open" : ""}`} data-testid="rooms-backdrop" aria-hidden="true" onClick={() => { setRoomsOpen(false); setRoomForm(null); }} />
      )}
      {roomRows && (
        <nav className={`rooms${boardWide ? " side" : ` drawer${roomsOpen ? " open" : ""}`}`} data-testid="rooms" aria-label="お部屋" inert={!boardWide && !roomsOpen}>
          {boardWide ? <div className="rooms-title">お部屋</div> : (
            <div className="rooms-head">
              <span className="rooms-title">お部屋</span>
              <button type="button" className="rooms-close" data-testid="rooms-close" aria-label="お部屋の一覧を閉じる" onClick={() => { setRoomsOpen(false); setRoomForm(null); }}>✕</button>
            </div>
          )}
          <ul>
            {foldTree(roomRows, folded, room.id).map(({ room: r, depth, kids, folded: shut, hiddenUnread }) => {
              const cur = r.id === room.id;
              const u = unreadLabel((cur ? 0 : r.unread) + hiddenUnread);
              return (
                <li key={r.id} className={`${depth ? "sub" : ""}${kids ? " has-kids" : ""}`.trim() || undefined}>
                  {kids > 0 && (
                    <button type="button" className="room-fold" data-testid="room-fold" aria-expanded={!shut} aria-label={`「${r.name}」の小部屋を${shut ? "開く" : "しまう"}`} onClick={() => toggleFold(r.id)}>{shut ? "▸" : "▾"}</button>
                  )}
                  <button type="button" className={`room-item${cur ? " current" : ""}${depth ? " sub" : ""}`} data-testid="room-item" data-depth={depth} aria-current={cur ? "page" : undefined} onClick={() => openRoom(r.id)}>
                    {depth ? <span className="room-branch" aria-hidden="true">└</span> : null}
                    <span className="room-name">{cur ? roomName : r.name}</span>
                    {u && <span className="badge" data-testid="room-unread">{u}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
          {roomForm ? (() => {
            const chk = checkRoomName(roomForm.text);
            const isNew = roomForm.mode === "new";
            // 置き場所の候補: いちばん上の部屋。名前を変えるときは自分自身を除く。小部屋を持つ部屋は、いちばん上から動かせない
            const places = topRooms(roomRows).filter((r) => isNew || r.id !== room.id);
            const locked = !isNew && hasSubRooms(roomRows, room.id);
            return (
              <form className="room-form" data-testid="room-form" onSubmit={(e) => { e.preventDefault(); void (isNew ? createRoom(roomForm.text, roomForm.parent || null) : saveRoom(roomForm.text, roomForm.parent)); }}>
                <label>
                  <span>{isNew ? "新しいお部屋の名前" : "このお部屋の名前"} <small className={chk === "too_long" ? "over" : ""}>{[...cleanRoomName(roomForm.text)].length}/{ROOM_NAME_LEN}</small></span>
                  <input data-testid="room-name" autoFocus value={roomForm.text} placeholder="例: セルフケアアプリ" onChange={(e) => setRoomForm({ ...roomForm, text: e.target.value })} />
                </label>
                <label>
                  <span>置き場所</span>
                  <select data-testid="room-parent" value={roomForm.parent} disabled={locked} onChange={(e) => setRoomForm({ ...roomForm, parent: e.target.value })}>
                    <option value="">いちばん上（大きなお部屋）</option>
                    {places.map((r) => <option key={r.id} value={r.id}>「{r.name}」の中</option>)}
                  </select>
                </label>
                {locked && <p className="room-hint">中に小部屋があるので、いちばん上のままです</p>}
                {isNew && <p className="room-hint">今のお部屋の人（AI も）が、そのまま入ります</p>}
                <div className="room-form-btns">
                  <button type="button" onClick={() => setRoomForm(null)}>やめる</button>
                  <button type="submit" className="btn" data-testid="room-submit" disabled={chk !== "ok" || roomBusy}>{isNew ? "作る" : "変える"}</button>
                </div>
              </form>
            );
          })() : (
            <div className="rooms-btns">
              <button type="button" data-testid="room-new" onClick={() => {
                // 置き場所の初め: 小部屋にいるならその親の中、ほかはいちばん上
                const cur = roomRows.find((r) => r.id === room.id);
                setRoomForm({ mode: "new", text: "", parent: cur?.parent_id ?? "" });
              }}>＋ 新しいお部屋</button>
              <button type="button" className="quiet" data-testid="room-rename" onClick={() => setRoomForm({ mode: "rename", text: roomName, parent: roomRows.find((r) => r.id === room.id)?.parent_id ?? "" })}>名前・置き場所</button>
            </div>
          )}
        </nav>
      )}
      <div className="members" aria-label="メンバー">
        {people.filter((p) => !p.former).map((p) => {
          const inner = (
            <>
              <Avatar p={p} small url={urlOf(p.id)} />
              <span>{p.display_name}</span>
              {/* AI の status は DB の制約でいつも unconnected。つながり（room_agents）で決める */}
              {p.kind === "agent" && !agentKeys.has(p.id) && <small data-testid="unconnected">未接続</small>}
            </>
          );
          // 自分と AI は、押すとアイコンを変える操作が開く
          return canEditAvatar(p) ? (
            <button type="button" className="member" key={p.id} data-testid="member-edit" data-pid={p.id} aria-haspopup="true" aria-expanded={avatarMenu === p.id}
              aria-label={`${p.display_name}のアイコンを変える`} onClick={() => setAvatarMenu((m) => (m === p.id ? null : p.id))}>
              {inner}
            </button>
          ) : <div className="member" key={p.id}>{inner}</div>;
        })}
      </div>
      <input ref={avatarFileRef} type="file" hidden data-testid="avatar-input" accept="image/jpeg,image/png,image/webp" onChange={(e) => void pickAvatar(e.target.files?.[0])} />
      {avatarMenu && byId.get(avatarMenu) && (() => {
        const p = byId.get(avatarMenu)!;
        return (
          <div className="avatar-menu" role="group" data-testid="avatar-menu" aria-label={`${p.display_name}のアイコン`}>
            <span>{p.id === meId ? "自分のアイコン" : `${p.display_name}のアイコン`}</span>
            {/* ファイルを選ぶ画面は、押した操作の中で開く（iPhone の決まり） */}
            <button type="button" data-testid="avatar-pick" disabled={avatarBusy} onClick={() => { avatarTargetRef.current = p.id; setAvatarMenu(null); avatarFileRef.current?.click(); }}>写真を選ぶ</button>
            {avatarOf.has(p.id) && <button type="button" data-testid="avatar-reset" disabled={avatarBusy} onClick={() => { setAvatarMenu(null); void resetAvatar(p.id); }}>頭文字に戻す</button>}
            <button type="button" onClick={() => setAvatarMenu(null)}>やめる</button>
          </div>
        );
      })()}
      {avatarBusy && <div className="toast" role="status" data-testid="avatar-busy">アイコンを変えています…</div>}
      {/* 広い画面: 参加者の下を、黒板（左）と会話（右）に分ける（実輝さん 12-22）。狭い画面では、この2つの箱は無いのと同じ（display: contents） */}
      <div className="room-body">
      {boardRows && (() => {
        const { open, done } = splitBoard(boardRows);
        const shown = boardWide || boardOpen;
        return (
          <section className={`board${shown ? " open" : ""}${boardWide ? " side" : ""}`} data-testid="board" aria-label="黒板">
            {boardWide
              ? <div className="board-bar"><b>📌 黒板{open.length > 0 ? `（${open.length}）` : ""}</b></div>
              : <button type="button" className="board-bar" data-testid="board-toggle" aria-expanded={boardOpen} onClick={() => { setBoardOpen((v) => !v); setBoardSel(null); }}>
                  <b>📌 黒板{open.length > 0 ? `（${open.length}）` : ""}</b>
                  {!boardOpen && <span className="board-peek">{open.length ? open[open.length - 1].body : "決まったことを貼っておけます"}</span>}
                  <span className="board-caret" aria-hidden>{boardOpen ? "▲" : "▼"}</span>
                </button>}
            {shown && (
              <div className="board-body">
                {open.length === 0 && <p className="board-empty">まだ何も貼っていません。投稿を押して「黒板に貼る」か、「＋ 書く」から貼れます。</p>}
                <ul>
                  {open.map((n) => (
                    <li key={n.id} data-testid="board-note">
                      <button type="button" className="board-note" aria-expanded={boardSel === n.id} onClick={() => setBoardSel((x) => (x === n.id ? null : n.id))}>
                        <span>{n.body}</span>
                        <small>{byId.get(n.created_by)?.display_name ?? "不明"}・{shortDay(n.created_at)}</small>
                      </button>
                      {boardSel === n.id && (
                        <div className="board-actions">
                          {n.source_message_id && <button type="button" data-testid="board-jump" onClick={() => { if (!boardWide) setBoardOpen(false); void jumpTo(n.source_message_id!); }}>元の投稿</button>}
                          <button type="button" data-testid="board-done" disabled={boardBusy} onClick={() => void boardCall("board_set_done", { p_note_id: n.id, p_done: true }, "「済んだ」にしました")}>済んだ</button>
                          <button type="button" className="danger" data-testid="board-remove" disabled={boardBusy} onClick={() => void boardCall("board_remove", { p_note_id: n.id }, "はがしました")}>はがす</button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {!boardDraft && <button type="button" className="board-add" data-testid="board-add" onClick={() => startPin("", null)}>＋ 書く</button>}
                {done.length > 0 && (
                  <details className="board-done-list">
                    <summary>済んだもの（{done.length}）</summary>
                    <ul>
                      {done.map((n) => (
                        <li key={n.id} data-testid="board-done-note">
                          <span>{n.body}</span>
                          <button type="button" disabled={boardBusy} onClick={() => void boardCall("board_set_done", { p_note_id: n.id, p_done: false }, "黒板に戻しました")}>戻す</button>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )}
          </section>
        );
      })()}
      <div className="room-main">
      {boardDraft && (() => {
        const chk = checkNote(boardDraft.text);
        return (
          <div className="board-editor" data-testid="board-editor" role="group" aria-label="黒板に貼る">
            <label>
              <span>📌 黒板に貼る <small className={chk === "too_long" ? "over" : ""}>{[...cleanNote(boardDraft.text)].length}/{BOARD_LEN}</small></span>
              <textarea data-testid="board-text" rows={2} value={boardDraft.text} placeholder="決まったこと（例: 最初の画面は2番でいく）" onChange={(e) => setBoardDraft({ ...boardDraft, text: e.target.value })} />
            </label>
            <div className="board-editor-btns">
              <button type="button" onClick={() => setBoardDraft(null)}>やめる</button>
              <button type="button" className="btn" data-testid="board-pin" disabled={boardBusy || chk !== "ok"} onClick={() => void pinDraft()}>貼る</button>
            </div>
          </div>
        );
      })()}
      {snap.syncError && (
        <div className="banner" role="alert">
          最新の内容を取得できていません。
          <button onClick={() => void ctl.sync()}>再読み込み</button>
        </div>
      )}
      {notice && <div className="toast" role="status" data-testid="toast">{notice}</div>}
      <div
        className="log"
        data-testid="chat-log"
        ref={logRef}
        onScroll={measure}
        onClick={() => { setSelectedId(null); setConfirmId(null); }}
      >
        {items.map(({ key, m }) => {
          const k = dayKeyJst(m.created_at);
          const sep = k !== lastDay ? (lastDay = k, <div className="day" key={`d${k}`}>{formatDayJst(m.created_at)}</div>) : null;
          const mine = m.sender_id === meId;
          const p = byId.get(m.sender_id);
          const selected = selectedId === m.id;
          const mayRetract = canRetract(m, meId, now);
          return (
            <div key={key}>
              {sep}
              {firstUnread === m.seq && <div className="unread-divider" data-testid="unread-divider" role="separator">ここから未読</div>}
              <div className={`row ${mine ? "me" : ""}${flashId === m.id ? " flash" : ""}`} data-mid={m.id} data-seq={m.seq}>
                {!mine && p && <Avatar p={p} url={urlOf(p.id)} />}
                <div className="bubble-wrap" onClick={(e) => { e.stopPropagation(); if (!m.deleted_at) { setSelectedId(selected ? null : m.id); setConfirmId(null); } }}>
                  {!mine && <span className="who">{p?.display_name ?? "不明"}</span>}
                  {content(m, m.reply_to_id)}
                  {/* AI の「📌 黒板に貼りますか？「…」」の提案。押すと下書きになる（貼るのは人） */}
                  {boardRows && p?.kind === "agent" && m.kind === "text" && !m.deleted_at && (() => {
                    const sug = suggestionIn(m.body);
                    if (!sug) return null;
                    return pinnedFrom.has(m.id)
                      ? <span className="pin-suggest done" data-testid="pin-suggest-done">📌 黒板に貼ってあります</span>
                      : <button type="button" className="pin-suggest" data-testid="pin-suggest" onClick={(e) => { e.stopPropagation(); startPin(sug, m.id); }}>📌 黒板に貼る</button>;
                  })()}
                  {roomRows && p?.kind === "agent" && m.kind === "text" && !m.deleted_at && (() => {
                    const sug = roomSuggestionIn(m.body);
                    if (!sug) return null;
                    const has = findRoomByName(roomRows, sug.name);
                    const label = sug.parent ? `${sug.parent} ＞ ${sug.name}` : sug.name;
                    return has
                      ? <button type="button" className="pin-suggest done" data-testid="room-suggest-open" onClick={(e) => { e.stopPropagation(); openRoom(has.id); }}>📁 「{has.name}」を開く</button>
                      : <button type="button" className="pin-suggest" data-testid="room-suggest" disabled={roomBusy} onClick={(e) => { e.stopPropagation(); void createRoom(sug.name, null, sug.parent); }}>📁 「{label}」のお部屋を作る</button>;
                  })()}
                  {selected && (
                    <div className="actions" data-testid="msg-actions" onClick={(e) => e.stopPropagation()}>
                      <button type="button" data-testid="act-reply" onClick={() => startReply(m)}>返信</button>
                      {boardRows && m.kind === "text" && <button type="button" data-testid="act-pin" onClick={() => startPin(draftFrom(m.body), m.id)}>黒板に貼る</button>}
                      {mine && mayRetract && confirmId !== m.id && <button type="button" data-testid="act-retract" onClick={() => setConfirmId(m.id)}>送信取消</button>}
                      {confirmId === m.id && (
                        <>
                          <span>取り消しますか？</span>
                          <button type="button" className="danger" data-testid="act-retract-confirm" onClick={() => void retract(m)}>取り消す</button>
                          <button type="button" onClick={() => setConfirmId(null)}>やめる</button>
                        </>
                      )}
                    </div>
                  )}
                </div>
                <span className="meta">
                  {(() => {
                    const mark = readMark(m, meId, reads, agentKeys, nameOf);
                    // 見た目は「既読」の2文字と色。読み上げは誰が読んだか（色だけに頼らない）。自分の投稿に限らず、どの投稿にも出す
                    return mark && <span className={`read ${mark.kind}`} data-testid="read-mark" data-read={mark.kind} role="img" aria-label={mark.label} title={mark.label}>既読<br /></span>;
                  })()}
                  {formatTimeJst(m.created_at)}
                </span>
              </div>
            </div>
          );
        })}
        {livePending.map((p) => (
          <div className="row me" key={p.cmid}>
            <div className="bubble-wrap">{content({ kind: p.out.kind, body: p.out.body, image_path: p.out.imagePath }, p.out.replyToId)}</div>
            <span className="meta">
              {p.status === "sending" ? "送信中…" : p.status === "sent" ? "送信済み・同期待ち" : (
                <><span className="fail">送信失敗</span> <button onClick={() => void ctl.retry(p.cmid)}>再試行</button></>
              )}
            </span>
          </div>
        ))}
      </div>
      {!atBottom && (
        <button type="button" className="to-bottom" data-testid="to-bottom" onClick={() => { stickRef.current = true; logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: "smooth" }); }}>
          ↓ 最新へ
        </button>
      )}
      {state === "too_long" && <div className="count over" role="status">{[...text].length}/{MAX_BODY}</div>}
      {replyTo && (
        <div className="reply-bar" data-testid="reply-bar">
          <div>
            <b>{byId.get(replyTo.sender_id)?.display_name ?? "不明"}</b>に返信
            <span>{quotePreview(replyLive ?? replyTo)}</span>
          </div>
          <button type="button" aria-label="返信をやめる" data-testid="reply-cancel" onClick={() => setReplyTo(null)}>✕</button>
        </div>
      )}
      {stampOpen && (
        <div className="stamp-panel" data-testid="stamp-panel" role="group" aria-label="スタンプ">
          {STAMPS.map((s) => (
            <button type="button" key={s.key} data-testid={`stamp-${s.key}`} aria-label={s.label} onClick={() => sendStamp(s.key)}>
              <span>{s.emoji}</span><small>{s.label}</small>
            </button>
          ))}
        </div>
      )}
      <div className="composer">
        <input ref={fileRef} type="file" hidden data-testid="image-input" accept="image/jpeg,image/png,image/webp" onChange={(e) => void pickImage(e.target.files?.[0])} />
        <button type="button" className="icon-btn" data-testid="image-btn" aria-label="写真を送る" disabled={uploading} onClick={() => fileRef.current?.click()}>📷</button>
        <button type="button" className="icon-btn" data-testid="stamp-btn" aria-label="スタンプ" aria-expanded={stampOpen} onClick={() => setStampOpen((v) => !v)}>🙂</button>
        <textarea
          ref={taRef}
          value={text}
          rows={1}
          placeholder="メッセージ"
          aria-label="メッセージ"
          enterKeyHint="enter"
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = "auto";
            // 高さは文字の高さ＋ふちの太さ（クレヨンのふちは上下10pxずつ。ふちを足さないと打った瞬間に潰れる）
            const edge = e.target.offsetHeight - e.target.clientHeight;
            e.target.style.height = `${Math.min(e.target.scrollHeight, 132) + edge}px`;
          }}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}
        />
        <button className="btn" onClick={submit} disabled={!canSend}>送信</button>
      </div>
      </div>
      </div>
    </div>
  );
}
