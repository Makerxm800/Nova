//! Shared data model for Nova's index.
//!
//! Honest architecture note: Nova does NOT read the NTFS MFT or USN journal.
//! That is how voidtools Everything gets its speed on Windows, and it needs
//! administrator rights and/or a system service. Nova never asks for
//! elevation. The honest route used here is a parallel folder walk
//! (the `ignore` crate), a persistent on-disk index so the next launch is
//! instant with no rescan, and a live filesystem watcher (`notify`) that
//! keeps the index current for adds, renames and deletes.

use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const APP_NAME: &str = "Nova Search";
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_IDENTIFIER: &str = "app.nova.search";
pub const CACHE_VERSION: u32 = 1;

fn cow_is_empty(s: &Cow<'static, str>) -> bool {
    s.is_empty()
}
fn cow_is_native(s: &Cow<'static, str>) -> bool {
    s.is_empty() || &**s == "native"
}

/// One indexed file or folder. Frontend shape:
/// `{name, path, dir, isDir, ext, size, modified, created, kind}` plus
/// `source`/`thumb` only when they carry information (they never do from
/// Rust: source is always "native", thumb always "" — the bridge adapter
/// re-adds both defaults). Omitting the two constant fields and keeping
/// kind/source/thumb as borrowed `Cow`s cuts per-entry allocation and
/// ~10% of index JSON size at whole-drive scale (500k entries).
/// `modified`/`created` are milliseconds since the Unix epoch (0 = unknown).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    /// Parent folder path ("" for a drive root).
    #[serde(default)]
    pub dir: String,
    pub is_dir: bool,
    /// Lowercase extension without the dot ("" for folders / no extension).
    #[serde(default)]
    pub ext: String,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    /// Coarse kind: folder|image|video|audio|pdf|doc|text|code|sheet|archive|font|other.
    /// The frontend's own describe() refines this; it is never load-bearing.
    #[serde(default)]
    pub kind: Cow<'static, str>,
    #[serde(default, skip_serializing_if = "cow_is_native")]
    pub source: Cow<'static, str>,
    /// Always "" from Rust: Nova does not fabricate thumbnails natively.
    #[serde(default, skip_serializing_if = "cow_is_empty")]
    pub thumb: Cow<'static, str>,
}

/// Options accepted by scan_folder / scan_computer / set_index_options.
/// All fields optional; unknown fields (thumbnails, quiet, onProgress, ...)
/// from the old Electron bridge are ignored.
///
/// There is NO entry cap by default: `max_entries`/`limit` only limit the
/// scan when the caller explicitly passes one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IndexOptions {
    pub max_entries: Option<usize>,
    /// Electron-era alias for max_entries.
    pub limit: Option<usize>,
    pub include_hidden: bool,
    pub include_system: bool,
    pub exclude_folders: Vec<String>,
    pub exclude_extensions: Vec<String>,
    pub max_depth: Option<usize>,
    /// Index scope: "all" (every drive) or "folders" (only scope_paths).
    /// Persisted in the options file; set via set_scan_scope.
    pub scope: String,
    /// Chosen folders when scope == "folders" (kept when scope == "all"
    /// so switching back restores the selection).
    pub scope_paths: Vec<String>,
    /// Internal: entries per walker batch buffer (not part of the JS
    /// contract). IPC batches are coalesced separately, time-based.
    #[serde(skip)]
    pub batch_size: usize,
}

impl Default for IndexOptions {
    fn default() -> Self {
        Self {
            max_entries: None,
            limit: None,
            include_hidden: false,
            include_system: false,
            exclude_folders: Vec::new(),
            exclude_extensions: Vec::new(),
            max_depth: None,
            scope: "all".to_string(),
            scope_paths: Vec::new(),
            batch_size: 4096,
        }
    }
}

impl IndexOptions {
    pub fn effective_limit(&self) -> Option<usize> {
        self.max_entries.or(self.limit).filter(|n| *n > 0)
    }
    pub fn batch_size(&self) -> usize {
        if self.batch_size == 0 {
            4096
        } else {
            self.batch_size
        }
    }
    pub fn scope_is_folders(&self) -> bool {
        self.scope.eq_ignore_ascii_case("folders")
    }
    pub fn scope_name(&self) -> &'static str {
        if self.scope_is_folders() {
            "folders"
        } else {
            "all"
        }
    }
    /// Merge a partial options object over the stored one (set_index_options).
    pub fn merged(&self, patch: &serde_json::Value) -> IndexOptions {
        let mut base = serde_json::to_value(self).unwrap_or(serde_json::json!({}));
        if let (Some(obj), Some(patch_obj)) = (base.as_object_mut(), patch.as_object()) {
            for (k, v) in patch_obj {
                obj.insert(k.clone(), v.clone());
            }
        }
        let mut out: IndexOptions = serde_json::from_value(base).unwrap_or_default();
        out.batch_size = self.batch_size();
        out
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    pub path: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_bytes: Option<u64>,
}

