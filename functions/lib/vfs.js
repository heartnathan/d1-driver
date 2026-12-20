// ─────────────────────────────────────────────────────────────────────────────
// vfs.js — virtual file system: D1 storage plus external storage mounted at
// folder paths (S3-compatible, WebDAV). The web API, the /dav/ server and the
// public share routes all go through here.
//
// Entries returned by stat/list:
//   { name, path, type: 'file'|'folder', size, mime, created_at, updated_at,
//     etag?, mount?: { id, type, name } (only on a mount's root folder),
//     backend: 'd1'|'s3'|'webdav' }
// ─────────────────────────────────────────────────────────────────────────────
import * as store from './store.js';
import { StoreError, normPath, parentOf, baseName, joinPath, assertChildPath } from './store.js';
import { ensureSchema } from './schema.js';
import { decryptJson, randomToken } from './crypto.js';
import { S3Driver } from './drivers/s3.js';
import { WebDavDriver } from './drivers/webdav.js';

const D1_PIECE = store.PIECE_MAX;            // 1 MiB per upload request for D1 (CPU budget, see store.js)
const CROSS_MAX_FILES = 200;                 // cross-backend copy/move limits (per request)
const CROSS_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export function makeDriver(type, cfg) {
  if (type === 's3') return new S3Driver(cfg);
  if (type === 'webdav') return new WebDavDriver(cfg);
  throw new StoreError('Unknown mount type', 400);
}

export function createContext(env) {
  if (!env.DB) throw new StoreError('D1 binding "DB" is not configured', 500);
  return { env, db: env.DB, mounts: null, drivers: new Map(), maxFileSize: store.maxFileSize(env) };
}

export async function getMounts(ctx) {
  if (ctx.mounts) return ctx.mounts;
  await ensureSchema(ctx.db);
  const r = await ctx.db.prepare('SELECT id, path, name, type, config_enc, iv, created_at, updated_at FROM mounts ORDER BY length(path) DESC').all();
  ctx.mounts = r.results;
  return ctx.mounts;
}
export function invalidateMounts(ctx) { ctx.mounts = null; ctx.drivers.clear(); }

async function driverFor(ctx, m) {
  let d = ctx.drivers.get(m.id);
  if (d) return d;
  let cfg;
  try { cfg = await decryptJson(ctx.env, m.config_enc, m.iv); }
  catch (e) {
    throw new StoreError(e.status === 503
      ? `Mounted storage "${m.name}" is unavailable: APP_SECRET is not set`
      : `Cannot decrypt mount "${m.name}" config (APP_SECRET changed?)`, 503);
  }
  d = makeDriver(m.type, cfg);
  d.directLink = !!cfg.directLink;
  ctx.drivers.set(m.id, d);
  return d;
}

// ── D1 driver (rel = full path) ─────────────────────────────────────────────
function d1Entry(n) {
  return {
    name: n.name, path: n.path, type: n.is_folder ? 'folder' : 'file', size: n.size,
    mime: n.mime, created_at: n.created_at, updated_at: n.updated_at, backend: 'd1', _node: n,
  };
}

// ── resolve ────────────────────────────────────────────────────────────────
export async function resolve(ctx, path) {
  path = normPath(path);
  const mounts = await getMounts(ctx);
  const m = mounts.find((x) => path === x.path || path.startsWith(x.path + '/'));
  if (!m) return { kind: 'd1', path, rel: path };
  return { kind: 'mount', path, mount: m, rel: path.slice(m.path.length) || '/', driver: await driverFor(ctx, m) };
}
const sameBackend = (a, b) => a.kind === b.kind && (a.kind === 'd1' || a.mount.id === b.mount.id);
const fullPath = (r, rel) => (rel === '/' ? r.mount.path : r.mount.path + rel);
const mountDto = (m) => ({ id: m.id, type: m.type, name: m.name });

