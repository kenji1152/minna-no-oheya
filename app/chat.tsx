"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createBrowserSupabase } from "@/lib/supabase/browser";
import { applyRows, createSyncState, hasGap, noteNotification, resync, visibleRows, type SyncState } from "@/lib/sync";
import { dayKeyJst, formatDayJst, formatTimeJst, MAX_BODY, validateBody } from "@/lib/format";

export type Person = { id: string; kind: "human" | "agent"; display_name: string; avatar_key: string; status: string };
export type Msg = { id: string; seq: number; sender_id: string; body: string; created_at: string; client_message_id: string };
type Pending = { cmid: string; body: string; status: "sending" | "failed" };

const COLS = "id, seq, sender_id, body, created_at, client_message_id";
const PALETTE = ["#d9822b", "#4a7fb5", "#8a5fb0", "#3f7f5f", "#b5503f", "#6b7b8c"];
const colorOf = (key: string) => PALETTE[[...key].reduce((a, c) => a + c.charCodeAt(0), 0) % PALETTE.length];

function Avatar({ p, small }: { p: Person; small?: boolean }) {
  return (
    <div className={`avatar${small ? " sm" : ""}`} style={{ background: colorOf(p.avatar_key) }} aria-hidden>
      {[...p.display_name][0]}
    </div>
  );
}