pub struct Inner {
    /// Entries are `Arc`s so batch streaming, cache snapshots and
    /// load_index share them instead of cloning ~7 strings per entry
    /// (the old final-snapshot clone of a 500k index was a lag spike).
    pub entries: HashMap<String, Arc<Entry>>,
    pub roots: Vec<String>,
    pub last_scan: Option<u64>,
    pub options: IndexOptions,
    pub data_dir: Option<PathBuf>,
    pub watching: bool,
    pub watcher: Option<notify::RecommendedWatcher>,
    /// Wake-up channel for the watcher debounce thread. Changed paths
    /// themselves accumulate in `Shared::watch_pending` (a deduplicating
    /// set), so an event storm cannot queue unbounded duplicate batches.
    pub watch_tx: Option<std::sync::mpsc::Sender<()>>,
    /// True once the on-disk cache has been loaded (or found absent), so
    /// load_index never re-reads a huge cache file on every call.
    pub cache_loaded: bool,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
            roots: Vec::new(),
            last_scan: None,
            options: IndexOptions::default(),
            data_dir: None,
            watching: false,
            watcher: None,
            watch_tx: None,
            cache_loaded: false,
        }
    }
}

/// Shared index state, managed by Tauri and cloned into worker threads.
#[derive(Default)]
pub struct Shared {
    pub inner: RwLock<Inner>,
    pub paused: AtomicBool,
    pub scanning: AtomicBool,
    /// Scan generation: each scan claims a new generation; cancelling
    /// (scope switch) bumps it, and walkers/batch flushes of a stale
    /// generation stop and drop their tail instead of re-adding
    /// out-of-scope entries after a prune.
    pub scan_gen: AtomicU64,
    /// Entries scanned so far by the in-flight scan (status/progress).
    pub scanned: AtomicUsize,
    pub scanning_root: Mutex<Option<String>>,
    /// Deduplicated changed paths waiting for the debounce thread.
    pub watch_pending: Mutex<HashSet<PathBuf>>,
    /// Set when the pending set hit its cap and events were dropped;
    /// surfaced in status so the frontend can offer a rescan.
    pub watch_overflow: AtomicBool,
    /// Index changed since the cache was last written.
    pub cache_dirty: AtomicBool,
    /// A cache writer thread is active (writes are serialized; a dirty
    /// flag raised mid-write triggers one more pass).
    pub cache_writing: AtomicBool,
}

