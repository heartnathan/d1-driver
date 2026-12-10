// ─────────────────────────────────────────────────────────────────────────────
// store.js — D1 data layer for D1 Drive.
// Files are split into CHUNK_SIZE blobs in table `chunks`; metadata in `nodes`.
// ─────────────────────────────────────────────────────────────────────────────

export const CHUNK_SIZE = 512 * 1024; // 512 KiB per D1 row — safely under limits
const INSERT_BATCH = 4;               // chunks per db.batch() (4 × 512KiB = 2MiB)
const PARAM_BATCH = 80;               // max bound params per statement (D1 limit: 100)
const READ_PAGE = 2;                  // chunk rows per SELECT when reading (2 × 512KiB = 1MiB)

// CPU budget: the D1 binding talks JSON to D1. A Uint8Array parameter is turned
// into a JS array of numbers (one element per byte) and BLOB results come back
// the same way, which costs ~25-75 ms CPU per MiB — far above the Workers Free
// plan's 10 ms/request limit and the cause of intermittent HTTP 503
// ("Worker exceeded CPU time limit", Cloudflare error 1102) on uploads and
// truncated downloads. So BLOBs cross the binding as hex text instead:
// writes bind a hex string and store unhex(?), reads SELECT hex(data).

// One HTTP upload piece = up to CHUNKS_PER_PIECE chunks. Chunk seq = pieceSeq *
// CHUNKS_PER_PIECE + i, so pieces can be uploaded in parallel / out of order.
export const CHUNKS_PER_PIECE = 2;
export const PIECE_MAX = CHUNKS_PER_PIECE * CHUNK_SIZE; // 1 MiB per upload request

// ── hex transport helpers ──────────────────────────────────────────────────
const HEX_PAIRS = (() => {               // byte → two ASCII hex chars as one little-endian u16
  const t = new Uint16Array(256);
  const c = '0123456789abcdef';
  for (let i = 0; i < 256; i++) t[i] = c.charCodeAt(i >> 4) | (c.charCodeAt(i & 15) << 8);
  return t;
})();
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const HEX_VAL = (() => {
  const t = new Uint8Array(256).fill(255);
  for (let i = 0; i < 16; i++) { t['0123456789abcdef'.charCodeAt(i)] = i; t['0123456789ABCDEF'.charCodeAt(i)] = i; }
  return t;
})();
const asciiDec = new TextDecoder();
const utf8enc = new TextEncoder();

export function toHex(bytes) {
  if (typeof bytes.toHex === 'function') return bytes.toHex();      // native (newer V8)
  const out = new Uint16Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = HEX_PAIRS[bytes[i]];
  const u8 = new Uint8Array(out.buffer);
  if (!LITTLE_ENDIAN) for (let i = 0; i < u8.length; i += 2) { const x = u8[i]; u8[i] = u8[i + 1]; u8[i + 1] = x; }
  return asciiDec.decode(u8);
}

export function fromHex(str) {
  if (typeof str !== 'string') return new Uint8Array(str || []);    // tolerate a raw BLOB
  if (typeof Uint8Array.fromHex === 'function') return Uint8Array.fromHex(str);
  const a = new Uint8Array(str.length);
  utf8enc.encodeInto(str, a);
  const out = new Uint8Array(a.length >> 1);
  for (let i = 0, j = 0; i < out.length; i++, j += 2) out[i] = (HEX_VAL[a[j]] << 4) | HEX_VAL[a[j + 1]];
  return out;
}

// Default max file size for D1-stored files (override with env MAX_FILE_MB).
// Downloads stream chunk by chunk now, but uploads/D1 storage still argue for
// keeping files modest: every MiB is two D1 rows.
export const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MiB
const MAX_FILE_MB_CAP = 2048;

export function maxFileSize(env) {
  const mb = Number(env && env.MAX_FILE_MB);
  if (!Number.isFinite(mb) || mb <= 0) return MAX_FILE_SIZE;
  return Math.floor(Math.min(mb, MAX_FILE_MB_CAP) * 1024 * 1024);
}
export const fmtMB = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;

