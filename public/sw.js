// みんなのお部屋の Service Worker（作業票 #17・PR B・docs/design.md §17）。
// 役目は通知だけ: 届いた知らせを出す・押されたらお部屋を開く。
// fetch は扱わない（ページ・本文・画像・ログイン情報をキャッシュしない。通信は今までどおりブラウザが直接行う）。
/* eslint-env serviceworker */
self.addEventListener("install", () => { self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });

/** 開いてよいのは、このサイトの中のパスだけ（ほかのサイトへは飛ばない） */
function samePath(u) {
  try {
    const url = new URL(typeof u === "string" ? u : "/", self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search : "/";
  } catch {
    return "/";
  }
}

self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = {}; }
  const title = typeof d.title === "string" && d.title ? d.title.slice(0, 60) : "みんなのお部屋";
  const options = {
    body: typeof d.body === "string" ? d.body.slice(0, 120) : "新しい投稿があります",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    data: { url: samePath(d.url) },
  };
  if (typeof d.tag === "string" && d.tag) options.tag = d.tag;
  // iPhone は、知らせを出さない push を続けると通知を止めるので、必ず1つ出す。
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = samePath(event.notification.data && event.notification.data.url);
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && "focus" in w) {
        await w.focus();
        // 開いている画面に、知らせの部屋を開くよう頼む（違う部屋なら画面が切り替える。app/chat.tsx）
        try { w.postMessage({ type: "open", url: path }); } catch (e) { /* 開いている部屋のまま */ }
        return;
      }
    }
    await self.clients.openWindow(path);
  })());
});
