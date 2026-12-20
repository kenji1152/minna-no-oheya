// ⚠ 代役サーバー（本物のSupabaseではない）。実ブラウザでアプリの画面操作を確かめるための、テスト専用の最小の代用品。
//
// ここが「本物」なのは: 素のPostgreSQL（マイグレーション全部）・RLS・ロール切替・各RPC関数・Realtime用の通知行（realtime.messages への書き込み）。
// ここが「代役」なのは（＝この検査では確かめていないこと）:
//   - 認証（GoTrue）: メール＋パスワードの照合とJWTの発行・検証を、数十行で模している（本物のAuth・Cookie更新・トークン失効は含まない）。
//   - REST（PostgREST）: アプリが使う範囲の絞り込み（eq/gt/gte/lt/in/is/not.is）・並び替え・limit・rpc だけを、同じDB接続で実行する。
//   - Realtime: Phoenixプロトコルの最小実装。購読の許可は DB の can_subscribe_member_topic で判断し、realtime.messages の新しい行を
//     購読中の画面へ流す（本物のRealtimeのキャッシュ・再接続・認可の挙動は含まない）。
// 本物のAuth/PostgREST/Realtime/Storageでの確認は `npm run test:real`（Dockerが必要）の役目。外部のサービスには一切接続しない。
import http from "node:http";
import crypto from "node:crypto";
import pg from "pg";
import { asUser } from "../db/harness.mjs";

