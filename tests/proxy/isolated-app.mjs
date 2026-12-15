// プロキシ越しの回帰テスト用に、作業元の設定・既存ビルドを引き継がない「専用のアプリ」を用意する。
//  - ソースは許可リスト方式で一時ディレクトリへコピーする（.env* / supabase/ / .next / .local などは持ち込まない）。
//  - 子プロセス(build/start)の環境変数も許可リスト方式で作る（SUPABASE系・NEXT_PUBLIC系・プロキシ系は渡さない）。
//  - 専用に `next build` してから起動する。作業元の .next は使わず、変更もしない。
// 作業元のファイルは一切、変更・削除しない（読むだけ）。
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";

/** アプリのビルドに必要なものだけ。ここに無いものは持ち込まない。 */
export const COPY_ALLOWLIST = ["app", "lib", "public", "proxy.ts", "next.config.ts", "tsconfig.json", "package.json"];
/** 子プロセスに渡す環境変数。ここに無いものは渡さない。 */
export const ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT"];

export function cleanEnv(extra = {}) {
  const env = {};
  for (const k of ENV_ALLOWLIST) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, NEXT_TELEMETRY_DISABLED: "1", ...extra };
}

/**
 * 許可リストのものだけを専用ディレクトリ（作業元の直下の `.proxy-test-*`。Git管理外）へコピーする。
 * 作業元の外にすると、Next(Turbopack)が node_modules へのリンクを辿れないため。
 * 環境変数ファイル(.env*)はNextが「そのディレクトリ」からだけ読むので、コピーしなければ引き継がれない。
 */
export function prepareIsolatedApp(srcRoot) {
  const dir = mkdtempSync(join(srcRoot, ".proxy-test-"));
  for (const name of COPY_ALLOWLIST) {
    const from = join(srcRoot, name);
    if (existsSync(from)) cpSync(from, join(dir, name), { recursive: true });
  }
  return dir;
}

export function cleanup(dir) {
  if (!/[\\/]\.proxy-test-[^\\/]+$/.test(dir)) throw new Error(`refusing to delete ${dir}`); // 専用ディレクトリ以外は消さない
  rmSync(dir, { recursive: true, force: true });
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on("error", reject);
  });
}

function run(cwd, args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { cwd, env, stdio: "pipe" });
    let out = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

/** 専用ディレクトリで build する。失敗したら例外。 */
export async function buildIsolated(dir, srcRoot, extraEnv = {}) {
  const next = join(srcRoot, "node_modules/next/dist/bin/next");
  const r = await run(dir, [next, "build"], cleanEnv(extraEnv));
  if (r.code !== 0) throw new Error(`isolated build failed:\n${r.out.slice(-1500)}`);
  return r.out;
}

/** 専用ビルドを起動する（ポートは空きを自動選択）。 */
export async function startIsolated(dir, srcRoot, port, extraEnv = {}) {
  const next = join(srcRoot, "node_modules/next/dist/bin/next");
  const p = spawn(process.execPath, [next, "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: dir, env: cleanEnv(extraEnv), stdio: "pipe" });
  const log = { text: "" };
  p.stdout.on("data", (d) => (log.text += d)); p.stderr.on("data", (d) => (log.text += d));
  for (let i = 0; i < 80; i++) {
    try { await fetch(`http://127.0.0.1:${port}/login`); return { proc: p, log }; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  p.kill("SIGTERM");
  throw new Error(`isolated start failed:\n${log.text.slice(-800)}`);
}
