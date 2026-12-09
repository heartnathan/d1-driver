// ─────────────────────────────────────────────────────────────────────────────
// shares.js — public share links.
//   /s/<token>[/<sub/path>]  standalone preview page (file preview, folder listing)
//   /d/<token>[/<sub/path>]  raw bytes with Range support (players, embeds, Office viewer)
// Password-protected shares: the preview page sets a signed HttpOnly cookie; direct
// links also accept ?pwd=. Expiry and max downloads are enforced on every request.
// ─────────────────────────────────────────────────────────────────────────────
import { StoreError, normPath, joinPath, assertChildPath, guessMime } from './store.js';
import { ensureSchema } from './schema.js';
import { randomToken, hashPassword, verifyPassword, cookieKey, hmac, b64url, sha256, hex, timingSafeEqualStr } from './crypto.js';
import * as vfs from './vfs.js';
import { serveEntry, parseRange } from './http.js';

const COOKIE_TTL_S = 12 * 3600;
const MAX_EXPIRES_S = 366 * 86400;

// ── API side (auth-guarded) ─────────────────────────────────────────────────
function shareDto(s, now = Date.now()) {
  let status = 'active';
  if (s.expires_at && now > s.expires_at) status = 'expired';
  else if (s.max_downloads != null && s.downloads >= s.max_downloads) status = 'exhausted';
  return {
    token: s.token, path: s.path, is_folder: !!s.is_folder, created_at: s.created_at,
    expires_at: s.expires_at, has_password: !!s.pw_hash, max_downloads: s.max_downloads,
    downloads: s.downloads, views: s.views, status,
    url: `/s/${s.token}`, direct: s.is_folder ? null : `/d/${s.token}/${encodeURIComponent(s.path.split('/').pop())}`,
  };
}

export async function createShare(ctx, body) {
  await ensureSchema(ctx.db);
  const path = assertChildPath(body.path);
  const entry = await vfs.stat(ctx, path);
  if (!entry) throw new StoreError('Not found', 404);
  const t = Date.now();
  let expires_at = null;
  const exp = Number(body.expires_in);
  if (body.expires_in != null && body.expires_in !== '' && exp > 0) {
    expires_at = t + Math.min(exp, MAX_EXPIRES_S) * 1000;
  }
  let max = body.max_downloads == null || body.max_downloads === '' ? null : Math.floor(Number(body.max_downloads));
  if (max != null && !(max >= 1)) throw new StoreError('max_downloads must be ≥ 1', 400);
  let pw_hash = null, pw_salt = null;
  if (body.password) {
    if (!(await cookieKey(ctx.env))) {
      throw new StoreError('Password-protected shares need APP_SECRET (or AUTH_PASSWORD) to be set', 400);
    }
    const h = await hashPassword(String(body.password));
    pw_hash = h.hash; pw_salt = h.salt;
  }
  const token = randomToken(18);           // 144-bit, URL-safe
  await ctx.db.prepare(
    'INSERT INTO shares (token, path, is_folder, created_at, expires_at, pw_hash, pw_salt, max_downloads, downloads, views) VALUES (?,?,?,?,?,?,?,?,0,0)'
  ).bind(token, path, entry.type === 'folder' ? 1 : 0, t, expires_at, pw_hash, pw_salt, max).run();
  return shareDto({ token, path, is_folder: entry.type === 'folder', created_at: t, expires_at, pw_hash, max_downloads: max, downloads: 0, views: 0 });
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
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const encSegs = (segs) => segs.map(encodeURIComponent).join('/');

function fmtBytes(n) {
  if (!n) return n === 0 ? '0 B' : '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i ? 1 : 0).replace(/\.0$/, '') + ' ' + u[i];
}

const cookieName = (token) => 'd1s_' + token.slice(0, 16);
async function cookieSig(env, share, exp) {
  const key = await cookieKey(env);
  if (!key) return null;
  return b64url(await hmac(key, `${share.token}|${exp}|${share.pw_hash}`));
}
async function hasValidCookie(request, env, share) {
  const raw = request.headers.get('cookie') || '';
  const name = cookieName(share.token);
  const m = raw.split(/;\s*/).find((c) => c.startsWith(name + '='));
  if (!m) return false;
  const [exp, sig] = m.slice(name.length + 1).split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const want = await cookieSig(env, share, exp);
  return !!want && timingSafeEqualStr(want, sig);
}

const pwCache = new Map();   // sha256(token|pwd|hash) → ok, so ranged ?pwd= requests stay cheap
async function checkPwd(share, pwd) {
  const k = hex(await sha256(`${share.token}|${pwd}|${share.pw_hash}`));
  if (pwCache.get(k)) return true;
  const ok = await verifyPassword(pwd, share.pw_salt, share.pw_hash);
  if (ok) { if (pwCache.size > 500) pwCache.clear(); pwCache.set(k, true); }
  return ok;
}

// Split '/s/<token>/<a>/<b>' → { token, segs } with traversal-safe decoded segments.
function parsePublicPath(pathname) {
  const parts = pathname.split('/').slice(2);         // drop '' and 's'|'d'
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

function page(title, body, status = 200, extraHead = '') {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · D1 Drive</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cpath fill='%236d5cff' d='M46 26a14 14 0 0 0-27-4A12 12 0 0 0 20 46h24a10 10 0 0 0 2-20z'/%3E%3C/svg%3E">
<style>${PAGE_CSS}</style>${extraHead}</head><body><div class="bg"></div><main class="wrap">
<header class="brand"><svg viewBox="0 0 64 64" width="26" height="26"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b7cff"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs><path fill="url(#lg)" d="M46 26a14 14 0 0 0-27-4A12 12 0 0 0 20 46h24a10 10 0 0 0 2-20z"/></svg><span>D1 Drive</span><small>shared link</small></header>
${body}</main></body></html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    },
  });
}

