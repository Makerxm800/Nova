/* =========================================================================
   NOVA SEARCH — update.js
   Silent-update logic shared by the Settings UI: version comparison,
   the update state machine, and honest labels per install type.
   The desktop shell (Rust) does the real check/download/verify/install;
   this file never pretends a browser copy can silently install.
   ========================================================================= */
(function () {
  'use strict';
  const NS = window.Nova = window.Nova || {};

  function parseVersion(v) {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const [core, pre] = clean.split('-', 2);
    return {
      nums: core.split('.').map((p) => parseInt(p, 10) || 0),
      pre: pre || '',
    };
  }

  /* -1 / 0 / 1. A release beats its own pre-release (2.0.0 > 2.0.0-beta). */
  function compareVersions(a, b) {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    const len = Math.max(pa.nums.length, pb.nums.length);
    for (let i = 0; i < len; i++) {
      const d = (pa.nums[i] || 0) - (pb.nums[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    if (!pa.pre && pb.pre) return 1;
    if (pa.pre && !pb.pre) return -1;
    return pa.pre === pb.pre ? 0 : (pa.pre > pb.pre ? 1 : -1);
  }

  const isNewer = (latest, current) => compareVersions(latest, current) > 0;

  /* idle → checking → up-to-date | available | error
     available → downloading → verifying → installing → restarting
                                       ↘ manual (portable/.deb/DMG)
     any active state → error → checking (retry) */
  const TRANSITIONS = {
    idle: ['checking'],
    checking: ['up-to-date', 'available', 'error', 'downloading'],
    'up-to-date': ['checking'],
    available: ['checking', 'downloading', 'error'],
    downloading: ['verifying', 'error'],
    verifying: ['installing', 'manual', 'error'],
    installing: ['restarting', 'error'],
    restarting: [],
    manual: ['checking'],
    error: ['checking', 'downloading'],
  };
  const canTransition = (from, to) => (TRANSITIONS[from] || []).includes(to);
  const isBusy = (state) => ['checking', 'downloading', 'verifying', 'installing', 'restarting'].includes(state);

  function formatBytes(n) {
    const bytes = Number(n) || 0;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  /* Button label for the install action, by what will really happen. */
  function installLabel(info) {
    if (!info || !info.latest) return 'Install update';
    if (info.canSilent) return `Update to ${info.latest} and restart`;
    if (info.installKind === 'windows-portable') return `Download portable ${info.latest}`;
    if (info.installKind === 'linux-deb') return `Download .deb ${info.latest}`;
    if (info.installKind === 'macos-manual') return `Download DMG ${info.latest}`;
    return `Download ${info.latest}`;
  }

  function statusText(state, info, current) {
    const latest = info && info.latest;
    switch (state) {
      case 'checking': return 'Checking GitHub…';
      case 'up-to-date': return `You are on the latest release (${current}).`;
      case 'available': return info && info.canSilent
        ? `Nova ${latest} is available (you have ${current}). It installs silently and restarts Nova — settings and your index stay.`
        : `Nova ${latest} is available (you have ${current}). ${(info && info.manualReason) || ''}`.trim();
      case 'downloading': return `Downloading Nova ${latest || ''}…`;
      case 'verifying': return 'Verifying the download…';
      case 'installing': return `Installing Nova ${latest || ''} silently…`;
      case 'restarting': return 'Restarting into the new version…';
      case 'manual': return (info && info.message) || 'Downloaded — finish the update from the file Nova just showed you.';
      case 'error': return (info && info.error) || 'Update failed. Your current version is unchanged.';
      default: return 'Check GitHub for a newer release. Installed copies update silently and restart.';
    }
  }

  NS.update = { parseVersion, compareVersions, isNewer, canTransition, isBusy, formatBytes, installLabel, statusText, TRANSITIONS };
})();