export async function stat(ctx, path) {
  const r = await resolve(ctx, path);
  if (r.kind === 'd1') {
    const n = await store.getNode(ctx.db, r.path);
    return n ? d1Entry(n) : null;
  }
  const e = await r.driver.stat(r.rel);
  if (!e) return null;
  const out = { ...e, name: r.rel === '/' ? baseName(r.mount.path) : e.name, path: r.path, backend: r.mount.type };
  delete out.rel;
  if (r.rel === '/') { out.mount = mountDto(r.mount); out.updated_at = r.mount.updated_at; out.created_at = r.mount.created_at; }
  return out;
}

export async function list(ctx, path) {
  const r = await resolve(ctx, path);
  if (r.kind === 'd1') {
    const node = await store.getNode(ctx.db, r.path);
    if (!node) throw new StoreError('Folder not found', 404);
    if (!node.is_folder) throw new StoreError('Not a folder', 400);
    const items = (await store.listChildren(ctx.db, r.path)).map(d1Entry);
    for (const m of await getMounts(ctx)) {
      if (parentOf(m.path) === r.path) {
        items.push({ name: baseName(m.path), path: m.path, type: 'folder', size: 0, mime: '',
          created_at: m.created_at, updated_at: m.updated_at, backend: m.type, mount: mountDto(m) });
      }
    }
    return items;
  }
  const items = await r.driver.list(r.rel);
  return items.map((e) => {
    const rel = r.rel === '/' ? '/' + e.name : r.rel + '/' + e.name;
    const o = { ...e, path: fullPath(r, rel), backend: r.mount.type };
    delete o.rel;
    return o;
  });
}

// All D1 folders + mount roots (+ one level of folders inside each mount).
export async function listFolders(ctx) {
  const out = await store.listAllFolders(ctx.db);
  for (const m of await getMounts(ctx)) {
    out.push(m.path);
    try {
      const kids = await list(ctx, m.path);
      for (const k of kids) if (k.type === 'folder') out.push(k.path);
    } catch { /* unreachable mount: still offer its root */ }
  }
  return [...new Set(out)].sort();
}

// Readable stream of [start, end] (inclusive).
export async function openRead(ctx, path, entry, start, end) {
  const r = await resolve(ctx, path);
  if (r.kind === 'd1') return store.openRange(ctx.db, entry._node || await store.getNode(ctx.db, r.path), start, end);
  return r.driver.read(r.rel, start, end, entry);
}

// Presigned direct URL for mounts that enabled it (S3 "direct link"), else null.
export async function directUrl(ctx, path, entry, opts = {}) {
  const r = await resolve(ctx, path);
  if (r.kind !== 'mount' || !r.driver.directLink || !r.driver.presign) return null;
  return r.driver.presign(r.rel, { filename: entry.name, ...opts });
}

async function ensureParentFolder(ctx, path) {
  const p = await stat(ctx, parentOf(path));
  if (!p) throw new StoreError(`Folder not found: ${parentOf(path)}`, 409);
  if (p.type !== 'folder') throw new StoreError(`Not a folder: ${parentOf(path)}`, 409);
}

// Write a whole file. body: Uint8Array | ArrayBuffer | ReadableStream (size required for mounts).
export async function writeFile(ctx, path, body, { size = null, mime = '' } = {}) {
  path = assertChildPath(path);
  const r = await resolve(ctx, path);
  if (r.kind === 'd1') {
    const res = await store.writeFile(ctx.db, path, body, mime, { maxSize: ctx.maxFileSize });
    return { size: res.size, updated_at: res.updated_at };
  }
  if (r.rel === '/') throw new StoreError('A mounted storage exists at that path', 409);
  await ensureParentFolder(ctx, path);
  const prev = await r.driver.stat(r.rel);
  if (prev && prev.type === 'folder') throw new StoreError('A folder exists at that path', 409);
  if (size == null && body instanceof ReadableStream) {
    body = new Uint8Array(await new Response(body).arrayBuffer());
  }
  if (size == null) size = body ? body.byteLength : 0;
  await r.driver.write(r.rel, body, size, mime || store.guessMime(path));
  const st = await r.driver.stat(r.rel).catch(() => null);
  return { size, updated_at: st ? st.updated_at : Date.now() };
}