const PAGE_CSS = `
:root{--bg:#070a12;--panel:rgba(15,20,34,.82);--border:rgba(148,163,184,.14);--text:#e8ecf4;--muted:#8b95a9;--a1:#6d5cff;--a2:#22d3ee}
*{box-sizing:border-box}body{margin:0;min-height:100vh;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,Arial,sans-serif;color:var(--text);background:var(--bg)}
.bg{position:fixed;inset:0;pointer-events:none;background:radial-gradient(40rem 40rem at 15% 10%,rgba(109,92,255,.16),transparent 60%),radial-gradient(36rem 36rem at 85% 20%,rgba(34,211,238,.1),transparent 60%)}
.wrap{position:relative;max-width:980px;margin:0 auto;padding:22px 18px 60px}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:17px;margin-bottom:18px}.brand small{color:var(--muted);font-weight:500;font-size:12px;margin-left:4px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:18px;backdrop-filter:blur(16px)}
h1{font-size:19px;margin:0 0 4px;word-break:break-word}.meta{color:var(--muted);font-size:13px;margin-bottom:14px}
.btn{display:inline-flex;align-items:center;gap:7px;padding:9px 15px;border-radius:11px;border:1px solid var(--border);background:rgba(148,163,184,.08);color:var(--text);text-decoration:none;font-weight:600;cursor:pointer;font:inherit}
.btn.primary{background:linear-gradient(135deg,var(--a1),var(--a2));border:0;color:#fff}
.viewer{margin-top:14px;display:flex;justify-content:center}
.viewer img{max-width:100%;max-height:75vh;border-radius:12px}.viewer video{width:100%;max-height:75vh;border-radius:12px;background:#000}.viewer audio{width:100%}
.viewer iframe{width:100%;height:78vh;border:0;border-radius:12px;background:#fff}
pre{width:100%;max-height:75vh;overflow:auto;margin:0;padding:14px;border-radius:12px;background:rgba(2,6,18,.6);border:1px solid var(--border);font-size:13px;white-space:pre-wrap;word-break:break-word}
.md{width:100%;background:rgba(2,6,18,.4);border:1px solid var(--border);border-radius:12px;padding:6px 20px;overflow:auto}.md img{max-width:100%}.md a{color:var(--a2)}
table{width:100%;border-collapse:collapse}td{padding:9px 8px;border-bottom:1px solid rgba(148,163,184,.08)}td.r{text-align:right;color:var(--muted);font-size:13px;white-space:nowrap}
a.item{color:var(--text);text-decoration:none;font-weight:600;word-break:break-word}a.item:hover{color:var(--a2)}
.crumbs{color:var(--muted);font-size:14px;margin-bottom:10px}.crumbs a{color:var(--muted)}
input[type=password]{width:100%;padding:11px 12px;border-radius:11px;border:1px solid var(--border);background:rgba(2,6,18,.5);color:var(--text);font:inherit;margin:10px 0}
.err{color:#ff8fa5}.center{max-width:420px;margin:8vh auto 0}`;

