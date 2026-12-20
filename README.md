# ☁️ D1 Drive

A personal cloud drive that runs **entirely on Cloudflare** — no servers, no S3 bill.

- **Frontend + API:** [Cloudflare Pages](https://pages.cloudflare.com/) (static UI + Pages Functions)
- **File storage:** [Cloudflare D1](https://developers.cloudflare.com/d1/) (SQLite) — every file is chunked into BLOB rows
- **WebDAV:** built in at `/dav/` — mount your drive from macOS Finder, Windows Explorer, Cyberduck, or rclone
- **Share links:** direct links to the raw file (render inline when pasted into Markdown/HTML, Range-capable), with expiry, password and download limits
- **Online editor:** CodeMirror 6 for text/code, Markdown split preview, PDF viewer, Office online viewer
- **Storage mounts:** attach S3-compatible buckets (AWS, R2, B2, MinIO, Wasabi) or WebDAV servers as folders

<p align="center"><em>Dark glassmorphism UI · drag & drop · grid/list views · move / rename / delete / preview</em></p>

---

## ✨ Features

| Feature | How |
|---|---|
| Upload files | Button or drag & drop anywhere; chunked 1 MiB pieces × 3 parallel, real progress bars, retry with backoff (5 attempts, 5xx/network only). Uploads are staged invisibly and appear only after the server verified every byte; a failed upload is discarded and the real error is shown |
| Create folders | Sidebar button; WebDAV `MKCOL` also supported |
| Delete files/folders | Context menu, multi-select bulk delete; folders delete recursively |
| Move / rename | “Move to…” folder picker dialog; rename via move; WebDAV `MOVE` too |
| Copy | “Copy to…” dialog; recursive folder copy; WebDAV `COPY` |
| Preview | Images, video/audio (seekable — HTTP Range), PDF (browser viewer), Markdown (rendered), text/code |
| Online editing | CodeMirror 6 editor (lazy-loaded from esm.sh) with syntax highlighting by extension, Ctrl/Cmd+S, “New text file”, Markdown split preview (marked + DOMPurify), conflict detection (409 → reload / overwrite); files up to 5 MB |
| Office files | “View online (Office)” for doc/docx/xls/xlsx/ppt/pptx — after a confirmation, creates a 1-hour public share and opens Microsoft's Office viewer |
| Share links | Context menu on a file → Share…: expiry (1 h / 1 d / 7 d / 30 d / never), optional password, optional max downloads. The link is `/d/<token>/<name>` — the raw file. **Copy** copies it, **Copy Markdown** copies `![name](url)` / `<video src=… controls>` / `<audio …>` / `[name](url)`. “Shared links” manager with revoke |
| Storage mounts | “Storage mounts” dialog: add S3 or WebDAV storage at a new folder path, test connection, edit, remove (config only — remote data is never deleted). Works in the web UI, over `/dav/`, and in share links. Cross-storage copy/move streams file by file |
| Streaming downloads | Files stream from D1 a few chunks per query; single-range requests (`206`, `Content-Range`, `416`), `ETag` / `Last-Modified`, `If-None-Match` → `304`, `If-Range` |
| Search & sort | Client-side filter of current folder; sort by name/size/date |
| WebDAV | `OPTIONS PROPFIND PROPPATCH GET HEAD PUT MKCOL DELETE MOVE COPY LOCK UNLOCK` (locks are stateless stubs so Finder/iOS/Office treat the share as writable) |
| Auth (optional) | HTTP Basic auth over both `/api/*` and `/dav/*` |

## 🧠 How storage works

D1 is SQLite, so files live as **chunks** instead of giant blobs:

```
nodes                       chunks
┌──────────────────────┐    ┌─────────────────────────┐
│ id  path        size │    │ node_id  seq  data      │
│ 1   /a/report.pdf …  │ ←→ │ 1        0    <512 KiB> │
│ 2   /a          (dir)│    │ 1        1    <512 KiB> │
└──────────────────────┘    │ …                       │
                            └─────────────────────────┘
```

- Files are split into **512 KiB BLOB rows**, far below D1 per-value limits.
- Uploads are sent as **1 MiB pieces** (2 chunks each) into a hidden staging node; `upload-finish` checks the byte count and swaps the node into place in one transaction (an existing file stays intact until then). `upload-abort` and an hourly garbage collector remove abandoned uploads.
- **CPU budget:** the D1 binding exchanges JSON with D1 and encodes a BLOB as an array of numbers, which costs tens of ms of CPU per MiB — more than the Workers Free plan's 10 ms per request. BLOBs therefore cross the binding as hex text (`unhex(?)` on insert, `hex(data)` on read), and each request moves at most ~1–2 MiB: upload pieces are 1 MiB and Range answers for D1 files are capped at 2 MiB (a shorter `206` is valid HTTP; players and the web UI simply request the next range).
- Downloads stream chunks in order (2 rows ≈ 1 MiB per query). For a byte range, the first chunk is `floor(offset / 512 KiB)` (`seq >= ?`); the chunk lengths are verified first and files stored with a non-uniform layout fall back to measured offsets.
- Folders are explicit rows, so empty folders survive sync clients.

## 🚀 Deploy (5 minutes)

> Requires a free Cloudflare account and Node ≥ 18.

```bash
# 1. install
npm install

# 2. create the database
npx wrangler d1 create d1-drive
# → copy the printed database_id into wrangler.toml

# 3. create tables (remote)
npx wrangler d1 execute d1-drive --remote --file=schema.sql

# 4. deploy Pages project (first run creates the project)
npx wrangler pages deploy
```

Open the printed `https://<project>.pages.dev` and you're done.
WebDAV endpoint: `https://<project>.pages.dev/dav/`

### Environment variables

| Variable | Purpose |
|---|---|
| `AUTH_USER`, `AUTH_PASSWORD` | Enable HTTP Basic auth for the UI API and WebDAV (see below). Share links (`/d/…`) stay public by design. |
| `APP_SECRET` | **Required for storage mounts.** 32+ random bytes (`openssl rand -base64 32`). Mount configs are encrypted with AES-256-GCM using a key derived from it (HKDF). Changing it makes existing mounts unreadable (re-enter their credentials). |
| `MAX_FILE_MB` | Max size per file stored in D1 (default `50`). The UI reads it from `/api/config`. Mounted storage has its own limits (see Limitations). |
| `DAV_DEBUG`, `DAV_CORS_ORIGINS` | WebDAV troubleshooting / browser clients (see below). |

```bash
npx wrangler pages secret put APP_SECRET
```

New tables (`shares`, `mounts`, `uploads`, `upload_parts`) are created automatically on first use (`CREATE TABLE IF NOT EXISTS`), so existing deployments need no migration; they are also listed in `schema.sql`.

### Optional: enable authentication

Because `wrangler.toml` manages this Pages project, set them as secrets (recommended) or uncomment them in `wrangler.toml`:

```bash
npx wrangler pages secret put AUTH_USER
npx wrangler pages secret put AUTH_PASSWORD
```

Or, in `wrangler.toml`:

```
AUTH_USER=you@example.com
AUTH_PASSWORD=something-long-and-random
```

When set, browsers visiting the site get a native login prompt, and WebDAV clients use standard Basic auth. Leave unset for a public drive.

## 💻 Local development

```bash
npx wrangler d1 execute d1-drive --local --file=schema.sql   # local tables
npm run dev                                                  # http://localhost:8788
```

Reset local data anytime:

```bash
npx wrangler d1 execute d1-drive --local --command "DELETE FROM chunks; DELETE FROM nodes;"
```

Create `.dev.vars` (git-ignored) for local secrets, e.g. `APP_SECRET=some-long-random-string`.

Smoke-test everything (≈100 checks: CRUD, chunked upload integrity, all WebDAV verbs, Range/304, staged uploads (invisible until finish, abort, failed finish, overwrite), share links incl. headers/password/expiry/traversal, editor writes and conflicts, mount CRUD + encryption at rest):

```bash
sh scripts/smoke-test.sh        # while npm run dev is running (fresh local DB, APP_SECRET set)
```

Mount integration tests against real local S3 and WebDAV servers (setup instructions in the script header):

```bash
S3_KEY=... S3_SECRET=... sh scripts/mount-test.sh
```

## 🔗 Share links

Right-click a **file** → **Share…** (folders cannot be shared). Every link has a random 144-bit token and points at the raw file:

- `https://<domain>/d/<token>/<file name>` — the file itself with the right `Content-Type`, `Content-Disposition: inline`, Range support, `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` (no `X-Frame-Options`), so it works as a hotlinked `<img>` / `<video>` / `<audio>` on any site and in Markdown. Links without password or download limit are cacheable for 5 minutes (`public, max-age=300`).
- **Copy Markdown** gives `![name](url)` for images, `<video src="url" controls></video>` for video, `<audio src="url" controls></audio>` for audio and `[name](url)` otherwise.
- Add `?dl=1` to force a download. Password-protected links need `?pwd=<password>` (the dialog includes it in the copied link).
- Expiry and max downloads are enforced on every request. Only requests that start at byte 0 count as a download, so seeking in a video does not burn the limit.
- Moving/renaming a shared file keeps its link working. **Shared links** in the sidebar lists every link with its downloads and a Revoke button.
- Folder shares and the `/s/<token>` preview page were removed; folder links created earlier answer `410`.

## 🗄️ Storage mounts (S3 / WebDAV)

Open **Storage mounts** → **Add mount**. The mount folder must be a *new* folder path whose parent exists in D1 (e.g. `/r2`). It then behaves like any folder: list, upload, download (with Range), rename, move, copy, delete, edit, share — and it shows up inside `/dav/` too.

- **S3-compatible:** endpoint (empty = AWS), region (`auto` for R2), bucket, optional prefix, access key, secret key, path-style toggle (MinIO etc.). Signing (SigV4), listing (ListObjectsV2), multipart uploads (8 MiB parts), CopyObject and batch DeleteObjects are implemented without dependencies. Optional **direct links**: downloads and share direct links answer with a `302` to a 5-minute presigned URL, so file traffic goes straight to the bucket.
- **WebDAV:** base URL, username, password (Nextcloud/ownCloud: `https://host/remote.php/dav/files/<user>/`).
- Secrets are encrypted at rest and never returned to the browser; leave a secret field empty when editing to keep the stored one. **Test connection** checks the settings before saving.
- Renaming a mount folder only moves the mount point. Deleting it from the file view is refused; removing a mount in the dialog deletes only its configuration — never remote data.
- Copy/move between D1 and a mount (or between two mounts) streams file by file.

Example (Cloudflare R2): endpoint `https://<account-id>.r2.cloudflarestorage.com`, region `auto`, bucket `my-bucket`, an R2 API token's access key + secret.

## 🔌 Connecting WebDAV clients

Mount URL is always `https://<your-domain>/dav/` (credentials = your `AUTH_*` vars).

### rclone

```ini
[d1drive]
type = webdav
url = https://<project>.pages.dev/dav/
vendor = other
user = you@example.com
pass = <run: rclone obscure yourpassword>
```

```bash
rclone ls d1drive:
rclone copy ~/Videos/big.mp4 d1drive:Movies/
```

### macOS Finder
Finder → ⌘K → `https://<project>.pages.dev/dav/`

### Windows Explorer
```
net use W: https://<project>.pages.dev/dav/ /user:you@example.com yourpassword
```
(If Windows refuses Basic auth over HTTPS, enable `BasicAuthLevel` in WebClient registry settings — standard Windows quirk.)

### Cyberduck / WinSCP / Mountain Duck
Any WebDAV (HTTPS) connection works.

## 📁 Project structure

```
d1-drive/
├── public/                  # static frontend (deployed by Pages)
│   ├── index.html           # app shell (+ import map for CodeMirror)
│   ├── style.css            # dark glass theme
│   ├── app.js               # SPA logic: nav, uploads, dialogs, preview, shares, mounts
│   └── editor.js            # lazy-loaded CodeMirror editor + Markdown rendering
├── functions/               # Pages Functions (serverless backend)
│   ├── _middleware.js       # optional Basic auth guard
│   ├── lib/
│   │   ├── store.js         # D1 data layer (chunking, streaming ranges, move/copy/delete)
│   │   ├── vfs.js           # virtual FS: D1 + mounts, cross-storage copy, uploads
│   │   ├── drivers/s3.js    # S3-compatible driver (own SigV4, multipart, presign)
│   │   ├── drivers/webdav.js# WebDAV client driver
│   │   ├── shares.js        # share links (API + public /d/ handler)
│   │   ├── mounts.js        # encrypted mount configs
│   │   ├── http.js          # Range / conditional requests, stream helpers
│   │   ├── crypto.js        # AES-GCM, HKDF, HMAC, PBKDF2, MD5
│   │   ├── schema.js        # lazily created tables
│   │   └── auth.js          # timing-safe Basic auth
│   ├── api/[[path]].js      # JSON API for the web UI
│   ├── dav/[[path]].js      # WebDAV server (RFC 4918 subset)
│   └── d/[[path]].js        # public direct share links
├── scripts/smoke-test.sh    # end-to-end test suite
├── scripts/mount-test.sh    # S3 + WebDAV mount integration tests
├── schema.sql               # D1 schema
└── wrangler.toml            # bindings config
```

## ⚠️ Limitations & honest notes

- **D1 size ceiling:** the **free plan allows ~500 MB per database** (paid plans: 10 GB). The sidebar ring tracks usage against 500 MB; change `LIMIT` in `public/app.js` if you upgrade.
- **Max upload (D1):** **50 MB per file** by default — set `MAX_FILE_MB` to change it. Downloads stream, so memory is no longer the limit, but every MiB is two D1 rows and counts against the database size.
- **Workers Free plan (10 ms CPU per request):** uploads and ranged downloads are sized to stay near that budget, but a plain (non-Range) `GET` of a large D1 file has to move the whole file through one request and can be cut off by Cloudflare (`Worker exceeded CPU time limit`). The web UI downloads large files in Range pieces; for big files shared by direct link, players use Range and work, while a download manager or `curl` should resume (`curl -C -`). The Workers Paid plan (30 s CPU) removes the problem.
- **Mounted storage limits:** S3 uploads use 8 MiB multipart parts (up to ~80 GB). Uploads from the browser to a **WebDAV** mount are a single streamed request, so they are limited to **95 MB** per file (Cloudflare's 100 MB request body limit) — use a WebDAV client directly for bigger files. Cross-storage copy/move is limited to 200 files / 2 GB per operation, and S3 recursive delete/copy to 1000 objects per request (Workers subrequest limits; on the free plan a request may make only 50 subrequests, so very large folders may need several steps).
- **Online editor:** files up to 5 MB. Conflict detection compares the modification time; S3/WebDAV timestamps have 1-second resolution.
- **Office viewer:** Microsoft's viewer must be able to fetch the file, so it needs a public link — the UI asks before creating a 1-hour share. Files over Microsoft's limits (≈10 MB Word/PowerPoint, 5 MB Excel) are refused by the viewer.
- **Password shares:** PBKDF2 (20k iterations, kept low for Workers CPU limits) — the 144-bit link token is the primary secret, the password is a second factor.
- **CDN:** the editor (CodeMirror via esm.sh) and Markdown renderer (marked + DOMPurify via jsDelivr) load from public CDNs on first use; without them the editor falls back to a plain textarea.
- **D1 row limit:** a single row/BLOB can't exceed ~2 MB, so each upload piece is split into 512 KiB rows server-side (`putPiece`).
- **No real locking / versioning:** `LOCK`/`UNLOCK`/`PROPPATCH` are accepted but stateless, so two clients can still overwrite each other. Overwrites (`PUT`, `COPY`, `MOVE`) are applied atomically — a failed write never leaves a half-written file.

### Troubleshooting WebDAV (HTTP 500 etc.)

1. Reproduce with curl and read the body:
   ```bash
   curl -i -X PROPFIND -u USER:PASS -H 'Depth: 1' https://<your-domain>/dav/
   ```
2. Add a secret `DAV_DEBUG=1` (`npx wrangler pages secret put DAV_DEBUG`) and redeploy — 500 responses then include the real error message. Remove it afterwards.
3. Live logs: `npx wrangler pages deployment tail --project-name <project>`.
4. Browser-based WebDAV apps need CORS: set `DAV_CORS_ORIGINS` to `*` or a comma-separated list of origins (default: off).
- **Public instance?** Anyone with the URL can read/write unless you set `AUTH_USER`/`AUTH_PASSWORD`. Seriously, set them.

## 📜 License

MIT — do whatever you want, no warranty.
