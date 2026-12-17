/* =========================================================================
   NOVA SEARCH — tauri-bridge.js
   Connects the web UI to the Tauri v2 Rust backend when running as a
   desktop app. No-op in plain browser or standalone Nova Search.html mode.
   ========================================================================= */
(function () {
  'use strict';
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || typeof tauri.core.invoke !== 'function') return;

  const invoke = (cmd, args) => tauri.core.invoke(cmd, args);
  const listen = (event, handler) => {
    if (!tauri.event || typeof tauri.event.listen !== 'function') return () => {};
    let active = true;
    let unlisten = null;
    tauri.event.listen(event, (ev) => {
      if (active) handler(ev.payload);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  };

  window.nova = {
    isDesktop: true,
    shell: 'tauri-v2',
    platform: () => invoke('platform'),
    pickFolders: () => invoke('pick_folders'),
    scanFolder: (folder, opts) => invoke('scan_folder', { folder, opts: opts || {} }),
    listDrives: () => invoke('list_drives'),
    scanComputer: (opts) => invoke('scan_computer', { opts: opts || {} }),
    onScanProgress: (callback) => listen('nova:scan-progress', callback),
    readPreview: (file, _opts) => invoke('read_preview', { file }),
    inspectFile: (target) => invoke('inspect_file', { target }),
    previewUrl: (filePath) => {
      if (!filePath) return '';
      if (typeof tauri.core.convertFileSrc === 'function') {
        return tauri.core.convertFileSrc(filePath);
      }
      return '';
    },
    openPath: (target) => invoke('open_path', { target }),
    reveal: (target) => invoke('reveal', { target }),
    copyPath: (target) => invoke('copy_path', { target }),
    trashPath: (target) => invoke('trash_path', { target }),
    onMenu: (callback) => listen('nova:menu', callback),
  };
})();
