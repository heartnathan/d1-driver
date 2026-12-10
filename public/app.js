/* D1 Drive — frontend app */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const state = {
  path: '/',
  items: [],
  filtered: [],
  sel: new Set(),          // selected paths
  view: localStorage.getItem('d1.view') || 'grid',
  sort: localStorage.getItem('d1.sort') || 'name-asc',
  filter: '',
  loadedPath: null,
  backend: 'd1',           // storage backing the current folder: 'd1' | 's3' | 'webdav'
  config: { maxFileSize: 50 * 1024 * 1024, maxEditSize: 5 * 1024 * 1024, mountsEnabled: false },
};

/* ── helpers ─────────────────────────────────────────────────────────── */

function fmtBytes(n) {
  if (n === 0) return '0 B';
  if (!n) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i === 0 ? 0 : 1).replace(/\.0$/, '') + ' ' + u[i];
}

function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const diff = (Date.now() - ms) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d ago`;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 300); }, 3200);
}

async function api(route, opts = {}) {
  const r = await fetch('/api' + route, { credentials: 'same-origin', ...opts });
  if (r.status === 401) {
    toast('Sign-in required — reload to enter credentials', 'err');
    throw new Error('401');
  }
  if (!r.ok) throw await responseError(r);
  let data = null;
  try { data = await r.json(); } catch {}
  return data;
}

// Turn a failed response into an Error with the server's real message. Cloudflare's
// own error pages (HTML, e.g. 1102 "Worker exceeded resource limits") are summarised.
async function responseError(r) {
  const text = await r.text().catch(() => '');
  let msg = '';
  try { msg = JSON.parse(text).error || ''; } catch {}
  if (!msg) {
    const cf = /error code:?\s*(\d{3,4})|Error\s+(\d{4})/i.exec(text);
    const code = cf && (cf[1] || cf[2]);
    const hint = { 1102: 'Worker exceeded its CPU/memory limit', 1101: 'Worker threw an exception', 1015: 'rate limited' }[code];
    msg = `HTTP ${r.status}${code ? ` (Cloudflare error ${code}${hint ? ': ' + hint : ''})` : r.statusText ? ' ' + r.statusText : ''}`;
  } else if (r.status >= 500) msg = `${msg} (HTTP ${r.status})`;
  const e = new Error(msg);
  e.status = r.status;
  return e;
}
const jsonReq = (route, body) =>
  api(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

function validName(name) {
  name = name.trim();
  if (!name || name === '.' || name === '..') return null;
  if (/[\\/\x00-\x1f]/.test(name) || name.length > 255) return null;
  return name;
}

/* ── file-type icons ─────────────────────────────────────────────────── */

const GLYPHS = {
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M3.5 17.5l4.8-4.8a1.4 1.4 0 0 1 2 0l6.7 6.7m0 0L14.6 17a1.4 1.4 0 0 1 2 0l2.9 2.9"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.2v5.6l4.8-2.8L10 9.2z" fill="currentColor" stroke="none"/>',
  audio: '<path d="M9 18V6l11-2v12"/><circle cx="6.6" cy="18" r="2.6"/><circle cx="17.6" cy="16" r="2.6"/>',
  pdf: '<path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v4h4M8.5 13h7M8.5 16.5h7"/>',
  code: '<path d="M8.5 7L4 12l4.5 5M15.5 7L20 12l-4.5 5"/>',
  archive: '<rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="M12 3.5v4m0 2v1.5m0 2.5v2.5M9.5 20v-3.5h5V20"/>',
  doc: '<path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v4h4M8.5 12h7M8.5 15.5h7M8.5 19h4"/>',
  sheet: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9.5h16M4 15h16M9.5 4v16M15 4v16"/>',
  slide: '<rect x="4" y="4.5" width="16" height="12" rx="2"/><path d="M12 16.5v3M8.5 21.5h7M9.5 12l2.5-4 2.5 4"/>',
  file: '<path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v4h4"/>',
};

const CODE_EXT = new Set(['js','mjs','ts','tsx','jsx','html','htm','css','scss','json','xml','yml','yaml','py','rb','go','rs','java','c','cpp','h','sh','bat','ps1','sql','toml','ini','conf']);
const ARCHIVE_EXT = new Set(['zip','rar','7z','tar','gz','bz2','xz','iso','dmg']);

function category(item) {
  if (item.type === 'folder') return 'folder';
  const ext = item.name.split('.').pop().toLowerCase();
  const m = item.mime || '';
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (CODE_EXT.has(ext)) return 'code';
  if (ARCHIVE_EXT.has(ext)) return 'archive';
  if (['doc','docx','rtf','odt'].includes(ext)) return 'doc';
  if (['xls','xlsx','csv','ods'].includes(ext)) return 'sheet';
  if (['ppt','pptx','odp'].includes(ext)) return 'slide';
  if (['txt','md','log'].includes(ext)) return 'doc';
  return 'file';
}
const GRAD = { folder:'g-folder', image:'g-image', video:'g-video', audio:'g-audio', pdf:'g-pdf', code:'g-code', archive:'g-archive', doc:'g-doc', sheet:'g-sheet', slide:'g-slide', file:'g-file' };

const ftileSvg = (cat) => `<svg viewBox="0 0 24 24">${GLYPHS[cat]}</svg>`;

const CHECK_SVG = '<svg viewBox="0 0 24 24"><path d="M5 13l4 4 10-10"/></svg>';

/* ── rendering ───────────────────────────────────────────────────────── */

function applyFilterSort() {
  const f = state.filter.toLowerCase();
  let items = state.items.filter((i) => !f || i.name.toLowerCase().includes(f));
  const [key, dir] = state.sort.split('-');
  const mul = dir === 'desc' ? -1 : 1;
  items = items.slice().sort((a, b) => {
    if (key === 'size') return (a.size - b.size) * mul;
    if (key === 'date') return (a.updated_at - b.updated_at) * mul;
    return a.name.localeCompare(b.name, undefined, { numeric: true }) * mul;
  });
  // folders first
  items.sort((a, b) => (b.type === 'folder') - (a.type === 'folder'));
  state.filtered = items;
}

function render() {
  renderCrumbs();
  applyFilterSort();
  const items = state.filtered;
  $('#empty').hidden = items.length > 0 || state.loadedPath === null;

  if (state.view === 'grid') {
    $('#grid').style.display = '';
    $('#list-wrap').hidden = true;
    $('#grid').innerHTML = items.map(tileHtml).join('');
  } else {
    $('#grid').style.display = 'none';
    $('#list-wrap').hidden = false;
    $('#list-body').innerHTML = items.map(rowHtml).join('');
  }
  updateBulkbar();
  $('#btn-view').innerHTML = state.view === 'grid'
    ? '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 10h16M4 15.5h16M10.5 10V20"/></svg>'
    : '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/></svg>';
}

function tileHtml(item) {
  const cat = category(item);
  const sel = state.sel.has(item.path);
  const meta = item.type === 'folder'
    ? 'Folder'
    : fmtBytes(item.size);
  return `
  <div class="tile ${sel ? 'selected' : ''}" data-path="${escAttr(item.path)}" data-type="${item.type}">
    <button class="pick ${sel ? 'checked' : ''}" title="Select">${CHECK_SVG}</button>
    <div class="ftile ${GRAD[cat]}">${ftileSvg(cat)}${mountBadge(item)}</div>
    <span class="name">${escHtml(item.name)}</span>
    <span class="meta">${item.mount ? escHtml(MOUNT_LABEL[item.mount.type] || 'Mount') : meta}</span>
  </div>`;
}

function rowHtml(item) {
  const cat = category(item);
  const sel = state.sel.has(item.path);
  return `
  <tr class="row ${sel ? 'selected' : ''}" data-path="${escAttr(item.path)}" data-type="${item.type}">
    <td class="pick-cell"><button class="pick ${sel ? 'checked' : ''}" title="Select">${CHECK_SVG}</button></td>
    <td><div class="cell-name"><div class="ftile ${GRAD[cat]}">${ftileSvg(cat)}${mountBadge(item)}</div><span class="name">${escHtml(item.name)}</span></div></td>
    <td class="meta">${item.type === 'folder' ? '—' : fmtBytes(item.size)}</td>
    <td class="meta">${fmtDate(item.updated_at)}</td>
    <td class="meta"></td>
  </tr>`;
}

const MOUNT_LABEL = { s3: 'S3 storage', webdav: 'WebDAV storage' };
function mountBadge(item) {
  if (!item.mount) return '';
  return `<span class="mount-badge" title="${escAttr(item.mount.name + ' · ' + (MOUNT_LABEL[item.mount.type] || 'mount'))}">${item.mount.type === 's3' ? 'S3' : 'DAV'}</span>`;
}

function escHtml(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function escAttr(s) { return escHtml(s); }

function renderCrumbs() {
  const parts = state.path.split('/').filter(Boolean);
  let html = `<a href="#" data-crumb="/">Home</a>`;
  let acc = '';
  for (const p of parts) {
    acc += '/' + p;
    html += `<span class="sep">›</span><a href="#" data-crumb="${escAttr(acc)}">${escHtml(p)}</a>`;
  }
  $('#breadcrumbs').innerHTML = html || `<span class="here">Home</span>`;
  const up = $('#btn-up');
  if (up) up.disabled = state.path === '/';
}

// `push` adds a browser-history entry so Back / Forward / swipe-back walk the folders.
async function load(path, { push = true } = {}) {
  $('#skeleton').hidden = false;
  $('#empty').hidden = true;
  $('#skeleton').innerHTML = Array.from({ length: 8 }, () => '<div class="skeleton-tile"></div>').join('');
  $('#grid').style.display = 'none';
  $('#list-wrap').hidden = true;
  try {
    const data = await api('/list?path=' + encodeURIComponent(path));
    state.path = data.path || path;
    state.items = data.items;
    state.backend = data.backend || 'd1';
    state.sel.clear();
    state.loadedPath = state.path;
    const hash = '#' + encodeURIComponent(state.path);
    if (push && location.hash !== hash) history.pushState({ path: state.path }, '', hash);
    else history.replaceState({ path: state.path }, '', hash);
    render();
  } catch (e) {
    if (e.message !== '401') toast(e.message, 'err');
  } finally {
    $('#skeleton').hidden = true;
    if (state.view === 'grid') $('#grid').style.display = '';
    else $('#list-wrap').hidden = false;
  }
}

/* ── selection & bulk bar ────────────────────────────────────────────── */

function toggleSel(path) {
  state.sel.has(path) ? state.sel.delete(path) : state.sel.add(path);
  refreshSelection();
}
function refreshSelection() {
  $$('.tile, tr.row').forEach((el) => {
    const on = state.sel.has(el.dataset.path);
    el.classList.toggle('selected', on);
    const pick = $('.pick', el);
    if (pick) pick.classList.toggle('checked', on);
  });
  updateBulkbar();
}
function updateBulkbar() {
  const n = state.sel.size;
  $('#bulkbar').hidden = n === 0;
  if (n) $('#bulk-count').textContent = `${n} item${n > 1 ? 's' : ''} selected`;
}

async function bulkDelete() {
  const n = state.sel.size;
  if (!n) return;
  const ok = await confirmModal(`Delete ${n} item${n > 1 ? 's' : ''}?`, 'Folders are deleted recursively along with everything inside. This cannot be undone.');
  if (!ok) return;
  let done = 0, fail = 0;
  for (const p of [...state.sel]) {
    try { await jsonReq('/delete', { path: p }); done++; }
    catch (e) { fail++; console.error(e); }
  }
  state.sel.clear();
  toast(`Deleted ${done}${fail ? `, failed ${fail}` : ''}`, fail ? 'err' : 'ok');
  await load(state.path);
}

/* ── context menu ────────────────────────────────────────────────────── */

const ICONS = {
  open: '<path d="M14 4h6v6M20 4l-9 9M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4"/>',
  download: '<path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/>',
  office: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9l2 6 2-4 2 4 2-6"/>',
  share: '<circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="M8.2 10.8l7.6-4.1M8.2 13.2l7.6 4.1"/>',
  copylink: '<path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.6-5.6l-1.5 1.5M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.6 5.6l1.5-1.5"/>',
  rename: '<path d="M15 5l4 4L8 20H4v-4L15 5zM13 7l4 4"/>',
  move: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zm6 5h6m0 0l-2.5-2.5M15 12l-2.5 2.5"/>',
  copyto: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  mount: '<ellipse cx="12" cy="6" rx="7" ry="2.6"/><path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6M5 12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6"/>',
  delete: '<path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-9 0l1 13a1 1 0 0 0 1 .9h8a1 1 0 0 0 1-.9L18 7M10 11v6M14 11v6"/>',
};

function ctxActions(items) {
  const one = items.length === 1 ? items[0] : null;
  const a = (id, label, extra = {}) => ({ id, label, icon: ICONS[extra.icon || id], ...extra });
  const out = [a('open', 'Open')];
  if (items.some((i) => i.type === 'file')) out.push(a('download', 'Download'));
  if (one && one.type === 'file' && isEditable(one)) out.push(a('edit', 'Edit'));
  if (one && one.type === 'file' && isOffice(one)) out.push(a('office', 'View online (Office)'));
  out.push('-');
  if (one && one.type === 'file') out.push(a('share', 'Share…'));
  if (one && one.type === 'file') out.push(a('copylink', 'Copy private link'));
  out.push('-');
  if (one) out.push(a('rename', one.mount ? 'Rename mount' : 'Rename'));
  if (!items.some((i) => i.mount)) {
    out.push(a('move', 'Move to…'), a('copyto', 'Copy to…'), '-', a('delete', 'Delete', { destructive: true }));
  } else if (one) {
    out.push('-', a('mountcfg', 'Mount settings…', { icon: 'mount' }));
  }
  return out;
}

function openCtxMenu(x, y, items) {
  const menu = $('#ctxmenu');
  menu.innerHTML = ctxActions(items).map((a) =>
    a === '-' ? '<hr>' :
    `<button data-act="${a.id}" class="${a.destructive ? 'destructive' : ''}">
       <svg viewBox="0 0 24 24">${a.icon}</svg>${a.label}</button>`).join('')
    .replace(/^(<hr>)+|(<hr>)+$/g, '').replace(/(<hr>){2,}/g, '<hr>');
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, innerWidth - r.width - 10) + 'px';
  menu.style.top = Math.min(y, innerHeight - r.height - 10) + 'px';
  menu.onclick = async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    hideCtxMenu();
    await handleAction(btn.dataset.act, items);
  };
}
function hideCtxMenu() { $('#ctxmenu').hidden = true; }

async function handleAction(act, items) {
  const one = items.length === 1 ? items[0] : null;
  try {
    switch (act) {
      case 'open':
        if (one) openItem(one);
        break;
      case 'download':
        for (const it of items) if (it.type === 'file') downloadFile(it.path);
        break;
      case 'copylink':
        if (one && one.type === 'file') {
          const url = location.origin + '/api/download?path=' + encodeURIComponent(one.path);
          await copyText(url);
          toast('Private link copied (requires your login)', 'ok');
        }
        break;
      case 'edit':
        if (one) await editFile(one);
        break;
      case 'office':
        if (one) await viewOffice(one);
        break;
      case 'share':
        if (one) await shareDialog(one);
        break;
      case 'mountcfg':
        if (one && one.mount) await mountsDialog(one.mount.id);
        break;
      case 'rename': {
        if (!one) break;
        const name = await promptModal('Rename', one.name, (v) =>
          validName(v) ? '' : 'Invalid name (no slashes, not empty)');
        if (name && name !== one.name) {
          await jsonReq('/move', { from: one.path, to: joinName(parentOf(one.path), name) });
          toast('Renamed', 'ok');
          await load(state.path);
        }
        break;
      }
      case 'move': {
        const dest = await folderPickerModal(`Move ${items.length > 1 ? items.length + ' items' : '“' + items[0].name + '”'}`);
        if (dest === null) break;
        for (const it of items) {
          const target = dest === '/' ? '/' + it.name : dest + '/' + it.name;
          await jsonReq('/move', { from: it.path, to: target });
        }
        toast('Moved', 'ok');
        state.sel.clear();
        await load(state.path);
        break;
      }
      case 'copyto': {
        const dest = await folderPickerModal(`Copy ${items.length > 1 ? items.length + ' items' : '“' + items[0].name + '”'}`);
        if (dest === null) break;
        for (const it of items) {
          const target = dest === '/' ? '/' + it.name : dest + '/' + it.name;
          await jsonReq('/copy', { from: it.path, to: target });
        }
        toast('Copied', 'ok');
        await load(state.path);
        break;
      }
      case 'delete':
        state.sel = new Set(items.map((i) => i.path));
        refreshSelection();
        await bulkDelete();
        break;
    }
  } catch (e) { toast(e.message, 'err'); }
}

function parentOf(p) { return p.slice(0, p.lastIndexOf('/')) || '/'; }
function joinName(dir, name) { return dir === '/' ? '/' + name : dir + '/' + name; }

const RANGED_DL_MIN = 4 * 1024 * 1024;

async function downloadFile(path) {
  const item = state.items.find((i) => i.path === path);
  const a = document.createElement('a');
  a.download = item ? item.name : '';
  // Large D1 files are fetched in Range pieces (each answer is small enough for
  // the Workers CPU limit) and saved from memory; everything else is a plain link.
  if (item && !item.backend && item.size > RANGED_DL_MIN) {
    try {
      toast(`Downloading ${item.name}…`);
      const blob = await fetchRanged('/api/download?path=' + encodeURIComponent(path), item.size, item.mime);
      a.href = URL.createObjectURL(blob);
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60e3);
      return;
    } catch (e) { toast(`Download failed: ${e.message}`, 'err'); return; }
  }
  a.href = '/api/download?path=' + encodeURIComponent(path) + '&dl=1';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Fetch [0, size) with sequential Range requests (the server may answer with less
// than asked — we continue from wherever it stopped), 5 attempts per request.
async function fetchRanged(url, size, mime) {
  const parts = [];
  let pos = 0;
  while (pos < size) {
    let lastErr;
    let got = null;
    for (let attempt = 0; attempt < PIECE_ATTEMPTS && !got; attempt++) {
      if (attempt) await sleep(500 * 2 ** (attempt - 1));
      try {
        const r = await fetch(url, { credentials: 'same-origin', headers: { Range: `bytes=${pos}-${Math.min(size, pos + 8 * 1024 * 1024) - 1}` } });
        if (!r.ok) { lastErr = await responseError(r); if (!retryable(lastErr)) break; continue; }
        const buf = await r.arrayBuffer();
        if (r.status === 200) { if (buf.byteLength !== size) { lastErr = new Error('incomplete response'); continue; } return new Blob([buf], { type: mime || '' }); }
        const cr = /bytes (\d+)-/.exec(r.headers.get('content-range') || '');
        if (!buf.byteLength || !cr || Number(cr[1]) !== pos) { lastErr = new Error('bad range response'); continue; }
        got = buf;
      } catch (e) { lastErr = e; }
    }
    if (!got) throw lastErr || new Error('Download failed');
    parts.push(got);
    pos += got.byteLength;
  }
  return new Blob(parts, { type: mime || '' });
}

function openItem(item) {
  if (item.type === 'folder') { load(item.path); return; }
  previewItem(item);
}

/* ── modals ──────────────────────────────────────────────────────────── */

function buildModal(title, bodyEl, actions, { cls = '' } = {}) {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal glass ${cls}"><h3></h3><div class="body"></div><div class="actions"></div></div>`;
  $('h3', back).textContent = title;
  $('.body', back).appendChild(bodyEl);
  const actRow = $('.actions', back);
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = 'btn small ' + (a.cls || 'ghost');
    b.textContent = a.label;
    b.onclick = () => (a.onClick ? a.onClick(back, close) : close(undefined));
    actRow.appendChild(b);
  }
  function close(result) { back.remove(); document.removeEventListener('keydown', escKey); back._resolve(result); }
  back._close = close;
  // Only the topmost dialog reacts to Escape.
  const escKey = (e) => {
    if (e.key === 'Escape' && back.isConnected && back === $('#modal-root > .modal-back:last-child')) close(undefined);
  };
  document.addEventListener('keydown', escKey);
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(undefined); });
  $('#modal-root').appendChild(back);
  return new Promise((res) => { back._resolve = res; });
}