export async function mkdir(ctx, path, { parents = false } = {}) {
  path = assertChildPath(path);
  if (parents) {
    const segs = path.split('/').filter(Boolean);
    let cur = '';
    for (const s of segs) {
      cur += '/' + s;
      const e = await stat(ctx, cur);
      if (!e) await mkdir(ctx, cur);
      else if (e.type !== 'folder') throw new StoreError(`A file exists at ${cur}`, 409);
    }
    return;
  }
  const r = await resolve(ctx, path);
  if (r.kind === 'd1') return store.createFolder(ctx.db, path);
  if (r.rel === '/') throw new StoreError('Already exists', 409);
  if (await r.driver.stat(r.rel)) throw new StoreError('Already exists', 409);
  await ensureParentFolder(ctx, path);
  await r.driver.mkdir(r.rel);
}

function mountsUnder(mounts, path) {
  return mounts.filter((m) => m.path.startsWith(path + '/'));
}

export async function remove(ctx, path) {
  path = assertChildPath(path);
  const r = await resolve(ctx, path);
  if (r.kind === 'mount' && r.rel === '/') {
    throw new StoreError('This folder is mounted storage. Remove the mount in “Mounts” (remote data is kept).', 400);
  }
  if (r.kind === 'd1') {
    const inner = mountsUnder(await getMounts(ctx), path);
    if (inner.length) throw new StoreError(`Folder contains mounted storage (${inner[0].path}). Remove the mount first.`, 409);
    return store.deleteNode(ctx.db, path);
  }
  const e = await r.driver.stat(r.rel);
  if (!e) throw new StoreError('Not found', 404);
  await r.driver.remove(r.rel, e);
}

async function updateSharePaths(ctx, from, to) {
  await ensureSchema(ctx.db);
  await ctx.db.batch([
    ctx.db.prepare('UPDATE shares SET path = ? WHERE path = ?').bind(to, from),
    ctx.db.prepare("UPDATE shares SET path = ? || substr(path, ?) WHERE path LIKE ? ESCAPE '\\'")
      .bind(to, from.length + 1, from.replace(/[\\%_]/g, (c) => '\\' + c) + '/%'),
  ]);
}

// overwrite: false (409 if target exists) | 'file' (replace files only) | true (replace anything)
async function checkTarget(ctx, src, to, overwrite) {
  const dst = await stat(ctx, to);
  if (!dst) return null;
  if (dst.mount) throw new StoreError('Target is mounted storage', 409);
  if (overwrite === false) throw new StoreError('Target already exists', 409);
  if (overwrite === 'file' && (dst.type === 'folder' || src.type === 'folder')) {
    throw new StoreError(dst.type === 'folder' ? 'Target folder already exists' : 'Target exists with a different type', 409);
  }
  return dst;
}

function checkPaths(from, to) {
  from = assertChildPath(from);
  to = assertChildPath(to);
  if ((to + '/').startsWith(from + '/') && from !== to) throw new StoreError('Cannot move or copy into itself', 400);
  return [from, to];
}

export async function move(ctx, from, to, { overwrite = 'file' } = {}) {
  [from, to] = checkPaths(from, to);
  if (from === to) return;
  const rs = await resolve(ctx, from);
  const src = await stat(ctx, from);
  if (!src) throw new StoreError('Source not found', 404);

  // Renaming/moving a mount's root only re-points the mount; remote data is untouched.
  if (rs.kind === 'mount' && rs.rel === '/') {
    await relocateMount(ctx, rs.mount, to);
    await updateSharePaths(ctx, from, to);
    return;
  }
  await ensureParentFolder(ctx, to);
  const dst = await checkTarget(ctx, src, to, overwrite);
  const rd = await resolve(ctx, to);

  if (sameBackend(rs, rd)) {
    if (dst && (dst.type === 'folder' || src.type === 'folder')) await remove(ctx, to);
    if (rs.kind === 'd1') {
      const inner = mountsUnder(await getMounts(ctx), from);
      await store.moveNode(ctx.db, from, to);
      for (const m of inner) {
        await ctx.db.prepare('UPDATE mounts SET path = ?, updated_at = ? WHERE id = ?')
          .bind(to + m.path.slice(from.length), Date.now(), m.id).run();
      }
      if (inner.length) invalidateMounts(ctx);
    } else {
      await rs.driver.move(rs.rel, rd.rel, src);
    }
  } else {
    if (rs.kind === 'd1' && mountsUnder(await getMounts(ctx), from).length) {
      throw new StoreError('Folder contains mounted storage; move it within D1 or remove the mount first', 409);
    }
    if (dst) await remove(ctx, to);
    await copyAcross(ctx, src, to);
    await remove(ctx, from);
  }
  await updateSharePaths(ctx, from, to);
}