// Rows being written by writeFile/copy live under this (never-listed) parent
// until they are swapped into place atomically.
// Chunked uploads stage under STAGE_UP (target path kept in `name`) until upload-finish.
const STAGE = '/.__stage__';
const STAGE_UP = STAGE + '/up-';
const STAGE_TTL_MS = 60 * 60 * 1000;     // since the last write to the staged node
export const isStagePath = (p) => p === STAGE || String(p).startsWith(STAGE + '/');
const rand = () => Math.random().toString(36).slice(2, 10);

export class StoreError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function now() { return Date.now(); }

// ── Path helpers ────────────────────────────────────────────────────────────
export function normPath(p) {
  if (p === null || p === undefined) return '/';
  p = String(p).replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!p.startsWith('/')) p = '/' + p;
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

export function parentOf(p) {
  p = normPath(p);
  if (p === '/') return null;
  const i = p.lastIndexOf('/');
  return i === 0 ? '/' : p.slice(0, i);
}

export function baseName(p) {
  p = normPath(p);
  if (p === '/') return '';
  return p.slice(p.lastIndexOf('/') + 1);
}

export function joinPath(parent, name) {
  parent = normPath(parent);
  return parent === '/' ? '/' + name : parent + '/' + name;
}

const NAME_RE = /[\/\x00-\x1f]/;
export function assertName(name) {
  name = String(name ?? '').trim();
  if (!name || name === '.' || name === '..' || NAME_RE.test(name) || name.length > 255) {
    throw new StoreError('Invalid name', 400);
  }
  return name;
}

export function assertChildPath(path) {
  path = normPath(path);
  if (path === '/') throw new StoreError('Reserved path', 400);
  if (path.length > 1024) throw new StoreError('Path too long', 400);
  if (isStagePath(path)) throw new StoreError('Reserved path', 400);
  assertName(baseName(path));
  return path;
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => '\\' + c);
}

// ── Reads ───────────────────────────────────────────────────────────────────
export async function getNode(db, path) {
  path = normPath(path);
  if (path === '/') {
    return { id: 0, path: '/', parent_path: '', name: '', is_folder: 1,
             size: 0, mime: '', created_at: 0, updated_at: 0 };
  }
  if (isStagePath(path)) return null;      // staging area is never visible
  return await db.prepare('SELECT * FROM nodes WHERE path = ?').bind(path).first();
}

export async function listChildren(db, path) {
  path = normPath(path);
  const r = await db.prepare(
    'SELECT path, name, is_folder, size, mime, created_at, updated_at ' +
    'FROM nodes WHERE parent_path = ? ' +
    'ORDER BY is_folder DESC, name COLLATE NOCASE'
  ).bind(path).all();
  return r.results;
}

export async function listAllFolders(db) {
  const r = await db.prepare(
    "SELECT path FROM nodes WHERE is_folder = 1 ORDER BY path"
  ).all();
  return ['/', ...r.results.map((r) => r.path)];
}

export async function getUsage(db) {
  const f = await db.prepare(
    "SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM nodes WHERE is_folder = 0 AND parent_path != ?"
  ).bind(STAGE).first();
  const d = await db.prepare(
    "SELECT COUNT(*) AS folders FROM nodes WHERE is_folder = 1"
  ).first();
  return { files: f.files, bytes: f.bytes, folders: d.folders };
}

async function selectSubtree(db, path) {
  path = normPath(path);
  const like = escapeLike(path) + '/%';
  const r = await db.prepare(
    "SELECT * FROM nodes WHERE path = ? OR path LIKE ? ESCAPE '\\' ORDER BY path"
  ).bind(path, like).all();
  return r.results;
}

// ── Folder operations ───────────────────────────────────────────────────────
async function mustBeFolder(db, path) {
  const n = await getNode(db, path);
  if (!n) throw new StoreError(`Folder not found: ${path}`, 409);
  if (!n.is_folder) throw new StoreError(`Not a folder: ${path}`, 409);
  return n;
}

export async function createFolder(db, path) {
  path = assertChildPath(path);
  const existing = await getNode(db, path);
  if (existing) throw new StoreError('Already exists', 409);
  await mustBeFolder(db, parentOf(path));
  const t = now();
  await db.prepare(
    'INSERT INTO nodes (path, parent_path, name, is_folder, size, mime, created_at, updated_at) ' +
    'VALUES (?, ?, ?, 1, 0, ?, ?, ?)'
  ).bind(path, normPath(parentOf(path)), baseName(path), '', t, t).run();
}

