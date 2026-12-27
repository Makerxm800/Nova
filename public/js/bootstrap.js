/* =========================================================================
   NOVA SEARCH — bootstrap.js
   The indexing contract (Everything-class system, Nova's own app):

     • Desktop first open: auto-index ALL drives in the background, no file
       cap anywhere. Search is usable WHILE indexing — streamed batches land
       in the index and results refresh live ("Indexing… N files").
     • Desktop later opens: load_index() first, results instant, NO automatic
       rescan when a persistent index exists. The watcher keeps it current;
       rescans are manual.
     • Browser: restore the IndexedDB index, then re-walk granted folders.
       First run asks for a folder (File System Access needs a gesture).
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
    return {
      engine: kind,
      indexed,
      roots,
      canAutoScan: kind === 'desktop' || kind === 'directory',
      label: kind === 'desktop' ? 'This PC'
        : kind === 'directory' ? 'Local folders'
          : 'Drag files in',
      detail: kind === 'desktop' ? 'every fixed drive on this machine'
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

  /**
   * Index this PC (all drives). Streams: progress events may carry entry
   * batches which are ingested immediately, so search works during the scan.
   * The final result is merged whole — never capped, never sliced.
   */
  async function scanThisPc(opts = {}) {
    if (!window.nova?.isDesktop) return { ok: false, reason: 'not-desktop' };
    const api = window.nova;
    if (!api.scanComputer) return { ok: false, reason: 'unsupported' };
    await pushIndexOptions();
    NS.app?.setIndexing?.(true, 0);
    let streamed = 0;
    const off = api.onScanProgress ? api.onScanProgress((p) => {
      if (p.entries && p.entries.length) {
        streamed += p.entries.length;
        NS.app?.ingestBatch?.(p.entries, p.root || 'This PC');
      }
      NS.app?.setIndexing?.(true, Math.max(p.count || 0, store.state.entries.length));
      if (opts.onProgress) opts.onProgress(p);
    }) : null;
    try {
      const result = await api.scanComputer();
      if (off) off();
      NS.app?.setIndexing?.(false, store.state.entries.length);
      if (!result || !result.ok) {
        if (!streamed) NS.ui.toast('Could not read the drives — index a folder instead', 'warn', 'info');
        return result || { ok: false };
      }
      if (result.entries && result.entries.length) {
        NS.app.ingestNativeScan?.('This PC', result);
      } else {
        NS.app?.finishIndexing?.('This PC');
      }
      markFirstRunDone();
      if (!opts.quiet) {
        NS.ui.toast(`Indexed <b>${NS.util.fmtNum(store.state.entries.length)}</b> files from this PC`, 'good', 'check');
      }
      return { ok: true, count: store.state.entries.length };
    } catch (err) {
      if (off) off();
      NS.app?.setIndexing?.(false, store.state.entries.length);
      NS.ui.toast('Indexing failed — index a folder instead', 'warn', 'info');
      return { ok: false, error: String(err) };
    }
  }

  async function refreshKnownFolders() {
    if (!NS.app?.refreshFolders) return 0;
    try { return await NS.app.refreshFolders(); } catch { return 0; }
  }

  /**
   * Launch sequence.
   * Desktop: load_index() FIRST. If a persistent index exists, use it as-is
   * (instant results, watcher updates only — no automatic rescan). Only a
   * truly empty index triggers the first all-drives background scan.
   * Browser: restore IndexedDB index, then refresh granted folders.
   */
  async function autoStart() {
    if (engine() === 'desktop') {
      await pushIndexOptions();
      NS.app?.startWatcher?.();
      let loaded = 0;
      try {
        const result = await window.nova.loadIndex?.();
        if (result && result.ok && result.entries && result.entries.length) {
          NS.app.ingestNativeScan?.('This PC', { ...result, quiet: true });
          loaded = result.entries.length;
          if (result.lastScan) store.state.lastScan = result.lastScan;
          markFirstRunDone();
        }
      } catch {}
      if (loaded > 0 || store.state.entries.length > 0) {
        NS.app?.refreshIndexStatus?.();
        return { source: 'persistent-index', count: store.state.entries.length };
      }
      // First open ever: index every drive in the background.
      scanThisPc();
      return { source: 'first-scan' };
    }
    const restored = await store.loadEntriesIDB().catch(() => 0);
    if (restored) {
      NS.app?.afterIndexRestore?.();
    }
    if (engine() === 'directory') {
      const n = await refreshKnownFolders();
      if (n) NS.ui.toast(`Rescanned ${n} folder${n === 1 ? '' : 's'}`, 'good', 'refresh');
    }
    return { source: 'browser', count: store.state.entries.length };
  }

  NS.bootstrap = {
    engine, capacity, isFirstRun, markFirstRunDone,
    scanThisPc, refreshKnownFolders, autoStart, pushIndexOptions,
    FIRST_RUN_KEY,
  };
})();
