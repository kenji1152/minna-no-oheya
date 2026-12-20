// 画面の「通知をオンにする」（作業票 #17・PR B・docs/design.md §17）。ブラウザでだけ動く部分と、その判断（テストできる部分）。
// 許可のお願いは、ボタンを押したときだけ（開いただけでは聞かない）。オフ・ログアウトでは、この端末の登録を DB からも消す。
// iPhone は iOS 16.4 以降で、ホーム画面に追加したアプリ（standalone）として開いたときだけ使える。

export type PushPermission = "default" | "granted" | "denied";
export type PushUiInput = {
  configured: boolean; supported: boolean; standalone: boolean; ios: boolean; permission: PushPermission; subscribed: boolean;
};
export type PushUi = { label: string; action: "enable" | "disable" | null } | null;

export function pushUi(s: PushUiInput): PushUi {
  if (!s.configured) return null;
  if (!s.supported) {
    return s.ios && !s.standalone
      ? { label: "通知はホーム画面に追加したアプリで使えます", action: null }
      : { label: "この端末では通知を使えません", action: null };
  }
  if (s.permission === "denied") return { label: "通知は端末の設定で止まっています", action: null };
  if (s.permission === "granted" && s.subscribed) return { label: "通知をオフにする", action: "disable" };
  return { label: "通知をオンにする", action: "enable" };
}

export function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

type SubJson = { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
export function subscriptionArgs(j: SubJson): { p_endpoint: string; p_p256dh: string; p_auth: string } | null {
  if (!j.endpoint || !j.keys?.p256dh || !j.keys?.auth) return null;
  return { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth };
}

// ---------------------------------------------------------------- ここから下はブラウザでだけ動く
type Rpc = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ error: unknown }> };

export function pushEnv(): Omit<PushUiInput, "configured" | "subscribed"> {
  const nav = typeof navigator === "undefined" ? null : navigator;
  const supported = !!nav && "serviceWorker" in nav && typeof window !== "undefined" && "PushManager" in window && "Notification" in window;
  const standalone = typeof window !== "undefined" &&
    (window.matchMedia?.("(display-mode: standalone)").matches || (nav as Navigator & { standalone?: boolean } | null)?.standalone === true);
  const ios = !!nav && /iPhone|iPad|iPod/.test(nav.userAgent);
  const permission = (supported ? Notification.permission : "default") as PushPermission;
  return { supported, standalone: !!standalone, ios, permission };
}

/** 通知用の Service Worker を登録しておく（ボタンを押したときに、すぐ購読できるように。許可はまだ聞かない） */
export async function registerPushWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!pushEnv().supported) return null;
  try { return await navigator.serviceWorker.register("/sw.js", { scope: "/" }); } catch { return null; }
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (!pushEnv().supported) return null;
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** ボタンから呼ぶ。許可のお願い → 購読 → DB に登録。登録できなければ購読も外す（片方だけ残さない）。 */
export async function enablePush(supabase: Rpc, publicKey: string): Promise<"on" | "denied" | "error"> {
  const reg = (await navigator.serviceWorker.getRegistration("/")) ?? (await registerPushWorker());
  if (!reg) return "error";
  let sub: PushSubscription;
  try {
    // iPhone では、購読（subscribe）がそのまま許可のお願いになる。押した操作の中で、ほかの待ちを挟まずに呼ぶ。
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) as BufferSource });
  } catch {
    return Notification.permission === "denied" ? "denied" : "error";
  }
  const args = subscriptionArgs(sub.toJSON() as SubJson);
  const { error } = args ? await supabase.rpc("push_subscribe", args) : { error: true };
  if (error) { await sub.unsubscribe().catch(() => {}); return "error"; }
  return "on";
}

/** オフ・ログアウトのとき。DB の登録（自分の分だけ）を消し、この端末の購読も外す。どちらかが失敗しても、もう片方は行う。 */
export async function disablePush(supabase: Rpc | null): Promise<void> {
  const sub = await currentSubscription().catch(() => null);
  if (!sub) return;
  if (supabase) await Promise.resolve(supabase.rpc("push_unsubscribe", { p_endpoint: sub.endpoint })).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

/** ログアウト・権限を失ったとき: 通知の登録を消し（disablePush）、通知用の Service Worker も外す（この端末に何も残さない）。 */
export async function forgetPushDevice(supabase: Rpc | null): Promise<void> {
  if (!pushEnv().supported) return;
  await disablePush(supabase).catch(() => {});
  const regs = await navigator.serviceWorker.getRegistrations().catch(() => [] as readonly ServiceWorkerRegistration[]);
  await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
}
