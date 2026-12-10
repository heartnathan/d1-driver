// ─────────────────────────────────────────────────────────────────────────────
// /api/* — JSON API used by the web UI. Every path goes through the VFS, so
// folders backed by mounted storage (S3 / WebDAV) behave like D1 folders.
// Routes:
//   GET    /api/config                       → limits + feature flags
//   GET    /api/list      ?path=/            → folder listing
//   GET    /api/stat      ?path=             → one entry
//   GET    /api/dirs                         → folders (for move/copy dialog)
//   GET    /api/usage                        → D1 storage stats
//   GET    /api/download  ?path=[&dl=1]      → file bytes (Range, ETag, 304)
//   PUT    /api/write     ?path=&expected=<updated_at>[&create=1] (raw body ≤ 5 MB)
//   POST   /api/mkdir     {path}
//   POST   /api/upload-init  {path,size,mime}→ {id, pieceSize, mode}
//   POST   /api/upload-piece?id=&seq= (binary body)
//   POST   /api/upload-finish{id,size}      → swaps the staged upload into place
//   POST   /api/upload-abort {id}           → discards a staged upload (idempotent)
//   POST   /api/delete    {path}
//   POST   /api/move      {from,to}
//   POST   /api/copy      {from,to}
//   GET    /api/shares[?path=]  POST /api/shares {path,expires_in,password,max_downloads}
//   DELETE /api/shares/<token>
//   GET    /api/mounts    POST /api/mounts   PUT|DELETE /api/mounts/<id>   POST /api/mounts/test
// ─────────────────────────────────────────────────────────────────────────────
import * as store from '../lib/store.js';
import * as vfs from '../lib/vfs.js';
import * as shares from '../lib/shares.js';
import * as mounts from '../lib/mounts.js';
import { serveEntry, readAll } from '../lib/http.js';
import { appSecret } from '../lib/crypto.js';

const MAX_EDIT_SIZE = 5 * 1024 * 1024;
const D1_RANGE_WINDOW = 4 * store.CHUNK_SIZE;   // 2 MiB per 206 answer (CPU budget, see store.js)

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

// D1 / platform errors that are worth retrying (the client retries 5xx).
const TRANSIENT = /overloaded|network connection lost|connection (reset|closed)|internal error|timed? ?out|timeout|object to be reset|reset because|try again|SQLITE_BUSY|database is locked|too many requests|D1_RESET|exceeded.*(cpu|memory)/i;

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

