//! Parallel indexing walk, drive listing and the persistent index cache.
//!
//! First scan: every drive is walked in parallel with NO entry cap by
//! default, entries stream into the shared index in batches (so search is
//! usable on partial results while indexing continues) and are written to
//! a persistent cache. Next launch loads that cache instantly — no rescan —
//! and the watcher (watch.rs) catches everything that changed since.

use crate::model::*;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub ok: bool,
    pub entries: Vec<Entry>,
    pub total: usize,
    pub truncated: bool,
    pub roots: Vec<String>,
    /// scan_folder only: the folder that was scanned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub took: u64,
    pub skipped: usize,
    pub paused: bool,
}

pub struct ScanOutcome {
    pub truncated: bool,
    pub skipped: usize,
    pub paused: bool,
}

type BatchFn = dyn Fn(&[Entry], usize, &str) + Send + Sync;

/// Per-walker-thread batch buffer. Flushes into the shared index and to the
/// batch callback; the tail batch flushes on drop when the walker thread
/// finishes, so no entries are lost at thread boundaries.
struct BatchBuffer {
    local: Vec<Entry>,
    shared: Arc<Shared>,
    on_batch: Arc<BatchFn>,
    collected: Arc<AtomicUsize>,
    root_label: String,
    batch_size: usize,
}

impl BatchBuffer {
    fn push(&mut self, entry: Entry) {
        self.local.push(entry);
        if self.local.len() >= self.batch_size {
            self.flush();
        }
    }
    fn flush(&mut self) {
        if self.local.is_empty() {
            return;
        }
        {
            let mut inner = self.shared.write();
            for e in self.local.iter() {
                inner.entries.insert(e.path.clone(), e.clone());
            }
        }
        (self.on_batch)(
            &self.local,
            self.collected.load(Ordering::Relaxed),
            &self.root_label,
        );
        self.local.clear();
    }
}

impl Drop for BatchBuffer {
    fn drop(&mut self) {
        self.flush();
    }
}