// Create every missing folder along a path (like mkdir -p).
export async function mkdirp(db, path) {
  path = normPath(path);
  if (path === '/') return;
  const segs = path.split('/').filter(Boolean);
  let cur = '';
  for (const seg of segs) {
    cur += '/' + seg;
    const n = await getNode(db, cur);
    if (!n) await createFolder(db, cur);
    else if (!n.is_folder) throw new StoreError(`A file exists at ${cur}`, 409);
  }
}

// ── File write (chunked) ────────────────────────────────────────────────────
async function insertChunks(db, nodeId, bytes) {
  const total = Math.ceil(bytes.byteLength / CHUNK_SIZE) || 0;
  let batch = [];
  for (let seq = 0; seq < total; seq++) {
    batch.push(db.prepare('INSERT INTO chunks (node_id, seq, data) VALUES (?, ?, unhex(?))')
      .bind(nodeId, seq, toHex(bytes.subarray(seq * CHUNK_SIZE, (seq + 1) * CHUNK_SIZE))));
    if (batch.length >= INSERT_BATCH) { await db.batch(batch); batch = []; }
  }
  if (batch.length) await db.batch(batch);
}

async function dropChunks(db, nodeId) {
  await db.prepare('DELETE FROM chunks WHERE node_id = ?').bind(nodeId).run();
}

// Remove staged rows (writeFile / chunked uploads) not touched for STAGE_TTL_MS.
export async function gcStage(db, t = now()) {
  await db.batch([
    db.prepare('DELETE FROM chunks WHERE node_id IN (SELECT id FROM nodes WHERE parent_path = ? AND updated_at < ?)')
      .bind(STAGE, t - STAGE_TTL_MS),
    db.prepare('DELETE FROM nodes WHERE parent_path = ? AND updated_at < ?').bind(STAGE, t - STAGE_TTL_MS),
  ]);
}

// ── Chunked upload (web UI) ─────────────────────────────────────────────────
// begin → piece × N (parallel, any order) → finish | abort.
// The upload is written to a hidden staged node; an existing file at the
// target stays untouched (and readable) until finishUpload verifies the byte
// count and swaps the new node in, in one transaction.
export async function beginUpload(db, path, mime, size, { maxSize = MAX_FILE_SIZE } = {}) {
  path = assertChildPath(path);
  size = Number(size);
  if (!Number.isSafeInteger(size) || size < 0) throw new StoreError('Bad size', 400);
  if (size > maxSize) throw new StoreError(`Max file size is ${fmtMB(maxSize)}`, 413);
  await mustBeFolder(db, parentOf(path));
  const prev = await getNode(db, path);
  if (prev && prev.is_folder) throw new StoreError('A folder exists at that path', 409);
  const t = now();
  await gcStage(db, t);
  const r = await db.prepare(
    'INSERT INTO nodes (path, parent_path, name, is_folder, size, mime, created_at, updated_at) ' +
    'VALUES (?, ?, ?, 0, ?, ?, ?, ?) RETURNING id'
  ).bind(`${STAGE_UP}${t}-${rand()}`, STAGE, path, size, mime || guessMime(path), t, t).first();
  return r.id;
}

async function stagedUpload(db, id) {
  const n = await db.prepare('SELECT * FROM nodes WHERE id = ?').bind(id).first();
  if (!n || n.is_folder || !String(n.path).startsWith(STAGE_UP)) {
    throw new StoreError('Upload session not found (expired or aborted) — please upload again', 404);
  }
  return n;
}

// Store one upload piece (<= PIECE_MAX). It is split into 512 KiB rows because a
// single D1 row/BLOB cannot exceed ~2 MB. Re-sending a piece replaces it.
export async function putPiece(db, id, pieceSeq, bytes) {
  if (bytes.byteLength > PIECE_MAX) {
    throw new StoreError(`Piece too large (max ${PIECE_MAX} bytes)`, 413);
  }
  if (!Number.isInteger(pieceSeq) || pieceSeq < 0) throw new StoreError('Bad seq', 400);
  const n = await stagedUpload(db, id);
  if (bytes.byteLength > n.size || pieceSeq * CHUNKS_PER_PIECE > 1e6) {
    throw new StoreError('Piece outside the declared file size', 400);
  }
  const stmts = [];
  for (let i = 0; i * CHUNK_SIZE < bytes.byteLength; i++) {
    stmts.push(
      db.prepare('INSERT OR REPLACE INTO chunks (node_id, seq, data) VALUES (?, ?, unhex(?))')
        .bind(id, pieceSeq * CHUNKS_PER_PIECE + i,
              toHex(bytes.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, bytes.byteLength)))));
  }
  stmts.push(db.prepare('UPDATE nodes SET updated_at = ? WHERE id = ?').bind(now(), id));
  await db.batch(stmts);
}