export async function copy(ctx, from, to, { overwrite = false } = {}) {
  [from, to] = checkPaths(from, to);
  if (from === to) return;
  const rs = await resolve(ctx, from);
  const src = await stat(ctx, from);
  if (!src) throw new StoreError('Source not found', 404);
  await ensureParentFolder(ctx, to);
  const dst = await checkTarget(ctx, src, to, overwrite);
  const rd = await resolve(ctx, to);
  if (rs.kind === 'mount' && rs.rel === '/' && rd.kind === 'mount' && rd.mount.id === rs.mount.id) {
    throw new StoreError('Cannot copy into itself', 400);
  }
  if (sameBackend(rs, rd) && !(rs.kind === 'mount' && rs.rel === '/')) {
    if (rs.kind === 'd1') {
      if (dst && (dst.type === 'folder' || src.type === 'folder')) await remove(ctx, to);
      await store.copyNode(ctx.db, from, to, { overwrite: !!dst && dst.type === 'file' && src.type === 'file' });
    } else {
      if (dst && (dst.type === 'folder' || src.type === 'folder')) await remove(ctx, to);
      await rs.driver.copy(rs.rel, rd.rel, src);
    }
    return;
  }
  if (dst) await remove(ctx, to);
  await copyAcross(ctx, src, to);
}

// Stream a file or folder tree from one backend to another, file by file.
async function copyAcross(ctx, src, to) {
  const files = [];
  const folders = [];
  let bytes = 0;
  async function walk(entry, dest) {
    if (entry.type === 'file') {
      files.push([entry, dest]);
      bytes += Number(entry.size) || 0;
      if (files.length > CROSS_MAX_FILES || bytes > CROSS_MAX_BYTES) {
        throw new StoreError(`Too large to copy between storages in one step (limit ${CROSS_MAX_FILES} files / 2 GB). Copy smaller folders, or use a WebDAV client.`, 413);
      }
      return;
    }
    folders.push(dest);
    if (folders.length > CROSS_MAX_FILES) throw new StoreError(`Too many folders to copy between storages in one step (limit ${CROSS_MAX_FILES})`, 413);
    for (const kid of await list(ctx, entry.path)) {
      if (kid.mount) continue;               // never descend into a nested mount
      await walk(kid, joinPath(dest, kid.name));
    }
  }
  await walk(src, to);
  for (const f of folders) await mkdir(ctx, f);
  for (const [e, dest] of files) {
    if ((await resolve(ctx, dest)).kind === 'd1' && e.size > ctx.maxFileSize) {
      throw new StoreError(`${e.name} is larger than the D1 file limit`, 413);
    }
    const body = e.size ? await openRead(ctx, e.path, e, 0, e.size - 1) : new Uint8Array(0);
    await writeFile(ctx, dest, body, { size: e.size, mime: e.mime });
  }
}

