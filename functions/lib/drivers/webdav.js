// ─────────────────────────────────────────────────────────────────────────────
// WebDAV storage driver (Nextcloud, ownCloud, Synology, rclone serve, …).
// PROPFIND responses are parsed with namespace-agnostic regexes.
// ─────────────────────────────────────────────────────────────────────────────
import { StoreError, guessMime, baseName } from '../store.js';
import { sliceStream, fixedLengthBody } from '../http.js';
import { xmlUnescape } from './s3.js';

export const WEBDAV_SINGLE_MAX = 95 * 1024 * 1024;  // one request (Cloudflare body limit is 100 MB)
const TREE_LIMIT = 1000;

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/>' +
  '<d:getlastmodified/><d:getcontenttype/><d:getetag/><d:creationdate/></d:prop></d:propfind>';

const NS = '(?:[\\w.-]+:)?';
const el = (name) => new RegExp(`<${NS}${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</${NS}${name}\\s*>)`, 'i');
const RE_RESPONSE = new RegExp(`<${NS}response\\b[^>]*>([\\s\\S]*?)</${NS}response\\s*>`, 'gi');
const RE_PROPSTAT = new RegExp(`<${NS}propstat\\b[^>]*>([\\s\\S]*?)</${NS}propstat\\s*>`, 'gi');
function val(xml, name) {
  const m = el(name).exec(xml);
  return m ? xmlUnescape((m[1] || '').trim()) : null;
}

function utf8Basic(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return 'Basic ' + btoa(s);
}

function decodeSegs(pathname) {
  return pathname.split('/').map((s) => { try { return decodeURIComponent(s); } catch { return s; } }).join('/');
}

export function parseMultistatus(xml, baseUrl) {
  const basePath = decodeSegs(new URL(baseUrl).pathname).replace(/\/+$/, '');
  const out = [];
  for (const m of xml.matchAll(RE_RESPONSE)) {
    const body = m[1];
    const href = val(body, 'href');
    if (href == null) continue;
    let pathname;
    try { pathname = new URL(href, baseUrl).pathname; } catch { continue; }
    let p = decodeSegs(pathname);
    if (!p.startsWith(basePath)) continue;
    let rel = p.slice(basePath.length) || '/';
    if (!rel.startsWith('/')) continue;           // sibling with the same prefix
    const isDirHref = rel.length > 1 && rel.endsWith('/');
    rel = rel.replace(/\/+$/, '') || '/';
    let props = '';
    let any = false;
    for (const ps of body.matchAll(RE_PROPSTAT)) {
      any = true;
      const status = val(ps[1], 'status') || '';
      if (/\s2\d\d\b/.test(status)) props += ps[1];
    }
    if (!any) props = body;
    const rt = el('resourcetype').exec(props);
    const isFolder = (rt && /collection\b/i.test(rt[1] || '')) || (!rt && isDirHref);
    const lm = Date.parse(val(props, 'getlastmodified') || '') || 0;
    const cd = Date.parse(val(props, 'creationdate') || '') || lm;
    out.push({
      rel,
      name: baseName(rel),
      type: isFolder ? 'folder' : 'file',
      size: isFolder ? 0 : Number(val(props, 'getcontentlength') || 0),
      mime: isFolder ? '' : ((val(props, 'getcontenttype') || '').split(';')[0] || guessMime(rel)),
      updated_at: lm,
      created_at: cd,
      etag: isFolder ? '' : (val(props, 'getetag') || ''),
    });
  }
  return out;
}

