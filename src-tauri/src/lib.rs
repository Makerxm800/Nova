//! Nova Search — Tauri v2 core.
//!
//! Bridge contract for the frontend adapter (`window.nova`): the frontend
//! calls `window.__TAURI_INTERNALS__.invoke(command, args)` with snake_case
//! command names and camelCase arg keys, and listens (plugin:event|listen)
//! for `nova://scan-progress`, `nova://scan-batch`, `nova://index-changed`
//! and `nova://index-status`.
//!
//! Indexing model (Everything-class behaviour, honest mechanism): first
//! launch auto-indexes all drives in the background with no entry cap,
//! entries stream in batches so search works on partial results, the index
//! persists to disk so the next launch is instant with no rescan, and a
//! filesystem watcher keeps it live for adds/renames/deletes. Nova does
//! not use NTFS MFT/USN journal access (needs admin/a service); it never
//! requests elevation.

mod model;
mod platform_ops;
mod scan;
mod watch;

use model::*;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

type SharedState<'a> = State<'a, Arc<Shared>>;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

fn status_value(shared: &Arc<Shared>) -> serde_json::Value {
    let inner = shared.read();
    serde_json::json!({
        "indexed": inner.entries.len(),
        "count": inner.entries.len(),
        "roots": inner.roots,
        "lastScan": inner.last_scan,
        "paused": shared.is_paused(),
        "watching": inner.watching,
        "scanning": shared.scanning.load(Ordering::SeqCst),
        "options": inner.options,
    })
}

fn emit_status(app: &AppHandle, shared: &Arc<Shared>) {
    let _ = app.emit("nova://index-status", status_value(shared));
}

fn write_cache_now(shared: &Arc<Shared>) {
    if let Some(path) = shared.cache_path() {
        if let Err(e) = scan::write_cache(shared, &path) {
            eprintln!("Nova: could not write index cache: {e}");
        }
    }
}

fn write_cache_async(shared: Arc<Shared>) {
    std::thread::spawn(move || write_cache_now(&shared));
}

fn restart_watcher(shared: &Arc<Shared>) {
    if shared.is_paused() {
        watch::stop_watcher(shared);
        return;
    }
    let (roots, tx) = {
        let inner = shared.read();
        (inner.roots.clone(), inner.watch_tx.clone())
    };
    if let Some(tx) = tx {
        if roots.is_empty() {
            watch::stop_watcher(shared);
        } else if let Err(e) = watch::start_watcher(shared, &roots, tx) {
            eprintln!("Nova: watcher could not start: {e}");
        }
    }
}

struct ScanningGuard(Arc<Shared>);
impl Drop for ScanningGuard {
    fn drop(&mut self) {
        self.0.scanning.store(false, Ordering::SeqCst);
    }
}

/// Shared scan driver for scan_folder / scan_computer. Runs on a blocking
/// thread; batches stream to the frontend while it runs.
fn run_scan(
    app: AppHandle,
    shared: Arc<Shared>,
    roots: Vec<String>,
    opts: IndexOptions,
    single_folder: Option<String>,
) -> serde_json::Value {
    if shared.is_paused() {
        return serde_json::json!({
            "ok": false, "error": "Indexing is paused", "entries": [], "total": 0,
            "truncated": false, "roots": roots, "paused": true,
        });
    }
    if shared
        .scanning
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return serde_json::json!({
            "ok": false, "error": "Indexing is already in progress", "entries": [],
            "total": 0, "truncated": false, "roots": roots, "paused": false,
        });
    }
    let _guard = ScanningGuard(Arc::clone(&shared));
    let started = Instant::now();

    {
        let mut inner = shared.write();
        match &single_folder {
            Some(folder) => {
                // Refresh just this root; other roots stay searchable.
                inner.entries.retain(|path, _| !path_under(path, folder));
                if !inner.roots.iter().any(|r| r == folder) {
                    inner.roots.push(folder.clone());
                }
            }
            None => {
                inner.entries.clear();
                inner.roots = roots.clone();
            }
        }
    }
    emit_status(&app, &shared);

    let last_progress = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
    let app_cb = app.clone();
    let outcome = scan::scan_roots(&shared, &roots, &opts, move |batch, scanned, current| {
        // Batches stream unthrottled (search-during-indexing); the lighter
        // progress event is throttled to ~5/second.
        let _ = app_cb.emit(
            "nova://scan-batch",
            serde_json::json!({ "entries": batch, "scanned": scanned, "current": current }),
        );
        let mut last = last_progress.lock().unwrap_or_else(|e| e.into_inner());
        if last.elapsed() >= Duration::from_millis(200) {
            *last = Instant::now();
            let _ = app_cb.emit(
                "nova://scan-progress",
                serde_json::json!({
                    "scanned": scanned, "done": scanned, "current": current, "drive": current,
                }),
            );
        }
    });

    {
        let mut inner = shared.write();
        inner.last_scan = Some(now_ms());
    }
    write_cache_now(&shared);
    restart_watcher(&shared);
    emit_status(&app, &shared);

    let mut result = scan::snapshot(&shared, roots.clone());
    if let Some(folder) = &single_folder {
        result.entries.retain(|e| path_under(&e.path, folder));
        result.total = result.entries.len();
        result.path = Some(folder.clone());
        result.name = Some(
            std::path::Path::new(folder)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| folder.clone()),
        );
    }
    result.truncated = outcome.truncated;
    result.skipped = outcome.skipped;
    result.paused = outcome.paused;
    result.took = started.elapsed().as_millis() as u64;
    serde_json::to_value(result).unwrap_or_else(|_| serde_json::json!({ "ok": false }))
}