function promptModal(title, initial = '', validate) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<input type="text" spellcheck="false">`;
  const input = $('input', wrap);
  input.value = initial;
  const err = document.createElement('p');
  err.className = 'msg'; err.style.color = '#ff8fa5'; err.style.marginTop = '8px';
  wrap.appendChild(err);
  setTimeout(() => { input.focus(); input.select(); });
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      const v = input.value.trim();
      const problem = validate?.(v);
      if (problem) { err.textContent = problem; return; }
      wrap.closest('.modal-back')?._close?.(v);
    }
  };
  return buildModal(title, wrap, [
    { label: 'Cancel' },
    { label: 'Save', cls: 'primary', onClick: (back, close) => {
      const v = input.value.trim();
      const problem = validate?.(v);
      if (problem) { err.textContent = problem; return; }
      close(v);
    } },
  ]);
}

function confirmModal(title, msg, okLabel = 'Delete', okCls = 'danger') {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="msg"></p>`;
  $('p', wrap).textContent = msg;
  return buildModal(title, wrap, [
    { label: 'Cancel' },
    { label: okLabel, cls: okCls, onClick: (back, close) => close(true) },
  ]).then((v) => v === true);
}

// Generic multiple-choice dialog → resolves with the chosen value (undefined on dismiss).
function chooseModal(title, msg, choices) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `<p class="msg"></p>`;
  $('p', wrap).textContent = msg;
  return buildModal(title, wrap, choices.map((c) => ({
    label: c.label, cls: c.cls || 'ghost', onClick: (back, close) => close(c.value),
  })));
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
  }
}

