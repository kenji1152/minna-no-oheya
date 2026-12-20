"use client";
// 「通知をオンにする／オフにする」（作業票 #17・PR B・docs/design.md §17）。
// 許可のお願いは押したときだけ。公開鍵（NEXT_PUBLIC_VAPID_PUBLIC_KEY）が未設定なら何も出さない。
import { useCallback, useEffect, useState } from "react";
import { currentSubscription, disablePush, enablePush, pushEnv, pushUi, registerPushWorker, subscriptionArgs, type PushUiInput } from "@/lib/push-client";

const PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "";
type Rpc = Parameters<typeof enablePush>[0];

export function PushToggle({ supabase }: { supabase: Rpc }) {
  const [state, setState] = useState<PushUiInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const env = pushEnv();
    const sub = PUBLIC_KEY ? await currentSubscription().catch(() => null) : null;
    setState({ ...env, configured: !!PUBLIC_KEY, subscribed: !!sub && env.permission === "granted" });
    return sub;
  }, []);

  useEffect(() => {
    if (!PUBLIC_KEY) return;
    let gone = false;
    (async () => {
      await registerPushWorker();
      const sub = await refresh();
      // すでにオンの端末は、開くたびに DB の登録を確かめ直す（無効化から戻った・登録が消えていた場合に戻す。自分の分だけ）
      const args = sub ? subscriptionArgs(sub.toJSON()) : null;
      if (!gone && args && Notification.permission === "granted") await Promise.resolve(supabase.rpc("push_subscribe", args)).catch(() => {});
    })();
    return () => { gone = true; };
  }, [refresh, supabase]);

  const ui = state ? pushUi(state) : null;
  if (!ui) return null;
  if (!ui.action) return <small className="push-note">{ui.label}</small>;

  const onClick = async () => {
    if (busy) return;
    setBusy(true); setNote(null);
    try {
      if (ui.action === "enable") {
        const r = await enablePush(supabase, PUBLIC_KEY);
        if (r === "error") setNote("通知をオンにできませんでした。");
      } else {
        await disablePush(supabase);
      }
    } finally {
      await refresh();
      setBusy(false);
    }
  };
  return (
    <>
      <button className="link" type="button" onClick={onClick} disabled={busy} aria-pressed={ui.action === "disable"}>{ui.label}</button>
      {note && <small className="push-note" role="status">{note}</small>}
    </>
  );
}