// ── Mount bookkeeping ───────────────────────────────────────────────────────
// A mount path must be a new folder path whose parent is an existing D1 folder.
export async function validateMountPath(ctx, path, selfId = null) {
  path = assertChildPath(path);
  const mounts = await getMounts(ctx);
  if (mounts.some((m) => m.path === path && m.id !== selfId)) throw new StoreError('Another mount uses that path', 409);
  const parent = parentOf(path);
  const rp = await resolve(ctx, parent);
  if (rp.kind !== 'd1' || (selfId && rp.mount && rp.mount.id === selfId)) throw new StoreError('Mounts cannot be nested inside other mounts', 400);
  const pn = await store.getNode(ctx.db, parent);
  if (!pn || !pn.is_folder) throw new StoreError('Parent folder must exist', 409);
  if (await store.getNode(ctx.db, path)) throw new StoreError('A file or folder already exists at that path — choose a new folder name', 409);
  return path;
}

async function relocateMount(ctx, m, to) {
  to = await validateMountPath(ctx, to, m.id);
  if ((to + '/').startsWith(m.path + '/')) throw new StoreError('Cannot move into itself', 400);
  await ctx.db.prepare('UPDATE mounts SET path = ?, name = CASE WHEN name = ? THEN ? ELSE name END, updated_at = ? WHERE id = ?')
    .bind(to, baseName(m.path), baseName(to), Date.now(), m.id).run();
  invalidateMounts(ctx);
}

// ── Uploads (D1 pieces or mount sessions) ───────────────────────────────────
export async function uploadInit(ctx, path, size, mime) {
  path = assertChildPath(path);
  size = Number(size) || 0;
  const r = await resolve(ctx, path);
  if (r.kind === 'd1') {
    const id = await store.beginUpload(ctx.db, path, mime, size, { maxSize: ctx.maxFileSize });
    return { id, pieceSize: D1_PIECE, mode: 'pieces', backend: 'd1' };
  }
  if (r.rel === '/') throw new StoreError('A mounted storage exists at that path', 409);
  await ensureParentFolder(ctx, path);
  const prev = await r.driver.stat(r.rel);
  if (prev && prev.type === 'folder') throw new StoreError('A folder exists at that path', 409);
  const init = await r.driver.uploadInit(r.rel, size, mime || store.guessMime(path));
  const id = 'u' + randomToken(15);
  const t = Date.now();
  await ensureSchema(ctx.db);
  const stale = await ctx.db.prepare('SELECT * FROM uploads WHERE created_at < ? LIMIT 20').bind(t - UPLOAD_TTL_MS).all();
  const stmts = [];
  for (const s of stale.results) {
    await abortRemote(ctx, s);
    stmts.push(ctx.db.prepare('DELETE FROM upload_parts WHERE upload_id = ?').bind(s.id));
    stmts.push(ctx.db.prepare('DELETE FROM uploads WHERE id = ?').bind(s.id));
  }
  stmts.push(ctx.db.prepare('INSERT INTO uploads (id, mount_id, path, remote_id, piece_size, size, mime, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(id, r.mount.id, path, init.remote_id, init.piece_size, size, mime || store.guessMime(path), t));
  await ctx.db.batch(stmts);
  return { id, pieceSize: init.piece_size, mode: init.mode, backend: r.mount.type };
}

// Best effort: release the remote side of an upload session (S3 AbortMultipartUpload).
async function abortRemote(ctx, up) {
  try {
    if (!up.remote_id) return;
    const m = (await getMounts(ctx)).find((x) => x.id === up.mount_id);
    if (!m || m.type !== 's3') return;
    const driver = await driverFor(ctx, m);
    const rel = up.path === m.path ? '/' : up.path.slice(m.path.length);
    await driver.uploadAbort({ ...up, rel });
  } catch { /* mount gone / unreachable: S3 lifecycle rules can clean up */ }
}

async function dropUploadRows(ctx, id) {
  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM upload_parts WHERE upload_id = ?').bind(id),
    ctx.db.prepare('DELETE FROM uploads WHERE id = ?').bind(id),
  ]);
}

// Cancel an upload: the staged D1 node + chunks, or the mount session (+ S3 parts).
export async function uploadAbort(ctx, id) {
  if (/^\d+$/.test(String(id))) return store.abortUpload(ctx.db, Number(id));
  await ensureSchema(ctx.db);
  const up = await ctx.db.prepare('SELECT * FROM uploads WHERE id = ?').bind(String(id)).first();
  if (!up) return false;
  await abortRemote(ctx, up);
  await dropUploadRows(ctx, up.id);
  return true;
}