export function Chat(props: {
  room: { id: string; name: string };
  meId: string;
  people: Person[];
  initial: Msg[];
  signOutAction: () => Promise<void>;
}) {
  const { room, meId, people } = props;
  const supabase = useMemo(() => createBrowserSupabase(), []);
  const [sync, setSync] = useState<SyncState<Msg>>(() => applyRows(createSyncState<Msg>(), props.initial, { windowStart: true }));
  const syncRef = useRef(sync);
  const [pending, setPending] = useState<Pending[]>([]);
  const [text, setText] = useState("");
  const [syncError, setSyncError] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const running = useRef(false);
  const rerun = useRef(false);

  const commit = useCallback((next: SyncState<Msg>) => { syncRef.current = next; setSync(next); }, []);
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);

  // DBから「最後に連続して確認できた位置」より後を取り直す（§11.2）。同時に1本だけ走らせ、走行中の要求は後で1回だけ再実行。
  const doSync = useCallback(async () => {
    if (running.current) { rerun.current = true; return; }
    running.current = true;
    try {
      do {
        rerun.current = false;
        const fetchAfter = async (after: number) => {
          const out: Msg[] = [];
          let cursor = after;
          for (;;) {
            const { data, error } = await supabase.from("messages").select(COLS).eq("room_id", room.id).gt("seq", cursor).order("seq", { ascending: true }).limit(200);
            if (error) throw error;
            out.push(...(data as Msg[]));
            if (!data || data.length < 200) return out;
            cursor = data[data.length - 1].seq;
          }
        };
        const res = await resync(syncRef.current, fetchAfter, { maxAttempts: 4, wait: (n) => new Promise((r) => setTimeout(r, 400 * n)) });
        commit(res.state);
        setSyncError(!res.ok);
      } while (rerun.current);
    } finally { running.current = false; }
  }, [supabase, room.id, commit]);

  // 受信: 非公開Broadcast（本文なし）は「取り直しの合図」。表示は常にDBから取った行だけ。
  useEffect(() => {
    let channel: RealtimeChannel | null = null;
    let cancelled = false;
    (async () => {
      await supabase.realtime.setAuth();
      if (cancelled) return;
      channel = supabase
        .channel(`room:${room.id}`, { config: { private: true } })
        .on("broadcast", { event: "message_created" }, ({ payload }) => {
          const seq = Number((payload as { seq?: unknown }).seq);
          if (Number.isInteger(seq)) commit(noteNotification(syncRef.current, seq));
          void doSync();
        })
        .subscribe((status) => {
          if (status === "SUBSCRIBED") void doSync(); // 初回接続・再接続のたびに取り直す
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") setSyncError(true);
        });
    })();
    const wake = () => { if (document.visibilityState === "visible") void doSync(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", wake);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("pageshow", wake);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, room.id, doSync, commit]);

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

  const shown = visibleRows(sync);
  const shownIds = useMemo(() => new Set(shown.map((m) => m.client_message_id)), [shown]);
  const livePending = pending.filter((p) => !shownIds.has(p.cmid)); // DBの行が見えたら仮表示は消す

  // 最新の投稿から開く。末尾付近にいる間だけ自動で追従する。
  useEffect(() => {
    if (stickRef.current) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [shown.length, livePending.length]);

  const deliver = useCallback(async (cmid: string, body: string) => {
    setPending((p) => p.map((x) => (x.cmid === cmid ? { ...x, status: "sending" } : x)));
    // 再送は必ず同じclient_message_id。サーバーが重複を1件に畳む（§11.1）。
    const { data, error } = await supabase.rpc("send_message", { p_room_id: room.id, p_client_message_id: cmid, p_body: body });
    if (error || !data) {
      setPending((p) => p.map((x) => (x.cmid === cmid ? { ...x, status: "failed" } : x)));
      return;
    }
    commit(applyRows(syncRef.current, [data as Msg]));
    setPending((p) => p.filter((x) => x.cmid !== cmid));
    if (hasGap(syncRef.current) || syncRef.current.lastContiguous < (data as Msg).seq) void doSync();
  }, [supabase, room.id, commit, doSync]);

  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (text === "" && taRef.current) taRef.current.style.height = "auto"; }, [text]);

  const state = validateBody(text);
  const canSend = state === "ok";
  const submit = () => {
    if (!canSend) return;
    const cmid = crypto.randomUUID();
    const body = text;
    setPending((p) => [...p, { cmid, body, status: "sending" }]);
    setText("");
    stickRef.current = true;
    void deliver(cmid, body);
  };

  let lastDay = "";
  const items = [
    ...shown.map((m) => ({ key: m.id, at: m.created_at, m, pend: null as Pending | null })),
  ];

  return (
    <div className="chat">
      <header className="chat-head">
        <h1>{room.name}</h1>
        <form action={props.signOutAction}><button className="link" type="submit">ログアウト</button></form>
      </header>
      <div className="members" aria-label="メンバー">
        {people.map((p) => (
          <div className="member" key={p.id}>
            <Avatar p={p} small />
            <span>{p.display_name}</span>
            {p.kind === "agent" && p.status === "unconnected" && <small>未接続</small>}
          </div>
        ))}
      </div>
      {syncError && (
        <div className="banner" role="alert">
          最新の内容を取得できていません。
          <button onClick={() => void doSync()}>再読み込み</button>
        </div>
      )}
      <div
        className="log"
        ref={logRef}
        onScroll={(e) => { const el = e.currentTarget; stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
      >
        {items.map(({ key, m }) => {
          const k = dayKeyJst(m.created_at);
          const sep = k !== lastDay ? (lastDay = k, <div className="day" key={`d${k}`}>{formatDayJst(m.created_at)}</div>) : null;
          const mine = m.sender_id === meId;
          const p = byId.get(m.sender_id);
          return (
            <div key={key}>
              {sep}
              <div className={`row ${mine ? "me" : ""}`}>
                {!mine && p && <Avatar p={p} />}
                <div className="bubble-wrap">
                  {!mine && <span className="who">{p?.display_name ?? "不明"}</span>}
                  <div className="bubble">{m.body}</div>
                </div>
                <span className="meta">{formatTimeJst(m.created_at)}</span>
              </div>
            </div>
          );
        })}
        {livePending.map((p) => (
          <div className="row me" key={p.cmid}>
            <div className="bubble-wrap"><div className="bubble">{p.body}</div></div>
            <span className="meta">
              {p.status === "sending" ? "送信中…" : (
                <><span className="fail">送信失敗</span> <button onClick={() => void deliver(p.cmid, p.body)}>再試行</button></>
              )}
            </span>
          </div>
        ))}
      </div>
      {state === "too_long" && <div className="count over" role="status">{[...text].length}/{MAX_BODY}</div>}
      <div className="composer">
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
            e.target.style.height = `${Math.min(e.target.scrollHeight, 132)}px`;
          }}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); } }}
        />
        <button className="btn" onClick={submit} disabled={!canSend}>送信</button>
      </div>
    </div>
  );
}