fn merged_opts(shared: &Arc<Shared>, opts: Option<serde_json::Value>) -> IndexOptions {
    let stored = shared.read().options.clone();
    match opts {
        Some(v) if v.is_object() => stored.merged(&v),
        _ => stored,
    }
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

/// {os, arch, version, appVersion, platform, home, isDesktop, desktop}
/// `platform` keeps the Electron values (win32/darwin/linux) the existing
/// frontend reads; `os` is the Rust value (windows/macos/linux).
#[tauri::command]
fn platform() -> serde_json::Value {
    let os = std::env::consts::OS;
    let platform = match os {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    };
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_default();
    serde_json::json!({
        "os": os,
        "arch": std::env::consts::ARCH,
        "version": APP_VERSION,
        "appVersion": APP_VERSION,
        "platform": platform,
        "home": home,
        "isDesktop": true,
        "desktop": true,
    })
}

#[tauri::command]
fn app_info(shared: SharedState) -> serde_json::Value {
    let mut info = platform();
    if let Some(obj) = info.as_object_mut() {
        obj.insert("name".into(), serde_json::json!(APP_NAME));
        obj.insert("identifier".into(), serde_json::json!(APP_IDENTIFIER));
        obj.insert(
            "indexed".into(),
            serde_json::json!(shared.read().entries.len()),
        );
    }
    info
}

#[tauri::command]
async fn pick_folders(app: AppHandle) -> Result<Vec<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Choose folders to index")
            .blocking_pick_folders()
    })
    .await
    .ok()
    .flatten();
    Ok(match picked {
        Some(paths) => paths
            .iter()
            .filter_map(|p| p.as_path().map(path_string))
            .collect(),
        None => Vec::new(),
    })
}

#[tauri::command]
fn list_drives() -> Vec<Drive> {
    scan::list_drives()
}

#[tauri::command]
async fn scan_folder(
    app: AppHandle,
    shared: SharedState<'_>,
    path: String,
    opts: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    if !std::path::Path::new(&path).is_dir() {
        return Ok(serde_json::json!({
            "ok": false, "error": "Not a folder", "entries": [], "total": 0,
            "truncated": false, "roots": [], "paused": false,
        }));
    }
    let shared = Arc::clone(&shared);
    let options = merged_opts(&shared, opts);
    let folder = path.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || {
        run_scan(app, shared, vec![path], options, Some(folder))
    })
    .await
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": e.to_string(), "entries": [] })))
}

#[tauri::command]
async fn scan_computer(
    app: AppHandle,
    shared: SharedState<'_>,
    opts: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let shared = Arc::clone(&shared);
    let options = merged_opts(&shared, opts);
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let roots: Vec<String> = scan::list_drives().into_iter().map(|d| d.path).collect();
        if roots.is_empty() {
            return serde_json::json!({
                "ok": false, "error": "No drives found", "entries": [], "total": 0,
                "truncated": false, "roots": [], "paused": false,
            });
        }
        run_scan(app, shared, roots, options, None)
    })
    .await
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": e.to_string(), "entries": [] })))
}

/// Cached index from the previous launch (instant start, no rescan), the
/// partial index while a scan is running, or null when nothing is indexed.
#[tauri::command]
fn load_index(shared: SharedState) -> serde_json::Value {
    if shared.read().entries.is_empty() {
        if let Some(path) = shared.cache_path() {
            let _ = scan::load_cache(&shared, &path);
        }
    }
    let (roots, last_scan, empty) = {
        let inner = shared.read();
        (
            inner.roots.clone(),
            inner.last_scan,
            inner.entries.is_empty(),
        )
    };
    if empty && last_scan.is_none() {
        return serde_json::Value::Null;
    }
    let snapshot = scan::snapshot(&shared, roots);
    let mut value = serde_json::to_value(snapshot).unwrap_or(serde_json::Value::Null);
    if let Some(obj) = value.as_object_mut() {
        obj.insert("lastScan".into(), serde_json::json!(last_scan));
    }
    value
}