// Drop a staged upload and its chunks. Idempotent.
export async function abortUpload(db, id) {
  const n = await db.prepare('SELECT id, path FROM nodes WHERE id = ?').bind(id).first();
  if (!n || !String(n.path).startsWith(STAGE_UP)) return false;
  await db.batch([
    db.prepare('DELETE FROM chunks WHERE node_id = ?').bind(id),
    db.prepare('DELETE FROM nodes WHERE id = ?').bind(id),
  ]);
  return true;
}

// Verify the received bytes, then atomically replace/create the target file.
// A verification failure discards the staged upload (nothing becomes visible).
export async function finishUpload(db, id, expectedSize) {
  const n = await stagedUpload(db, id);
  expectedSize = Number(expectedSize);
  try {
    if (expectedSize !== n.size) throw new StoreError(`Size mismatch: declared ${n.size} bytes, finishing with ${expectedSize}`, 400);
    const agg = await db.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)),0) AS bytes FROM chunks WHERE node_id = ?'
    ).bind(id).first();
    if (agg.bytes !== expectedSize) {
      throw new StoreError(`Upload incomplete: server has ${agg.bytes} of ${expectedSize} bytes`, 400);
    }
    const target = assertChildPath(n.name);
    await mustBeFolder(db, parentOf(target));
    const prev = await getNode(db, target);
    if (prev && prev.is_folder) throw new StoreError('A folder exists at that path', 409);
    const t = now();
    const stmts = [];
    if (prev) {
      stmts.push(db.prepare('DELETE FROM chunks WHERE node_id = ?').bind(prev.id));
      stmts.push(db.prepare('DELETE FROM nodes WHERE id = ?').bind(prev.id));
    }
    stmts.push(db.prepare(
      'UPDATE nodes SET path = ?, parent_path = ?, name = ?, size = ?, created_at = ?, updated_at = ? WHERE id = ? AND path = ?'
    ).bind(target, normPath(parentOf(target)), baseName(target), expectedSize,
           (prev && prev.created_at) || n.created_at, t, id, n.path));
    await db.batch(stmts);
    return { path: target, size: expectedSize, updated_at: t };
  } catch (e) {
    if (e instanceof StoreError) { try { await abortUpload(db, id); } catch { /* best effort */ } }
    throw e;
  }
}

// Whole-file write from a buffer or a ReadableStream.
// The new content is staged under a hidden parent, verified, and then swapped in
// with the old file removal inside one batch (transaction), so a failure midway
// never leaves a half-written or missing file. Streams are consumed in 512 KiB
// rows, so a stream never has to fit in memory.
export async function writeFile(db, path, body, mime, { maxSize = MAX_FILE_SIZE } = {}) {
  path = assertChildPath(path);
  const declared = body instanceof ReadableStream ? null
    : (body && body.byteLength !== undefined ? body.byteLength : 0);
  if (declared !== null && declared > maxSize) throw new StoreError(`File too large (max ${fmtMB(maxSize)})`, 413);
  await mustBeFolder(db, parentOf(path));
  const prev = await getNode(db, path);
  if (prev && prev.is_folder) throw new StoreError('A folder exists at that path', 409);

  const t = now();
  await gcStage(db, t);   // opportunistic cleanup of abandoned staging rows

  const stagePath = `${STAGE}/${t}-${rand()}`;
  const r = await db.prepare(
    'INSERT INTO nodes (path, parent_path, name, is_folder, size, mime, created_at, updated_at) ' +
    'VALUES (?, ?, ?, 0, ?, ?, ?, ?) RETURNING id'
  ).bind(stagePath, STAGE, baseName(path), declared || 0, mime || guessMime(path),
         (prev && prev.created_at) || t, t).first();
  const id = r.id;
  let written = 0;
  try {
    if (body instanceof ReadableStream) written = await insertStream(db, id, body, maxSize);
    else {
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(body || new ArrayBuffer(0));
      await insertChunks(db, id, bytes);
      written = bytes.byteLength;
    }
    const agg = await db.prepare(
      'SELECT COALESCE(SUM(LENGTH(data)),0) AS bytes FROM chunks WHERE node_id = ?'
    ).bind(id).first();
    if (agg.bytes !== written) throw new StoreError('Write verification failed', 500);
  } catch (e) {
    try { await dropChunks(db, id); await deleteRow(db, id); } catch { /* best effort */ }
    throw e;
  }
  const stmts = [];
  if (prev) {
    stmts.push(db.prepare('DELETE FROM chunks WHERE node_id = ?').bind(prev.id));
    stmts.push(db.prepare('DELETE FROM nodes WHERE id = ?').bind(prev.id));
  }
  const t2 = now();
  stmts.push(db.prepare('UPDATE nodes SET path = ?, parent_path = ?, name = ?, size = ?, updated_at = ? WHERE id = ?')
    .bind(path, normPath(parentOf(path)), baseName(path), written, t2, id));
  await db.batch(stmts);
  return { id, size: written, updated_at: t2 };
}

