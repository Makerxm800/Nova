//! Gentle parallel indexing walk, drive listing and the persistent
//! index cache.
//!
//! Lag discipline (v2.0.1, after whole-PC lag on Windows during the
//! first whole-drive index):
//! - Walker concurrency is capped (<= 4 threads, not all cores), walker
//!   threads run below normal priority, and each walker paces itself
//!   (~80% duty cycle) so CPU/disk/AV are never saturated.
//! - Metadata comes from the directory entry itself (`dent.metadata()`,
//!   which walkdir serves from the FindFirstFile data on Windows)
//!   instead of a second `symlink_metadata` syscall per file.
//! - Entries are shared `Arc`s: batch streaming, the index map, cache
//!   snapshots and load_index never clone entry strings.
//! - IPC batches are coalesced time-based in lib.rs; the final scan
//!   result carries counts only, never a duplicate full snapshot.
//! - Cache writes snapshot Arc pointers under the lock, then serialize
//!   and write unlocked, atomically (temp file + rename).
//! - Pause and scope-switch cancellation are cooperative: walkers check
//!   per entry and stale-generation batch tails are dropped.
//!
//! First scan: drives (or chosen folders) are walked with NO entry cap
//! by default, entries stream in batches so search is usable on partial
//! results, and the index persists so the next launch is instant with
//! no rescan. The watcher (watch.rs) keeps it live afterwards.

use crate::model::*;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub ok: bool,
    /// Scan commands return this EMPTY (entries already streamed via
    /// nova://scan-batch); only load_index populates it, once at startup.
    pub entries: Vec<Arc<Entry>>,
    /// Total entries in the index after the scan.
    pub total: usize,
    /// Entries scanned by this run.
    pub count: usize,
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
    pub cancelled: bool,
    pub scope: String,
    pub scope_paths: Vec<String>,
}

pub struct ScanOutcome {
    pub truncated: bool,
    pub skipped: usize,
    pub paused: bool,
    pub cancelled: bool,
    pub scanned: usize,
}

type BatchFn = dyn Fn(&[Arc<Entry>], usize, &str) + Send + Sync;

/// Walker concurrency cap. Whole-drive indexing is IO/AV bound; more
/// threads than this mostly add contention and make the whole PC feel
/// stuck, without finishing meaningfully sooner.
pub fn walker_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().min(4))
        .unwrap_or(2)
        .max(1)
}

/// Duty-cycle pacing: after every 256 entries, if at least 8 ms of work
/// has elapsed, sleep 2 ms (~80% duty). On slow disks the elapsed time
/// is mostly IO wait and the added sleep is negligible; on fast SSDs it
/// leaves headroom for the foreground.
struct Pacer {
    since: usize,
    start: Instant,
}

impl Pacer {
    fn new() -> Self {
        Self {
            since: 0,
            start: Instant::now(),
        }
    }
    fn tick(&mut self) {
        self.since += 1;
        if self.since >= 256 {
            self.since = 0;
            if self.start.elapsed() >= Duration::from_millis(8) {
                std::thread::sleep(Duration::from_millis(2));
                self.start = Instant::now();
            }
        }
    }
}

/// Per-walker-thread batch buffer. Flushes Arc entries into the shared
/// index and to the batch callback; the tail batch flushes on drop.
/// A cancelled (stale-generation) scan drops its tail instead of
/// re-adding entries a scope prune just removed.
struct BatchBuffer {
    local: Vec<Arc<Entry>>,
    shared: Arc<Shared>,
    on_batch: Arc<BatchFn>,
    collected: Arc<AtomicUsize>,
    root_label: String,
    batch_size: usize,
    gen: u64,
}