/// Walk `roots` in parallel, streaming batches into `shared` and invoking
/// `on_batch(entries, scanned_total, current_root)` for each batch so the
/// frontend can search partial results while the scan is still running.
///
/// No cap unless `opts.effective_limit()` is Some (explicit opt only).
/// Unreadable entries are skipped; symlinks are indexed as themselves and
/// never followed, so there are no symlink loops.
pub fn scan_roots<F>(
    shared: &Arc<Shared>,
    roots: &[String],
    opts: &IndexOptions,
    on_batch: F,
) -> ScanOutcome
where
    F: Fn(&[Entry], usize, &str) + Send + Sync + 'static,
{
    let limit = opts.effective_limit();
    let collected = Arc::new(AtomicUsize::new(0));
    let skipped = Arc::new(AtomicUsize::new(0));
    let truncated = Arc::new(AtomicBool::new(false));
    let paused_hit = Arc::new(AtomicBool::new(false));
    let on_batch: Arc<BatchFn> = Arc::new(on_batch);
    let batch_size = opts.batch_size();

    for root in roots {
        if shared.is_paused() {
            paused_hit.store(true, Ordering::SeqCst);
            break;
        }
        let root_path = PathBuf::from(root);
        if !root_path.is_dir() {
            skipped.fetch_add(1, Ordering::Relaxed);
            continue;
        }
        let mut builder = WalkBuilder::new(&root_path);
        builder
            .hidden(false) // hidden handling is ours (is_excluded)
            .ignore(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .parents(false)
            .follow_links(false)
            .same_file_system(false)
            .threads(0) // 0 = choose based on available parallelism
            .max_depth(opts.max_depth);
        let walker = builder.build_parallel();

        let shared = Arc::clone(shared);
        let collected = Arc::clone(&collected);
        let skipped = Arc::clone(&skipped);
        let truncated = Arc::clone(&truncated);
        let paused_hit = Arc::clone(&paused_hit);
        let on_batch = Arc::clone(&on_batch);
        let opts = opts.clone();
        let root_label = root.clone();

        walker.run(|| {
            let shared = Arc::clone(&shared);
            let collected = Arc::clone(&collected);
            let skipped = Arc::clone(&skipped);
            let truncated = Arc::clone(&truncated);
            let paused_hit = Arc::clone(&paused_hit);
            let opts = opts.clone();
            let mut buffer = BatchBuffer {
                local: Vec::with_capacity(batch_size),
                shared: Arc::clone(&shared),
                on_batch: Arc::clone(&on_batch),
                collected: Arc::clone(&collected),
                root_label: root_label.clone(),
                batch_size,
            };

            Box::new(move |result| {
                if shared.is_paused() {
                    paused_hit.store(true, Ordering::SeqCst);
                    buffer.flush();
                    return WalkState::Quit;
                }
                let dent = match result {
                    Ok(d) => d,
                    Err(_) => {
                        skipped.fetch_add(1, Ordering::Relaxed);
                        return WalkState::Continue;
                    }
                };
                let depth = dent.depth();
                if depth == 0 {
                    return WalkState::Continue; // the root itself is not an entry
                }
                let path = dent.path();
                let name = dent.file_name().to_string_lossy().into_owned();
                let meta = match std::fs::symlink_metadata(path) {
                    Ok(m) => m,
                    Err(_) => {
                        skipped.fetch_add(1, Ordering::Relaxed);
                        return WalkState::Continue;
                    }
                };
                let is_dir = meta.is_dir();
                if is_excluded(path, &name, is_dir, depth, &meta, &opts) {
                    return if is_dir {
                        WalkState::Skip
                    } else {
                        WalkState::Continue
                    };
                }
                if let Some(max) = limit {
                    let n = collected.fetch_add(1, Ordering::Relaxed);
                    if n >= max {
                        truncated.store(true, Ordering::SeqCst);
                        buffer.flush();
                        return WalkState::Quit;
                    }
                } else {
                    collected.fetch_add(1, Ordering::Relaxed);
                }
                buffer.push(entry_from(path, &meta));
                WalkState::Continue
            })
        });
    }

    ScanOutcome {
        truncated: truncated.load(Ordering::SeqCst),
        skipped: skipped.load(Ordering::Relaxed),
        paused: paused_hit.load(Ordering::SeqCst),
    }
}

/// Collect a subtree (used when a folder is renamed/moved into the index by
/// the watcher). Single-threaded; respects the same exclusions. Includes
/// the folder itself as the first entry.
pub fn collect_subtree(root: &Path, opts: &IndexOptions) -> Vec<Entry> {
    let mut out = Vec::new();
    if let Some(e) = entry_for_path(root) {
        out.push(e);
    }
    if !root.is_dir() {
        return out;
    }
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .ignore(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .parents(false)
        .follow_links(false)
        .same_file_system(false)
        .max_depth(opts.max_depth);
    for result in builder.build() {
        let dent = match result {
            Ok(d) => d,
            Err(_) => continue,
        };
        if dent.depth() == 0 {
            continue;
        }
        let path = dent.path();
        let name = dent.file_name().to_string_lossy().into_owned();
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if is_excluded(path, &name, meta.is_dir(), dent.depth(), &meta, opts) {
            continue;
        }
        out.push(entry_from(path, &meta));
    }
    out
}

/* ------------------------------------------------------------------ */
/* Drives                                                              */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
fn drive_space(root: &str) -> (Option<u64>, Option<u64>) {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
    let mut free_to_caller: u64 = 0;
    let mut total: u64 = 0;
    let mut free: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_to_caller,
            &mut total,
            &mut free,
        )
    };
    if ok != 0 {
        (Some(total), Some(free_to_caller))
    } else {
        (None, None)
    }
}

#[cfg(unix)]
fn drive_space(root: &str) -> (Option<u64>, Option<u64>) {
    use std::ffi::CString;
    let Ok(cpath) = CString::new(root) else {
        return (None, None);
    };
    unsafe {
        let mut stat: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(cpath.as_ptr(), &mut stat) != 0 {
            return (None, None);
        }
        // f_frsize can be 0 on some systems; fall back to f_bsize.
        let block = if stat.f_frsize > 0 {
            stat.f_frsize as u64
        } else {
            stat.f_bsize as u64
        };
        (
            Some(stat.f_blocks as u64 * block),
            Some(stat.f_bavail as u64 * block),
        )
    }
}

#[cfg(not(any(unix, target_os = "windows")))]
fn drive_space(_root: &str) -> (Option<u64>, Option<u64>) {
    (None, None)
}

