// ─────────────────────────────────────────────────────────────────────────────
// shares.js — public share links (files only).
//   /d/<token>/<name>  the raw file with Range support. Paste it anywhere: in
//                      Markdown/HTML it renders inline (<img>, <video>, <audio>),
//                      players and download managers can seek / resume.
// Password-protected shares take ?pwd=<password>. Expiry and max downloads are
// enforced on every request. (Folder shares and the /s/ preview page were
// removed; old folder share tokens now answer 410.)
// ─────────────────────────────────────────────────────────────────────────────
import { StoreError, normPath, assertChildPath, CHUNK_SIZE } from './store.js';
import { ensureSchema } from './schema.js';
import { randomToken, hashPassword, verifyPassword, sha256, hex } from './crypto.js';
import * as vfs from './vfs.js';
import { serveEntry, parseRange } from './http.js';

const MAX_EXPIRES_S = 366 * 86400;
const PUBLIC_CACHE_S = 300;                 // CDN/browser cache for open (no password/limit) links
const D1_RANGE_WINDOW = 4 * CHUNK_SIZE;     // see store.js: keep each response's CPU small

// ── API side (auth-guarded) ─────────────────────────────────────────────────
export const directPath = (s) => `/d/${s.token}/${encodeURIComponent(String(s.path).split('/').pop())}`;

function shareDto(s, now = Date.now()) {
  let status = 'active';
  if (s.is_folder) status = 'unsupported';
  else if (s.expires_at && now > s.expires_at) status = 'expired';
  else if (s.max_downloads != null && s.downloads >= s.max_downloads) status = 'exhausted';
  const direct = s.is_folder ? null : directPath(s);
  return {
    token: s.token, path: s.path, is_folder: !!s.is_folder, created_at: s.created_at,
    expires_at: s.expires_at, has_password: !!s.pw_hash, max_downloads: s.max_downloads,
    downloads: s.downloads, status, url: direct, direct,
  };
}

export async function createShare(ctx, body) {
  await ensureSchema(ctx.db);
  const path = assertChildPath(body.path);
  const entry = await vfs.stat(ctx, path);
  if (!entry) throw new StoreError('Not found', 404);
  if (entry.type !== 'file') throw new StoreError('Only files can be shared (a share is a direct link to the file)', 400);
  const t = Date.now();
  let expires_at = null;
  const exp = Number(body.expires_in);
  if (body.expires_in != null && body.expires_in !== '' && exp > 0) {
    expires_at = t + Math.min(exp, MAX_EXPIRES_S) * 1000;
  }
  const max = body.max_downloads == null || body.max_downloads === '' ? null : Math.floor(Number(body.max_downloads));
  if (max != null && !(max >= 1)) throw new StoreError('max_downloads must be ≥ 1', 400);
  let pw_hash = null, pw_salt = null;
  if (body.password) {
    const h = await hashPassword(String(body.password));
    pw_hash = h.hash; pw_salt = h.salt;
  }
  const token = randomToken(18);           // 144-bit, URL-safe
  await ctx.db.prepare(
    'INSERT INTO shares (token, path, is_folder, created_at, expires_at, pw_hash, pw_salt, max_downloads, downloads, views) VALUES (?,?,0,?,?,?,?,?,0,0)'
  ).bind(token, path, t, expires_at, pw_hash, pw_salt, max).run();
  return shareDto({ token, path, is_folder: 0, created_at: t, expires_at, pw_hash, max_downloads: max, downloads: 0 });
}

export async function listShares(ctx, path = null) {
  await ensureSchema(ctx.db);
  const r = path
    ? await ctx.db.prepare('SELECT * FROM shares WHERE path = ? ORDER BY created_at DESC').bind(normPath(path)).all()
    : await ctx.db.prepare('SELECT * FROM shares ORDER BY created_at DESC LIMIT 500').all();
  const now = Date.now();
  return r.results.map((s) => shareDto(s, now));
}

export async function deleteShare(ctx, token) {
  await ensureSchema(ctx.db);
  const r = await ctx.db.prepare('DELETE FROM shares WHERE token = ?').bind(String(token)).run();
  if (!r.meta || !r.meta.changes) throw new StoreError('Share not found', 404);
}

// ── Public side ─────────────────────────────────────────────────────────────
const pwCache = new Map();   // sha256(token|pwd|hash) → ok, so ranged ?pwd= requests stay cheap
async function checkPwd(share, pwd) {
  const k = hex(await sha256(`${share.token}|${pwd}|${share.pw_hash}`));
  if (pwCache.get(k)) return true;
  const ok = await verifyPassword(pwd, share.pw_salt, share.pw_hash);
  if (ok) { if (pwCache.size > 500) pwCache.clear(); pwCache.set(k, true); }
  return ok;
}