impl Shared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn read(&self) -> std::sync::RwLockReadGuard<'_, Inner> {
        self.inner.read().unwrap_or_else(|e| e.into_inner())
    }
    pub fn write(&self) -> std::sync::RwLockWriteGuard<'_, Inner> {
        self.inner.write().unwrap_or_else(|e| e.into_inner())
    }
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }
    /// Claim a new scan generation and return it.
    pub fn begin_scan(&self) -> u64 {
        self.scan_gen.fetch_add(1, Ordering::SeqCst) + 1
    }
    /// Cooperatively cancel the in-flight scan (if any): walkers check
    /// the generation per entry and quit; stale batch tails are dropped.
    pub fn cancel_scan(&self) {
        self.scan_gen.fetch_add(1, Ordering::SeqCst);
    }
    pub fn scan_cancelled(&self, gen: u64) -> bool {
        self.scan_gen.load(Ordering::Relaxed) != gen
    }
    pub fn set_scanning_root(&self, root: Option<String>) {
        *self.scanning_root.lock().unwrap_or_else(|e| e.into_inner()) = root;
    }
    pub fn scanning_root(&self) -> Option<String> {
        self.scanning_root
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    pub fn cache_path(&self) -> Option<PathBuf> {
        self.read()
            .data_dir
            .as_ref()
            .map(|d| d.join("nova-index.json"))
    }
    pub fn options_path(&self) -> Option<PathBuf> {
        self.read()
            .data_dir
            .as_ref()
            .map(|d| d.join("nova-options.json"))
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn time_ms(t: std::io::Result<SystemTime>) -> u64 {
    match t {
        Ok(t) => t
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        Err(_) => 0,
    }
}

/// Lowercase extension without the dot. ".gitignore" has no extension;
/// "archive.tar.gz" -> "gz" (matching path.extname in the Electron bridge).
pub fn ext_of(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    match base.rfind('.') {
        Some(0) | None => String::new(),
        Some(i) if i + 1 >= base.len() => String::new(),
        Some(i) => base[i + 1..].to_ascii_lowercase(),
    }
}

pub fn kind_of(ext: &str, is_dir: bool) -> &'static str {
    if is_dir {
        return "folder";
    }
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "avif" | "bmp" | "ico" | "svg" | "tif"
        | "tiff" | "heic" | "heif" => "image",
        "mp4" | "m4v" | "webm" | "mov" | "mkv" | "avi" | "wmv" | "flv" | "mpg" | "mpeg" => {
            "video"
        }
        "mp3" | "wav" | "ogg" | "oga" | "flac" | "m4a" | "aac" | "opus" | "wma" | "aiff" => {
            "audio"
        }
        "pdf" => "pdf",
        "doc" | "docx" | "odt" | "rtf" | "pages" | "epub" | "mobi" => "doc",
        "txt" | "md" | "markdown" | "log" | "nfo" | "rst" | "tex" => "text",
        "js" | "mjs" | "cjs" | "ts" | "tsx" | "jsx" | "css" | "scss" | "html" | "htm" | "json"
        | "xml" | "yml" | "yaml" | "toml" | "ini" | "sh" | "bash" | "zsh" | "ps1" | "bat"
        | "cmd" | "py" | "rb" | "go" | "rs" | "java" | "kt" | "c" | "h" | "cpp" | "hpp"
        | "cs" | "php" | "lua" | "swift" | "dart" | "vue" | "svelte" | "sql" => "code",
        "xls" | "xlsx" | "ods" | "csv" | "tsv" | "numbers" => "sheet",
        "zip" | "rar" | "7z" | "tar" | "gz" | "bz2" | "xz" | "iso" | "dmg" => "archive",
        "ttf" | "otf" | "woff" | "woff2" => "font",
        "exe" | "msi" | "app" | "dll" | "so" | "dylib" | "appimage" | "com" | "scr" => "exec",
        _ => "other",
    }
}

pub fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Build an Entry from a path + its symlink metadata (never follows links,
/// so a symlink is indexed as itself and can never create a walk loop).
pub fn entry_from(path: &Path, meta: &std::fs::Metadata) -> Entry {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path_string(path));
    entry_from_named(path, meta, name)
}

/// entry_from with the file name already materialized by the walker, so
/// the hot walk path does not allocate it twice.
pub fn entry_from_named(path: &Path, meta: &std::fs::Metadata, name: String) -> Entry {
    let is_dir = meta.is_dir();
    let ext = if is_dir { String::new() } else { ext_of(&name) };
    Entry {
        dir: path.parent().map(path_string).unwrap_or_default(),
        kind: Cow::Borrowed(kind_of(&ext, is_dir)),
        name,
        path: path_string(path),
        is_dir,
        ext,
        size: if is_dir { 0 } else { meta.len() },
        modified: time_ms(meta.modified()),
        created: time_ms(meta.created()),
        source: Cow::Borrowed("native"),
        thumb: Cow::Borrowed(""),
    }
}

pub fn entry_for_path(path: &Path) -> Option<Entry> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    Some(entry_from(path, &meta))
}

pub(crate) fn norm_path(s: &str) -> String {
    s.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase()
}

fn is_sep(b: u8) -> bool {
    b == b'/' || b == b'\\'
}

/// Allocation-free normalized comparison helpers for the hot walk/watch
/// paths: separators are interchangeable and ASCII case is ignored,
/// matching `norm_path` semantics without building strings per entry
/// (the old code allocated 2-3 strings for every walked file and for
/// every index key scanned during watcher removals).
fn norm_byte(b: u8) -> u8 {
    if is_sep(b) {
        b'/'
    } else {
        b.to_ascii_lowercase()
    }
}

fn path_norm_eq(path: &str, normalized: &str) -> bool {
    let p = path.as_bytes();
    let n = normalized.as_bytes();
    p.len() == n.len() && p.iter().zip(n).all(|(a, b)| norm_byte(*a) == *b)
}

fn path_norm_ends_with(path: &str, normalized_suffix: &str) -> bool {
    let p = path.as_bytes();
    let n = normalized_suffix.as_bytes();
    p.len() >= n.len()
        && p[p.len() - n.len()..]
            .iter()
            .zip(n)
            .all(|(a, b)| norm_byte(*a) == *b)
}

