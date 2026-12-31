//! Nova Search — Tauri v2 core.
//!
//! Bridge contract for the frontend adapter (`window.nova`): the frontend
//! calls `window.__TAURI_INTERNALS__.invoke(command, args)` with snake_case
//! command names and camelCase arg keys, and listens (plugin:event|listen)
//! for `nova://scan-progress`, `nova://scan-batch`, `nova://index-changed`
//! and `nova://index-status`.
//!
//! Indexing model (Everything-class behaviour, honest mechanism): first
//! launch auto-indexes in the background with no entry cap, entries
//! stream in coalesced batches (max ~4 IPC emits/sec) so search works on
//! partial results, the index persists to disk so the next launch is
//! instant with no rescan, and a filesystem watcher keeps it live for
//! adds/renames/deletes. Scope can be "all" drives or chosen "folders"
//! (set_scan_scope / scan_paths). Nova does not use NTFS MFT/USN journal
//! access (needs admin/a service); it never requests elevation.
//!
//! v2.0.1 lag fixes: capped/paced/low-priority walkers, coalesced batch
//! IPC, counts-only scan results (no duplicate full snapshot), Arc-shared
//! entries, unlocked atomic cache writes with debounce, junk-filtered
//! watcher with deduplicated pending paths, allocation-free path checks,
//! and a frameless window (custom titlebar is the only window chrome).

mod model;
mod platform_ops;
mod scan;
mod update;
mod watch;

use model::*;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

type SharedState<'a> = State<'a, Arc<Shared>>;

/* ------------------------------------------------------------------ */
/* Status + emits                                                      */
/* ------------------------------------------------------------------ */

fn root_counts_value(inner: &Inner) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    for (root, count) in root_counts(inner) {
        map.insert(root, serde_json::json!(count));
    }
    serde_json::Value::Object(map)
}

/// {indexed, count, roots, rootCounts, lastScan, paused, watching,
///  scanning, scanningRoot, scanned, scope, scopePaths, watchOverflow,
///  options}
fn status_value(shared: &Arc<Shared>) -> serde_json::Value {
    let inner = shared.read();
    serde_json::json!({
        "indexed": inner.entries.len(),
        "count": inner.entries.len(),
        "roots": inner.roots,
        "rootCounts": root_counts_value(&inner),
        "lastScan": inner.last_scan,
        "paused": shared.is_paused(),
        "watching": inner.watching,
        "scanning": shared.scanning.load(Ordering::Relaxed),
        "scanningRoot": shared.scanning_root(),
        "scanned": shared.scanned.load(Ordering::Relaxed),
        "scope": inner.options.scope_name(),
        "scopePaths": inner.options.scope_paths,
        "watchOverflow": shared.watch_overflow.load(Ordering::Relaxed),
        "options": inner.options,
    })
}

fn emit_status(app: &AppHandle, shared: &Arc<Shared>) {
    let _ = app.emit("nova://index-status", status_value(shared));
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IndexChangedPayload<'a> {
    added: &'a [Arc<Entry>],
    removed: &'a [String],
    modified: &'a [Arc<Entry>],
}

/// Emit index-changed in bounded chunks so a huge folder delete/rename
/// never becomes one giant IPC payload for the WebView to ingest.
fn emit_index_changed(
    app: &AppHandle,
    added: &[Arc<Entry>],
    removed: &[String],
    modified: &[Arc<Entry>],
) {
    const CHUNK: usize = 5000;
    let total = added.len().max(removed.len()).max(modified.len());
    if total == 0 {
        return;
    }
    let mut i = 0;
    while i < total {
        let end = (i + CHUNK).min(total);
        let slice = |len: usize| (i.min(len), end.min(len));
        let (a0, a1) = slice(added.len());
        let (r0, r1) = slice(removed.len());
        let (m0, m1) = slice(modified.len());
        let _ = app.emit(
            "nova://index-changed",
            IndexChangedPayload {
                added: &added[a0..a1],
                removed: &removed[r0..r1],
                modified: &modified[m0..m1],
            },
        );
        i = end;
    }
}