/// {indexed, count, roots, lastScan, paused, watching, scanning, options}
#[tauri::command]
fn index_status(shared: SharedState) -> serde_json::Value {
    status_value(&shared)
}

#[tauri::command]
fn pause_index(app: AppHandle, shared: SharedState) -> serde_json::Value {
    shared.paused.store(true, Ordering::SeqCst);
    watch::stop_watcher(&shared);
    emit_status(&app, &shared);
    status_value(&shared)
}

#[tauri::command]
fn resume_index(app: AppHandle, shared: SharedState) -> serde_json::Value {
    shared.paused.store(false, Ordering::SeqCst);
    restart_watcher(&shared);
    emit_status(&app, &shared);
    status_value(&shared)
}

#[tauri::command]
fn set_index_options(
    app: AppHandle,
    shared: SharedState<'_>,
    opts: serde_json::Value,
) -> serde_json::Value {
    let merged = merged_opts(&shared, Some(opts));
    shared.write().options = merged;
    scan::save_options(&shared);
    emit_status(&app, &shared);
    status_value(&shared)
}

#[tauri::command]
fn read_preview(path: String, opts: Option<serde_json::Value>) -> serde_json::Value {
    platform_ops::read_preview(&path, &opts.unwrap_or_else(|| serde_json::json!({})))
}

#[tauri::command]
fn open_path(path: String) -> serde_json::Value {
    platform_ops::open_path(&path)
}

#[tauri::command]
fn reveal(path: String) -> serde_json::Value {
    platform_ops::reveal_path(&path)
}

/// {ok, path, error?} — path is always returned for a clipboard fallback.
#[tauri::command]
fn copy_path(path: String) -> serde_json::Value {
    platform_ops::copy_path(&path)
}

#[tauri::command]
fn trash_path(app: AppHandle, shared: SharedState, path: String) -> serde_json::Value {
    let result = platform_ops::trash_path(&path);
    if result.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        let removed: Vec<String> = {
            let mut inner = shared.write();
            let doomed: Vec<String> = inner
                .entries
                .keys()
                .filter(|k| path_under(k, &path))
                .cloned()
                .collect();
            for key in &doomed {
                inner.entries.remove(key);
            }
            doomed
        };
        if !removed.is_empty() {
            let _ = app.emit(
                "nova://index-changed",
                serde_json::json!({ "added": [], "removed": removed, "modified": [] }),
            );
            write_cache_async(Arc::clone(&shared));
        }
    }
    result
}

/// {ok, newPath, path} or {ok:false, error}. Never overwrites.
#[tauri::command]
fn rename_path(
    app: AppHandle,
    shared: SharedState<'_>,
    path: String,
    new_name: String,
) -> serde_json::Value {
    let result = platform_ops::rename_path(&path, &new_name);
    if result.get("ok").and_then(|v| v.as_bool()) == Some(true) {
        if let Some(new_path) = result.get("newPath").and_then(|v| v.as_str()) {
            let new_path = new_path.to_string();
            let opts = shared.read().options.clone();
            let removed: Vec<String> = {
                let mut inner = shared.write();
                let doomed: Vec<String> = inner
                    .entries
                    .keys()
                    .filter(|k| path_under(k, &path))
                    .cloned()
                    .collect();
                for key in &doomed {
                    inner.entries.remove(key);
                }
                doomed
            };
            let added = scan::collect_subtree(std::path::Path::new(&new_path), &opts);
            {
                let mut inner = shared.write();
                for e in &added {
                    inner.entries.insert(e.path.clone(), e.clone());
                }
            }
            let _ = app.emit(
                "nova://index-changed",
                serde_json::json!({ "added": added, "removed": removed, "modified": [] }),
            );
            write_cache_async(Arc::clone(&shared));
        }
    }
    result
}

#[tauri::command]
fn properties(path: String) -> Result<platform_ops::Properties, String> {
    platform_ops::properties(&path)
}

/// Real OS file icons are not faked: returns null (see platform_ops).
#[tauri::command]
fn file_icon(path: String) -> Option<String> {
    platform_ops::file_icon(&path)
}

