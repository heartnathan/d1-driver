// ─────────────────────────────────────────────────────────────────────────────
// schema.js — additive tables created lazily on first use (no manual migration).
// Keep in sync with schema.sql.
// ─────────────────────────────────────────────────────────────────────────────
const DDL = [
  `CREATE TABLE IF NOT EXISTS shares (
    token         TEXT    PRIMARY KEY,
    path          TEXT    NOT NULL,
    is_folder     INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER,
    pw_hash       TEXT,
    pw_salt       TEXT,
    max_downloads INTEGER,
    downloads     INTEGER NOT NULL DEFAULT 0,
    views         INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS idx_shares_path ON shares(path)',
  `CREATE TABLE IF NOT EXISTS mounts (
    id         TEXT    PRIMARY KEY,
    path       TEXT    NOT NULL UNIQUE,
    name       TEXT    NOT NULL,
    type       TEXT    NOT NULL,
    config_enc TEXT    NOT NULL,
    iv         TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS uploads (
    id         TEXT    PRIMARY KEY,
    mount_id   TEXT    NOT NULL,
    path       TEXT    NOT NULL,
    remote_id  TEXT,
    piece_size INTEGER NOT NULL,
    size       INTEGER NOT NULL,
    mime       TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS upload_parts (
    upload_id TEXT    NOT NULL,
    part_no   INTEGER NOT NULL,
    etag      TEXT    NOT NULL,
    size      INTEGER NOT NULL,
    PRIMARY KEY (upload_id, part_no)
  )`,
];

let ready = null;     // once per isolate (one D1 database per deployment)
export function ensureSchema(db) {
  if (ready) return ready;
  ready = db.batch(DDL.map((s) => db.prepare(s))).catch((e) => { ready = null; throw e; });
  return ready;
}
