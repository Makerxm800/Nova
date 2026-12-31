/* =========================================================================
   NOVA SEARCH — preview.js
   Rich, format-aware renderers for the preview panel and the lightbox.
   ========================================================================= */
(function () {
  'use strict';
  const NS = window.Nova;
  const { el, esc, fmtBytes, fmtDate, fmtDuration, pathName, parentFolder } = NS.util;
  const { describe } = NS.format;
  const icon = NS.icon;

  const MAX_TEXT = 64 * 1024;
  let lightboxState = { list: [], index: 0, zoom: 1, entry: null };

  const art = (entry) => {
    const d = describe(entry.name);
    return `<div class="pv-art" style="--kc:${d.color}">${icon(d.icon, { class: 'big', size: 52 })}<span class="art-ext">${esc(entry.ext || 'file')}</span></div>`;
  };

  /* ---------------------------- markdown-lite ----------------------------- */
  function mdToHtml(src) {
    const raw = String(src || '');
    const lines = raw.split(/\r?\n/);
    let html = '';
    let inCode = false;

    const inline = (s) => {
      let t = esc(s);
      t = t.replace(/`([^`]+)`/g, '<code style="font-family:var(--font-mono);font-size:.92em;background:rgba(139,92,246,.12);padding:1px 4px;border-radius:4px">$1</code>');
      t = t.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
      t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<span style="color:var(--accent)">$1</span>');
      t = t.replace(/^(\s*)\[x\]/i, '$1<span style="color:var(--good)">✓</span>');
      t = t.replace(/^(\s*)\[ \]/, '$1<span style="color:var(--faint)">○</span>');
      return t;
    };

    for (const line of lines) {
      if (/^```/.test(line)) {
        inCode = !inCode;
        html += inCode ? '<pre style="margin:6px 0">' : '</pre>';
        continue;
      }
      if (inCode) { html += esc(line) + '\n'; continue; }
      if (/^#{1,6}\s/.test(line)) {
        const level = line.match(/^#+/)[0].length;
        html += `<div style="font-family:var(--font-display);font-weight:${level <= 2 ? 600 : 550};font-size:${[0, 17, 15, 13.5, 12.5, 12, 12][level]}px;color:var(--text);margin:${level <= 2 ? '12px' : '9px'} 0 4px">${inline(line.replace(/^#+\s*/, ''))}</div>`;
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line)) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
        const cells = line.trim().replace(/^\||\|$/g, '').split('|');
        html += `<div style="display:flex;gap:10px;border-bottom:1px solid var(--line);padding:3px 0">${cells.map((c) => `<span style="flex:1;min-width:0">${inline(c.trim())}</span>`).join('')}</div>`;
        continue;
      }
      if (/^\s*[-*]\s+/.test(line)) {
        html += `<div style="display:flex;gap:8px;padding:1px 0"><span style="color:var(--accent)">•</span><span>${inline(line.replace(/^\s*[-*]\s+/, ''))}</span></div>`;
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        html += `<div style="display:flex;gap:8px;padding:1px 0"><span style="color:var(--accent);font-variant-numeric:tabular-nums">${line.match(/^\s*(\d+)/)[1]}.</span><span>${inline(line.replace(/^\s*\d+\.\s+/, ''))}</span></div>`;
        continue;
      }
      if (!line.trim()) { html += '<div style="height:7px"></div>'; continue; }
      if (/^---+$/.test(line.trim())) { html += '<div style="height:1px;background:var(--line);margin:8px 0"></div>'; continue; }
      html += `<div style="padding:1px 0">${inline(line)}</div>`;
    }
    return html;
  }

  /* ---------------------------- code highlighter -------------------------- */
  const KEYWORDS = new Set(('const let var function return if else for while class extends new import from export default async await try catch throw typeof instanceof in of this super switch case break continue do yield static get set public private readonly interface type enum implements namespace declare void null undefined true false NaN Infinity typeof').split(' '));

  function highlightCode(src, ext) {
    const text = String(src || '').slice(0, MAX_TEXT);
    const tokens = [];
    let i = 0;
    const isWord = (c) => /[A-Za-z0-9_$]/.test(c);
    while (i < text.length) {
      const c = text[i];
      const rest = text.slice(i, i + 2);
      // comments
      if ((ext === 'py' || ext === 'rb' || ext === 'sh' || ext === 'bash') && c === '#') {
        const end = text.indexOf('\n', i);
        const stop = end === -1 ? text.length : end;
        tokens.push(['c', text.slice(i, stop)]);
        i = stop;
        continue;
      }
      if ((rest === '//') || (ext !== 'css' && rest === '/*')) {
        const stop = rest === '//'
          ? (text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i))
          : (text.indexOf('*/', i) === -1 ? text.length : text.indexOf('*/', i) + 2);
        tokens.push(['c', text.slice(i, stop)]);
        i = stop;
        continue;
      }
      if ((ext === 'html' || ext === 'xml' || ext === 'svg') && rest === '<!--') {
        const stop = text.indexOf('-->', i) === -1 ? text.length : text.indexOf('-->', i) + 3;
        tokens.push(['c', text.slice(i, stop)]);
        i = stop;
        continue;
      }
      // strings
      if (c === '"' || c === "'" || c === '`') {
        let j = i + 1;
        while (j < text.length && text[j] !== c) {
          if (text[j] === '\\') j++;
          j++;
        }
        tokens.push(['s', text.slice(i, j + 1)]);
        i = j + 1;
        continue;
      }
      // numbers
      if (/[0-9]/.test(c) && (i === 0 || !isWord(text[i - 1]))) {
        let j = i;
        while (j < text.length && /[0-9a-fA-Fx._]/.test(text[j])) j++;
        tokens.push(['n', text.slice(i, j)]);
        i = j;
        continue;
      }
      // words
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < text.length && isWord(text[j])) j++;
        const word = text.slice(i, j);
        if (KEYWORDS.has(word)) tokens.push(['k', word]);
        else if (text[j] === '(') tokens.push(['f', word]);
        else if (/^[A-Z]/.test(word) && word.length > 1) tokens.push(['t', word]);
        else tokens.push(['', word]);
        i = j;
        continue;
      }
      // html tags
      if ((ext === 'html' || ext === 'xml' || ext === 'svg') && c === '<') {
        const stop = text.indexOf('>', i);
        const end = stop === -1 ? text.length : stop + 1;
        tokens.push(['k', text.slice(i, end)]);
        i = end;
        continue;
      }
      tokens.push(['', c]);
      i++;
    }
    const classes = { c: 'tok-c', s: 'tok-s', k: 'tok-k', n: 'tok-n', f: 'tok-f', t: 'tok-t', '': '' };
    return tokens.map(([t, v]) => `<span class="${classes[t]}">${esc(v)}</span>`).join('');
  }

  /* ---------------------------- csv table --------------------------------- */
  function parseCSV(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quoted) {
        if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  function csvTable(text) {
    const rows = parseCSV(text).slice(0, 60);
    if (!rows.length) return '';
    const head = rows[0];
    const body = rows.slice(1);
    return `<div class="pv-table" style="overflow:auto;max-height:260px;border:1px solid var(--line);border-radius:10px">
      <table style="width:100%;border-collapse:collapse;font-size:10.5px;font-family:var(--font-mono)">
        <thead><tr>${head.map((h) => `<th style="text-align:left;padding:6px 8px;color:var(--accent);border-bottom:1px solid var(--line-2);position:sticky;top:0;background:var(--panel-2);font-weight:600;white-space:nowrap">${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${body.map((r) => `<tr>${r.map((c) => `<td style="padding:4px 8px;color:var(--text-2);border-bottom:1px solid var(--line);white-space:nowrap">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>`;
  }

  /* ---------------------------- renderers --------------------------------- */

  function imageBlock(entry) {
    const src = entry.url || entry.thumb;
    if (src) {
      return `<img class="pv-img" src="${esc(src)}" alt="${esc(entry.name)}" loading="lazy" data-lb-open>`;
    }
    return `<div class="pv-art" style="--kc:${describe(entry.name).color};aspect-ratio:16/10;width:100%;display:grid;place-items:center;background:radial-gradient(120% 100% at 30% 0%,color-mix(in srgb, var(--kc) 30%, transparent),transparent 70%),var(--panel-2);position:relative">
      ${icon('image', { size: 52 })}
      <span class="art-ext">${esc(entry.ext)}</span>
    </div>`;
  }

  function videoBlock(entry) {
    // Real transport: the player module owns scrubbing, speed, volume, PiP.
    const key = `pv-v-${entry.id || NS.util.hashString(entry.name)}`;
    if (!entry.url && !entry.thumb) {
      return `<div class="pv-note">${icon('video', { size: 22 })} Video entry — index a real folder to play it here.</div>`;
    }
    return NS.player.videoMarkup(entry, key, { onOpen: () => openLightbox(entry) });
  }

  function audioBlock(entry) {
    const key = `pv-a-${entry.id || NS.util.hashString(entry.name)}`;
    return NS.player.audioMarkup(entry, key, {
      onPrev: () => queueStep(-1),
      onNext: () => queueStep(1),
      onShuffle: (on) => { queueShuffle = on; },
      onJump: (i) => queueJump(i),
      onOpen: () => openLightbox(entry),
      queueList: queue,
      queueIndex: queueIndex,
    });
  }

  /* Audio queue follows the visible result list, so next/prev feel alive. */
  let queue = [];
  let queueIndex = -1;
  let audioHost = null;   // {wrap, entry}

  function setQueue(list, entry) {
    const all = (list || []).filter((e) => e && e.kind === 'audio');
    // Prefer tracks that actually have bytes: next/prev must never land on a
    // sample entry that can only show metadata.
    const playable = all.filter((e) => e.url);
    const next = playable.length > 1 ? playable : all;
    // Keep the cursor stable when the same list is re-passed, otherwise every
    // preview re-render would silently reset the queue to the first track.
    const same = next.length === queue.length && next.every((e, i) => queue[i] && queue[i].id === e.id);
    if (!same) {
      queue = next;
      queueIndex = queue.findIndex((e) => entry && e.id === entry.id);
    } else if (entry) {
      const at = queue.findIndex((e) => e.id === entry.id);
      if (at >= 0) queueIndex = at;
    }
  }
  let queueShuffle = false;
  function queueStep(dir) {
    if (queue.length < 2) { NS.ui.toast('No other playable audio in these results', 'info', 'music'); return; }
    if (queueIndex < 0) queueIndex = 0;
    if (queueShuffle && dir > 0) {
      let next = queueIndex;
      while (next === queueIndex) next = Math.floor(Math.random() * queue.length);
      queueJump(next);
      return;
    }
    queueJump((queueIndex + dir + queue.length) % queue.length);
  }

  /* Jump to an absolute queue position (the deck's "Up next" list). */
  function queueJump(i) {
    if (i < 0 || i >= queue.length) return;
    // Resolve the live host every time: the preview re-renders on hydration,
    // so a cached node reference can be detached by the time the user clicks.
    const liveWrap = document.querySelector('#pvMedia .pv-media-wrap.is-audio') || (audioHost && audioHost.wrap);
    if (!liveWrap) return;
    queueIndex = i;
    const next = queue[queueIndex];
    audioHost = { wrap: liveWrap, entry: next };
    mountAudioInto(liveWrap, next, { autoplay: true, force: true });
    // Keep the app's "currently previewed" pointer in sync, so the metadata
    // panel and Open button follow the track that is actually playing.
    if (NS.app && NS.app.state) NS.app.state.previewEntry = next;
    const meta = document.querySelector('#pvMeta');
    if (meta && NS.preview.refreshMeta) NS.preview.refreshMeta(next);
  }

  function mountAudioInto(wrap, entry, opts = {}) {
    if (!wrap) return;
    NS.player.unmountAll(wrap);
    const key = `pv-a-${entry.id}`;
    const existing = wrap.querySelector(`[data-player="audio"][data-key="${key}"]`);
    const needsRender = !existing || opts.force;
    if (needsRender) {
      wrap.innerHTML = NS.player.audioMarkup(entry, key, {
        onPrev: () => queueStep(-1),
        onNext: () => queueStep(1),
        onJump: (i) => queueJump(i),
        onOpen: () => openLightbox(entry),
        queueList: queue,
        queueIndex: queueIndex,
      });
    }
    const host = wrap.querySelector('[data-player="audio"]');
    const player = NS.player.mount(host, entry, {
      onPrev: () => queueStep(-1),
      onNext: () => queueStep(1),
      onShuffle: (on) => { queueShuffle = on; },
      onJump: (i) => queueJump(i),
      onOpen: () => openLightbox(entry),
    });
    audioHost = { wrap, entry };
    // Always write the real tags — hydrated entries carry artist/album/duration
    // that the markup may have been built before we knew about.
    const m = entry.meta || {};
    const now = wrap.querySelector('.np-now');
    if (now) {
      now.innerHTML = `<b>${esc(NS.util.trimExt(entry.name))}</b><small>${
        esc(m.artist ? (m.artist + (m.album ? ' · ' + m.album : ''))
          : (entry.root || NS.util.parentFolder(entry) || 'Local file'))}${
        m.artist ? '' : ` · ${esc((entry.ext || '').toUpperCase())}`}</small>`;
    }
    if (opts.autoplay && player && player.play) {
      // Same honest play path as the play button: wires the spectrum tap
      // safely and surfaces a blocked autoplay instead of silent "playing".
      player.play();
    }
    return player;
  }

  function textBlock(entry) {
    const content = entry.content == null ? '' : String(entry.content);
    if (!content) {
      return `<div class="pv-note">No readable text captured for this file.<br><span style="color:var(--faint)">Index real folders to preview their contents.</span></div>`;
    }
    const ext = (entry.ext || '').toLowerCase();
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx') {
      return `<div class="pv-note title" data-md>${mdToHtml(content)}</div>`;
    }
    if (ext === 'csv' || ext === 'tsv') {
      const table = csvTable(ext === 'tsv' ? content.replace(/\t/g, ',') : content);
      return table + `<div class="pv-note" style="margin-top:10px">${esc(content.split(/\r?\n/).slice(0, 3).join('\n'))}${content.split(/\r?\n/).length > 3 ? '\n…' : ''}</div>`;
    }
    if (ext === 'json' || ext === 'jsonc' || ext === 'json5') {
      let pretty = content;
      try { pretty = JSON.stringify(JSON.parse(content), null, 2); } catch (err) { pretty = content; }
      return `<div class="pv-note" style="max-height:240px">${esc(pretty.slice(0, 4000))}</div>`;
    }
    if (['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'tsx', 'jsx', 'css', 'scss', 'html', 'htm', 'py', 'rb', 'go', 'rs', 'java', 'sql', 'sh', 'bash', 'yml', 'yaml', 'toml', 'xml', 'vue', 'svelte', 'php', 'c', 'cpp', 'h'].includes(ext)) {
      const lines = content.split(/\r?\n/).length;
      const gutter = Array.from({ length: Math.min(lines, 400) }, (_, i) => i + 1).join('\n');
      return `<div class="pv-note code"><div class="code-wrap"><pre class="code-gutter" aria-hidden="true">${gutter}</pre><pre class="code-body">${highlightCode(content, ext)}</pre></div>
        <div class="code-foot"><span>${esc(ext.toUpperCase())} · ${NS.util.fmtNum(lines)} lines</span><button class="ghost-btn small" data-copy-code>Copy</button></div></div>`;
    }
    return `<div class="pv-note" style="max-height:240px">${esc(content.slice(0, 4000))}${content.length > 4000 ? '\n…' : ''}</div>`;
  }

  function pdfBlock(entry) {
    const pages = (entry.meta && entry.meta.pages) || 1;
    const content = entry.content;
    if (entry.url) {
      return `<div style="width:100%;padding:10px;background:var(--panel)">
        <iframe src="${esc(entry.url)}" title="PDF preview" style="width:100%;height:320px;border:1px solid var(--line);border-radius:10px;background:#fff"></iframe>
        <div style="display:flex;justify-content:space-between;padding:7px 4px 0;font-family:var(--font-mono);font-size:9px;color:var(--faint)"><span>embedded PDF${entry.meta && entry.meta.pages ? ' · ' + pages + ' pages' : ''}</span><span>scroll inside</span></div>
      </div>`;
    }
    const sample = content
      ? `<div class="pdf-page" style="background:#f6f4ee;color:#25222b;border-radius:8px;padding:20px 20px 26px;font-family:Georgia,serif;font-size:11px;line-height:1.7;box-shadow:0 20px 40px -20px #000a;max-height:230px;overflow:auto;position:relative">
          <div style="display:flex;justify-content:space-between;font-family:var(--font-mono);font-size:7.5px;letter-spacing:.14em;color:#8a8794;margin-bottom:12px"><span>NOVA / DOCUMENT</span><span>PAGE 1 OF ${pages}</span></div>
          <div style="white-space:pre-wrap">${esc(content.slice(0, 900))}</div>
          <div style="border-top:1px solid #dcd8cc;margin-top:14px;padding-top:6px;font-size:7.5px;color:#9b97a4;font-family:var(--font-mono)">rendered from extracted text</div>
        </div>`
      : `<div style="display:flex;flex-direction:column;align-items:center;gap:8px;padding:22px;color:var(--muted);font-size:11px">${icon('pdf', { size: 40 })}<span>PDF bytes not loaded — open it in its native app</span></div>`;
    return `<div style="padding:14px;display:grid;place-items:center;background:repeating-linear-gradient(45deg,var(--panel),var(--panel) 10px,transparent 10px,transparent 20px)">${sample}</div>`;
  }

  function sheetBlock(entry) {
    if (entry.content && /[,;\t]/.test(entry.content) && /\n/.test(entry.content)) {
      const rows = parseCSV(entry.content.replace(/\t/g, ','));
      const cols = rows[0] ? rows[0].length : 0;
      return `<div class="xlsx-head">${icon('sheet', { size: 13 })}<b>${NS.util.fmtNum(Math.max(0, rows.length - 1))} rows · ${cols} columns</b><span>first ${Math.min(60, rows.length)} shown</span></div>`
        + csvTable(entry.content.replace(/\t/g, ','));
    }
    return `<div class="pv-note">${esc(entry.content || 'Workbook metadata only.\nSheets: ' + ((entry.meta && entry.meta.sheets) || 1))}</div>`;
  }

  function fontBlock(entry) {
    const family = (entry.meta && entry.meta.family) || NS.util.trimExt(entry.name);
    const faceId = 'nova-font-' + NS.util.hashString(entry.path || entry.name);
    if (entry.url && typeof FontFace !== 'undefined' && document.fonts) {
      try {
        const face = new FontFace(faceId, `url("${entry.url}")`);
        face.load().then((loaded) => {
          document.fonts.add(loaded);
          document.querySelectorAll(`[data-font-face="${faceId}"]`).forEach((n) => { n.style.fontFamily = `'${faceId}', var(--font-display)`; });
          const note = document.querySelector(`[data-font-note="${faceId}"]`);
          if (note) note.textContent = 'Real glyphs from this font file.';
        }).catch(() => {});
      } catch {}
    }
    return `<div class="font-specimen">
      <div class="font-aa" data-font-face="${faceId}">Aa Bb Cc</div>
      <div class="font-line" data-font-face="${faceId}">${esc(family)} — 0123456789</div>
      <div class="font-pangram" data-font-face="${faceId}">The quick brown fox jumps over the lazy dog.<br>THE QUICK BROWN FOX JUMPS OVER THE LAZY DOG.</div>
      <div class="font-sizes" data-font-face="${faceId}"><span style="font-size:22px">Nova 22</span><span style="font-size:16px">Nova 16</span><span style="font-size:12px">Nova 12</span></div>
      <div class="font-note" data-font-note="${faceId}">${entry.url ? 'Loading the real glyphs…' : 'Substituted specimen — the font bytes are not loaded.'}</div>
    </div>`;
  }

  function archiveBlock(entry) {
    const m = entry.meta || {};
    const listing = Array.isArray(m.archiveEntries) ? m.archiveEntries
      : (entry.content ? String(entry.content).split(/\r?\n/).filter(Boolean) : []);
    if (listing.length) {
      const rows = listing.map((item) => {
        const name = typeof item === 'string' ? item : (item.name || item.path || '');
        const size = typeof item === 'object' && item.size != null ? fmtBytes(item.size) : '';
        const isDir = name.endsWith('/') || (typeof item === 'object' && item.isDir);
        return `<div class="archive-row">${icon(isDir ? 'folder' : 'file', { size: 13 })}<span title="${esc(name)}">${esc(name)}</span><b>${esc(size)}</b></div>`;
      }).join('');
      return `<div class="archive-list">
        <div class="archive-head">${icon('archive', { size: 14 })}<b>${NS.util.fmtNum(listing.length)} entries</b><span>listed, never extracted</span></div>
        <div class="archive-rows">${rows}</div>
      </div>`;
    }
    return `<div class="archive-empty">
      <div class="archive-ic" style="color:${describe(entry.name).color}">${icon('archive', { size: 30 })}</div>
      <div class="archive-title">${m.entries ? NS.util.fmtNum(m.entries) + ' entries' : 'Archive container'}</div>
      <div class="archive-sub">${esc(m.method || '')}${m.format ? ' · ' + esc(m.format) : ''}</div>
      <p>Contents are listed by name when the desktop shell reads the archive. Files are never extracted or uploaded.</p>
    </div>`;
  }

  function dataBlock(entry) {
    if (entry.content) {
      try {
        const parsed = JSON.parse(entry.content);
        const pretty = JSON.stringify(parsed, null, 2);
        return `<div class="pv-note" style="max-height:240px">${esc(pretty.slice(0, 4000))}</div>`;
      } catch {}
      return `<div class="pv-note" style="max-height:240px">${esc(String(entry.content).slice(0, 3000))}</div>`;
    }
    return `<div class="pv-note">Dataset file — indexed by name and format.\n${esc(JSON.stringify(entry.meta || {}, null, 2).slice(0, 500))}</div>`;
  }

  function genericBlock(entry, d) {
    const m = entry.meta || {};
    const rows = Object.entries(m).slice(0, 4);
    return `<div style="width:100%;display:flex;flex-direction:column;align-items:center;gap:10px;padding:26px 18px;text-align:center">
      <div style="width:72px;height:72px;border-radius:18px;display:grid;place-items:center;color:${d.color};background:color-mix(in srgb,${d.color} 10%,transparent);border:1px solid color-mix(in srgb,${d.color} 22%,transparent)">${icon(d.icon, { size: 32 })}</div>
      <div style="font-size:12px;color:var(--text-2)">${esc(d.label)} file</div>
      <div style="font-family:var(--font-mono);font-size:10px;color:var(--faint)">${rows.map(([k, v]) => `${esc(k)}: ${esc(String(v))}`).join('<br>') || esc(entry.ext.toUpperCase())}</div>
    </div>`;
  }

  /** Render media block by kind. Returns HTML string. */
  function mediaHTML(entry) {
    const d = describe(entry.name);
    switch (d.kind) {
      case 'image': return imageBlock(entry);
      case 'video': return `<div class="pv-media-wrap">${videoBlock(entry)}</div>`;
      case 'audio': return `<div class="pv-media-wrap is-audio">${audioBlock(entry)}</div>`;
      case 'pdf': return pdfBlock(entry);
      case 'doc':
      case 'text':
      case 'code': return textBlock(entry);
      case 'sheet': return sheetBlock(entry);
      case 'font': return fontBlock(entry);
      case 'archive': return archiveBlock(entry);
      case 'data': return dataBlock(entry);
      case 'slide': return entry.content ? `<div class="pv-note">${mdToHtml(entry.content)}</div>` : art(entry);
      default: return entry.thumb
        ? `<img class="pv-img" src="${esc(entry.thumb)}" alt="" data-lb-open>`
        : genericBlock(entry, d);
    }
  }

  function metaRows(entry) {
    const d = describe(entry.name);
    const m = entry.meta || {};
    const rows = [
      ['Format', `${d.label}${entry.ext ? ' · .' + entry.ext : ''}`],
      ['Size', fmtBytes(entry.size)],
      ['Modified', fmtDate(entry.modified, 'long')],
      ['Location', parentFolder(entry)],
    ];
    if (m.width && m.height) rows.splice(1, 0, ['Dimensions', `${m.width} × ${m.height}`]);
    if (m.duration) rows.push(['Duration', fmtDuration(m.duration)]);
    if (m.camera) rows.push(['Camera', m.camera]);
    if (m.lens) rows.push(['Lens', m.lens]);
    if (m.pages) rows.push(['Pages', String(m.pages)]);
    if (m.artist) rows.push(['Artist', m.artist]);
    if (m.album) rows.push(['Album', m.album]);
    if (m.family) rows.push(['Family', m.family]);
    if (m.language) rows.push(['Language', m.language]);
    if (m.rows) rows.push(['Rows', NS.util.fmtNum(m.rows)]);
    if (m.entries) rows.push(['Entries', NS.util.fmtNum(m.entries)]);
    if (m.codec) rows.push(['Codec', m.codec]);
    if (entry.created) rows.push(['Created', fmtDate(entry.created, 'long')]);
    const rc = NS.store && NS.store.state.runCounts && NS.store.state.runCounts[entry.path];
    if (rc && rc.count) rows.push(['Opened', `${rc.count}× · ${fmtDate(rc.last, 'relative')}`]);
    if (entry.starred) rows.push(['Starred', 'yes']);
    if (entry.pinned) rows.push(['Pinned', 'yes']);
    rows.push(['Path', entry.path || '—']);
    if (entry.source === 'native') rows.push(['Indexed', 'this machine']);
    return rows.map(([k, v]) => `<div class="pm${String(v).length > 26 ? ' wide' : ''}"><span>${esc(k)}</span><b title="${esc(String(v))}">${esc(String(v))}</b></div>`).join('');
  }

  /* ---------------------------- main renderer ----------------------------- */

  function render(entry, ctx = {}) {
    const container = ctx.container;
    if (!container) return;
    if (!entry) {
      container.innerHTML = `<div style="padding:40px;text-align:center;color:var(--faint);font-size:12px">Select a file to preview it.</div>`;
      return;
    }
    stopAudio();
    NS.player.unmountAll(container);
    const d = describe(entry.name);
    container._novaCtx = ctx;
    container.style.setProperty('--kc', d.color);
    // Queue first: the deck markup renders "Up next" from it.
    setQueue(ctx.queue, entry);
    container.innerHTML = mediaHTML(entry);
    wireMedia(container, entry);

    if (ctx.meta) ctx.meta.innerHTML = metaRows(entry);
    if (ctx.name) ctx.name.textContent = entry.name;
    if (ctx.path) {
      ctx.path.textContent = entry.path || entry.dir + '/' + entry.name;
      ctx.path.title = 'Click to copy path';
    }
    if (ctx.kind) {
      ctx.kind.style.setProperty('--kc', d.color);
      ctx.kind.innerHTML = `${icon(d.icon, { size: 12 })}<span>${esc(d.label)}</span>`;
    }
    if (ctx.note) {
      const note = describeNote(entry);
      ctx.note.className = 'pv-note';
      ctx.note.innerHTML = note || '';
      ctx.note.style.display = note ? '' : 'none';
    }
    if (ctx.tags) {
      ctx.tags.innerHTML = (entry.tags || []).map((t) => `<span class="pv-tag">${esc(t)}<button data-tag-remove="${esc(t)}" title="Remove tag">${icon('close', { size: 9 })}</button></span>`).join('')
        + `<button class="pv-tag add" data-tag-add>+ tag</button>`;
    }
    if (ctx.star) {
      ctx.star.classList.toggle('on', !!entry.starred);
      ctx.star.title = entry.starred ? 'Starred' : 'Star';
    }
  }

  function describeNote(entry) {
    const d = describe(entry.name);
    if (entry.content && d.kind === 'text') return '';
    if (!entry.url && !entry.content && (d.kind === 'video' || d.kind === 'design' || d.kind === 'archive')) {
      return `<span style="color:var(--faint)">This format needs the original file to preview. Open it to hand it to its native app.</span>`;
    }
    if (entry.source === 'native' && entry.size > 50 * 1024 * 1024 && d.kind === 'image') {
      return '<span style="color:var(--faint)">Large file — preview loaded on demand.</span>';
    }
    return '';
  }

  function wireMedia(container, entry) {
    const img = container.querySelector('[data-lb-open]');
    if (img) {
      img.addEventListener('click', () => openLightbox(entry));
      img.addEventListener('load', () => {
        if (img.naturalWidth && entry.meta) {
          entry.meta.width = img.naturalWidth;
          entry.meta.height = img.naturalHeight;
          const ctx = container._novaCtx;
          if (ctx && ctx.meta) ctx.meta.innerHTML = metaRows(entry);
        }
      }, { once: true });
    }
    const copyBtn = container.querySelector('[data-copy-code]');
    if (copyBtn) copyBtn.addEventListener('click', () => {
      NS.util.copyText(String(entry.content || '')).then((ok) =>
        NS.ui.toast(ok ? 'Copied to clipboard' : 'Clipboard unavailable', ok ? 'good' : 'warn', 'copy'));
    });
    const host = container.querySelector('[data-player]');
    if (host) {
      const wrap = host.closest('.pv-media-wrap') || container;
      NS.player.unmountAll(wrap);
      if (host.dataset.player === 'audio') {
        mountAudioInto(wrap, entry);
        return;
      }
      NS.player.mount(host, entry, {
        onOpen: () => openLightbox(entry),
        // The decoder knows the truth; repaint the metadata grid when it lands.
        onMeta: () => {
          const ctx = (wrap.closest('[data-pv-host]') || container)._novaCtx || container._novaCtx;
          if (ctx && ctx.meta) ctx.meta.innerHTML = metaRows(entry);
        },
      });
    }
  }

  /* The media engine owns playback now; this is kept as a no-op so older
     callers (closePreview, render) can keep requesting a stop safely. */
  function stopAudio() {}

  /* ---------------------------- lightbox ---------------------------------- */
  function openLightbox(entry, list) {
    const lb = document.getElementById('lightbox');
    if (!lb) return;
    const pool = (list && list.length ? list : [entry]).filter((e) => e.thumb || e.url || e.content);
    lightboxState = {
      list: pool.length ? pool : [entry],
      index: Math.max(0, pool.findIndex((e) => e.id === entry.id)),
      zoom: 1,
      entry,
    };
    if (lightboxState.index < 0) lightboxState.index = 0;
    const current = lightboxState.list[lightboxState.index] || entry;
    renderLightbox(current);
    lb.classList.remove('closing');
    lb.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function renderLightbox(entry) {
    const d = describe(entry.name);
    const stage = document.getElementById('lbStage');
    const title = document.getElementById('lbTitle');
    const strip = document.getElementById('lbStrip');
    const zoomEl = document.getElementById('lbZoom');
    if (!stage) return;
    lightboxState.entry = entry;
    lightboxState.zoom = 1;
    lightboxState.pan = { x: 0, y: 0 };
    if (zoomEl) zoomEl.textContent = '100%';
    if (title) title.innerHTML = `${esc(entry.name)}<small>${esc(d.label)} · ${fmtBytes(entry.size)}</small>`;
    // Zoom belongs to images only — it made no sense over a video transport.
    const zoomGroup = document.getElementById('lbZoomGroup');
    const isImage = d.kind === 'image' && !!(entry.url || entry.thumb);
    if (zoomGroup) zoomGroup.hidden = !isImage;
    lightboxState.canZoom = isImage;
    NS.player.unmountAll(stage);
    if (d.kind === 'image' && (entry.url || entry.thumb)) {
      stage.innerHTML = `<img src="${esc(entry.url || entry.thumb)}" alt="${esc(entry.name)}" id="lbImage">`;
    } else if (d.kind === 'video' && (entry.url || entry.thumb)) {
      stage.innerHTML = `<div class="lb-media">${NS.player.videoMarkup(entry, `lb-v-${entry.id}`, { compact: true })}</div>`;
      NS.player.mount(stage.querySelector('[data-player]'), entry);
    } else if (d.kind === 'audio' && entry.url) {
      stage.innerHTML = `<div class="lb-media"><div class="pv-media-wrap is-audio">${NS.player.audioMarkup(entry, `lb-a-${entry.id}`, {
        onPrev: () => { stepLightbox(-1); },
        onNext: () => { stepLightbox(1); },
      })}</div></div>`;
      const wrap = stage.querySelector('.pv-media-wrap');
      const st = NS.player.mount(stage.querySelector('[data-player]'), entry);
      // clicking a player's next/prev should also move the lightbox focus
      stage.querySelectorAll('[data-act="next"]').forEach((b) => b.addEventListener('click', () => stepLightbox(1)));
      stage.querySelectorAll('[data-act="prev"]').forEach((b) => b.addEventListener('click', () => stepLightbox(-1)));
      if (st && st.play) st.play();
    } else if (entry.content) {
      stage.innerHTML = `<div class="lb-text"><pre>${esc(String(entry.content).slice(0, MAX_TEXT))}</pre></div>`;
    } else {
      stage.innerHTML = `<div class="lb-text"><div style="display:flex;flex-direction:column;align-items:center;gap:14px;color:var(--muted);font-size:12px;padding:20px">${icon(d.icon, { size: 42 })}<b style="color:var(--text);font-size:14px">${esc(entry.name)}</b><span>No inline preview for this format — metadata only.</span></div></div>`;
    }
    if (strip) {
      strip.innerHTML = lightboxState.list.map((e, i) => {
        const dd = describe(e.name);
        const content = e.thumb ? `<img src="${esc(e.thumb)}" alt="">` : icon(dd.icon, { size: 16 });
        return `<button class="lb-thumb ${i === lightboxState.index ? 'active' : ''}" data-lb-index="${i}" title="${esc(e.name)}">${content}</button>`;
      }).join('');
      strip.querySelectorAll('[data-lb-index]').forEach((b) => {
        b.addEventListener('click', () => {
          lightboxState.index = Number(b.dataset.lbIndex);
          renderLightbox(lightboxState.list[lightboxState.index]);
        });
      });
    }
  }

  function stepLightbox(dir) {
    if (!lightboxState.list.length) return;
    lightboxState.index = (lightboxState.index + dir + lightboxState.list.length) % lightboxState.list.length;
    renderLightbox(lightboxState.list[lightboxState.index]);
  }

  function closeLightbox() {
    const lb = document.getElementById('lightbox');
    if (!lb || lb.hidden) return;
    const stage = document.getElementById('lbStage');
    if (stage) NS.player.unmountAll(stage);
    document.body.style.overflow = '';
    if (NS.ui.reducedMotion()) { lb.hidden = true; return; }
    lb.classList.add('closing');
    setTimeout(() => { lb.hidden = true; lb.classList.remove('closing'); }, 200);
  }

  let zoomBound = false;
  function bindLightbox() {
    if (zoomBound) return;
    zoomBound = true;
    const lb = document.getElementById('lightbox');
    const zoomEl = () => document.getElementById('lbZoom');
    const setZoom = (value) => {
      if (!lightboxState.canZoom) return; // videos and audio have no zoom
      lightboxState.zoom = NS.util.clamp(value, 0.25, 4);
      const img = document.getElementById('lbImage');
      if (img) {
        const pan = lightboxState.pan || { x: 0, y: 0 };
        if (lightboxState.zoom <= 1) { pan.x = 0; pan.y = 0; }
        img.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${lightboxState.zoom})`;
        img.style.cursor = lightboxState.zoom > 1 ? 'grab' : 'zoom-in';
      }
      const label = document.querySelector('#lbZoom');
      if (label) label.textContent = `${Math.round(lightboxState.zoom * 100)}%`;
    };
    const toggleFullscreen = () => {
      const lb = document.getElementById('lightbox');
      if (!lb) return;
      if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
      lb.requestFullscreen?.().catch(() => {
        // Fall back to an immersive class where the Fullscreen API is blocked.
        lb.classList.toggle('immersive');
        NS.toast?.(lb.classList.contains('immersive') ? 'Immersive mode' : 'Immersive mode off', 'info', 'expand');
      });
    };
    document.getElementById('lbFullscreen')?.addEventListener('click', toggleFullscreen);
    document.getElementById('lbZoomReset')?.addEventListener('click', () => setZoom(1));
    document.getElementById('lbPrev')?.addEventListener('click', () => stepLightbox(-1));
    document.getElementById('lbNext')?.addEventListener('click', () => stepLightbox(1));
    document.getElementById('lbZoomIn')?.addEventListener('click', () => setZoom(lightboxState.zoom * 1.25));
    document.getElementById('lbZoomOut')?.addEventListener('click', () => setZoom(lightboxState.zoom / 1.25));
    document.getElementById('lbClose')?.addEventListener('click', closeLightbox);
    document.getElementById('lbDownload')?.addEventListener('click', () => {
      const e = lightboxState.entry;
      if (!e) return;
      if (e.url) {
        const a = document.createElement('a');
        a.href = e.url; a.download = e.name;
        document.body.append(a); a.click(); a.remove();
        return;
      }
      if (e.content != null) {
        NS.util.downloadBlob(new Blob([String(e.content)], { type: 'text/plain' }), e.name.replace(/\.[^.]+$/, '') + '.txt');
        NS.toast?.('Saved extracted text', 'good');
        return;
      }
      NS.toast?.('No stored bytes to save for this file', 'warn');
    });
    lb?.addEventListener('click', (ev) => {
      if (ev.target === lb) closeLightbox();
    });
    const stage = document.getElementById('lbStage');
    let panDrag = null;
    stage?.addEventListener('pointerdown', (ev) => {
      const img = document.getElementById('lbImage');
      if (!img || ev.target !== img || lightboxState.zoom <= 1) return;
      panDrag = { x: ev.clientX, y: ev.clientY, pan: { ...(lightboxState.pan || { x: 0, y: 0 }) } };
      img.setPointerCapture?.(ev.pointerId);
      img.style.cursor = 'grabbing';
    });
    stage?.addEventListener('pointermove', (ev) => {
      if (!panDrag) return;
      lightboxState.pan = {
        x: panDrag.pan.x + (ev.clientX - panDrag.x),
        y: panDrag.pan.y + (ev.clientY - panDrag.y),
      };
      setZoom(lightboxState.zoom);
    });
    stage?.addEventListener('pointerup', () => { panDrag = null; });
    stage?.addEventListener('wheel', (ev) => {
      if (!lightboxState.canZoom) return;
      ev.preventDefault();
      setZoom(lightboxState.zoom * (ev.deltaY < 0 ? 1.12 : 0.89));
    }, { passive: false });
    stage?.addEventListener('dblclick', (ev) => {
      if (ev.target.id === 'lbImage') setZoom(lightboxState.zoom > 1 ? 1 : 2);
    });
    document.addEventListener('keydown', (ev) => {
      if (document.getElementById('lightbox')?.hidden !== false) return;
      if (ev.key === 'Escape') { ev.stopPropagation(); closeLightbox(); }
      if (ev.key === 'ArrowRight') stepLightbox(1);
      if (ev.key === 'ArrowLeft') stepLightbox(-1);
      if (ev.key === '+' || ev.key === '=') setZoom(lightboxState.zoom * 1.2);
      if (ev.key === '-' || ev.key === '_') setZoom(lightboxState.zoom / 1.2);
      if (ev.key === '0') setZoom(1);
    }, true);
  }

  NS.preview = {
    render, mediaHTML, mediaFor: (e) => describe(e.name), metaRows,
    refreshMeta: (entry) => {
      const meta = document.querySelector('#pvMeta');
      if (meta) meta.innerHTML = metaRows(entry);
      // The header follows too — a queue jump changes the track on screen.
      const name = document.querySelector('#pvName');
      if (name) name.textContent = entry.name;
      const path = document.querySelector('#pvPath');
      if (path) {
        path.textContent = entry.path || entry.dir + '/' + entry.name;
        path.title = 'Click to copy path';
      }
      const kind = document.querySelector('#pvKind');
      if (kind) {
        const d = describe(entry.name);
        kind.style.setProperty('--kc', d.color);
        kind.innerHTML = `${icon(d.icon, { size: 12 })}<span>${esc(d.label)}</span>`;
      }
      const star = document.querySelector('#pvStar');
      if (star) {
        star.classList.toggle('on', !!entry.starred);
        star.title = entry.starred ? 'Starred' : 'Star';
      }
    },
    openLightbox, closeLightbox, bindLightbox,
    highlightCode, mdToHtml, parseCSV, stopAudio,
    state: lightboxState,
  };
})();