/* ------------------------------------------------------------------ */
/* Cache writer (serialized, async, low priority)                      */
/* ------------------------------------------------------------------ */

fn write_cache_now(shared: &Arc<Shared>) {
    if let Some(path) = shared.cache_path() {
        if let Err(e) = scan::write_cache(shared, &path) {
            eprintln!("Nova: could not write index cache: {e}");
        }
    }
}

/// Mark the index dirty; the watch thread's debounce flushes routine
/// churn (watcher/trash/rename) instead of rewriting the whole cache
/// file per change.
fn mark_cache_dirty(shared: &Arc<Shared>) {
    shared.cache_dirty.store(true, Ordering::Relaxed);
}

/// Spawn the serialized cache writer if not already running. Used for
/// important persistence points (scan end, scope switch, debounce
/// flush): returns immediately, writes unlocked on a low-priority
/// thread, and repeats once if the index changed mid-write.
fn spawn_cache_writer(shared: Arc<Shared>) {
    if shared
        .cache_writing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    std::thread::spawn(move || {
        lower_thread_priority();
        loop {
            shared.cache_dirty.store(false, Ordering::Relaxed);
            write_cache_now(&shared);
            if !shared.cache_dirty.load(Ordering::Relaxed) {
                break;
            }
        }
        shared.cache_writing.store(false, Ordering::SeqCst);
        // A dirty flag raised between the check and clearing `writing`
        // still gets its write.
        if shared.cache_dirty.load(Ordering::Relaxed) {
            spawn_cache_writer(shared);
        }
    });
}

