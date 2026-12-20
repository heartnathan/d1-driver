// ─────────────────────────────────────────────────────────────────────────────
// http.js — shared HTTP helpers: Range / conditional requests, stream utils.
// ─────────────────────────────────────────────────────────────────────────────

export function httpDate(ms) {
  const d = new Date(Number(ms) || 0);
  return (Number.isNaN(d.getTime()) ? new Date(0) : d).toUTCString();
}

export function etagFor(entry) {
  if (entry.etag) return entry.etag.startsWith('"') || entry.etag.startsWith('W/') ? entry.etag : `"${entry.etag}"`;
  return `"${entry.size}-${entry.updated_at}"`;
}

// Parse a single "bytes=" range. Returns:
//   null            → no (usable) Range header: serve the full body
//   'unsatisfiable' → 416
//   { start, end }  → inclusive byte range
// Multi-range requests are answered with the full body (allowed by RFC 9110).
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!m) return null;
  const spec = m[1].trim();
  if (spec.includes(',')) return null;
  const r = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (!r || (r[1] === '' && r[2] === '')) return null;
  let start, end;
  if (r[1] === '') {                       // suffix: last N bytes
    const n = Number(r[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(r[1]);
    end = r[2] === '' ? size - 1 : Math.min(Number(r[2]), size - 1);
    if (r[2] !== '' && Number(r[2]) < start) return null; // invalid → ignore
  }
  if (start >= size || size === 0) return 'unsatisfiable';
  return { start, end };
}

function etagMatches(list, etag) {
  if (!list) return false;
  if (list.trim() === '*') return true;
  const weak = (s) => s.trim().replace(/^W\//, '');
  return list.split(',').some((t) => weak(t) === weak(etag));
}

const RISKY_INLINE = /^(text\/html|application\/xhtml|image\/svg|application\/xml|text\/xml)/i;

// Serve a file with full HTTP semantics.
//   entry  : { name, size, mime, updated_at, etag? }
//   open(start, end) → Promise<ReadableStream|Uint8Array|ArrayBuffer> (end inclusive)
//   opts   : { disposition: 'inline'|'attachment', cache, headers, onBody(range),
//              maxRange: cap on bytes per 206 answer (0 = none). A shorter 206 than
//              requested is valid HTTP; media players and our client continue
//              with the next range. Used to bound per-request CPU for D1 files. }
export async function serveEntry(request, entry, open, opts = {}) {
  const size = Number(entry.size) || 0;
  const etag = etagFor(entry);
  const lastMod = httpDate(entry.updated_at);
  const mime = entry.mime || 'application/octet-stream';
  const fname = encodeURIComponent(entry.name || 'download');
  const headers = new Headers({
    'content-type': mime,
    'accept-ranges': 'bytes',
    etag,
    'last-modified': lastMod,
    'content-disposition': `${opts.disposition || 'inline'}; filename*=UTF-8''${fname}`,
    'cache-control': opts.cache || 'private, no-cache',
    'x-content-type-options': 'nosniff',
  });
  // Never let user-supplied HTML/SVG run scripts on this origin.
  if (RISKY_INLINE.test(mime)) headers.set('content-security-policy', 'sandbox');
  for (const [k, v] of Object.entries(opts.headers || {})) headers.set(k, v);

  // Conditional GET
  const inm = request.headers.get('if-none-match');
  if (inm ? etagMatches(inm, etag) : notModifiedSince(request.headers.get('if-modified-since'), entry.updated_at)) {
    headers.delete('content-type');
    headers.delete('content-disposition');
    return new Response(null, { status: 304, headers });
  }

  let range = parseRange(request.headers.get('range'), size);
  const ifRange = request.headers.get('if-range');
  if (range && ifRange) {
    const ok = ifRange.trim().startsWith('"') || ifRange.trim().startsWith('W/')
      ? ifRange.trim() === etag
      : ifRange.trim() === lastMod;
    if (!ok) range = null;
  }
  if (range === 'unsatisfiable') {
    headers.set('content-range', `bytes */${size}`);
    headers.delete('content-disposition');
    headers.set('content-type', 'text/plain; charset=utf-8');
    return new Response('416 Range Not Satisfiable', { status: 416, headers });
  }

  const start = range ? range.start : 0;
  let end = range ? range.end : size - 1;
  if (range && opts.maxRange > 0 && end - start + 1 > opts.maxRange) end = start + opts.maxRange - 1;
  const len = size === 0 ? 0 : end - start + 1;
  headers.set('content-length', String(len));
  if (range) headers.set('content-range', `bytes ${start}-${end}/${size}`);
  const status = range ? 206 : 200;

  if (request.method === 'HEAD') return new Response(null, { status, headers });
  if (opts.onBody) await opts.onBody({ start, end, partial: !!range });
  const body = len === 0 ? null : await open(start, end);
  return new Response(body, { status, headers });
}

function notModifiedSince(ims, updatedAt) {
  if (!ims) return false;
  const t = Date.parse(ims);
  if (Number.isNaN(t)) return false;
  return Math.floor((Number(updatedAt) || 0) / 1000) * 1000 <= t;
}

// Wrap a stream so exactly `length` bytes are emitted after skipping `skip`.
// Used when a backend ignores our Range header and answers 200 with the full body.
export function sliceStream(stream, skip, length) {
  let toSkip = skip;
  let left = length;
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(ctrl) {
      while (true) {
        if (left <= 0) { ctrl.close(); reader.cancel().catch(() => {}); return; }
        const { done, value } = await reader.read();
        if (done) { ctrl.close(); return; }
        let chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        if (toSkip) {
          if (chunk.byteLength <= toSkip) { toSkip -= chunk.byteLength; continue; }
          chunk = chunk.subarray(toSkip);
          toSkip = 0;
        }
        if (chunk.byteLength > left) chunk = chunk.subarray(0, left);
        left -= chunk.byteLength;
        ctrl.enqueue(chunk);
        return;
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

// Give a stream a known length so fetch() sends Content-Length instead of
// chunked encoding (S3 and many WebDAV servers require it). Falls back to
// buffering when FixedLengthStream is unavailable.
export async function fixedLengthBody(body, size) {
  if (body == null) return new Uint8Array(0);
  if (!(body instanceof ReadableStream)) return body;
  if (typeof FixedLengthStream === 'function') {
    // eslint-disable-next-line no-undef
    const fls = new FixedLengthStream(size);
    body.pipeTo(fls.writable).catch(() => {});
    return fls.readable;
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export async function readAll(body, max = Infinity) {
  if (body == null) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  const reader = body.getReader();
  const parts = [];
  let n = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { reader.cancel().catch(() => {}); throw Object.assign(new Error('Body too large'), { status: 413 }); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.byteLength; }
  return out;
}
