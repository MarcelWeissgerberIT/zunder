// Tokens – eine eingebaute App.
//
// Zugangstoken und Demo-Links an einem Ort: Tags zum Suchen, Farbe und Symbol
// zum Wiederfinden, ein Klick öffnet den Link in einem neuen Tab (oder kopiert
// den Token). Geheim sind der Token und der Link – beides verschlüsselt der
// Browser mit dem Schlüssel des Passwort-Tresors und legt es als Karteikarte
// `s-<id>` ab (src/tokens.rs). Diese Seite sieht es nur verschlüsselt; lesbar
// allein nach „Anzeigen“ (Touch ID), um es zu ändern. Öffnen und Kopieren macht
// der Browser selbst. Lesbar liegt daneben, was die Suche braucht (`t-<id>`):
// Name, Tags, Farbe, Symbol und der Rechnername des Links.
(() => {
  'use strict';
  const Z = window.ZunderApp;
  const S = Z.strings;
  const LANG = Z.data.lang === 'de' ? 'de' : 'en';
  const $ = (id) => document.getElementById(id);
  const text = (key, values) =>
    String(S[key] || '').replace(/\{(\w+)\}/g, (whole, name) => (values && name in values ? values[name] : whole));

  const COLORS = ['#e03131', '#f76707', '#f59f00', '#37b24d', '#0ca678', '#1c7ed6', '#4263eb', '#7048e8', '#d6336c', '#495057'];
  const ICONS = [
    // Mit „Aa“ (Anfangsbuchstabe) davor genau drei Reihen zu zwölf.
    '🔑', '🗝️', '🔐', '🚀', '🧪', '🎬', '🎯', '🤖', '🧠', '☁️', '🛰️',
    '📊', '💳', '🛒', '🏭', '🔬', '🧬', '⚙️', '🛠️', '🐙', '🦊', '🐳', '🌐',
    '📦', '🧩', '💡', '🔥', '⚡', '🏷️', '📡', '🖥️', '📱', '🎨', '📝', '🏦',
  ];
  const NAME_MAX = 60;
  const HOST_MAX = 120;
  const TAG_MAX = 24;
  const TAGS_MAX = 8;
  // Verschlüsseltes ohne Eintrag ist verwaist – aber erst nach dieser Zeit:
  // Ein anderer Tab legt womöglich gerade einen an.
  const ORPHAN_SECONDS = 600;

  let kept = false;
  let ready = false;
  const entries = new Map(); // id → { k:'t', name, host, tags, color, icon, pin, hasToken, hasUrl, when }
  const sealed = new Map(); // id → Zeitpunkt des Verschlüsselns (Sekunden)
  const active = new Set(); // gewählte Tags (normalisiert)
  let query = '';
  let shown = []; // Kennungen in der Reihenfolge auf dem Schirm
  let sel = 0;
  let editing = null; // { id, isNew, entry, color, icon, tags, revealed, tokenTyped, urlTyped }
  let busy = false;

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const clip = (value, max) => Z.clip(String(value == null ? '' : value).replace(/\s+/g, ' ').trim(), max);
  const norm = (value) => String(value || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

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

  function cleanTag(value) {
    return Z.clip(String(value == null ? '' : value).trim().replace(/^#+/, '').replace(/[\s,]+/g, '-'), TAG_MAX);
  }

  function cleanEntry(value) {
    if (!value || value.k !== 't') return null;
    const name = clip(value.name, NAME_MAX);
    if (!name) return null;
    const tags = [];
    for (const raw of Array.isArray(value.tags) ? value.tags : []) {
      const tag = cleanTag(raw);
      if (tag && tags.length < TAGS_MAX && !tags.some((known) => norm(known) === norm(tag))) tags.push(tag);
    }
    return {
      k: 't',
      name,
      host: clip(value.host, HOST_MAX),
      tags,
      color: COLORS.includes(value.color) ? value.color : COLORS[5],
      icon: ICONS.includes(value.icon) ? value.icon : '',
      pin: value.pin === true,
      hasToken: value.hasToken === true,
      hasUrl: value.hasUrl === true,
      when: Number.isFinite(value.when) ? value.when : 0,
    };
  }

  // ------------------------------------------------------------------------
  // Ablage
  // ------------------------------------------------------------------------

  function stored(state) {
    if (!kept || state === 'ok') return;
    toast(state === 'full' ? S.tok_full : S.tok_save_failed);
  }

  function putEntry(id, entry) {
    entries.set(id, entry);
    Z.records.put('t-' + id, entry).then(stored);
  }

  // Das Verschlüsselte eines Eintrags, den es nicht mehr gibt, wegwerfen.
  function dropSecret(id) {
    if (entries.has(id) || !sealed.has(id)) return;
    sealed.delete(id);
    Z.records.remove('s-' + id);
  }

  // Was die Seite über einen Fehler sagt.
  function problem(state) {
    switch (state) {
      case 'denied':
        return S.tok_denied;
      case 'unreadable':
        return S.tok_err_unreadable;
      case 'keylost':
        return S.tok_err_keylost;
      case 'keychain':
        return S.tok_err_keychain;
      case 'missing':
        return S.tok_err_missing;
      case 'no_url':
        return S.tok_no_url;
      case 'no_token':
        return S.tok_no_token;
      case 'bad_url':
        return S.tok_bad_url;
      case 'too_big':
        return S.tok_too_long;
      case 'empty':
        return S.tok_need_secret;
      case 'full':
        return S.tok_full;
      case 'private':
        return S.tok_private_refused;
      case 'timeout':
        return S.tok_timeout;
      default:
        return S.tok_failed;
    }
  }

  // ------------------------------------------------------------------------
  // Benutzen: öffnen, kopieren
  // ------------------------------------------------------------------------

  async function use(id, how) {
    const entry = entries.get(id);
    if (!entry || busy) return;
    if (how === 'copy' && !entry.hasToken) return toast(S.tok_no_token);
    if (how === 'open' && !entry.hasUrl) return toast(S.tok_no_url);
    busy = true;
    const answer = await Z.token({ action: how, id });
    busy = false;
    if (answer.state !== 'ok') return toast(problem(answer.state));
    if (how === 'copy') toast(S.tok_copied);
  }

  // Ein Klick auf den Eintrag: den Link öffnen – oder, ohne Link, den Token kopieren.
  function primary(id) {
    const entry = entries.get(id);
    if (!entry) return;
    if (entry.hasUrl) use(id, 'open');
    else if (entry.hasToken) use(id, 'copy');
    else openEditor(id);
  }

  function togglePin(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entry.pin = !entry.pin;
    putEntry(id, entry);
    render();
  }

  // ------------------------------------------------------------------------
  // Anzeige
  // ------------------------------------------------------------------------

  const initial = (name) => ([...String(name || '').trim()][0] || '?').toLocaleUpperCase(LANG);

  function avatar(entry, big) {
    const box = node('span', 'avatar' + (big ? ' big' : '') + (entry.icon ? '' : ' letter'), entry.icon || initial(entry.name));
    box.style.background = entry.color;
    return box;
  }

  // Alle Tags mit ihrer Häufigkeit: normalisiert → { label, count }.
  function allTags() {
    const counts = new Map();
    for (const entry of entries.values()) {
      for (const tag of entry.tags) {
        const key = norm(tag);
        const known = counts.get(key);
        if (known) known.count += 1;
        else counts.set(key, { label: tag, count: 1 });
      }
    }
    return [...counts].sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label, LANG));
  }

  function visible() {
    const words = norm(query).split(/\s+/).filter(Boolean);
    const list = [];
    for (const [id, entry] of entries) {
      const tags = entry.tags.map(norm);
      if ([...active].some((tag) => !tags.includes(tag))) continue;
      const hay = norm(entry.name + ' ' + entry.host + ' ' + entry.tags.join(' '));
      const fits = words.every((word) =>
        word.startsWith('#') ? word.length < 2 || tags.some((tag) => tag.startsWith(word.slice(1))) : hay.includes(word)
      );
      if (fits) list.push(id);
    }
    return list.sort((a, b) => {
      const x = entries.get(a);
      const y = entries.get(b);
      if (x.pin !== y.pin) return x.pin ? -1 : 1;
      return x.name.localeCompare(y.name, LANG, { sensitivity: 'base' });
    });
  }

  function renderTags() {
    const bar = $('tags');
    bar.textContent = '';
    const tags = allTags();
    for (const tag of [...active]) if (!tags.some(([key]) => key === tag)) active.delete(tag);
    bar.hidden = !ready || !tags.length;
    for (const [key, { label, count }] of tags) {
      const chip = node('button', 'tag' + (active.has(key) ? ' on' : ''));
      chip.type = 'button';
      chip.append(node('span', '', '#' + label), node('span', 'count', String(count)));
      chip.addEventListener('click', () => {
        if (active.has(key)) active.delete(key);
        else active.add(key);
        sel = 0;
        render();
      });
      bar.appendChild(chip);
    }
  }

  function tool(name, title, action, className) {
    const button = node('button', 'tool' + (className ? ' ' + className : ''));
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', title);
    button.appendChild(icon(name));
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      action();
    });
    return button;
  }

  function card(id, entry, index) {
    const item = node('article', 'item' + (index === sel ? ' sel' : ''));
    item.dataset.id = id;
    const main = node('button', 'item-main');
    main.type = 'button';
    main.title = entry.hasUrl ? S.tok_open_hint : entry.hasToken ? S.tok_copy_hint : S.tok_edit;
    main.appendChild(avatar(entry));
    const body = node('span', 'item-text');
    const title = node('span', 'title');
    title.appendChild(node('span', 'name', entry.name));
    if (entry.pin) {
      const star = icon('star-filled');
      star.classList.add('pinned');
      title.appendChild(star);
    }
    body.appendChild(title);
    const sub = node('span', 'sub');
    if (entry.host) sub.appendChild(node('span', 'host', entry.host));
    else sub.appendChild(node('span', 'host', entry.hasToken ? S.tok_only_token : S.tok_nothing_stored));
    for (const tag of entry.tags) sub.appendChild(node('span', 'mini-tag', '#' + tag));
    body.appendChild(sub);
    main.appendChild(body);
    main.addEventListener('click', () => primary(id));
    item.appendChild(main);

    const tools = node('span', 'tools');
    tools.appendChild(tool(entry.pin ? 'star-filled' : 'star', entry.pin ? S.tok_unpin : S.tok_pin, () => togglePin(id), entry.pin ? 'pin on' : 'pin'));
    if (entry.hasToken) tools.appendChild(tool('copy', S.tok_copy, () => use(id, 'copy')));
    if (entry.hasUrl) tools.appendChild(tool('external', S.tok_open, () => use(id, 'open')));
    tools.appendChild(tool('edit', S.tok_edit, () => openEditor(id)));
    item.appendChild(tools);
    return item;
  }

  function markSelection() {
    const items = $('grid').children;
    for (let index = 0; index < items.length; index += 1) items[index].classList.toggle('sel', index === sel);
    const current = items[sel];
    if (current) current.scrollIntoView({ block: 'nearest' });
  }

  function render() {
    $('new-btn').hidden = !(ready && kept);
    $('search-box').hidden = !(ready && entries.size > 0);
    renderTags();
    shown = ready ? visible() : [];
    if (sel >= shown.length) sel = Math.max(0, shown.length - 1);
    const grid = $('grid');
    grid.textContent = '';
    shown.forEach((id, index) => grid.appendChild(card(id, entries.get(id), index)));
    $('empty').hidden = !(ready && kept && entries.size === 0);
    $('no-match').hidden = !(ready && entries.size > 0 && shown.length === 0);
    $('hint').hidden = !(ready && shown.length > 0);
  }

  // ------------------------------------------------------------------------
  // Editor
  // ------------------------------------------------------------------------

  function showError(message) {
    $('ed-error').textContent = message;
    $('ed-error').hidden = !message;
  }

  function setEye(open) {
    $('ed-token').type = open ? 'text' : 'password';
    $('ed-eye').setAttribute('href', open ? '#i-eye-off' : '#i-eye');
    const label = open ? S.tok_hide : editing && !editing.isNew && !editing.revealed ? S.tok_reveal : S.tok_show;
    $('ed-reveal').title = label;
    $('ed-reveal').setAttribute('aria-label', label);
  }

  function renderPreview() {
    const box = $('ed-avatar');
    box.textContent = '';
    box.appendChild(avatar({ name: $('ed-name').value.trim() || guessName($('ed-url').value) || '?', color: editing.color, icon: editing.icon }, true));
  }

  function renderSwatches() {
    const box = $('ed-colors');
    box.textContent = '';
    for (const color of COLORS) {
      const button = node('button', color === editing.color ? 'on' : '');
      button.type = 'button';
      button.style.background = color;
      button.setAttribute('aria-label', color);
      button.addEventListener('click', () => {
        editing.color = color;
        renderSwatches();
        renderPreview();
      });
      box.appendChild(button);
    }
  }

  function renderGlyphs() {
    const box = $('ed-icons');
    box.textContent = '';
    const choose = (glyph) => {
      editing.icon = glyph;
      renderGlyphs();
      renderPreview();
    };
    const letter = node('button', 'letter' + (editing.icon ? '' : ' on'), 'Aa');
    letter.type = 'button';
    letter.title = S.tok_icon_letter;
    letter.addEventListener('click', () => choose(''));
    box.appendChild(letter);
    for (const glyph of ICONS) {
      const button = node('button', glyph === editing.icon ? 'on' : '', glyph);
      button.type = 'button';
      button.addEventListener('click', () => choose(glyph));
      box.appendChild(button);
    }
  }

  function renderEdTags() {
    const box = $('ed-tags');
    const input = $('ed-tag');
    for (const chip of [...box.querySelectorAll('.tag-chip')]) chip.remove();
    for (const tag of editing.tags) {
      const chip = node('button', 'tag-chip');
      chip.type = 'button';
      chip.title = S.tok_tag_remove;
      chip.append(node('span', '', '#' + tag), icon('close'));
      chip.addEventListener('click', () => {
        editing.tags = editing.tags.filter((known) => known !== tag);
        renderEdTags();
        input.focus();
      });
      box.insertBefore(chip, input);
    }
    input.placeholder = editing.tags.length ? '' : S.tok_tags_ph;
    input.disabled = editing.tags.length >= TAGS_MAX;
    renderTagHints();
  }

  function renderTagHints() {
    const box = $('ed-tag-hints');
    box.textContent = '';
    if (!editing) return;
    const typed = norm(cleanTag($('ed-tag').value));
    const mine = new Set(editing.tags.map(norm));
    const hints = allTags()
      .filter(([key]) => !mine.has(key) && (!typed || key.startsWith(typed)))
      .slice(0, 12);
    for (const [, { label }] of hints) {
      const chip = node('button', 'tag-hint', '#' + label);
      chip.type = 'button';
      // Nicht das Eingabefeld verlassen – sonst würde das halb Getippte zum Tag.
      chip.addEventListener('mousedown', (event) => event.preventDefault());
      chip.addEventListener('click', () => {
        addTag(label);
        $('ed-tag').value = '';
        renderEdTags();
      });
      box.appendChild(chip);
    }
    box.hidden = !hints.length || editing.tags.length >= TAGS_MAX;
  }

  function addTag(raw) {
    const tag = cleanTag(raw);
    if (!tag || editing.tags.length >= TAGS_MAX || editing.tags.some((known) => norm(known) === norm(tag))) return;
    editing.tags.push(tag);
  }

  // Was im Tag-Feld steht, wird zu Tags – Eingefügtes wie „demo, kunde-a“ zu mehreren.
  function commitTagInput() {
    const input = $('ed-tag');
    if (!editing || !input.value.trim()) return;
    for (const part of input.value.split(/[\s,]+/)) addTag(part);
    input.value = '';
    renderEdTags();
  }

  // Ein Name aus dem Link, wenn keiner eingetragen ist: der Rechnername.
  function guessName(url) {
    const value = String(url || '').trim().replace(/\{token\}/g, 'x');
    if (!value) return '';
    try {
      return new URL(value.includes('://') ? value : 'https://' + value).hostname.replace(/^www\./, '');
    } catch (error) {
      return '';
    }
  }

  function openEditor(id) {
    const isNew = !id;
    const entry = isNew
      ? { k: 't', name: '', host: '', tags: [], color: COLORS[Math.floor(Math.random() * COLORS.length)], icon: '', pin: false, hasToken: false, hasUrl: false, when: 0 }
      : entries.get(id);
    if (!entry || (isNew && !kept)) return;
    editing = {
      id: isNew ? newId() : id,
      isNew,
      entry,
      color: entry.color,
      icon: entry.icon,
      tags: entry.tags.slice(),
      revealed: false,
      tokenTyped: false,
      urlTyped: false,
    };
    $('ed-heading').textContent = isNew ? S.tok_new_heading : S.tok_edit_heading;
    $('ed-name').value = entry.name;
    $('ed-url').value = '';
    $('ed-token').value = '';
    $('ed-tag').value = '';
    $('ed-url').placeholder = !isNew && entry.hasUrl ? text('tok_url_kept', { host: entry.host || '…' }) : S.tok_url_ph;
    $('ed-token').placeholder = !isNew && entry.hasToken ? S.tok_token_kept : S.tok_token_ph;
    $('ed-delete').hidden = isNew;
    $('ed-save').disabled = false;
    setEye(false);
    showError('');
    renderSwatches();
    renderGlyphs();
    renderEdTags();
    renderPreview();
    $('editor').hidden = false;
    (isNew ? $('ed-url') : $('ed-name')).focus();
  }

  function closeEditor() {
    editing = null;
    $('editor').hidden = true;
    $('ed-token').value = '';
    $('ed-url').value = '';
    setEye(false);
    $('search').focus();
  }

  $('ed-name').addEventListener('input', renderPreview);
  $('ed-url').addEventListener('input', () => {
    if (editing) editing.urlTyped = true;
    renderPreview();
  });
  $('ed-token').addEventListener('input', () => {
    if (editing) editing.tokenTyped = true;
  });

  // Das Auge: Getipptes zeigen – oder, bei einem gesicherten Eintrag, Token und
  // Link erst holen (Touch ID), um sie zu ändern.
  $('ed-reveal').addEventListener('click', async () => {
    const ed = editing;
    if (!ed) return;
    if ($('ed-token').type === 'text') return setEye(false);
    if (!ed.isNew && !ed.revealed && (ed.entry.hasToken || ed.entry.hasUrl)) {
      const answer = await Z.token({ action: 'reveal', id: ed.id });
      if (editing !== ed) return;
      if (answer.state !== 'ok') return showError(problem(answer.state));
      ed.revealed = true;
      if (!ed.tokenTyped) $('ed-token').value = typeof answer.token === 'string' ? answer.token : '';
      if (!ed.urlTyped) $('ed-url').value = typeof answer.url === 'string' ? answer.url : '';
      $('ed-token').placeholder = S.tok_token_ph;
      $('ed-url').placeholder = S.tok_url_ph;
      showError('');
      renderPreview();
    }
    setEye(true);
  });

  $('ed-tag').addEventListener('keydown', (event) => {
    const input = event.target;
    if ((event.key === 'Enter' || event.key === ',' || event.key === ' ') && input.value.trim()) {
      event.preventDefault();
      commitTagInput();
    } else if (event.key === 'Backspace' && !input.value && editing && editing.tags.length) {
      editing.tags.pop();
      renderEdTags();
    }
  });
  $('ed-tag').addEventListener('input', renderTagHints);
  $('ed-tag').addEventListener('blur', commitTagInput);
  $('ed-tags').addEventListener('click', (event) => {
    if (event.target === $('ed-tags')) $('ed-tag').focus();
  });

  let saving = false;
  $('editor')
    .querySelector('form')
    .addEventListener('submit', async (event) => {
      event.preventDefault();
      const ed = editing;
      if (!ed || saving) return;
      commitTagInput();
      const tokenValue = $('ed-token').value.trim();
      const urlValue = $('ed-url').value.trim();
      const name = clip($('ed-name').value, NAME_MAX) || clip(guessName(urlValue), NAME_MAX) || (ed.isNew ? '' : ed.entry.name);
      if (!name) return showError(S.tok_need_name);
      // Neu oder angezeigt: Die Felder sind, was gilt (leer heißt: keiner).
      // Sonst heißt leer: bleibt, wie es ist.
      const complete = ed.isNew || ed.revealed;
      const token = complete ? tokenValue : tokenValue || null;
      const url = complete ? urlValue : urlValue || null;
      if (ed.isNew && !token && !url) return showError(S.tok_need_secret);
      const entry = {
        k: 't',
        name,
        host: ed.entry.host,
        tags: ed.tags.slice(0, TAGS_MAX),
        color: ed.color,
        icon: ed.icon,
        pin: ed.entry.pin,
        hasToken: ed.entry.hasToken,
        hasUrl: ed.entry.hasUrl,
        when: ed.entry.when || Date.now(),
      };
      if (token !== null || url !== null) {
        saving = true;
        $('ed-save').disabled = true;
        const answer = await Z.token({ action: 'seal', id: ed.id, token, url });
        saving = false;
        $('ed-save').disabled = false;
        if (answer.state !== 'ok') {
          if (editing === ed) showError(problem(answer.state));
          else toast(problem(answer.state));
          return;
        }
        entry.host = clip(answer.host, HOST_MAX);
        entry.hasToken = answer.hasToken === true;
        entry.hasUrl = answer.hasUrl === true;
        sealed.set(ed.id, Date.now() / 1000);
      }
      // Verschlüsselt ist es schon – also auch ablegen, wenn der Editor
      // inzwischen zu ist.
      putEntry(ed.id, entry);
      if (editing === ed) closeEditor();
      render();
    });

  $('ed-delete').addEventListener('click', () => {
    if (!editing || editing.isNew) return;
    const id = editing.id;
    const entry = entries.get(id);
    closeEditor();
    if (!entry) return;
    entries.delete(id);
    Z.records.remove('t-' + id).then(stored);
    render();
    toast(
      text('tok_deleted', { name: entry.name }),
      () => {
        putEntry(id, entry);
        render();
      },
      () => dropSecret(id)
    );
  });

  $('ed-close').addEventListener('click', closeEditor);
  $('ed-cancel').addEventListener('click', closeEditor);
  $('editor').addEventListener('mousedown', (event) => {
    if (event.target === $('editor')) closeEditor();
  });

  $('new-btn').addEventListener('click', () => openEditor(''));

  // ---- Meldung mit „Rückgängig“ -----------------------------------------------

  let toastTimer = 0;
  let undo = null;
  let settle = null;
  // Was nach einer Meldung ohne „Rückgängig“ endgültig geschehen soll.
  function finish() {
    const run = settle;
    settle = null;
    if (run) run();
  }
  function toast(message, revert, commit) {
    clearTimeout(toastTimer);
    finish();
    undo = revert || null;
    settle = commit || null;
    $('toast-text').textContent = message;
    $('toast-undo').hidden = !revert;
    $('toast-undo').textContent = S.tok_undo;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => {
      $('toast').hidden = true;
      undo = null;
      finish();
    }, revert ? 7000 : 4500);
  }
  $('toast-undo').addEventListener('click', () => {
    const revert = undo;
    undo = null;
    settle = null;
    clearTimeout(toastTimer);
    $('toast').hidden = true;
    if (revert) revert();
  });
  window.addEventListener('pagehide', finish);

  // ---- Suche und Tastatur -------------------------------------------------------

  $('search').addEventListener('input', () => {
    query = $('search').value;
    sel = 0;
    render();
  });

  const isField = (target) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

  document.addEventListener('keydown', (event) => {
    if (!$('editor').hidden) {
      if (event.key === 'Escape') closeEditor();
      return;
    }
    const search = $('search');
    const inSearch = document.activeElement === search;
    if ((event.key === '/' && !isField(event.target)) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f')) {
      if ($('search-box').hidden) return;
      event.preventDefault();
      search.focus();
      search.select();
      return;
    }
    if (!inSearch && document.activeElement !== document.body) return;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && shown.length) {
      event.preventDefault();
      sel = (sel + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
      markSelection();
    } else if (event.key === 'Enter' && shown.length && !event.isComposing) {
      event.preventDefault();
      const id = shown[Math.min(sel, shown.length - 1)];
      if (event.shiftKey) use(id, 'copy');
      else primary(id);
    } else if (event.key === 'Escape' && inSearch) {
      if (search.value) {
        search.value = '';
        query = '';
        sel = 0;
        render();
      } else {
        search.blur();
      }
    }
  });

  // ---- Texte ----------------------------------------------------------------------

  document.title = S.app_tokens;
  $('search').placeholder = S.tok_search_ph;
  $('new-label').textContent = S.tok_new;
  $('empty-title').textContent = S.tok_empty_title;
  $('empty-text').textContent = S.tok_empty_text;
  $('no-match').textContent = S.tok_no_match;
  $('hint').textContent = S.tok_keys;
  $('ed-url-label').textContent = S.tok_url;
  $('ed-token-label').textContent = S.tok_token;
  $('ed-help').textContent = S.tok_help_placeholder;
  $('ed-tags-label').textContent = S.tok_tags;
  $('ed-color-label').textContent = S.tok_color;
  $('ed-icon-label').textContent = S.tok_icon;
  $('ed-name').placeholder = S.tok_name_ph;
  $('ed-delete').textContent = S.tok_delete;
  $('ed-cancel').textContent = S.tok_cancel;
  $('ed-save').textContent = S.tok_save;
  $('ed-close').setAttribute('aria-label', S.tok_cancel);
  $('trouble-text').textContent = S.tok_load_failed;
  $('trouble-retry').textContent = S.tok_retry;
  $('private-note').textContent = S.tok_private;

  // ------------------------------------------------------------------------
  // Laden
  // ------------------------------------------------------------------------

  function load() {
    return Z.records.all().then((records) => {
      $('trouble').hidden = records.ok;
      if (!records.ok) {
        ready = false;
        render();
        return;
      }
      kept = records.kept;
      entries.clear();
      sealed.clear();
      for (const [key, value] of records.list) {
        if (key.startsWith('t-')) {
          const entry = cleanEntry(value);
          if (entry) entries.set(key.slice(2), entry);
        } else if (key.startsWith('s-')) {
          sealed.set(key.slice(2), Number(value.at) || 0);
        }
      }
      // Verschlüsseltes, zu dem es keinen Eintrag mehr gibt (gelöscht, und die
      // Seite ging vor dem Aufräumen zu), wegwerfen.
      if (kept) {
        const now = Date.now() / 1000;
        for (const [id, at] of [...sealed]) {
          if (!entries.has(id) && now - at > ORPHAN_SECONDS) dropSecret(id);
        }
      }
      $('private-note').hidden = kept;
      ready = true;
      render();
    });
  }

  $('trouble-retry').addEventListener('click', load);

  // Kommt der Tab wieder nach vorn, den Stand neu lesen (zweiter Tab/Fenster) –
  // nicht mitten im Bearbeiten.
  let awaySince = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) awaySince = Date.now();
    else if (kept && awaySince && Date.now() - awaySince > 1500 && !editing) load();
  });

  load().then(() => {
    if (!$('search-box').hidden) $('search').focus();
  });
})();
