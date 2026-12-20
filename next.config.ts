import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        // ログイン画面・トーク・認証を含むページ／APIは共有キャッシュにも端末キャッシュにも残さない。
        source: "/((?!_next/static|icons/|api/agent-reply/lava$).*)",
        headers: [
          { key: "Cache-Control", value: "private, no-store, max-age=0" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
      {
        // ラバちゃん用の返信の入口（§15.7）: 開いた URL（鍵つき）を外へ漏らさないよう no-referrer。検索・キャッシュにも載せない。
        source: "/api/agent-reply/lava",
        headers: [
          { key: "Cache-Control", value: "no-store, max-age=0" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default nextConfig;