fn path_norm_contains(path: &str, normalized_needle: &str) -> bool {
    let p = path.as_bytes();
    let n = normalized_needle.as_bytes();
    !n.is_empty()
        && p.len() >= n.len()
        && (0..=p.len() - n.len()).any(|i| {
            p[i..i + n.len()]
                .iter()
                .zip(n)
                .all(|(a, b)| norm_byte(*a) == *b)
        })
}

const JUNK_DIR_NAMES: &[&str] = &[
    "$recycle.bin",
    "system volume information",
    "$winreagent",
    "$windows.~bt",
    "$windows.~ws",
    "config.msi",
    "msocache",
    "$sysreset",
    "recovery",
    ".trashes",
    ".spotlight-v100",
    ".fseventsd",
    ".documentrevisions-v100",
    ".temporaryitems",
    ".apdisk",
    ".cache",
];

const JUNK_FILE_NAMES: &[&str] = &[
    "pagefile.sys",
    "hiberfil.sys",
    "swapfile.sys",
    "dumpstack.log",
    "dumpstack.log.tmp",
    ".ds_store",
    "thumbs.db",
];

fn name_in(name: &str, list: &[&str]) -> bool {
    list.iter().any(|j| name.eq_ignore_ascii_case(j))
}

/// OS junk / temp / cache locations excluded by default (includeSystem
/// turns this list off, except pseudo-filesystems which are always skipped
/// because walking them hangs or loops). Deliberately NOT excluded:
/// node_modules, .git, AppData, the Windows folder itself, or any other
/// user content — Everything indexes those, and so does Nova.
pub fn is_os_junk(path: &Path, name: &str, is_dir: bool) -> bool {
    // Pseudo / volatile filesystems: never walk, even with includeSystem.
    // (to_str is allocation-free for valid UTF-8 paths, the common case.)
    let p: Cow<'_, str> = match path.to_str() {
        Some(s) => Cow::Borrowed(s),
        None => path.to_string_lossy(),
    };
    if path_norm_eq(&p, "/proc") || path_norm_eq(&p, "/sys") || path_norm_eq(&p, "/dev") {
        return true;
    }
    if is_dir {
        if name_in(name, JUNK_DIR_NAMES) {
            return true;
        }
        // Temp locations matched by path shape, not by bare name, so a user
        // folder literally called "Temp" in a project is still indexed.
        if path_norm_ends_with(&p, "/appdata/local/temp")
            || path_norm_ends_with(&p, "/windows/temp")
            || path_norm_eq(&p, "/tmp")
            || path_norm_eq(&p, "/var/tmp")
            || path_norm_eq(&p, "/private/tmp")
            || path_norm_eq(&p, "/private/var/tmp")
            || path_norm_contains(&p, "/private/var/folders/")
            || path_norm_ends_with(&p, "/.trash")
        {
            return true;
        }
    } else if name_in(name, JUNK_FILE_NAMES) {
        return true;
    }
    false
}

/// True when any path segment below the matched watch root is junk,
/// hidden (unless included) or a temp location — used to drop watcher
/// events in the callback before they queue up. Whole-drive watching on
/// Windows otherwise delivers a constant storm from Temp/AppData/browser
/// caches that Nova never indexes; processing those events (including an
/// O(index) removal scan per deleted temp file) was a major lag source.
/// The root's own segments are not judged: a user-chosen hidden folder
/// still watches fine.
pub fn is_junk_path(path: &Path, roots: &[String], opts: &IndexOptions) -> bool {
    let p: Cow<'_, str> = match path.to_str() {
        Some(s) => Cow::Borrowed(s),
        None => path.to_string_lossy(),
    };
    if !opts.include_system
        && (path_norm_contains(&p, "/appdata/local/temp/")
            || path_norm_ends_with(&p, "/appdata/local/temp")
            || path_norm_contains(&p, "/windows/temp/")
            || path_norm_contains(&p, "/private/var/folders/"))
    {
        return true;
    }
    // Segments below the longest matching root (all segments if none match).
    let mut best = 0usize;
    for root in roots {
        if path_under(&p, root) && root.len() > best {
            best = root.len();
        }
    }
    let rel = p[best..].trim_start_matches(['/', '\\']);
    for seg in rel.split(['/', '\\']) {
        if seg.is_empty() {
            continue;
        }
        if !opts.include_hidden && seg.len() > 1 && seg.starts_with('.') {
            return true;
        }
        if !opts.include_system && name_in(seg, JUNK_DIR_NAMES) {
            return true;
        }
    }
    if !opts.include_system {
        // Separator-agnostic final segment (Windows paths judged on any OS).
        let name = p.rsplit(['/', '\\']).next().unwrap_or(&p);
        if name_in(name, JUNK_FILE_NAMES) {
            return true;
        }
    }
    false
}

