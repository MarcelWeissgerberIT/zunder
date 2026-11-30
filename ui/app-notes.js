// Notizen – eine eingebaute App. Rein lokal: jede Notiz ist eine Karteikarte
// beim Browser (src/apps.rs), kein Netz. Liste + Suche, Editor, Anheften,
// Markdown-Export.
(() => {
  'use strict';
  const Z = window.ZunderApp;
  const S = Z.strings;
  const LANG = Z.data.lang === 'de' ? 'de' : 'en';
  const $ = (id) => document.getElementById(id);
  const text = (key, values) =>
    String(S[key] || '').replace(/\{(\w+)\}/g, (whole, name) => (values && name in values ? values[name] : whole));

  let kept = false;
  let ready = false;
  const notes = new Map(); // id → { k:'n', title, body, pinned, when, edited }
  const images = new Map(); // imgId → { note, m, n, t } – ein Screenshot (Kopf)
  const chunks = new Map(); // imgId → [base64, …] – seine Häppchen
  const settings = { sort: 'edited' }; // 'edited' | 'created' | 'title'
  let query = '';
  let editing = '';
  let undo = null;

  // Screenshots passen in keinen Record (max. ~1,5 KB) und nicht durch den Kanal
  // (~4 KB). Darum: verkleinern, als Base64 in ~1,4-KB-Häppchen (eigene Records)
  // ablegen, beim Laden wieder zusammensetzen. Anzeige per data:-URL (CSP erlaubt).
  const IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg' };
  const IMG_MAXDIM = 1280; // Screenshot wird auf diese Kantenlänge begrenzt
  const IMG_BUDGET = 180 * 1024; // Ziel: Base64 höchstens so lang (sonst stärker verkleinern)
  const CHUNK = 1400; // Base64-Häppchen je Record (bleibt mit JSON-Rahmen unter RECORD_MAX)
  const MAX_SHOTS = 12; // je Notiz

  const newId = () => 'n-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const imgId = () => 'g-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function cleanText(value, max) {
    const out = [];
    for (const ch of String(value == null ? '' : value)) {
      const code = ch.charCodeAt(0);
      if (ch.length === 1 && code >= 0xd800 && code <= 0xdfff) continue;
      if (code === 10 || code === 9 || (code >= 32 && code !== 127)) {
        out.push(ch);
        if (out.length >= max) break;
      }
    }
    return out.join('');
  }

  function node(tag, className, content) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (content !== undefined) element.textContent = content;
    return element;
  }

  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  // ------------------------------------------------------------------------
  // Ablage
  // ------------------------------------------------------------------------

  function stored(state) {
    if (!kept || state === true || state === 'ok') return;
    toast(state === 'full' ? S.nt_full : S.nt_save_failed);
  }

  function saveNote() {
    Z.save({ v: 1, sort: settings.sort }).then(stored);
  }

  // Eine Notiz muss <= ~1500 Bytes sein (RECORD_MAX); zu lange wird der Text
  // per Byte-Maß gekürzt, damit das Sichern nie scheitert.
  function fit(note) {
    const budget = 1400;
    const size = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
    if (size(note) <= budget) return note;
    let body = note.body;
    while (body && size({ ...note, body }) > budget) {
      body = body.slice(0, Math.max(0, body.length - Math.max(4, Math.ceil(body.length / 16))));
    }
    note.body = body.trimEnd();
    return note;
  }

  function putNote(id, note) {
    fit(note);
    notes.set(id, note);
    Z.records.put(id, note).then(stored);
  }

  function dropNote(id) {
    notes.delete(id);
    Z.records.remove(id).then(stored);
  }

  function cleanNote(value) {
    if (!value || typeof value !== 'object') return null;
    return {
      k: 'n',
      title: cleanText(value.title, 200).replace(/[\n\t]/g, ' ').trim(),
      body: cleanText(value.body, 1200),
      pinned: value.pinned === true,
      when: Number(value.when) || 0,
      edited: Number(value.edited) || Number(value.when) || 0,
    };
  }

  // ---- Screenshots ---------------------------------------------------------

  function cleanImage(value) {
    if (!value || typeof value !== 'object') return null;
    const m = value.m === 'image/jpeg' ? 'image/jpeg' : value.m === 'image/png' ? 'image/png' : '';
    const n = Math.floor(Number(value.n));
    if (!m || !(n >= 1) || typeof value.note !== 'string' || !value.note) return null;
    return { k: 'im', note: value.note, m, n, t: Number(value.t) || 0 };
  }

  function imagesOf(noteId) {
    return [...images.entries()].filter(([, meta]) => meta.note === noteId).sort((a, b) => a[1].t - b[1].t);
  }

  function shotCount(noteId) {
    let n = 0;
    for (const meta of images.values()) if (meta.note === noteId) n++;
    return n;
  }

  function imageData(id) {
    const meta = images.get(id);
    const parts = chunks.get(id);
    return meta && parts ? 'data:' + meta.m + ';base64,' + parts.join('') : '';
  }

  function dropImageRecords(id, n) {
    Z.records.remove('im-' + id);
    for (let j = 0; j < n; j++) Z.records.remove('ic-' + id + '-' + j);
  }

  // ------------------------------------------------------------------------
  // Anzeige
  // ------------------------------------------------------------------------

  const snippet = (note) => (note.body || '').replace(/\s+/g, ' ').trim();
  const dateLabel = (ms) => (ms ? new Date(ms).toLocaleDateString(LANG, { day: 'numeric', month: 'short', year: 'numeric' }) : '');

  function ordered() {
    const list = [...notes.entries()];
    const by = {
      edited: (a, b) => b[1].edited - a[1].edited,
      created: (a, b) => b[1].when - a[1].when,
      title: (a, b) => (a[1].title || '').localeCompare(b[1].title || ''),
    }[settings.sort] || ((a, b) => b[1].edited - a[1].edited);
    return list.sort((a, b) => Number(b[1].pinned) - Number(a[1].pinned) || by(a, b));
  }

  function matches(note) {
    if (!query) return true;
    const q = query.toLowerCase();
    return (note.title || '').toLowerCase().includes(q) || (note.body || '').toLowerCase().includes(q);
  }

  function render() {
    if (!ready) return;
    renderBar();
    const list = $('list');
    list.textContent = '';
    const all = ordered().filter(([, note]) => matches(note));
    $('count').textContent = all.length ? text('nt_count', { n: all.length }) : '';
    const empty = !all.length;
    $('empty').hidden = !empty;
    if (empty) {
      $('empty').textContent = query ? S.nt_no_results : S.nt_empty;
      return;
    }
    for (const [id, note] of all) list.appendChild(cardEl(id, note));
  }

  function renderBar() {
    const sort = $('sort');
    sort.textContent = '';
    for (const [key, label] of [['edited', S.nt_sort_edited], ['created', S.nt_sort_created], ['title', S.nt_sort_title]]) {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = label;
      sort.appendChild(option);
    }
    sort.value = settings.sort;
    $('private-note').hidden = kept;
    $('private-note').textContent = S.nt_private;
  }

  function cardEl(id, note) {
    const card = node('div', 'note' + (note.pinned ? ' pinned' : ''));
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    const head = node('div', 'note-head');
    head.appendChild(node('span', 'note-title', note.title || S.nt_untitled));
    if (note.pinned) {
      const star = node('span', 'pin-mark');
      star.appendChild(icon('star-filled'));
      head.appendChild(star);
    }
    const shots = shotCount(id);
    if (shots) {
      const badge = node('span', 'note-shots');
      badge.appendChild(icon('image'));
      badge.appendChild(node('span', null, String(shots)));
      head.appendChild(badge);
    }
    card.appendChild(head);
    const text = snippet(note);
    if (text) card.appendChild(node('p', 'note-body', text));
    card.appendChild(node('span', 'note-date', dateLabel(note.edited)));
    card.addEventListener('click', () => openEditor(id));
    card.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openEditor(id);
      }
    });
    return card;
  }

  // ------------------------------------------------------------------------
  // Editor
  // ------------------------------------------------------------------------

  function openEditor(id) {
    const note = notes.get(id);
    if (!note) return;
    editing = id;
    $('ed-title').value = note.title;
    $('ed-title').placeholder = S.nt_title_ph;
    $('ed-title').maxLength = 200;
    $('ed-body').value = note.body;
    $('ed-body').placeholder = S.nt_body_ph;
    $('ed-body').maxLength = 1200;
    $('ed-pin').textContent = note.pinned ? S.nt_unpin : S.nt_pin;
    $('ed-pin').classList.toggle('on', note.pinned);
    $('ed-delete').textContent = S.nt_delete;
    $('ed-cancel').textContent = S.nt_cancel;
    $('ed-save').textContent = S.nt_save;
    $('ed-image').querySelector('span').textContent = S.nt_image;
    $('editor').hidden = false;
    renderStrip();
    setTimeout(() => $(note.title ? 'ed-body' : 'ed-title').focus(), 0);
  }

  function closeEditor() {
    editing = '';
    renderStrip();
    $('editor').hidden = true;
  }

  // ---- Screenshots im Editor ----------------------------------------------

  function renderStrip() {
    const strip = $('ed-images');
    strip.textContent = '';
    const shots = editing ? imagesOf(editing) : [];
    strip.hidden = !shots.length;
    for (const [id] of shots) {
      const cell = node('div', 'shot');
      const img = document.createElement('img');
      img.src = imageData(id);
      img.alt = S.nt_image;
      img.loading = 'lazy';
      cell.appendChild(img);
      const close = node('button', 'shot-x');
      close.type = 'button';
      close.setAttribute('aria-label', S.nt_shot_remove);
      close.appendChild(icon('close'));
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        removeImage(id);
      });
      cell.appendChild(close);
      strip.appendChild(cell);
    }
  }

  const base64Len = (dataUrl) => dataUrl.length - (dataUrl.indexOf(',') + 1);

  // Verkleinert einen Screenshot auf Kante <= IMG_MAXDIM und, falls nötig, weiter,
  // bis das Base64 ins Budget passt. PNG, sonst das kleinere von PNG/JPEG.
  function encodeImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (!w || !h) {
          reject(new Error('leer'));
          return;
        }
        let scale = Math.min(1, IMG_MAXDIM / Math.max(w, h));
        let pick = '';
        for (let attempt = 0; attempt < 7; attempt++) {
          const cw = Math.max(1, Math.round(w * scale));
          const ch = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);
          const png = canvas.toDataURL('image/png');
          const jpg = canvas.toDataURL('image/jpeg', 0.85);
          pick = base64Len(jpg) < base64Len(png) ? jpg : png;
          if (base64Len(pick) <= IMG_BUDGET || cw <= 400) break;
          scale *= 0.75;
        }
        pick ? resolve(pick) : reject(new Error('leer'));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('laden'));
      };
      img.src = url;
    });
  }

  function splitB64(b64) {
    const out = [];
    for (let i = 0; i < b64.length; i += CHUNK) out.push(b64.slice(i, i + CHUNK));
    return out;
  }

  async function addImage(file) {
    if (!editing) return;
    if (!file || !/^image\/(png|jpe?g)$/.test(file.type)) {
      toast(S.nt_shot_type);
      return;
    }
    if (shotCount(editing) >= MAX_SHOTS) {
      toast(text('nt_shot_many', { n: MAX_SHOTS }));
      return;
    }
    const note = editing;
    toast(S.nt_shot_saving);
    let dataUrl;
    try {
      dataUrl = await encodeImage(file);
    } catch (e) {
      toast(S.nt_shot_failed);
      return;
    }
    const comma = dataUrl.indexOf(',');
    const head = /^data:(image\/(?:png|jpeg))/.exec(dataUrl);
    if (comma < 0 || !head) {
      toast(S.nt_shot_failed);
      return;
    }
    const parts = splitB64(dataUrl.slice(comma + 1));
    const id = imgId();
    // Erst die Häppchen, dann der Kopf – so gibt es nie einen Kopf ohne Daten.
    const states = await Promise.all(parts.map((d, j) => Z.records.put('ic-' + id + '-' + j, { k: 'ic', d })));
    if (states.some((state) => state !== 'ok')) {
      await Promise.all(parts.map((d, j) => Z.records.remove('ic-' + id + '-' + j)));
      toast(states.includes('full') ? S.nt_full : S.nt_shot_failed);
      return;
    }
    const meta = { k: 'im', note, m: head[1], n: parts.length, t: Date.now() };
    const headState = await Z.records.put('im-' + id, meta);
    if (headState !== 'ok') {
      await Promise.all(parts.map((d, j) => Z.records.remove('ic-' + id + '-' + j)));
      toast(headState === 'full' ? S.nt_full : S.nt_shot_failed);
      return;
    }
    images.set(id, meta);
    chunks.set(id, parts);
    const owner = notes.get(note);
    if (owner) {
      owner.edited = Date.now();
      putNote(note, owner);
    }
    if (editing === note) renderStrip();
    render();
    toast(S.nt_shot_saved);
  }

  function removeImage(id) {
    const meta = images.get(id);
    const parts = chunks.get(id);
    if (!meta || !parts) return;
    images.delete(id);
    chunks.delete(id);
    dropImageRecords(id, meta.n);
    renderStrip();
    render();
    toast(S.nt_shot_removed, () => {
      Promise.all(parts.map((d, j) => Z.records.put('ic-' + id + '-' + j, { k: 'ic', d }))).then((states) => {
        if (states.some((state) => state !== 'ok')) {
          toast(S.nt_shot_failed);
          return;
        }
        Z.records.put('im-' + id, meta).then((state) => {
          if (state !== 'ok') {
            toast(S.nt_shot_failed);
            return;
          }
          images.set(id, meta);
          chunks.set(id, parts);
          renderStrip();
          render();
        });
      });
    });
  }

  function pickImages(files) {
    for (const file of [...files]) if (/^image\//.test(file.type)) addImage(file);
  }

  $('ed-image').addEventListener('click', () => $('ed-file').click());
  $('ed-file').addEventListener('change', () => {
    pickImages($('ed-file').files);
    $('ed-file').value = '';
  });
  $('ed-body').addEventListener('paste', (event) => {
    const items = event.clipboardData && event.clipboardData.items;
    if (!items) return;
    const files = [];
    for (const item of items) if (item.kind === 'file' && /^image\//.test(item.type)) {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (!files.length) return;
    event.preventDefault();
    pickImages(files);
  });
  $('editor').addEventListener('dragover', (event) => {
    if (!$('editor').hidden && event.dataTransfer && [...event.dataTransfer.types].includes('Files')) event.preventDefault();
  });
  $('editor').addEventListener('drop', (event) => {
    if ($('editor').hidden || !event.dataTransfer || !event.dataTransfer.files.length) return;
    event.preventDefault();
    pickImages(event.dataTransfer.files);
  });

  $('editor').querySelector('form').addEventListener('submit', (event) => {
    event.preventDefault();
    const note = notes.get(editing);
    if (note) {
      note.title = cleanText($('ed-title').value, 200).replace(/[\n\t]/g, ' ').trim();
      note.body = cleanText($('ed-body').value, 1200);
      note.pinned = $('ed-pin').classList.contains('on');
      note.edited = Date.now();
      putNote(editing, note);
    }
    closeEditor();
    render();
  });
  $('ed-pin').addEventListener('click', () => {
    const on = !$('ed-pin').classList.contains('on');
    $('ed-pin').classList.toggle('on', on);
    $('ed-pin').textContent = on ? S.nt_unpin : S.nt_pin;
  });
  $('ed-cancel').addEventListener('click', closeEditor);
  $('ed-close').addEventListener('click', closeEditor);
  $('ed-delete').addEventListener('click', () => {
    const id = editing;
    const note = notes.get(id);
    closeEditor();
    if (note) {
      dropNote(id);
      render();
      toast(S.nt_deleted, () => {
        putNote(id, note);
        render();
      });
    }
  });
  $('editor').addEventListener('click', (event) => {
    if (event.target === $('editor')) closeEditor();
  });

  // ------------------------------------------------------------------------
  // Neu, Suche, Sortierung, Export
  // ------------------------------------------------------------------------

  function addNote() {
    const id = newId();
    const now = Date.now();
    putNote(id, { k: 'n', title: '', body: '', pinned: false, when: now, edited: now });
    render();
    openEditor(id);
  }

  $('new-btn').addEventListener('click', addNote);
  $('search').addEventListener('input', () => {
    query = $('search').value.trim();
    render();
  });
  $('sort').addEventListener('change', () => {
    settings.sort = $('sort').value;
    saveNote();
    render();
  });

  // Export als ZIP für Claude Code: eine .md je Notiz in notes/, Screenshots als
  // PNG/JPG in images/, dazu eine README.md als Übersicht.
  function slug(value, fallback) {
    const base = String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    return base || fallback;
  }
  const isoOf = (ms) => (ms ? new Date(ms).toISOString() : '');
  const yamlOf = (value) => JSON.stringify(String(value == null ? '' : value));

  function bytesFromB64(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Export-Menü: Sammel-Markdown (eine .md mit allen Notizen) oder ZIP für Claude Code.
  const exportMenu = $('export-menu');
  const closeExportMenu = () => { exportMenu.hidden = true; };
  $('export').addEventListener('click', (event) => {
    event.stopPropagation();
    exportMenu.hidden = !exportMenu.hidden;
  });
  $('export-md').addEventListener('click', () => { closeExportMenu(); exportMd(); });
  $('export-zip').addEventListener('click', () => { closeExportMenu(); exportZip(); });
  document.addEventListener('click', (event) => {
    if (!exportMenu.hidden && !event.target.closest('.menu-wrap')) closeExportMenu();
  });

  // Sammel-Markdown: alle Notizen in einer Datei, zum schnellen Lesen oder Weitergeben.
  async function exportMd() {
    const parts = ['# ' + S.nt_title, ''];
    for (const [id, note] of ordered()) {
      parts.push('## ' + (note.title || S.nt_untitled));
      const meta = [];
      if (note.pinned) meta.push(S.nt_pinned);
      const created = dateLabel(note.when);
      if (created) meta.push(created);
      if (meta.length) parts.push('_' + meta.join(' · ') + '_');
      parts.push('');
      if (note.body) parts.push(note.body, '');
      const shots = imagesOf(id);
      if (shots.length) parts.push('_' + text('nt_count_shots', { n: shots.length }) + '_', '');
      parts.push('---', '');
    }
    const name = slug(S.nt_file, 'notizen') + '-' + new Date().toISOString().slice(0, 10) + '.md';
    const ok = await Z.saveFile(name, new Blob([parts.join('\n')], { type: 'text/markdown' }));
    toast(ok ? S.nt_exported : S.nt_save_failed);
  }

  async function exportZip() {
    const enc = new TextEncoder();
    const entries = [];
    const index = ['# ' + S.nt_title, '', S.nt_cc_intro, ''];
    const used = new Set();
    let i = 0;
    for (const [id, note] of ordered()) {
      i++;
      let base = String(i).padStart(2, '0') + '-' + slug(note.title, 'notiz');
      while (used.has(base)) base += '-x';
      used.add(base);
      const shots = imagesOf(id);
      const lines = [
        '---',
        'title: ' + yamlOf(note.title || S.nt_untitled),
        'pinned: ' + (note.pinned ? 'true' : 'false'),
        'created: ' + isoOf(note.when),
        'edited: ' + isoOf(note.edited),
        '---',
        '',
        note.body || '',
      ];
      const names = [];
      shots.forEach(([shotId, meta], k) => {
        const name = base + '-' + (k + 1) + '.' + (IMG_EXT[meta.m] || 'png');
        names.push(name);
        entries.push({ name: 'images/' + name, bytes: bytesFromB64(chunks.get(shotId).join('')) });
      });
      if (names.length) {
        lines.push('', '## ' + S.nt_shots_heading, '');
        for (const name of names) lines.push('![](../images/' + name + ')');
      }
      entries.push({ name: 'notes/' + base + '.md', bytes: enc.encode(lines.join('\n') + '\n') });
      index.push('- [' + (note.title || S.nt_untitled) + '](notes/' + base + '.md)' + (shots.length ? '  ·  ' + text('nt_count_shots', { n: shots.length }) : ''));
    }
    entries.unshift({ name: 'README.md', bytes: enc.encode(index.join('\n') + '\n') });
    const name = slug(S.nt_file, 'notizen') + '-' + new Date().toISOString().slice(0, 10) + '.zip';
    const ok = await Z.saveFile(name, zipBlob(entries));
    toast(ok ? S.nt_exported : S.nt_save_failed);
  }

  // ---- ZIP (Methode „gespeichert“, ohne Kompression) ------------------------

  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = ~0;
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (~crc) >>> 0;
  }

  function concat(parts) {
    let len = 0;
    for (const part of parts) len += part.length;
    const out = new Uint8Array(len);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  const u16 = (n) => new Uint8Array([n & 255, (n >> 8) & 255]);
  const u32 = (n) => new Uint8Array([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]);

  function zipBlob(entries) {
    const enc = new TextEncoder();
    const locals = [];
    const central = [];
    let offset = 0;
    for (const entry of entries) {
      const nameBytes = enc.encode(entry.name);
      const data = entry.bytes;
      const crc = crc32(data);
      const local = concat([
        u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0),
        nameBytes, data,
      ]);
      locals.push(local);
      central.push(concat([
        u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length),
        u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset),
        nameBytes,
      ]));
      offset += local.length;
    }
    let centralSize = 0;
    for (const part of central) centralSize += part.length;
    const end = concat([
      u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length),
      u32(centralSize), u32(offset), u16(0),
    ]);
    return new Blob([...locals, ...central, end], { type: 'application/zip' });
  }

  // ---- Meldung mit „Rückgängig" ----------------------------------------------

  let toastTimer = 0;
  function toast(message, revert) {
    clearTimeout(toastTimer);
    undo = revert || null;
    $('toast-text').textContent = message;
    $('toast-undo').hidden = !revert;
    $('toast-undo').textContent = S.nt_undo;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => {
      $('toast').hidden = true;
      undo = null;
    }, 6000);
  }
  $('toast-undo').addEventListener('click', () => {
    const revert = undo;
    undo = null;
    $('toast').hidden = true;
    if (revert) revert();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!exportMenu.hidden) closeExportMenu();
    else if (!$('editor').hidden) closeEditor();
  });

  $('title').textContent = S.nt_title;
  $('new-btn').textContent = S.nt_new;
  $('search').placeholder = S.nt_search;
  $('search').setAttribute('aria-label', S.nt_search);
  $('sort').setAttribute('aria-label', S.nt_sort);
  $('export').textContent = S.nt_export;
  $('export-md').textContent = S.nt_export_md;
  $('export-zip').textContent = S.nt_export_zip;
  $('trouble-text').textContent = S.nt_load_failed;
  $('trouble-retry').textContent = S.nt_retry;
  document.title = S.app_notes;

  // ------------------------------------------------------------------------
  // Laden
  // ------------------------------------------------------------------------

  function load() {
    return Promise.all([Z.load(), Z.records.all()]).then(([note, records]) => {
      const ok = note.ok && records.ok;
      $('trouble').hidden = ok;
      if (!ok) {
        ready = false;
        return;
      }
      kept = note.kept && records.kept;
      settings.sort = ['edited', 'created', 'title'].includes(note.value.sort) ? note.value.sort : 'edited';
      notes.clear();
      images.clear();
      chunks.clear();
      const raw = new Map(); // imgId → { index: base64 } roh gesammelt
      for (const [id, record] of records.list) {
        if (id.startsWith('n-')) {
          const clean = cleanNote(record);
          if (clean) notes.set(id, clean);
        } else if (id.startsWith('im-')) {
          const clean = cleanImage(record);
          if (clean) images.set(id.slice(3), clean);
        } else if (id.startsWith('ic-')) {
          const dash = id.lastIndexOf('-');
          const key = id.slice(3, dash);
          const j = Number(id.slice(dash + 1));
          if (key && j >= 0 && record && typeof record.d === 'string') {
            let arr = raw.get(key);
            if (!arr) {
              arr = {};
              raw.set(key, arr);
            }
            arr[j] = record.d;
          }
        }
      }
      // Köpfe nur behalten, wenn alle Häppchen und die Notiz da sind; Reste räumen.
      for (const [key, meta] of [...images.entries()]) {
        const arr = raw.get(key);
        const parts = [];
        let complete = !!arr && notes.has(meta.note);
        if (arr) for (let j = 0; j < meta.n; j++) {
          if (typeof arr[j] === 'string') parts.push(arr[j]);
          else {
            complete = false;
            break;
          }
        }
        if (complete && parts.length === meta.n) {
          chunks.set(key, parts);
        } else {
          images.delete(key);
          if (kept) dropImageRecords(key, meta.n);
        }
      }
      // Häppchen ohne Kopf (halb geschriebene Bilder) wegräumen.
      if (kept) for (const [key, arr] of raw) {
        if (!images.has(key)) for (const j of Object.keys(arr)) Z.records.remove('ic-' + key + '-' + j);
      }
      ready = true;
      render();
    });
  }

  $('trouble-retry').addEventListener('click', load);
  let awaySince = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) awaySince = Date.now();
    else if (kept && awaySince && Date.now() - awaySince > 1500 && !editing) load();
  });

  load();
})();
