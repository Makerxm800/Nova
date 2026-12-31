/* =========================================================================
   NOVA SEARCH — store.js
   Local-first persistence: settings, pins, history, saved searches, the index
   of folders on this machine, and a tiny IndexedDB wrapper for previews.
   ========================================================================= */
(function () {
  'use strict';
  const NS = window.Nova;
  const { el } = NS.util;

  /* ---------------------------- tiny IDB ---------------------------------- */
  const DB_NAME = 'nova-search';
  const DB_VERSION = 1;
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
        if (!db.objectStoreNames.contains('thumbs')) db.createObjectStore('thumbs');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  async function idbPut(store, key, value) {
    const db = await openDB();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch { resolve(false); }
    });
  }

  async function idbGet(store, key) {
    const db = await openDB();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(store, 'readonly');
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
  }

  async function idbDel(store, key) {
    const db = await openDB();
    if (!db) return;
    try {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
    } catch {}
  }

  async function idbClear(store) {
    const db = await openDB();
    if (!db) return;
    try {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
    } catch {}
  }

  /* ------------------------------ library --------------------------------- */
  /* No sample data. Nova is a view of the machine it runs on: the library is
     whatever folders the user indexed, and nothing else. */
  function seedEntries() { return []; }

  /* ------------------------------ defaults -------------------------------- */
  const KEY = 'nova-search:v2';
  const SCHEMA = 2;

  function defaults() {
    return {
      schema: SCHEMA,
      settings: {
        theme: 'system',          // Light / Dark / Device — fresh installs follow the device
        accent: 'violet',
        density: 'cozy',
        textSize: 'normal',
        showHidden: false,        // consequential toggles start OFF
        includeSystem: false,
        layout: 'list',
        reducedMotion: false,
        rememberHistory: true,
        autoCheckUpdates: false, // check GitHub on launch (never auto-install)
        // What Nova indexes: 'all' drives | 'folders' (scanPaths only) |
        // null = never chosen (first run asks; never auto-scan a whole PC).
        scanScope: null,
        scanPaths: [],
        searchToggles: { regex: false, caseSensitive: false, wholeWord: false, matchPath: true },
      },
      indexOptions: {
        excludedFolders: [],
        excludedExtensions: [],
        includeHidden: false,
        includeSystem: false,
        paused: false,
      },
      runCounts: {},              // path -> {count, last}  (Everything-style run count)
      lastScan: 0,
      pins: [],
      saved: [],
      history: [],
      recentViews: [],
      roots: {},
      manual: [],
      entries: [],
      meta: { createdAt: Date.now() },
    };
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return defaults();
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.schema !== SCHEMA) return defaults();
      const fresh = defaults();
      parsed.settings = { ...fresh.settings, ...parsed.settings };
      parsed.entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      /* Migration: earlier builds shipped a demo library (ids demo-*, demo:true).
         This build is real-machine-only, so drop any leftovers on load. */
      parsed.entries = parsed.entries.filter((e) => e && !e.demo && !String(e.id || '').startsWith('demo-'));
      const alive = new Set(parsed.entries.map((e) => e.id));
      parsed.pins = (Array.isArray(parsed.pins) ? parsed.pins : []).filter((id) => alive.has(id));
      parsed.saved = (Array.isArray(parsed.saved) ? parsed.saved : []).filter((s2) => !/demo/i.test(String(s2 && s2.q || '')));
      parsed.roots = parsed.roots && typeof parsed.roots === 'object' ? parsed.roots : {};
      parsed.saved = Array.isArray(parsed.saved) ? parsed.saved : [];
      parsed.history = Array.isArray(parsed.history) ? parsed.history : [];
      parsed.recentViews = Array.isArray(parsed.recentViews) ? parsed.recentViews : [];
      parsed.pins = Array.isArray(parsed.pins) ? parsed.pins : [];
      parsed.runCounts = parsed.runCounts && typeof parsed.runCounts === 'object' ? parsed.runCounts : {};
      parsed.indexOptions = { ...fresh.indexOptions, ...(parsed.indexOptions || {}) };
      parsed.lastScan = parsed.lastScan || 0;
      parsed.settings.searchToggles = { ...fresh.settings.searchToggles, ...(parsed.settings.searchToggles || {}) };
      // Scan scope migration: pre-scope installs have no stored choice.
      // Keep null here — bootstrap resolves it once it knows whether a
      // persistent index exists (existing index => 'all' on desktop).
      if (parsed.settings.scanScope !== 'all' && parsed.settings.scanScope !== 'folders') {
        parsed.settings.scanScope = null;
      }
      parsed.settings.scanPaths = Array.isArray(parsed.settings.scanPaths)
        ? [...new Set(parsed.settings.scanPaths.filter((p) => typeof p === 'string' && p.trim()))]
        : [];
      return parsed;
    } catch {
      return defaults();
    }
  }

  const state = load();

  /* Wipe every indexed entry and root, keeping preferences (including the
     scan-scope choice — clearing the index is not un-choosing folders). */
  function clearAll() {
    state.entries = [];
    state.roots = {};
    state.pins = [];
    state.recentViews = [];
    state.saved = [];
    state.history = [];
    state.runCounts = {};
    state.lastScan = 0;
    idbClear('files');
    persist(true);
  }

  let saveTimer = null;
  let idbTimer = null;
  /* Persistence with NO index cap: preferences/bookmarks/history/run-counts
     go to localStorage; the entry index itself (however large — a whole PC)
     goes to IndexedDB, whole. On desktop the Rust side owns the persistent
     index (load_index) and this is just the browser/standalone mirror.
     Blob: URLs and extracted text are session-only and stripped on save. */
  function persistableEntries() {
    return state.entries.map((e) => {
      if (!e.url && e.content == null) return e;
      const copy = { ...e };
      if (copy.url && String(copy.url).startsWith('blob:')) delete copy.url;
      if (copy.content != null && String(copy.content).length > 65536) delete copy.content;
      return copy;
    });
  }
  function saveEntriesIDB() {
    // Desktop: the Rust side owns the persistent index (load_index). Mirroring
    // 500k+ entries into IndexedDB on every watcher burst was pure lag/GC —
    // a whole-index structured clone seconds after every change.
    if (window.nova && window.nova.isDesktop) return;
    clearTimeout(idbTimer);
    // Browser mirror: coalesce hard. Persisting is O(index); doing it 600ms
    // after every batch/event made indexing fight itself.
    idbTimer = setTimeout(() => { idbPut('files', 'index', persistableEntries()); }, 4000);
  }
  async function loadEntriesIDB() {
    const saved = await idbGet('files', 'index');
    if (Array.isArray(saved) && saved.length && !state.entries.length) {
      state.entries = saved.filter((e) => e && e.path && !e.demo);
      return state.entries.length;
    }
    return 0;
  }
  function notifySaved() {
    try { window.dispatchEvent(new CustomEvent('nova:saved')); } catch {}
  }
  function persist(immediate = false) {
    const write = () => {
      saveTimer = null;
      try {
        const { entries, ...rest } = state;
        localStorage.setItem(KEY, JSON.stringify({ ...rest, entries: [] }));
        notifySaved();
      } catch (err) {
        console.warn('Nova: could not persist preferences', err);
      }
      saveEntriesIDB();
    };
    if (immediate) { clearTimeout(saveTimer); write(); }
    else if (!saveTimer) saveTimer = setTimeout(write, 350);
  }

  function snapshotId(pathstr) {
    return 'root-' + NS.util.hashString(String(pathstr || '').toLowerCase());
  }

  function getRoot(pathstr) {
    return state.roots[snapshotId(pathstr)] || null;
  }

  function addRoot(pathstr, opts = {}) {
    const id = snapshotId(pathstr);
    const root = {
      id,
      path: pathstr,
      name: NS.util.pathName(pathstr) || pathstr,
      count: 0,
      indexed: 0,
      lastIndexed: 0,
      source: opts.source || 'native',
      ...state.roots[id],
      ...opts,
    };
    state.roots[id] = root;
    persist();
    return root;
  }

  function removeRoot(pathstr) {
    const id = snapshotId(pathstr);
    const root = state.roots[id];
    state.roots[id] = undefined;
    delete state.roots[id];
    const remove = new Set();
    for (const e of state.entries) {
      if ((e.rootPath === pathstr || e.path === pathstr || e.path.startsWith(pathstr + '\\') || e.path.startsWith(pathstr + '/'))) {
        remove.add(e.id);
      }
    }
    state.entries = state.entries.filter((e) => !remove.has(e.id));
    persist();
    return { root, removed: remove.size };
  }

  function nativeEntries() {
    return state.entries.filter((e) => e.source !== 'manual');
  }

  function removeEntries(ids) {
    const set = new Set(ids);
    state.entries = state.entries.filter((e) => !set.has(e.id));
  }

  function upsertEntries(entries, opts = {}) {
    if (NS.search && NS.search.mergeEntries) {
      return NS.search.mergeEntries(state.entries, entries, (name) => NS.describe(name).kind, opts);
    }
    const byPath = new Map(state.entries.map((e) => [e.path, e]));
    for (const e of entries) {
      const existing = byPath.get(e.path);
      if (existing) Object.assign(existing, e, { id: existing.id });
      else { state.entries.push(e); byPath.set(e.path, e); }
    }
    return { added: 0, updated: 0, total: state.entries.length };
  }

  /* ---------------------------- manual entries ---------------------------- */

  /* id -> entry, rebuilt only when the index version/length changes.
     Star/tag/pin used to linear-scan a whole-PC index per click. */
  let idCache = null;
  let idCacheKey = '';
  function entryById(id) {
    const key = `${indexVersion}|${state.entries.length}`;
    if (!idCache || idCacheKey !== key) {
      idCache = new Map();
      for (const e of state.entries) if (e.id) idCache.set(e.id, e);
      idCacheKey = key;
    }
    return idCache.get(id) || null;
  }

  function toggleStar(id) {
    const entry = entryById(id);
    if (!entry) return false;
    entry.starred = !entry.starred;
    persist();
    return entry.starred;
  }

  function addTag(id, tag) {
    const entry = entryById(id);
    if (!entry) return;
    entry.tags = Array.from(new Set([...(entry.tags || []), tag]));
    persist();
  }

  function removeTag(id, tag) {
    const entry = entryById(id);
    if (!entry) return;
    entry.tags = (entry.tags || []).filter((t) => t !== tag);
    persist();
  }

  function togglePin(id) {
    const has = state.pins.includes(id);
    state.pins = has ? state.pins.filter((p) => p !== id) : [id, ...state.pins];
    const pinnedEntry = entryById(id);
    if (pinnedEntry) pinnedEntry.pinned = !has;
    persist();
    return !has;
  }

  function touchRecent(id) {
    state.recentViews = [id, ...state.recentViews.filter((x) => x !== id)].slice(0, 40);
    persist();
  }

  function logSearch(record) {
    if (!record.query || !record.query.trim()) return;
    state.history = NS.search
      ? NS.search.addHistory(state.history, record)
      : [{ ...record, id: NS.util.uid(), ts: Date.now() }, ...state.history].slice(0, 60);
    persist();
  }

  function recordRun(entry) {
    if (!entry || !entry.path) return;
    if (NS.search) NS.search.recordRun(state.runCounts, entry.path);
    else state.runCounts[entry.path] = { count: ((state.runCounts[entry.path] || {}).count || 0) + 1, last: Date.now() };
    entry.runCount = state.runCounts[entry.path].count;
    entry.lastOpened = state.runCounts[entry.path].last;
    touchRecent(entry.id);
    persist();
  }

  function clearHistory() {
    state.history = [];
    state.recentViews = [];
    persist();
  }

  function deleteHistory(id) {
    state.history = state.history.filter((h) => h.id !== id);
    persist();
  }

  function addSaved(entry) {
    state.saved = NS.search ? NS.search.addBookmark(state.saved, entry) : [{ id: NS.util.uid(), created: Date.now(), ...entry }, ...state.saved];
    persist();
    return state.saved[0];
  }

  function removeSaved(id) {
    state.saved = state.saved.filter((s) => s.id !== id);
    persist();
  }

  /* Persist the scan-scope choice: {scanScope:'all'|'folders'|null, scanPaths:[]}. */
  function setScanScope(scope, paths) {
    state.settings.scanScope = scope === 'all' || scope === 'folders' ? scope : null;
    if (Array.isArray(paths)) {
      state.settings.scanPaths = NS.search && NS.search.addScanPaths
        ? NS.search.addScanPaths([], paths)
        : [...new Set(paths.filter(Boolean))];
    }
    persist(true);
    return { scanScope: state.settings.scanScope, scanPaths: state.settings.scanPaths };
  }

  function setSettings(patch) {
    state.settings = { ...state.settings, ...patch };
    persist();
    return state.settings;
  }

  let indexVersion = 0;
  let folderCache = null;
  let folderCacheVersion = -1;
  /* The app calls this whenever entries change (ingest/watcher/prune) so
     O(index) summaries recompute once per change, not once per render. */
  function noteIndexChanged() { indexVersion++; }
  function folderSummary() {
    if (folderCache && folderCacheVersion === indexVersion) return folderCache;
    const folders = new Map();
    for (const e of state.entries) {
      if (!e.dir) continue;
      const key = e.dir;
      const rec = folders.get(key) || { path: key, name: NS.util.pathName(key) || key, count: 0, size: 0, kinds: new Map() };
      rec.count++;
      rec.size += e.size || 0;
      rec.entries = (rec.entries || 0);
      rec.kinds.set(e.kind, (rec.kinds.get(e.kind) || 0) + 1);
      folders.set(key, rec);
    }
    folderCache = folders;
    folderCacheVersion = indexVersion;
    return folders;
  }

  NS.store = {
    state, persist, load, clearAll, seedEntries,
    snapshotId, getRoot, addRoot, removeRoot, nativeEntries, removeEntries, upsertEntries,
    toggleStar, addTag, removeTag, togglePin, touchRecent, recordRun, loadEntriesIDB,
    logSearch, clearHistory, deleteHistory, addSaved, removeSaved, setSettings, setScanScope,
    noteIndexChanged, get indexVersion() { return indexVersion; },
    folderSummary,
    idb: { put: idbPut, get: idbGet, del: idbDel, clear: idbClear },
  };
})();
