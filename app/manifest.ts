import type { MetadataRoute } from "next";

// 個人情報を含まない。Service Worker（public/sw.js）は通知だけに使い、本文・認証はキャッシュしない（docs/design.md §17）。
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "みんなのお部屋",
    short_name: "みんなのお部屋",
    description: "招待された人だけの、非公開のお部屋",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    lang: "ja",
    background_color: "#f7f3ee",
    theme_color: "#f7f3ee",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
