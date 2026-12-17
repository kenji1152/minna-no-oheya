// クラウド検証の接続設定（.env.cloud.local の CLOUD_* など）を、ローカル専用の処理に持ち込まないための部品。
// リハーサル（隔離ローカル）の子プロセスにこれらが残ると、tests/cloud/target.mjs が実クラウドへ接続しうるため（Codex指摘3）。
export const CLOUD_ENV_KEYS = ["CLOUD_VERIFY_PROJECT_REF", "CLOUD_SUPABASE_URL", "CLOUD_SUPABASE_ANON_KEY", "CLOUD_SUPABASE_SERVICE_ROLE_KEY", "CLOUD_DATABASE_URL", "PGSSLROOTCERT", "DATABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_ANON_KEY"];
export const isCloudKey = (k) => k.startsWith("CLOUD_") || CLOUD_ENV_KEYS.includes(k);

/** 子プロセス用: クラウドの接続設定を除いた環境変数（元の env は変えない）。 */
export function localOnlyEnv(env = process.env, extra = {}) {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !isCloudKey(k)));
  return { ...out, ...extra };
}
export const presentCloudKeys = (env = process.env) => Object.keys(env).filter((k) => isCloudKey(k) && env[k]);

/**
 * DB接続のエラー表示から、接続文字列のユーザー名・パスワード・ホストを伏せる（PR #15 の実クラウドで、
 * ユーザー名とパスワードの区切りが全角「：」だったため、パスワードがユーザー名の一部としてエラーに出た）。
 * URL として読めない形でも伏せられるよう、"://" と最後の "@" の間（userinfo）を生の文字列で扱う。
 */
export function connectionParts(connectionString = "") {
  const s = String(connectionString);
  const m = /^[a-z][a-z0-9+.-]*:\/\/(.*)@([^@/?#]*)/is.exec(s);
  if (!m) return { userinfo: "", user: "", password: "", host: "", fullWidthSeparator: false };
  const userinfo = m[1];
  const sep = userinfo.search(/[:：]/);
  const user = sep < 0 ? userinfo : userinfo.slice(0, sep);
  const password = sep < 0 ? "" : userinfo.slice(sep + 1);
  const host = m[2].replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return { userinfo, user, password, host, fullWidthSeparator: /[：＠]/.test(userinfo) };
}

export function redactDbError(message = "", connectionString = "") {
  let out = String(message);
  const { userinfo, user, password, host } = connectionParts(connectionString);
  const safeUser = /^[A-Za-z0-9_.-]+$/.test(user);
  const decode = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
  const secrets = [userinfo, password, safeUser ? "" : user, host]
    .flatMap((x) => [x, decode(x), encodeURIComponent(decode(x))])
    .filter((x) => x && x.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const x of new Set(secrets)) out = out.split(x).join(x === host || x === decode(host) ? "<DBホスト>" : "<伏せた値>");
  // ユーザー名に区切り以外の文字が混ざっていれば（パスワードが入り込んでいる可能性）、引用されたユーザー名ごと伏せる
  out = out.replace(/(user|ユーザー)\s*"([^"]*)"/gi, (all, w, name) => (/^[A-Za-z0-9_.-]+$/.test(name) ? all : `${w} "<伏せた値>"`));
  out = out.replace(/postgres(ql)?:\/\/\S+/gi, "<接続文字列>");
  return out;
}

/** 接続文字列の形の問題（値は返さない）。 */
export function connectionStringProblems(connectionString = "") {
  const p = connectionParts(connectionString);
  const out = [];
  if (p.fullWidthSeparator) out.push("ユーザー名・パスワード・ホストの区切りに全角の「：」か「＠」があります（半角の : と @ にしてください）");
  if (!p.userinfo) out.push("postgresql://ユーザー名:パスワード@ホスト:ポート/DB名 の形ではありません");
  return out;
}