export class WebDavDriver {
  constructor(cfg) {
    let u = String(cfg.url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new StoreError('WebDAV: URL must start with http(s)://', 400);
    if (!u.endsWith('/')) u += '/';
    this.base = u;
    this.auth = cfg.username ? utf8Basic(cfg.username, cfg.password || '') : null;
    this.supportsDirect = false;
  }

  get pieceSize() { return WEBDAV_SINGLE_MAX; }

  url(rel, folder = false) {
    const segs = String(rel).split('/').filter(Boolean).map(encodeURIComponent);
    let u = this.base + segs.join('/');
    if (folder && segs.length && !u.endsWith('/')) u += '/';
    return u;
  }

  async req(method, url, { headers = {}, body = null, ok = [200, 201, 204, 207] } = {}) {
    const h = { ...headers };
    if (this.auth) h.authorization = this.auth;
    let res;
    try {
      res = await fetch(url, { method, headers: h, body });
    } catch (e) {
      throw new StoreError(`WebDAV request failed: ${e.message}`, 502);
    }
    if (!ok.includes(res.status)) {
      const text = method === 'HEAD' ? '' : (await res.text().catch(() => '')).slice(0, 200);
      const status = res.status === 404 ? 404 : res.status === 409 ? 409 : res.status === 412 ? 412 : 502;
      throw new StoreError(`WebDAV ${method} ${res.status}${res.status === 401 ? ' (check username/password)' : ''}${text && !/^\s*</.test(text) ? ': ' + text : ''}`, status);
    }
    return res;
  }

  async propfind(rel, depth, folder = false) {
    const res = await this.req('PROPFIND', this.url(rel, folder), {
      headers: { depth: String(depth), 'content-type': 'application/xml; charset=utf-8' },
      body: PROPFIND_BODY, ok: [207, 404],
    });
    if (res.status === 404) return null;
    return parseMultistatus(await res.text(), this.base);
  }

  async stat(rel) {
    const entries = await this.propfind(rel, 0);
    if (!entries || !entries.length) return null;
    const e = entries.find((x) => x.rel === rel) || entries[0];
    return { ...e, rel, name: baseName(rel) };
  }

  async list(rel) {
    const entries = await this.propfind(rel, 1, true);
    if (!entries) throw new StoreError('Folder not found', 404);
    const self = entries.find((e) => e.rel === rel);
    if (self && self.type !== 'folder') throw new StoreError('Not a folder', 400);
    return entries.filter((e) => e.rel !== rel && e.rel !== '/' && e.rel.startsWith(rel === '/' ? '/' : rel + '/'));
  }

  async read(rel, start, end) {
    const res = await this.req('GET', this.url(rel), { headers: { range: `bytes=${start}-${end}` }, ok: [200, 206] });
    if (res.status === 206) return res.body;
    return sliceStream(res.body, start, end - start + 1);
  }

  async write(rel, body, size, mime) {
    if (size != null && size > WEBDAV_SINGLE_MAX && !(body instanceof ReadableStream)) {
      throw new StoreError('File too large for WebDAV upload (max 95 MB per request)', 413);
    }
    const headers = { 'content-type': mime || guessMime(rel) };
    if (size != null) headers['content-length'] = String(size);
    const b = body instanceof ReadableStream ? await fixedLengthBody(body, size) : body;
    await this.req('PUT', this.url(rel), { headers, body: b });
    return { size };
  }

  async mkdir(rel) {
    const res = await this.req('MKCOL', this.url(rel, true), { ok: [201, 405, 409] });
    if (res.status === 405) throw new StoreError('Already exists', 409);
    if (res.status === 409) throw new StoreError('Parent folder not found', 409);
  }

  async remove(rel, entry) {
    await this.req('DELETE', this.url(rel, entry && entry.type === 'folder'), { ok: [200, 204, 404] });
  }

  async moveOrCopy(method, from, to, entry) {
    const folder = entry && entry.type === 'folder';
    await this.req(method, this.url(from, folder), {
      headers: { destination: this.url(to, folder), overwrite: 'T', depth: 'infinity' },
      ok: [200, 201, 204],
    });
  }
  async move(from, to, entry) { await this.moveOrCopy('MOVE', from, to, entry); }
  async copy(from, to, entry) { await this.moveOrCopy('COPY', from, to, entry); return 1; }

  // Uploads from the UI go through one streamed PUT (the browser sends the whole file).
  async uploadInit(rel, size) {
    if (size > WEBDAV_SINGLE_MAX) {
      throw new StoreError('Uploads to WebDAV mounts are limited to 95 MB per file (single request). Use a WebDAV client for larger files.', 413);
    }
    return { remote_id: null, piece_size: Math.max(size, 1), mode: 'single' };
  }

  async test() {
    const e = await this.propfind('/', 0, true);
    if (!e) throw new StoreError('WebDAV base URL not found (404)', 404);
    return true;
  }
}

export { TREE_LIMIT as WEBDAV_TREE_LIMIT };