function itemDto(e) {
  const o = {
    name: e.name,
    path: e.path,
    type: e.type,
    size: e.size,
    mime: e.mime,
    created_at: e.created_at,
    updated_at: e.updated_at,
  };
  if (e.backend && e.backend !== 'd1') o.backend = e.backend;
  if (e.mount) o.mount = e.mount;
  return o;
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const route = url.pathname.slice(4); // strip '/api'
  const method = request.method;

  try {
    const ctx = vfs.createContext(env);
    const db = ctx.db;

    // ── Reads ────────────────────────────────────────────────────────────
    if (method === 'GET' && route === '/config') {
      return json({
        maxFileMB: Math.round(ctx.maxFileSize / 1024 / 1024),
        maxFileSize: ctx.maxFileSize,
        maxEditSize: MAX_EDIT_SIZE,
        mountsEnabled: mounts.mountsEnabled(env),
        appSecret: !!appSecret(env),
      });
    }

    if (method === 'GET' && route === '/list') {
      const path = store.normPath(url.searchParams.get('path') || '/');
      const items = await vfs.list(ctx, path);
      const here = path === '/' ? null : await vfs.stat(ctx, path);
      return json({ path, items: items.map(itemDto), ...(here && here.backend !== 'd1' ? { backend: here.backend } : {}) });
    }

    if (method === 'GET' && route === '/stat') {
      const e = await vfs.stat(ctx, url.searchParams.get('path') || '/');
      if (!e) return json({ error: 'Not found' }, 404);
      return json(itemDto(e));
    }

    if (method === 'GET' && route === '/dirs') {
      return json({ folders: await vfs.listFolders(ctx) });
    }

    if (method === 'GET' && route === '/usage') {
      return json({ ...(await store.getUsage(db)), maxFileMB: Math.round(ctx.maxFileSize / 1024 / 1024) });
    }

    if ((method === 'GET' || method === 'HEAD') && route === '/download') {
      const path = store.assertChildPath(url.searchParams.get('path') || '');
      const entry = await vfs.stat(ctx, path);
      if (!entry) return json({ error: 'Not found' }, 404);
      if (entry.type !== 'file') return json({ error: 'Is a folder' }, 400);
      const disposition = url.searchParams.get('dl') ? 'attachment' : 'inline';
      if (method === 'GET') {
        const direct = await vfs.directUrl(ctx, path, entry, { disposition });
        if (direct) return new Response(null, { status: 302, headers: { location: direct, 'cache-control': 'no-store' } });
      }
      return await serveEntry(request, entry, (s, e) => vfs.openRead(ctx, path, entry, s, e),
        { disposition, maxRange: entry.backend === 'd1' ? D1_RANGE_WINDOW : 0 });
    }

    // ── Writes ───────────────────────────────────────────────────────────
    if (method === 'PUT' && route === '/write') {
      const path = store.assertChildPath(url.searchParams.get('path') || '');
      const declared = Number(request.headers.get('content-length') || 0);
      if (declared > MAX_EDIT_SIZE) return json({ error: 'Too large for the online editor (max 5 MB)' }, 413);
      const expected = url.searchParams.get('expected');
      const create = url.searchParams.get('create') === '1';
      const cur = await vfs.stat(ctx, path);
      if (cur && cur.type === 'folder') return json({ error: 'A folder exists at that path' }, 409);
      if (create && cur) return json({ error: 'A file with that name already exists', conflict: true, current: itemDto(cur) }, 409);
      if (expected != null && expected !== '' && cur && String(cur.updated_at) !== String(expected)) {
        return json({ error: 'The file was changed by someone else since you opened it', conflict: true, current: itemDto(cur) }, 409);
      }
      if (expected != null && expected !== '' && !cur) {
        return json({ error: 'The file was deleted since you opened it', conflict: true, current: null }, 409);
      }
      let bytes;
      try { bytes = await readAll(request.body, MAX_EDIT_SIZE); }
      catch { return json({ error: 'Too large for the online editor (max 5 MB)' }, 413); }
      const mime = cur && cur.mime && cur.mime !== 'application/octet-stream' ? cur.mime : store.guessMime(path);
      const r = await vfs.writeFile(ctx, path, bytes, { size: bytes.byteLength, mime });
      const after = await vfs.stat(ctx, path);
      return json({ ok: true, size: r.size, updated_at: after ? after.updated_at : r.updated_at });
    }

    if (method === 'POST' && route === '/mkdir') {
      const body = await readJson(request);
      const path = store.assertChildPath(body.path);
      await vfs.mkdir(ctx, path);
      return json({ ok: true, path });
    }

    if (method === 'POST' && route === '/upload-init') {
      const body = await readJson(request);
      const r = await vfs.uploadInit(ctx, body.path, body.size, body.mime);
      return json({ ok: true, ...r });
    }

    if (method === 'POST' && route === '/upload-piece') {
      const id = url.searchParams.get('id') || '';
      const seq = Number(url.searchParams.get('seq'));
      if (!/^(\d+|u[A-Za-z0-9_-]+)$/.test(id) || !Number.isInteger(seq) || seq < 0) {
        return json({ error: 'Bad id/seq' }, 400);
      }
      const received = await vfs.uploadPiece(ctx, id, seq, request);
      return json({ ok: true, received });
    }

    if (method === 'POST' && route === '/upload-finish') {
      const body = await readJson(request);
      const id = String(body.id ?? '');
      if (!/^(\d+|u[A-Za-z0-9_-]+)$/.test(id)) return json({ error: 'Bad id' }, 400);
      const bytes = await vfs.uploadFinish(ctx, id, body.size);
      return json({ ok: true, size: bytes });
    }

    if (method === 'POST' && route === '/upload-abort') {
      const body = await readJson(request);
      const id = String(body.id ?? '');
      if (!/^(\d+|u[A-Za-z0-9_-]+)$/.test(id)) return json({ error: 'Bad id' }, 400);
      return json({ ok: true, aborted: await vfs.uploadAbort(ctx, id) });
    }

    if (method === 'POST' && route === '/delete') {
      const body = await readJson(request);
      await vfs.remove(ctx, body.path);
      return json({ ok: true });
    }

    if (method === 'POST' && route === '/move') {
      const body = await readJson(request);
      await vfs.move(ctx, body.from, body.to, { overwrite: 'file' });
      return json({ ok: true });
    }

    if (method === 'POST' && route === '/copy') {
      const body = await readJson(request);
      await vfs.copy(ctx, body.from, body.to, { overwrite: false });
      return json({ ok: true });
    }

    // ── Shares ───────────────────────────────────────────────────────────
    if (route === '/shares' && method === 'GET') {
      return json({ shares: await shares.listShares(ctx, url.searchParams.get('path')) });
    }
    if (route === '/shares' && method === 'POST') {
      return json({ ok: true, share: await shares.createShare(ctx, await readJson(request)) });
    }
    if (route.startsWith('/shares/') && method === 'DELETE') {
      await shares.deleteShare(ctx, decodeURIComponent(route.slice(8)));
      return json({ ok: true });
    }

    // ── Mounts ───────────────────────────────────────────────────────────
    if (route === '/mounts' && method === 'GET') return json(await mounts.listMounts(ctx));
    if (route === '/mounts' && method === 'POST') return json({ ok: true, ...(await mounts.createMount(ctx, await readJson(request))) });
    if (route === '/mounts/test' && method === 'POST') return json(await mounts.testMount(ctx, await readJson(request)));
    if (route.startsWith('/mounts/') && method === 'PUT') {
      return json({ ok: true, ...(await mounts.updateMount(ctx, decodeURIComponent(route.slice(8)), await readJson(request))) });
    }
    if (route.startsWith('/mounts/') && method === 'DELETE') {
      return json(await mounts.deleteMount(ctx, decodeURIComponent(route.slice(8))));
    }

    return json({ error: 'Unknown API route' }, 404);
  } catch (err) {
    if (err instanceof store.StoreError) return json({ error: err.message }, err.status);
    console.error('API error:', err && err.stack || err);
    const msg = (err && err.message) || 'Internal error';
    if (TRANSIENT.test(msg)) return json({ error: `Temporary storage error, please retry (${msg})`, retryable: true }, 503, { 'retry-after': '1' });
    return json({ error: msg }, 500);
  }
}