/// Synchronous flush on window close so a just-finished scan or scope
/// prune is persisted even if the async writer had not run yet.
fn flush_cache_now(shared: &Arc<Shared>) {
    if !shared.cache_dirty.load(Ordering::Relaxed) {
        return;
    }
    // Let an in-flight writer finish first so its older snapshot cannot
    // rename over ours.
    let deadline = Instant::now() + Duration::from_secs(5);
    while shared.cache_writing.load(Ordering::Relaxed) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    shared.cache_dirty.store(false, Ordering::Relaxed);
    write_cache_now(shared);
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

/* ------------------------------------------------------------------ */
/* Scan driver                                                         */
/* ------------------------------------------------------------------ */

struct ScanningGuard(Arc<Shared>);
impl Drop for ScanningGuard {
    fn drop(&mut self) {
        self.0.scanning.store(false, Ordering::SeqCst);
        self.0.set_scanning_root(None);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum ScanMode {
    /// scan_computer: replace the whole index with these roots.
    ReplaceAll,
    /// scan_folder / scan_paths: refresh these roots, keep the rest.
    Refresh,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanBatchPayload {
    entries: Vec<Arc<Entry>>,
    scanned: usize,
    current: String,
    root: String,
}

fn scan_error_value(
    shared: &Arc<Shared>,
    roots: Vec<String>,
    error: &str,
    paused: bool,
) -> serde_json::Value {
    let inner = shared.read();
    let result = scan::ScanResult {
        ok: false,
        entries: Vec::new(),
        total: inner.entries.len(),
        count: 0,
        truncated: false,
        roots,
        path: None,
        name: None,
        took: 0,
        skipped: 0,
        paused,
        cancelled: false,
        scope: inner.options.scope_name().to_string(),
        scope_paths: inner.options.scope_paths.clone(),
    };
    let mut value = serde_json::to_value(result).unwrap_or_else(|_| serde_json::json!({ "ok": false }));
    if let Some(obj) = value.as_object_mut() {
        obj.insert("error".into(), serde_json::json!(error));
    }
    value
}

/// Shared scan driver for scan_folder / scan_paths / scan_computer.
/// Runs on a blocking thread. Batches stream coalesced (<= ~4/sec,
/// up to 20k entries per emit); the returned result is counts only —
/// entries are never shipped twice.
fn run_scan(
    app: AppHandle,
    shared: Arc<Shared>,
    roots: Vec<String>,
    opts: IndexOptions,
    mode: ScanMode,
    single_folder: Option<String>,
) -> serde_json::Value {
    if shared.is_paused() {
        return scan_error_value(&shared, roots, "Indexing is paused", true);
    }
    if shared
        .scanning
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return scan_error_value(&shared, roots, "Indexing is already in progress", false);
    }
    let _guard = ScanningGuard(Arc::clone(&shared));
    let gen = shared.begin_scan();
    shared.scanned.store(0, Ordering::Relaxed);
    shared.watch_overflow.store(false, Ordering::Relaxed);
    let started = Instant::now();

    {
        let mut inner = shared.write();
        match mode {
            ScanMode::ReplaceAll => {
                inner.entries.clear();
                inner.roots = roots.clone();
            }
            ScanMode::Refresh => {
                let refresh = roots.clone();
                inner
                    .entries
                    .retain(|path, _| !refresh.iter().any(|r| path_under(path, r)));
                for root in &roots {
                    if !inner.roots.iter().any(|r| r == root) {
                        inner.roots.push(root.clone());
                    }
                }
            }
        }
    }
    emit_status(&app, &shared);

    // Coalesce walker batches into <= ~4 IPC emits/sec. The callback
    // runs on walker threads; the mutex is held only to move Arc
    // pointers, never during emit serialization.
    let coalescer = Arc::new(Mutex::new(scan::BatchCoalescer::new(
        Duration::from_millis(250),
        20_000,
    )));
    let app_cb = app.clone();
    let shared_cb = Arc::clone(&shared);
    let coalescer_cb = Arc::clone(&coalescer);
    let outcome = scan::scan_roots(&shared, &roots, &opts, gen, move |batch, scanned, current| {
        shared_cb.scanned.store(scanned, Ordering::Relaxed);
        let due = {
            let mut c = coalescer_cb.lock().unwrap_or_else(|e| e.into_inner());
            c.push(batch, Instant::now())
        };
        if let Some(entries) = due {
            let _ = app_cb.emit(
                "nova://scan-batch",
                ScanBatchPayload {
                    entries,
                    scanned,
                    current: current.to_string(),
                    root: current.to_string(),
                },
            );
            let _ = app_cb.emit(
                "nova://scan-progress",
                serde_json::json!({
                    "scanned": scanned, "count": scanned, "done": false,
                    "current": current, "drive": current, "root": current,
                }),
            );
        }
    });

    // Tail flush: frontend holds every streamed entry before this
    // command resolves, so the counts-only result loses nothing.
    let tail = {
        let mut c = coalescer.lock().unwrap_or_else(|e| e.into_inner());
        c.flush()
    };
    if let Some(entries) = tail {
        let current = roots.last().cloned().unwrap_or_default();
        let _ = app.emit(
            "nova://scan-batch",
            ScanBatchPayload {
                entries,
                scanned: outcome.scanned,
                current: current.clone(),
                root: current,
            },
        );
    }
    let _ = app.emit(
        "nova://scan-progress",
        serde_json::json!({
            "scanned": outcome.scanned, "count": outcome.scanned, "done": true,
            "paused": outcome.paused, "cancelled": outcome.cancelled,
        }),
    );

    let cancelled = outcome.cancelled || shared.scan_cancelled(gen);
    if !cancelled {
        // A cancelled scan's finalization belongs to whoever cancelled
        // it (scope switch prunes, persists, restarts the watcher).
        if !outcome.paused {
            shared.write().last_scan = Some(now_ms());
        }
        mark_cache_dirty(&shared);
        spawn_cache_writer(Arc::clone(&shared));
        restart_watcher(&shared);
        emit_status(&app, &shared);
    }

    let inner = shared.read();
    let result = scan::ScanResult {
        ok: !cancelled,
        entries: Vec::new(),
        total: inner.entries.len(),
        count: outcome.scanned,
        truncated: outcome.truncated,
        roots: roots.clone(),
        path: single_folder.clone(),
        name: single_folder.as_ref().map(|folder| {
            std::path::Path::new(folder)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| folder.clone())
        }),
        took: started.elapsed().as_millis() as u64,
        skipped: outcome.skipped,
        paused: outcome.paused,
        cancelled,
        scope: inner.options.scope_name().to_string(),
        scope_paths: inner.options.scope_paths.clone(),
    };
    serde_json::to_value(result).unwrap_or_else(|_| serde_json::json!({ "ok": false }))
}

fn merged_opts(shared: &Arc<Shared>, opts: Option<serde_json::Value>) -> IndexOptions {
    let stored = shared.read().options.clone();
    match opts {
        Some(v) if v.is_object() => stored.merged(&v),
        _ => stored,
    }
}

/// When scope is "folders", scanning extra folders joins them to the
/// scope (persisted), so their entries survive restart pruning.
fn join_scope_folders(shared: &Arc<Shared>, paths: &[String]) {
    let changed = {
        let mut inner = shared.write();
        if !inner.options.scope_is_folders() {
            false
        } else {
            let mut changed = false;
            for p in paths {
                if !inner.options.scope_paths.iter().any(|s| s == p) {
                    inner.options.scope_paths.push(p.clone());
                    changed = true;
                }
            }
            changed
        }
    };
    if changed {
        scan::save_options(shared);
    }
}

/// Scope switch sequence shared by set_scan_scope: cancel any in-flight
/// scan that the new scope invalidates, wait for it to actually stop,
/// prune, persist, restart the watcher on the scope roots, emit status.
/// Runs on a blocking thread. An unchanged scope is a no-op and never
/// cancels a running scan.
fn apply_scope_switch(
    app: &AppHandle,
    shared: &Arc<Shared>,
    scope: &str,
    paths: Vec<String>,
) -> serde_json::Value {
    let scope = scope.to_ascii_lowercase();
    if scope != "all" && scope != "folders" {
        let mut v = status_value(shared);
        if let Some(obj) = v.as_object_mut() {
            obj.insert("ok".into(), serde_json::json!(false));
            obj.insert(
                "error".into(),
                serde_json::json!("Scope must be \"all\" or \"folders\""),
            );
        }
        return v;
    }
    // Dedupe, preserving order.
    let mut deduped: Vec<String> = Vec::new();
    for p in paths {
        if !p.is_empty() && !deduped.iter().any(|d| d == &p) {
            deduped.push(p);
        }
    }
    if scope == "folders" && deduped.is_empty() {
        let mut v = status_value(shared);
        if let Some(obj) = v.as_object_mut() {
            obj.insert("ok".into(), serde_json::json!(false));
            obj.insert(
                "error".into(),
                serde_json::json!("Choose at least one folder"),
            );
        }
        return v;
    }
    let unchanged = {
        let inner = shared.read();
        inner.options.scope_name() == scope
            && (scope == "all"
                || (inner.options.scope_paths.len() == deduped.len()
                    && deduped
                        .iter()
                        .all(|p| inner.options.scope_paths.iter().any(|s| s == p))))
    };
    if unchanged {
        if scope == "all" && !deduped.is_empty() {
            let changed = {
                let mut inner = shared.write();
                if inner.options.scope_paths != deduped {
                    inner.options.scope_paths = deduped.clone();
                    true
                } else {
                    false
                }
            };
            if changed {
                scan::save_options(shared);
            }
        }
        let mut v = status_value(shared);
        if let Some(obj) = v.as_object_mut() {
            obj.insert("ok".into(), serde_json::json!(true));
            obj.insert("pruned".into(), serde_json::json!(0));
            obj.insert("cancelledScan".into(), serde_json::json!(false));
        }
        return v;
    }

    // Cancel the in-flight scan and wait for walkers to actually stop
    // before pruning, so no stale batch can land after the prune.
    let cancelled_scan = shared.scanning.load(Ordering::Relaxed);
    if cancelled_scan {
        shared.cancel_scan();
        let deadline = Instant::now() + Duration::from_secs(15);
        while shared.scanning.load(Ordering::Relaxed) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    let all_roots: Vec<String> = if scope == "all" {
        scan::list_drives().into_iter().map(|d| d.path).collect()
    } else {
        Vec::new()
    };
    let pruned = {
        let mut inner = shared.write();
        apply_scope(&mut inner, &scope, &deduped, &all_roots)
    };
    scan::save_options(shared);
    mark_cache_dirty(shared);
    spawn_cache_writer(Arc::clone(shared));
    restart_watcher(shared);

    let mut v = status_value(shared);
    let _ = app.emit("nova://index-status", v.clone());
    if let Some(obj) = v.as_object_mut() {
        obj.insert("ok".into(), serde_json::json!(true));
        obj.insert("pruned".into(), serde_json::json!(pruned));
        obj.insert("cancelledScan".into(), serde_json::json!(cancelled_scan));
    }
    v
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
        let shared = Arc::clone(&shared);
        return Ok(scan_error_value(&shared, Vec::new(), "Not a folder", false));
    }
    let shared = Arc::clone(&shared);
    let options = merged_opts(&shared, opts);
    join_scope_folders(&shared, std::slice::from_ref(&path));
    let folder = path.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || {
        run_scan(app, shared, vec![path], options, ScanMode::Refresh, Some(folder))
    })
    .await
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": e.to_string(), "entries": [] })))
}

/// Scan chosen folders (refresh those roots, keep other roots).
/// Args: {paths: Vec<String>, opts}. Result is counts-only like the
/// other scan commands; entries stream via nova://scan-batch.
#[tauri::command]
async fn scan_paths(
    app: AppHandle,
    shared: SharedState<'_>,
    paths: Vec<String>,
    opts: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let shared = Arc::clone(&shared);
    let mut roots: Vec<String> = Vec::new();
    for p in paths {
        if std::path::Path::new(&p).is_dir() && !roots.iter().any(|r| r == &p) {
            roots.push(p);
        }
    }
    if roots.is_empty() {
        return Ok(scan_error_value(&shared, roots, "No folders to scan", false));
    }
    let options = merged_opts(&shared, opts);
    join_scope_folders(&shared, &roots);
    Ok(tauri::async_runtime::spawn_blocking(move || {
        run_scan(app, shared, roots, options, ScanMode::Refresh, None)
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
    // Scanning the whole computer means scope "all" (folder selection
    // is remembered for switching back).
    {
        let mut inner = shared.write();
        if inner.options.scope_is_folders() {
            inner.options.scope = "all".to_string();
            drop(inner);
            scan::save_options(&shared);
        }
    }
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let roots: Vec<String> = scan::list_drives().into_iter().map(|d| d.path).collect();
        if roots.is_empty() {
            return scan_error_value(&shared, roots, "No drives found", false);
        }
        run_scan(app, shared, roots, options, ScanMode::ReplaceAll, None)
    })
    .await
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": e.to_string(), "entries": [] })))
}

/// Switch index scope. Args: {scope: "all"|"folders", paths: Vec<String>}.
/// Cancels an in-flight scan invalidated by the switch, prunes entries
/// outside the kept roots, persists scope+paths, restarts the watcher
/// on the scope roots, emits status, and returns the status object
/// plus {ok, pruned, cancelledScan}.
#[tauri::command]
async fn set_scan_scope(
    app: AppHandle,
    shared: SharedState<'_>,
    scope: String,
    paths: Vec<String>,
) -> Result<serde_json::Value, String> {
    let shared = Arc::clone(&shared);
    Ok(tauri::async_runtime::spawn_blocking(move || {
        apply_scope_switch(&app, &shared, &scope, paths)
    })
    .await
    .unwrap_or_else(|e| serde_json::json!({ "ok": false, "error": e.to_string() })))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoadIndexResult {
    ok: bool,
    entries: Vec<Arc<Entry>>,
    total: usize,
    count: usize,
    roots: Vec<String>,
    root_counts: serde_json::Value,
    last_scan: Option<u64>,
    status: serde_json::Value,
    scope: String,
    scope_paths: Vec<String>,
}

/// Cached index from the previous launch (instant start, no rescan) or
/// the partial index while a scan is running; null when nothing has
/// ever been indexed and no folder scope is set.
///
/// Entries ARE populated here, once at startup: the frontend's JS
/// search runs over them, and shipping an empty list would leave
/// search empty until a rescan. The cost is one compact serialization
/// (Arc-shared entries, constant fields omitted, no intermediate
/// serde_json::Value tree) instead of the old clone + Value + string
/// triple pass. Scan commands, by contrast, never reship entries.
#[tauri::command]
fn load_index(shared: SharedState) -> Option<LoadIndexResult> {
    {
        let inner = shared.read();
        if inner.entries.is_empty() && !inner.cache_loaded {
            drop(inner);
            if let Some(path) = shared.cache_path() {
                let _ = scan::load_cache(&shared, &path);
            }
        }
    }
    let status = status_value(&shared);
    let inner = shared.read();
    if inner.entries.is_empty()
        && inner.last_scan.is_none()
        && !inner.options.scope_is_folders()
        && inner.roots.is_empty()
    {
        return None;
    }
    let entries: Vec<Arc<Entry>> = inner.entries.values().cloned().collect();
    Some(LoadIndexResult {
        ok: true,
        total: entries.len(),
        count: entries.len(),
        entries,
        roots: inner.roots.clone(),
        root_counts: status["rootCounts"].clone(),
        last_scan: inner.last_scan,
        status,
        scope: inner.options.scope_name().to_string(),
        scope_paths: inner.options.scope_paths.clone(),
    })
}

/// Status object; see status_value for the shape.
#[tauri::command]
fn index_status(shared: SharedState) -> serde_json::Value {
    status_value(&shared)
}

#[tauri::command]
fn pause_index(app: AppHandle, shared: SharedState) -> serde_json::Value {
    // Walkers check the flag per entry, so an in-flight scan stops
    // within a few entries (plus at most one 2 ms pacing sleep).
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
    // Scope changes go through set_scan_scope (cancel + prune + watcher
    // restart); ignore scope fields here so state can never half-apply.
    let mut opts = opts;
    if let Some(obj) = opts.as_object_mut() {
        obj.remove("scope");
        obj.remove("scopePaths");
        obj.remove("scope_paths");
    }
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
            let mut removed = Vec::new();
            inner.entries.retain(|key, _| {
                if path_under(key, &path) {
                    removed.push(key.clone());
                    false
                } else {
                    true
                }
            });
            removed
        };
        if !removed.is_empty() {
            emit_index_changed(&app, &[], &removed, &[]);
            mark_cache_dirty(&shared);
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
                let mut removed = Vec::new();
                inner.entries.retain(|key, _| {
                    if path_under(key, &path) {
                        removed.push(key.clone());
                        false
                    } else {
                        true
                    }
                });
                removed
            };
            let added = scan::collect_subtree(std::path::Path::new(&new_path), &opts);
            {
                let mut inner = shared.write();
                for e in &added {
                    inner.entries.insert(e.path.clone(), Arc::clone(e));
                }
            }
            emit_index_changed(&app, &added, &removed, &[]);
            mark_cache_dirty(&shared);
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
/// (aliases min/max/toggleMaximize also accepted; "max" toggles, which
/// is what the custom titlebar button wants). The window is frameless
/// (decorations:false) — Nova's titlebar is the only chrome — and this
/// synchronous command runs on the main thread, so controls respond
/// instantly even while indexing saturates worker threads.
#[tauri::command]
fn window_action(window: tauri::WebviewWindow, action: String) -> serde_json::Value {
    if action == "is-maximized" || action == "isMaximized" {
        return serde_json::json!({
            "ok": true,
            "maximized": window.is_maximized().unwrap_or(false),
        });
    }
    let result = match action.as_str() {
        "minimize" | "min" => window.minimize(),
        "maximize" => window.maximize(),
        "unmaximize" => window.unmaximize(),
        "toggle-maximize" | "toggleMaximize" | "max" => {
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

/// {ok, current, latest, url, updateAvailable, installKind, canSilent,
///  manualReason, asset{name,size,digest}, error?}
#[tauri::command]
async fn check_update() -> Result<serde_json::Value, String> {
    Ok(tauri::async_runtime::spawn_blocking(update::check_update)
        .await
        .unwrap_or_else(|e| {
            serde_json::json!({
                "ok": false, "current": APP_VERSION, "latest": null, "url": null,
                "updateAvailable": false, "error": e.to_string(),
            })
        }))
}

/// Silent update: download + verify the matching release asset with
/// `nova://update-progress` events, then either hand off to the helper
/// (state "restarting" — Nova exits so the helper can install in place
/// and relaunch) or reveal a manual download (portable/.deb). A failure
/// leaves the working version untouched.
#[tauri::command]
async fn install_update(
    app: AppHandle,
    shared: SharedState<'_>,
) -> Result<serde_json::Value, String> {
    let app_emit = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        update::install_update(move |payload| {
            let _ = app_emit.emit("nova://update-progress", payload);
        })
    })
    .await
    .unwrap_or_else(|e| {
        serde_json::json!({ "ok": false, "state": "error", "error": e.to_string() })
    });
    if result.get("state").and_then(|v| v.as_str()) == Some("restarting") {
        // Persist index/options, give the UI a beat to show "restarting",
        // then exit so the helper can replace Nova and relaunch it.
        shared.cancel_scan();
        flush_cache_now(&shared);
        let app_exit = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(900));
            app_exit.exit(0);
        });
    }
    Ok(result)
}

/// Helper-process entry (see update.rs); true = this process was the
/// silent-update helper and must not start the UI.
pub fn run_update_helper_if_requested() -> bool {
    update::run_helper_if_requested()
}

/* ------------------------------------------------------------------ */
/* Watcher debounce thread                                             */
/* ------------------------------------------------------------------ */

fn spawn_watch_thread(
    app: AppHandle,
    shared: Arc<Shared>,
    rx: std::sync::mpsc::Receiver<()>,
) {
    std::thread::spawn(move || {
        lower_thread_priority();
        // Routine churn persists after 10 s quiet, at most every 60 s.
        let mut cache_debounce =
            scan::CacheDebounce::new(Duration::from_secs(10), Duration::from_secs(60));
        let mut last_status_emit = Instant::now() - Duration::from_secs(10);
        let mut status_dirty = false;
        loop {
            match rx.recv_timeout(Duration::from_secs(1)) {
                Ok(()) => {
                    // Coalesce: collect until 800 ms of quiet, at most
                    // 5 s total or 20k unique paths per round.
                    let mut paths: Vec<PathBuf> = watch::drain_pending(&shared);
                    let collect_start = Instant::now();
                    while paths.len() < 20_000 && collect_start.elapsed() < Duration::from_secs(5)
                    {
                        match rx.recv_timeout(Duration::from_millis(800)) {
                            Ok(()) => paths.extend(watch::drain_pending(&shared)),
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
                        }
                    }
                    if !shared.is_paused() && !paths.is_empty() {
                        for chunk in paths.chunks(5000) {
                            let changed = watch::process_changed_paths(&shared, chunk);
                            if !changed.is_empty() {
                                emit_index_changed(
                                    &app,
                                    &changed.added,
                                    &changed.removed,
                                    &changed.modified,
                                );
                                mark_cache_dirty(&shared);
                                cache_debounce.mark_dirty(Instant::now());
                                status_dirty = true;
                            }
                        }
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
            // Trash/rename mark dirty without going through the watcher.
            if shared.cache_dirty.load(Ordering::Relaxed) && !cache_debounce.is_dirty() {
                cache_debounce.mark_dirty(Instant::now());
            }
            if cache_debounce.should_write(Instant::now()) {
                cache_debounce.wrote();
                spawn_cache_writer(Arc::clone(&shared));
            }
            // Status (which counts roots over the whole index) is
            // throttled, not emitted per watcher event.
            if status_dirty && last_status_emit.elapsed() >= Duration::from_secs(5) {
                emit_status(&app, &shared);
                last_status_emit = Instant::now();
                status_dirty = false;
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
    let shared_close = Arc::clone(&shared);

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
        .on_window_event(move |_window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                // Stop indexing and persist any pending cache write so
                // the next launch is instant instead of rescanning.
                shared_close.cancel_scan();
                flush_cache_now(&shared_close);
            }
        })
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
            // Instant start: previous index loads with no rescan (pruned
            // to the persisted scope); the watcher then catches
            // everything that changed since.
            if let Some(cache) = shared.cache_path() {
                if let Some(count) = scan::load_cache(&shared, &cache) {
                    eprintln!("Nova: loaded persistent index ({count} entries)");
                }
            } else {
                shared.write().cache_loaded = true;
            }
            let (tx, rx) = std::sync::mpsc::channel::<()>();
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
            scan_paths,
            scan_computer,
            set_scan_scope,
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
            check_update,
            install_update
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nova Search");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frameless_window_regression() {
        // Duplicate window controls (native + Nova titlebar) shipped
        // once because decorations was true while the frontend renders
        // its own .win-ctrls. The intended design is frameless.
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let window = &conf["app"]["windows"][0];
        assert_eq!(window["decorations"], serde_json::json!(false));
        assert_eq!(conf["version"], serde_json::json!(env!("CARGO_PKG_VERSION")));

        // Dragging the custom titlebar + double-click maximize need
        // these ACL permissions (frontend adds data-tauri-drag-region).
        let caps: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let perms: Vec<&str> = caps["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.as_str())
            .collect();
        for needed in [
            "core:window:allow-start-dragging",
            "core:window:allow-internal-toggle-maximize",
            "core:window:allow-minimize",
            "core:window:allow-close",
        ] {
            assert!(perms.contains(&needed), "missing permission {needed}");
        }
    }

    #[test]
    fn status_shape_includes_scope_and_root_counts() {
        let shared = Shared::new();
        {
            let mut inner = shared.write();
            inner.roots = vec!["C:\\Keep".into()];
            inner.options.scope = "folders".into();
            inner.options.scope_paths = vec!["C:\\Keep".into()];
            let path = "C:\\Keep\\a.txt".to_string();
            inner.entries.insert(
                path.clone(),
                Arc::new(Entry {
                    name: "a.txt".into(),
                    path,
                    dir: "C:\\Keep".into(),
                    is_dir: false,
                    ext: "txt".into(),
                    size: 1,
                    modified: 0,
                    created: 0,
                    kind: std::borrow::Cow::Borrowed("text"),
                    source: std::borrow::Cow::Borrowed("native"),
                    thumb: std::borrow::Cow::Borrowed(""),
                }),
            );
        }
        let status = status_value(&shared);
        assert_eq!(status["scope"], serde_json::json!("folders"));
        assert_eq!(status["scopePaths"], serde_json::json!(["C:\\Keep"]));
        assert_eq!(status["rootCounts"]["C:\\Keep"], serde_json::json!(1));
        assert_eq!(status["indexed"], serde_json::json!(1));
        assert!(status.get("scanningRoot").is_some());
    }
}
