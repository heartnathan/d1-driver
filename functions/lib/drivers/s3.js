// ─────────────────────────────────────────────────────────────────────────────
// S3-compatible storage driver (AWS S3, Cloudflare R2, Backblaze B2, MinIO,
// Wasabi, …). Own SigV4 implementation on WebCrypto, regex XML parsing, no deps.
// Paths given to the driver ("rel") are '/'-rooted and relative to the mount.
// ─────────────────────────────────────────────────────────────────────────────
import { StoreError, guessMime, baseName } from '../store.js';
import { hex, sha256, hmac, md5, b64 } from '../crypto.js';
import { sliceStream, fixedLengthBody } from '../http.js';

const enc = new TextEncoder();
export const S3_PIECE = 8 * 1024 * 1024;      // multipart part size (min 5 MiB except last)
const MAX_PARTS = 10000;
const LIST_PAGES = 50;                        // ListObjectsV2 pages per call (×1000 keys)
const TREE_LIMIT = 1000;                      // objects for recursive copy

// RFC 3986 encoding (what SigV4 expects); keepSlash for object keys.
export function rfc3986(s, keepSlash = false) {
  const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return keepSlash ? e.replace(/%2F/g, '/') : e;
}

export function xmlUnescape(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const l = e.toLowerCase();
    if (l === 'amp') return '&'; if (l === 'lt') return '<'; if (l === 'gt') return '>';
    if (l === 'quot') return '"'; if (l === 'apos') return "'";
    return String.fromCodePoint(l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
  });
}
const xmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const tag = (xml, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? xmlUnescape(m[1]) : null; };
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);

