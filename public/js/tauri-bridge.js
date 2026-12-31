/* =========================================================================
   NOVA SEARCH — tauri-bridge.js  (loaded FIRST)
   Desktop adapter: when the Tauri shell is present
   (window.__TAURI_INTERNALS__), expose window.nova on top of
   __TAURI_INTERNALS__.invoke ONLY — no @tauri-apps/api, no query-string
   asset URLs, plain .js. In a plain browser this file just stamps
   data-desktop="browser" and gets out of the way (drag-drop + File System
   Access indexing in app.js take over).

   Desktop detection is assertable: document.documentElement.dataset.desktop
   is 'tauri' or 'browser' before any other Nova script runs.
   Idempotent: a double load (packaged startup + standalone shim) is a no-op.
   ========================================================================= */
(function () {
  'use strict';
  if (window.__novaBridgeLoaded) return;
  window.__novaBridgeLoaded = true;

  const internals = window.__TAURI_INTERNALS__;
  const isTauri = !!(internals && typeof internals.invoke === 'function');
  document.documentElement.dataset.desktop = isTauri ? 'tauri' : 'browser';
  if (!isTauri) return;
  if (window.nova && window.nova.isDesktop) return; // another shell already bridged

  const invoke = (cmd, args) => internals.invoke(cmd, args || {});

  /* ------------------------- entry adaptation ---------------------------- */
  // Rust entry shape: {name,path,dir,ext,size,modified(ms),created,isDir,kind?}
  // Canonical app shape is the same plus id/source/root fields app.js fills.
  function adaptEntry(raw) {
    if (!raw || !raw.path) return null;
    const path = String(raw.path);
    const name = raw.name || path.split(/[\\/]/).filter(Boolean).pop() || path;
    const dir = raw.dir != null ? String(raw.dir)
      : path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))) || '';
    return {
      name,
      path,
      dir,
      ext: raw.isDir ? '' : String(raw.ext || '').toLowerCase().replace(/^\./, ''),
      size: raw.size || 0,
      modified: raw.modified || 0,
      created: raw.created || 0,
      isDir: !!raw.isDir,
      kind: raw.isDir ? 'folder' : (raw.kind || undefined),
      source: 'native',
    };
  }
  const adaptEntries = (list) => (Array.isArray(list) ? list.map(adaptEntry).filter(Boolean) : []);

  /* Scan-scope fields the Rust side reports (status + scan results):
     scope 'all'|'folders', scopePaths [..], rootCounts {path: count} or
     [{path, count}]. Normalised here so the app sees one shape. */
  function adaptScopeFields(r) {
    if (!r || typeof r !== 'object') return {};
    const out = {};
    const scope = r.scope || r.scanScope || r.scan_scope;
    if (scope === 'all' || scope === 'folders') out.scope = scope;
    const paths = r.scopePaths || r.scope_paths || r.scanPaths || r.scan_paths;
    if (Array.isArray(paths)) out.scopePaths = paths.map((p) => (typeof p === 'string' ? p : p && p.path)).filter(Boolean);
    const rc = r.rootCounts || r.root_counts;
    if (rc && typeof rc === 'object') {
      out.rootCounts = {};
      if (Array.isArray(rc)) {
        for (const item of rc) {
          if (item && item.path != null) out.rootCounts[String(item.path)] = item.count || 0;
        }
      } else {
        for (const [k, v] of Object.entries(rc)) out.rootCounts[k] = typeof v === 'number' ? v : (v && v.count) || 0;
      }
    }
    return out;
  }

  function adaptScan(result) {
    if (Array.isArray(result)) return { ok: true, entries: adaptEntries(result) };
    if (!result || typeof result !== 'object') return { ok: false, entries: [], error: 'empty scan result' };
    const entries = adaptEntries(result.entries || result.files || []);
    const count = result.count != null ? result.count
      : (result.indexed != null ? result.indexed : undefined);
    return {
      ok: result.ok !== false,
      entries,
      took: result.took || result.tookMs || result.elapsedMs || 0,
      count,
      // Final scan result may be counts-only: entries already streamed in
      // throttled batches, so an empty entries list is success, not failure.
      countsOnly: !entries.length && count != null && count > 0,
      roots: result.roots || undefined,
      error: result.error || undefined,
      ...adaptScopeFields(result),
    };
  }
  const asOk = (r) => (r && typeof r === 'object' ? { ok: r.ok !== false, ...r } : { ok: r !== false });

  /* ------------------------------ events --------------------------------- */
  // plugin:event|listen via transformCallback; if listening fails the app
  // still works — app.js polls index_status as a fallback.
  function listen(event, cb) {
    let unlisten = null;
    let cancelled = false;
    try {
      const handler = internals.transformCallback((payload) => {
        try { cb(payload && payload.payload !== undefined ? payload.payload : payload); } catch {}
      });
      invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler })
        .then((id) => {
          unlisten = () => invoke('plugin:event|unlisten', { event, eventId: id }).catch(() => {});
          if (cancelled) unlisten();
        })
        .catch(() => { /* polling fallback covers us */ });
    } catch { /* polling fallback covers us */ }
    return () => { cancelled = true; if (unlisten) unlisten(); };
  }

  /* ------------------------------ options -------------------------------- */
  function snakeOptions(opts = {}) {
    return {
      excludeFolders: opts.excludedFolders || opts.excludeFolders || opts.excluded_folders || [],
      excludeExtensions: (opts.excludedExtensions || opts.excludeExtensions || opts.excluded_extensions || [])
        .map((e) => String(e).toLowerCase().replace(/^\./, '')),
      includeHidden: !!(opts.includeHidden != null ? opts.includeHidden : opts.include_hidden),
      includeSystem: !!(opts.includeSystem != null ? opts.includeSystem : opts.include_system),
      roots: opts.roots || undefined,
    };
  }

  let fileIconSupported = null; // null = unknown, probe once
  const iconCache = new Map();

  window.nova = {
    isDesktop: true,
    isTauri: true,

    async platform() {
      try {
        const r = await invoke('platform');
        if (typeof r === 'string') return { platform: r };
        return { platform: (r && (r.platform || r.os)) || 'unknown', ...r };
      } catch { return { platform: 'unknown' }; }
    },

    async pickFolders() {
      const r = await invoke('pick_folders');
      const list = Array.isArray(r) ? r : (r && (r.folders || r.paths)) || [];
      return list.map((f) => (typeof f === 'string' ? f : f && f.path)).filter(Boolean);
    },

    async scanFolder(path, opts = {}) {
      try { return adaptScan(await invoke('scan_folder', { path, opts: snakeOptions(opts) })); }
      catch (err) { return { ok: false, entries: [], error: String(err) }; }
    },

    async listDrives() {
      try {
        const r = await invoke('list_drives');
        const list = Array.isArray(r) ? r : (r && r.drives) || [];
        return list.map((d) => (typeof d === 'string' ? { path: d, name: d } : d));
      } catch { return []; }
    },

    async scanComputer(opts = {}) {
      try { return adaptScan(await invoke('scan_computer', { opts: snakeOptions(opts) })); }
      catch (err) { return { ok: false, entries: [], error: String(err) }; }
    },

    /* Scan only the chosen folders. Batches stream via onScanProgress
       (throttled Rust-side); the final result may be counts-only. */
    async scanPaths(paths, opts = {}) {
      try {
        return adaptScan(await invoke('scan_paths', {
          paths: (paths || []).map(String),
          opts: snakeOptions(opts),
        }));
      } catch (err) { return { ok: false, entries: [], error: String(err) }; }
    },

    /* Tell the shell what to index/watch: 'all' drives or 'folders' only.
       Switching to folders stops any all-drive scan Rust-side. */
    async setScanScope(scope, paths = []) {
      try {
        const r = await invoke('set_scan_scope', {
          scope: scope === 'folders' ? 'folders' : 'all',
          paths: (paths || []).map(String),
        });
        return { ...asOk(r), ...adaptScopeFields(r) };
      } catch (err) { return { ok: false, error: String(err) }; }
    },

    onScanProgress(cb) {
      const offProgress = listen('nova://scan-progress', (p) => cb(normalizeProgress(p)));
      const offBatch = listen('nova://scan-batch', (p) => cb(normalizeProgress({ ...p, count: p.scanned, done: false })));
      return () => { try { offProgress(); } catch {} try { offBatch(); } catch {} };
    },
    onIndexChanged(cb) { return listen('nova://index-changed', cb); },
    // Electron-era names kept harmless if older UI paths probe for them.
    onMenu() { return () => {}; },
    /* Real maximized state, so snap / Win+Up / double-click never leave
       the caption glyph lying. Resize events + a slow safety poll ask
       Rust is-maximized; cb fires only on change. */
    onWindowState(cb) {
      let last = null; let dead = false; let timer = 0;
      const check = async () => {
        try {
          const r = await invoke('window_action', { action: 'is-maximized' });
          const maximized = !!(r && r.maximized);
          if (!dead && maximized !== last) { last = maximized; cb({ maximized }); }
        } catch {}
      };
      const onResize = () => { clearTimeout(timer); timer = setTimeout(check, 60); };
      window.addEventListener('resize', onResize);
      const poll = setInterval(check, 4000);
      check();
      return () => { dead = true; clearInterval(poll); clearTimeout(timer); window.removeEventListener('resize', onResize); };
    },

    /* Filesystem path -> asset-protocol URL (http://asset.localhost/… on
       Windows, asset://localhost/… elsewhere). The asset protocol sends
       Access-Control-Allow-Origin for the window origin and honours range
       requests, so media elements must use crossorigin="anonymous" to be
       CORS-clean for WebAudio (see player.js) — without it they are
       taint-silenced when routed through an analyser. */
    assetUrl(path) {
      if (!path || !internals.convertFileSrc) return '';
      try { return internals.convertFileSrc(String(path)); } catch { return ''; }
    },

    async readPreview(path, opts = {}) {
      try {
        const r = await invoke('read_preview', { path, opts: { kind: opts.kind || null, maxBytes: opts.maxBytes || undefined } });
        if (!r || typeof r !== 'object') return { ok: false };
        const out = { ok: r.ok !== false, ...r };
        // Rust returns the raw file path for media; Tauri asset protocol serves it.
        if (out.url && !/^(https?:|data:|blob:|asset:)/.test(out.url)) {
          out.url = this.assetUrl(out.url) || out.url;
        }
        return out;
      } catch (err) { return { ok: false, error: String(err) }; }
    },

    async openPath(path) {
      try { return asOk(await invoke('open_path', { path })); }
      catch (err) { return { ok: false, error: String(err) }; }
    },
    async reveal(path) {
      try { return asOk(await invoke('reveal', { path })); }
      catch (err) { return { ok: false, error: String(err) }; }
    },
    async copyPath(path) {
      try { return asOk(await invoke('copy_path', { path })); }
      catch {
        try { await navigator.clipboard.writeText(path); return { ok: true }; }
        catch { return { ok: false }; }
      }
    },
    async trashPath(path) {
      try { return asOk(await invoke('trash_path', { path })); }
      catch (err) { return { ok: false, error: String(err) }; }
    },
    async renamePath(path, newName) {
      try { return asOk(await invoke('rename_path', { path, newName, new_name: newName })); }
      catch (err) { return { ok: false, error: String(err) }; }
    },
    async properties(path) {
      try { return asOk(await invoke('properties', { path })); }
      catch (err) { return { ok: false, error: String(err) }; }
    },
    async window(action) {
      try { return asOk(await invoke('window_action', { action })); }
      catch { return { ok: false }; }
    },
    async pauseIndex() {
      try { return asOk(await invoke('pause_index')); } catch (err) { return { ok: false, error: String(err) }; }
    },
    async resumeIndex() {
      try { return asOk(await invoke('resume_index')); } catch (err) { return { ok: false, error: String(err) }; }
    },
    async indexStatus() {
      try {
        const r = await invoke('index_status');
        return r && typeof r === 'object' ? { ok: true, ...r, ...adaptScopeFields(r) } : { ok: false };
      } catch { return { ok: false }; }
    },
    async setIndexOptions(opts) {
      try { return asOk(await invoke('set_index_options', { opts: snakeOptions(opts) })); }
      catch (err) { return { ok: false, error: String(err) }; }
    },
    async loadIndex() {
      try {
        const r = await invoke('load_index');
        if (Array.isArray(r)) return { ok: true, entries: adaptEntries(r), roots: [], status: null };
        if (!r || typeof r !== 'object') return { ok: false, entries: [] };
        return {
          ok: r.ok !== false,
          entries: adaptEntries(r.entries || []),
          roots: r.roots || [],
          status: r.status || null,
          lastScan: r.lastScan || r.last_scan || 0,
          ...adaptScopeFields(r),
          ...adaptScopeFields(r.status),
        };
      } catch (err) { return { ok: false, entries: [], error: String(err) }; }
    },
    async checkUpdate() {
      try {
        const r = await invoke('check_update');
        if (!r || typeof r !== 'object') return { ok: false };
        return {
          ok: r.ok !== false,
          current: r.current || r.currentVersion || r.current_version,
          latest: r.latest || r.latestVersion || r.latest_version || r.version,
          updateAvailable: !!(r.updateAvailable || r.update_available || r.available),
          url: r.url || r.releaseUrl || r.release_url || r.html_url,
          notes: r.notes || r.body || '',
          installKind: r.installKind || null,
          canSilent: !!r.canSilent,
          manualReason: r.manualReason || null,
          asset: r.asset || null,
          error: r.error || null,
        };
      } catch (err) { return { ok: false, error: String(err) }; }
    },

    /* Silent update: Rust downloads + verifies the matching asset,
       emits nova://update-progress, installs in place via a helper and
       relaunches (or reveals a manual download for portable/.deb). */
    async installUpdate() {
      try {
        const r = await invoke('install_update');
        return r && typeof r === 'object' ? { ok: r.ok !== false, ...r } : { ok: false, state: 'error', error: 'Empty update result' };
      } catch (err) { return { ok: false, state: 'error', error: String(err) }; }
    },
    onUpdateProgress(cb) { return listen('nova://update-progress', cb); },

    /** Real OS file icon when the Rust side provides file_icon; else null
        and the UI falls back to Nova's per-type icons (never letter tiles). */
    async fileIcon(path) {
      if (fileIconSupported === false) return null;
      const ext = String(path || '').split('.').pop().toLowerCase();
      if (iconCache.has(ext)) return iconCache.get(ext);
      try {
        const r = await invoke('file_icon', { path });
        const url = typeof r === 'string' ? r : r && (r.dataUrl || r.data_url || r.url);
        fileIconSupported = !!url;
        iconCache.set(ext, url || null);
        return url || null;
      } catch {
        fileIconSupported = false;
        return null;
      }
    },
  };

  function normalizeProgress(p) {
    if (!p || typeof p !== 'object') return { count: 0 };
    return {
      ...p,
      count: p.count != null ? p.count : (p.indexed != null ? p.indexed : (p.total || 0)),
      entries: p.entries ? adaptEntries(p.entries) : undefined,
      root: p.root || p.path || undefined,
      done: !!(p.done || p.finished || p.complete),
      paused: !!p.paused,
    };
  }
})();
