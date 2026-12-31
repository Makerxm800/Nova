/* =========================================================================
   NOVA SEARCH — app.js
   Application controller: views, search loop, results, preview panel,
   library, indexing bridges and keyboard map.
   ========================================================================= */
(function () {
  'use strict';
  const NS = window.Nova;
  const U = NS.util;
  const { $, $$, el, esc, debounce, throttle, fmtBytes, fmtNum, fmtDate, fmtTime, parentFolder, pathName, clamp } = U;
  const store = NS.store;
  const search = NS.search;
  const ui = NS.ui;
  const icon = NS.icon;
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const modKey = isMac ? '⌘' : 'Ctrl';

  /* Scope rail (kept) + Everything-class filter bar (same real filters). */
  const SCOPES = [
    { id: 'everything', label: 'Everything', icon: 'layers', kinds: null },
    { id: 'audio', label: 'Audio', icon: 'audio', kinds: ['audio'] },
    { id: 'video', label: 'Video', icon: 'video', kinds: ['video'] },
    { id: 'images', label: 'Pictures', icon: 'image', kinds: ['image'] },
    { id: 'docs', label: 'Documents', icon: 'doc', kinds: ['doc', 'pdf', 'sheet', 'slide', 'text'] },
    { id: 'execs', label: 'Executables', icon: 'bolt', kinds: ['exec'] },
    { id: 'folders', label: 'Folders', icon: 'folder', kinds: ['folder'] },
    { id: 'archives', label: 'Archives', icon: 'archive', kinds: ['archive'] },
    { id: 'code', label: 'Code', icon: 'code', kinds: ['code', 'data'] },
    { id: 'recent', label: 'Recent', icon: 'clock', kinds: null, recent: true },
    { id: 'models', label: 'Models', icon: 'cube', kinds: ['model'] },
    { id: 'disks', label: 'Disks', icon: 'drive', kinds: ['disk'] },
    { id: 'design', label: 'Design', icon: 'design', kinds: ['design', 'font'] },
  ];
  const FILTER_BAR = SCOPES.slice(0, 10);

  const SORTS = [
    { id: 'name', label: 'Name A → Z', icon: 'sort' },
    { id: 'nameDesc', label: 'Name Z → A', icon: 'sort' },
    { id: 'path', label: 'Path A → Z', icon: 'folder' },
    { id: 'pathDesc', label: 'Path Z → A', icon: 'folder' },
    { id: 'date', label: 'Newest first', icon: 'clock' },
    { id: 'dateAsc', label: 'Oldest first', icon: 'clock' },
    { id: 'size', label: 'Largest first', icon: 'gauge' },
    { id: 'sizeAsc', label: 'Smallest first', icon: 'gauge' },
    { id: 'kind', label: 'Format A → Z', icon: 'grid' },
    { id: 'kindDesc', label: 'Format Z → A', icon: 'grid' },
    { id: 'recent', label: 'Recently opened', icon: 'history' },
    { id: 'runCount', label: 'Most opened', icon: 'flame' },
  ];
  const COLUMN_SORTS = { name: ['name', 'nameDesc'], path: ['path', 'pathDesc'], kind: ['kind', 'kindDesc'], size: ['size', 'sizeAsc'], date: ['date', 'dateAsc'] };

  const state = {
    view: 'search',
    scope: 'everything',
    chipKind: null,
    dirFilter: '',
    layout: store.state.settings.layout || 'list',
    sort: 'date',
    filters: { sizes: new Set(), dates: new Set(), flags: new Set() },
    query: '',
    run: null,
    activeId: null,
    multi: new Set(),
    toggles: { regex: false, caseSensitive: false, wholeWord: false, matchPath: true, ...(store.state.settings.searchToggles || {}) },
    indexing: false,
    indexCount: 0,
    paused: !!(store.state.indexOptions && store.state.indexOptions.paused),
    watching: false,
    gridLimit: 240,
    lastTook: null,
    browserFiles: new Map(),
    fsRoots: new Map(),
    types: new Set(),
    activeIndex: -1,       // index into state.run.results (no O(n) find per key)
    rootCounts: {},        // per-chosen-path counts reported by the shell
    scanSession: false,    // a bootstrap-owned streamed scan is running
    scopeChoice: false,    // first-run: waiting for Scan all / Choose folders
  };

  /* Incremental index stats. Kind counts / total size / folder set / id map
     are maintained from ingest+watcher deltas — NEVER by scanning 500k
     entries per render (renderScopes+renderFilterBar+refreshMeta used to
     do 4+ full scans, ~0.5s on a whole-PC index, on every refresh). */
  const stats = {
    kindCounts: new Map(),
    totalSize: 0,
    folders: new Set(),
    byId: new Map(),
  };
  function recomputeStats() {
    stats.kindCounts = new Map();
    stats.totalSize = 0;
    stats.folders = new Set();
    stats.byId = new Map();
    for (const e of store.state.entries) {
      stats.kindCounts.set(e.kind, (stats.kindCounts.get(e.kind) || 0) + 1);
      stats.totalSize += e.size || 0;
      if (e.dir) stats.folders.add(e.dir);
      if (e.id) stats.byId.set(e.id, e);
    }
    state.types = new Set(stats.kindCounts.keys());
  }
  function applyStatsDelta(delta) {
    if (!delta) { recomputeStats(); return; }
    const bump = (kind, d) => {
      const next = (stats.kindCounts.get(kind) || 0) + d;
      if (next > 0) stats.kindCounts.set(kind, next);
      else stats.kindCounts.delete(kind);
    };
    for (const e of delta.addedEntries || []) {
      bump(e.kind, 1);
      stats.totalSize += e.size || 0;
      if (e.dir) stats.folders.add(e.dir);
      if (e.id) stats.byId.set(e.id, e);
    }
    for (const e of delta.removedEntries || []) {
      bump(e.kind, -1);
      stats.totalSize -= e.size || 0;
      if (e.id && stats.byId.get(e.id) === e) stats.byId.delete(e.id);
    }
    for (const u of delta.updatedEntries || []) {
      if (u.prevKind !== u.entry.kind) { bump(u.prevKind, -1); bump(u.entry.kind, 1); }
      stats.totalSize += (u.entry.size || 0) - (u.prevSize || 0);
      if (u.entry.dir) stats.folders.add(u.entry.dir);
      if (u.entry.id) stats.byId.set(u.entry.id, u.entry);
    }
    state.types = new Set(stats.kindCounts.keys());
  }
  /* Single funnel after entries change: bump cached summaries + stats. */
  function noteEntriesChanged(delta) {
    store.noteIndexChanged();
    applyStatsDelta(delta);
  }

  const refs = {};

  /* Mixing platform separators is common (Windows paths pasted on macOS),
     so treat both slash styles as safe. */
  function urlFor(p) {
    if (!p) return '';
    // Desktop: the Tauri asset protocol streams the file (range requests +
    // CORS headers). The old nova-preview:// scheme was an Electron leftover
    // that no shell registers, so it could never load in the Tauri app.
    if (window.nova && window.nova.assetUrl) {
      const asset = window.nova.assetUrl(p);
      if (asset) return asset;
    }
    const clean = String(p).replace(/^file:{2,4}[/\\]+/i, '').replace(/\\/g, '/');
    return `nova-preview://local/?path=${encodeURIComponent(clean)}`;
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Boot
     ═══════════════════════════════════════════════════════════════════════ */
  function boot() {
    ui.init();
    cacheRefs();
    applyTheme();
    applyDensity();
    bindChrome();
    bindField();
    bindScopes();
    bindViews();
    bindResults();
    bindPreview();
    bindIndexing();
    bindFilters();
    bindSort();
    bindLayout();
    bindLibrary();
    bindKeyboard();
    bindDrop();
    bindPalette();
    bindSearchChrome();
    bindStatusBar();
    bindIndexControls();
    NS.preview.bindLightbox();
    recomputeStats();
    bindScanScope();
    renderHero();
    renderHistory();
    renderScopes();
    renderFilterBar();
    syncToggles();
    refreshMeta();
    setView('search', { keepQuery: true });
    focusQuery();
    warmIndex();
    // Real machine, real index: persistent index first (desktop load_index /
    // browser IndexedDB), first-open all-drives scan only when truly empty.
    setTimeout(() => NS.bootstrap?.autoStart?.(), 250);
    maybeAutoCheckUpdates();
    bindScopeWheel();
    setTimeout(syncScopeFade, 300);
    document.fonts?.ready?.then(syncScopeFade).catch(() => {});

    window.addEventListener('resize', debounce(() => { updatePreviewVisibility(); syncScopeFade(); }, 120));
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
      if (store.state.settings.theme === 'system') applyTheme();
    });
    // Status text only changes while scanning; poll gently and never
    // while hidden. refreshIndexStatus itself skips unchanged DOM writes.
    setInterval(() => { if (!document.hidden) refreshIndexStatus(); }, 20000);
    console.info('%cNOVA SEARCH', 'font-weight:700;letter-spacing:.2em;color:#a78bfa', `v${NS.version} · local-first`);
  }

  function cacheRefs() {
    const ids = [
      'app', 'query', 'field', 'underField', 'btnClear',
      'scopes', 'indexState', 'indexCount', 'btnIndex', 'stageBody', 'hero', 'heroChips', 'formatStrip', 'heroStats',
      'results', 'resultsTitle', 'resultMeta', 'kindChips', 'activeFilters', 'list', 'emptyState', 'emptyArt',
      'emptyTitle', 'emptyText', 'emptyActions', 'selectionBar', 'selCount', 'resultScroll', 'listColumns',
      'library', 'rootGrid', 'folderGrid', 'folderCount', 'preview',
      'pvStar', 'pvMore', 'pvClose', 'pvOpen', 'pvReveal', 'pvCopy', 'tbIndex', 'tbMark', 'filterCount', 'sortLabel',
      'pvScroll', 'pvKind', 'pvName', 'pvPath', 'pvMeta', 'pvTags', 'pvNote', 'pvMedia',
      'btnFilters', 'btnSort', 'btnTheme', 'btnSettings', 'btnHelp', 'btnShortcuts', 'railHome', 'paletteInput',
      'paletteList', 'paletteOverlay', 'filterPop', 'sortPop', 'filterSize', 'filterDate', 'filterFlags', 'sortList',
      'btnIndex', 'storageSize', 'storageFill', 'storageText', 'settingsRoots', 'dropVeil', 'fileInput', 'folderInput',
      'filterBar', 'syntaxHint', 'statusBar', 'sbCount', 'sbRoots', 'sbScan', 'sbWatch', 'sbResults', 'btnPauseIndex', 'pauseLabel',
    ];
    ids.forEach((id) => { refs[id] = document.getElementById(id); });
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Theme, density, counts
     ═══════════════════════════════════════════════════════════════════════ */
  function applyTheme() {
    const root = document.documentElement;
    const s = store.state.settings;
    let theme = s.theme;
    if (theme === 'system') theme = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    root.dataset.theme = theme;
    root.dataset.accent = s.accent || 'violet';
    const btn = $('#btnTheme');
    if (btn) {
      btn.querySelector('.rub-ic').innerHTML = icon(theme === 'light' ? 'moon' : 'sun', { size: 18 });
      btn.querySelector('.rub-tip').textContent = theme === 'light' ? 'Dark theme' : 'Light theme';
    }
    refs.app.dataset.theme = theme;
  }

  function applyDensity() {
    const s = store.state.settings;
    document.documentElement.dataset.density = s.density;
    document.documentElement.dataset.motion = s.reducedMotion ? 'reduced' : 'full';
    document.documentElement.dataset.textsize = s.textSize || 'normal';
  }

  function refreshMeta() {
    const entries = store.state.entries;
    const kinds = stats.kindCounts;
    const roots = Object.values(store.state.roots).filter(Boolean);
    const label = roots.length ? `${fmtNum(entries.length)} indexed` : 'nothing indexed';
    const countEl = $('#indexCount');
    if (countEl) countEl.textContent = label;
    if (refs.tbIndex) refs.tbIndex.textContent = roots.length
      ? `${fmtNum(entries.length)} entries · ${roots.length} ${roots.length === 1 ? 'location' : 'locations'}`
      : 'no files indexed yet';
    if (refs.indexState) refs.indexState.querySelector('b').textContent = roots.length ? 'Indexed' : 'Not indexed';

    if (refs.heroStats) {
      const totalSize = stats.totalSize;
      const recent = (state.recentTook || []).slice(-9).sort((a, b) => a - b);
      const median = recent.length ? recent[Math.floor(recent.length / 2)] : null;
      const locations = stats.folders.size + roots.length;
      const statsRows = entries.length
        ? [
          { value: fmtNum(entries.length), unit: '', label: 'files indexed' },
          { value: String(kinds.size), unit: '', label: 'formats live' },
          { value: fmtNum(locations), unit: '', label: locations === 1 ? 'location' : 'locations' },
          { value: median != null ? String(Math.max(1, Math.round(median))) : '—', unit: 'ms', label: 'median query' },
        ]
        : [
          { value: '0', unit: '', label: 'files indexed' },
          { value: NS.bootstrap ? NS.bootstrap.capacity().label : 'Local', unit: '', label: 'ready to index', wide: true },
        ];
      refs.heroStats.innerHTML = statsRows.map((st) => `<div class="stat${st.wide ? ' wide' : ''}"><b>${st.value}${st.unit ? `<span class="unit">${st.unit}</span>` : ''}</b><span>${st.label}</span></div>`).join('');
      refs.heroStats.title = `${fmtBytes(totalSize)} tracked locally`;
    }

    if (refs.storageSize) {
      refs.storageSize.textContent = fmtBytes(stats.totalSize);
      const fill = entries.length ? clamp(Math.log10(entries.length + 1) / 6 * 100, 2, 100) : 0;
      refs.storageFill.style.width = fill + '%';
      refs.storageText.textContent = `${fmtNum(entries.length)} entries · metadata only, stored on this device.`;
    }
    renderScopes();
    renderFilterBar();
    refreshIndexStatus();
  }

  /* Status bar: indexed count, roots, last scan, watching/paused, results.
     Called from polls/progress often — skip every DOM write when the
     visible signature has not changed. */
  let lastStatusSig = '';
  function refreshIndexStatus() {
    const sig = [
      store.state.entries.length, state.indexing, state.indexCount, state.paused,
      state.watching, store.state.lastScan,
      Object.keys(store.state.roots || {}).length,
      store.state.settings.scanScope,
    ].join('|');
    if (sig === lastStatusSig) return;
    lastStatusSig = sig;
    const entries = store.state.entries.length;
    const roots = Object.values(store.state.roots || {}).filter(Boolean);
    if (refs.sbCount) {
      refs.sbCount.textContent = state.indexing
        ? `Indexing… ${fmtNum(Math.max(state.indexCount, entries))} files`
        : `${fmtNum(entries)} indexed`;
    }
    if (refs.sbRoots) refs.sbRoots.textContent = roots.length
      ? `${roots.length} root${roots.length === 1 ? '' : 's'}: ${roots.slice(0, 3).map((r) => r.name).join(', ')}${roots.length > 3 ? '…' : ''}`
      : 'no roots yet';
    if (refs.sbScan) refs.sbScan.textContent = store.state.lastScan
      ? `last scan ${fmtDate(store.state.lastScan, 'relative')}` : '';
    if (refs.sbWatch) {
      refs.sbWatch.textContent = state.paused ? 'indexing paused'
        : state.indexing ? 'scanning drives…'
        : window.nova?.isDesktop ? (state.watching ? 'watching for changes' : 'desktop index')
        : 'browser index';
    }
    if (refs.pauseLabel) refs.pauseLabel.textContent = state.paused ? 'Resume' : 'Pause';
    const pr = document.getElementById('pauseResumeLabel');
    if (pr) pr.textContent = state.paused ? 'Resume indexing' : 'Pause indexing';
    const line = document.getElementById('indexStatusLine');
    if (line) {
      line.textContent = state.indexing
        ? `Indexing… ${fmtNum(Math.max(state.indexCount, entries))} files so far — search works while it runs.`
        : `${fmtNum(entries)} entries · ${roots.length} root${roots.length === 1 ? '' : 's'}${store.state.lastScan ? ` · last scan ${fmtDate(store.state.lastScan, 'long')}` : ''}${state.paused ? ' · paused' : ''}`;
    }
    if (refs.indexState) {
      const b = refs.indexState.querySelector('b');
      if (b) b.textContent = state.indexing ? 'Indexing…' : state.paused ? 'Paused' : entries ? 'Indexed' : 'Not indexed';
      const c = document.getElementById('indexCount');
      if (c) c.textContent = state.indexing ? `${fmtNum(Math.max(state.indexCount, entries))} files` : `${fmtNum(entries)} files`;
    }
    if (refs.tbIndex) {
      refs.tbIndex.textContent = state.indexing
        ? `Indexing… ${fmtNum(Math.max(state.indexCount, entries))} files`
        : entries ? `${fmtNum(entries)} entries · ${roots.length} ${roots.length === 1 ? 'location' : 'locations'}`
        : 'no files indexed yet';
    }
  }

  function setIndexing(on, count) {
    state.indexing = !!on;
    if (count != null) state.indexCount = count;
    refreshIndexStatus();
  }

  let lastFilterBarSig = '';
  function renderFilterBar() {
    const wrap = refs.filterBar;
    if (!wrap) return;
    const sig = `${store.state.entries.length}|${state.scope}|${[...stats.kindCounts.values()].join(',')}`;
    if (sig === lastFilterBarSig) return;
    lastFilterBarSig = sig;
    wrap.innerHTML = FILTER_BAR.map((f) => {
      const count = f.recent
        ? Object.keys(store.state.runCounts || {}).length
        : f.kinds ? f.kinds.reduce((sum, k) => sum + (stats.kindCounts.get(k) || 0), 0)
        : store.state.entries.length;
      return `<button class="fbar-btn ${state.scope === f.id ? 'active' : ''}" data-filter-scope="${f.id}" role="tab" aria-selected="${state.scope === f.id}">
        ${icon(f.icon, { size: 13 })}<span>${esc(f.label)}</span><b>${fmtNum(count)}</b></button>`;
    }).join('');
  }

  let lastScopesSig = '';
  function renderScopes() {
    if (!refs.scopes) return;
    const sig = `${store.state.entries.length}|${state.scope}|${[...stats.kindCounts.values()].join(',')}`;
    if (sig === lastScopesSig) return;
    lastScopesSig = sig;
    const counts = new Map();
    for (const scope of SCOPES) {
      if (!scope.kinds) continue;
      counts.set(scope.id, scope.kinds.reduce((sum, k) => sum + (stats.kindCounts.get(k) || 0), 0));
    }
    refs.scopes.innerHTML = SCOPES.map((scope) => `
      <button class="scope ${state.scope === scope.id ? 'active' : ''}" data-scope="${scope.id}" title="${scope.label} — ${scope.kinds ? fmtNum(counts.get(scope.id) || 0) : fmtNum(store.state.entries.length)} files">
        <span data-icon="${scope.icon}"></span><span class="sc-label">${scope.label}</span>${scope.kinds ? `<b>${fmtNum(counts.get(scope.id) || 0)}</b>` : `<b>${fmtNum(store.state.entries.length)}</b>`}
      </button>`).join('');
    ui.paintIcons(refs.scopes);
    syncScopeFade();
  }

  function bindScopeWheel() {
    const rail = refs.scopes;
    if (!rail) return;
    rail.addEventListener('wheel', (ev) => {
      if (Math.abs(ev.deltaY) < Math.abs(ev.deltaX)) return;
      if (rail.scrollWidth - rail.clientWidth < 4) return;
      rail.scrollLeft += ev.deltaY;
      ev.preventDefault();
    }, { passive: false });
  }

  function syncScopeFade() {
    const rail = refs.scopes;
    if (!rail) return;
    const over = rail.scrollWidth - rail.clientWidth > 4;
    rail.classList.toggle('faded', over);
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Hero content
     ═══════════════════════════════════════════════════════════════════════ */
  function renderHero() {
    const cap = NS.bootstrap ? NS.bootstrap.capacity() : { engine: 'drop', indexed: store.state.entries.length, detail: '' };
    const empty = store.state.entries.length === 0;

    // Quick filters only make sense once there is something to filter.
    const chips = [
      { label: 'Photos', icon: 'image', kind: 'image' },
      { label: 'Music', icon: 'music', kind: 'audio' },
      { label: 'Videos', icon: 'video', kind: 'video' },
      { label: 'Documents', icon: 'doc', kinds: ['doc', 'pdf'] },
      { label: 'Big files', icon: 'gauge', size: 'huge' },
      { label: 'This week', icon: 'clock', date: 'week' },
    ];
    refs.heroChips.hidden = empty;
    refs.heroChips.innerHTML = chips.map((chip, i) => {
      const data = [
        chip.kind ? `data-hero-kind="${chip.kind}"` : '',
        chip.kinds ? `data-hero-kinds="${chip.kinds.join(',')}"` : '',
        chip.size ? `data-hero-size="${chip.size}"` : '',
        chip.date ? `data-hero-date="${chip.date}"` : '',
      ].filter(Boolean).join(' ');
      return `<button class="hero-chip" data-hero ${data} style="animation-delay:${i * 45}ms">
        <span data-icon="${chip.icon}"></span>${esc(chip.label)}
      </button>`;
    }).join('');
    ui.paintIcons(refs.heroChips);

    // The format strip doubles as the "what does it understand" answer.
    const formats = [
      ['image', 'Images'], ['video', 'Video'], ['audio', 'Audio'], ['pdf', 'PDF'], ['doc', 'Docs'],
      ['sheet', 'Sheets'], ['code', 'Code'], ['archive', 'Archives'], ['model', 'Models'],
      ['disk', 'Disks'], ['font', 'Fonts'], ['data', 'Datasets'],
    ];
    refs.formatStrip.innerHTML = formats.map(([kind, label], i) => {
      const def = NS.kinds[kind];
      return `<button class="fmt" data-fmt="${kind}" style="--fc:${def.color};animation-delay:${i * 30}ms"><i></i>${esc(label)}</button>`;
    }).join('');

    renderHeroCta(empty, cap);
  }

  /* The hero's primary action. First run (nothing indexed, scope never
     chosen) shows the explicit choice — Scan all drives OR Choose folders —
     and nothing scans until Haidar picks. After that the CTA reflects the
     chosen scope. Browser mode honestly cannot scan a whole PC. */
  function renderHeroCta(empty, cap) {
    let host = $('#heroCta');
    if (!host) {
      host = el('div', { class: 'hero-cta', id: 'heroCta' });
      const anchor = refs.formatStrip || refs.heroChips;
      anchor.parentNode.insertBefore(host, anchor.nextSibling);
    }
    const isDesktop = cap.engine === 'desktop';
    const scope = store.state.settings.scanScope;
    const paths = store.state.settings.scanPaths || [];
    if (empty && !scope && state.scopeChoice) {
      host.className = 'hero-cta scope-choice';
      host.innerHTML = `
        <p class="scope-choice-title">What should Nova index?</p>
        <div class="scope-choice-cards">
          <button class="scope-card" data-cta="choose-all" ${isDesktop ? '' : 'disabled title="A browser cannot scan a whole PC — use the Nova desktop app for all drives"'}>
            <span class="scope-card-ic" data-icon="drive"></span>
            <b>Scan all drives</b>
            <small>${isDesktop ? 'Every fixed drive on this PC. Best coverage; on a huge PC the first scan takes a while.' : 'Needs the Nova desktop app — a browser cannot read whole drives.'}</small>
          </button>
          <button class="scope-card" data-cta="choose-folders">
            <span class="scope-card-ic" data-icon="folderPlus"></span>
            <b>Choose folders</b>
            <small>Only the folders you pick. Faster and lighter — you can add more any time in Settings.</small>
          </button>
        </div>
        <p class="cta-hint">Nothing is uploaded. You can change this later in Settings.</p>`;
    } else if (empty && !scope) {
      // Scope not resolved yet (persistent index still loading): never
      // flash the first-run choice at an existing user.
      host.className = 'hero-cta quiet';
      host.innerHTML = `<span class="cta-count">Loading your index…</span>`;
    } else if (empty && scope === 'folders') {
      host.className = 'hero-cta';
      host.innerHTML = `
        <button class="cta-primary" data-cta="scan-folders">
          <span data-icon="folderPlus"></span>
          ${paths.length ? `Index ${paths.length} chosen folder${paths.length === 1 ? '' : 's'}` : 'Choose folders to index'}
        </button>
        <button class="cta-ghost" data-cta="import"><span data-icon="download"></span>Add files</button>
        <p class="cta-hint">Nova indexes only the folders you chose. Nothing is uploaded.</p>`;
    } else if (empty) {
      host.className = 'hero-cta';
      host.innerHTML = `
        <button class="cta-primary" data-cta="${isDesktop ? 'scan-pc' : 'index'}">
          <span data-icon="${isDesktop ? 'drive' : 'folderPlus'}"></span>
          ${isDesktop ? 'Index this PC' : 'Index a folder'}
        </button>
        <button class="cta-ghost" data-cta="import"><span data-icon="download"></span>Add files</button>
        <p class="cta-hint">${isDesktop
          ? 'Nova walks every drive on this machine. Nothing is uploaded.'
          : 'Or drop a folder anywhere on this window. Nothing is uploaded.'}</p>`;
    } else {
      host.className = 'hero-cta quiet';
      host.innerHTML = `
        <button class="cta-ghost" data-cta="index"><span data-icon="plus"></span>Index another folder</button>
        <span class="cta-count">${fmtNum(cap.indexed)} files · ${cap.roots || 1} location${(cap.roots || 1) === 1 ? '' : 's'}${scope === 'folders' ? ' · chosen folders only' : ''}</span>`;
    }
    ui.paintIcons(host);
    host.querySelectorAll('[data-cta]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.cta;
        if (act === 'index') indexFolders();
        else if (act === 'scan-pc') NS.bootstrap.scanThisPc();
        else if (act === 'choose-all') applyScanScope('all');
        else if (act === 'choose-folders') chooseScanFolders({ firstRun: true });
        else if (act === 'scan-folders') {
          if (paths.length && window.nova?.isDesktop) NS.bootstrap.scanPaths(paths);
          else chooseScanFolders();
        }
        else if (act === 'import') refs.fileInput.click();
      });
    });
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Search field
     ═══════════════════════════════════════════════════════════════════════ */
  function bindField() {
    const input = refs.query;
    input.addEventListener('focus', () => {
      refs.field.classList.add('focus');
      if (state.view !== 'search') setView('search', { keepQuery: true });
    });
    input.addEventListener('blur', () => setTimeout(() => {
      refs.field.classList.remove('focus');
    }, 140));
    input.addEventListener('input', () => {
      state.query = input.value;
      refs.field.classList.toggle('typing', true);
      clearTimeout(bindField._t);
      bindField._t = setTimeout(() => refs.field.classList.remove('typing'), 320);
      refs.btnClear.hidden = !input.value;
      if (state.view === 'library') setView('search', { keepQuery: true, silent: true });
      scheduleSearch();
    });
    input.addEventListener('keydown', onQueryKeydown);

    refs.btnClear.addEventListener('click', () => {
      input.value = '';
      state.query = '';
      state.chipKind = null;
      refs.btnClear.hidden = true;
      runSearch();
      input.focus();
    });

    refs.btnIndex.addEventListener('click', indexFolders);
    $('#railHome').addEventListener('click', () => {
      input.value = '';
      state.query = '';
      state.chipKind = null;
      refs.btnClear.hidden = true;
      setView('search', { keepQuery: true, silent: true });
      runSearch();
    });
  }

  /* Typing never janks: debounce ~75ms and only the LATEST query ever
     runs/renders (cancellation token in createLatestRunner). A full-index
     scan per keystroke was the core lag on a whole-PC index. */
  const searchRunner = search.createLatestRunner({
    delay: 75,
    execute: (_value, isCurrent) => runSearch({ isCurrent }),
  });
  function scheduleSearch() { searchRunner.schedule(state.query); }

  function onQueryKeydown(ev) {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      ev.stopPropagation();
      moveActive(1);
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      ev.stopPropagation();
      moveActive(-1);
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      searchRunner.cancel();
      runSearch({ commit: true });
      const entry = entryById(state.activeId) || (state.run && state.run.results[0] && state.run.results[0].entry);
      if (entry) {
        state.activeId = entry.id;
        paintActive();
        if (ev.metaKey || ev.ctrlKey) openPreview(entry);
        else openEntry(entry);
      }
      return;
    }
    if (ev.key === 'Escape') {
      if (refs.query.value) {
        refs.query.value = '';
        state.query = '';
        refs.btnClear.hidden = true;
        runSearch();
      } else refs.query.blur();
    }
  }

  function highlightText(text, q) {
    const folded = search.normalize(text);
    const needle = search.normalize(q);
    const at = folded.indexOf(needle);
    if (!needle || at === -1) return esc(text);
    const raw = text.slice(at, at + needle.length);
    return esc(text.slice(0, at)) + `<mark>${esc(raw)}</mark>` + esc(text.slice(at + needle.length));
  }

  function applyQuery(q) {
    refs.query.value = q;
    state.query = q;
    refs.btnClear.hidden = !q;
    refs.query.focus();
    runSearch();
  }

  function focusQuery() {
    setTimeout(() => refs.query.focus(), 60);
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Effective query + run
     ═══════════════════════════════════════════════════════════════════════ */
  function scopeKinds() {
    const scope = SCOPES.find((s) => s.id === state.scope);
    return scope && scope.kinds ? scope.kinds : null;
  }

  /* chipKind is a single format (format strip) or a list (hero chip).
     Always returns a list so callers can test membership unguarded. */
  function chipKinds() {
    if (!state.chipKind) return [];
    return Array.isArray(state.chipKind) ? state.chipKind : [state.chipKind];
  }

  function chipKindLabel() {
    return (chipKinds() || []).map((k) => NS.kinds[k]?.label || k).join(' + ');
  }

  /* UI filter state → the structured filter object search.run() expects.
     Nothing here is typed by the user; it is all built from chips/popovers. */
  function buildFilters() {
    const f = { sizes: [], flags: [], dirs: [] };
    state.filters.sizes.forEach((s) => {
      const preset = search.SIZE_PRESETS[s];
      if (preset) f.sizes.push(...preset);
    });
    state.filters.flags.forEach((fl) => f.flags.push(fl));
    if (state.dirFilter) f.dirs.push(search.normalize(state.dirFilter));
    const d = [...state.filters.dates][0];
    if (d) {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if (d === 'today') f.after = start.getTime();
      else if (d === 'week') { start.setDate(start.getDate() - start.getDay()); f.after = start.getTime(); }
      else if (d === 'month') { start.setDate(1); f.after = start.getTime(); }
      else if (d === 'year') { start.setMonth(0, 1); f.after = start.getTime(); }
    }
    return f;
  }

  function runSearch(opts = {}) {
    const entries = entriesForView();
    const scope = SCOPES.find((x) => x.id === state.scope);
    const hasQuery = !!state.query.trim();
    const showResults = hasQuery || state.scope !== 'everything' || state.chipKind || state.dirFilter || state.filters.sizes.size || state.filters.dates.size || state.filters.flags.size;
    const run = search.run(entries, state.query, {
      sort: scope && scope.recent && state.sort === 'date' ? 'recent' : state.sort,
      showHidden: store.state.settings.showHidden,
      kindsAny: chipKinds(),
      scopeKinds: scopeKinds(),
      filters: buildFilters(),
      regex: state.toggles.regex,
      caseSensitive: state.toggles.caseSensitive,
      wholeWord: state.toggles.wholeWord,
      matchPath: state.toggles.matchPath,
      runCounts: store.state.runCounts,
      recentOnly: !!(scope && scope.recent),
      // Hero shows no result list: materialise only the top few (Enter /
      // palette still work) instead of sorting the whole index per keystroke.
      // Counts/facets/totalSize still cover every match.
      limit: showResults ? undefined : 64,
      shouldContinue: opts.isCurrent,
    });
    if (run.cancelled) return run;
    renderSyntaxHint(run);
    state.run = run;
    state.lastTook = run.took;
    if (run.took != null && run.total > 0) {
      state.recentTook = (state.recentTook || []).concat(run.took).slice(-30);
    }
    // Keep the active row stable across refreshes without an O(results)
    // scan on every render: resolve once here, then track by index.
    state.activeIndex = state.activeId
      ? run.results.findIndex((r) => r.entry.id === state.activeId)
      : -1;
    if (state.activeIndex === -1 && run.results.length) {
      state.activeIndex = 0;
      state.activeId = run.results[0].entry.id;
    }
    if (state.view === 'search') {
      refs.app.dataset.mode = showResults ? 'results' : 'hero';
      refs.hero.hidden = showResults;
      if (!showResults) renderHistory();
      refs.results.hidden = !showResults;
      if (showResults) { renderResults(run); renderUnderField(run); }
      else renderUnderField(run, { hero: true });
    } else {
      renderUnderField(run);
    }
    if (opts.commit && store.state.settings.rememberHistory) {
      store.logSearch({ query: refs.query.value.trim(), scope: state.scope, count: run.total });
      renderHistory();
    }
    refreshMetaLite();
    if (refs.sbResults) {
      refs.sbResults.textContent = `${fmtNum(run.total)} result${run.total === 1 ? '' : 's'} in ${fmtTime(run.took)}`;
    }
    if (refs.hero && !refs.hero.hidden && refs.heroStats) {
      const ms = state.lastTook != null ? Math.max(1, Math.round(state.lastTook)) : '—';
      const median = refs.heroStats.querySelectorAll('.stat b')[3];
      if (median) median.innerHTML = `${ms}<span class="unit">ms</span>`;
    }
    return run;
  }

  /* Pre-fold the corpus while the UI is idle so the first keystroke is instant. */
  function warmIndex() {
    const entries = store.state.entries;
    if (!entries || entries.length < 400) return;
    // Let the render settle first: warming is never allowed to compete with
    // the frame the user is looking at.
    const kick = () => { try { NS.search.warm(entries); } catch {} };
    if (window.requestIdleCallback) window.requestIdleCallback(kick, { timeout: 1800 });
    else setTimeout(kick, 700);
  }

  function refreshMetaLite() {
    if (!refs.resultMeta || !state.run) return;
    // totalSize is computed in the search pass itself — no second reduce
    // over up to 500k results on every keystroke.
    refs.resultMeta.innerHTML = `<b>${fmtNum(state.run.total)}</b> ${state.run.total === 1 ? 'match' : 'matches'} · ${fmtBytes(state.run.totalSize || 0)} · <b>${fmtTime(state.run.took)}</b> · scanned ${fmtNum(state.run.scanned)}`;
  }

  function entriesForView() {
    return store.state.entries;
  }

  function renderUnderField(run, opts = {}) {
    const wrap = refs.underField;
    if (opts.hero) {
      wrap.innerHTML = `
        <span class="uf-item">${icon('lock', { size: 13 })}On-device only</span><span class="uf-sep"></span>
        <span class="uf-item">${icon('bolt', { size: 13 })}<b>${fmtNum(store.state.entries.length)}</b> entries warm in memory</span><span class="uf-sep"></span>
        <span class="uf-item">${icon('gauge', { size: 13 })}<b>${state.lastTook != null ? Math.max(1, Math.round(state.lastTook)) : '—'} ms</b> last query</span>`;
      return;
    }
    wrap.innerHTML = `
      <span class="uf-item">${icon('search', { size: 13 })}<b>${fmtNum(run.total)}</b> ${run.total === 1 ? 'result' : 'results'} in <b>${fmtTime(run.took)}</b></span>
      <span class="uf-sep"></span>
      <span class="uf-item">${icon('layers', { size: 13 })}scanned <b>${fmtNum(run.scanned)}</b> entries</span>
      ${state.chipKind ? `<span class="uf-sep"></span><span class="uf-item">${icon('filter', { size: 13 })}<span class="uf-filter">${esc(chipKindLabel())}</span></span>` : ''}`;
  }

  function renderSyntaxHint(run) {
    const hint = refs.syntaxHint;
    if (!hint) return;
    const errors = (run && run.errors) || [];
    if (!errors.length) { hint.hidden = true; hint.textContent = ''; return; }
    hint.hidden = false;
    hint.innerHTML = `${icon('info', { size: 12 })}<span>${esc(errors[0])}</span>`;
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Results rendering
     ═══════════════════════════════════════════════════════════════════════ */
  function nameHTML(entry, indices) {
    const name = entry.name;
    const dot = name.lastIndexOf('.');
    const hasExt = dot > 0 && dot > name.length - 9 && dot < name.length - 1;
    const stem = hasExt ? name.slice(0, dot) : name;
    const ext = hasExt ? name.slice(dot) : '';
    const idx = indices || [];
    const stemIdx = idx.filter((i) => i < stem.length);
    const extIdx = idx.filter((i) => i >= stem.length).map((i) => i - stem.length);
    return `${search.highlight(stem, stemIdx)}${ext ? `<span class="ext">${search.highlight(ext, extIdx)}</span>` : ''}`;
  }

  const fileIconCache = new Map();
  function thumbHTML(entry, def) {
    if (entry.thumb) return `<img src="${esc(entry.thumb)}" alt="" loading="lazy" decoding="async">`;
    if (entry.iconUrl) return `<img class="file-icon" src="${esc(entry.iconUrl)}" alt="" loading="lazy" decoding="async">`;
    // Real OS icon when the desktop shell provides one (async, cached by ext);
    // until then Nova's per-type icon — never a letter tile.
    if (window.nova?.fileIcon && entry.source === 'native' && entry.path) {
      const key = entry.ext || entry.kind;
      if (!fileIconCache.has(key)) {
        fileIconCache.set(key, null);
        window.nova.fileIcon(entry.path).then((url) => {
          if (!url) return;
          fileIconCache.set(key, url);
          document.querySelectorAll(`.row[data-ext-key="${CSS.escape(key)}"] .thumb`).forEach((t) => {
            t.innerHTML = `<img class="file-icon" src="${esc(url)}" alt="">`;
          });
        }).catch(() => {});
      } else if (fileIconCache.get(key)) {
        return `<img class="file-icon" src="${esc(fileIconCache.get(key))}" alt="" loading="lazy" decoding="async">`;
      }
    }
    return icon(def.icon, { size: 20 });
  }

  /* The location column carries the real directory, not just the leaf folder:
     the leaf alone repeats on almost every row, so it says very little. */
  function locPath(entry) {
    return entry.dir || U.pathDir(entry.path || '') || entry.root || entry.rootPath || '';
  }

  /* Long paths are trimmed from the left, keeping the deepest segments — the
     part that actually tells two similar files apart. The budget matches the
     210px location column, so the label fits without a second ellipsis. */
  function locLabel(entry) {
    const dir = locPath(entry);
    if (!dir || dir.length <= 28) return dir || parentFolder(entry);
    const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
    const parts = dir.split(/[\\/]+/).filter(Boolean);
    let out = parts[parts.length - 1] || dir;
    for (let i = parts.length - 2; i >= 0; i--) {
      const next = parts[i] + sep + out;
      if (next.length > 26) break;
      out = next;
    }
    return `…${sep}${out}`;
  }

  function rowHTML(item, index, view) {
    const entry = item.entry;
    const def = NS.kindOf(entry);
    const delay = Math.min(index, 14) * 22;
    const starred = entry.starred;
    const pinned = entry.pinned || store.state.pins.includes(entry.id);
    const tags = (entry.tags || []).slice(0, 3);
    const today = entry.modified && new Date(entry.modified).toDateString() === new Date().toDateString();
    const badge = entry.badge ? `<span class="r-badge" style="--bc:${badgeColor(entry.badge.tone)}">${esc(entry.badge.text)}</span>` : '';
    const subTags = tags.map((t) => `<span class="r-tag">#${esc(t)}</span>`).join('');
    const gmeta = `${esc(def.label)} · ${fmtBytes(entry.size)} · ${fmtDate(entry.modified)}`;
    const rc = store.state.runCounts[entry.path];
    const runBadge = rc && rc.count ? `<span class="r-runs" title="Opened ${rc.count} time${rc.count === 1 ? '' : 's'}">${icon('flame', { size: 10 })}${rc.count}</span>` : '';
    return `<article class="row" data-id="${esc(entry.id)}" data-index="${index}" data-ext-key="${esc(entry.ext || entry.kind)}" tabindex="-1" style="--kc:${def.color};animation-delay:${Math.min(delay, 180)}ms">
      <div class="r-main">
        <div class="thumb">${thumbHTML(entry, def)}</div>
        <div class="r-text">
          <div class="r-name">${nameHTML(entry, item.indices)}${pinned ? `<span class="flag" title="Pinned">${icon('pin', { size: 12 })}</span>` : ''}${starred ? `<span class="flag star" title="Starred">${icon('star', { size: 12 })}</span>` : ''}</div>
          <div class="r-sub">${badge}${runBadge}${subTags || `<span class="r-gmeta">${gmeta}</span>`}</div>
        </div>
      </div>
      <div class="r-loc" title="${esc(locPath(entry))}">${icon('folder', { size: 12 })}<span>${esc(locLabel(entry))}</span></div>
      <div class="r-kind-cell"><span class="pill" style="--kc:${def.color}">${icon(def.icon, { size: 10 })}${esc(def.label)}</span></div>
      <div class="r-size">${fmtBytes(entry.size)}</div>
      <div class="r-date ${today ? 'today' : ''}">${fmtDate(entry.modified)}</div>
      <div class="r-actions">
        <button class="mini-btn ${starred ? 'on' : ''}" data-act="star" title="Star (S)">${icon('star', { size: 14 })}</button>
        <button class="mini-btn" data-act="more" title="More">${icon('more', { size: 14 })}</button>
      </div>
    </article>`;
  }

  function flagHTML(entry) {
    const pinned = entry.pinned || store.state.pins.includes(entry.id);
    return (pinned ? `<span class="flag" title="Pinned">${icon('pin', { size: 12 })}</span>` : '')
      + (entry.starred ? `<span class="flag star" title="Starred">${icon('star', { size: 12 })}</span>` : '');
  }

  function badgeColor(tone) {
    return { violet: '#a78bfa', cyan: '#22d3ee', green: '#34d399', amber: '#fbbf24', rose: '#fb7185' }[tone] || '#a78bfa';
  }

  /* Virtualized results: every match exists in state.run.results (no cap);
     only the visible window of rows is in the DOM, so 100k+ rows scroll at
     60fps. Grid windows by pages as you scroll. */
  const rowHeight = () => (store.state.settings.density === 'compact' ? 50 : 59);
  let virtualRun = null;
  let scrollRaf = false;

  function renderResults(run, opts = {}) {
    const list = refs.list;
    virtualRun = run;
    list.dataset.layout = state.layout;
    refs.listColumns.style.display = state.layout === 'grid' ? 'none' : '';
    viewTitle(run);
    renderKindChips(run);
    renderActiveFilters();

    if (!run.results.length) {
      list.innerHTML = '';
      list.classList.remove('virtual');
      list.style.height = '';
      renderEmpty(run);
      refs.emptyState.hidden = false;
      refs.list.hidden = false;
      paintActive();
      updateSelectionBar();
      return;
    }
    refs.emptyState.hidden = true;
    list.hidden = false;
    if (!opts.keepScroll && refs.resultScroll) refs.resultScroll.scrollTop = 0;

    if (state.layout === 'grid') {
      list.classList.remove('virtual');
      list.style.height = '';
      const items = run.results.slice(0, state.gridLimit);
      list.innerHTML = items.map((item, i) => rowHTML(item, i, state.view)).join('')
        + (run.results.length > items.length
          ? `<button class="load-more" id="loadMore">Show more · ${fmtNum(run.results.length - items.length)} remaining</button>` : '');
      const more = document.getElementById('loadMore');
      if (more) more.addEventListener('click', () => { state.gridLimit += 240; renderResults(run, { keepScroll: true }); });
    } else {
      renderVirtualWindow();
    }
    paintActive();
    updateSelectionBar();
  }

  function renderVirtualWindow() {
    const run = virtualRun;
    const list = refs.list;
    if (!run || !list || state.layout !== 'list') return;
    const scroller = refs.resultScroll;
    const win = search.virtualWindow({
      scrollTop: scroller ? scroller.scrollTop : 0,
      viewportHeight: scroller ? scroller.clientHeight : 600,
      rowHeight: rowHeight(),
      count: run.results.length,
      overscan: 10,
    });
    list.classList.add('virtual');
    list.style.height = `${win.totalHeight}px`;
    let html = '';
    for (let i = win.start; i < win.end; i++) {
      const row = rowHTML(run.results[i], i, state.view);
      html += row.replace('style="', `style="transform:translateY(${i * win.rowHeight}px);`);
    }
    list.innerHTML = html;
    paintActive();
  }

  function bindVirtualScroll() {
    const scroller = refs.resultScroll;
    if (!scroller || scroller._novaVirtual) return;
    scroller._novaVirtual = true;
    scroller.addEventListener('scroll', () => {
      if (state.layout === 'grid') {
        if (virtualRun && scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 600
          && state.gridLimit < virtualRun.results.length) {
          state.gridLimit += 240;
          renderResults(virtualRun, { keepScroll: true });
        }
        return;
      }
      if (scrollRaf) return;
      scrollRaf = true;
      requestAnimationFrame(() => { scrollRaf = false; renderVirtualWindow(); });
    }, { passive: true });
  }

  function viewTitle(run) {
    let title = 'Results';
    if (state.view === 'search') {
      if (state.chipKind) {
        const list = chipKinds();
        title = list.length > 1
          ? list.map((k) => NS.kinds[k]?.plural || k).join(' + ')
          : NS.kinds[list[0]]?.plural || 'Results';
      }
      else if (!state.query && state.scope !== 'everything') title = SCOPES.find((s) => s.id === state.scope)?.label || 'Results';
      else if (!state.query) title = 'All files';
    }
    refs.resultsTitle.textContent = title;
  }

  function renderKindChips(run) {
    const wrap = refs.kindChips;
    if (!run.facets.length) { wrap.innerHTML = ''; return; }
    const facets = run.facets.slice(0, 9);
    wrap.innerHTML = facets.map((f, i) => `
      <button class="kind-chip ${chipKinds().includes(f.kind) ? 'on' : ''}" data-chip="${f.kind}" style="--kc:${f.color};animation-delay:${i * 25}ms" title="Filter to ${esc(f.plural)}">
        ${icon(f.icon, { size: 13 })}<span>${esc(f.plural)}</span><span class="kc-count">${fmtNum(f.count)}</span>
      </button>`).join('') + (state.chipKind ? `<button class="kind-chip" data-chip="" style="--kc:var(--faint)">${icon('close', { size: 12 })}<span>Clear format</span></button>` : '');
    wrap.querySelectorAll('[data-chip]').forEach((btn) => btn.addEventListener('click', () => {
      const kind = btn.dataset.chip;
      const active = chipKinds();
      state.chipKind = !kind || (active.length === 1 && active[0] === kind) ? null : kind;
      state.gridLimit = 240;
      runSearch();
    }));
  }

  function filterLabels() {
    const out = [];
    if (state.chipKind) out.push({ key: `kind`, label: `Format: ${chipKindLabel()}`, clear: () => { state.chipKind = null; } });
    if (state.dirFilter) out.push({ key: 'dir', label: `In: ${state.dirFilter}`, clear: () => { state.dirFilter = ''; } });
    state.filters.sizes.forEach((s) => out.push({
      key: `size-${s}`, label: { tiny: 'Under 100 KB', small: '100 KB – 10 MB', big: '10 – 500 MB', huge: 'Over 500 MB' }[s],
      clear: () => state.filters.sizes.delete(s),
    }));
    const dateLabels = { today: 'Modified today', week: 'This week', month: 'This month', year: 'This year', day: 'Modified today' };
    state.filters.dates.forEach((d) => out.push({
      key: `date-${d}`, label: dateLabels[d] || `After ${d}`,
      clear: () => state.filters.dates.delete(d),
    }));
    const flagLabels = { starred: 'Starred', pinned: 'Pinned', thumb: 'Has artwork' };
    state.filters.flags.forEach((f) => out.push({
      key: `flag-${f}`, label: flagLabels[f] || f,
      clear: () => state.filters.flags.delete(f),
    }));
    return out;
  }

  function renderActiveFilters() {
    const labels = filterLabels();
    const wrap = refs.activeFilters;
    const count = (state.chipKind ? 1 : 0) + (state.dirFilter ? 1 : 0) + state.filters.sizes.size + state.filters.dates.size + state.filters.flags.size;
    if (refs.filterCount) {
      refs.filterCount.hidden = count === 0;
      refs.filterCount.textContent = String(count);
    }
    refs.btnFilters.classList.toggle('on', count > 0);
    if (!labels.length) { wrap.hidden = true; wrap.innerHTML = ''; return; }
    wrap.hidden = false;
    wrap.innerHTML = labels.map((l) => `<span class="af">${esc(l.label)}<button data-af="${esc(l.key)}" aria-label="Remove filter">${icon('close', { size: 9 })}</button></span>`).join('')
      + `<button class="af-clear" id="afClear">Clear all</button>`;
    wrap.querySelectorAll('[data-af]').forEach((btn) => btn.addEventListener('click', () => {
      const found = labels.find((l) => l.key === btn.dataset.af);
      if (found) { found.clear(); state.gridLimit = 240; runSearch(); }
    }));
    document.getElementById('afClear')?.addEventListener('click', () => {
      state.chipKind = null;
      state.dirFilter = '';
      state.filters.sizes.clear();
      state.filters.dates.clear();
      state.filters.flags.clear();
      syncFilterPopover();
      runSearch();
    });
  }

  function renderEmpty(run) {
    const q = state.query;

    // Nothing indexed at all is a different situation from "no match":
    // it needs a first action, not a search tip.
    if (!store.state.entries.length) {
      const cap = NS.bootstrap ? NS.bootstrap.capacity() : { engine: 'drop' };
      const desktop = cap.engine === 'desktop';
      refs.emptyArt.innerHTML = ui.emptyArt('search');
      refs.emptyTitle.textContent = 'Nothing indexed yet';
      const scope = store.state.settings.scanScope;
      refs.emptyText.textContent = !scope
        ? 'Choose what Nova indexes: all drives, or only folders you pick. Names and metadata only, nothing uploaded.'
        : scope === 'folders'
          ? 'Nova indexes only your chosen folders. Add one to start searching it.'
          : desktop
            ? 'Nova indexes every drive on this machine in the background — every file, no cap, names and metadata only, nothing uploaded. Search works while it runs.'
            : 'Choose a folder to search. Nova reads names, dates and sizes in place and can play any media inside it.';
      refs.emptyActions.innerHTML = `
        <button class="ghost-btn primary" data-empty-scan>${icon(scope === 'all' && desktop ? 'drive' : 'folderPlus', { size: 14 })}${!scope ? 'Choose what to index' : scope === 'folders' ? 'Choose folders' : desktop ? 'Index this PC' : 'Index a folder'}</button>
        <button class="ghost-btn" data-empty-import>${icon('download', { size: 14 })}Add files</button>`;
      refs.emptyActions.querySelector('[data-empty-scan]')?.addEventListener('click', () => {
        if (!scope) showScopeChoice();
        else if (scope === 'folders') chooseScanFolders();
        else if (desktop) NS.bootstrap.scanThisPc();
        else indexFolders();
      });
      refs.emptyActions.querySelector('[data-empty-import]')?.addEventListener('click', () => refs.fileInput.click());
      return;
    }
    const hasFilters = state.chipKind || state.dirFilter || state.filters.sizes.size || state.filters.dates.size || state.filters.flags.size;
    refs.emptyArt.innerHTML = ui.emptyArt('search');
    refs.emptyTitle.textContent = 'No signal for that query';
    refs.emptyText.textContent = hasFilters
      ? 'Your query is fine — the active filters are narrowing it to nothing. Try relaxing one.'
      : `Nothing matched “${q}”. Check the spelling, try fewer words, or search only part of the name.`;
    const actions = [];
    if (state.chipKind) actions.push({ label: 'Clear format filter', run: () => { state.chipKind = null; runSearch(); } });
    if (state.filters.sizes.size || state.filters.dates.size || state.filters.flags.size) actions.push({ label: 'Reset filters', run: () => { state.filters.sizes.clear(); state.filters.dates.clear(); state.filters.flags.clear(); syncFilterPopover(); runSearch(); } });
    if (q) actions.push({ label: 'Search everything', run: () => { state.scope = 'everything'; state.chipKind = null; state.dirFilter = ''; state.filters.sizes.clear(); state.filters.dates.clear(); state.filters.flags.clear(); renderScopes(); runSearch(); } });
    refs.emptyActions.innerHTML = actions.map((a, i) => `<button class="ghost-btn ${i === 0 ? 'primary' : ''}" data-empty="${i}">${a.icon ? icon(a.icon, { size: 14 }) : ''}${esc(a.label)}</button>`).join('');
    refs.emptyActions.querySelectorAll('[data-empty]').forEach((btn) => btn.addEventListener('click', () => actions[Number(btn.dataset.empty)].run()));
  }

  /* ---------- selection ---------- */
  function entryById(id) {
    if (!id) return null;
    return stats.byId.get(id) || null;
  }

  function activeItem() {
    if (!state.run || state.activeIndex < 0) return null;
    const item = state.run.results[state.activeIndex];
    return item && item.entry.id === state.activeId ? item : null;
  }

  function navRows() {
    return Array.from(refs.list.querySelectorAll('.row'));
  }

  function activeIndex() {
    return state.activeIndex;
  }

  function paintActive() {
    navRows().forEach((row) => {
      row.classList.toggle('active', row.dataset.id === state.activeId);
      row.classList.toggle('selected', state.multi.has(row.dataset.id));
    });
    const item = activeItem();
    if (item && refs.preview && !refs.preview.hidden && state.previewEntry && state.previewEntry.id !== item.entry.id) {
      renderPreviewPanel(item.entry, { silent: true });
    }
  }

  function ensureActiveVisible() {
    const idx = activeIndex();
    if (idx < 0 || !refs.resultScroll) return;
    if (state.layout === 'grid') {
      if (idx >= state.gridLimit) { state.gridLimit = idx + 240; renderResults(state.run, { keepScroll: true }); }
      const row = refs.list.querySelector(`[data-id="${CSS.escape(state.activeId)}"]`);
      if (row) row.scrollIntoView({ block: 'nearest' });
      return;
    }
    const rh = rowHeight();
    const top = idx * rh;
    const scroller = refs.resultScroll;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + rh > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = top + rh - scroller.clientHeight;
    }
    renderVirtualWindow();
  }

  function moveActive(delta) {
    if (!state.run || !state.run.results.length) return;
    let index = state.activeIndex;
    if (index === -1) index = 0;
    index = clamp(index + delta, 0, state.run.results.length - 1);
    state.activeIndex = index;
    state.activeId = state.run.results[index].entry.id;
    ensureActiveVisible();
    paintActive();
    if (refs.preview && !refs.preview.hidden) renderPreviewPanel(entryById(state.activeId), { silent: true });
  }

  function selectActive(preview = false) {
    const entry = entryById(state.activeId);
    if (!entry) return;
    if (preview) openPreview(entry);
    paintActive();
  }

  function updateSelectionBar() {
    const count = state.multi.size;
    refs.selectionBar.hidden = count < 2;
    if (count >= 2) refs.selCount.textContent = `${count} selected`;
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Result interactions
     ═══════════════════════════════════════════════════════════════════════ */
  function bindResults() {
    bindVirtualScroll();
    const list = refs.list;
    list.addEventListener('click', (ev) => {
      const row = ev.target.closest('.row');
      if (!row) return;
      const id = row.dataset.id;
      const act = ev.target.closest('[data-act]');
      if (act) {
        ev.stopPropagation();
        if (act.dataset.act === 'star') { toggleStar(id); return; }
        if (act.dataset.act === 'more') { openRowMenu(entryById(id), act.getBoundingClientRect()); return; }
      }
      if (ev.metaKey || ev.ctrlKey) {
        if (state.multi.has(id)) state.multi.delete(id); else state.multi.add(id);
        state.activeId = id;
        state.activeIndex = Number(row.dataset.index) || 0;
        updateSelectionBar();
        paintActive();
        return;
      }
      if (ev.shiftKey && state.activeId && state.run) {
        const from = activeIndex();
        const to = Number(row.dataset.index);
        if (from !== -1 && to !== -1) {
          for (let i = Math.min(from, to); i <= Math.max(from, to); i++) state.multi.add(state.run.results[i].entry.id);
          updateSelectionBar();
        }
      } else {
        state.multi.clear();
        updateSelectionBar();
      }
      state.activeId = id;
      state.activeIndex = Number(row.dataset.index) || 0;
      paintActive();
      const entry = entryById(id);
      if (entry) {
        if (entry.kind === 'folder') { drillInto(entry); return; }
        openPreview(entry);
      }
    });
    list.addEventListener('dblclick', (ev) => {
      const row = ev.target.closest('.row');
      if (!row) return;
      const entry = entryById(row.dataset.id);
      if (entry) openEntry(entry);
    });
    list.addEventListener('contextmenu', (ev) => {
      const row = ev.target.closest('.row');
      if (!row) return;
      ev.preventDefault();
      state.activeId = row.dataset.id;
      state.activeIndex = Number(row.dataset.index) || 0;
      paintActive();
      openRowMenu(entryById(row.dataset.id), { left: ev.clientX, top: ev.clientY, width: 0, height: 0, right: ev.clientX, bottom: ev.clientY });
    });

    refs.selectionBar.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-sel]');
      if (!btn) return;
      const ids = [...state.multi];
      const entries = ids.map(entryById).filter(Boolean);
      const action = btn.dataset.sel;
      if (action === 'clear') { state.multi.clear(); updateSelectionBar(); paintActive(); return; }
      if (action === 'star') {
        entries.forEach((e) => { if (!e.starred) { e.starred = true; } });
        store.persist();
        paintActive();
        ui.toast(`Starred ${entries.length} files`, 'good', 'star');
      }
      if (action === 'copy') {
        U.copyText(entries.map((e) => e.path || e.name).join('\n')).then((ok) => ui.toast(ok ? `Copied ${entries.length} paths` : 'Clipboard unavailable', ok ? 'good' : 'warn', 'copy'));
      }
      if (action === 'reveal') {
        const ok = entries.every((e) => e.source === 'native') && window.nova;
        if (ok) entries.forEach((e) => window.nova.reveal(e.path));
        else ui.toast('Reveal needs indexed desktop files', 'warn', 'reveal');
      }
      if (action === 'preview') {
        const first = entries[0];
        if (first) openPreview(first);
      }
      if (action === 'delete') {
        const rect = btn.getBoundingClientRect();
        const native = entries.every((e) => e.source === 'native') && !!window.nova?.trashPath;
        const bin = NS.platform?.platform === 'darwin' ? 'Trash' : 'Recycle Bin';
        ui.showContextMenu(rect.left, rect.top - 8, [
          { id: 'del', label: native ? `Move ${entries.length} file${entries.length === 1 ? '' : 's'} to the ${bin}` : `Remove ${entries.length} file${entries.length === 1 ? '' : 's'} from the index`,
            icon: 'trash', danger: true, run: () => confirmDelete(entries, native, bin) },
          { id: 'cancel', label: 'Cancel', icon: 'close', run: () => {} },
        ]);
      }
    });
  }

  function toggleStar(id) {
    const entry = entryById(id);
    if (!entry) return;
    entry.starred = !entry.starred;
    store.persist();
    if (refs.pvStar) {
      const current = state.previewEntry;
      if (current && current.id === id) refs.pvStar.classList.toggle('on', !!entry.starred);
    }
    paintActive();
    if (state.run) renderKindChips(state.run);
    ui.toast(entry.starred ? 'Starred · saved to this device' : 'Star removed', entry.starred ? 'good' : 'info', 'star');
  }

  function openRowMenu(entry, rect) {
    if (!entry) return;
    const desktop = !!(window.nova?.isDesktop && entry.source === 'native');
    const browserWhy = 'Desktop app only — this browser cannot touch the real file';
    const pinned = entry.pinned || store.state.pins.includes(entry.id);
    const items = [
      { id: 'open', label: entry.kind === 'folder' ? 'Open folder' : 'Open', icon: 'external', key: '↵', run: () => openEntry(entry) },
      { id: 'preview', label: 'Preview', icon: 'eye', key: 'Space', run: () => { state.activeId = entry.id; paintActive(); openPreview(entry); } },
      { id: 'reveal', label: 'Open containing folder', icon: 'reveal', disabled: !desktop, disabledReason: browserWhy,
        run: () => window.nova.reveal(entry.path) },
      { sep: true },
      { id: 'copy', label: 'Copy path', icon: 'copy', key: `${modKey}C`, run: () => copyPath(entry) },
      { id: 'copyname', label: 'Copy name', icon: 'file', run: () => U.copyText(entry.name).then((ok) => ui.toast(ok ? 'Name copied' : 'Clipboard unavailable', ok ? 'good' : 'warn', 'copy')) },
      { sep: true },
      { id: 'rename', label: 'Rename…', icon: 'pencil', disabled: !desktop, disabledReason: browserWhy, run: () => renameFlow(entry) },
      { id: 'delete', label: 'Delete to trash…', icon: 'trash', danger: true, key: 'Del', run: () => deleteEntry(entry, rect) },
      { sep: true },
      { id: 'star', label: entry.starred ? 'Remove star' : 'Star', icon: 'star', key: 'S', run: () => toggleStar(entry.id) },
      { id: 'pin', label: pinned ? 'Unpin' : 'Pin', icon: 'pin', run: () => { store.togglePin(entry.id); runSearch(); ui.toast(pinned ? 'Unpinned' : 'Pinned', 'good', 'pin'); } },
      { id: 'tag', label: 'Add a tag…', icon: 'tag', run: () => addTagFlow(entry) },
      { id: 'folder', label: 'Search this folder', icon: 'folder', run: () => drillInto(entry) },
      { sep: true },
      { id: 'props', label: 'Properties', icon: 'info', run: () => propertiesFlow(entry) },
    ];
    ui.showContextMenu(rect.left, rect.bottom || rect.top, items);
  }

  /* Rename: inline dialog, desktop bridge only. */
  let renameEntry = null;
  function renameFlow(entry) {
    renameEntry = entry;
    const input = document.getElementById('renameInput');
    document.getElementById('renameTitle').textContent = `Rename “${U.clampText(entry.name, 34)}”`;
    document.getElementById('renameNote').textContent = entry.path || '';
    input.value = entry.name;
    ui.openOverlay('renameOverlay');
    setTimeout(() => {
      input.focus();
      const dot = entry.kind === 'folder' ? -1 : entry.name.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
    }, 60);
  }
  async function confirmRename() {
    const entry = renameEntry;
    const input = document.getElementById('renameInput');
    const newName = input.value.trim();
    if (!entry || !newName || newName === entry.name) { ui.closeOverlay('renameOverlay'); return; }
    if (/[\\/:*?"<>|]/.test(newName)) { ui.toast('That name has characters the filesystem rejects', 'warn', 'info'); return; }
    const res = await window.nova.renamePath(entry.path, newName);
    if (!res || !res.ok) { ui.toast(`Rename failed — ${res?.error || 'unknown error'}`, 'warn', 'info'); return; }
    const sep = entry.path.includes('\\') && !entry.path.includes('/') ? '\\' : '/';
    const newPath = (res.path || res.newPath) || ((entry.dir ? entry.dir + sep : '') + newName);
    search.applyIndexEvent(store.state.entries, { type: 'rename', from: entry.path, to: newPath }, (n) => NS.describe(n).kind);
    if (store.state.runCounts[entry.path]) {
      store.state.runCounts[newPath] = store.state.runCounts[entry.path];
      delete store.state.runCounts[entry.path];
    }
    store.persist();
    ui.closeOverlay('renameOverlay');
    runSearch();
    ui.toast(`Renamed to “${esc(newName)}”`, 'good', 'pencil');
  }

  /* Properties: bridge details on desktop, honest local metadata in browser. */
  async function propertiesFlow(entry) {
    const body = document.getElementById('propsBody');
    document.getElementById('propsTitle').textContent = entry.name;
    const def = NS.kindOf(entry);
    const rc = store.state.runCounts[entry.path];
    const rows = [
      ['Type', `${def.label}${entry.ext ? ' (.' + entry.ext + ')' : ''}`],
      ['Location', entry.dir || entry.rootPath || '—'],
      ['Full path', entry.path || '—'],
      ['Size', entry.kind === 'folder' ? '—' : `${fmtBytes(entry.size)} (${fmtNum(entry.size)} bytes)`],
      ['Modified', fmtDate(entry.modified, 'long')],
      ['Created', entry.created ? fmtDate(entry.created, 'long') : '—'],
      ['Opened', rc ? `${rc.count} time${rc.count === 1 ? '' : 's'} · last ${fmtDate(rc.last, 'relative')}` : 'never from Nova'],
      ['Tags', (entry.tags || []).length ? entry.tags.map((t) => '#' + t).join(' ') : '—'],
      ['Source', entry.source === 'native' ? 'Indexed from this machine' : entry.source === 'browser' ? 'Granted browser folder' : 'Imported'],
    ];
    body.innerHTML = rows.map(([k, v]) => `<div class="prop-row"><span>${esc(k)}</span><b title="${esc(String(v))}">${esc(String(v))}</b></div>`).join('');
    document.getElementById('propsFoot').textContent = window.nova?.isDesktop ? '' : 'Browser mode: metadata Nova indexed locally.';
    ui.openOverlay('propsOverlay');
    if (window.nova?.isDesktop && entry.source === 'native' && window.nova.properties) {
      const res = await window.nova.properties(entry.path);
      if (res && res.ok) {
        const extra = Object.entries(res.properties || res)
          .filter(([k]) => !['ok', 'properties'].includes(k))
          .slice(0, 8);
        if (extra.length) {
          body.innerHTML += extra.map(([k, v]) => `<div class="prop-row"><span>${esc(k)}</span><b title="${esc(String(v))}">${esc(String(v))}</b></div>`).join('');
        }
      }
    }
  }

  async function copyPath(entry) {
    const ok = window.nova?.isDesktop && entry.source === 'native'
      ? (await window.nova.copyPath(entry.path)).ok
      : await U.copyText(entry.path || entry.name);
    ui.toast(ok ? 'Path copied to clipboard' : 'Clipboard unavailable', ok ? 'good' : 'warn', 'copy');
  }

  /* Delete: native files go to the OS trash (Recycle Bin / Trash), entries
     that only live in the index leave the index. Always two steps — a menu
     pick plus an explicit confirm — so one stray click loses nothing. */
  function deleteEntry(entry, rect) {
    if (!entry) return;
    const native = entry.source === 'native' && !!window.nova?.trashPath;
    const binName = NS.platform?.platform === 'darwin' ? 'Trash' : 'Recycle Bin';
    const bin = NS.platform?.platform === 'darwin' ? 'Trash' : 'Recycle Bin';
    const target = U.clampText(entry.name, 30);
    ui.showContextMenu(rect.left, rect.bottom || rect.top, [
      { id: 'del', label: native ? `Move “${target}” to ${bin}` : `Remove “${target}” from the index`,
        icon: 'trash', danger: true, run: () => confirmDelete([entry], native, bin) },
      { id: 'cancel', label: 'Cancel', icon: 'close', run: () => {} },
    ]);
  }

  async function confirmDelete(entries, native, bin) {
    if (native) {
      // Native files: trash each path, stop at the first failure.
      for (const entry of entries) {
        const res = await window.nova.trashPath(entry.path);
        if (!res || !res.ok) {
          ui.toast(`Could not delete “${U.clampText(entry.name, 26)}” — ${res?.error || 'unknown error'}`, 'warn', 'trash');
          return;
        }
      }
    }
    // Drop the entries — and, for a folder, everything indexed under it.
    let ids = [];
    for (const entry of entries) {
      ids.push(entry.id);
      if (entry.kind === 'folder' && entry.path) {
        const prefix = String(entry.path).replace(/[\\/]+$/, '');
        store.state.entries.forEach((e) => {
          if (e.path && String(e.path).startsWith(prefix)) ids.push(e.id);
        });
      }
    }
    store.removeEntries(ids);
    store.persist();
    if (state.previewEntry && ids.includes(state.previewEntry.id)) closePreview();
    if (state.activeId && ids.includes(state.activeId)) state.activeId = null;
    state.multi.clear();
    updateSelectionBar();
    runSearch();
    if (state.view === 'library') renderLibrary();
    refreshMeta();
    const what = entries.length === 1 ? `“${U.clampText(entries[0].name, 26)}”` : `${entries.length} files`;
    ui.toast(native ? `Moved ${what} to the ${bin}` : `Removed ${what} from the index`, 'good', 'trash');
  }

  function saveEntry(entry) {
    if (entry.content != null) {
      U.downloadBlob(new Blob([String(entry.content)], { type: 'text/plain' }), U.trimExt(entry.name) + '.txt');
      ui.toast('Extracted text saved', 'good', 'download');
      return;
    }
    ui.toast('This entry has no stored bytes — index real folders for save support', 'warn', 'info');
  }

  function addTagFlow(entry) {
    const tag = window.prompt(`Add a tag to “${entry.name}”`, '');
    if (!tag || !tag.trim()) return;
    store.addTag(entry.id, tag.trim().toLowerCase());
    ui.toast(`Tagged #${tag.trim().toLowerCase()}`, 'good', 'tag');
    if (state.previewEntry && state.previewEntry.id === entry.id) renderPreviewPanel(entry, { silent: true });
    runSearch();
  }

  function drillInto(entry) {
    const folder = entry.kind === 'folder' ? pathName(entry.path || entry.name) : parentFolder(entry);
    if (!folder) return;
    closePreview();
    searchInFolder(folder);
  }

  /* Everything-like folder scope: drop into a folder and list it. */
  function searchInFolder(folder) {
    setView('search', { keepQuery: true, silent: true });
    state.query = '';
    refs.query.value = '';
    refs.btnClear.hidden = true;
    state.chipKind = null;
    state.dirFilter = folder;
    state.gridLimit = 240;
    runSearch();
    ui.toast(`Searching inside “${folder}”`, 'info', 'folder');
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Preview panel
     ═══════════════════════════════════════════════════════════════════════ */
  function bindPreview() {
    refs.pvClose.addEventListener('click', closePreview);
    refs.pvStar.addEventListener('click', () => state.previewEntry && toggleStar(state.previewEntry.id));
    refs.pvOpen.addEventListener('click', () => state.previewEntry && openEntry(state.previewEntry));
    refs.pvReveal.addEventListener('click', () => {
      const e = state.previewEntry;
      if (!e) return;
      if (e.source === 'native' && window.nova) window.nova.reveal(e.path);
      else if (e.kind === 'folder') drillInto(e);
      else ui.toast('Reveal is available for indexed desktop files', 'info', 'reveal');
    });
    refs.pvCopy.addEventListener('click', () => state.previewEntry && copyPath(state.previewEntry));
    refs.pvMore.addEventListener('click', (ev) => {
      if (!state.previewEntry) return;
      openRowMenu(state.previewEntry, { left: ev.clientX - 190, top: ev.clientY + 10, bottom: ev.clientY + 10 });
    });
    refs.pvPath.addEventListener('click', () => state.previewEntry && copyPath(state.previewEntry));
    refs.pvTags.addEventListener('click', (ev) => {
      const entry = state.previewEntry;
      if (!entry) return;
      const remove = ev.target.closest('[data-tag-remove]');
      if (remove) {
        store.removeTag(entry.id, remove.dataset.tagRemove);
        renderPreviewPanel(entry, { silent: true });
        return;
      }
      if (ev.target.closest('[data-tag-add]')) addTagFlow(entry);
    });
  }

  function updatePreviewVisibility() {
    if (window.innerWidth < 960 && refs.preview && !refs.preview.hidden) {
      refs.preview.classList.add('floating');
    } else refs.preview?.classList.remove('floating');
  }

  function openPreview(entry) {
    if (!entry) return;
    state.previewEntry = entry;
    refs.preview.classList.remove('closing');
    refs.preview.hidden = false;
    updatePreviewVisibility();
    renderPreviewPanel(entry);
    hydratePreview(entry).then(() => {
      if (state.previewEntry && state.previewEntry.id === entry.id) renderPreviewPanel(entry, { silent: true });
    });
  }

  function closePreview() {
    if (refs.preview.hidden) { state.previewEntry = null; return; }
    NS.player?.unmountAll?.(refs.pvMedia);
    state.previewEntry = null;
    if (ui.reducedMotion()) { refs.preview.hidden = true; return; }
    refs.preview.classList.add('closing');
    setTimeout(() => { refs.preview.hidden = true; refs.preview.classList.remove('closing'); }, 210);
  }

  function renderPreviewPanel(entry, opts = {}) {
    if (!entry) return;
    state.previewEntry = entry;
    const def = NS.kindOf(entry);
    refs.preview.style.setProperty('--kc', def.color);
    refs.pvScroll.scrollTop = opts.silent ? refs.pvScroll.scrollTop : 0;
    NS.preview.render(entry, {
      container: refs.pvMedia,
      queue: state.run ? state.run.results.map((r) => r.entry) : [entry],
      name: refs.pvName,
      path: refs.pvPath,
      meta: refs.pvMeta,
      tags: refs.pvTags,
      note: refs.pvNote,
      kind: refs.pvKind,
      star: refs.pvStar,
    });
    refs.pvOpen.innerHTML = `${icon(entry.kind === 'folder' ? 'folderOpen' : 'eye', { size: 15 })}<span>${entry.kind === 'folder' ? 'Open folder' : 'Open'}</span>`;
    refs.pvStar.classList.toggle('on', !!entry.starred);
    refs.pvStar.title = entry.starred ? 'Remove star' : 'Star';
    store.touchRecent(entry.id);
  }

  async function hydratePreview(entry) {
    if (entry.url || entry.content != null) return;
    try {
      if (entry.source === 'native' && window.nova) {
        const result = await window.nova.readPreview(entry.path, { kind: entry.kind });
        if (result && result.ok) {
          if (result.text != null) { entry.content = result.text; return; }
          if (result.dataUrl || result.data_url) { entry.url = result.dataUrl || result.data_url; return; }
          if (result.base64) { entry.url = `data:${result.mime || NS.format.mimeFor(entry.name)};base64,${result.base64}`; return; }
          if (result.url) { entry.url = /^(https?:|data:|blob:|asset:)/.test(result.url) ? result.url : urlFor(result.url); return; }
          if (Array.isArray(result.entries)) { entry.meta = { ...entry.meta, archiveEntries: result.entries }; return; }
          if (result.meta) entry.meta = { ...entry.meta, ...result.meta };
        }
        if (result && result.reason === 'file-too-large') entry.previewNote = 'File is large — open it in its native app.';
        // Media fallback: the desktop asset protocol can stream by path.
        if (['video', 'audio', 'image', 'pdf', 'font'].includes(entry.kind)) entry.url = urlFor(entry.path);
        return;
      }
      if (entry.source === 'browser' || entry.source === 'manual') {
        const file = state.browserFiles.get(entry.path);
        if (!file) return;
        if (['image', 'video', 'audio', 'pdf', 'font', 'archive'].includes(entry.kind)) {
          entry.url = URL.createObjectURL(file);
        } else if (file.size < 2 * 1024 * 1024) {
          entry.content = await file.text();
        }
      }
    } catch (err) {
      console.warn('preview hydrate failed', err);
    }
  }

  function peek(entry) {
    if (!entry) return;
    if (entry.kind === 'folder') { drillInto(entry); return; }
    let context = [entry];
    if (state.run && state.run.results.length) {
      const at = Math.max(0, state.activeIndex);
      const from = Math.max(0, Math.min(at - 250, state.run.results.length - 500));
      context = state.run.results.slice(from, from + 500).map((r) => r.entry);
      if (!context.includes(entry)) context = [entry, ...context];
    }
    NS.preview.openLightbox(entry, context);
  }

  async function openEntry(entry) {
    if (!entry) return;
    store.recordRun(entry);
    if (entry.kind === 'folder') { drillInto(entry); return; }
    if (entry.source === 'native' && window.nova) {
      const result = await window.nova.openPath(entry.path);
      if (!result.ok) ui.toast('Could not open this file with the system app', 'warn', 'info');
      return;
    }
    const hasPeek = entry.url || entry.content != null || entry.thumb || ['image', 'video', 'audio', 'doc', 'text', 'code', 'sheet', 'pdf', 'data', 'slide'].includes(entry.kind);
    if (hasPeek) peek(entry);
    else ui.toast('No playable bytes here — index a real folder to open the native file', 'info', 'info');
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Views, scopes, layout, sort
     ═══════════════════════════════════════════════════════════════════════ */
  function bindViews() {
    $$('.rail .rub[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });
    $('#btnSettings').addEventListener('click', () => {
      ui.resetSettingsForm();
      syncIndexOptionFields();
      renderScanScope();
      ui.renderRoots(rootHandlers);
      ui.openOverlay('settingsOverlay');
    });
    $('#btnHelp').addEventListener('click', () => ui.openOverlay('shortcutsOverlay'));
    $('#btnShortcuts')?.addEventListener('click', () => ui.openOverlay('shortcutsOverlay'));
    $('#btnTheme').addEventListener('click', () => {
      const current = document.documentElement.dataset.theme;
      store.setSettings({ theme: current === 'light' ? 'dark' : 'light' });
      applyTheme();
      ui.resetSettingsForm();
    });
    refs.heroChips.addEventListener('click', (ev) => {
      const chip = ev.target.closest('[data-hero]');
      if (!chip) return;
      const d = chip.dataset;
      if (d.heroKind) state.chipKind = d.heroKind;
      else if (d.heroKinds) state.chipKind = d.heroKinds.split(',');
      else if (d.heroSize) { state.filters.sizes.clear(); state.filters.sizes.add(d.heroSize); }
      else if (d.heroDate) { state.filters.dates.clear(); state.filters.dates.add(d.heroDate); }
      state.gridLimit = 240;
      syncFilterPopover();
      runSearch();
    });
    refs.formatStrip.addEventListener('click', (ev) => {
      const chip = ev.target.closest('[data-fmt]');
      if (!chip) return;
      const kind = chip.dataset.fmt;
      const active = chipKinds();
      state.chipKind = active.length === 1 && active[0] === kind ? null : kind;
      state.gridLimit = 240;
      runSearch();
    });
  }

  function setView(view, opts = {}) {
    state.view = view;
    state.multi.clear();
    updateSelectionBar();
    $$('.rail .rub[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('.deck').style.display = '';
    refs.scopes.parentElement.style.display = '';
    refs.hero.hidden = true;
    refs.results.hidden = true;
    refs.library.hidden = true;
    closePreview();
    if (view === 'library') {
      refs.app.dataset.mode = 'library';
      refs.library.hidden = false;
      renderLibrary();
      return;
    }
    if (!opts.keepQuery) {
      state.chipKind = null;
      refs.query.value = state.query = '';
      refs.btnClear.hidden = true;
    }
    state.gridLimit = 240;
    if (!opts.silent) {
      if (view === 'search' && !state.query) refs.query.focus();
    }
    if (view === 'search' && !state.query && !opts.silent) refs.query.focus();
    runSearch();
    if (view === 'search' && !state.query && !opts.silent) refs.query.focus();
  }

  function bindScopes() {
    const pick = (id) => {
      state.scope = id;
      state.gridLimit = 240;
      renderScopes();
      renderFilterBar();
      runSearch();
    };
    refs.scopes.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-scope]');
      if (btn) pick(btn.dataset.scope);
    });
    refs.filterBar?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-filter-scope]');
      if (btn) pick(btn.dataset.filterScope);
    });
  }

  function bindLayout() {
    $$('.results-tools [data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.layout = btn.dataset.layout;
        $$('.results-tools [data-layout]').forEach((b) => b.classList.toggle('active', b === btn));
        store.setSettings({ layout: state.layout });
        if (state.run && refs.app.dataset.mode === 'results') renderResults(state.run);
      });
    });
    $$('.results-tools [data-layout]').forEach((b) => b.classList.toggle('active', b.dataset.layout === state.layout));
  }

  function bindFilters() {
    refs.btnFilters.addEventListener('click', () => {
      syncFilterPopover();
      ui.togglePopover('filterPop', refs.btnFilters);
    });
    $('#filterClose')?.addEventListener('click', () => { refs.filterPop.hidden = true; });
    $('#filterApply')?.addEventListener('click', () => { refs.filterPop.hidden = true; runSearch(); });
    $('#filterReset')?.addEventListener('click', () => {
      state.filters.sizes.clear();
      state.filters.dates.clear();
      state.filters.flags.clear();
      state.chipKind = null;
      syncFilterPopover();
      runSearch();
    });
    refs.filterSize.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-size]');
      if (!btn) return;
      toggleSet(state.filters.sizes, btn.dataset.size);
      syncFilterPopover();
      runSearch();
    });
    refs.filterDate.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-date]');
      if (!btn) return;
      const val = btn.dataset.date;
      const mapped = val === 'day' ? 'today' : val;
      state.filters.dates.clear();
      if (!btn.classList.contains('on')) state.filters.dates.add(mapped);
      syncFilterPopover();
      runSearch();
    });
    refs.filterFlags.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-flag]');
      if (!btn) return;
      toggleSet(state.filters.flags, btn.dataset.flag);
      syncFilterPopover();
      runSearch();
    });
    refs.listColumns.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-sort]');
      if (!btn) return;
      const pair = COLUMN_SORTS[btn.dataset.sort];
      if (!pair) return;
      setSort(state.sort === pair[0] ? pair[1] : pair[0]);
    });
  }

  function toggleSet(set, value) {
    if (set.has(value)) set.delete(value); else set.add(value);
  }

  function syncFilterPopover() {
    refs.filterSize.querySelectorAll('[data-size]').forEach((b) => b.classList.toggle('on', state.filters.sizes.has(b.dataset.size)));
    refs.filterDate.querySelectorAll('[data-date]').forEach((b) => {
      const mapped = b.dataset.date === 'day' ? 'today' : b.dataset.date;
      b.classList.toggle('on', state.filters.dates.has(mapped));
    });
    refs.filterFlags.querySelectorAll('[data-flag]').forEach((b) => b.classList.toggle('on', state.filters.flags.has(b.dataset.flag)));
  }

  function bindSort() {
    refs.btnSort.addEventListener('click', () => {
      if (refs.sortPop.hidden) {
        refs.sortList.innerHTML = SORTS.map((s) => `<button class="pop-item ${state.sort === s.id ? 'active' : ''}" data-sort-id="${s.id}">${esc(s.label)}${icon('check', { size: 14 })}</button>`).join('');
        refs.sortList.querySelectorAll('[data-sort-id]').forEach((btn) => btn.addEventListener('click', () => {
          setSort(btn.dataset.sortId);
          refs.sortPop.hidden = true;
        }));
      }
      ui.togglePopover('sortPop', refs.btnSort);
    });
    ui.registerPopover('filterPop');
    ui.registerPopover('sortPop');
  }

  function setSort(id, opts = {}) {
    state.sort = id;
    const label = SORTS.find((s) => s.id === id)?.label || 'Newest first';
    if (refs.sortLabel) refs.sortLabel.textContent = label;
    $$('.list-columns .col').forEach((c) => {
      const pair = COLUMN_SORTS[c.dataset.sort];
      const on = !!pair && pair.includes(id);
      c.classList.toggle('sorted', on);
      c.classList.toggle('desc', on && id === pair[1]);
      c.setAttribute('aria-sort', on ? (id === pair[1] ? 'descending' : 'ascending') : 'none');
    });
    if (refs.sortList && !refs.sortPop.hidden) {
      refs.sortList.querySelectorAll('[data-sort-id]').forEach((b) => b.classList.toggle('active', b.dataset.sortId === id));
    }
    if (!opts.silent && state.run) runSearch();
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Library
     ═══════════════════════════════════════════════════════════════════════ */
  function bindLibrary() {
    refs.rootGrid.addEventListener('click', (ev) => {
      const add = ev.target.closest('[data-root-add]');
      if (add) { indexFolders(); return; }
      const remove = ev.target.closest('[data-root-remove]');
      if (remove) {
        ev.stopPropagation();
        removeRoot(remove.dataset.rootRemove);
        return;
      }
      const card = ev.target.closest('[data-root]');
      if (!card) return;
      const root = store.state.roots[card.dataset.root];
      if (!root) return;
      searchInFolder(pathName(root.path) || root.name);
    });
    refs.folderGrid.addEventListener('click', (ev) => {
      const card = ev.target.closest('[data-folder]');
      if (!card) return;
      searchInFolder(card.dataset.folder);
    });
  }

  function renderLibrary() {
    const roots = Object.values(store.state.roots).filter(Boolean);
    const entries = store.state.entries;
    const byRoot = new Map();
    for (const e of entries) {
      if (!e.rootPath) continue;
      let rec = byRoot.get(e.rootPath);
      if (!rec) { rec = { count: 0, size: 0, kinds: new Set() }; byRoot.set(e.rootPath, rec); }
      rec.count++; rec.size += e.size || 0; rec.kinds.add(e.kind);
    }
    const rootCards = roots.map((root) => {
      const rec = byRoot.get(root.path) || { count: 0, size: 0, kinds: new Set() };
      const files = { length: rec.count };
      const size = rec.size;
      const kinds = rec.kinds;
      return `<div class="root-card" data-root="${esc(root.id)}">
        <button class="icon-btn tiny rc-remove" data-root-remove="${esc(root.path)}" title="Stop indexing">${icon('close', { size: 12 })}</button>
        <div class="rc-top"><span class="rc-ic">${icon('drive', { size: 18 })}</span><div style="min-width:0"><b>${esc(root.name)}</b><small>${esc(root.path)}</small></div></div>
        <div class="rc-stats">
          <div><b>${fmtNum(files.length)}</b><span>files</span></div>
          <div><b>${fmtBytes(size)}</b><span>size</span></div>
          <div><b>${kinds.size}</b><span>formats</span></div>
        </div>
        <div class="rc-bar"><i style="width:${clamp((files.length / 6000) * 100, 4, 100)}%"></i></div>
      </div>`;
    }).join('');
    refs.rootGrid.innerHTML = rootCards + `<button class="root-card add" data-root-add><span data-icon="plus"></span><span>Index a folder from this machine</span><small style="font-family:var(--font-ui);color:var(--faint);font-size:10px">${window.nova?.isDesktop ? 'Native folder picker' : 'Browser folder import'}</small></button>`;
    ui.paintIcons(refs.rootGrid);

    const folders = Array.from(store.folderSummary().values()).sort((a, b) => b.count - a.count).slice(0, 60);
    refs.folderCount.textContent = `${folders.length} folders`;
    refs.folderGrid.innerHTML = folders.map((folder) => {
      const topKind = Array.from(folder.kinds.entries()).sort((a, b) => b[1] - a[1])[0];
      const def = NS.kinds[topKind?.[0]] || NS.kinds.other;
      return `<button class="folder-card" data-folder="${esc(folder.name)}">
        <span class="fc-ic" style="color:${def.color};background:color-mix(in srgb,${def.color} 12%,transparent)">${icon('folder', { size: 16 })}</span>
        <span class="fc-text"><b>${esc(folder.name)}</b><small>${fmtNum(folder.count)} files · ${fmtBytes(folder.size)}</small></span>
        ${icon('chevronRight', { size: 14 })}
      </button>`;
    }).join('') || '<div class="root-empty" style="grid-column:1/-1">No folders mapped yet — index a location to see its folder tree.</div>';
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Indexing bridges
     ═══════════════════════════════════════════════════════════════════════ */
  const rootHandlers = {
    indexFolders: () => indexFolders(),
    removeRoot: (path) => removeRoot(path),
    refresh: async () => {
      if (state.fsRoots.size) {
        const n = await refreshDirectoryRoots();
        if (n) ui.toast(`Rescanned ${n} folder${n === 1 ? '' : 's'}`, 'good', 'refresh');
      }
      runSearch(); renderScopes(); renderHero(); refreshMeta();
    },
  };

  function bindIndexing() {
    refs.fileInput.addEventListener('change', (ev) => {
      importFiles([...ev.target.files]);
      ev.target.value = '';
    });
    refs.folderInput.addEventListener('change', async (ev) => {
      const files = [...ev.target.files];
      ev.target.value = '';
      if (files.length) await ingestFileList(files, 'Folder');
    });
  }

  async function indexFolders() {
    if (window.nova?.isDesktop) {
      const folders = await window.nova.pickFolders();
      if (!folders.length) return;
      const scope = store.state.settings.scanScope;
      if (scope === 'folders' || !scope) {
        // Indexing a folder while in (or entering) folders scope makes it a
        // chosen folder: persist, tell the shell, scan just the new paths.
        const before = store.state.settings.scanPaths || [];
        const merged = search.addScanPaths(before, folders);
        const added = merged.filter((p) => !before.includes(p));
        store.setScanScope('folders', merged);
        state.scopeChoice = false;
        await NS.bootstrap.pushScanScope();
        renderScanScope();
        renderHero();
        if (added.length) await NS.bootstrap.scanPaths(added);
        else ui.toast('That folder is already indexed', 'info', 'check');
        return;
      }
      for (const folder of folders) {
        const stop = ui.toast(`Scanning <b>${esc(pathName(folder) || folder)}</b>…`, 'info', 'refresh', 120000);
        const result = await window.nova.scanFolder(folder);
        stop();
        if (!result.ok) { ui.toast(`Could not scan that folder: ${esc(result.error || 'unknown error')}`, 'warn', 'info'); continue; }
        ingestNativeScan(folder, result);
      }
      return;
    }
    // Chrome, Edge and the Electron shell expose a real directory picker.
    // Use it when we can: it also lets "refresh" rescan silently.
    if (window.showDirectoryPicker) {
      try {
        const dir = await window.showDirectoryPicker({ id: 'nova-root', mode: 'read' });
        if (dir) {
          await ingestDirectoryHandle(dir, { rescan: false });
          state.fsRoots.set(dir.name, dir);
          if (!store.state.settings.scanScope) {
            store.setScanScope('folders', search.addScanPaths(store.state.settings.scanPaths, [dir.name]));
            state.scopeChoice = false;
            renderScanScope();
            renderHero();
          }
          return;
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        // fall through to the classic directory input
      }
    }
    refs.folderInput.click();
  }

  /* Walk a FileSystemDirectoryHandle (Chrome/Edge/Electron): names, sizes,
     dates, plus browser-playable media URLs so video and music work straight
     from the real folder. */
  async function ingestDirectoryHandle(dir, opts = {}) {
    const rootName = dir.name;
    const stop = ui.toast(`Reading <b>${esc(rootName)}</b>…`, 'info', 'refresh', 120000);
    const entries = []; // no cap: the whole folder indexes
    const playable = (name, size) => {
      const ext = U.fileExt(name);
      if (['mp4', 'm4v', 'webm', 'ogv', 'mov'].includes(ext) && size < 800 * 1024 * 1024) return 'video';
      if (['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus'].includes(ext) && size < 300 * 1024 * 1024) return 'audio';
      if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg'].includes(ext) && size < 40 * 1024 * 1024) return 'image';
      return '';
    };

    const walk = async (handle, prefix, depth) => {
      if (depth > 64) return; // cycle guard only, not a file cap
      for await (const [name, child] of handle.entries()) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (child.kind === 'directory') {
          const excluded = (store.state.indexOptions.excludedFolders || [])
            .some((x) => x && (rel === x || rel.startsWith(x.replace(/[\\/]+$/, '') + '/') || name === x));
          if (excluded) continue;
          entries.push({
            id: 'f-' + U.hashString(rel.toLowerCase()), name, path: rel, dir: U.pathDir(rel),
            root: rootName, rootPath: rootName, ext: '', kind: 'folder', size: 0,
            modified: Date.now(), tags: [], starred: false, pinned: false, thumb: '', meta: {},
            source: 'browser', demo: false,
          });
          await walk(child, rel, depth + 1);
          continue;
        }
        if (/\.(part|tmp|crdownload|download)$/i.test(name)) continue;
        if ((store.state.indexOptions.excludedExtensions || []).includes(U.fileExt(name))) continue;
        let file = null;
        try { file = await child.getFile(); } catch { continue; }
        if (!file) continue;
        const hidden = /(^|[\\/])\./.test(name);
        if (hidden && !store.state.settings.showHidden) continue;
        const desc = NS.describe(name);
        const entry = {
          id: 'f-' + U.hashString(rel.toLowerCase()), name, path: rel, dir: U.pathDir(rel),
          root: rootName, rootPath: rootName, ext: U.fileExt(name), kind: desc.kind,
          size: file.size, modified: file.lastModified || Date.now(),
          tags: [], starred: false, pinned: false, thumb: '', meta: {},
          source: 'browser', demo: false,
        };
        try {
          if (desc.kind === 'image' && file.size < 6 * 1024 * 1024) entry.thumb = await readThumb(file);
          if (playable(name, file.size)) entry.url = URL.createObjectURL(file);
          else if (desc.text && file.size < 512 * 1024) entry.content = await file.text();
        } catch {}
        entries.push(entry);
      }
    };

    try { await walk(dir, '', 0); } catch (err) {
      console.warn('directory walk stopped', err);
    }
    stop();

    store.addRoot(rootName, { name: rootName, source: 'browser', count: entries.filter((e) => e.kind !== 'folder').length, lastIndexed: Date.now() });
    const known = new Set(store.state.entries.map((e) => e.path));
    const fresh = entries.filter((e) => !known.has(e.path) || e.kind === 'folder');
    const kept = store.state.entries.filter((e) => !(e.root === rootName && e.source === 'browser'));
    store.state.entries = kept.concat(fresh);
    noteEntriesChanged(null);
    store.persist(true);
    runSearch();
    renderHero();
    refreshMeta();
    renderScopes();
    if (state.view === 'library') renderLibrary();
    const files = fresh.filter((e) => e.kind !== 'folder').length;
    warmIndex();
    ui.toast(`Indexed <b>${fmtNum(files)}</b> files from ${esc(rootName)}`, 'good', 'check');
    if (opts.rescan) renderHistory();
  }

  /* Rescan every remembered directory handle (Chrome keeps permission). */
  async function refreshDirectoryRoots() {
    let count = 0;
    for (const [name, handle] of state.fsRoots) {
      try {
        const perm = await handle.queryPermission({ mode: 'read' });
        if (perm !== 'granted') continue;
        await ingestDirectoryHandle(handle, { rescan: true });
        count++;
      } catch (err) { console.warn('rescan failed', name, err); }
    }
    return count;
  }

  function ingestNativeScan(folder, result) {
    const rootName = folder === 'This PC' ? 'This PC' : (pathName(folder) || folder);
    const rawEntries = (result && result.entries) || [];
    let fileCount = 0;
    for (const raw of rawEntries) {
      if (!raw.isDir && raw.kind !== 'folder') fileCount++;
      // Stamp in place — spreading 500k entries into copies is pure GC lag.
      if (!raw.root) raw.root = rootName;
      if (!raw.rootPath) raw.rootPath = folder;
      raw.source = 'native';
    }
    store.addRoot(folder, {
      name: rootName, source: 'native',
      count: fileCount,
      lastIndexed: Date.now(),
    });
    // Merge whole — no cap, no slicing. Existing stars/tags survive.
    const delta = store.upsertEntries(rawEntries, { deltas: true });
    noteEntriesChanged(delta);
    store.state.lastScan = Date.now();
    store.persist(true);
    runSearch();
    renderHero();
    refreshMeta();
    if (state.view === 'library') renderLibrary();
    warmIndex();
    if (!result.quiet) {
      ui.toast(`Indexed <b>${fmtNum(store.state.entries.length)}</b> entries from ${esc(rootName)}${result.took ? ` · ${fmtTime(result.took)}` : ''}`, 'good', 'check');
    }
    return delta.added;
  }

  /* Streamed batches during a scan: merge immediately (O(batch) via the
     cached path map + incremental stats), but coalesce ALL UI refresh to
     ~3/sec. The old path ran a full search + status render per batch. */
  let batchTimer = null;
  let batchDirty = false;
  function ingestBatch(entries, rootLabel) {
    if (!entries || !entries.length) return;
    for (const raw of entries) {
      if (!raw.root) raw.root = rootLabel || 'This PC';
      if (!raw.rootPath) raw.rootPath = rootLabel || 'This PC';
      if (!raw.source) raw.source = 'native';
    }
    const delta = store.upsertEntries(entries, { deltas: true });
    noteEntriesChanged(delta);
    batchDirty = true;
    if (batchTimer) return;
    batchTimer = setTimeout(() => {
      batchTimer = null;
      if (!batchDirty) return;
      batchDirty = false;
      // Results view: refresh matches (throttled). Hero: counts only —
      // no full search/sort while the user is just watching it index.
      if (refs.app.dataset.mode === 'results') runSearch();
      else refreshMeta();
      refreshIndexStatus();
    }, 320);
  }

  function finishIndexing(rootLabel) {
    if (batchTimer) { clearTimeout(batchTimer); batchTimer = null; }
    batchDirty = false;
    const label = rootLabel || 'This PC';
    store.addRoot(label, {
      name: label === 'This PC' ? 'This PC' : (pathName(label) || label),
      source: 'native', lastIndexed: Date.now(),
      count: store.state.entries.length,
    });
    store.state.lastScan = Date.now();
    store.persist(true);
    runSearch(); renderHero(); refreshMeta(); renderScanScope();
    if (state.view === 'library') renderLibrary();
    warmIndex();
  }

  /* Watcher: bursts coalesce into one apply + one refresh. Query/selection
     preserved. Scan-progress batches are ingested ONLY when no bootstrap
     scan session owns them (previously both listeners ingested every
     batch — every scan paid double merge work). */
  let watcherStarted = false;
  let statusPoll = null;
  let watcherQueue = [];
  let watcherTimer = null;
  function flushWatcherQueue() {
    watcherTimer = null;
    if (!watcherQueue.length) return;
    const events = watcherQueue;
    watcherQueue = [];
    const delta = search.applyIndexEvent(store.state.entries, events, (n) => NS.describe(n).kind);
    if (!delta.changed) return;
    noteEntriesChanged(delta);
    store.persist();
    if (refs.app.dataset.mode === 'results') runSearch();
    else refreshMeta();
    refreshIndexStatus();
  }
  function startWatcher() {
    if (watcherStarted || !window.nova?.isDesktop) return;
    watcherStarted = true;
    let gotEvent = false;
    if (window.nova.onIndexChanged) {
      window.nova.onIndexChanged((event) => {
        gotEvent = true;
        state.watching = true;
        watcherQueue.push(event);
        if (!watcherTimer) watcherTimer = setTimeout(flushWatcherQueue, 250);
      });
    }
    if (window.nova.onScanProgress) {
      window.nova.onScanProgress((prog) => {
        if (state.scanSession) return; // bootstrap owns this scan's batches
        if (prog.entries && prog.entries.length) ingestBatch(prog.entries, prog.root || 'This PC');
        if (!prog.done) setIndexing(true, Math.max(prog.count || 0, store.state.entries.length));
        else { setIndexing(false); finishIndexing(prog.root || 'This PC'); }
      });
    }
    // Fallback: if event listening silently failed, poll index_status
    // gently. A count mismatch reloads the index once — never per poll
    // while a scan is already streaming the truth in.
    setTimeout(() => {
      if (gotEvent || !window.nova.indexStatus) return;
      let reloading = false;
      statusPoll = setInterval(async () => {
        if (document.hidden || reloading) return;
        const st = await window.nova.indexStatus().catch(() => null);
        if (!st || !st.ok) return;
        if (st.rootCounts) setRootCounts(st.rootCounts);
        const count = st.count != null ? st.count : st.indexed;
        if (count != null && count !== store.state.entries.length && !state.indexing && !state.scanSession) {
          reloading = true;
          try {
            const loaded = await window.nova.loadIndex().catch(() => null);
            if (loaded && loaded.entries && loaded.entries.length) {
              ingestNativeScan('This PC', { ...loaded, quiet: true });
            }
          } finally { reloading = false; }
        }
        if (st.paused != null) state.paused = !!st.paused;
        refreshIndexStatus();
      }, 15000);
    }, 4000);
  }

  function setRootCounts(counts) {
    if (!counts || typeof counts !== 'object') return;
    state.rootCounts = counts;
    renderScanScope();
  }

  async function ingestFileList(files, rootLabel) {
    const rootName = files[0]?.webkitRelativePath?.split('/')[0] || rootLabel;
    const list = files; // no cap
    const entries = [];
    let thumbs = 0;
    const stop = ui.toast(`Reading <b>${esc(rootName)}</b> · ${fmtNum(list.length)} files…`, 'info', 'refresh', 120000);
    for (const file of list) {
      const rel = file.webkitRelativePath || (file._rel && file._rel.replace(/^\/+/, '')) || `${rootName}/${file.name}`;
      const name = file.name;
      const dir = U.pathDir(rel);
      const hidden = /(^|[\\/])\./.test(name);
      if (hidden && !store.state.settings.showHidden) continue;
      const ext = U.fileExt(name);
      const entry = {
        id: 'b-' + U.hashString(rel.toLowerCase()),
        name,
        path: rel,
        dir,
        root: rootName,
        rootPath: rootName,
        ext,
        kind: 'file-ext',
        size: file.size,
        modified: file.lastModified || Date.now(),
        tags: [],
        starred: false,
        pinned: false,
        thumb: '',
        meta: {},
        source: 'browser',
        demo: false,
      };
      const desc = NS.describe(name);
      entry.kind = desc.kind;
      entry.color = desc.color;
      state.browserFiles.set(rel, file);
      if (desc.kind === 'image' && file.size < 6 * 1024 * 1024 && thumbs < 160) {
        try {
          entry.thumb = await readThumb(file);
          thumbs++;
        } catch {}
      }
      entries.push(entry);
    }
    stop();
    store.addRoot(rootName, { name: rootName, source: 'browser', count: entries.length, lastIndexed: Date.now() });
    const known = new Set(store.state.entries.map((e) => e.path));
    const fresh = entries.filter((e) => !known.has(e.path));
    store.state.entries.push(...fresh);
    noteEntriesChanged(null);
    store.persist(true);
    runSearch();
    renderHero();
    refreshMeta();
    renderScopes();
    if (state.view === 'library') renderLibrary();
    warmIndex();
    ui.toast(`Indexed <b>${fmtNum(fresh.length)}</b> entries from ${esc(rootName)}`, 'good', 'check');
  }

  function readThumb(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const size = 128;
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          const scale = Math.max(size / img.width, size / img.height);
          const w = img.width * scale;
          const h = img.height * scale;
          ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.72));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function importFiles(files) {
    if (!files.length) return;
    let added = 0;
    for (const file of files) {
      const desc = NS.describe(file.name);
      const hidden = /^\./.test(file.name);
      if (hidden && !store.state.settings.showHidden) continue;
      const entry = {
        id: 'm-' + U.hashString(file.name + file.size + file.lastModified + Math.random()),
        name: file.name,
        path: `Imported/${file.name}`,
        dir: 'Imported',
        root: 'Imported',
        ext: U.fileExt(file.name),
        kind: desc.kind,
        size: file.size,
        modified: file.lastModified || Date.now(),
        tags: [],
        starred: false,
        thumb: '',
        meta: {},
        source: 'manual',
        demo: false,
      };
      try {
        if (['image', 'video', 'audio'].includes(desc.kind) && file.size < 25 * 1024 * 1024) {
          entry.url = await readDataURL(file);
        } else if (desc.text && file.size < 512 * 1024) {
          entry.content = await file.text();
        }
        if (desc.kind === 'image' && file.size < 6 * 1024 * 1024) entry.thumb = await readThumb(file);
        state.browserFiles.set(entry.path, file);
      } catch (err) {
        console.warn('import read failed', err);
      }
      store.state.entries.push(entry);
      added++;
    }
    store.persist(true);
    setView('search', { keepQuery: true, silent: true });
    runSearch();
    ui.toast(added ? `Imported <b>${added}</b> file${added === 1 ? '' : 's'} into the local index` : 'No files imported', added ? 'good' : 'warn', 'download');
    renderHero();
    refreshMeta();
  }

  function readDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  function removeRoot(path) {
    const result = store.removeRoot(path);
    noteEntriesChanged(null);
    runSearch();
    renderHero();
    refreshMeta();
    if (state.view === 'library') renderLibrary();
    ui.renderRoots(rootHandlers);
    ui.toast(`Stopped indexing · removed ${fmtNum(result.removed)} entries`, 'info', 'trash');
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Drag & drop
     ═══════════════════════════════════════════════════════════════════════ */
  function bindDrop() {
    let depth = 0;
    const veil = refs.dropVeil;
    window.addEventListener('dragenter', (ev) => {
      if (!ev.dataTransfer || ![...ev.dataTransfer.types].includes('Files')) return;
      depth++;
      veil.classList.add('on');
    });
    window.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) veil.classList.remove('on');
    });
    window.addEventListener('dragover', (ev) => {
      if (ev.dataTransfer && [...ev.dataTransfer.types].includes('Files')) ev.preventDefault();
    });
    window.addEventListener('drop', async (ev) => {
      if (!ev.dataTransfer) return;
      const files = [...ev.dataTransfer.files];
      if (!files.length) return;
      ev.preventDefault();
      depth = 0;
      veil.classList.remove('on');
      const fancy = ev.dataTransfer.items && [...ev.dataTransfer.items].some((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()?.isDirectory);
      if (fancy) {
        const collected = [];
        const walkers = [...ev.dataTransfer.items].map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
        for (const entry of walkers) await walkEntry(entry, collected, 0);
        if (collected.length) { await ingestFileList(collected, 'Dropped'); return; }
      }
      importFiles(files);
    });
  }

  async function walkEntry(entry, out, depth) {
    if (!entry || depth > 64) return; // cycle guard only
    if (entry.isFile) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      if (file) {
        try { Object.defineProperty(file, '_rel', { value: entry.fullPath || '', configurable: true }); } catch {}
        out.push(file);
      }
      return;
    }
    if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const child of batch) await walkEntry(child, out, depth + 1);
      } while (batch.length);
    }
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Search chrome: toggles, syntax help, bookmarks, history
     ═══════════════════════════════════════════════════════════════════════ */
  function syncToggles() {
    const map = { tgRegex: 'regex', tgCase: 'caseSensitive', tgWhole: 'wholeWord', tgPath: 'matchPath' };
    for (const [id, key] of Object.entries(map)) {
      const btn = document.getElementById(id);
      if (btn) {
        btn.classList.toggle('on', !!state.toggles[key]);
        btn.setAttribute('aria-pressed', String(!!state.toggles[key]));
      }
    }
  }
  function setToggle(key, value) {
    state.toggles[key] = value;
    store.setSettings({ searchToggles: { ...state.toggles } });
    syncToggles();
    runSearch();
  }

  function bindSearchChrome() {
    const map = { tgRegex: 'regex', tgCase: 'caseSensitive', tgWhole: 'wholeWord', tgPath: 'matchPath' };
    for (const [id, key] of Object.entries(map)) {
      document.getElementById(id)?.addEventListener('click', () => setToggle(key, !state.toggles[key]));
    }
    ui.registerPopover('syntaxPop');
    ui.registerPopover('bookmarksPop');
    const syntaxList = document.getElementById('syntaxList');
    if (syntaxList) {
      syntaxList.innerHTML = search.SYNTAX_HELP.map(([code, desc]) =>
        `<button class="syntax-row" data-syntax="${esc(code)}"><code>${esc(code)}</code><span>${esc(desc)}</span></button>`).join('');
      syntaxList.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-syntax]');
        if (!btn) return;
        const insert = btn.dataset.syntax;
        refs.query.value = refs.query.value ? `${refs.query.value.trim()} ${insert}` : insert;
        state.query = refs.query.value;
        refs.btnClear.hidden = false;
        ui.hidePopovers();
        refs.query.focus();
        runSearch();
      });
    }
    const examples = document.getElementById('syntaxExamples');
    if (examples) {
      const chips = ['ext:pdf,mp4', 'size:>100mb', 'dm:thisweek', 'folder:photos', '*.mp4 -draft', 'regex:^IMG_\\d+'];
      examples.innerHTML = chips.map((c) => `<button class="syntax-chip" data-syntax="${esc(c)}">${esc(c)}</button>`).join('');
      examples.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-syntax]');
        if (btn) applyQuery(btn.dataset.syntax);
        ui.hidePopovers();
      });
    }
    document.getElementById('btnSyntax')?.addEventListener('click', (ev) => {
      ui.togglePopover('syntaxPop', ev.currentTarget);
    });
    document.getElementById('syntaxClose')?.addEventListener('click', () => ui.hidePopovers());
    document.getElementById('btnBookmarks')?.addEventListener('click', (ev) => {
      renderBookmarks();
      ui.togglePopover('bookmarksPop', ev.currentTarget);
    });
    document.getElementById('bookmarksClose')?.addEventListener('click', () => ui.hidePopovers());
    document.getElementById('btnSaveBookmark')?.addEventListener('click', saveBookmark);
    document.getElementById('bookmarkName')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') saveBookmark();
    });
    document.getElementById('btnRenameConfirm')?.addEventListener('click', confirmRename);
    document.getElementById('renameInput')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') confirmRename();
    });
  }

  function currentBookmark(name) {
    return search.makeBookmark({
      name: name || state.query || SCOPES.find((x) => x.id === state.scope)?.label || 'Saved search',
      query: state.query,
      scope: state.scope,
      sort: state.sort,
      chipKind: state.chipKind,
      dirFilter: state.dirFilter,
      filters: {
        sizes: [...state.filters.sizes], dates: [...state.filters.dates], flags: [...state.filters.flags],
      },
      toggles: { ...state.toggles },
    });
  }
  function saveBookmark() {
    const nameInput = document.getElementById('bookmarkName');
    const bm = store.addSaved(currentBookmark(nameInput ? nameInput.value.trim() : ''));
    if (nameInput) nameInput.value = '';
    renderBookmarks();
    ui.toast(`Saved search “${esc(bm.name)}”`, 'good', 'bookmark');
  }
  function applyBookmark(bm) {
    state.scope = bm.scope || 'everything';
    state.chipKind = bm.chipKind || null;
    state.dirFilter = bm.dirFilter || '';
    state.filters.sizes = new Set((bm.filters && bm.filters.sizes) || []);
    state.filters.dates = new Set((bm.filters && bm.filters.dates) || []);
    state.filters.flags = new Set((bm.filters && bm.filters.flags) || []);
    if (bm.toggles) { state.toggles = { ...state.toggles, ...bm.toggles }; syncToggles(); }
    if (bm.sort) setSort(bm.sort, { silent: true });
    renderScopes(); renderFilterBar(); syncFilterPopover();
    ui.hidePopovers();
    applyQuery(bm.query || '');
  }
  function renderBookmarks() {
    const list = document.getElementById('bookmarkList');
    if (list) {
      const saved = store.state.saved || [];
      list.innerHTML = saved.length ? saved.map((bm) => `
        <div class="bm-item">
          <button class="bm-apply" data-bm="${esc(bm.id)}">${icon('bookmark', { size: 13 })}
            <span><b>${esc(bm.name)}</b><small>${esc(bm.query || bm.scope || '')}</small></span></button>
          <button class="icon-btn tiny" data-bm-del="${esc(bm.id)}" title="Delete saved search">${icon('close', { size: 11 })}</button>
        </div>`).join('')
        : '<div class="bm-empty">No saved searches yet — type a query, name it, save it.</div>';
      list.querySelectorAll('[data-bm]').forEach((btn) => btn.addEventListener('click', () => {
        const bm = (store.state.saved || []).find((b) => b.id === btn.dataset.bm);
        if (bm) applyBookmark(bm);
      }));
      list.querySelectorAll('[data-bm-del]').forEach((btn) => btn.addEventListener('click', () => {
        store.removeSaved(btn.dataset.bmDel);
        renderBookmarks();
      }));
    }
    const hist = document.getElementById('historyList');
    if (hist) {
      const history = (store.state.history || []).slice(0, 12);
      hist.innerHTML = history.length ? history.map((h) => `
        <div class="bm-item">
          <button class="bm-apply" data-hist="${esc(h.query)}">${icon('history', { size: 13 })}
            <span><b>${esc(U.clampText(h.query, 40))}</b><small>${h.count != null ? fmtNum(h.count) + ' results · ' : ''}${fmtDate(h.ts, 'relative')}</small></span></button>
          <button class="icon-btn tiny" data-hist-del="${esc(h.id)}" title="Remove from history">${icon('close', { size: 11 })}</button>
        </div>`).join('')
        : '<div class="bm-empty">Searches you run (Enter) appear here.</div>';
      hist.querySelectorAll('[data-hist]').forEach((btn) => btn.addEventListener('click', () => {
        ui.hidePopovers();
        applyQuery(btn.dataset.hist);
      }));
      hist.querySelectorAll('[data-hist-del]').forEach((btn) => btn.addEventListener('click', () => {
        store.deleteHistory(btn.dataset.histDel);
        renderBookmarks();
        renderHistory();
      }));
    }
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Scan scope: all drives vs chosen folders
     ═══════════════════════════════════════════════════════════════════════ */
  let scopeCountsCache = { key: '', counts: [] };
  function scanPathCounts(paths) {
    // Shell-reported counts win; otherwise compute once per index version.
    const fromShell = paths.map((p) => state.rootCounts[p]);
    if (fromShell.every((c) => c != null)) return fromShell;
    if (state.indexing) return paths.map((p, i) => (fromShell[i] != null ? fromShell[i] : null));
    const key = `${store.indexVersion}|${paths.join('|')}`;
    if (scopeCountsCache.key !== key) {
      scopeCountsCache = { key, counts: search.countUnderPaths(store.state.entries, paths) };
    }
    return paths.map((p, i) => (fromShell[i] != null ? fromShell[i] : scopeCountsCache.counts[i]));
  }

  function renderScanScope() {
    const seg = document.getElementById('setScanScope');
    if (!seg) return;
    const scope = store.state.settings.scanScope;
    const paths = store.state.settings.scanPaths || [];
    const isDesktop = !!window.nova?.isDesktop;
    seg.querySelectorAll('[data-scan-scope]').forEach((btn) => {
      const val = btn.dataset.scanScope;
      btn.classList.toggle('active', scope === val);
      btn.setAttribute('aria-pressed', scope === val ? 'true' : 'false');
      if (val === 'all' && !isDesktop) {
        btn.disabled = true;
        btn.title = 'A browser cannot scan a whole PC — use the Nova desktop app for all drives';
      }
    });
    const note = document.getElementById('scanScopeNote');
    if (note) {
      note.textContent = !scope
        ? 'Choose what Nova indexes. Nothing scans until you pick.'
        : scope === 'all'
          ? 'Nova indexes every fixed drive. On a huge PC this is the heavy option — chosen folders are lighter.'
          : paths.length
            ? 'Nova indexes only these folders. Everything else on the PC is left alone.'
            : 'No folders chosen yet — add one and Nova indexes only that.';
    }
    const list = document.getElementById('scanPathList');
    if (list) {
      if (!paths.length) {
        list.innerHTML = '<div class="root-empty">No chosen folders yet.</div>';
      } else {
        const counts = scanPathCounts(paths);
        list.innerHTML = paths.map((p, i) => `
          <div class="root-line scan-path-line">
            <span class="rl-ic" data-icon="folder"></span>
            <span class="rl-text"><b>${esc(pathName(p) || p)}</b><small>${esc(p)}</small></span>
            <span class="rl-meta">${state.indexing && counts[i] == null ? 'Indexing…' : counts[i] != null ? `${fmtNum(counts[i])} files` : 'Not scanned yet'}</span>
            <button class="icon-btn tiny" data-scan-path-remove="${esc(p)}" title="Stop indexing this folder" aria-label="Remove ${esc(p)}">${icon('close', { size: 12 })}</button>
          </div>`).join('');
        ui.paintIcons(list);
      }
    }
    const addBtn = document.getElementById('btnAddScanPath');
    if (addBtn) {
      addBtn.disabled = scope === 'all';
      addBtn.title = scope === 'all'
        ? 'Switch to Choose folders first — then add the folders Nova should index'
        : 'Add a folder for Nova to index';
    }
  }

  function bindScanScope() {
    const seg = document.getElementById('setScanScope');
    if (!seg || seg._novaBound) return;
    seg._novaBound = true;
    seg.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-scan-scope]');
      if (!btn || btn.disabled) return;
      applyScanScope(btn.dataset.scanScope);
    });
    document.getElementById('btnAddScanPath')?.addEventListener('click', () => chooseScanFolders());
    document.getElementById('scanPathList')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-scan-path-remove]');
      if (btn) removeScanPathUI(btn.dataset.scanPathRemove);
    });
  }

  function showScopeChoice() {
    state.scopeChoice = true;
    if (state.view !== 'search') setView('search', { keepQuery: true, silent: true });
    renderHero();
    refreshMeta();
  }

  /**
   * Switch scope. folders: persist + tell the shell (stops any all-drive
   * scan) + prune the in-memory index to the chosen paths + scan them.
   * all: persist + tell the shell + start a gentle all-drives scan.
   * Switching to folders with no paths asks for folders first and changes
   * nothing if the picker is cancelled (never prune to an empty index
   * by accident).
   */
  async function applyScanScope(scope, opts = {}) {
    const prevScope = store.state.settings.scanScope;
    let paths = opts.paths || store.state.settings.scanPaths || [];
    if (scope === 'folders' && !paths.length && !opts.allowEmpty) {
      await chooseScanFolders({ firstRun: !prevScope });
      return;
    }
    store.setScanScope(scope, paths);
    paths = store.state.settings.scanPaths;
    state.scopeChoice = false;
    await NS.bootstrap.pushScanScope();
    if (scope === 'folders') {
      const delta = search.pruneToScanPaths(store.state.entries, paths);
      if (delta.removed) noteEntriesChanged(delta);
      // The whole-PC root no longer describes the index.
      delete store.state.roots[store.snapshotId('This PC')];
      for (const p of paths) store.addRoot(p, { name: pathName(p) || p, source: 'native' });
      store.persist(true);
      renderScanScope(); renderHero(); runSearch(); refreshMeta();
      ui.renderRoots(rootHandlers);
      const toScan = opts.scanPaths || paths;
      if (toScan.length && opts.scan !== false && window.nova?.isDesktop) {
        NS.bootstrap.scanPaths(toScan);
      } else if (toScan.length && opts.scan !== false && !window.nova?.isDesktop) {
        ui.toast('Folders chosen — index one to start searching it', 'info', 'folder');
      }
    } else {
      renderScanScope(); renderHero(); runSearch(); refreshMeta();
      if (opts.scan !== false && window.nova?.isDesktop) NS.bootstrap.scanThisPc();
    }
  }

  /** Native folder picker -> add to chosen paths (entering folders scope). */
  async function chooseScanFolders(opts = {}) {
    if (!window.nova?.isDesktop) {
      // Browser: the existing folder-grant flow is the picker.
      await indexFolders();
      renderScanScope();
      return;
    }
    const picked = await window.nova.pickFolders().catch(() => []);
    if (!picked || !picked.length) return; // cancelled: change nothing
    const before = store.state.settings.scanPaths || [];
    const merged = search.addScanPaths(before, picked);
    const added = merged.filter((p) => !before.includes(p));
    if (!added.length && store.state.settings.scanScope === 'folders') {
      ui.toast('That folder is already chosen', 'info', 'check');
      return;
    }
    await applyScanScope('folders', { paths: merged, scanPaths: added.length ? added : merged });
  }

  async function removeScanPathUI(path) {
    const paths = search.removeScanPath(store.state.settings.scanPaths, path);
    store.setScanScope('folders', paths);
    await NS.bootstrap.pushScanScope();
    const delta = search.pruneToScanPaths(store.state.entries, paths);
    if (delta.removed) noteEntriesChanged(delta);
    delete store.state.roots[store.snapshotId(path)];
    store.persist(true);
    renderScanScope(); renderHero(); runSearch(); refreshMeta();
    ui.renderRoots(rootHandlers);
    ui.toast(`Stopped indexing ${esc(pathName(path) || path)}`, 'info', 'folder');
  }

  /* Rescan respects the chosen scope — never silently whole-PC. */
  function rescanInScope() {
    const scope = store.state.settings.scanScope;
    const paths = store.state.settings.scanPaths || [];
    if (scope === 'folders') {
      if (paths.length && window.nova?.isDesktop) { NS.bootstrap.scanPaths(paths); return true; }
      chooseScanFolders();
      return true;
    }
    if (scope === 'all' && window.nova?.isDesktop) { NS.bootstrap.scanThisPc(); return true; }
    if (!scope) { showScopeChoice(); return true; }
    return false;
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Status bar + index controls + update check
     ═══════════════════════════════════════════════════════════════════════ */
  async function setPaused(paused) {
    state.paused = paused;
    store.state.indexOptions.paused = paused;
    store.persist();
    if (window.nova?.isDesktop) {
      const res = paused ? await window.nova.pauseIndex?.() : await window.nova.resumeIndex?.();
      if (res && res.ok === false) ui.toast('The desktop indexer did not accept that', 'warn', 'info');
    }
    refreshIndexStatus();
    ui.toast(paused ? 'Indexing paused — search still works' : 'Indexing resumed', 'info', paused ? 'pause' : 'play');
  }
  function bindStatusBar() {
    refs.btnPauseIndex?.addEventListener('click', () => setPaused(!state.paused));
  }

  function syncIndexOptionFields() {
    const o = store.state.indexOptions || {};
    const folders = document.getElementById('excludedFolders');
    const exts = document.getElementById('excludedExtensions');
    if (folders) folders.value = (o.excludedFolders || []).join('\n');
    if (exts) exts.value = (o.excludedExtensions || []).join(', ');
    refreshIndexStatus();
  }

  function bindIndexControls() {
    document.getElementById('btnIndexPc')?.addEventListener('click', () => {
      // Explicit "Index this PC" = choosing all drives.
      if (window.nova?.isDesktop) applyScanScope('all');
      else { ui.toast('Indexing this PC needs the desktop app — pick a folder here', 'info', 'drive'); indexFolders(); }
    });
    document.getElementById('btnRescan')?.addEventListener('click', async () => {
      if (window.nova?.isDesktop) { rescanInScope(); return; }
      const n = await NS.bootstrap.refreshKnownFolders();
      ui.toast(n ? `Rescanned ${n} folder${n === 1 ? '' : 's'}` : 'Nothing to rescan yet — index a folder first', n ? 'good' : 'info', 'refresh');
    });
    document.getElementById('btnPauseResume')?.addEventListener('click', () => setPaused(!state.paused));
    document.getElementById('btnApplyIndexOptions')?.addEventListener('click', async () => {
      const folders = document.getElementById('excludedFolders').value
        .split(/\n/).map((x) => x.trim()).filter(Boolean);
      const exts = document.getElementById('excludedExtensions').value
        .split(/[,\s]+/).map((x) => x.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
      store.state.indexOptions = {
        ...store.state.indexOptions,
        excludedFolders: folders,
        excludedExtensions: exts,
        includeHidden: !!store.state.settings.showHidden,
        includeSystem: !!store.state.settings.includeSystem,
      };
      store.persist(true);
      await NS.bootstrap.pushIndexOptions();
      ui.toast('Index options saved — they apply to the next scan', 'good', 'check');
    });
    document.getElementById('btnCheckUpdate')?.addEventListener('click', () => checkForUpdates());
    document.getElementById('btnInstallUpdate')?.addEventListener('click', () => installUpdate());
    document.getElementById('btnUpdateRelease')?.addEventListener('click', () => {
      const url = updateInfo?.url || 'https://github.com/Makerxm800/Nova/releases';
      if (window.nova?.openPath) window.nova.openPath(url);
      else window.open(url, '_blank', 'noreferrer');
    });
    document.getElementById('btnAboutUpdate')?.addEventListener('click', () => {
      ui.closeOverlay('aboutOverlay');
      ui.resetSettingsForm(); syncIndexOptionFields(); renderScanScope();
      ui.openOverlay('settingsOverlay');
      checkForUpdates();
    });
    // Live download/install progress from the Rust updater.
    window.nova?.onUpdateProgress?.((p) => paintUpdateProgress(p));
  }

  /* Silent updates: the desktop shell checks the real latest GitHub
     release, downloads + verifies the matching asset with progress,
     installs silently in place and relaunches. Portable/.deb copies get
     an honest manual download instead — never a silent conversion, and
     a failure leaves the working version untouched. The browser copy
     can only check and open the release page, and says so. */
  let updateState = 'idle';
  let updateInfo = null;

  function setUpdateState(next, info) {
    if (next !== updateState && !NS.update.canTransition(updateState, next)
        && !(next === 'checking' && !NS.update.isBusy(updateState))) {
      // Progress events can arrive out of order around a retry; the UI
      // follows the newest real state instead of freezing.
      if (NS.update.isBusy(updateState) && next === 'checking') return;
    }
    updateState = next;
    if (info) updateInfo = { ...(updateInfo || {}), ...info };
    paintUpdate();
  }

  function paintUpdate() {
    const status = document.getElementById('updateStatus');
    const current = document.getElementById('updateCurrent');
    const actions = document.getElementById('updateActions');
    const checkBtn = document.getElementById('btnCheckUpdate');
    const installBtn = document.getElementById('btnInstallUpdate');
    const label = document.getElementById('installUpdateLabel');
    const progress = document.getElementById('updateProgress');
    if (current) current.textContent = NS.version;
    if (status) status.textContent = NS.update.statusText(updateState, updateInfo, NS.version);
    const busy = NS.update.isBusy(updateState);
    if (checkBtn) {
      checkBtn.disabled = busy;
      checkBtn.innerHTML = updateState === 'error'
        ? '<span data-icon="refresh"></span>Try again'
        : '<span data-icon="refresh"></span>Check for updates';
      // Re-hydrate the icon span the same way boot does.
      checkBtn.querySelectorAll('[data-icon]').forEach((n) => { n.innerHTML = icon(n.dataset.icon, { size: 15 }); });
    }
    if (actions) actions.hidden = !(updateInfo?.latest && ['available','downloading','verifying','installing','restarting','error'].includes(updateState));
    if (installBtn) installBtn.disabled = busy;
    if (label) label.textContent = NS.update.installLabel(updateInfo);
    if (progress && !busy) progress.hidden = updateState !== 'manual';
  }

  function paintUpdateProgress(p) {
    if (!p || !p.state) return;
    const progress = document.getElementById('updateProgress');
    const fill = document.getElementById('updateFill');
    const meter = document.getElementById('updateMeter');
    const text = document.getElementById('updateProgressText');
    if (p.state === 'downloading' || p.state === 'verifying' || p.state === 'installing' || p.state === 'restarting') {
      setUpdateState(p.state, { latest: p.version || updateInfo?.latest });
    }
    if (progress) progress.hidden = false;
    const percent = Math.max(0, Math.min(100, Number(p.percent) || 0));
    if (fill) fill.style.width = `${p.state === 'downloading' ? percent : 100}%`;
    if (meter) meter.setAttribute('aria-valuenow', String(p.state === 'downloading' ? percent : 100));
    if (text) {
      text.textContent = p.state === 'downloading' && p.total
        ? `${percent}% · ${NS.update.formatBytes(p.downloaded)} of ${NS.update.formatBytes(p.total)}`
        : (p.message || '');
    }
  }

  async function checkForUpdates(opts = {}) {
    if (NS.update.isBusy(updateState)) return updateInfo;
    setUpdateState('checking');
    let info = null;
    try {
      if (window.nova?.checkUpdate) info = await window.nova.checkUpdate();
      if (!info || !info.ok || !info.latest) {
        const res = await fetch('https://api.github.com/repos/Makerxm800/Nova/releases/latest', {
          headers: { Accept: 'application/vnd.github+json' },
        });
        if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
        const data = await res.json();
        info = {
          ok: true,
          current: NS.version,
          latest: String(data.tag_name || '').replace(/^v/, ''),
          url: data.html_url,
          canSilent: false,
          installKind: 'browser',
          manualReason: 'This browser copy cannot install updates — open the release page to download the desktop app.',
        };
      }
    } catch (err) {
      setUpdateState('error', { error: `Could not check for updates (${String(err.message || err)}). You are on ${NS.version}.` });
      return null;
    }
    info.latest = String(info.latest || '').replace(/^v/, '');
    const newer = NS.update.isNewer(info.latest, NS.version) || info.updateAvailable;
    setUpdateState(newer ? 'available' : 'up-to-date', info);
    if (newer && opts.toast) {
      ui.toast(`Nova <b>${esc(info.latest)}</b> is available — Settings → Updates`, 'info', 'download');
    }
    return info;
  }

  async function installUpdate() {
    if (NS.update.isBusy(updateState)) return;
    if (!window.nova?.installUpdate) {
      // Browser/standalone: honest manual route only.
      const url = updateInfo?.url || 'https://github.com/Makerxm800/Nova/releases';
      window.open(url, '_blank', 'noreferrer');
      return;
    }
    setUpdateState('downloading');
    const result = await window.nova.installUpdate();
    if (!result || result.ok === false || result.state === 'error') {
      setUpdateState('error', { error: (result && result.error) || 'Update failed. Your current version is unchanged.' });
      ui.toast('Update failed — your current Nova is unchanged', 'warn', 'info');
      return;
    }
    if (result.state === 'restarting') {
      setUpdateState('restarting', result);
      ui.toast(`Installing Nova <b>${esc(result.latest || '')}</b> — restarting…`, 'good', 'download');
      return; // the shell exits Nova; the helper installs + relaunches
    }
    if (result.state === 'manual') {
      setUpdateState('manual', result);
      ui.toast('Update downloaded — finish it from the file Nova showed you', 'good', 'download');
      return;
    }
    if (result.state === 'up-to-date') setUpdateState('up-to-date', result);
  }

  /* Auto-check on launch (opt-in toggle, default off): check only,
     never install without Haidar's tap. */
  function maybeAutoCheckUpdates() {
    if (!store.state.settings.autoCheckUpdates) return;
    setTimeout(() => checkForUpdates({ toast: true }), 4000);
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Command palette
     ═══════════════════════════════════════════════════════════════════════ */
  const COMMANDS = [
    { id: 'index', title: 'Index a folder', sub: 'Scan names, formats and metadata locally', icon: 'drive', key: `${modKey}O`, run: () => indexFolders() },
    { id: 'import', title: 'Import files', sub: 'Add individual files to the index', icon: 'download', key: `${modKey}I`, run: () => refs.fileInput.click() },
    { id: 'library', title: 'Open Library', sub: 'Roots, folders and coverage', icon: 'layers', key: `${modKey}2`, run: () => setView('library') },
    { id: 'layout', title: 'Toggle list / grid', sub: 'Switch result layout', icon: 'grid', key: `${modKey}1`, run: () => { state.layout = state.layout === 'list' ? 'grid' : 'list'; store.setSettings({ layout: state.layout }); $$('.results-tools [data-layout]').forEach((b) => b.classList.toggle('active', b.dataset.layout === state.layout)); if (state.run) renderResults(state.run); } },
    { id: 'theme', title: 'Toggle theme', sub: 'Dark ↔ light', icon: 'moon', key: `${modKey}⇧L`, run: () => { store.setSettings({ theme: document.documentElement.dataset.theme === 'light' ? 'dark' : 'light' }); applyTheme(); } },
    { id: 'filters', title: 'Open filters', sub: 'Size, dates and flags', icon: 'filter', key: `${modKey}F`, run: () => { syncFilterPopover(); ui.togglePopover('filterPop', refs.btnFilters); } },
    { id: 'settings', title: 'Open settings', sub: 'Appearance, search and privacy', icon: 'settings', key: `${modKey},`, run: () => { ui.resetSettingsForm(); syncIndexOptionFields(); renderScanScope(); ui.renderRoots(rootHandlers); ui.openOverlay('settingsOverlay'); } },
    { id: 'shortcuts', title: 'Keyboard shortcuts', sub: 'The full map', icon: 'command', key: '?', run: () => ui.openOverlay('shortcutsOverlay') },
    { id: 'history', title: 'Clear search history', sub: 'Wipe local history and recent views', icon: 'history', run: () => { store.clearHistory(); ui.toast('History cleared', 'good', 'history'); } },
    { id: 'rescan', title: 'Rescan', sub: 'Re-walk what Nova indexes (all drives or chosen folders)', icon: 'refresh', run: async () => {
      if (window.nova?.isDesktop) { rescanInScope(); return; }
      const n = await NS.bootstrap.refreshKnownFolders();
      ui.toast(n ? `Rescanned ${n} folder${n === 1 ? '' : 's'}` : 'Index a folder first — there is nothing to rescan yet', n ? 'good' : 'info', 'refresh');
    } },
    { id: 'bookmarks', title: 'Saved searches', sub: 'Bookmarks and search history', icon: 'bookmark', run: () => { renderBookmarks(); ui.togglePopover('bookmarksPop', document.getElementById('btnBookmarks')); } },
    { id: 'syntax', title: 'Search syntax', sub: 'ext: size: dm: path: regex: and more', icon: 'syntax', key: `${modKey}/`, run: () => ui.togglePopover('syntaxPop', document.getElementById('btnSyntax')) },
    { id: 'pause', title: 'Pause / resume indexing', sub: 'Search keeps working either way', icon: 'pause', run: () => setPaused(!state.paused) },
    { id: 'update', title: 'Check for updates', sub: 'Silent update from the latest GitHub release', icon: 'refresh', run: () => { ui.resetSettingsForm(); syncIndexOptionFields(); renderScanScope(); ui.openOverlay('settingsOverlay'); checkForUpdates(); } },
    { id: 'recent', title: 'Recently opened', sub: 'Files you opened from Nova', icon: 'history', run: () => { state.scope = 'recent'; renderScopes(); renderFilterBar(); runSearch(); } },
    { id: 'clear', title: 'Clear the index', sub: 'Forget every indexed file and folder', icon: 'trash', run: () => {
      store.clearAll();
      noteEntriesChanged(null);
      runSearch(); renderHero(); refreshMeta(); renderScopes();
      if (state.view === 'library') renderLibrary();
      ui.toast('Index cleared — this PC holds nothing until you index again', 'info', 'trash');
    } },
  ];

  let paletteItems = [];
  let paletteIndex = 0;

  let paletteTimer = null;
  function bindPalette() {
    refs.paletteInput.addEventListener('input', () => {
      clearTimeout(paletteTimer);
      paletteTimer = setTimeout(renderPalette, 60);
    });
    refs.paletteInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); movePalette(1); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); movePalette(-1); }
      else if (ev.key === 'Enter') { ev.preventDefault(); runPalette(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); closePalette(); }
    });
    refs.paletteOverlay.addEventListener('click', (ev) => { if (ev.target === refs.paletteOverlay) closePalette(); });
  }

  function openPalette() {
    document.body.classList.add('overlay-open');
    refs.paletteOverlay.hidden = false;
    refs.paletteInput.value = '';
    refs.paletteInput.focus();
    renderPalette();
  }

  function closePalette() {
    refs.paletteOverlay.hidden = true;
    document.body.classList.remove('overlay-open');
  }

  function renderPalette() {
    const q = refs.paletteInput.value.trim();
    const nq = search.normalize(q);
    const cmds = COMMANDS.filter((c) => !nq || search.normalize(c.title + ' ' + c.sub).includes(nq));
    const files = q
      ? search.run(store.state.entries, q, { sort: 'date', limit: 5 }).results
      : (state.run?.results || []).slice(0, 5);
    paletteItems = [
      ...cmds.map((c) => ({ type: 'cmd', title: c.title, sub: c.sub, icon: c.icon, key: c.key, run: c.run })),
      ...files.map((f) => ({
        type: 'file', title: f.entry.name, sub: `${parentFolder(f.entry)} · ${fmtBytes(f.entry.size)}`,
        icon: NS.kindOf(f.entry).icon, entry: f.entry,
        run: () => { closePalette(); state.activeId = f.entry.id; openPreview(f.entry); },
      })),
    ];
    if (!paletteItems.length) {
      refs.paletteList.innerHTML = '<div class="pal-empty">No commands or files match that.</div>';
      paletteIndex = 0;
      return;
    }
    paletteIndex = clamp(paletteIndex, 0, paletteItems.length - 1);
    let html = '';
    const cmdCount = paletteItems.filter((i) => i.type === 'cmd').length;
    paletteItems.forEach((item, i) => {
      if (i === 0) html += '<div class="pal-group-label">Commands</div>';
      if (i === cmdCount) html += '<div class="pal-group-label">Files</div>';
      html += `<button class="pal-item ${i === paletteIndex ? 'active' : ''}" data-pal="${i}">
        <span class="pal-ic">${icon(item.icon, { size: 15 })}</span>
        <span class="pal-text"><b>${highlightText(item.title, q)}</b><small>${esc(item.sub)}</small></span>
        ${item.key ? `<kbd>${esc(item.key)}</kbd>` : ''}
      </button>`;
    });
    refs.paletteList.innerHTML = html;
    refs.paletteList.querySelectorAll('[data-pal]').forEach((btn) => btn.addEventListener('click', () => {
      paletteIndex = Number(btn.dataset.pal);
      runPalette();
    }));
  }

  function movePalette(delta) {
    if (!paletteItems.length) return;
    paletteIndex = (paletteIndex + delta + paletteItems.length) % paletteItems.length;
    refs.paletteList.querySelectorAll('.pal-item').forEach((n, i) => {
      n.classList.toggle('active', i === paletteIndex);
      if (i === paletteIndex) n.scrollIntoView({ block: 'nearest' });
    });
  }

  function runPalette() {
    const item = paletteItems[paletteIndex];
    if (!item) return;
    item.run();
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Keyboard
     ═══════════════════════════════════════════════════════════════════════ */
  function bindKeyboard() {
    document.addEventListener('keydown', (ev) => {
      const typing = U.isTypingTarget(document.activeElement);
      const mod = isMac ? ev.metaKey : ev.ctrlKey;
      const key = ev.key.toLowerCase();

      // Lightbox handles itself.
      if (document.getElementById('lightbox')?.hidden === false) return;

      if (ev.key === 'Escape') {
        const openPop = ['syntaxPop', 'bookmarksPop', 'filterPop', 'sortPop', 'ctxMenu']
          .some((id) => { const n = document.getElementById(id); return n && !n.hidden; });
        if (openPop) { ui.hidePopovers(); ev.preventDefault(); return; }
        if (ui.anyOverlayOpen()) {
          // Overlays own Escape: close the top sheet without touching the query.
          ui.closeTopOverlay();
          ev.preventDefault();
          return;
        }
        if (!refs.paletteOverlay.hidden) { closePalette(); return; }
        if (!refs.preview.hidden) { closePreview(); return; }
        if (state.multi.size) { state.multi.clear(); updateSelectionBar(); paintActive(); return; }
        return;
      }

      if (mod && key === 'k' && !ev.shiftKey) { ev.preventDefault(); openPalette(); return; }
      if (mod && ev.key === '/') { ev.preventDefault(); ui.togglePopover('syntaxPop', document.getElementById('btnSyntax')); return; }
      if (mod && ev.key === ',') { ev.preventDefault(); ui.resetSettingsForm(); syncIndexOptionFields(); renderScanScope(); ui.renderRoots(rootHandlers); ui.openOverlay('settingsOverlay'); return; }
      if (mod && key === 'o') { ev.preventDefault(); indexFolders(); return; }
      if (mod && key === 'i' && !ev.shiftKey) { ev.preventDefault(); refs.fileInput.click(); return; }
      if (mod && key === 'f') { ev.preventDefault(); if (state.view === 'search' && $('#app').dataset.mode === 'hero') { applyQuery(''); } syncFilterPopover(); ui.togglePopover('filterPop', refs.btnFilters); return; }
      if (mod && key === '1') { ev.preventDefault(); state.layout = state.layout === 'list' ? 'grid' : 'list'; store.setSettings({ layout: state.layout }); $$('.results-tools [data-layout]').forEach((b) => b.classList.toggle('active', b.dataset.layout === state.layout)); if (state.run) renderResults(state.run); return; }
      if (mod && key === '2') { ev.preventDefault(); setView('library'); return; }
      if (mod && key === 'a' && typing) return;
      if (mod && key === 'c' && !typing && state.activeId) {
        ev.preventDefault();
        const entry = entryById(state.activeId);
        if (entry) copyPath(entry);
        return;
      }
      if (mod && key === 'l' && !ev.shiftKey) { ev.preventDefault(); refs.query.focus(); refs.query.select(); return; }
      if ((ev.key === 'Delete' || (ev.key === 'Backspace' && mod)) && !typing && state.activeId) {
        ev.preventDefault();
        const entry = entryById(state.activeId);
        const row = refs.list.querySelector(`[data-id="${state.activeId}"]`);
        const r = row ? row.getBoundingClientRect() : { left: 90, top: 120, right: 320, bottom: 148 };
        deleteEntry(entry, r);
        return;
      }
      if (mod && ev.shiftKey && key === 'l') { ev.preventDefault(); store.setSettings({ theme: document.documentElement.dataset.theme === 'light' ? 'dark' : 'light' }); applyTheme(); ui.resetSettingsForm(); return; }

      if (ev.key === '/' && !typing) { ev.preventDefault(); refs.query.focus(); return; }
      if (ev.key === '?' && !typing) { ev.preventDefault(); ui.openOverlay('shortcutsOverlay'); return; }
      if (typing) return;

      if (ev.key === 'ArrowDown') { ev.preventDefault(); moveActive(1); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); moveActive(-1); return; }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const entry = entryById(state.activeId);
        if (ev.metaKey || ev.ctrlKey) { if (entry) openEntry(entry); return; }
        if (refs.preview.hidden) { selectActive(true); } else if (entry) openEntry(entry);
        return;
      }
      if (ev.key === ' ') {
        ev.preventDefault();
        const entry = entryById(state.activeId);
        if (entry) peek(entry);
        return;
      }
      if (key === 's') {
        const entry = entryById(state.activeId);
        if (entry) toggleStar(entry.id);
        return;
      }
      if (key === 'o') {
        const entry = entryById(state.activeId);
        if (entry) openEntry(entry);
        return;
      }
      if (key === 'g') { state.layout = state.layout === 'list' ? 'grid' : 'list'; store.setSettings({ layout: state.layout }); $$('.results-tools [data-layout]').forEach((b) => b.classList.toggle('active', b.dataset.layout === state.layout)); if (state.run) renderResults(state.run); return; }
      if (ev.key === 'Home') { ev.preventDefault(); moveActive(-9999); return; }
      if (ev.key === 'End') { ev.preventDefault(); moveActive(9999); return; }
      if (ev.key === 'PageDown') { ev.preventDefault(); moveActive(8); return; }
      if (ev.key === 'PageUp') { ev.preventDefault(); moveActive(-8); return; }
    }, false);

    document.addEventListener('keydown', (ev) => {
      if (!refs.paletteOverlay.hidden && ev.key === 'Escape') closePalette();
    });
    // Close overlays when clicking their backdrop handled in ui.js.
  }

  function renderHistory() {
    const wrap = $('#heroHistory');
    if (!wrap) return;
    const history = (store.state.history || []).slice(0, 4);
    if (!history.length || !store.state.settings.rememberHistory) {
      wrap.hidden = true;
      wrap.innerHTML = '';
      return;
    }
    wrap.hidden = false;
    wrap.innerHTML = `<span class="hh-label">${icon('history', { size: 12 })}Recent searches</span>`
      + history.map((h) => `<button class="hh-chip" data-history="${esc(h.query)}" title="Run this search again">${esc(U.clampText(h.query, 34))}<i>${h.count}</i><button class="hh-x" data-history-drop="${esc(h.id)}" aria-label="Remove">${icon('close', { size: 8 })}</button></button>`).join('');
    wrap.querySelectorAll('[data-history]').forEach((btn) => btn.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-history-drop]')) return;
      applyQuery(btn.dataset.history);
    }));
    wrap.querySelectorAll('[data-history-drop]').forEach((btn) => btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      store.deleteHistory(btn.dataset.historyDrop);
      renderHistory();
    }));
  }

  /* ═══════════════════════════════════════════════════════════════════════
     Misc
     ═══════════════════════════════════════════════════════════════════════ */
  function bindChrome() {
    // settings handlers
    ui.initSettings({
      applyTheme,
      applyDensity,
      refresh: () => { noteEntriesChanged(null); runSearch(); renderHero(); refreshMeta(); renderScanScope(); },
      indexFolders,
      settingChanged: (key) => {
        if (key === 'reducedMotion') applyDensity();
        if (key === 'showHidden' || key === 'includeSystem') {
          store.state.indexOptions.includeHidden = !!store.state.settings.showHidden;
          store.state.indexOptions.includeSystem = !!store.state.settings.includeSystem;
          store.persist();
          NS.bootstrap.pushIndexOptions();
          ui.resetSettingsForm();
          runSearch();
        }
      },
    });
    ui.renderRoots(rootHandlers);
    const versionTag = $('#versionTag');
    if (versionTag) versionTag.textContent = NS.version;
    // settings roots group refresh whenever opened
    $('#btnSettings')?.addEventListener('click', () => ui.renderRoots(rootHandlers));
    // apply persisted layout
    $$('.results-tools [data-layout]').forEach((b) => b.classList.toggle('active', b.dataset.layout === state.layout));
    setSort(state.sort, { silent: true });
  }

  NS.app = {
    state, runSearch, setView, applyQuery, openPreview, closePreview, openPalette, renderHistory,
    focusSearch: () => { refs.query.focus(); },
    indexFolders, importFiles, refreshMeta, renderLibrary, boot,
    ingestFiles: (files, label) => ingestFileList(files, label || 'Folder'),
    ingestBatch, finishIndexing, startWatcher, setIndexing, refreshIndexStatus,
    renderScanScope, showScopeChoice, applyScanScope, chooseScanFolders, setRootCounts,
    setScanSession: (on) => { state.scanSession = !!on; },
    afterIndexRestore: () => { noteEntriesChanged(null); runSearch(); renderHero(); refreshMeta(); renderFilterBar(); warmIndex(); },
    ingestNativeScan: (label, result) => {
      // Accept a synthetic folder label so whole-PC scans reuse the same mapper.
      ingestNativeScan(label, result);
      return (result.entries || []).length;
    },
    scanThisPc: () => (NS.bootstrap ? NS.bootstrap.scanThisPc() : null),
    refreshFolders: refreshDirectoryRoots,
  };

  NS.build = '2026-11-12.r1';
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