async function loadUpload(ctx, id) {
  await ensureSchema(ctx.db);
  const up = await ctx.db.prepare('SELECT * FROM uploads WHERE id = ?').bind(String(id)).first();
  if (!up) throw new StoreError('Upload session not found', 404);
  const r = await resolve(ctx, up.path);
  if (r.kind !== 'mount' || r.mount.id !== up.mount_id) throw new StoreError('Upload target moved', 409);
  return { up: { ...up, rel: r.rel }, r };
}

// body: the request (stream for single-mode, buffered for pieces)
export async function uploadPiece(ctx, id, seq, request) {
  if (/^\d+$/.test(String(id))) {
    if (Number(request.headers.get('content-length')) > store.PIECE_MAX) {
      throw new StoreError(`Piece too large (max ${store.PIECE_MAX} bytes)`, 413);
    }
    const buf = new Uint8Array(await request.arrayBuffer());
    if (!buf.byteLength) throw new StoreError('Empty chunk', 400);
    await store.putPiece(ctx.db, Number(id), seq, buf);
    return buf.byteLength;
  }
  const { up, r } = await loadUpload(ctx, id);
  if (!Number.isInteger(seq) || seq < 0) throw new StoreError('Bad seq', 400);
  if (r.mount.type === 'webdav') {
    if (seq !== 0) throw new StoreError('Single-request upload expects seq=0', 400);
    const len = Number(request.headers.get('content-length'));
    const size = Number.isFinite(len) && request.headers.has('content-length') ? len : up.size;
    if (size !== up.size) throw new StoreError(`Size mismatch: sending ${size}, expected ${up.size}`, 400);
    await r.driver.write(up.rel, size ? request.body : new Uint8Array(0), size, up.mime);
    await ctx.db.prepare('INSERT OR REPLACE INTO upload_parts (upload_id, part_no, etag, size) VALUES (?,?,?,?)')
      .bind(up.id, 0, 'single', size).run();
    return size;
  }
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.byteLength) throw new StoreError('Empty chunk', 400);
  if (buf.byteLength > up.piece_size) throw new StoreError(`Piece too large (max ${up.piece_size} bytes)`, 413);
  const etag = await r.driver.uploadPart(up, seq, buf);
  await ctx.db.prepare('INSERT OR REPLACE INTO upload_parts (upload_id, part_no, etag, size) VALUES (?,?,?,?)')
    .bind(up.id, seq, etag, buf.byteLength).run();
  return buf.byteLength;
}

export async function uploadFinish(ctx, id, size) {
  size = Number(size) || 0;
  if (/^\d+$/.test(String(id))) {
    return (await store.finishUpload(ctx.db, Number(id), size)).size;
  }
  const { up, r } = await loadUpload(ctx, id);
  const parts = (await ctx.db.prepare('SELECT part_no, etag, size FROM upload_parts WHERE upload_id = ? ORDER BY part_no')
    .bind(up.id).all()).results;
  const got = parts.reduce((a, p) => a + p.size, 0);
  try {
    if (got !== size || size !== up.size) {
      throw new StoreError(`Upload incomplete: server has ${got} of ${up.size} bytes`, 400);
    }
    if (r.mount.type === 'webdav') {
      if (size === 0 && !parts.length) await r.driver.write(up.rel, new Uint8Array(0), 0, up.mime);
    } else {
      parts.forEach((p, i) => { if (p.part_no !== i) throw new StoreError(`Missing part ${i}`, 400); });
      await r.driver.uploadComplete(up, parts);
    }
  } catch (e) {
    // A verification failure is final: release the S3 parts and the session.
    if (e instanceof StoreError && e.status < 500) { await abortRemote(ctx, up); await dropUploadRows(ctx, up.id); }
    throw e;
  }
  await dropUploadRows(ctx, up.id);
  return size;
}