#[cfg(target_os = "windows")]
pub fn has_hidden_or_system_attr(meta: &std::fs::Metadata) -> (bool, bool) {
    use std::os::windows::fs::MetadataExt;
    let attrs = meta.file_attributes();
    (attrs & 0x2 != 0, attrs & 0x4 != 0) // FILE_ATTRIBUTE_HIDDEN / _SYSTEM
}

#[cfg(not(target_os = "windows"))]
pub fn has_hidden_or_system_attr(_meta: &std::fs::Metadata) -> (bool, bool) {
    (false, false)
}

/// Decide whether a walked item is excluded. `depth` is relative to the
/// scan root; the root itself (depth 0) is never excluded — the user (or a
/// drive scan) explicitly asked for it.
pub fn is_excluded(
    path: &Path,
    name: &str,
    is_dir: bool,
    depth: usize,
    meta: &std::fs::Metadata,
    opts: &IndexOptions,
) -> bool {
    if depth == 0 {
        return false;
    }
    if !opts.include_hidden {
        let (hidden_attr, _) = has_hidden_or_system_attr(meta);
        if hidden_attr || name.starts_with('.') {
            // .cache etc. are also junk, but hidden covers them first.
            return true;
        }
    }
    if !opts.include_system {
        let (_, system_attr) = has_hidden_or_system_attr(meta);
        if system_attr || is_os_junk(path, name, is_dir) {
            return true;
        }
    } else if is_os_junk(path, name, is_dir)
        && matches!(norm_path(&path_string(path)).as_str(), "/proc" | "/sys" | "/dev")
    {
        return true;
    }
    // User-configured folder exclusions: match by folder name or by path
    // prefix (case-insensitive, separator-insensitive).
    if is_dir && !opts.exclude_folders.is_empty() {
        let p = norm_path(&path_string(path));
        for ex in &opts.exclude_folders {
            let e = norm_path(ex);
            if e.is_empty() {
                continue;
            }
            if e.eq_ignore_ascii_case(name) || p == e || p.starts_with(&format!("{e}/")) {
                return true;
            }
        }
    }
    if !is_dir && !opts.exclude_extensions.is_empty() {
        let ext = ext_of(name);
        if !ext.is_empty()
            && opts
                .exclude_extensions
                .iter()
                .any(|e| e.trim_start_matches('.').eq_ignore_ascii_case(&ext))
        {
            return true;
        }
    }
    false
}

/// Validate a rename target name. Returns the trimmed name or an error.
/// Rejects path separators, "." / "..", NUL, trailing dot/space and Windows
/// reserved device names, so a rename can never escape its folder.
pub fn validate_new_name(new_name: &str) -> Result<String, String> {
    let name = new_name.trim();
    if name.is_empty() {
        return Err("Name is empty".to_string());
    }
    if name == "." || name == ".." {
        return Err("Name cannot be . or ..".to_string());
    }
    if name.contains(['/', '\\', '\0']) {
        return Err("Name cannot contain path separators".to_string());
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Err("Name cannot end with a dot or space".to_string());
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6"
            | "COM7" | "COM8" | "COM9" | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6"
            | "LPT7" | "LPT8" | "LPT9"
    ) {
        return Err(format!("\"{name}\" is a reserved system name"));
    }
    Ok(name.to_string())
}

/// True when `path` is `root` itself or lives underneath it
/// (separator- and ASCII-case-insensitive, so it behaves on Windows
/// paths too). Allocation-free: this runs over every index key during
/// scope prunes, watcher removals and root counting, where the old
/// normalize-both-sides version allocated several strings per key.
pub fn path_under(path: &str, root: &str) -> bool {
    let p = path.as_bytes();
    let r = root.as_bytes();
    // Effective root length ignoring trailing separators ("C:\\" -> "C:",
    // "/home/u/" -> "/home/u", "/" -> "" meaning the filesystem root).
    let mut rlen = r.len();
    while rlen > 0 && is_sep(r[rlen - 1]) {
        rlen -= 1;
    }
    if rlen == 0 {
        // Root is "/" (or empty): only a real separator root matches.
        return !r.is_empty() && !p.is_empty() && is_sep(p[0]);
    }
    if p.len() < rlen {
        return false;
    }
    // Fast path: identical spelling/case (the common case for indexed
    // keys vs their roots) is a single memcmp.
    if &p[..rlen] == &r[..rlen] {
        return p.len() == rlen || is_sep(p[rlen]);
    }
    for i in 0..rlen {
        if norm_byte(p[i]) != norm_byte(r[i]) {
            return false;
        }
    }
    p.len() == rlen || is_sep(p[rlen])
}