function rawHref(token, segs, name) {
  const s = segs.length ? encSegs(segs) : encodeURIComponent(name);
  return `/d/${token}/${s}`;
}

function category(name, mime) {
  const ext = String(name).split('.').pop().toLowerCase();
  mime = mime || guessMime(name);
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (mime.startsWith('text/') || /json|xml|yaml|javascript|typescript/.test(mime) ||
      /^(txt|log|csv|ini|conf|toml|env|py|rb|go|rs|java|c|cpp|h|sh|sql|ts|tsx|jsx|css|scss|html?)$/.test(ext)) return 'text';
  return 'other';
}

function filePreview(share, segs, entry) {
  const raw = rawHref(share.token, segs, entry.name);
  const cat = category(entry.name, entry.mime);
  let viewer = '';
  if (cat === 'image') viewer = `<img src="${esc(raw)}" alt="${esc(entry.name)}">`;
  else if (cat === 'video') viewer = `<video src="${esc(raw)}" controls preload="metadata" playsinline></video>`;
  else if (cat === 'audio') viewer = `<audio src="${esc(raw)}" controls preload="metadata"></audio>`;
  else if (cat === 'pdf') viewer = `<iframe src="${esc(raw)}" title="PDF"></iframe>`;
  else if (cat === 'text' || cat === 'markdown') {
    viewer = `<pre id="txt">Loading…</pre><div id="md" class="md" hidden></div>
<script type="module">
const r = await fetch(${JSON.stringify(raw)}, { headers: { Range: 'bytes=0-1048575' } });
let t = await r.text();
if (${entry.size} > 1048576) t += '\\n\\n… (truncated — download for the full file)';
const pre = document.getElementById('txt'); pre.textContent = t;
if (${cat === 'markdown'}) {
  try {
    const [{ marked }, { default: DOMPurify }] = await Promise.all([
      import('https://cdn.jsdelivr.net/npm/marked@15/+esm'), import('https://cdn.jsdelivr.net/npm/dompurify@3/+esm')]);
    const md = document.getElementById('md'); md.innerHTML = DOMPurify.sanitize(marked.parse(t)); md.hidden = false; pre.hidden = true;
  } catch {}
}
</script>`;
  } else {
    viewer = '<p class="meta">No inline preview for this file type.</p>';
  }
  return `<div class="viewer">${viewer}</div>`;
}

function shareBlocked(share) {
  if (share.expires_at && Date.now() > share.expires_at) return 'This link has expired.';
  if (share.max_downloads != null && share.downloads >= share.max_downloads) return 'This link has reached its download limit.';
  return null;
}

async function countDownload(ctx, share) {
  const r = await ctx.db.prepare(
    'UPDATE shares SET downloads = downloads + 1 WHERE token = ? AND (max_downloads IS NULL OR downloads < max_downloads)'
  ).bind(share.token).run();
  if (!r.meta || !r.meta.changes) throw new StoreError('Download limit reached', 410);
}

