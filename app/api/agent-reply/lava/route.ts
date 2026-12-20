// ラバちゃん用の返信・「読んだだけ」の入口（GET）。中身は lib/agent-reply-link.ts。docs/design.md §15.7・§16。
// ログインなしで開ける（proxy.ts の認証ゲートから、このパスだけを外している）。本人確認はジョブごとの鍵と、DB の agent_reply。
// AGENT_LAVA_REPLY_TOKEN が無い（または「なし」）なら 404（入口は閉じたまま）。service_role は使わない。
import { createClient } from "@supabase/supabase-js";
import { handleLavaReply, PAGE_HEADERS, renderPage, usableToken, type AgentReadResult, type AgentReplyResult } from "@/lib/agent-reply-link";
import { supabaseEnv } from "@/lib/supabase/env";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const env = supabaseEnv();
  const token = env ? usableToken(process.env.AGENT_LAVA_REPLY_TOKEN) : null;
  const q = new URL(request.url).searchParams;
  const anon = () => createClient(env!.url, env!.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const page = await handleLavaReply(
    { job: q.get("job"), key: q.get("key"), body: q.get("body"), done: q.get("done") },
    token,
    async (t, job, body) => {
      const { data, error } = await anon().rpc("agent_reply", { p_token: t, p_job_id: job, p_body: body });
      if (error || !data) throw new Error("agent_reply failed"); // 中身は画面にもログにも出さない
      return data as AgentReplyResult;
    },
    async (t, job) => {
      const { data, error } = await anon().rpc("agent_read", { p_token: t, p_job_id: job });
      if (error || !data) throw new Error("agent_read failed");
      return data as AgentReadResult;
    },
  );
  if (!page) return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } });
  return new Response(renderPage(page), { status: page.status, headers: PAGE_HEADERS });
}