impl BatchBuffer {
    fn push(&mut self, entry: Arc<Entry>) {
        self.local.push(entry);
        if self.local.len() >= self.batch_size {
            self.flush();
        }
    }
    fn flush(&mut self) {
        if self.local.is_empty() {
            return;
        }
        if self.shared.scan_cancelled(self.gen) {
            self.local.clear();
            return;
        }
        {
            let mut inner = self.shared.write();
            for e in self.local.iter() {
                inner.entries.insert(e.path.clone(), Arc::clone(e));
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

/// Walk `roots` with capped, paced, low-priority parallelism, streaming
/// batches into `shared` and invoking
/// `on_batch(entries, scanned_total, current_root)` per walker batch.
/// The caller coalesces batches for IPC (see BatchCoalescer).
///
/// `gen` is the scan generation from `Shared::begin_scan`; bumping the
/// generation (scope switch) or pausing stops the walk cooperatively
/// within a few entries.
///
/// No cap unless `opts.effective_limit()` is Some (explicit opt only).
/// Unreadable entries are skipped; symlinks are indexed as themselves
/// and never followed, so there are no symlink loops.
pub fn scan_roots<F>(
    shared: &Arc<Shared>,
    roots: &[String],
    opts: &IndexOptions,
    gen: u64,
    on_batch: F,
) -> ScanOutcome
where
    F: Fn(&[Arc<Entry>], usize, &str) + Send + Sync + 'static,
{
    let limit = opts.effective_limit();
    let collected = Arc::new(AtomicUsize::new(0));
    let skipped = Arc::new(AtomicUsize::new(0));
    let truncated = Arc::new(AtomicBool::new(false));
    let paused_hit = Arc::new(AtomicBool::new(false));
    let cancelled_hit = Arc::new(AtomicBool::new(false));
    let on_batch: Arc<BatchFn> = Arc::new(on_batch);
    let batch_size = opts.batch_size();

    for root in roots {
        if shared.is_paused() {
            paused_hit.store(true, Ordering::Relaxed);
            break;
        }
        if shared.scan_cancelled(gen) {
            cancelled_hit.store(true, Ordering::Relaxed);
            break;
        }
        let root_path = PathBuf::from(root);
        if !root_path.is_dir() {
            skipped.fetch_add(1, Ordering::Relaxed);
            continue;
        }
        shared.set_scanning_root(Some(root.clone()));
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
            .threads(walker_threads())
            .max_depth(opts.max_depth);
        let walker = builder.build_parallel();

        let shared = Arc::clone(shared);
        let collected = Arc::clone(&collected);
        let skipped = Arc::clone(&skipped);
        let truncated = Arc::clone(&truncated);
        let paused_hit = Arc::clone(&paused_hit);
        let cancelled_hit = Arc::clone(&cancelled_hit);
        let on_batch = Arc::clone(&on_batch);
        let opts = opts.clone();
        let root_label = root.clone();

        walker.run(|| {
            // Visitor factory runs once per walker thread.
            lower_thread_priority();
            let shared = Arc::clone(&shared);
            let collected = Arc::clone(&collected);
            let skipped = Arc::clone(&skipped);
            let truncated = Arc::clone(&truncated);
            let paused_hit = Arc::clone(&paused_hit);
            let cancelled_hit = Arc::clone(&cancelled_hit);
            let opts = opts.clone();
            let mut pacer = Pacer::new();
            let mut buffer = BatchBuffer {
                local: Vec::with_capacity(batch_size),
                shared: Arc::clone(&shared),
                on_batch: Arc::clone(&on_batch),
                collected: Arc::clone(&collected),
                root_label: root_label.clone(),
                batch_size,
                gen,
            };

            Box::new(move |result| {
                if shared.is_paused() {
                    paused_hit.store(true, Ordering::Relaxed);
                    buffer.flush();
                    return WalkState::Quit;
                }
                if shared.scan_cancelled(gen) {
                    cancelled_hit.store(true, Ordering::Relaxed);
                    buffer.flush(); // drops the tail (stale generation)
                    return WalkState::Quit;
                }
                pacer.tick();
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
                // Directory-entry metadata: on Windows walkdir serves
                // this from the enumeration data, no extra syscall.
                let meta = match dent.metadata() {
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
                        truncated.store(true, Ordering::Relaxed);
                        buffer.flush();
                        return WalkState::Quit;
                    }
                } else {
                    collected.fetch_add(1, Ordering::Relaxed);
                }
                buffer.push(Arc::new(entry_from_named(path, &meta, name)));
                WalkState::Continue
            })
        });
    }

    ScanOutcome {
        truncated: truncated.load(Ordering::Relaxed),
        skipped: skipped.load(Ordering::Relaxed),
        paused: paused_hit.load(Ordering::Relaxed),
        cancelled: cancelled_hit.load(Ordering::Relaxed),
        scanned: collected.load(Ordering::Relaxed),
    }
}

/// Collect a subtree (folder renamed/moved into the index by the
/// watcher, or a rename target). Single-threaded, paced, prunes
/// excluded directories instead of descending into them (the old
/// version walked junk/hidden subtrees and discarded the results).
/// Includes the folder itself as the first entry.
pub fn collect_subtree(root: &Path, opts: &IndexOptions) -> Vec<Arc<Entry>> {
    let mut out: Vec<Arc<Entry>> = Vec::new();
    if let Some(e) = entry_for_path(root) {
        out.push(Arc::new(e));
    }
    if !root.is_dir() {
        return out;
    }
    let max_depth = opts.max_depth.unwrap_or(usize::MAX);
    let mut pacer = Pacer::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for dent in read.flatten() {
            pacer.tick();
            let path = dent.path();
            let name = dent.file_name().to_string_lossy().into_owned();
            // DirEntry::metadata does not traverse symlinks.
            let Ok(meta) = dent.metadata() else {
                continue;
            };
            let child_depth = depth + 1;
            if child_depth > max_depth {
                continue;
            }
            if is_excluded(&path, &name, meta.is_dir(), child_depth, &meta, opts) {
                continue; // excluded dirs are pruned, never descended
            }
            let is_dir = meta.is_dir();
            out.push(Arc::new(entry_from_named(&path, &meta, name)));
            if is_dir && child_depth < max_depth {
                stack.push((path, child_depth));
            }
        }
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

static CACHE_TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Write the index cache atomically (unique temp file + rename).
/// Arc pointers are snapshotted under the read lock (milliseconds even
/// at 500k entries); serialization and disk IO happen unlocked, so a
/// ~130 MB cache write no longer blocks scan batches and the watcher
/// for its whole duration. No fsync: the cache is rebuildable and a
/// torn write is detected as corrupt on load, while fsync of a huge
/// file on a spinning disk is itself a lag spike.
pub fn write_cache(shared: &Arc<Shared>, cache_path: &Path) -> std::io::Result<()> {
    if let Some(parent) = cache_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let (last_scan, roots, entries) = {
        let inner = shared.read();
        (
            inner.last_scan,
            inner.roots.clone(),
            inner.entries.values().cloned().collect::<Vec<_>>(),
        )
    };
    let tmp = cache_path.with_extension(format!(
        "json.tmp{}-{}",
        std::process::id(),
        CACHE_TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let write_result = (|| -> std::io::Result<()> {
        let file = std::fs::File::create(&tmp)?;
        let mut w = BufWriter::with_capacity(256 * 1024, file);
        write!(
            w,
            "{{\"version\":{},\"lastScan\":{},\"roots\":{},\"entries\":[",
            CACHE_VERSION,
            serde_json::to_string(&last_scan).unwrap_or_else(|_| "null".into()),
            serde_json::to_string(&roots).unwrap_or_else(|_| "[]".into()),
        )?;
        let mut first = true;
        for entry in &entries {
            if !first {
                w.write_all(b",")?;
            }
            first = false;
            serde_json::to_writer(&mut w, entry)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        }
        w.write_all(b"]}")?;
        w.flush()
    })();
    match write_result {
        Ok(()) => std::fs::rename(&tmp, cache_path),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Load the cache into shared state. Returns the number of entries
/// kept, or None when there is no usable cache (missing / wrong
/// version / corrupt). When scope is "folders", entries outside the
/// chosen folders are pruned during load and roots become the scope
/// paths, so a cache written under "all" can never resurrect
/// out-of-scope entries. This is the "next open is instant" path.
pub fn load_cache(shared: &Arc<Shared>, cache_path: &Path) -> Option<usize> {
    shared.write().cache_loaded = true;
    let file = std::fs::File::open(cache_path).ok()?;
    let cache: CacheFile = serde_json::from_reader(BufReader::with_capacity(256 * 1024, file)).ok()?;
    if cache.version != CACHE_VERSION {
        return None;
    }
    let mut inner = shared.write();
    inner.entries.clear();
    inner.entries.reserve(cache.entries.len());
    if inner.options.scope_is_folders() {
        let keep = inner.options.scope_paths.clone();
        for e in cache.entries {
            if keep.iter().any(|r| path_under(&e.path, r)) {
                inner.entries.insert(e.path.clone(), Arc::new(e));
            }
        }
        inner.roots = keep;
    } else {
        for e in cache.entries {
            inner.entries.insert(e.path.clone(), Arc::new(e));
        }
        inner.roots = cache.roots;
    }
    inner.last_scan = cache.last_scan;
    Some(inner.entries.len())
}

pub fn save_options(shared: &Arc<Shared>) {
    let Some(path) = shared.options_path() else {
        return;
    };
    // Clone under the lock; serialize and write unlocked, atomically.
    let options = shared.read().options.clone();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&options) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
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

/* ------------------------------------------------------------------ */
/* IPC batch coalescing + cache-save debounce (pure, unit-tested)      */
/* ------------------------------------------------------------------ */

/// Coalesces walker batches into IPC emits: at most one emit per
/// `interval` (default 250 ms ≈ 4/sec) or when `max_pending` entries
/// accumulate. The old code emitted every 2000-entry walker batch
/// unthrottled — dozens of JSON payloads per second for the WebView to
/// parse and ingest, a primary whole-PC lag source. The first batch
/// emits immediately so partial search feels instant.
pub struct BatchCoalescer {
    pending: Vec<Arc<Entry>>,
    last_emit: Option<Instant>,
    interval: Duration,
    max_pending: usize,
}

impl BatchCoalescer {
    pub fn new(interval: Duration, max_pending: usize) -> Self {
        Self {
            pending: Vec::new(),
            last_emit: None, // first batch emits immediately
            interval,
            max_pending: max_pending.max(1),
        }
    }
    /// Add a walker batch; returns entries to emit now, if due.
    pub fn push(&mut self, batch: &[Arc<Entry>], now: Instant) -> Option<Vec<Arc<Entry>>> {
        self.pending.extend(batch.iter().cloned());
        let due = match self.last_emit {
            None => true,
            Some(last) => now.duration_since(last) >= self.interval,
        };
        if self.pending.len() >= self.max_pending || due {
            self.last_emit = Some(now);
            Some(std::mem::take(&mut self.pending))
        } else {
            None
        }
    }
    /// Final tail flush at scan end, so the frontend holds every entry
    /// before the scan command resolves.
    pub fn flush(&mut self) -> Option<Vec<Arc<Entry>>> {
        if self.pending.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.pending))
        }
    }
}

/// Debounces whole-index cache writes from watcher/trash/rename churn:
/// write after `quiet` with no changes, but no later than
/// `max_interval` after the first change. Scan completion and scope
/// switches bypass this (immediate async write); routine churn must
/// not rewrite a ~130 MB JSON file every few seconds.
pub struct CacheDebounce {
    quiet: Duration,
    max_interval: Duration,
    first_dirty: Option<Instant>,
    last_change: Option<Instant>,
}

impl CacheDebounce {
    pub fn new(quiet: Duration, max_interval: Duration) -> Self {
        Self {
            quiet,
            max_interval,
            first_dirty: None,
            last_change: None,
        }
    }
    pub fn mark_dirty(&mut self, now: Instant) {
        if self.first_dirty.is_none() {
            self.first_dirty = Some(now);
        }
        self.last_change = Some(now);
    }
    pub fn is_dirty(&self) -> bool {
        self.first_dirty.is_some()
    }
    pub fn should_write(&self, now: Instant) -> bool {
        match (self.first_dirty, self.last_change) {
            (Some(first), Some(last)) => {
                now.duration_since(last) >= self.quiet
                    || now.duration_since(first) >= self.max_interval
            }
            _ => false,
        }
    }
    pub fn wrote(&mut self) {
        self.first_dirty = None;
        self.last_change = None;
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

        // Default options: unlimited — all 300 files + 10 folders indexed.
        let shared = Shared::new();
        let gen = shared.begin_scan();
        let outcome = scan_roots(&shared, &[root.clone()], &IndexOptions::default(), gen, |_, _, _| {});
        assert!(!outcome.truncated);
        assert!(!outcome.cancelled);
        assert_eq!(shared.read().entries.len(), 310);

        // Explicit maxEntries caps and reports truncation.
        let shared2 = Shared::new();
        let opts = IndexOptions {
            max_entries: Some(25),
            ..Default::default()
        };
        let gen2 = shared2.begin_scan();
        let outcome2 = scan_roots(&shared2, &[root], &opts, gen2, |_, _, _| {});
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
        let gen = shared.begin_scan();
        scan_roots(&shared, &[root], &opts, gen, move |batch, _scanned, _root| {
            sb.lock().unwrap().push(batch.len());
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
    fn cancel_flag_stops_walk() {
        let dir = temp_tree("cancel", 3000);
        let root = path_string(&dir);

        // Pre-cancelled generation: nothing is indexed.
        let shared = Shared::new();
        let gen = shared.begin_scan();
        shared.cancel_scan();
        let outcome = scan_roots(&shared, &[root.clone()], &IndexOptions::default(), gen, |_, _, _| {});
        assert!(outcome.cancelled);
        assert_eq!(shared.read().entries.len(), 0);

        // Mid-scan cancel (scope switch): walk stops, tail batches are
        // dropped, and the index holds only a partial result.
        let shared2 = Shared::new();
        let shared_cb = Arc::clone(&shared2);
        let opts = IndexOptions {
            batch_size: 10,
            ..Default::default()
        };
        let gen2 = shared2.begin_scan();
        let outcome2 = scan_roots(&shared2, &[root], &opts, gen2, move |_, _, _| {
            shared_cb.cancel_scan();
        });
        assert!(outcome2.cancelled);
        let kept = shared2.read().entries.len();
        assert!(kept > 0 && kept < 3010, "partial index expected, got {kept}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_coalescer_throttles_ipc() {
        let entry = |i: usize| {
            Arc::new(Entry {
                name: format!("f{i}.txt"),
                path: format!("/x/f{i}.txt"),
                dir: "/x".into(),
                is_dir: false,
                ext: "txt".into(),
                size: 0,
                modified: 0,
                created: 0,
                kind: std::borrow::Cow::Borrowed("text"),
                source: std::borrow::Cow::Borrowed("native"),
                thumb: std::borrow::Cow::Borrowed(""),
            })
        };
        let t0 = Instant::now();
        let mut c = BatchCoalescer::new(Duration::from_millis(250), 100);
        // First batch emits immediately (instant partial search).
        assert_eq!(c.push(&[entry(1)], t0).map(|v| v.len()), Some(1));
        // Rapid follow-ups are held until the interval passes.
        assert!(c.push(&[entry(2)], t0 + Duration::from_millis(10)).is_none());
        assert!(c.push(&[entry(3)], t0 + Duration::from_millis(100)).is_none());
        let due = c.push(&[entry(4)], t0 + Duration::from_millis(260)).unwrap();
        assert_eq!(due.len(), 3);
        // Size cap forces an emit inside the interval.
        let big: Vec<_> = (0..100).map(entry).collect();
        assert_eq!(
            c.push(&big, t0 + Duration::from_millis(270)).map(|v| v.len()),
            Some(100)
        );
        // Tail flush.
        assert!(c.push(&[entry(9)], t0 + Duration::from_millis(280)).is_none());
        assert_eq!(c.flush().map(|v| v.len()), Some(1));
        assert!(c.flush().is_none());
    }

    #[test]
    fn cache_debounce_quiet_and_max_interval() {
        let t0 = Instant::now();
        let mut d = CacheDebounce::new(Duration::from_secs(10), Duration::from_secs(60));
        assert!(!d.should_write(t0));
        d.mark_dirty(t0);
        assert!(d.is_dirty());
        assert!(!d.should_write(t0 + Duration::from_secs(5)));
        // New change resets the quiet window.
        d.mark_dirty(t0 + Duration::from_secs(8));
        assert!(!d.should_write(t0 + Duration::from_secs(17)));
        assert!(d.should_write(t0 + Duration::from_secs(18)));
        d.wrote();
        assert!(!d.is_dirty());
        assert!(!d.should_write(t0 + Duration::from_secs(100)));
        // Continuous churn still writes by max_interval.
        d.mark_dirty(t0);
        for s in (9..60).step_by(9) {
            d.mark_dirty(t0 + Duration::from_secs(s));
        }
        assert!(d.should_write(t0 + Duration::from_secs(60)));
    }

    #[test]
    fn walker_concurrency_is_capped() {
        let n = walker_threads();
        assert!((1..=4).contains(&n), "walker threads {n} not capped");
    }

    #[test]
    fn cache_round_trip_is_restart() {
        // Persistence across restart: scan, write cache, drop state, load
        // into a fresh state (simulating relaunch) — same index, no rescan.
        let dir = temp_tree("cache", 40);
        let root = path_string(&dir);
        let cache = dir.join("nova-index.json");

        let shared = Shared::new();
        let gen = shared.begin_scan();
        scan_roots(&shared, &[root.clone()], &IndexOptions::default(), gen, |_, _, _| {});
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
        {
            let inner = restarted.read();
            assert_eq!(inner.roots, vec![root]);
            assert_eq!(inner.last_scan, Some(123_456));
            assert!(inner
                .entries
                .values()
                .any(|e| e.name == "file7.txt" && e.ext == "txt"));
        }

        // Scope folders prunes a cache written under "all" during load.
        let scoped = Shared::new();
        {
            let mut inner = scoped.write();
            inner.options.scope = "folders".into();
            inner.options.scope_paths = vec![path_string(&dir.join("sub1"))];
        }
        let kept = load_cache(&scoped, &cache).expect("scoped cache loads");
        assert!(kept > 0 && kept < before, "kept {kept} of {before}");
        assert!(scoped
            .read()
            .entries
            .keys()
            .all(|k| path_under(k, &path_string(&dir.join("sub1")))));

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

    #[test]
    fn large_synthetic_index_status_and_prune_sanity() {
        // 100k-entry sanity (500k numbers in the ignored bench): root
        // counting and scope pruning stay fast and correct.
        let shared = Shared::new();
        {
            let mut inner = shared.write();
            inner.entries.reserve(100_000);
            for i in 0..100_000usize {
                let drive = if i % 2 == 0 { "C:" } else { "D:" };
                let path = format!("{drive}\\Users\\u\\dir{}\\file{i}.txt", i % 1000);
                inner.entries.insert(
                    path.clone(),
                    Arc::new(Entry {
                        name: format!("file{i}.txt"),
                        path,
                        dir: String::new(),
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
            inner.roots = vec!["C:\\".into(), "D:\\".into()];
        }
        let t = Instant::now();
        let counts = root_counts(&shared.read());
        assert_eq!(counts, vec![("C:\\".into(), 50_000), ("D:\\".into(), 50_000)]);
        let counts_elapsed = t.elapsed();

        let t = Instant::now();
        let pruned = prune_to_roots(&mut shared.write(), &["C:\\".to_string()]);
        assert_eq!(pruned, 50_000);
        assert_eq!(shared.read().entries.len(), 50_000);
        println!(
            "100k root_counts {counts_elapsed:?}, prune {:?}",
            t.elapsed()
        );
        assert!(counts_elapsed < Duration::from_secs(5));
    }

    /// Bench-style measurement (not a correctness gate):
    /// cargo test bench_large_index -- --ignored --nocapture
    #[test]
    #[ignore]
    fn bench_large_index() {
        let n = 500_000usize;
        let shared = Shared::new();
        let t = Instant::now();
        {
            let mut inner = shared.write();
            inner.entries.reserve(n);
            for i in 0..n {
                let dir = format!("C:\\Users\\haidar\\Documents\\project{}\\src\\deep", i % 5000);
                let name = format!("file-{i}.rs");
                let path = format!("{dir}\\{name}");
                inner.entries.insert(
                    path.clone(),
                    Arc::new(Entry {
                        name,
                        path,
                        dir,
                        is_dir: false,
                        ext: "rs".into(),
                        size: 1234,
                        modified: 1_700_000_000_000,
                        created: 1_600_000_000_000,
                        kind: std::borrow::Cow::Borrowed("code"),
                        source: std::borrow::Cow::Borrowed("native"),
                        thumb: std::borrow::Cow::Borrowed(""),
                    }),
                );
            }
            inner.roots = vec!["C:\\".into(), "D:\\".into()];
        }
        println!("bench build {n} entries: {:?}", t.elapsed());

        let one = shared.read().entries.values().next().unwrap().clone();
        let json = serde_json::to_string(&*one).unwrap();
        println!("bench entry json {} bytes: {json}", json.len());

        let t = Instant::now();
        let entries: Vec<Arc<Entry>> = shared.read().entries.values().cloned().collect();
        println!("bench load_index Arc clone {} entries: {:?}", entries.len(), t.elapsed());
        let t = Instant::now();
        let text = serde_json::to_string(&entries).unwrap();
        println!(
            "bench entries direct serialize {} MB: {:?}",
            text.len() / 1_000_000,
            t.elapsed()
        );
        drop(text);
        drop(entries);

        let t = Instant::now();
        let counts = root_counts(&shared.read());
        println!("bench root_counts {counts:?}: {:?}", t.elapsed());

        let cache = std::env::temp_dir().join(format!("nova-bench-cache-{}.json", std::process::id()));
        let t = Instant::now();
        write_cache(&shared, &cache).unwrap();
        let bytes = std::fs::metadata(&cache).unwrap().len();
        println!("bench write_cache {} MB: {:?}", bytes / 1_000_000, t.elapsed());
        let restarted = Shared::new();
        let t = Instant::now();
        let loaded = load_cache(&restarted, &cache).unwrap();
        println!("bench load_cache {loaded} entries: {:?}", t.elapsed());
        let _ = std::fs::remove_file(&cache);

        let t = Instant::now();
        let kept = shared
            .read()
            .entries
            .keys()
            .filter(|k| path_under(k, "C:\\Users\\haidar\\Documents"))
            .count();
        println!("bench path_under scan kept={kept}: {:?}", t.elapsed());
    }
}
