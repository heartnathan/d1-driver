/* D1 Drive — online text/code editor (CodeMirror 6, loaded lazily from esm.sh).
 * Falls back to a plain <textarea> if the CDN is unreachable. */

// CodeMirror is resolved through the import map in index.html: every bare
// specifier (@codemirror/state, @lezer/common, …) maps to ONE esm.sh URL built
// with the "*" (externalize deps) prefix, so the page never loads two copies
// of @codemirror/state (which breaks extensions with instanceof errors).
const esm = (spec) => import(spec);

let cmPromise = null;
function loadCM() {
  if (!cmPromise) {
    cmPromise = Promise.all([
      esm('codemirror'),
      esm('@codemirror/state'),
      esm('@codemirror/view'),
      esm('@codemirror/theme-one-dark'),
      esm('@codemirror/language'),
    ]).then(([cm, state, view, dark, language]) => ({ cm, state, view, dark, language }))
      .catch((e) => { cmPromise = null; throw e; });
  }
  return cmPromise;
}

const LEGACY = (mode, name) => async (L) => {
  const m = await esm(`@codemirror/legacy-modes/mode/${mode}`);
  return L.StreamLanguage.define(m[name]);
};
const LANGS = {
  js: async () => (await esm('@codemirror/lang-javascript')).javascript({ jsx: true }),
  ts: async () => (await esm('@codemirror/lang-javascript')).javascript({ typescript: true, jsx: true }),
  py: async () => (await esm('@codemirror/lang-python')).python(),
  html: async () => (await esm('@codemirror/lang-html')).html(),
  css: async () => (await esm('@codemirror/lang-css')).css(),
  json: async () => (await esm('@codemirror/lang-json')).json(),
  md: async () => (await esm('@codemirror/lang-markdown')).markdown(),
  xml: async () => (await esm('@codemirror/lang-xml')).xml(),
  sql: async () => (await esm('@codemirror/lang-sql')).sql(),
  yaml: async () => (await esm('@codemirror/lang-yaml')).yaml(),
  rust: async () => (await esm('@codemirror/lang-rust')).rust(),
  cpp: async () => (await esm('@codemirror/lang-cpp')).cpp(),
  java: async () => (await esm('@codemirror/lang-java')).java(),
  php: async () => (await esm('@codemirror/lang-php')).php(),
  go: async () => (await esm('@codemirror/lang-go')).go(),
  sh: LEGACY('shell', 'shell'),
  toml: LEGACY('toml', 'toml'),
  ini: LEGACY('properties', 'properties'),
  docker: LEGACY('dockerfile', 'dockerFile'),
  lua: LEGACY('lua', 'lua'),
  ruby: LEGACY('ruby', 'ruby'),
};
const EXT_LANG = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', mts: 'ts', py: 'py',
  html: 'html', htm: 'html', vue: 'html', svelte: 'html', css: 'css', scss: 'css', less: 'css',
  json: 'json', jsonc: 'json', webmanifest: 'json', md: 'md', markdown: 'md', xml: 'xml', svg: 'xml', plist: 'xml',
  sql: 'sql', yml: 'yaml', yaml: 'yaml', rs: 'rust', c: 'cpp', h: 'cpp', cc: 'cpp', cpp: 'cpp', hpp: 'cpp',
  java: 'java', kt: 'java', php: 'php', go: 'go', sh: 'sh', bash: 'sh', zsh: 'sh', env: 'sh',
  toml: 'toml', ini: 'ini', conf: 'ini', properties: 'ini', cfg: 'ini', dockerfile: 'docker', lua: 'lua', rb: 'ruby',
};
export function langKey(name) {
  const lower = String(name).toLowerCase();
  if (lower === 'dockerfile') return 'docker';
  return EXT_LANG[lower.split('.').pop()] || null;
}

let mdLibs = null;
function loadMarkdown() {
  if (!mdLibs) {
    mdLibs = Promise.all([
      import('https://cdn.jsdelivr.net/npm/marked@15/+esm'),
      import('https://cdn.jsdelivr.net/npm/dompurify@3/+esm'),
    ]).then(([m, p]) => ({ marked: m.marked, DOMPurify: p.default }))
      .catch((e) => { mdLibs = null; throw e; });
  }
  return mdLibs;
}
export async function renderMarkdown(text) {
  const { marked, DOMPurify } = await loadMarkdown();
  return DOMPurify.sanitize(marked.parse(text));
}

/* opts: { name, path, text, updatedAt, save(text, expected|null) → {updated_at},
 *         reload() → {text, updatedAt}, choose(title, msg, choices) → value, toast(msg, type) } */