/// Every fixed drive / volume root Nova should index on "scan computer".
/// Windows: existing drive letters. macOS: `/` plus `/Volumes/*`.
/// Linux: `/` plus mounts under `/media`, `/mnt` and `/run/media/<user>`.
pub fn list_drives() -> Vec<Drive> {
    let mut out: Vec<Drive> = Vec::new();
    let mut push = |path: String, label: String| {
        if out.iter().any(|d: &Drive| d.path == path) {
            return;
        }
        let (total_bytes, free_bytes) = drive_space(&path);
        out.push(Drive {
            path,
            label,
            total_bytes,
            free_bytes,
        });
    };

    #[cfg(target_os = "windows")]
    {
        for c in b'A'..=b'Z' {
            let root = format!("{}:\\", c as char);
            if Path::new(&root).is_dir() {
                push(root.clone(), format!("{}:", c as char));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        push("/".to_string(), "Macintosh HD".to_string());
        if let Ok(rd) = std::fs::read_dir("/Volumes") {
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') {
                    continue;
                }
                let p = e.path();
                // Skip the boot-volume symlink back to / to avoid double-indexing.
                if std::fs::canonicalize(&p).map(|c| c == Path::new("/")).unwrap_or(false) {
                    continue;
                }
                if p.is_dir() {
                    push(path_string(&p), name);
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        push("/".to_string(), "Root".to_string());
        for base in ["/media", "/mnt"] {
            if let Ok(rd) = std::fs::read_dir(base) {
                for e in rd.flatten() {
                    let p = e.path();
                    if p.is_dir() {
                        push(
                            path_string(&p),
                            e.file_name().to_string_lossy().into_owned(),
                        );
                    }
                }
            }
        }
        if let Ok(user) = std::env::var("USER") {
            let base = format!("/run/media/{user}");
            if let Ok(rd) = std::fs::read_dir(&base) {
                for e in rd.flatten() {
                    let p = e.path();
                    if p.is_dir() {
                        push(
                            path_string(&p),
                            e.file_name().to_string_lossy().into_owned(),
                        );
                    }
                }
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            push(home.to_string_lossy().into_owned(), "Home".to_string());
        }
    }
    out
}

/* ------------------------------------------------------------------ */
/* Persistent index cache                                              */
/* ------------------------------------------------------------------ */

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFile {
    pub version: u32,
    pub last_scan: Option<u64>,
    pub roots: Vec<String>,
    pub entries: Vec<Entry>,
}

/// Write the index cache atomically (temp file + rename), streaming entries
/// to disk so a whole-machine index is never serialized into one big string.
pub fn write_cache(shared: &Arc<Shared>, cache_path: &Path) -> std::io::Result<()> {
    if let Some(parent) = cache_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = cache_path.with_extension("json.tmp");
    {
        let file = std::fs::File::create(&tmp)?;
        let mut w = BufWriter::new(file);
        let inner = shared.read();
        write!(
            w,
            "{{\"version\":{},\"lastScan\":{},\"roots\":{},\"entries\":[",
            CACHE_VERSION,
            serde_json::to_string(&inner.last_scan).unwrap_or_else(|_| "null".into()),
            serde_json::to_string(&inner.roots).unwrap_or_else(|_| "[]".into()),
        )?;
        let mut first = true;
        for entry in inner.entries.values() {
            if !first {
                w.write_all(b",")?;
            }
            first = false;
            serde_json::to_writer(&mut w, entry)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        }
        w.write_all(b"]}")?;
        w.flush()?;
    }
    std::fs::rename(&tmp, cache_path)
}

/// Load the cache into shared state. Returns the number of entries loaded,
/// or None when there is no usable cache (missing / wrong version / corrupt).
/// This is the "next open is instant, no rescan" path.
pub fn load_cache(shared: &Arc<Shared>, cache_path: &Path) -> Option<usize> {
    let file = std::fs::File::open(cache_path).ok()?;
    let cache: CacheFile = serde_json::from_reader(BufReader::new(file)).ok()?;
    if cache.version != CACHE_VERSION {
        return None;
    }
    let count = cache.entries.len();
    let mut inner = shared.write();
    inner.entries.clear();
    for e in cache.entries {
        inner.entries.insert(e.path.clone(), e);
    }
    inner.roots = cache.roots;
    inner.last_scan = cache.last_scan;
    Some(count)
}

pub fn save_options(shared: &Arc<Shared>) {
    if let Some(path) = shared.options_path() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&shared.read().options) {
            let _ = std::fs::write(path, json);
        }
    }
}

pub fn load_options(shared: &Arc<Shared>) {
    if let Some(path) = shared.options_path() {
        if let Ok(text) = std::fs::read_to_string(path) {
            if let Ok(opts) = serde_json::from_str::<IndexOptions>(&text) {
                shared.write().options = opts;
            }
        }
    }
}

/// Snapshot of the current index as a scan-shaped result. Works mid-scan
/// too, which is what makes search-during-indexing possible from Rust.
pub fn snapshot(shared: &Arc<Shared>, roots: Vec<String>) -> ScanResult {
    let inner = shared.read();
    let entries: Vec<Entry> = inner.entries.values().cloned().collect();
    ScanResult {
        ok: true,
        total: entries.len(),
        entries,
        truncated: false,
        roots,
        path: None,
        name: None,
        took: 0,
        skipped: 0,
        paused: shared.is_paused(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn temp_tree(tag: &str, files: usize) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nova-test-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        for i in 0..files {
            let sub = dir.join(format!("sub{}", i % 10));
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(format!("file{i}.txt")), b"x").unwrap();
        }
        dir
    }

    #[test]
    fn no_cap_by_default_and_explicit_cap_works() {
        let dir = temp_tree("nocap", 300);
        let root = path_string(&dir);

        // Default options: unlimited — all 300 files + 10 folders indexed,
        // far beyond any small synthetic limit.
        let shared = Shared::new();
        let outcome = scan_roots(&shared, &[root.clone()], &IndexOptions::default(), |_, _, _| {});
        assert!(!outcome.truncated);
        assert_eq!(shared.read().entries.len(), 310);

        // Explicit maxEntries caps and reports truncation.
        let shared2 = Shared::new();
        let opts = IndexOptions {
            max_entries: Some(25),
            ..Default::default()
        };
        let outcome2 = scan_roots(&shared2, &[root], &opts, |_, _, _| {});
        assert!(outcome2.truncated);
        assert!(shared2.read().entries.len() <= 25);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batches_stream_partial_results_during_scan() {
        // Search-during-indexing: with a small batch size the callback must
        // receive partial entries (already present in the shared index)
        // before scan_roots returns.
        let dir = temp_tree("stream", 120);
        let root = path_string(&dir);
        let shared = Shared::new();
        let seen_batches = Arc::new(Mutex::new(Vec::<usize>::new()));
        let partial_in_index = Arc::new(Mutex::new(0usize));
        let sb = Arc::clone(&seen_batches);
        let pi = Arc::clone(&partial_in_index);
        let shared_cb = Arc::clone(&shared);
        let opts = IndexOptions {
            batch_size: 10,
            ..Default::default()
        };
        scan_roots(&shared, &[root], &opts, move |batch, _scanned, _root| {
            sb.lock().unwrap().push(batch.len());
            // Entries from this batch are already queryable in the index
            // while the scan is still running.
            let n = shared_cb.read().entries.len();
            let mut slot = pi.lock().unwrap();
            if *slot == 0 && n > 0 {
                *slot = n;
            }
        });
        let batches = seen_batches.lock().unwrap();
        assert!(batches.len() > 1, "expected streamed batches, got {batches:?}");
        assert_eq!(batches.iter().sum::<usize>(), 130);
        assert!(*partial_in_index.lock().unwrap() > 0);
        assert_eq!(shared.read().entries.len(), 130);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_round_trip_is_restart() {
        // Persistence across restart: scan, write cache, drop state, load
        // into a fresh state (simulating relaunch) — same index, no rescan.
        let dir = temp_tree("cache", 40);
        let root = path_string(&dir);
        let cache = dir.join("nova-index.json");

        let shared = Shared::new();
        scan_roots(&shared, &[root.clone()], &IndexOptions::default(), |_, _, _| {});
        {
            let mut inner = shared.write();
            inner.roots = vec![root.clone()];
            inner.last_scan = Some(123_456);
        }
        write_cache(&shared, &cache).unwrap();
        let before = shared.read().entries.len();
        assert_eq!(before, 50);
        drop(shared);

        let restarted = Shared::new();
        let loaded = load_cache(&restarted, &cache).expect("cache loads");
        assert_eq!(loaded, before);
        let inner = restarted.read();
        assert_eq!(inner.roots, vec![root]);
        assert_eq!(inner.last_scan, Some(123_456));
        assert!(inner
            .entries
            .values()
            .any(|e| e.name == "file7.txt" && e.ext == "txt"));
        drop(inner);

        // Missing / corrupt cache is a clean None, not a panic.
        assert!(load_cache(&restarted, &dir.join("nope.json")).is_none());
        let bad = dir.join("bad.json");
        std::fs::write(&bad, b"{not json").unwrap();
        assert!(load_cache(&restarted, &bad).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn drive_listing_shape() {
        let drives = list_drives();
        assert!(!drives.is_empty(), "at least one drive/root expected");
        for d in &drives {
            assert!(!d.path.is_empty());
            assert!(!d.label.is_empty());
            let json = serde_json::to_value(d).unwrap();
            assert!(json.get("path").is_some());
            assert!(json.get("label").is_some());
        }
        #[cfg(target_os = "linux")]
        assert!(drives.iter().any(|d| d.path == "/"));
    }
}
