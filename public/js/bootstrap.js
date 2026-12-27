/* =========================================================================
   NOVA SEARCH — bootstrap.js
   The indexing contract:

     • The user chooses what Nova indexes: ALL drives, or only chosen
       folders (settings.scanScope 'all'|'folders' + settings.scanPaths).
       First run with no index and no choice ASKS — it never auto-scans a
       whole PC (that whole-PC scan is what made Nova lag on big machines).
     • Existing users (persistent index, scope never stored) keep their
       index; scope defaults to 'all' on desktop reflecting what they have.
     • Desktop later opens: load_index() first, results instant, NO automatic
       rescan when a persistent index exists. The watcher keeps it current.
     • Scans stream throttled batches; the final result may be counts-only
       (entries already arrived in batches) — both shapes are handled.
     • Browser: restore the IndexedDB index, then re-walk granted folders.
       It cannot scan a whole PC, so scope degrades to chosen folders.
   ========================================================================= */
(function () {
  'use strict';
  const NS = window.Nova;
  const store = NS.store;

  const FIRST_RUN_KEY = 'nova-search:first-run-done';

  function engine() {
    if (window.nova?.isDesktop) return 'desktop';
    if (window.showDirectoryPicker) return 'directory';
    return 'drop';
  }

  function capacity() {
    const kind = engine();
    const indexed = store.state.entries.length;
    const roots = Object.values(store.state.roots || {}).filter(Boolean).length;
    const scope = store.state.settings.scanScope;
    return {
      engine: kind,
      indexed,
      roots,
      scope,
      canAutoScan: kind === 'desktop' || kind === 'directory',
      label: kind === 'desktop' ? (scope === 'folders' ? 'Chosen folders' : 'This PC')
        : kind === 'directory' ? 'Local folders'
          : 'Drag files in',
      detail: kind === 'desktop'
        ? (scope === 'folders' ? 'only the folders you chose' : 'every fixed drive on this machine')
        : kind === 'directory' ? 'any folder you grant access to'
          : 'this browser needs a drop or an import',
    };
  }

  function isFirstRun() {
    try {
      if (localStorage.getItem(FIRST_RUN_KEY)) return false;
    } catch {}
    return store.state.entries.length === 0;
  }
  function markFirstRunDone() {
    try { localStorage.setItem(FIRST_RUN_KEY, String(Date.now())); } catch {}
  }

  /* Push the user's index options (exclusions, hidden/system) to the shell. */
  async function pushIndexOptions() {
    if (!window.nova?.setIndexOptions) return;
    const o = store.state.indexOptions || {};
    try {
      await window.nova.setIndexOptions({
        excludedFolders: o.excludedFolders || [],
        excludedExtensions: o.excludedExtensions || [],
        includeHidden: !!(o.includeHidden || store.state.settings.showHidden),
        includeSystem: !!o.includeSystem,
      });
    } catch {}
  }

  /* Tell the shell the chosen scope. Safe to call when unsupported. */
  async function pushScanScope() {
    const { scanScope, scanPaths } = store.state.settings;
    if (!window.nova?.setScanScope || !scanScope) return null;
    try {
      const res = await window.nova.setScanScope(scanScope, scanPaths || []);
      if (res && res.rootCounts) NS.app?.setRootCounts?.(res.rootCounts);
      return res;
    } catch { return null; }
  }

  /**
   * Shared streamed-scan runner. Batches are ingested as they land (search
   * works during the scan); the final result may carry entries (merged
   * whole) or be counts-only (already streamed) — both finish the same way.
   * Marks the app scan session so the watcher progress listener does not
   * ingest the same batches a second time.
   */
  async function runStreamedScan(label, invokeScan, opts = {}) {
    const api = window.nova;
    await pushIndexOptions();
    NS.app?.setScanSession?.(true);
    NS.app?.setIndexing?.(true, 0);
    let streamed = 0;
    const off = api.onScanProgress ? api.onScanProgress((p) => {
      if (p.entries && p.entries.length) {
        streamed += p.entries.length;
        NS.app?.ingestBatch?.(p.entries, p.root || label);
      }
      NS.app?.setIndexing?.(true, Math.max(p.count || 0, store.state.entries.length));
      if (opts.onProgress) opts.onProgress(p);
    }) : null;
    try {
      const result = await invokeScan();
      if (off) off();
      NS.app?.setScanSession?.(false);
      NS.app?.setIndexing?.(false, store.state.entries.length);
      if (!result || !result.ok) {
        if (!streamed) NS.ui.toast('Could not read that location — index a folder instead', 'warn', 'info');
        return result || { ok: false };
      }
      if (result.rootCounts) NS.app?.setRootCounts?.(result.rootCounts);
      if (result.entries && result.entries.length) {
        NS.app.ingestNativeScan?.(label, result);
      } else {
        // Counts-only finish (or genuinely empty): batches already landed.
        NS.app?.finishIndexing?.(label);
      }
      markFirstRunDone();
      if (!opts.quiet) {
        NS.ui.toast(`Indexed <b>${NS.util.fmtNum(store.state.entries.length)}</b> files${label === 'This PC' ? ' from this PC' : ''}`, 'good', 'check');
      }
      return { ok: true, count: store.state.entries.length, streamed };
    } catch (err) {
      if (off) off();
      NS.app?.setScanSession?.(false);
      NS.app?.setIndexing?.(false, store.state.entries.length);
      NS.ui.toast('Indexing failed — index a folder instead', 'warn', 'info');
      return { ok: false, error: String(err) };
    }
  }

  /** Index this PC (all drives). Only ever called after the user chose 'all'
      (or explicitly pressed Index this PC / Rescan in that scope). */
  async function scanThisPc(opts = {}) {
    if (!window.nova?.isDesktop) return { ok: false, reason: 'not-desktop' };
    if (!window.nova.scanComputer) return { ok: false, reason: 'unsupported' };
    return runStreamedScan('This PC', () => window.nova.scanComputer(), opts);
  }

  /** Index only the chosen folders. */
  async function scanPaths(paths, opts = {}) {
    const list = (paths && paths.length ? paths : store.state.settings.scanPaths) || [];
    if (!list.length) return { ok: false, reason: 'no-paths' };
    if (!window.nova?.isDesktop) return { ok: false, reason: 'not-desktop' };
    if (!window.nova.scanPaths) {
      // Older shell without scan_paths: fall back to per-folder scans.
      let ok = true;
      for (const folder of list) {
        const result = await window.nova.scanFolder(folder);
        if (result && result.ok) NS.app?.ingestNativeScan?.(folder, result);
        else ok = false;
      }
      markFirstRunDone();
      return { ok, count: store.state.entries.length };
    }
    const label = list.length === 1 ? list[0] : 'Chosen folders';
    return runStreamedScan(label, () => window.nova.scanPaths(list), opts);
  }

  async function refreshKnownFolders() {
    if (!NS.app?.refreshFolders) return 0;
    try { return await NS.app.refreshFolders(); } catch { return 0; }
  }

  /**
   * Launch sequence.
   * Desktop: load_index() FIRST, then resolve the scan scope:
   *   index exists            -> use it (scope migrated to 'all' if unset)
   *   no index, scope 'all'   -> gentle all-drives scan (user chose it)
   *   no index, scope folders -> scan only the chosen paths
   *   no index, scope null    -> show the choice panel, scan NOTHING
   * Browser: restore IndexedDB index, then refresh granted folders; with
   * nothing indexed and no choice, the same panel (folders only) shows.
   */
  async function autoStart() {
    if (engine() === 'desktop') {
      await pushIndexOptions();
      NS.app?.startWatcher?.();
      let loaded = 0;
      let rustScope = null;
      try {
        const result = await window.nova.loadIndex?.();
        if (result && result.ok) {
          if (result.scope) rustScope = result;
          if (result.entries && result.entries.length) {
            NS.app.ingestNativeScan?.('This PC', { ...result, quiet: true });
            loaded = result.entries.length;
            if (result.lastScan) store.state.lastScan = result.lastScan;
            markFirstRunDone();
          }
          if (result.rootCounts) NS.app?.setRootCounts?.(result.rootCounts);
        }
      } catch {}
      const hasIndex = loaded > 0 || store.state.entries.length > 0;
      // Adopt the shell's stored scope if the user never chose locally
      // (e.g. settings were reset but the Rust index remembers folders).
      if (!store.state.settings.scanScope && rustScope && rustScope.scope) {
        store.setScanScope(rustScope.scope, rustScope.scopePaths || []);
      }
      const decision = NS.search.resolveScanScope({
        scope: store.state.settings.scanScope,
        paths: store.state.settings.scanPaths,
        hasIndex,
        isDesktop: true,
        rootPaths: Object.values(store.state.roots || {}).filter(Boolean)
          .map((r) => r.path).filter((p) => p && p !== 'This PC'),
      });
      if (decision.migrated || decision.scope !== store.state.settings.scanScope) {
        store.setScanScope(decision.scope, decision.paths);
      }
      NS.app?.renderScanScope?.();
      if (decision.action === 'use-index') {
        NS.app?.refreshIndexStatus?.();
        // Refresh per-root counts/scope from the shell, quietly.
        window.nova.indexStatus?.().then((st) => {
          if (st && st.ok && st.rootCounts) NS.app?.setRootCounts?.(st.rootCounts);
        }).catch(() => {});
        return { source: 'persistent-index', count: store.state.entries.length, scope: decision.scope };
      }
      if (decision.action === 'scan-all') {
        scanThisPc();
        return { source: 'first-scan', scope: 'all' };
      }
      if (decision.action === 'scan-folders') {
        scanPaths(decision.paths);
        return { source: 'folder-scan', scope: 'folders' };
      }
      // 'choose': first run, nothing indexed, no choice yet. Ask — the hero
      // shows Scan all drives / Choose folders. No scan starts here.
      NS.app?.showScopeChoice?.();
      return { source: 'awaiting-scope' };
    }
    const restored = await store.loadEntriesIDB().catch(() => 0);
    if (restored) {
      NS.app?.afterIndexRestore?.();
    }
    const decision = NS.search.resolveScanScope({
      scope: store.state.settings.scanScope,
      paths: store.state.settings.scanPaths,
      hasIndex: store.state.entries.length > 0,
      isDesktop: false,
      rootPaths: Object.values(store.state.roots || {}).filter(Boolean).map((r) => r.path),
    });
    if (decision.migrated) store.setScanScope(decision.scope, decision.paths);
    NS.app?.renderScanScope?.();
    if (decision.action === 'choose') {
      NS.app?.showScopeChoice?.();
      return { source: 'awaiting-scope' };
    }
    if (engine() === 'directory') {
      const n = await refreshKnownFolders();
      if (n) NS.ui.toast(`Rescanned ${n} folder${n === 1 ? '' : 's'}`, 'good', 'refresh');
    }
    return { source: 'browser', count: store.state.entries.length };
  }

  NS.bootstrap = {
    engine, capacity, isFirstRun, markFirstRunDone,
    scanThisPc, scanPaths, refreshKnownFolders, autoStart,
    pushIndexOptions, pushScanScope,
    FIRST_RUN_KEY,
  };
})();