async function folderPickerModal(title) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <input type="search" placeholder="Filter folders…">
    <div class="folder-pick"></div>`;
  let folders = [];
  let chosen = state.path;
  try { folders = (await api('/dirs')).folders; } catch { folders = ['/']; }

  function paint(filter = '') {
    const list = folders.filter((f) => !filter || f.toLowerCase().includes(filter.toLowerCase()));
    $('.folder-pick', wrap).innerHTML =
      list.map((f) => `
        <label class="${f === chosen ? 'sel' : ''}" data-f="${escAttr(f)}">
          <input type="radio" name="fpick" ${f === chosen ? 'checked' : ''}>
          <svg viewBox="0 0 24 24">${GLYPHS.folder}</svg>
          <span>${escHtml(f === '/' ? '/ (root)' : f)}</span>
        </label>`).join('') || '<p class="msg">No match</p>';
    $$('.folder-pick label', wrap).forEach((lab) => {
      lab.onclick = () => { chosen = lab.dataset.f; paint($('.pick-filter', wrap)?.value ?? $('input', wrap).value); };
    });
  }
  paint();
  $('input[type=search]', wrap).oninput = (e) => paint(e.target.value);

  const result = await buildModal(title, wrap, [
    { label: 'Cancel' },
    { label: 'Choose', cls: 'primary', onClick: (back, close) => close(chosen) },
  ]);
  return result;   // string or undefined(cancel)
}

/* ── preview ─────────────────────────────────────────────────────────── */

const TEXT_EXT = new Set(['txt','md','markdown','log','json','csv','tsv','yml','yaml','xml','ini','conf','cfg','toml','env','gitignore','properties','svg']);
const OFFICE_EXT = new Set(['doc','docx','xls','xlsx','ppt','pptx']);
const isOffice = (item) => OFFICE_EXT.has(ext(item.name));
function isTextLike(item) {
  const e = ext(item.name), m = item.mime || '';
  return TEXT_EXT.has(e) || CODE_EXT.has(e) || m.startsWith('text/') || item.name.toLowerCase() === 'dockerfile' ||
    ['json','javascript','typescript','markdown','xml','yaml','toml'].some((t) => m.includes(t));
}
const isEditable = (item) => item.type === 'file' && isTextLike(item) && item.size <= state.config.maxEditSize;
const isMarkdown = (item) => ['md', 'markdown'].includes(ext(item.name));
const fileUrl = (path) => '/api/download?path=' + encodeURIComponent(path);
const loadEditor = () => import('/editor.js');

async function previewItem(item) {
  const cat = category(item);
  const url = fileUrl(item.path);
  const body = document.createElement('div');
  body.className = 'preview-body';
  body.innerHTML = `<div class="preview-name">${escHtml(item.name)} · ${fmtBytes(item.size)}</div>`;
  const holder = document.createElement('div');
  holder.className = 'preview-holder';
  let wide = false;

  // <img>/<iframe> fetch without Range; large D1 files are fetched in Range
  // pieces instead (each request stays within the Workers CPU budget).
  let blobUrl = null;
  if ((cat === 'image' || cat === 'pdf') && !item.backend && item.size > 2 * 1024 * 1024) {
    try { blobUrl = URL.createObjectURL(await fetchRanged(url, item.size, item.mime)); } catch { /* fall back to plain URL */ }
  }
  const src = blobUrl || url;

  try {
    if (cat === 'image') {
      holder.innerHTML = `<img src="${src}" alt="">`;
      wide = true;
    } else if (cat === 'video') {
      holder.innerHTML = `<video src="${url}" controls autoplay playsinline preload="metadata"></video>`;
      wide = true;
    } else if (cat === 'audio') {
      holder.innerHTML = `<audio src="${url}" controls autoplay preload="metadata"></audio>`;
    } else if (cat === 'pdf') {
      holder.innerHTML = `<iframe class="pdf-frame" src="${src}" title="PDF preview"></iframe>`;
      wide = true;
    } else if (isOffice(item)) {
      holder.innerHTML = `<p class="msg">Office documents can be opened with Microsoft's online viewer (creates a temporary 1-hour public link).</p>`;
    } else if (isTextLike(item)) {
      if (item.size <= 512 * 1024) {
        const text = await fetch(url, { credentials: 'same-origin', cache: 'no-store' }).then((r) => r.text());
        if (isMarkdown(item)) {
          holder.innerHTML = `<div class="md-body preview-md"></div>`;
          wide = true;
          try { $('.md-body', holder).innerHTML = await (await loadEditor()).renderMarkdown(text); }
          catch { holder.innerHTML = '<pre></pre>'; $('pre', holder).textContent = text; }
        } else {
          holder.innerHTML = `<pre></pre>`;
          $('pre', holder).textContent = text;
        }
      } else {
        holder.innerHTML = `<p class="msg">Text file too large to preview — use Download${isEditable(item) ? ' or Edit' : ''}.</p>`;
      }
    } else {
      holder.innerHTML = `<p class="msg">No inline preview for this type.</p>`;
    }
  } catch { /* fall through */ }
  body.prepend(holder);

  const actions = [{ label: 'Download', cls: 'primary', onClick: () => downloadFile(item.path) }];
  if (isEditable(item)) actions.push({ label: 'Edit', onClick: (back, close) => { close(); editFile(item); } });
  if (isOffice(item)) actions.push({ label: 'View online', onClick: () => viewOffice(item) });
  actions.push({ label: 'Share…', onClick: () => shareDialog(item) });
  actions.push({ label: 'Close' });
  await buildModal(item.name, body, actions, { cls: wide ? 'wide' : '' });
  if (blobUrl) URL.revokeObjectURL(blobUrl);
}