/// action: minimize | maximize | unmaximize | toggle-maximize | close
/// (Electron aliases min/max also accepted). Native decorations are on, so
/// this exists for keyboard/menu parity rather than fake window chrome.
#[tauri::command]
fn window_action(window: tauri::WebviewWindow, action: String) -> serde_json::Value {
    let result = match action.as_str() {
        "minimize" | "min" => window.minimize(),
        "maximize" => window.maximize(),
        "unmaximize" => window.unmaximize(),
        "toggle-maximize" | "max" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "close" => window.close(),
        "show" => window.show(),
        "focus" => window.set_focus(),
        _ => return serde_json::json!({ "ok": false, "error": "Unknown window action" }),
    };
    match result {
        Ok(()) => serde_json::json!({ "ok": true }),
        Err(e) => serde_json::json!({ "ok": false, "error": e.to_string() }),
    }
}

/// {ok, current, latest, url, updateAvailable, error?}
#[tauri::command]
async fn check_update() -> Result<serde_json::Value, String> {
    Ok(tauri::async_runtime::spawn_blocking(platform_ops::check_update)
        .await
        .unwrap_or_else(|e| {
            serde_json::json!({
                "ok": false, "current": APP_VERSION, "latest": null, "url": null,
                "updateAvailable": false, "error": e.to_string(),
            })
        }))
}

/* ------------------------------------------------------------------ */
/* Watcher debounce thread                                             */
/* ------------------------------------------------------------------ */

fn spawn_watch_thread(
    app: AppHandle,
    shared: Arc<Shared>,
    rx: std::sync::mpsc::Receiver<Vec<PathBuf>>,
) {
    std::thread::spawn(move || {
        let mut cache_dirty = false;
        let mut last_cache_write = Instant::now();
        loop {
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(first) => {
                    // Debounce: keep collecting until 400 ms of quiet.
                    let mut paths = first;
                    while let Ok(more) = rx.recv_timeout(Duration::from_millis(400)) {
                        paths.extend(more);
                        if paths.len() > 50_000 {
                            break;
                        }
                    }
                    if shared.is_paused() {
                        continue;
                    }
                    let changed = watch::process_changed_paths(&shared, &paths);
                    if !changed.is_empty() {
                        let _ = app.emit("nova://index-changed", &changed);
                        emit_status(&app, &shared);
                        cache_dirty = true;
                    }
                    // Persist at most every 15 s during change storms; the
                    // dirty flag flushes on the next quiet tick.
                    if cache_dirty && last_cache_write.elapsed() >= Duration::from_secs(15) {
                        write_cache_now(&shared);
                        cache_dirty = false;
                        last_cache_write = Instant::now();
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if cache_dirty && last_cache_write.elapsed() >= Duration::from_secs(15) {
                        write_cache_now(&shared);
                        cache_dirty = false;
                        last_cache_write = Instant::now();
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

pub fn run() {
    let shared = Shared::new();
    let shared_setup = Arc::clone(&shared);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(),
        )
        .manage(shared)
        .setup(move |app| {
            let shared = Arc::clone(&shared_setup);
            // App data: persistent index + options live here.
            match app.path().app_data_dir() {
                Ok(dir) => {
                    let _ = std::fs::create_dir_all(&dir);
                    shared.write().data_dir = Some(dir);
                }
                Err(e) => eprintln!("Nova: no app data dir: {e}"),
            }
            scan::load_options(&shared);
            // Instant start: previous index loads with no rescan; the
            // watcher then catches everything that changed since.
            if let Some(cache) = shared.cache_path() {
                if let Some(count) = scan::load_cache(&shared, &cache) {
                    eprintln!("Nova: loaded persistent index ({count} entries)");
                }
            }
            let (tx, rx) = std::sync::mpsc::channel::<Vec<PathBuf>>();
            shared.write().watch_tx = Some(tx);
            spawn_watch_thread(app.handle().clone(), Arc::clone(&shared), rx);
            restart_watcher(&shared);

            // Ctrl+Alt+N (Cmd+Alt+N on macOS) summons Nova. Failure is
            // non-fatal (another app may already own the shortcut).
            if let Err(e) = app.global_shortcut().register("CommandOrControl+Alt+N") {
                eprintln!("Nova: global shortcut unavailable: {e}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            platform,
            app_info,
            pick_folders,
            list_drives,
            scan_folder,
            scan_computer,
            load_index,
            index_status,
            pause_index,
            resume_index,
            set_index_options,
            read_preview,
            open_path,
            reveal,
            copy_path,
            trash_path,
            rename_path,
            properties,
            file_icon,
            window_action,
            check_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nova Search");
}
