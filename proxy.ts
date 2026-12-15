import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { supabaseEnv } from "./lib/supabase/env";

// 認証ゲート。ログインしていないリクエストは /login へ。環境変数が無いときも同じ（閉じたまま）。
// ここは入口の1枚目。データの本当の拒否はDBのRLS（supabase/migrations）が行う。
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const isLogin = pathname === "/login";
  const env = supabaseEnv();

  let response = NextResponse.next({ request });
  let signedIn = false;

  if (env) {
    const supabase = createServerClient(env.url, env.anonKey, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (list) => {
          list.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    });
    // getUser() は認証サーバーで検証する（Cookieの中身を鵜呑みにしない）。
    const { data } = await supabase.auth.getUser();
    signedIn = !!data.user;
  }

  if (!signedIn && !isLogin) {
    const to = request.nextUrl.clone();
    to.pathname = "/login";
    to.search = "";
    return NextResponse.redirect(to);
  }
  if (signedIn && isLogin) {
    const to = request.nextUrl.clone();
    to.pathname = "/";
    return NextResponse.redirect(to);
  }
  return response;
}

export const config = {
  // manifest・アイコン・静的ファイルは公開してよい中身（個人情報なし）なので対象外。
  matcher: ["/((?!_next/static|_next/image|manifest.webmanifest|icons/|favicon.ico).*)"],
};