function ext(name) { return (name.split('.').pop() || '').toLowerCase(); }

/* ── online editor ───────────────────────────────────────────────────── */

async function writeText(path, text, { expected = null, create = false } = {}) {
  let q = '/api/write?path=' + encodeURIComponent(path);
  if (create) q += '&create=1';
  if (expected != null) q += '&expected=' + encodeURIComponent(expected);
  const r = await fetch(q, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 409 && data.conflict) throw Object.assign(new Error(data.error || 'Conflict'), { conflict: true });
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function editFile(item) {
  if (item.size > state.config.maxEditSize) { toast(`Too large to edit online (max ${fmtBytes(state.config.maxEditSize)})`, 'err'); return; }
  const fetchLatest = async () => {
    const st = await api('/stat?path=' + encodeURIComponent(item.path));
    const text = await fetch(fileUrl(item.path), { credentials: 'same-origin', cache: 'no-store' }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    });
    return { text, updatedAt: st.updated_at };
  };
  try {
    const [{ openEditor }, cur] = await Promise.all([loadEditor(), fetchLatest()]);
    await openEditor({
      name: item.name, path: item.path, text: cur.text, updatedAt: cur.updatedAt,
      save: (text, expected) => writeText(item.path, text, { expected }),
      reload: fetchLatest,
      choose: chooseModal,
      toast,
      onClose: () => { if (state.path === parentOf(item.path)) load(state.path, { push: false }); },
    });
  } catch (e) { toast('Cannot open editor: ' + e.message, 'err'); }
}