// Consume a stream into CHUNK_SIZE rows (8 rows per batch).
async function insertStream(db, nodeId, stream, maxSize) {
  const reader = stream.getReader();
  let buf = new Uint8Array(CHUNK_SIZE);
  let fill = 0, seq = 0, total = 0;
  let batch = [];
  const flushRow = () => {
    batch.push(db.prepare('INSERT INTO chunks (node_id, seq, data) VALUES (?, ?, unhex(?))')
      .bind(nodeId, seq++, toHex(buf.subarray(0, fill))));
    fill = 0;
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    let v = value instanceof Uint8Array ? value : new Uint8Array(value);
    total += v.byteLength;
    if (total > maxSize) {
      reader.cancel().catch(() => {});
      throw new StoreError(`File too large (max ${fmtMB(maxSize)})`, 413);
    }
    while (v.byteLength) {
      const n = Math.min(CHUNK_SIZE - fill, v.byteLength);
      buf.set(v.subarray(0, n), fill);
      fill += n;
      v = v.subarray(n);
      if (fill === CHUNK_SIZE) {
        flushRow();
        if (batch.length >= INSERT_BATCH) { await db.batch(batch); batch = []; }
      }
    }
  }
  if (fill) flushRow();
  if (batch.length) await db.batch(batch);
  return total;
}

// ── File read ───────────────────────────────────────────────────────────────
export async function readFile(db, path) {
  const node = await getNode(db, path);
  if (!node) throw new StoreError('Not found', 404);
  if (node.is_folder) throw new StoreError('Is a folder', 400);
  // Pre-allocate the output buffer and fill it page by page, so the file is
  // never held in memory twice (Pages Functions: 128 MB limit).
  let out = new Uint8Array(node.size || 0);
  let o = 0;
  let offset = 0;
  while (true) {
    const page = await db.prepare(
      'SELECT hex(data) AS h FROM chunks WHERE node_id = ? ORDER BY seq LIMIT ? OFFSET ?'
    ).bind(node.id, READ_PAGE, offset).all();
    for (const row of page.results) {
      const part = fromHex(row.h);
      if (o + part.length > out.length) {           // size metadata off: grow
        const bigger = new Uint8Array(o + part.length);
        bigger.set(out.subarray(0, o));
        out = bigger;
      }
      out.set(part, o);
      o += part.length;
    }
    if (page.results.length < READ_PAGE) break;
    offset += READ_PAGE;
  }
  if (o !== out.length) out = out.subarray(0, o);
  return { node, bytes: out };
}

