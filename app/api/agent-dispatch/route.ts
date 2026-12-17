// 合図つきの投稿を AI に届ける処理を、1回分だけ動かす（フェーズ4B・docs/design.md §15）。
// 画面が合図つきの投稿を送った直後に呼ぶ（呼ばれなくても、次に呼ばれたときに届く）。
// 設定（SUPABASE_SERVICE_ROLE_KEY・届け先の環境変数）が無ければ何もしない。この PR の時点では、どのホストにも設定していない。
// 呼べるのは、今この部屋の有効なメンバーとしてログインしている人だけ（whoami が自分を返す）。
// 応答は件数だけ（ジョブID・本文・届け先は返さない）。
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { dispatchOnce, supabaseQueue, targetsFromEnv } from "@/lib/agent-dispatch";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export async function POST() {
  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ ok: false }, { status: 503 });
  const { data: me } = await supabase.rpc("whoami");
  if (!me) return NextResponse.json({ ok: false }, { status: 401 });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const targets = targetsFromEnv(process.env);
  if (!url || !serviceKey || !Object.keys(targets).length) return NextResponse.json({ ok: true, configured: false });

  const admin = createServiceClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  try {
    const s = await dispatchOnce({ targets, ...supabaseQueue(admin), fetch, limit: 10 });
    return NextResponse.json({ ok: true, configured: true, claimed: s.claimed, outcomes: s.outcomes });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