async function newTextFile() {
  const name = await promptModal('New text file', 'untitled.txt', (v) =>
    validName(v) ? '' : 'Invalid file name');
  if (!name) return;
  const path = joinName(state.path, name);
  try {
    await writeText(path, '', { create: true });
    await load(state.path, { push: false });
    const item = state.items.find((i) => i.path === path) || { name, path, type: 'file', size: 0, mime: 'text/plain' };
    await editFile(item);
  } catch (e) { toast(e.message, 'err'); }
}

/* ── Office online viewer ────────────────────────────────────────────── */

async function viewOffice(item) {
  const ok = await confirmModal('View with Microsoft Office Online',
    'This creates a temporary PUBLIC link to this file (valid for 1 hour) and sends it to Microsoft\'s Office viewer. Anyone who obtains that link can download the file until it expires.',
    'Create link & open', 'primary');
  if (!ok) return;
  try {
    const { share } = await jsonReq('/shares', { path: item.path, expires_in: 3600 });
    const viewer = 'https://view.officeapps.live.com/op/view.aspx?src=' + encodeURIComponent(location.origin + share.direct);
    const w = window.open(viewer, '_blank', 'noopener');
    if (!w) {
      const wrap = document.createElement('div');
      wrap.innerHTML = `<p class="msg">Your browser blocked the pop-up. <a target="_blank" rel="noopener" href="${escAttr(viewer)}">Open the viewer</a>.</p>`;
      buildModal('Office viewer', wrap, [{ label: 'Close' }]);
    }
  } catch (e) { toast(e.message, 'err'); }
}

/* ── sharing ─────────────────────────────────────────────────────────── */

const EXPIRY = [
  ['3600', '1 hour'], ['86400', '1 day'], ['604800', '7 days'], ['2592000', '30 days'], ['', 'Never'],
];

function fmtExpiry(s) {
  if (!s.expires_at) return 'never expires';
  const left = s.expires_at - Date.now();
  if (left <= 0) return 'expired';
  if (left < 3600e3) return `expires in ${Math.max(1, Math.round(left / 60e3))} min`;
  if (left < 86400e3) return `expires in ${Math.round(left / 3600e3)} h`;
  return `expires ${new Date(s.expires_at).toLocaleDateString()}`;
}