function amzDates(d = new Date()) {
  const iso = d.toISOString().replace(/[:-]|\.\d{3}/g, '');   // 20240101T000000Z
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export class S3Driver {
  constructor(cfg) {
    this.cfg = cfg;
    this.region = (cfg.region || 'us-east-1').trim();
    let ep = (cfg.endpoint || '').trim() || `https://s3.${this.region}.amazonaws.com`;
    if (!/^https?:\/\//i.test(ep)) ep = 'https://' + ep;
    this.endpoint = new URL(ep);
    this.bucket = String(cfg.bucket || '').trim();
    let p = String(cfg.prefix || '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
    this.prefix = p ? p + '/' : '';
    this.pathStyle = !!cfg.pathStyle;
    this.supportsDirect = true;
    if (!this.bucket) throw new StoreError('S3: bucket is required', 400);
  }

  get pieceSize() { return S3_PIECE; }

  key(rel) { return this.prefix + String(rel).replace(/^\/+/, ''); }

  url(key, query = {}) {
    const keyPath = rfc3986(key, true);
    let host = this.endpoint.host;
    let path;
    if (this.pathStyle) {
      const base = this.endpoint.pathname.replace(/\/+$/, '');
      path = `${base}/${rfc3986(this.bucket)}/${keyPath}`;
    } else {
      host = `${this.bucket}.${this.endpoint.host}`;
      path = `/${keyPath}`;
    }
    const qs = Object.keys(query).sort().map((k) => `${rfc3986(k)}=${rfc3986(query[k] ?? '')}`).join('&');
    return { href: `${this.endpoint.protocol}//${host}${path}${qs ? '?' + qs : ''}`, host, path, qs };
  }

  async signingKey(dateStamp) {
    let k = await hmac(enc.encode('AWS4' + this.cfg.secretAccessKey), dateStamp);
    k = await hmac(k, this.region);
    k = await hmac(k, 's3');
    return hmac(k, 'aws4_request');
  }

  async request(method, key, { query = {}, headers = {}, body = null, payloadHash = 'UNSIGNED-PAYLOAD', ok = [200, 204, 206] } = {}) {
    const u = this.url(key, query);
    const { amzDate, dateStamp } = amzDates();
    const h = {};
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v);
    h.host = u.host;
    h['x-amz-date'] = amzDate;
    h['x-amz-content-sha256'] = payloadHash;
    const signed = Object.keys(h).filter((k) => k === 'host' || k.startsWith('x-amz-') || k === 'content-md5' || k === 'content-type' || k === 'range').sort();
    const canonHeaders = signed.map((k) => `${k}:${h[k].trim().replace(/\s+/g, ' ')}\n`).join('');
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const canonReq = [method, u.path, u.qs, canonHeaders, signed.join(';'), payloadHash].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amzDate, scope, hex(await sha256(canonReq))].join('\n');
    const sig = hex(await hmac(await this.signingKey(dateStamp), sts));
    h.authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${sig}`;
    delete h.host;
    let res;
    try {
      res = await fetch(u.href, { method, headers: h, body });
    } catch (e) {
      throw new StoreError(`S3 request failed: ${e.message}`, 502);
    }
    if (!ok.includes(res.status)) {
      if (res.status === 404 && ok.includes(404)) return res;
      const text = method === 'HEAD' ? '' : await res.text().catch(() => '');
      const code = tag(text, 'Code') || res.statusText;
      const msg = tag(text, 'Message') || '';
      throw new StoreError(`S3 ${res.status} ${code}${msg ? ': ' + msg : ''}`, res.status === 404 ? 404 : 502);
    }
    return res;
  }

  async presign(rel, { expires = 300, filename, disposition = 'inline' } = {}) {
    const key = this.key(rel);
    const { amzDate, dateStamp } = amzDates();
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const query = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.cfg.accessKeyId}/${scope}`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expires),
      'X-Amz-SignedHeaders': 'host',
    };
    if (filename) query['response-content-disposition'] = `${disposition}; filename*=UTF-8''${encodeURIComponent(filename)}`;
    const u = this.url(key, query);
    const canonReq = ['GET', u.path, u.qs, `host:${u.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const sts = ['AWS4-HMAC-SHA256', amzDate, scope, hex(await sha256(canonReq))].join('\n');
    const sig = hex(await hmac(await this.signingKey(dateStamp), sts));
    return `${u.href}&X-Amz-Signature=${sig}`;
  }

  // ── listing ──────────────────────────────────────────────────────────────
  async listRaw(prefix, { delimiter = '/', maxPages = LIST_PAGES, maxKeys } = {}) {
    const objects = [], prefixes = [];
    let token = null;
    for (let page = 0; page < maxPages; page++) {
      const query = { 'list-type': '2', prefix };
      if (delimiter) query.delimiter = delimiter;
      if (maxKeys) query['max-keys'] = String(maxKeys);
      if (token) query['continuation-token'] = token;
      const res = await this.request('GET', '', { query });
      const xml = await res.text();
      for (const c of tags(xml, 'Contents')) {
        objects.push({
          key: tag(c, 'Key'),
          size: Number(tag(c, 'Size') || 0),
          lastModified: Date.parse(tag(c, 'LastModified') || '') || 0,
          etag: tag(c, 'ETag') || '',
        });
      }
      for (const c of tags(xml, 'CommonPrefixes')) prefixes.push(tag(c, 'Prefix'));
      if (tag(xml, 'IsTruncated') !== 'true') return { objects, prefixes, truncated: false };
      token = tag(xml, 'NextContinuationToken');
      if (!token) return { objects, prefixes, truncated: false };
    }
    return { objects, prefixes, truncated: true };
  }

  async list(rel) {
    const p = rel === '/' ? this.prefix : this.key(rel) + '/';
    const { objects, prefixes } = await this.listRaw(p);
    const items = [];
    let marker = false;
    for (const pre of prefixes) {
      const name = pre.slice(p.length).replace(/\/$/, '');
      if (name) items.push({ name, type: 'folder', size: 0, mime: '', updated_at: 0, created_at: 0 });
    }
    for (const o of objects) {
      if (o.key === p) { marker = true; continue; }
      const name = o.key.slice(p.length);
      if (!name || name.includes('/')) continue;
      items.push({ name, type: 'file', size: o.size, mime: guessMime(name),
        updated_at: o.lastModified, created_at: o.lastModified, etag: o.etag });
    }
    if (rel !== '/' && !items.length && !marker) {
      const st = await this.stat(rel);
      if (!st) throw new StoreError('Folder not found', 404);
      if (st.type !== 'folder') throw new StoreError('Not a folder', 400);
    }
    return items;
  }

  async stat(rel) {
    if (rel === '/') return { name: '', type: 'folder', size: 0, mime: '', updated_at: 0, created_at: 0 };
    const key = this.key(rel);
    const res = await this.request('HEAD', key, { ok: [200, 404] });
    if (res.status === 200) {
      const lm = Date.parse(res.headers.get('last-modified') || '') || 0;
      const ct = (res.headers.get('content-type') || '').split(';')[0];
      return {
        name: baseName(rel), type: 'file',
        size: Number(res.headers.get('content-length') || 0),
        mime: ct && ct !== 'binary/octet-stream' && ct !== 'application/octet-stream' ? ct : guessMime(rel),
        updated_at: lm, created_at: lm, etag: res.headers.get('etag') || '',
      };
    }
    const { objects, prefixes } = await this.listRaw(key + '/', { delimiter: '/', maxPages: 1, maxKeys: 1 });
    if (objects.length || prefixes.length) {
      return { name: baseName(rel), type: 'folder', size: 0, mime: '', updated_at: 0, created_at: 0 };
    }
    return null;
  }

  // ── read / write ─────────────────────────────────────────────────────────
  async read(rel, start, end) {
    const res = await this.request('GET', this.key(rel), { headers: { range: `bytes=${start}-${end}` }, ok: [200, 206] });
    if (res.status === 206) return res.body;
    return sliceStream(res.body, start, end - start + 1);
  }

  async write(rel, body, size, mime) {
    const headers = { 'content-type': mime || guessMime(rel) };
    if (size != null) headers['content-length'] = String(size);
    const b = body instanceof ReadableStream ? await fixedLengthBody(body, size) : body;
    await this.request('PUT', this.key(rel), { headers, body: b });
    return { size };
  }

  async mkdir(rel) {
    await this.request('PUT', this.key(rel) + '/', { headers: { 'content-length': '0' }, body: new Uint8Array(0) });
  }

  async deleteKeys(keys) {
    for (let i = 0; i < keys.length; i += 1000) {
      const slice = keys.slice(i, i + 1000);
      const xml = '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>' +
        slice.map((k) => `<Object><Key>${xmlEsc(k)}</Key></Object>`).join('') + '</Delete>';
      const bytes = enc.encode(xml);
      const res = await this.request('POST', '', {
        query: { delete: '' },
        headers: { 'content-md5': b64(md5(bytes)), 'content-type': 'application/xml', 'content-length': String(bytes.length) },
        body: bytes,
      });
      const out = await res.text();
      const errs = tags(out, 'Error');
      if (errs.length) throw new StoreError(`S3 delete failed for ${errs.length} object(s): ${tag(errs[0], 'Message') || tag(errs[0], 'Code')}`, 502);
    }
  }

  async remove(rel, entry) {
    const key = this.key(rel);
    const keys = [];
    if (!entry || entry.type === 'file') keys.push(key);
    if (!entry || entry.type === 'folder') {
      const { objects, truncated } = await this.listRaw(key + '/', { delimiter: '' });
      if (truncated) throw new StoreError('Folder has too many objects to delete in one request', 413);
      for (const o of objects) keys.push(o.key);
    }
    if (keys.length) await this.deleteKeys(keys);
  }

  async copyObject(fromKey, toKey) {
    await this.request('PUT', toKey, {
      headers: { 'x-amz-copy-source': `/${rfc3986(this.bucket)}/${rfc3986(fromKey, true)}`, 'content-length': '0' },
      body: new Uint8Array(0),
    });
  }

  async copy(from, to, entry) {
    if (entry.type === 'file') { await this.copyObject(this.key(from), this.key(to)); return 1; }
    const src = this.key(from) + '/';
    const dst = this.key(to) + '/';
    const { objects, truncated } = await this.listRaw(src, { delimiter: '', maxPages: 1 });
    if (truncated || objects.length > TREE_LIMIT) throw new StoreError(`Folder too large to copy here (> ${TREE_LIMIT} objects)`, 413);
    await this.mkdir(to);
    for (const o of objects) {
      if (o.key === src) continue;
      await this.copyObject(o.key, dst + o.key.slice(src.length));
    }
    return objects.length;
  }

  async move(from, to, entry) {
    await this.copy(from, to, entry);
    await this.remove(from, entry);
  }

  // ── multipart upload ─────────────────────────────────────────────────────
  async uploadInit(rel, size, mime) {
    if (size > S3_PIECE * MAX_PARTS) throw new StoreError('File too large for multipart upload', 413);
    const res = await this.request('POST', this.key(rel), { query: { uploads: '' }, headers: { 'content-type': mime || guessMime(rel) } });
    const id = tag(await res.text(), 'UploadId');
    if (!id) throw new StoreError('S3: no UploadId returned', 502);
    return { remote_id: id, piece_size: S3_PIECE, mode: 'pieces' };
  }

  async uploadPart(up, seq, bytes) {
    const res = await this.request('PUT', this.key(up.rel), {
      query: { partNumber: String(seq + 1), uploadId: up.remote_id },
      headers: { 'content-length': String(bytes.byteLength) },
      body: bytes,
    });
    const etag = res.headers.get('etag');
    if (!etag) throw new StoreError('S3: part ETag missing in response', 502);
    return etag;
  }

  async uploadComplete(up, parts) {
    const key = this.key(up.rel);
    if (!parts.length) {             // zero-byte file: multipart needs ≥1 part
      await this.uploadAbort(up).catch(() => {});
      await this.write(up.rel, new Uint8Array(0), 0, up.mime);
      return;
    }
    const xml = '<CompleteMultipartUpload>' + parts.map((p) =>
      `<Part><PartNumber>${p.part_no + 1}</PartNumber><ETag>${xmlEsc(p.etag)}</ETag></Part>`).join('') +
      '</CompleteMultipartUpload>';
    const bytes = enc.encode(xml);
    const res = await this.request('POST', key, {
      query: { uploadId: up.remote_id },
      headers: { 'content-type': 'application/xml', 'content-length': String(bytes.length) },
      body: bytes,
    });
    const out = await res.text();
    if (/<Error>/.test(out)) throw new StoreError(`S3 complete failed: ${tag(out, 'Message') || tag(out, 'Code')}`, 502);
  }

  async uploadAbort(up) {
    await this.request('DELETE', this.key(up.rel), { query: { uploadId: up.remote_id }, ok: [200, 204, 404] });
  }

  async test() {
    await this.listRaw(this.prefix, { maxPages: 1, maxKeys: 1 });
    return true;
  }
}
