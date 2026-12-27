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
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const APP_NAME: &str = "Nova Search";
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const APP_IDENTIFIER: &str = "app.nova.search";
pub const CACHE_VERSION: u32 = 1;

/// One indexed file or folder. This is the exact shape the frontend
/// (`public/js/app.js` ingestNativeScan) already consumes from the old
/// Electron bridge, plus additive fields it may use when present:
/// `{name, path, dir, isDir, ext, size, modified, created, kind, source, thumb}`.
/// `modified`/`created` are milliseconds since the Unix epoch (0 = unknown).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    /// Parent folder path ("" for a drive root).
    pub dir: String,
    pub is_dir: bool,
    /// Lowercase extension without the dot ("" for folders / no extension).
    pub ext: String,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    /// Coarse kind: folder|image|video|audio|pdf|doc|text|code|sheet|archive|font|other.
    /// The frontend's own describe() refines this; it is never load-bearing.
    pub kind: String,
    pub source: String,
    /// Always "" from Rust: Nova does not fabricate thumbnails natively.
    pub thumb: String,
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
    /// Internal: entries per streamed batch (not part of the JS contract).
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
            batch_size: 2000,
        }
    }
}

impl IndexOptions {
    pub fn effective_limit(&self) -> Option<usize> {
        self.max_entries.or(self.limit).filter(|n| *n > 0)
    }
    pub fn batch_size(&self) -> usize {
        if self.batch_size == 0 {
            2000
        } else {
            self.batch_size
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
    pub entries: HashMap<String, Entry>,
    pub roots: Vec<String>,
    pub last_scan: Option<u64>,
    pub options: IndexOptions,
    pub data_dir: Option<PathBuf>,
    pub watching: bool,
    pub watcher: Option<notify::RecommendedWatcher>,
    /// Channel the watcher callback sends changed paths into; the debounce
    /// thread owns the receiving end. Kept here so a restarted watcher can
    /// reuse the same channel.
    pub watch_tx: Option<std::sync::mpsc::Sender<Vec<PathBuf>>>,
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
        }
    }
}

/// Shared index state, managed by Tauri and cloned into worker threads.
#[derive(Default)]
pub struct Shared {
    pub inner: RwLock<Inner>,
    pub paused: AtomicBool,
    pub scanning: AtomicBool,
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
        self.paused.load(std::sync::atomic::Ordering::SeqCst)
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
    let is_dir = meta.is_dir();
    let ext = if is_dir { String::new() } else { ext_of(&name) };
    Entry {
        dir: path.parent().map(path_string).unwrap_or_default(),
        kind: kind_of(&ext, is_dir).to_string(),
        name,
        path: path_string(path),
        is_dir,
        ext,
        size: if is_dir { 0 } else { meta.len() },
        modified: time_ms(meta.modified()),
        created: time_ms(meta.created()),
        source: "native".to_string(),
        thumb: String::new(),
    }
}

pub fn entry_for_path(path: &Path) -> Option<Entry> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    Some(entry_from(path, &meta))
}

fn norm_path(s: &str) -> String {
    s.replace('\\', "/").trim_end_matches('/').to_ascii_lowercase()
}

/// OS junk / temp / cache locations excluded by default (includeSystem
/// turns this list off, except pseudo-filesystems which are always skipped
/// because walking them hangs or loops). Deliberately NOT excluded:
/// node_modules, .git, AppData, the Windows folder itself, or any other
/// user content — Everything indexes those, and so does Nova.
pub fn is_os_junk(path: &Path, name: &str, is_dir: bool) -> bool {
    let lower = name.to_ascii_lowercase();
    // Pseudo / volatile filesystems: never walk, even with includeSystem.
    let p = norm_path(&path_string(path));
    if matches!(p.as_str(), "/proc" | "/sys" | "/dev") {
        return true;
    }
    if is_dir {
        match lower.as_str() {
            // Windows OS junk
            "$recycle.bin" | "system volume information" | "$winreagent" | "$windows.~bt"
            | "$windows.~ws" | "config.msi" | "msocache" | "$sysreset" | "recovery" => {
                return true;
            }
            // macOS OS junk
            ".trashes" | ".spotlight-v100" | ".fseventsd" | ".documentrevisions-v100"
            | ".temporaryitems" | ".apdisk" => return true,
            // Generic cache dir (XDG cache etc.)
            ".cache" => return true,
            _ => {}
        }
        // Temp locations matched by path shape, not by bare name, so a user
        // folder literally called "Temp" in a project is still indexed.
        if p.ends_with("/appdata/local/temp")
            || p.ends_with("/windows/temp")
            || p == "/tmp"
            || p == "/var/tmp"
            || p == "/private/tmp"
            || p == "/private/var/tmp"
            || p.contains("/private/var/folders/")
            || p.ends_with("/.trash")
        {
            return true;
        }
    } else {
        match lower.as_str() {
            "pagefile.sys" | "hiberfil.sys" | "swapfile.sys" | "dumpstack.log"
            | "dumpstack.log.tmp" | ".ds_store" | "thumbs.db" => return true,
            _ => {}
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
            if e == name.to_ascii_lowercase() || p == e || p.starts_with(&format!("{e}/")) {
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
/// (separator- and case-insensitive, so it behaves on Windows paths too).
pub fn path_under(path: &str, root: &str) -> bool {
    let p = norm_path(path);
    let r = norm_path(root);
    if r.is_empty() {
        return false;
    }
    p == r || p.starts_with(&format!("{r}/"))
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
        assert_eq!(e.source, "native");
        let json = serde_json::to_value(&e).unwrap();
        // Exact frontend-facing keys.
        for key in [
            "name", "path", "dir", "isDir", "ext", "size", "modified", "created", "kind",
            "source", "thumb",
        ] {
            assert!(json.get(key).is_some(), "missing key {key}");
        }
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
        assert!(version_is_newer("v2.0.1", "2.0.0"));
        assert!(version_is_newer("2.0.0", "2.0.0-beta.4"));
        assert!(!version_is_newer("v2.0.0", "2.0.0"));
        assert!(!version_is_newer("v1.9.9", "2.0.0"));
    }
}
