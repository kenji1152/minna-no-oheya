import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { supabaseEnv } from "./env";

/** サーバー側のクライアント。常に「ログイン中ユーザーの権限」で動く（RLSを迂回しない）。サービスロール鍵は使わない。 */
export async function createClient() {
  const env = supabaseEnv();
  if (!env) return null;
  const store = await cookies();
  return createServerClient(env.url, env.anonKey, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          list.forEach(({ name, value, options }) => store.set(name, value, options));
        } catch {
          // Server Component からは書けない。セッション更新は proxy.ts が行う。
        }
      },
    },
  });
}
