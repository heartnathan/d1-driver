-- D1 Drive schema
-- Apply with:  npx wrangler d1 execute d1-drive --remote --file=schema.sql
--          or  npx wrangler d1 execute d1-drive --local  --file=schema.sql

CREATE TABLE IF NOT EXISTS nodes (
  id          INTEGER PRIMARY KEY,
  path        TEXT    NOT NULL UNIQUE,
  parent_path TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  is_folder   INTEGER NOT NULL DEFAULT 0,
  size        INTEGER NOT NULL DEFAULT 0,
  mime        TEXT    NOT NULL DEFAULT 'application/octet-stream',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_path);
CREATE INDEX IF NOT EXISTS idx_nodes_folder ON nodes(is_folder);

-- File payloads are split into fixed-size BLOB chunks so each row stays far
-- below D1 per-value limits.
CREATE TABLE IF NOT EXISTS chunks (
  node_id INTEGER NOT NULL,
  seq     INTEGER NOT NULL,
  data    BLOB    NOT NULL,
  PRIMARY KEY (node_id, seq)
);

-- ── Added by share/edit/mount features. The app also creates these lazily on
-- first use (functions/lib/schema.js), so applying this file is optional.

-- Public share links (/s/<token> preview page, /d/<token> direct link).
CREATE TABLE IF NOT EXISTS shares (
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
);
CREATE INDEX IF NOT EXISTS idx_shares_path ON shares(path);

-- External storage mounted at a folder path. config_enc = AES-256-GCM(JSON config),
-- key derived from APP_SECRET (HKDF). Secrets never leave the server.
CREATE TABLE IF NOT EXISTS mounts (
  id         TEXT    PRIMARY KEY,
  path       TEXT    NOT NULL UNIQUE,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL,
  config_enc TEXT    NOT NULL,
  iv         TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- In-flight uploads to mounted storage (e.g. S3 multipart).
CREATE TABLE IF NOT EXISTS uploads (
  id         TEXT    PRIMARY KEY,
  mount_id   TEXT    NOT NULL,
  path       TEXT    NOT NULL,
  remote_id  TEXT,
  piece_size INTEGER NOT NULL,
  size       INTEGER NOT NULL,
  mime       TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_parts (
  upload_id TEXT    NOT NULL,
  part_no   INTEGER NOT NULL,
  etag      TEXT    NOT NULL,
  size      INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_no)
);