const b64 = (b) => Buffer.from(b).toString("base64url");
export function signJwt(secret, claims) {
  const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" })), p = b64(JSON.stringify(claims));
  return `${h}.${p}.${crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
}
export function verifyJwt(secret, token) {
  const [h, p, s] = String(token ?? "").split(".");
  if (!h || !p || !s) return null;
  const good = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  if (s.length !== good.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
  try { const c = JSON.parse(Buffer.from(p, "base64url").toString()); return c.exp && c.exp < Date.now() / 1000 ? null : c; } catch { return null; }
}

// 本物のPostgREST同様、bigint は数値で返す（pgの既定は文字列）。
pg.types.setTypeParser(20, (v) => Number(v));
const IDENT = /^[a-z_][a-z0-9_]*$/;
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS", "access-control-expose-headers": "*" };

/** users: [{ email, password, authId }]。db: harness の createTestDb() の戻り値。 */
export async function startSimBackend({ db, users, secret = crypto.randomBytes(32).toString("hex") }) {
  const pool = new pg.Pool({ ...(await poolConfig(db)), max: 12 });
  const byEmail = new Map(users.map((u) => [u.email, u]));
  const refresh = new Map(); // refresh_token → authId
  const now = () => Math.floor(Date.now() / 1000);
  const anonKey = signJwt(secret, { role: "anon", iss: "sim", iat: now(), exp: now() + 86400 });
  const log = [];
  const files = new Map(); // ファイル本体（メモリ）。キー: <bucket>/<name>
  const readBodyBuf = (req) => new Promise((r) => { const a = []; req.on("data", (d) => a.push(d)); req.on("end", () => r(Buffer.concat(a))); });

  const session = (u) => {
    const exp = now() + 3600;
    const user = { id: u.authId, aud: "authenticated", role: "authenticated", email: u.email, email_confirmed_at: new Date().toISOString(), app_metadata: { provider: "email" }, user_metadata: {}, identities: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    const rt = crypto.randomBytes(16).toString("hex");
    refresh.set(rt, u.authId);
    return { access_token: signJwt(secret, { sub: u.authId, role: "authenticated", aud: "authenticated", email: u.email, iat: now(), exp }), token_type: "bearer", expires_in: 3600, expires_at: exp, refresh_token: rt, user };
  };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...cors, ...headers });
    res.end(body === undefined ? "" : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((r) => { let s = ""; req.on("data", (d) => (s += d)); req.on("end", () => r(s)); });
  const who = (req) => {
    const tok = String(req.headers.authorization ?? "").replace(/^Bearer /i, "");
    const c = verifyJwt(secret, tok);
    return c?.role === "authenticated" && c.sub ? { role: "authenticated", sub: c.sub, claims: c } : { role: "anon", sub: null, claims: c };
  };
  const pgError = (res, e) => send(res, e.code === "42501" || /permission denied|row-level security/.test(e.message) ? 403 : 400, { code: e.code ?? "XX000", message: e.message, details: e.detail ?? null, hint: null });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    try {
      // ---------------- 認証（代役）
      if (url.pathname === "/auth/v1/health") return send(res, 200, { ok: true });
      if (url.pathname === "/auth/v1/token" && req.method === "POST") {
        const b = JSON.parse((await readBody(req)) || "{}");
        const grant = url.searchParams.get("grant_type");
        if (grant === "password") {
          const u = byEmail.get(String(b.email ?? "").toLowerCase());
          if (!u || u.password !== b.password) return send(res, 400, { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" });
          return send(res, 200, session(u));
        }
        if (grant === "refresh_token") {
          const id = refresh.get(b.refresh_token);
          const u = users.find((x) => x.authId === id);
          if (!u) return send(res, 400, { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" });
          refresh.delete(b.refresh_token);
          return send(res, 200, session(u));
        }
        return send(res, 400, { msg: "unsupported grant" });
      }
      if (url.pathname === "/auth/v1/user") {
        const w = who(req);
        const u = users.find((x) => x.authId === w.sub);
        if (!u) return send(res, 401, { code: 401, error_code: "bad_jwt", msg: "invalid JWT" });
        return send(res, 200, session(u).user);
      }
      if (url.pathname === "/auth/v1/logout") return send(res, 204);

      // ---------------- REST（代役）: 本物のDBで、ログイン中ユーザーの権限（ロール+JWTのsub）で実行する
      const rest = url.pathname.match(/^\/rest\/v1\/(rpc\/)?([a-z_][a-z0-9_]*)$/);
      if (rest) {
        const w = who(req);
        const name = rest[2];
        if (!IDENT.test(name)) return send(res, 400, { message: "bad name" });
        const client = await pool.connect();
        try {
          if (rest[1]) {
            const args = JSON.parse((await readBody(req)) || "{}");
            const keys = Object.keys(args);
            if (!keys.every((k) => IDENT.test(k))) return send(res, 400, { message: "bad arg" });
            const sql = `select * from public.${name}(${keys.map((k, i) => `${k} := $${i + 1}`).join(", ")})`;
            const rows = await asUser(client, { role: w.role, sub: w.sub }, (c) => c.query(sql, keys.map((k) => args[k])).then((r) => r.rows));
            // 表を返す関数（returns table / setof）は、本物の PostgREST と同じく配列で返す（例: room_agents・room_avatars）
            const retset = (await client.query("select bool_or(proretset) s from pg_proc where proname=$1 and pronamespace='public'::regnamespace", [name])).rows[0]?.s;
            if (retset) return send(res, 200, rows);
            const row = rows[0];
            if (row && Object.keys(row).length === 1 && Object.keys(row)[0] === name) return send(res, 200, row[name]);
            return send(res, 200, row ?? null);
          }
          const cols = (url.searchParams.get("select") ?? "*").split(",").map((s) => s.trim());
          if (!cols.every((c) => c === "*" || IDENT.test(c))) return send(res, 400, { message: "bad select" });
          const where = [], vals = [];
          for (const [k, v] of url.searchParams) {
            if (["select", "order", "limit", "offset"].includes(k)) continue;
            if (!IDENT.test(k)) return send(res, 400, { message: "bad filter" });
            const m = v.match(/^(not\.)?(eq|gt|gte|lt|lte|in|is)\.(.*)$/s);
            if (!m) return send(res, 400, { message: "bad filter" });
            const [, neg, op, arg] = m;
            if (op === "is") { where.push(`${k} is ${neg ? "not " : ""}${arg === "null" ? "null" : "null"}`); continue; }
            if (op === "in") { vals.push(arg.replace(/^\(|\)$/g, "").split(",").map((s) => s.replace(/^"|"$/g, ""))); where.push(`${k} = any($${vals.length})`); continue; }
            vals.push(arg);
            where.push(`${k} ${{ eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" }[op]} $${vals.length}`);
          }
          const order = (url.searchParams.get("order") ?? "").split(",").filter(Boolean).map((o) => { const [c, d] = o.split("."); if (!IDENT.test(c)) throw new Error("bad order"); return `${c} ${d === "desc" ? "desc" : "asc"}`; });
          const limit = Math.min(Number(url.searchParams.get("limit") ?? 1000), 1000);
          const sql = `select ${cols.join(", ")} from public.${name}${where.length ? ` where ${where.join(" and ")}` : ""}${order.length ? ` order by ${order.join(", ")}` : ""} limit ${limit}`;
          const rows = await asUser(client, { role: w.role, sub: w.sub }, (c) => c.query(sql, vals).then((r) => r.rows));
          return send(res, 200, rows);
        } catch (e) { return pgError(res, e); } finally { client.release(); }
      }
      // ---------------- Storage（代役）: 権限は本物の storage.objects のRLSで判断。サイズ・MIMEの上限は storage-api の代わりにここで強制する
      const st = url.pathname.match(/^\/storage\/v1\/object\/([a-z0-9-]+)(?:\/(.*))?$/);
      if (st) {
        const w = who(req), bucket = st[1], name = decodeURIComponent(st[2] ?? "");
        const client = await pool.connect();
        const as = (fn) => asUser(client, { role: w.role, sub: w.sub }, fn);
        try {
          // 一覧（storage-js の list）: POST /object/list/<バケット>。見えるのはRLSで許された行だけ。名前は prefix からの相対
          if (req.method === "POST" && bucket === "list") {
            const listBucket = name;
            const { prefix = "", limit = 100 } = JSON.parse((await readBody(req)) || "{}");
            const pre = prefix ? `${String(prefix).replace(/\/$/, "")}/` : "";
            const rows = await as((c) => c.query("select name, created_at from storage.objects where bucket_id=$1 and starts_with(name, $2) order by name limit $3", [listBucket, pre, Math.min(Number(limit) || 100, 1000)]).then((r) => r.rows));
            return send(res, 200, rows.map((r) => ({ name: r.name.slice(pre.length), id: r.name, created_at: r.created_at })).filter((r) => !r.name.includes("/")));
          }
          if (req.method === "POST") {
            const buf = await readBodyBuf(req);
            // 本物の storage-api と同じく、multipart でなければ本体そのものと Content-Type・Cache-Control の見出しを使う
            const ct = req.headers["content-type"] ?? "";
            const part = /^multipart\/form-data/i.test(ct) ? parseMultipartFile(buf, ct) : { type: ct.split(";")[0].trim(), data: buf, cacheControl: req.headers["cache-control"] };
            if (!part) return send(res, 400, { statusCode: "400", error: "Bad Request", message: "no file" });
            const b = (await client.query("select file_size_limit, allowed_mime_types from storage.buckets where id=$1", [bucket])).rows[0];
            if (!b) return send(res, 404, { statusCode: "404", error: "Bucket not found", message: "Bucket not found" });
            if (b.file_size_limit && part.data.length > Number(b.file_size_limit)) return send(res, 413, { statusCode: "413", error: "Payload too large", message: "The object exceeded the maximum allowed size" });
            if (b.allowed_mime_types && !b.allowed_mime_types.includes(part.type)) return send(res, 415, { statusCode: "415", error: "invalid_mime_type", message: `mime type ${part.type} is not supported` });
            try {
              await as((c) => c.query("insert into storage.objects (bucket_id, name, metadata) values ($1,$2,$3)", [bucket, name, JSON.stringify({ size: part.data.length, mimetype: part.type, cacheControl: part.cacheControl ?? "no-cache" })]));
            } catch (e) { return send(res, 403, { statusCode: "403", error: "Unauthorized", message: e.message }); }
            files.set(`${bucket}/${name}`, part.data);
            return send(res, 200, { Id: crypto.randomUUID(), Key: `${bucket}/${name}` });
          }
          if (req.method === "GET") {
            const rows = await as((c) => c.query("select metadata from storage.objects where bucket_id=$1 and name=$2", [bucket, name]).then((r) => r.rows));
            const data = files.get(`${bucket}/${name}`);
            if (!rows.length || !data) return send(res, 400, { statusCode: "404", error: "not_found", message: "Object not found" });
            res.writeHead(200, { "content-type": rows[0].metadata.mimetype, "cache-control": rows[0].metadata.cacheControl ?? "no-cache", ...cors }); return res.end(data);
          }
          if (req.method === "DELETE" && !name) {
            const { prefixes = [] } = JSON.parse((await readBody(req)) || "{}");
            const out = [];
            for (const n of prefixes) {
              const r = await as((c) => c.query("delete from storage.objects where bucket_id=$1 and name=$2 returning name", [bucket, n]).then((x) => x.rows));
              for (const x of r) { files.delete(`${bucket}/${x.name}`); out.push({ name: x.name, bucket_id: bucket }); }
            }
            return send(res, 200, out);
          }
        } catch (e) { return pgError(res, e); } finally { client.release(); }
      }
      send(res, 404, { message: "not found" });
    } catch (e) { log.push(String(e)); send(res, 500, { message: String(e.message) }); }
  });

  // ---------------- Realtime（代役）: Phoenixプロトコル v2 の最小実装
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://x");
    if (!url.pathname.startsWith("/realtime/v1/websocket")) { socket.destroy(); return; }
    const key = req.headers["sec-websocket-key"];
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")}`, "", ""].join("\r\n"));
    const sock = { socket, topics: new Map(), buf: Buffer.alloc(0), open: true };
    sockets.add(sock);
    const out = (arr) => { if (!sock.open) return; const p = Buffer.from(JSON.stringify(arr)); const h = p.length < 126 ? Buffer.from([0x81, p.length]) : p.length < 65536 ? Buffer.from([0x81, 126, p.length >> 8, p.length & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(p.length), 2); return b; })(); socket.write(Buffer.concat([h, p])); };
    sock.out = out;
    const onMsg = async (text) => {
      let m; try { m = JSON.parse(text); } catch { return; }
      const [joinRef, ref, topic, event, payload] = m;
      const reply = (status, response = {}) => out([joinRef, ref, topic, "phx_reply", { status, response }]);
      if (topic === "phoenix" && event === "heartbeat") return out([null, ref, "phoenix", "phx_reply", { status: "ok", response: {} }]);
      if (event === "phx_join") {
        const dbTopic = String(topic).replace(/^realtime:/, "");
        const c = verifyJwt(secret, payload?.access_token);
        let ok = false;
        if (c?.sub && payload?.config?.private) {
          const client = await pool.connect();
          try { ok = await asUser(client, { role: "authenticated", sub: c.sub, topic: dbTopic }, (x) => x.query("select public.can_subscribe_member_topic($1) ok", [dbTopic]).then((r) => r.rows[0].ok)); } catch { ok = false; } finally { client.release(); }
        }
        if (!ok) return reply("error", { reason: "Unauthorized: You do not have permissions to read from this Channel topic" });
        sock.topics.set(topic, { dbTopic, sub: c.sub });
        return reply("ok", { postgres_changes: [] });
      }
      if (event === "phx_leave") { sock.topics.delete(topic); return reply("ok"); }
      if (ref) reply("ok");
    };
    socket.on("data", (d) => {
      sock.buf = Buffer.concat([sock.buf, d]);
      for (;;) {
        const b = sock.buf; if (b.length < 2) return;
        const op = b[0] & 15; let len = b[1] & 127, off = 2;
        if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; } else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
        const masked = !!(b[1] & 128); if (masked) off += 4;
        if (b.length < off + len) return;
        const payload = Buffer.from(b.subarray(off, off + len));
        if (masked) { const mk = b.subarray(off - 4, off); for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i % 4]; }
        sock.buf = b.subarray(off + len);
        if (op === 1) void onMsg(payload.toString());
        else if (op === 9) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        else if (op === 8) { sock.open = false; socket.end(); return; }
      }
    });
    const gone = () => { sock.open = false; sockets.delete(sock); };
    socket.on("close", gone); socket.on("error", gone);
  });

  // DBに書かれた通知行（realtime.send の疑似）を、購読中の画面へ流す。
  const probe = await pool.connect();
  let lastId = Number((await probe.query("select coalesce(max(id),0) i from realtime.messages")).rows[0].i);
  const timer = setInterval(async () => {
    try {
      const { rows } = await probe.query("select id, topic, event, payload from realtime.messages where id > $1 order by id", [lastId]);
      for (const r of rows) {
        lastId = Number(r.id);
        for (const s of sockets) for (const [topic, t] of s.topics) if (t.dbTopic === r.topic) s.out([null, null, topic, "broadcast", { type: "broadcast", event: r.event, payload: r.payload }]);
      }
    } catch { /* 閉じる途中 */ }
  }, 80);

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, anonKey, secret, log, files, // files: 置いたファイルの中身（バケット/パス → Buffer）
    async close() {
      clearInterval(timer);
      for (const s of sockets) s.socket.destroy();
      probe.release();
      await new Promise((r) => server.close(r));
      await pool.end();
    },
  };
}

/** multipart/form-data から、ファイルの部分（本体とContent-Type）だけを取り出す。 */
function parseMultipartFile(buf, contentType) {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
  if (!m) return null;
  const sep = Buffer.from(`--${m[1] ?? m[2]}`);
  let pos = buf.indexOf(sep), found = null;
  while (pos !== -1) {
    const next = buf.indexOf(sep, pos + sep.length);
    if (next === -1) break;
    const part = buf.subarray(pos + sep.length + 2, next - 2); // 先頭のCRLFと末尾のCRLFを除く
    const hEnd = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, hEnd).toString();
    if (/filename=/i.test(head)) found = { type: (head.match(/content-type:\s*([^\r\n]+)/i) ?? [])[1]?.trim() ?? "application/octet-stream", data: part.subarray(hEnd + 4) };
    pos = next;
  }
  return found;
}

async function poolConfig(db) {
  const c = await db.connect();
  const cfg = { host: c.host, port: c.port, user: c.user, database: c.database, password: c.password };
  await c.end();
  return cfg;
}