export async function openEditor(opts) {
  const isMd = langKey(opts.name) === 'md';
  const back = document.createElement('div');
  back.className = 'modal-back editor-back';
  back.innerHTML = `
    <div class="editor glass" role="dialog" aria-label="Editor">
      <header class="editor-head">
        <div class="editor-title"><strong></strong><span class="editor-status">Loading editor…</span></div>
        <div class="editor-actions">
          ${isMd ? '<button class="btn small ghost" data-act="preview" title="Toggle preview">Preview</button>' : ''}
          <button class="btn small primary" data-act="save" title="Save (Ctrl/Cmd+S)">Save</button>
          <button class="btn small ghost" data-act="close">Close</button>
        </div>
      </header>
      <div class="editor-main ${isMd ? 'split' : ''}">
        <div class="editor-cm"></div>
        ${isMd ? '<div class="editor-preview md-body"></div>' : ''}
      </div>
    </div>`;
  back.querySelector('.editor-title strong').textContent = opts.name;
  document.getElementById('modal-root').appendChild(back);
  const status = back.querySelector('.editor-status');
  const host = back.querySelector('.editor-cm');
  const preview = back.querySelector('.editor-preview');

  let expected = opts.updatedAt;
  let savedText = opts.text;
  let saving = false;
  let getText, setText;

  const setStatus = (s, cls = '') => { status.textContent = s; status.className = 'editor-status ' + cls; };
  const dirty = () => getText() !== savedText;
  const refreshStatus = () => setStatus(dirty() ? '● Modified' : 'Saved', dirty() ? 'mod' : '');

  let mdTimer = 0;
  const updatePreview = () => {
    if (!preview) return;
    clearTimeout(mdTimer);
    mdTimer = setTimeout(async () => {
      try { preview.innerHTML = await renderMarkdown(getText()); }
      catch { preview.textContent = 'Markdown preview unavailable (could not load renderer).'; }
    }, 180);
  };

  try {
    const { cm, state, view, dark } = await loadCM();
    const exts = [cm.basicSetup, dark.oneDark, view.EditorView.lineWrapping,
      view.keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { save(); return true; } }]),
      view.EditorView.updateListener.of((u) => { if (u.docChanged) { refreshStatus(); updatePreview(); } })];
    const lk = langKey(opts.name);
    const langComp = new state.Compartment();
    exts.push(langComp.of([]));
    const ed = new view.EditorView({ state: state.EditorState.create({ doc: opts.text, extensions: exts }), parent: host });
    getText = () => ed.state.doc.toString();
    setText = (t) => ed.dispatch({ changes: { from: 0, to: ed.state.doc.length, insert: t } });
    if (lk && LANGS[lk]) {
      (async () => {
        const L = await loadCM().then((m) => m.language);
        const support = await LANGS[lk](L);
        ed.dispatch({ effects: langComp.reconfigure(support) });
      })().catch(() => {});
    }
    ed.focus();
  } catch (e) {
    console.warn('CodeMirror unavailable, using textarea', e);
    const ta = document.createElement('textarea');
    ta.className = 'editor-fallback';
    ta.spellcheck = false;
    ta.value = opts.text;
    host.appendChild(ta);
    ta.addEventListener('input', () => { refreshStatus(); updatePreview(); });
    ta.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); save(); }
    });
    getText = () => ta.value;
    setText = (t) => { ta.value = t; };
    ta.focus();
  }
  refreshStatus();
  updatePreview();

  async function save(force = false) {
    if (saving) return;
    saving = true;
    setStatus('Saving…');
    const text = getText();
    try {
      const r = await opts.save(text, force ? null : expected);
      expected = r.updated_at;
      savedText = text;
      refreshStatus();
      opts.toast('Saved', 'ok');
    } catch (e) {
      refreshStatus();
      if (e.conflict) {
        const choice = await opts.choose('File changed on the server',
          e.message + '. Reload the latest version (your edits are discarded) or overwrite it with yours?',
          [{ label: 'Cancel', value: 'cancel' }, { label: 'Reload', value: 'reload' }, { label: 'Overwrite', value: 'overwrite', cls: 'danger' }]);
        saving = false;
        if (choice === 'overwrite') return save(true);
        if (choice === 'reload') {
          const fresh = await opts.reload();
          savedText = fresh.text; expected = fresh.updatedAt;
          setText(fresh.text); refreshStatus(); updatePreview();
        }
        return;
      }
      opts.toast('Save failed: ' + e.message, 'err');
    } finally { saving = false; }
  }

  async function close() {
    if (dirty()) {
      const c = await opts.choose('Discard changes?', 'You have unsaved changes.',
        [{ label: 'Keep editing', value: 'stay' }, { label: 'Discard', value: 'discard', cls: 'danger' }]);
      if (c !== 'discard') return;
    }
    document.removeEventListener('keydown', onKey, true);
    back.remove();
    opts.onClose && opts.onClose();
  }
  function onKey(ev) {
    if (ev.key === 'Escape' && back.isConnected && back === document.querySelector('#modal-root > .modal-back:last-child')) {
      ev.stopPropagation(); close();
    }
  }
  document.addEventListener('keydown', onKey, true);
  back.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'save') save();
    else if (b.dataset.act === 'close') close();
    else if (b.dataset.act === 'preview') back.querySelector('.editor-main').classList.toggle('split');
  });
}
