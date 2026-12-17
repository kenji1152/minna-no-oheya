// 合図つきの投稿を AI に届ける処理を、手元から1回分だけ動かす（フェーズ4B・docs/design.md §15）。
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... [届け先の環境変数] node scripts/agent-dispatch.mjs
// 接続先の制限は管理CLIと同じ（ローカル、または CLOUD_VERIFY_PROJECT_REF で明示した検証用プロジェクトだけ）。
// 届け先の環境変数（lib/agent-dispatch.ts の targetsFromEnv）が無い AI のジョブには触らない。1つも無ければ何もしない。
// 出力は件数だけ（本文・トークン・URL は出さない）。
import { createAdmin } from "./admin-lib.mjs";
import { dispatchOnce, supabaseQueue, targetsFromEnv } from "../lib/agent-dispatch.ts";

try {
  const admin = createAdmin({ url: process.env.SUPABASE_URL || process.env.CLOUD_SUPABASE_URL, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.CLOUD_SUPABASE_SERVICE_ROLE_KEY, cloudRef: process.env.CLOUD_VERIFY_PROJECT_REF });
  const s = await dispatchOnce({ targets: targetsFromEnv(process.env), ...supabaseQueue(admin), fetch, limit: 10 });
  console.log(`${new Date().toISOString()} agent_dispatch configured=${s.configured.join(",") || "(なし。何もしていません)"} claimed=${s.claimed} ${Object.entries(s.outcomes).map(([k, v]) => `${k}=${v}`).join(" ")}`);
} catch (e) {
  console.error(`中止: ${e.message}`);
  process.exitCode = 1;
}