// ── Streaming / ranged read ─────────────────────────────────────────────────
// Chunk layout per file version, cached per isolate. A "uniform" file has
// seq 0..n-1, every row CHUNK_SIZE except the last, so the chunk holding byte
// `offset` is simply floor(offset / CHUNK_SIZE). Anything else (e.g. files
// uploaded in small out-of-band pieces) falls back to the measured offsets.
const layoutCache = new Map();
async function chunkLayout(db, node) {
  const key = `${node.id}:${node.updated_at}:${node.size}`;
  const hit = layoutCache.get(key);
  if (hit) return hit;
  const r = await db.prepare(
    'SELECT seq, LENGTH(data) AS len FROM chunks WHERE node_id = ? ORDER BY seq'
  ).bind(node.id).all();
  const rows = r.results;
  const last = rows.length - 1;
  const uniform = rows.every((row, i) => row.seq === i &&
    (i === last ? row.len > 0 && row.len <= CHUNK_SIZE : row.len === CHUNK_SIZE));
  let off = 0;
  const map = rows.map((row) => { const e = { seq: row.seq, off, len: row.len }; off += row.len; return e; });
  const layout = { uniform, map, total: off };
  if (layoutCache.size > 200) layoutCache.clear();
  layoutCache.set(key, layout);
  return layout;
}

// Returns a ReadableStream of bytes [start, end] (inclusive) of a D1 file,
// fetching READ_PAGE chunk rows per query.
export async function openRange(db, node, start, end) {
  const layout = await chunkLayout(db, node);
  end = Math.min(end, layout.total - 1);
  if (end < start) return new ReadableStream({ start(c) { c.close(); } });
  let idx;
  if (layout.uniform) idx = Math.floor(start / CHUNK_SIZE);
  else {
    idx = layout.map.findIndex((e) => start >= e.off && start < e.off + e.len);
    if (idx < 0) throw new StoreError('Range outside file', 416);
  }
  let pos = layout.map[idx].off;   // file offset of the next row we will receive
  let nextSeq = layout.map[idx].seq;
  let i = idx;
  return new ReadableStream({
    async pull(ctrl) {
      if (pos > end) { ctrl.close(); return; }
      const page = await db.prepare(
        'SELECT seq, hex(data) AS h FROM chunks WHERE node_id = ? AND seq >= ? ORDER BY seq LIMIT ?'
      ).bind(node.id, nextSeq, READ_PAGE).all();
      if (!page.results.length) { ctrl.error(new StoreError('File data missing', 500)); return; }
      for (const row of page.results) {
        const exp = layout.map[i];
        const data = fromHex(row.h);
        if (!exp || exp.seq !== row.seq || exp.len !== data.byteLength) {
          ctrl.error(new StoreError('File changed while reading', 409));
          return;
        }
        const from = Math.max(0, start - pos);
        const to = Math.min(data.byteLength, end - pos + 1);
        if (to > from) ctrl.enqueue(data.subarray(from, to));
        pos += data.byteLength;
        nextSeq = row.seq + 1;
        i++;
        if (pos > end) { ctrl.close(); return; }
      }
    },
  });
}

// ── Delete / Move / Copy (recursive) ────────────────────────────────────────
async function deleteRow(db, id) {
  await db.prepare('DELETE FROM nodes WHERE id = ?').bind(id).run();
}

export async function deleteNode(db, path) {
  path = assertChildPath(path);
  const subtree = await selectSubtree(db, path);
  if (!subtree.length) throw new StoreError('Not found', 404);
  const ids = subtree.map((r) => r.id);
  const stmts = [];
  for (let i = 0; i < ids.length; i += PARAM_BATCH) {
    const slice = ids.slice(i, i + PARAM_BATCH);
    stmts.push(db.prepare(
      `DELETE FROM chunks WHERE node_id IN (${slice.map(() => '?').join(',')})`
    ).bind(...slice));
  }
  for (let i = 0; i < ids.length; i += PARAM_BATCH) {
    const slice = ids.slice(i, i + PARAM_BATCH);
    stmts.push(db.prepare(
      `DELETE FROM nodes WHERE id IN (${slice.map(() => '?').join(',')})`
    ).bind(...slice));
  }
  await db.batch(stmts);
}