export async function handlePublic(context, mode) {
  const { request, env } = context;
  const url = new URL(request.url);
  const isPage = mode === 's';
  const fail = (status, msg) => (isPage
    ? page('Unavailable', `<div class="card center"><h1>${esc(msg)}</h1><p class="meta">Ask the owner for a new link.</p></div>`, status)
    : new Response(`${status} ${msg}`, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } }));
  try {
    if (!['GET', 'HEAD', 'POST'].includes(request.method) || (request.method === 'POST' && !isPage)) {
      return new Response('405 Method Not Allowed', { status: 405, headers: { allow: isPage ? 'GET, HEAD, POST' : 'GET, HEAD' } });
    }
    const ctx = vfs.createContext(env);
    await ensureSchema(ctx.db);
    let token, segs;
    try { ({ token, segs } = parsePublicPath(url.pathname)); } catch { return fail(400, 'Invalid path'); }
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return fail(404, 'Link not found');
    const share = await ctx.db.prepare('SELECT * FROM shares WHERE token = ?').bind(token).first();
    if (!share) return fail(404, 'Link not found');
    if (share.expires_at && Date.now() > share.expires_at) return fail(410, 'This link has expired');

    // Password gate
    if (share.pw_hash) {
      let ok = await hasValidCookie(request, env, share);
      if (!ok && isPage && request.method === 'POST') {
        const form = await request.formData().catch(() => null);
        const pwd = form ? String(form.get('pwd') || '') : '';
        if (pwd && await checkPwd(share, pwd)) {
          const exp = Math.floor(Date.now() / 1000) + COOKIE_TTL_S;
          const sig = await cookieSig(env, share, exp);
          const secure = url.protocol === 'https:' ? '; Secure' : '';
          return new Response(null, {
            status: 303,
            headers: {
              location: url.pathname,
              'set-cookie': `${cookieName(token)}=${exp}.${sig}; Path=/; Max-Age=${COOKIE_TTL_S}; HttpOnly; SameSite=Lax${secure}`,
            },
          });
        }
        return passwordPage(true);
      }
      if (!ok && !isPage) {
        const pwd = url.searchParams.get('pwd');
        ok = !!pwd && await checkPwd(share, pwd);
      }
      if (!ok) return isPage ? passwordPage(false) : new Response('401 Password required', { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    } else if (request.method === 'POST') {
      return new Response(null, { status: 303, headers: { location: url.pathname } });
    }

    // Resolve the target inside the share (never outside it).
    let target = share.path;
    if (share.is_folder) {
      for (const s of segs) target = joinPath(target, s);
      if (target !== share.path && !target.startsWith(share.path + '/')) return fail(403, 'Forbidden');
    } else if (segs.length > 1 || (segs.length === 1 && segs[0] !== share.path.split('/').pop())) {
      return fail(404, 'Not found');
    }
    const entry = await vfs.stat(ctx, target);
    if (!entry) return fail(404, 'The shared item no longer exists');

    if (isPage) {
      if (request.method === 'GET') await ctx.db.prepare('UPDATE shares SET views = views + 1 WHERE token = ?').bind(token).run();
      return renderPage(ctx, share, share.is_folder ? segs : [], entry);
    }

    // Direct link
    if (entry.type === 'folder') return fail(400, 'This is a folder — open the share page instead');
    if (share.max_downloads != null && share.downloads >= share.max_downloads) return fail(410, 'Download limit reached');
    const disposition = url.searchParams.get('dl') ? 'attachment' : 'inline';
    const range = parseRange(request.headers.get('range'), Number(entry.size) || 0);
    const firstByte = !range || range === 'unsatisfiable' || range.start === 0;

    const direct = request.method === 'GET' ? await vfs.directUrl(ctx, target, entry, { disposition }) : null;
    if (direct) {
      if (firstByte && !request.headers.get('if-none-match')) await countDownload(ctx, share);
      return new Response(null, { status: 302, headers: { location: direct, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
    }
    return await serveEntry(request, entry, (s, e) => vfs.openRead(ctx, target, entry, s, e), {
      disposition,
      cache: 'private, max-age=0, must-revalidate',
      headers: { 'access-control-allow-origin': '*', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' },
      onBody: async ({ start }) => { if (request.method === 'GET' && start === 0) await countDownload(ctx, share); },
    });
  } catch (err) {
    const status = err instanceof StoreError ? err.status : 500;
    if (!(err instanceof StoreError)) console.error('share error', err && err.stack || err);
    return fail(status, status === 500 ? 'Something went wrong' : err.message);
  }

  function passwordPage(wrong) {
    return page('Password required', `<form method="post" class="card center">
<h1>🔒 Password required</h1><p class="meta">This shared link is protected.</p>
<input type="password" name="pwd" autofocus required placeholder="Password">
${wrong ? '<p class="err">Wrong password, try again.</p>' : ''}
<button class="btn primary" type="submit">Open</button></form>`, 401);
  }
}

async function renderPage(ctx, share, segs, entry) {
  const token = share.token;
  const blocked = shareBlocked(share);
  const rootName = share.path.split('/').pop();
  let crumbs = '';
  if (share.is_folder) {
    let acc = '';
    crumbs = `<div class="crumbs"><a href="/s/${token}">${esc(rootName)}</a>` +
      segs.map((s, i) => {
        acc += '/' + encodeURIComponent(s);
        return ` › ${i === segs.length - 1 ? esc(s) : `<a href="/s/${token}${acc}">${esc(s)}</a>`}`;
      }).join('') + '</div>';
  }
  if (entry.type === 'file') {
    const raw = rawHref(token, segs, entry.name);
    const actions = blocked ? `<p class="err">${esc(blocked)}</p>`
      : `<a class="btn primary" href="${esc(raw)}?dl=1">⬇ Download</a> <a class="btn" href="${esc(raw)}" target="_blank" rel="noopener">Open raw</a>`;
    return page(entry.name, `<section class="card">${crumbs}<h1>${esc(entry.name)}</h1>
<div class="meta">${fmtBytes(entry.size)}${share.expires_at ? ' · link expires ' + new Date(share.expires_at).toUTCString() : ''}</div>
${actions}${blocked ? '' : filePreview(share, segs, entry)}</section>`);
  }
  const target = entry.path;
  const items = (await vfs.list(ctx, target)).filter((i) => !i.mount)
    .sort((a, b) => (b.type === 'folder') - (a.type === 'folder') || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const rows = items.map((it) => {
    const sub = encSegs([...segs, it.name]);
    if (it.type === 'folder') return `<tr><td>📁 <a class="item" href="/s/${token}/${sub}/">${esc(it.name)}</a></td><td class="r">—</td><td class="r"></td></tr>`;
    return `<tr><td>📄 <a class="item" href="/s/${token}/${sub}">${esc(it.name)}</a></td><td class="r">${fmtBytes(it.size)}</td>` +
      `<td class="r">${blocked ? '' : `<a class="btn" href="/d/${token}/${sub}?dl=1">⬇</a>`}</td></tr>`;
  }).join('');
  return page(entry.name || rootName, `<section class="card">${crumbs}<h1>📁 ${esc(segs.length ? segs[segs.length - 1] : rootName)}</h1>
<div class="meta">${items.length} item${items.length === 1 ? '' : 's'}${share.expires_at ? ' · link expires ' + new Date(share.expires_at).toUTCString() : ''}</div>
${blocked ? `<p class="err">${esc(blocked)}</p>` : ''}
<table>${rows || '<tr><td class="meta">This folder is empty.</td></tr>'}</table></section>`);
}
