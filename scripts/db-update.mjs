// DB更新（追加のマイグレーションだけを、リセットせず順に流す）。手順の全体は docs/cloud-verification.md §4。
//   DATABASE_URL=... node scripts/db-update.mjs status                       何も変えない。適用済み・未適用・問題・履歴の指紋を表示
//   DATABASE_URL=... node scripts/db-update.mjs apply --confirm <接続先名> [--through <版>]
//   DATABASE_URL=... node scripts/db-update.mjs baseline --confirm <接続先名> --through <版>   記録の無いDBに、記録だけ付ける
// <接続先名> は status が表示する値（Supabaseならプロジェクトref、ローカルなら local:<DB名>）。取り違え防止のため必須。
// 接続文字列・パスワードは表示しない。Supabaseは「直接接続」か「Session pooler（5432）」を使う（Transaction pooler 6543 は不可）。
// TLS: Supabaseの証明書（ダッシュボードの Database Settings → SSL Configuration で入手）を PGSSLROOTCERT=<ファイル> で渡すと検証する。
import { readFileSync } from "node:fs";
import pg from "pg";
import { redactDbError } from "./cloud-env.mjs";
import { applyPending, baseline, consistentSnapshot, historyKept, listLocalMigrations, plan, readApplied, rejectUnsupported, targetName } from "./migrate-lib.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const opt = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) { const k = rest[i].slice(2); opt[k] = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : true; }
const log = (s) => console.log(`${new Date().toISOString()} ${s}`);

function clientFor(url) {
  rejectUnsupported(url);
  const name = targetName(url);
  let ssl;
  if (!name.startsWith("local:")) {
    ssl = process.env.PGSSLROOTCERT
      ? { ca: readFileSync(process.env.PGSSLROOTCERT, "utf8"), rejectUnauthorized: true }
      : { rejectUnauthorized: false }; // 暗号化はするが証明書は検証しない（PGSSLROOTCERT を推奨。status で警告）
  }
  return { client: new pg.Client({ connectionString: url, ssl, application_name: "minna-db-update" }), name, verifiedTls: !!process.env.PGSSLROOTCERT || name.startsWith("local:") };
}

try {
  const url = process.env.DATABASE_URL || process.env.CLOUD_DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL（または CLOUD_DATABASE_URL。更新するDBの接続文字列）が必要です。値は表示・コミットしないでください。");
  const { client, name, verifiedTls } = clientFor(url);
  await client.connect();
  try {
    const local = listLocalMigrations();
    const applied = await readApplied(client);
    const p = plan(local, applied, { through: opt.through });
    const before = await consistentSnapshot(client); // 開始時の指紋は1つのスナップショットで（更新前のアプリが投稿中でも、件数と最大 seq がずれない）
    log(`target=${name}${verifiedTls ? "" : "（TLS証明書を検証していません。PGSSLROOTCERT を推奨）"}`);
    log(`applied=${p.applied.length ? p.applied.join(",") : "(なし)"}`);
    log(`pending=${p.pending.length ? p.pending.map((m) => m.version).join(",") : "(なし)"}`);
    log(`history messages=${before?.messages ?? "-"} participants=${before?.participants ?? "-"} digest=${before ? before.messagesDigest.slice(0, 12) : "-"} rooms=${JSON.stringify(before?.rooms ?? [])}`);
    for (const x of p.problems) log(`PROBLEM ${x}`);

    if (cmd === "status") {
      process.exitCode = p.problems.length ? 1 : 0;
    } else if (cmd === "apply" || cmd === "baseline") {
      if (opt.confirm !== name) throw new Error(`--confirm ${name} を付けて、接続先を確かめてから実行してください。`);
      if (cmd === "baseline") {
        if (!opt.through) throw new Error("baseline には --through <版> が必要です。");
        await baseline(client, local, opt.through, { log });
      } else {
        if (p.problems.length) throw new Error("問題があるため流しません（上の PROBLEM）。");
        if (!p.pending.length) { log("未適用はありません。何もしませんでした。"); }
        else {
          try {
            await applyPending(client, p.pending, { log });
          } finally {
            // 開始時にあった行だけを比べる（更新中の通常の投稿は「変わった」に数えない）
            const k = await historyKept(client, before);
            log(`history after existing=${before?.messages ?? "-"} participants=${before?.participants ?? "-"} new_messages_during_update=${k.newMessages} unchanged=${k.ok}`);
            if (!k.ok) { process.exitCode = 1; log(`PROBLEM 開始時にあった記録が変わりました（${k.problems.join(" / ")}）。アプリを切り替えず、docs/cloud-verification.md §5 に従って止めてください。`); }
          }
        }
      }
    } else {
      console.error("使い方: status | apply --confirm <接続先名> [--through <版>] | baseline --confirm <接続先名> --through <版>");
      process.exitCode = 2;
    }
  } finally { await client.end(); }
} catch (e) {
  console.error(`中止: ${redactDbError(e.message, process.env.DATABASE_URL || process.env.CLOUD_DATABASE_URL)}`);
  process.exitCode = 1;
}