/// Drop every entry not under one of `roots`; returns how many were
/// pruned. Single retain pass with allocation-free prefix checks.
pub fn prune_to_roots(inner: &mut Inner, roots: &[String]) -> usize {
    let before = inner.entries.len();
    inner
        .entries
        .retain(|path, _| roots.iter().any(|r| path_under(path, r)));
    before - inner.entries.len()
}

/// Per-root entry counts for status, in `roots` order. Each entry is
/// assigned to its longest matching root so nested roots do not
/// double-count and the counts sum to the indexed total (entries under
/// no root are uncounted). Allocation-free prefix checks; measured in
/// the bench test at 500k entries.
pub fn root_counts(inner: &Inner) -> Vec<(String, usize)> {
    let roots = &inner.roots;
    let mut order: Vec<usize> = (0..roots.len()).collect();
    order.sort_by_key(|&i| std::cmp::Reverse(roots[i].len()));
    let mut counts = vec![0usize; roots.len()];
    for path in inner.entries.keys() {
        for &i in &order {
            if path_under(path, &roots[i]) {
                counts[i] += 1;
                break;
            }
        }
    }
    roots.iter().cloned().zip(counts).collect()
}

/// Apply a scope switch to the index state (pure state change; the
/// caller cancels any in-flight scan first, then persists options,
/// restarts the watcher and emits status). Returns entries pruned.
/// - "folders": roots become `paths`, entries outside them are pruned.
/// - "all": roots become `all_roots` (drives), nothing is pruned, and
///   the folder selection is remembered in scope_paths.
pub fn apply_scope(
    inner: &mut Inner,
    scope: &str,
    paths: &[String],
    all_roots: &[String],
) -> usize {
    if scope.eq_ignore_ascii_case("folders") {
        inner.options.scope = "folders".to_string();
        inner.options.scope_paths = paths.to_vec();
        inner.roots = paths.to_vec();
        prune_to_roots(inner, paths)
    } else {
        inner.options.scope = "all".to_string();
        if !paths.is_empty() {
            inner.options.scope_paths = paths.to_vec();
        }
        inner.roots = all_roots.to_vec();
        0
    }
}

/// Lower the calling thread's scheduling priority so background indexing
/// yields to the foreground app the user is actually using. Only call on
/// dedicated worker threads (walker pool, cache writer, watch thread) —
/// never on pooled threads that later run UI work.
/// Windows: THREAD_PRIORITY_BELOW_NORMAL via windows-sys.
/// Unix: nice(5) (per-thread on Linux; process-wide on macOS, where the
/// value is mild and indexing is the app's main background job anyway).
pub fn lower_thread_priority() {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
        };
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
    #[cfg(unix)]
    unsafe {
        // Absolute value (not a delta), so repeated calls are idempotent.
        let _ = libc::setpriority(libc::PRIO_PROCESS, 0, 5);
    }
}