// Direct link = the raw file; pasted into Markdown/HTML it renders inline.
function shareKind(path) {
  const e = ext(path);
  if (/^(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/.test(e)) return 'image';
  if (/^(mp4|webm|mov|m4v|ogv|mkv)$/.test(e)) return 'video';
  if (/^(mp3|wav|ogg|oga|flac|m4a|aac|opus)$/.test(e)) return 'audio';
  return 'other';
}
function shareMarkdown(s) {
  const url = location.origin + s.direct;
  const name = s.path.split('/').pop();
  const mdText = name.replace(/([\[\]\\])/g, '\\$1');
  switch (shareKind(s.path)) {
    case 'image': return `![${mdText}](${url})`;
    case 'video': return `<video src="${url}" controls></video>`;
    case 'audio': return `<audio src="${url}" controls></audio>`;
    default: return `[${mdText}](${url})`;
  }
}

function shareRowHtml(s, { showPath = false } = {}) {
  const st = s.status !== 'active' ? ` <span class="pill bad">${s.status === 'unsupported' ? 'folder link (no longer supported)' : s.status}</span>` : '';
  return `<div class="share-row" data-token="${escAttr(s.token)}">
    <div class="share-info">
      ${showPath ? `<strong>${escHtml(s.path)}</strong>` : ''}
      ${s.direct ? `<code class="share-url" title="Direct link">${escHtml(location.origin + s.direct)}</code>` : ''}
      <span>${s.has_password ? '🔒 needs ?pwd=… · ' : ''}${fmtExpiry(s)} · ${s.downloads}${s.max_downloads ? '/' + s.max_downloads : ''} downloads${st}</span>
    </div>
    <div class="share-btns">
      ${s.direct ? `<button class="btn small primary" data-copy="${escAttr(location.origin + s.direct)}" title="Copy the direct link">Copy</button>
      <button class="btn small ghost" data-copy="${escAttr(shareMarkdown(s))}" data-what="Markdown" title="Copy as Markdown (renders inline)">Copy Markdown</button>` : ''}
      <button class="btn small danger" data-revoke="${escAttr(s.token)}">Revoke</button>
    </div>
  </div>`;
}

function bindShareRows(root, refresh) {
  root.addEventListener('click', async (e) => {
    const c = e.target.closest('[data-copy]');
    if (c) { await copyText(c.dataset.copy); toast(`${c.dataset.what || 'Direct link'} copied`, 'ok'); return; }
    const r = e.target.closest('[data-revoke]');
    if (r) {
      try {
        await api('/shares/' + encodeURIComponent(r.dataset.revoke), { method: 'DELETE' });
        toast('Link revoked', 'ok');
        refresh();
      } catch (err) { toast(err.message, 'err'); }
    }
  });
}

async function shareDialog(item) {
  if (item.type !== 'file') { toast('Only files can be shared', 'err'); return; }
  const wrap = document.createElement('div');
  wrap.className = 'form';
  wrap.innerHTML = `
    <p class="msg">Creates a direct link to the raw file — anyone with it can view and download the file, no login needed. Paste it into Markdown and images, videos and audio render inline.</p>
    <label>Expires<select name="exp">${EXPIRY.map(([v, l]) => `<option value="${v}" ${v === '604800' ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label>Password <small>(optional — the link then needs ?pwd=…, which also works in embeds)</small><input type="text" name="pw" autocomplete="new-password" placeholder="Leave empty for no password"></label>
    <label>Max downloads <small>(optional)</small><input type="number" name="max" min="1" placeholder="Unlimited"></label>
    <div class="share-result" hidden></div>
    <div class="share-existing"></div>`;
  const existing = $('.share-existing', wrap);
  const refresh = async () => {
    try {
      const { shares } = await api('/shares?path=' + encodeURIComponent(item.path));
      existing.innerHTML = shares.length ? `<h4>Existing links</h4>${shares.map((s) => shareRowHtml(s)).join('')}` : '';
    } catch { existing.innerHTML = ''; }
  };
  bindShareRows(existing, refresh);
  bindShareRows($('.share-result', wrap), refresh);
  refresh();
  await buildModal(`Share “${item.name}”`, wrap, [
    { label: 'Close' },
    { label: 'Create link', cls: 'primary', onClick: async () => {
      const password = $('[name=pw]', wrap).value || '';
      const body = {
        path: item.path,
        expires_in: $('[name=exp]', wrap).value ? Number($('[name=exp]', wrap).value) : null,
        password: password || undefined,
        max_downloads: $('[name=max]', wrap).value ? Number($('[name=max]', wrap).value) : null,
      };
      try {
        const { share } = await jsonReq('/shares', body);
        const res = $('.share-result', wrap);
        const direct = location.origin + share.direct + (password ? '?pwd=' + encodeURIComponent(password) : '');
        const md = shareMarkdown({ ...share, direct: share.direct + (password ? '?pwd=' + encodeURIComponent(password) : '') });
        res.hidden = false;
        res.innerHTML = `<h4>New direct link ${share.has_password ? '(password protected)' : ''}</h4>
          <div class="link-row"><input type="text" readonly value="${escAttr(direct)}"><button class="btn small primary" data-copy="${escAttr(direct)}">Copy</button></div>
          <div class="link-row"><input type="text" readonly value="${escAttr(md)}"><button class="btn small ghost" data-copy="${escAttr(md)}" data-what="Markdown">Copy Markdown</button></div>
          <p class="msg small">Serves the raw file inline (Markdown, HTML, players, download managers). Add <code>?dl=1</code> to force a download.${share.has_password ? ' The password is part of the link above — anyone with it can open the file.' : ''}</p>`;
        await copyText(direct);
        toast('Direct link created and copied', 'ok');
        refresh();
      } catch (e) { toast(e.message, 'err'); }
    } },
  ], { cls: 'medium' });
}

async function sharesManager() {
  const wrap = document.createElement('div');
  wrap.innerHTML = '<div class="share-list"><p class="msg">Loading…</p></div>';
  const list = $('.share-list', wrap);
  const refresh = async () => {
    try {
      const { shares } = await api('/shares');
      list.innerHTML = shares.length ? shares.map((s) => shareRowHtml(s, { showPath: true })).join('')
        : '<p class="msg">No shared links yet. Right-click a file → Share…</p>';
    } catch (e) { list.innerHTML = `<p class="msg">${escHtml(e.message)}</p>`; }
  };
  bindShareRows(list, refresh);
  refresh();
  await buildModal('Shared links', wrap, [{ label: 'Close' }], { cls: 'medium' });
}

/* ── mounts ──────────────────────────────────────────────────────────── */

const MOUNT_FIELDS = {
  s3: [
    ['endpoint', 'Endpoint', 'https://<account>.r2.cloudflarestorage.com · https://s3.us-east-1.amazonaws.com (empty = AWS)'],
    ['region', 'Region', 'us-east-1 (R2: auto)'],
    ['bucket', 'Bucket', 'my-bucket'],
    ['prefix', 'Prefix (optional)', 'folder/inside/bucket'],
    ['accessKeyId', 'Access key ID', ''],
    ['secretAccessKey', 'Secret access key', '', 'secret'],
    ['pathStyle', 'Path-style URLs (MinIO, some B2/Wasabi setups)', '', 'check'],
    ['directLink', 'Direct links: downloads & shares redirect to short-lived presigned URLs (bucket traffic bypasses Cloudflare)', '', 'check'],
  ],
  webdav: [
    ['url', 'WebDAV URL', 'https://cloud.example.com/remote.php/dav/files/me/'],
    ['username', 'Username', ''],
    ['password', 'Password', '', 'secret'],
  ],
};

async function mountsDialog(editId = null) {
  const wrap = document.createElement('div');
  wrap.className = 'mounts';
  let data = { enabled: false, mounts: [] };

  async function refresh() {
    try { data = await api('/mounts'); } catch (e) { wrap.innerHTML = `<p class="msg">${escHtml(e.message)}</p>`; return; }
    renderList();
  }

  function renderList() {
    if (!data.enabled) {
      wrap.innerHTML = `<p class="msg">Mounts are disabled because the <code>APP_SECRET</code> environment variable is not set.
        It encrypts storage credentials in D1. Set it (32+ random bytes, e.g. <code>openssl rand -base64 32</code>) as a secret on your Pages project and redeploy.</p>`;
      return;
    }
    wrap.innerHTML = `
      <p class="msg">Attach S3-compatible buckets (AWS, R2, B2, MinIO, Wasabi) or WebDAV servers as folders. Credentials are encrypted with APP_SECRET and never sent back to the browser.</p>
      <div class="mount-list">${data.mounts.map((m) => `
        <div class="share-row">
          <div class="share-info"><strong>${escHtml(m.path)}</strong>
            <span>${escHtml(m.name)} · ${m.type === 's3' ? 'S3' : 'WebDAV'}${m.config ? ' · ' + escHtml(m.type === 's3' ? (m.config.bucket + (m.config.prefix ? '/' + m.config.prefix : '')) : m.config.url) : ''}${m.error ? ' · <span class="pill bad">' + escHtml(m.error) + '</span>' : ''}</span></div>
          <div class="share-btns">
            <button class="btn small ghost" data-open="${escAttr(m.path)}">Open</button>
            <button class="btn small ghost" data-edit="${escAttr(m.id)}">Edit</button>
            <button class="btn small danger" data-del="${escAttr(m.id)}">Remove</button>
          </div>
        </div>`).join('') || '<p class="msg">No mounts yet.</p>'}</div>
      <button class="btn small primary" data-add>+ Add mount</button>`;
  }

  function renderForm(m) {
    const isNew = !m;
    let type = m ? m.type : 's3';
    const cfg = (m && m.config) || {};
    const defPath = joinName(state.backend === 'd1' ? state.path : '/', 'storage');
    wrap.innerHTML = `
      <div class="form">
        <label>Type<select name="type" ${isNew ? '' : ''}><option value="s3">S3-compatible</option><option value="webdav">WebDAV</option></select></label>
        <label>Folder path <small>(a new folder; its parent must exist in D1)</small><input type="text" name="path" value="${escAttr(m ? m.path : defPath)}"></label>
        <label>Display name<input type="text" name="name" value="${escAttr(m ? m.name : '')}" placeholder="optional"></label>
        <div class="type-fields"></div>
        <p class="msg small test-out"></p>
        <div class="form-btns">
          <button class="btn small ghost" data-back>Back</button>
          <button class="btn small ghost" data-test>Test connection</button>
          <button class="btn small primary" data-save>${isNew ? 'Add mount' : 'Save'}</button>
        </div>
      </div>`;
    $('[name=type]', wrap).value = type;
    const paintFields = () => {
      type = $('[name=type]', wrap).value;
      $('.type-fields', wrap).innerHTML = MOUNT_FIELDS[type].map(([k, label, ph, kind]) => {
        if (kind === 'check') return `<label class="check"><input type="checkbox" name="${k}" ${cfg[k] ? 'checked' : ''}> ${escHtml(label)}</label>`;
        const isSecret = kind === 'secret';
        const set = isSecret && cfg[k + 'Set'] && m && m.type === type;
        return `<label>${escHtml(label)}<input type="${isSecret ? 'password' : 'text'}" name="${k}" autocomplete="off"
          value="${isSecret ? '' : escAttr(m && m.type === type ? (cfg[k] ?? '') : '')}" placeholder="${escAttr(set ? '•••••• saved — leave empty to keep' : ph)}"></label>`;
      }).join('');
    };
    paintFields();
    $('[name=type]', wrap).onchange = paintFields;
    const collect = () => {
      const config = {};
      for (const [k, , , kind] of MOUNT_FIELDS[type]) {
        const el = $(`[name=${k}]`, wrap);
        config[k] = kind === 'check' ? el.checked : el.value.trim();
      }
      return { type, path: $('[name=path]', wrap).value.trim(), name: $('[name=name]', wrap).value.trim(), config };
    };
    const out = $('.test-out', wrap);
    $('[data-test]', wrap).onclick = async () => {
      out.textContent = 'Testing…';
      try {
        const r = await jsonReq('/mounts/test', { ...collect(), id: m ? m.id : undefined });
        out.textContent = `✓ Connected (${r.ms} ms)`;
        out.style.color = 'var(--ok)';
      } catch (e) { out.textContent = '✗ ' + e.message; out.style.color = '#ff8fa5'; }
    };
    $('[data-back]', wrap).onclick = () => renderList();
    $('[data-save]', wrap).onclick = async () => {
      try {
        const body = collect();
        if (isNew) await jsonReq('/mounts', body);
        else await api('/mounts/' + encodeURIComponent(m.id), {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        toast(isNew ? 'Mount added' : 'Mount saved', 'ok');
        await refresh();
        await load(state.path, { push: false });
      } catch (e) { out.textContent = '✗ ' + e.message; out.style.color = '#ff8fa5'; }
    };
  }

  wrap.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.closest('[data-add]')) renderForm(null);
    const ed = t.closest('[data-edit]');
    if (ed) renderForm(data.mounts.find((x) => x.id === ed.dataset.edit));
    const op = t.closest('[data-open]');
    if (op) { wrap.closest('.modal-back')?._close?.(); load(op.dataset.open); }
    const del = t.closest('[data-del]');
    if (del) {
      const m = data.mounts.find((x) => x.id === del.dataset.del);
      const ok = await confirmModal(`Remove mount “${m.path}”?`,
        'Only the mount configuration is removed from D1 Drive. Files on the remote storage are NOT deleted.', 'Remove');
      if (!ok) return;
      try {
        await api('/mounts/' + encodeURIComponent(m.id), { method: 'DELETE' });
        toast('Mount removed', 'ok');
        await refresh();
        const inside = state.path === m.path || state.path.startsWith(m.path + '/');
        await load(inside ? parentOf(m.path) : state.path, { push: false });
      } catch (err) { toast(err.message, 'err'); }
    }
  });

  await refresh();
  if (editId) {
    const m = data.mounts.find((x) => x.id === editId);
    if (m) renderForm(m);
  }
  await buildModal('Storage mounts', wrap, [{ label: 'Close' }], { cls: 'medium' });
}

/* ── uploads ─────────────────────────────────────────────────────────── */

const DEFAULT_PIECE = 1024 * 1024;  // D1: bytes per HTTP request (the server says pieceSize)
const PIECE_PARALLEL = 3;
const PIECE_ATTEMPTS = 5;           // per piece; retried only on network errors / 5xx / 408 / 429

let trayVisible = false;

async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  trayVisible = true;
  $('#upload-tray').hidden = false;

  for (const file of files) uploadOne(file);
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const retryable = (e) => !e.status || e.status >= 500 || e.status === 408 || e.status === 429;

async function uploadOne(file) {
  if (state.backend === 'd1' && file.size > state.config.maxFileSize) {
    toast(`${file.name}: too large (max ${fmtBytes(state.config.maxFileSize)})`, 'err');
    return;
  }
  const el = document.createElement('div');
  el.className = 'up-item';
  el.innerHTML = `
    <div class="row1"><span class="nm">${escHtml(file.name)}</span><span class="st">0%</span></div>
    <div class="up-bar"><i></i></div>
    <div class="up-msg" hidden></div>`;
  $('#upload-list').appendChild(el);
  const bar = $('.up-bar i', el), st = $('.st', el), nm = $('.nm', el), msgEl = $('.up-msg', el);

  const setPct = (p, label) => {
    bar.style.width = p + '%';
    st.textContent = label ?? (p >= 100 ? 'finishing…' : p + '%');
  };

  let id = null;
  let failed = false;
  try {
    nm.textContent = file.name.length > 34 ? file.name.slice(0, 31) + '…' : file.name;
    const target = joinName(state.path, file.name);

    const init = await jsonReq('/upload-init', {
      path: target,
      size: file.size,
      mime: file.type || '',
    });
    id = init.id;
    const pieceSize = init.pieceSize || DEFAULT_PIECE;
    setPct(1);

    if (file.size > 0 && init.mode === 'single') {
      await xhrUpload(`/api/upload-piece?id=${encodeURIComponent(id)}&seq=0`, file,
        (loaded) => setPct(Math.min(99, Math.round((loaded / file.size) * 100))));
    } else if (file.size > 0) {
      const totalPieces = Math.ceil(file.size / pieceSize);
      let doneBytes = 0;
      let nextSeq = 0;
      const workers = Array.from({ length: Math.min(PIECE_PARALLEL, totalPieces) }, async () => {
        while (nextSeq < totalPieces && !failed) {
          const seq = nextSeq++;
          const start = seq * pieceSize;
          const blob = file.slice(start, Math.min(start + pieceSize, file.size));
          try {
            await sendPieceWithRetry(id, seq, blob, () => failed);
          } catch (e) { failed = true; throw e; }
          doneBytes += blob.size;
          setPct(Math.min(99, Math.round((doneBytes / file.size) * 100)));
        }
      });
      const results = await Promise.allSettled(workers);
      const bad = results.find((r) => r.status === 'rejected');
      if (bad) throw bad.reason;
    }
    await jsonReq('/upload-finish', { id, size: file.size });
    id = null;
    el.classList.add('done');
    setPct(100, '✓ done');
    setTimeout(() => el.remove(), 2500);
    if (state.path === parentOf(target)) await load(state.path, { push: false });
    refreshUsage();
  } catch (e) {
    failed = true;
    // Discard the staged upload so no broken file is left behind (the server
    // also garbage-collects abandoned uploads after an hour).
    if (id != null) jsonReq('/upload-abort', { id }).catch(() => {});
    el.classList.add('err');
    st.textContent = 'failed';
    nm.title = e.message;
    msgEl.hidden = false;
    msgEl.textContent = e.message;
    toast(`Upload of ${file.name} failed: ${e.message}`, 'err');
  }
}

function xhrUpload(url, body, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.withCredentials = true;
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) return resolve();
      let msg = `HTTP ${x.status}`;
      try { msg = JSON.parse(x.responseText).error || msg; } catch {}
      reject(Object.assign(new Error(msg), { status: x.status }));
    };
    x.onerror = () => reject(new Error('Network error'));
    x.send(body);
  });
}

// Send one piece; retry with exponential backoff + jitter (≈0.5, 1, 2, 4 s) on
// network errors and 5xx/408/429 only. 4xx answers are final.
async function sendPieceWithRetry(id, seq, blob, cancelled = () => false) {
  let lastErr;
  for (let attempt = 0; attempt < PIECE_ATTEMPTS; attempt++) {
    if (attempt) await sleep(500 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
    if (cancelled()) throw lastErr || new Error('Upload cancelled');
    try {
      const r = await fetch(`/api/upload-piece?id=${encodeURIComponent(id)}&seq=${seq}`, {
        method: 'POST',
        credentials: 'same-origin',
        body: blob,
      });
      if (r.ok) return;
      lastErr = await responseError(r);
    } catch (e) {
      lastErr = e instanceof TypeError ? new Error(`Network error (${e.message})`) : e;
    }
    if (!retryable(lastErr)) break;
  }
  lastErr.message = `piece ${seq + 1}: ${lastErr.message}`;
  throw lastErr;
}

function refreshUsage() {
  api('/usage').then((u) => {
    const LIMIT = 500 * 1024 ** 2; // D1 free plan: 500 MB per database
    const pct = Math.min(100, (u.bytes / LIMIT) * 100);
    $('#storage-used').textContent = fmtBytes(u.bytes) + ' used';
    $('#storage-files').textContent = `${u.files} files · ${u.folders} folders`;
    $('#ring-pct').textContent = pct < 0.1 ? '0%' : pct.toFixed(pct < 10 ? 1 : 0) + '%';
    requestAnimationFrame(() => {
      $('#ring-fg').style.strokeDashoffset = String(264 * (1 - pct / 100));
    });
  }).catch(() => {});
}

/* ── events ──────────────────────────────────────────────────────────── */

function bindTileEvents(root) {
  root.addEventListener('click', (e) => {
    const tile = e.target.closest('[data-path]');
    if (!tile) return;
    const path = tile.dataset.path;
    const item = state.items.find((i) => i.path === path);
    if (!item) return;

    if (e.target.closest('.pick')) { toggleSel(path); return; }
    if (e.metaKey || e.ctrlKey) { toggleSel(path); return; }
    if (state.sel.size && !e.shiftKey) { state.sel.clear(); refreshSelection(); }
    openItem(item);
  });

  root.addEventListener('contextmenu', (e) => {
    const tile = e.target.closest('[data-path]');
    if (!tile) return;
    e.preventDefault();
    const path = tile.dataset.path;
    const item = state.items.find((i) => i.path === path);
    if (!state.sel.has(path)) { state.sel.clear(); state.sel.add(path); refreshSelection(); }
    const items = state.sel.size > 1
      ? state.filtered.filter((i) => state.sel.has(i.path))
      : [item];
    openCtxMenu(e.clientX, e.clientY, items);
  });
}

// Bound once: render() replaces the children, so per-render binding stacked a new
// listener on every navigation (each click then fired N times, and select toggled N times).
bindTileEvents($('#grid'));
bindTileEvents($('#list-body'));

$('#btn-up').onclick = () => { if (state.path !== '/') load(parentOf(state.path)); };
window.addEventListener('popstate', () => {
  const p = decodeURIComponent(location.hash.replace(/^#/, ''));
  load(p.startsWith('/') ? p : '/', { push: false });
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#ctxmenu')) hideCtxMenu();
});

$('#breadcrumbs').addEventListener('click', (e) => {
  const a = e.target.closest('[data-crumb]');
  if (a) { e.preventDefault(); load(a.dataset.crumb); }
});

$('#btn-upload').onclick = () => $('#file-input').click();
$('#file-input').onchange = (e) => { uploadFiles(e.target.files); e.target.value = ''; };

$('#btn-mkdir').onclick = async () => {
  const name = await promptModal('New folder', '', (v) =>
    validName(v) ? '' : 'Invalid folder name');
  if (!name) return;
  try {
    await jsonReq('/mkdir', { path: joinName(state.path, name) });
    toast('Folder created', 'ok');
    await load(state.path);
  } catch (e) { toast(e.message, 'err'); }
};

$('#btn-newtext').onclick = newTextFile;
$('#btn-shares').onclick = sharesManager;
$('#btn-mounts').onclick = () => mountsDialog();

$('#btn-view').onclick = () => {
  state.view = state.view === 'grid' ? 'list' : 'grid';
  localStorage.setItem('d1.view', state.view);
  render();
};

$('#sort').value = state.sort;
$('#sort').onchange = (e) => {
  state.sort = e.target.value;
  localStorage.setItem('d1.sort', state.sort);
  render();
};

$('#search').oninput = (e) => { state.filter = e.target.value.trim(); render(); };

$('#bulk-delete').onclick = bulkDelete;
$('#bulk-clear').onclick = () => { state.sel.clear(); refreshSelection(); };
$('#bulk-move').onclick = () => {
  const items = state.filtered.filter((i) => state.sel.has(i.path));
  if (items.length) handleAction('move', items);
};

$('#tray-close').onclick = () => { $('#upload-tray').hidden = true; };

// keyboard
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, select')) return;
  if ($('.modal-back')) return;
  if (e.key === 'Escape') { state.sel.clear(); refreshSelection(); hideCtxMenu(); }
  if ((e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) && state.path !== '/') load(parentOf(state.path));
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    state.sel = new Set(state.filtered.map((i) => i.path));
    refreshSelection();
  }
  if (e.key === 'Delete' && state.sel.size) bulkDelete();
});

// drag & drop
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  $('#drop-overlay').hidden = false;
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').hidden = true; }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop-overlay').hidden = true;
  if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files);
});

/* ── boot ────────────────────────────────────────────────────────────── */

(function boot() {
  $('#dav-url').textContent = location.origin + '/dav/';
  api('/config').then((c) => {
    Object.assign(state.config, c);
    const lim = $('#limit-note');
    if (lim) lim.textContent = `Max ${fmtBytes(c.maxFileSize)} per file`;
  }).catch(() => {});
  const hash = decodeURIComponent(location.hash.replace(/^#/, ''));
  load(hash.startsWith('/') ? hash : '/', { push: false });
  refreshUsage();
})();
