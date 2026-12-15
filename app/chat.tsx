"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createBrowserSupabase } from "@/lib/supabase/browser";
import { RoomController } from "@/lib/room-controller";
import { dayKeyJst, formatDayJst, formatTimeJst, MAX_BODY, validateBody } from "@/lib/format";

export type Person = { id: string; kind: "human" | "agent"; display_name: string; avatar_key: string; status: string; former?: boolean };
export type Msg = { id: string; seq: number; sender_id: string; body: string; created_at: string; client_message_id: string };

const COLS = "id, seq, sender_id, body, created_at, client_message_id";
// 開いたままの画面が「権限を失ったこと」に気づくまでの上限の目安（表示中のみ。復帰・送信失敗・認証切れでは即時に確認する）。docs/design.md §12.7
export const ACCESS_CHECK_MS = 10_000;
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
  const [, force] = useState(0);
  const logRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [text, setText] = useState("");
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);

  // 権限を失った（無効化・退会・取り消し・認証切れ）ときは、表示中の内容を閉じて購読をやめ、この端末のログインも外す。
  // ※ 端末にすでに表示された内容を遠隔で消せるとは約束しない。ここで閉じるのは、この画面が持っている表示と購読だけ。
  const lock = useCallback(async () => {
    if (lockedRef.current) return;
    lockedRef.current = true;
    setLocked(true);
    await supabase.removeAllChannels();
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

  // 送受信の状態はコントローラーが持つ（lib/room-controller.ts）。画面は表示するだけ。
  const ctl = useMemo(
    () =>
      new RoomController<Msg>({
        initial: props.initial,
        newId: () => crypto.randomUUID(),
        wait: (n) => new Promise((r) => setTimeout(r, 400 * n)),
        onChange: () => force((n) => n + 1),
        rpcSend: async (cmid, body) => {
          const { data, error } = await supabase.rpc("send_message", { p_room_id: room.id, p_client_message_id: cmid, p_body: body });
          if (error?.code === "42501") void verifyAccess(); // 権限がない（無効化など）: 画面を閉じる判断へ
          if (error || !data) throw error ?? new Error("empty");
          return data as Msg;
        },
        fetchAfter: async (after) => {
          const out: Msg[] = [];
          let cursor = after;
          for (;;) {
            const { data, error } = await supabase.from("messages").select(COLS).eq("room_id", room.id).gt("seq", cursor).order("seq", { ascending: true }).limit(200);
            if (error) throw error;
            out.push(...(data as Msg[]));
            if (!data || data.length < 200) return out;
            cursor = data[data.length - 1].seq;
          }
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [supabase, room.id, verifyAccess],
  );
  const snap = ctl.snapshot();
  const byId = useMemo(() => new Map(people.map((p) => [p.id, p])), [people]);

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
          if (p.room_id !== room.id) return;
          void ctl.notify(Number(p.seq));
        })
        .subscribe((status) => {
          if (status === "SUBSCRIBED") { void verifyAccess(); void ctl.sync(); } // 初回接続・再接続のたびに確認して取り直す
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") { ctl.setSyncError(true); void verifyAccess(); }
        });
    })();
    const wake = () => { if (document.visibilityState === "visible") { void verifyAccess(); void ctl.sync(); } };
    const timer = setInterval(() => { if (document.visibilityState === "visible") void verifyAccess(); }, ACCESS_CHECK_MS);
    const { data: sub } = supabase.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") void lock(); });
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", wake);
    return () => {
      cancelled = true;
      clearInterval(timer);
      sub.subscription.unsubscribe();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("pageshow", wake);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, room.id, meId, ctl, verifyAccess, lock]);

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

  // 最新の投稿から開く。末尾付近にいる間だけ自動で追従する。
  useEffect(() => {
    if (stickRef.current) logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [shown.length, livePending.length]);

  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (text === "" && taRef.current) taRef.current.style.height = "auto"; }, [text]);

  const state = validateBody(text);
  const canSend = state === "ok";
  const submit = () => {
    if (!canSend) return;
    const body = text;
    setText("");
    stickRef.current = true;
    void ctl.send(body);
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

  let lastDay = "";
  const items = shown.map((m) => ({ key: m.id, m }));

  return (
    <div className="chat">
      <header className="chat-head">
        <h1>{room.name}</h1>
        <form action={props.signOutAction}><button className="link" type="submit">ログアウト</button></form>
      </header>
      <div className="members" aria-label="メンバー">
        {people.filter((p) => !p.former).map((p) => (
          <div className="member" key={p.id}>
            <Avatar p={p} small />
            <span>{p.display_name}</span>
            {p.kind === "agent" && p.status === "unconnected" && <small>未接続</small>}
          </div>
        ))}
      </div>
      {snap.syncError && (
        <div className="banner" role="alert">
          最新の内容を取得できていません。
          <button onClick={() => void ctl.sync()}>再読み込み</button>
        </div>
      )}
      <div
        className="log"
        data-testid="chat-log"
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
              {p.status === "sending" ? "送信中…" : p.status === "sent" ? "送信済み・同期待ち" : (
                <><span className="fail">送信失敗</span> <button onClick={() => void ctl.retry(p.cmid)}>再試行</button></>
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