/// Compare dotted numeric versions ("v2.0.0" vs "2.0.0-beta.4").
/// Pre-release suffixes sort below the same release number.
pub fn version_is_newer(latest: &str, current: &str) -> bool {
    fn parse(v: &str) -> (Vec<u64>, bool) {
        let v = v.trim().trim_start_matches(['v', 'V']);
        let (core, pre) = match v.split_once('-') {
            Some((c, _)) => (c, true),
            None => (v, false),
        };
        let nums = core
            .split('.')
            .map(|p| {
                p.chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse::<u64>()
                    .unwrap_or(0)
            })
            .collect();
        (nums, pre)
    }
    let (mut a, a_pre) = parse(latest);
    let (mut b, b_pre) = parse(current);
    let len = a.len().max(b.len());
    a.resize(len, 0);
    b.resize(len, 0);
    if a != b {
        return a > b;
    }
    // Same numbers: a release beats a pre-release.
    !a_pre && b_pre
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ext_and_kind_helpers() {
        assert_eq!(ext_of("Photo.JPG"), "jpg");
        assert_eq!(ext_of("archive.tar.gz"), "gz");
        assert_eq!(ext_of(".gitignore"), "");
        assert_eq!(ext_of("noext"), "");
        assert_eq!(ext_of("trailing."), "");
        assert_eq!(kind_of("mp4", false), "video");
        assert_eq!(kind_of("mp3", false), "audio");
        assert_eq!(kind_of("", true), "folder");
        assert_eq!(kind_of("xyz", false), "other");
        assert_eq!(kind_of("exe", false), "exec");
    }

    #[test]
    fn entry_building_shape() {
        let dir = std::env::temp_dir().join(format!("nova-test-entry-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Song.MP3");
        std::fs::write(&file, b"12345").unwrap();
        let e = entry_for_path(&file).expect("entry");
        assert_eq!(e.name, "Song.MP3");
        assert_eq!(e.ext, "mp3");
        assert_eq!(e.kind, "audio");
        assert_eq!(e.size, 5);
        assert!(!e.is_dir);
        assert!(e.modified > 0);
        assert_eq!(e.dir, path_string(&dir));
        assert_eq!(&*e.source, "native");
        let json = serde_json::to_value(&e).unwrap();
        // Frontend-facing keys; constant source/thumb are omitted on the
        // wire (the bridge adapter re-adds them) to shrink index JSON.
        for key in [
            "name", "path", "dir", "isDir", "ext", "size", "modified", "created", "kind",
        ] {
            assert!(json.get(key).is_some(), "missing key {key}");
        }
        assert!(json.get("source").is_none());
        assert!(json.get("thumb").is_none());
        // Old caches with source/thumb present still deserialize, and new
        // compact entries round-trip with defaults.
        let back: Entry = serde_json::from_value(json).unwrap();
        assert_eq!(back.name, "Song.MP3");
        assert_eq!(&*back.kind, "audio");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn exclusion_matching() {
        let opts = IndexOptions {
            exclude_folders: vec!["Build Output".into(), "/data/skip-me".into()],
            exclude_extensions: vec![".log".into(), "tmp".into()],
            ..Default::default()
        };
        let meta_dir = std::fs::metadata(std::env::temp_dir()).unwrap();
        // OS junk excluded by default, user content is not.
        assert!(is_excluded(
            Path::new("C:\\$Recycle.Bin"),
            "$Recycle.Bin",
            true,
            1,
            &meta_dir,
            &IndexOptions::default()
        ));
        assert!(!is_excluded(
            Path::new("/home/u/project/node_modules"),
            "node_modules",
            true,
            1,
            &meta_dir,
            &IndexOptions::default()
        ));
        assert!(!is_excluded(
            Path::new("/home/u/project/.git"),
            ".git",
            true,
            1,
            &meta_dir,
            &IndexOptions {
                include_hidden: true,
                ..Default::default()
            },
        ));
        // Hidden excluded unless include_hidden.
        assert!(is_excluded(
            Path::new("/home/u/.secret"),
            ".secret",
            true,
            1,
            &meta_dir,
            &IndexOptions::default()
        ));
        // User folder exclusions by name and by path.
        assert!(is_excluded(
            Path::new("/home/u/build output"),
            "build output",
            true,
            1,
            &meta_dir,
            &opts
        ));
        assert!(is_excluded(
            Path::new("/data/skip-me"),
            "skip-me",
            true,
            1,
            &meta_dir,
            &opts
        ));
        // Extension exclusions (dot optional).
        let meta_file = std::fs::metadata(file!()).unwrap();
        assert!(is_excluded(
            Path::new("/home/u/a.LOG"),
            "a.LOG",
            false,
            1,
            &meta_file,
            &opts
        ));
        assert!(!is_excluded(
            Path::new("/home/u/a.txt"),
            "a.txt",
            false,
            1,
            &meta_file,
            &opts
        ));
        // Root itself is never excluded.
        assert!(!is_excluded(
            Path::new("/tmp"),
            "tmp",
            true,
            0,
            &meta_dir,
            &IndexOptions::default()
        ));
        // Default is unlimited; only an explicit opt caps the scan.
        assert_eq!(IndexOptions::default().effective_limit(), None);
        assert_eq!(
            IndexOptions {
                max_entries: Some(10),
                ..Default::default()
            }
            .effective_limit(),
            Some(10)
        );
    }

    #[test]
    fn rename_validation() {
        assert_eq!(validate_new_name("  notes.txt ").unwrap(), "notes.txt");
        for bad in ["", " ", ".", "..", "a/b", "a\\b", "name.", "CON", "con.txt", "LPT1"] {
            assert!(validate_new_name(bad).is_err(), "should reject {bad:?}");
        }
        assert!(validate_new_name("my file (2).mp4").is_ok());
        assert!(validate_new_name(".hidden-file").is_ok());
    }

    #[test]
    fn path_under_and_versions() {
        assert!(path_under("C:\\Users\\a\\b.txt", "C:\\Users\\a"));
        assert!(path_under("/home/u/x", "/home/u"));
        assert!(!path_under("/home/u2/x", "/home/u"));
        // Drive / filesystem roots and trailing separators.
        assert!(path_under("C:\\Users\\a", "C:\\"));
        assert!(path_under("c:/users/a", "C:\\"));
        assert!(!path_under("D:\\x", "C:\\"));
        assert!(path_under("/home/u/x", "/"));
        assert!(path_under("/home/u/x", "/home/u/"));
        assert!(path_under("/home/u", "/home/u"));
        assert!(!path_under("/home/u/x", ""));
        assert!(version_is_newer("v2.0.1", "2.0.0"));
        assert!(version_is_newer("2.0.0", "2.0.0-beta.4"));
        assert!(!version_is_newer("v2.0.0", "2.0.0"));
        assert!(!version_is_newer("v1.9.9", "2.0.0"));
    }

    fn synthetic_entry(path: &str) -> Arc<Entry> {
        Arc::new(Entry {
            name: path.rsplit(['/', '\\']).next().unwrap_or(path).to_string(),
            path: path.to_string(),
            dir: String::new(),
            is_dir: false,
            ext: "txt".into(),
            size: 1,
            modified: 0,
            created: 0,
            kind: Cow::Borrowed("text"),
            source: Cow::Borrowed("native"),
            thumb: Cow::Borrowed(""),
        })
    }

    #[test]
    fn scope_prune_all_to_folders_and_back() {
        let mut inner = Inner::default();
        for p in [
            "C:\\Keep\\a.txt",
            "C:\\Keep\\sub\\b.txt",
            "C:\\Drop\\c.txt",
            "D:\\elsewhere\\d.txt",
        ] {
            inner.entries.insert(p.to_string(), synthetic_entry(p));
        }
        inner.roots = vec!["C:\\".into(), "D:\\".into()];
        assert_eq!(
            root_counts(&inner),
            vec![("C:\\".to_string(), 3), ("D:\\".to_string(), 1)]
        );

        // all -> folders: kept root survives, everything else pruned.
        let pruned = apply_scope(
            &mut inner,
            "folders",
            &["C:\\Keep".to_string()],
            &["C:\\".into(), "D:\\".into()],
        );
        assert_eq!(pruned, 2);
        assert_eq!(inner.entries.len(), 2);
        assert!(inner.entries.keys().all(|k| path_under(k, "C:\\Keep")));
        assert_eq!(inner.roots, vec!["C:\\Keep".to_string()]);
        assert_eq!(inner.options.scope_name(), "folders");
        assert_eq!(inner.options.scope_paths, vec!["C:\\Keep".to_string()]);
        assert_eq!(root_counts(&inner), vec![("C:\\Keep".to_string(), 2)]);

        // folders -> all: nothing pruned, selection remembered.
        let pruned = apply_scope(&mut inner, "all", &[], &["C:\\".into(), "D:\\".into()]);
        assert_eq!(pruned, 0);
        assert_eq!(inner.entries.len(), 2);
        assert_eq!(inner.roots, vec!["C:\\".to_string(), "D:\\".to_string()]);
        assert_eq!(inner.options.scope_name(), "all");
        assert_eq!(inner.options.scope_paths, vec!["C:\\Keep".to_string()]);
    }

    #[test]
    fn junk_path_filtering_for_watcher() {
        let opts = IndexOptions::default();
        let roots = vec!["C:\\".to_string()];
        // Temp/cache/hidden churn is dropped before it queues.
        assert!(is_junk_path(
            Path::new("C:\\Users\\u\\AppData\\Local\\Temp\\x.tmp"),
            &roots,
            &opts
        ));
        assert!(is_junk_path(
            Path::new("C:\\$Recycle.Bin\\S-1-5\\file"),
            &roots,
            &opts
        ));
        assert!(is_junk_path(
            Path::new("C:\\Users\\u\\.cache\\y"),
            &roots,
            &opts
        ));
        assert!(is_junk_path(
            Path::new("C:\\Users\\u\\docs\\Thumbs.db"),
            &roots,
            &opts
        ));
        // Real user content passes, including a project folder named Temp.
        assert!(!is_junk_path(
            Path::new("C:\\Users\\u\\Documents\\report.docx"),
            &roots,
            &opts
        ));
        assert!(!is_junk_path(
            Path::new("C:\\dev\\project\\Temp\\main.rs"),
            &roots,
            &opts
        ));
        // A user-chosen hidden root is not judged by its own segments.
        let hidden_root = vec!["/home/u/.config".to_string()];
        assert!(!is_junk_path(
            Path::new("/home/u/.config/app/settings.json"),
            &hidden_root,
            &opts
        ));
        assert!(is_junk_path(
            Path::new("/home/u/.config/app/.cache/x"),
            &hidden_root,
            &opts
        ));
    }
}
