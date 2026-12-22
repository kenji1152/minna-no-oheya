// 通知の入口（作業票 #17・PR B・docs/design.md §17）。DB（pg_net）から、新しい投稿のたびに呼ばれる。
// ログインなしで開ける（proxy.ts の PUBLIC_EXACT_PATHS）。代わりに合言葉（x-minna-push-secret ＝ 環境変数 PUSH_HOOK_SECRET）で確かめる。
// 中身（本文）は受け取らない。送り先と本文の先頭は、管理用キーで DB から取り出す（push_claim）。
// あわせて AI への届け（PR A の agent-dispatch）も1回動かす: 画面を誰も開いていなくても、待っている依頼が動くように。
// 応答は件数だけ（端末・本文・ジョブは返さない）。
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { dispatchOnce, supabaseQueue, targetsFromEnv } from "@/lib/agent-dispatch";
import { hookSecretOk, runPushHook, supabasePushQueue, supabaseRoomNames, vapidFromEnv } from "@/lib/push";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  if (!hookSecretOk(request.headers.get("x-minna-push-secret"), process.env.PUSH_HOOK_SECRET)) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return NextResponse.json({ ok: true, configured: false });
  const admin = createServiceClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const out: Record<string, unknown> = { ok: true };
  try {
    const p = await runPushHook({ ...supabasePushQueue(admin), roomNames: supabaseRoomNames(admin), fetch, vapid: vapidFromEnv(process.env) });
    out.push = p;
  } catch {
    out.ok = false;
  }
  const targets = targetsFromEnv(process.env);
  if (Object.keys(targets).length) {
    try {
      const s = await dispatchOnce({ targets, ...supabaseQueue(admin), fetch, limit: 10 });
      out.agents = { claimed: s.claimed };
    } catch {
      out.ok = false;
    }
  }
  return NextResponse.json(out, { status: out.ok ? 200 : 500 });
}