// '/d/<token>/<name>' → { token, segs } with decoded, traversal-checked segments.
function parsePublicPath(pathname) {
  const parts = pathname.split('/').slice(2);         // drop '' and 'd'
  const token = parts.shift() || '';
  const segs = [];
  for (const raw of parts) {
    if (raw === '') continue;
    let s;
    try { s = decodeURIComponent(raw); } catch { throw new StoreError('Bad path', 400); }
    if (s === '.' || s === '..' || /[\/\\\x00]/.test(s)) throw new StoreError('Bad path', 400);
    segs.push(s);
  }
  return { token, segs };
}

async function countDownload(ctx, share) {
  const r = await ctx.db.prepare(
    'UPDATE shares SET downloads = downloads + 1 WHERE token = ? AND (max_downloads IS NULL OR downloads < max_downloads)'
  ).bind(share.token).run();
  if (!r.meta || !r.meta.changes) throw new StoreError('Download limit reached', 410);
}

const TEXT = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' };

export async function handlePublic(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const fail = (status, msg) => new Response(`${status} ${msg}`, { status, headers: TEXT });
  try {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD', 'access-control-allow-headers': 'range, if-none-match, if-range', 'access-control-max-age': '86400' } });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('405 Method Not Allowed', { status: 405, headers: { ...TEXT, allow: 'GET, HEAD' } });
    }
    const ctx = vfs.createContext(env);
    await ensureSchema(ctx.db);
    let token, segs;
    try { ({ token, segs } = parsePublicPath(url.pathname)); } catch { return fail(400, 'Invalid path'); }
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return fail(404, 'Link not found');
    const share = await ctx.db.prepare('SELECT * FROM shares WHERE token = ?').bind(token).first();
    if (!share) return fail(404, 'Link not found');
    if (share.is_folder) return fail(410, 'Folder links are no longer supported');
    if (share.expires_at && Date.now() > share.expires_at) return fail(410, 'This link has expired');

    if (share.pw_hash) {
      const pwd = url.searchParams.get('pwd');
      if (!pwd || !(await checkPwd(share, pwd))) return fail(401, 'Password required (add ?pwd=…)');
    }
    // The name segment is optional; when present it must match the file name.
    if (segs.length > 1 || (segs.length === 1 && segs[0] !== share.path.split('/').pop())) {
      return fail(404, 'Not found');
    }
    const entry = await vfs.stat(ctx, share.path);
    if (!entry) return fail(404, 'The shared file no longer exists');
    if (entry.type !== 'file') return fail(410, 'Folder links are no longer supported');
    if (share.max_downloads != null && share.downloads >= share.max_downloads) return fail(410, 'Download limit reached');

    const disposition = url.searchParams.get('dl') ? 'attachment' : 'inline';
    const range = parseRange(request.headers.get('range'), Number(entry.size) || 0);
    const firstByte = !range || range === 'unsatisfiable' || range.start === 0;

    const direct = request.method === 'GET' ? await vfs.directUrl(ctx, share.path, entry, { disposition }) : null;
    if (direct) {
      if (firstByte && !request.headers.get('if-none-match')) await countDownload(ctx, share);
      return new Response(null, { status: 302, headers: { location: direct, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'access-control-allow-origin': '*' } });
    }
    // Hotlink-friendly: no X-Frame-Options; CORP cross-origin so <img>/<video> on
    // any site may embed it; CORS * for fetch(). Open links may be cached briefly.
    const open = !share.pw_hash && share.max_downloads == null;
    const left = share.expires_at ? Math.floor((share.expires_at - Date.now()) / 1000) : PUBLIC_CACHE_S;
    const cache = open && left > 0 ? `public, max-age=${Math.min(PUBLIC_CACHE_S, left)}` : 'private, max-age=0, must-revalidate';
    return await serveEntry(request, entry, (s, e) => vfs.openRead(ctx, share.path, entry, s, e), {
      disposition,
      cache,
      maxRange: entry.backend === 'd1' ? D1_RANGE_WINDOW : 0,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'content-length, content-range, accept-ranges, etag',
        'cross-origin-resource-policy': 'cross-origin',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex',
      },
      onBody: async ({ start }) => { if (request.method === 'GET' && start === 0) await countDownload(ctx, share); },
    });
  } catch (err) {
    const status = err instanceof StoreError ? err.status : 500;
    if (!(err instanceof StoreError)) console.error('share error', err && err.stack || err);
    return fail(status, status === 500 ? 'Something went wrong' : err.message);
  }
}