export async function moveNode(db, from, to) {
  from = assertChildPath(from);
  to = assertChildPath(to);
  if (from === to) return;
  if ((to + '/').startsWith(from + '/')) throw new StoreError('Cannot move into itself', 400);
  const src = await getNode(db, from);
  if (!src) throw new StoreError('Source not found', 404);
  await mustBeFolder(db, parentOf(to));

  const dest = await getNode(db, to);
  if (dest && !!dest.is_folder !== !!src.is_folder) {
    throw new StoreError('Target exists with a different type', 409);
  }
  if (dest && dest.is_folder) {
    // Merge not supported for folders — keep it predictable.
    throw new StoreError('Target folder already exists', 409);
  }

  const subtree = await selectSubtree(db, from);
  const stmts = [];
  if (dest) { // overwrite an existing file: removed in the same transaction as the rename
    stmts.push(db.prepare('DELETE FROM chunks WHERE node_id = ?').bind(dest.id));
    stmts.push(db.prepare('DELETE FROM nodes WHERE id = ?').bind(dest.id));
  }
  for (const row of subtree) {
    const newPath = to + row.path.slice(from.length);
    const newParent = newPath === to ? normPath(parentOf(to)) : parentOf(newPath);
    const newName = newPath === to ? baseName(to) : row.name;
    stmts.push(db.prepare('UPDATE nodes SET path=?, parent_path=?, name=? WHERE id=?')
      .bind(newPath, newParent, newName, row.id));
  }
  // One transaction when it fits; very large trees are applied in slices.
  for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400));
}

// Copy a file or a whole folder tree. With { overwrite: true } an existing
// *file* at the destination is replaced atomically; folders must be removed by
// the caller first.
export async function copyNode(db, from, to, { overwrite = false } = {}) {
  from = assertChildPath(from);
  to = assertChildPath(to);
  if (from === to) return 0;
  if ((to + '/').startsWith(from + '/')) throw new StoreError('Cannot copy into itself', 400);
  const src = await getNode(db, from);
  if (!src) throw new StoreError('Source not found', 404);
  await mustBeFolder(db, parentOf(to));
  const dest = await getNode(db, to);
  if (dest && !!dest.is_folder !== !!src.is_folder) throw new StoreError('Target exists with a different type', 409);
  if (dest && (!overwrite || dest.is_folder)) throw new StoreError('Target already exists', 409);

  const t = now();
  const insNode = (path, parent, name, row) => db.prepare(
    'INSERT INTO nodes (path, parent_path, name, is_folder, size, mime, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(path, parent, name, row.is_folder, row.size, row.mime, row.created_at || t, t);
  const insChunks = (newPath, oldId) => db.prepare(
    'INSERT INTO chunks (node_id, seq, data) ' +
    'SELECT (SELECT id FROM nodes WHERE path = ?), seq, data FROM chunks WHERE node_id = ?'
  ).bind(newPath, oldId);

  // Single file replacing an existing file: stage, then swap — all in one batch.
  if (dest) {
    const stagePath = `${STAGE}/${t}-${rand()}`;
    await db.batch([
      insNode(stagePath, STAGE, baseName(to), src),
      insChunks(stagePath, src.id),
      db.prepare('DELETE FROM chunks WHERE node_id = ?').bind(dest.id),
      db.prepare('DELETE FROM nodes WHERE id = ?').bind(dest.id),
      db.prepare('UPDATE nodes SET path = ?, parent_path = ?, name = ? WHERE path = ?')
        .bind(to, normPath(parentOf(to)), baseName(to), stagePath),
    ]);
    return 1;
  }

  const subtree = await selectSubtree(db, from);
  const stmts = [];
  for (const row of subtree) {
    const newPath = to + row.path.slice(from.length);
    const newParent = newPath === to ? normPath(parentOf(to)) : parentOf(newPath);
    const newName = newPath === to ? baseName(to) : row.name;
    stmts.push(insNode(newPath, newParent, newName, row));
    if (!row.is_folder) stmts.push(insChunks(newPath, row.id));
  }
  // ~20 files per round trip keeps us far below the 50-queries-per-request limit.
  for (let i = 0; i < stmts.length; i += 40) await db.batch(stmts.slice(i, i + 40));
  return subtree.length;
}

// ── Mime sniffing (best effort by extension) ────────────────────────────────
const MIME_MAP = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', log: 'text/plain',
  html: 'text/html', htm: 'text/html', css: 'text/css',
  js: 'text/javascript', mjs: 'text/javascript', ts: 'text/typescript',
  json: 'application/json', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp',
  avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export function guessMime(nameOrPath) {
  const ext = String(nameOrPath).split('.').pop().toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}
