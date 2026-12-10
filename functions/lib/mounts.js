// ─────────────────────────────────────────────────────────────────────────────
// mounts.js — CRUD for external storage mounts. Configs are encrypted with
// AES-256-GCM (key = HKDF(APP_SECRET)); secrets are never sent to the client.
// ─────────────────────────────────────────────────────────────────────────────
import { StoreError, normPath } from './store.js';
import { ensureSchema } from './schema.js';
import { appSecret, encryptJson, decryptJson, randomToken } from './crypto.js';
import { getMounts, invalidateMounts, validateMountPath, makeDriver } from './vfs.js';

const SECRET_FIELDS = { s3: ['secretAccessKey'], webdav: ['password'] };
const str = (v, max = 2048) => String(v ?? '').trim().slice(0, max);

function sanitize(type, c = {}) {
  if (type === 's3') {
    return {
      endpoint: str(c.endpoint), region: str(c.region, 64) || 'us-east-1', bucket: str(c.bucket, 255),
      prefix: str(c.prefix, 1024), accessKeyId: str(c.accessKeyId, 256), secretAccessKey: String(c.secretAccessKey ?? ''),
      pathStyle: !!c.pathStyle, directLink: !!c.directLink,
    };
  }
  if (type === 'webdav') {
    return { url: str(c.url), username: str(c.username, 256), password: String(c.password ?? '') };
  }
  throw new StoreError('type must be "s3" or "webdav"', 400);
}

function validate(type, c) {
  if (type === 's3') {
    if (!c.bucket) throw new StoreError('Bucket is required', 400);
    if (!c.accessKeyId || !c.secretAccessKey) throw new StoreError('Access key and secret key are required', 400);
    if (c.endpoint && !/^https?:\/\/[^/]+/i.test(c.endpoint)) throw new StoreError('Endpoint must be an http(s):// URL', 400);
  } else {
    if (!/^https?:\/\/[^/]+/i.test(c.url)) throw new StoreError('WebDAV URL must be an http(s):// URL', 400);
  }
}

function mask(type, cfg) {
  const out = { ...cfg };
  for (const f of SECRET_FIELDS[type] || []) { out[f] = ''; out[f + 'Set'] = !!cfg[f]; }
  return out;
}

export function mountsEnabled(env) { return !!appSecret(env); }
function requireEnabled(env) {
  if (!mountsEnabled(env)) {
    throw new StoreError('Mounts are disabled: set the APP_SECRET environment variable (32+ random bytes) to enable encrypted storage mounts.', 503);
  }
}

export async function listMounts(ctx) {
  await ensureSchema(ctx.db);
  const enabled = mountsEnabled(ctx.env);
  const rows = await getMounts(ctx);
  const mounts = [];
  for (const m of rows.slice().sort((a, b) => a.path.localeCompare(b.path))) {
    let config = null, error = null;
    if (enabled) {
      try { config = mask(m.type, await decryptJson(ctx.env, m.config_enc, m.iv)); }
      catch { error = 'Cannot decrypt config (APP_SECRET changed?)'; }
    }
    mounts.push({ id: m.id, path: m.path, name: m.name, type: m.type, config, error,
      created_at: m.created_at, updated_at: m.updated_at });
  }
  return { enabled, mounts };
}

async function loadRow(ctx, id) {
  const row = (await getMounts(ctx)).find((m) => m.id === id);
  if (!row) throw new StoreError('Mount not found', 404);
  return row;
}

// Merge an incoming config with the stored one: blank secret fields keep the old secret.
async function mergedConfig(ctx, type, incoming, row) {
  if (!incoming && row && row.type === type) return decryptJson(ctx.env, row.config_enc, row.iv);
  const cfg = sanitize(type, incoming || {});
  if (row && row.type === type) {
    const old = await decryptJson(ctx.env, row.config_enc, row.iv);
    for (const f of SECRET_FIELDS[type]) if (!cfg[f]) cfg[f] = old[f] || '';
  }
  return cfg;
}

export async function createMount(ctx, body) {
  requireEnabled(ctx.env);
  await ensureSchema(ctx.db);
  const type = body.type;
  const cfg = sanitize(type, body.config);
  validate(type, cfg);
  const path = await validateMountPath(ctx, body.path);
  const name = str(body.name, 100) || path.split('/').pop();
  const { config_enc, iv } = await encryptJson(ctx.env, cfg);
  const id = 'm' + randomToken(9);
  const t = Date.now();
  await ctx.db.prepare('INSERT INTO mounts (id, path, name, type, config_enc, iv, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(id, path, name, type, config_enc, iv, t, t).run();
  invalidateMounts(ctx);
  return { id, path };
}

export async function updateMount(ctx, id, body) {
  requireEnabled(ctx.env);
  await ensureSchema(ctx.db);
  const row = await loadRow(ctx, id);
  const type = body.type || row.type;
  const cfg = await mergedConfig(ctx, type, body.config || null, row);
  validate(type, cfg);
  let path = row.path;
  if (body.path && normPath(body.path) !== row.path) path = await validateMountPath(ctx, body.path, id);
  const name = str(body.name, 100) || row.name;
  const { config_enc, iv } = await encryptJson(ctx.env, cfg);
  await ctx.db.prepare('UPDATE mounts SET path = ?, name = ?, type = ?, config_enc = ?, iv = ?, updated_at = ? WHERE id = ?')
    .bind(path, name, type, config_enc, iv, Date.now(), id).run();
  if (path !== row.path) {
    await ctx.db.prepare('UPDATE shares SET path = ? || substr(path, ?) WHERE path = ? OR substr(path, 1, ?) = ?')
      .bind(path, row.path.length + 1, row.path, row.path.length + 1, row.path + '/').run();
  }
  invalidateMounts(ctx);
  return { id, path };
}

export async function deleteMount(ctx, id) {
  await ensureSchema(ctx.db);
  const row = await loadRow(ctx, id);
  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM mounts WHERE id = ?').bind(row.id),
    ctx.db.prepare('DELETE FROM upload_parts WHERE upload_id IN (SELECT id FROM uploads WHERE mount_id = ?)').bind(row.id),
    ctx.db.prepare('DELETE FROM uploads WHERE mount_id = ?').bind(row.id),
  ]);
  invalidateMounts(ctx);
  return { ok: true };
}

export async function testMount(ctx, body) {
  requireEnabled(ctx.env);
  await ensureSchema(ctx.db);
  const row = body.id ? await loadRow(ctx, body.id) : null;
  const type = body.type || (row && row.type);
  const cfg = await mergedConfig(ctx, type, body.config || null, row);
  validate(type, cfg);
  const t0 = Date.now();
  await makeDriver(type, cfg).test();
  return { ok: true, ms: Date.now() - t0 };
}
