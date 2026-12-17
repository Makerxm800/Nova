use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use walkdir::WalkDir;

const MAX_PER_ROOT: usize = 60_000;
const MAX_TOTAL: usize = 240_000;
const MAX_TEXT_PREVIEW_BYTES: u64 = 1_048_576; // 1 MB

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "$recycle.bin",
    "system volume information",
    "windows",
    "winsxs",
    "program files",
    "program files (x86)",
    "programdata",
    "appdata",
    ".trash",
    ".trashes",
    ".spotlight-v100",
    ".fseventsd",
    "library",
    "proc",
    "sys",
    "dev",
    "run",
    "__pycache__",
    ".cache",
];

#[derive(Serialize)]
struct PlatformInfo {
    platform: &'static str,
    version: String,
    #[serde(rename = "appVersion")]
    app_version: String,
    home: String,
    desktop: bool,
    shell: &'static str,
}

#[derive(Serialize, Clone)]
struct ScanEntry {
    name: String,
    path: String,
    ext: String,
    #[serde(rename = "isDir")]
    is_dir: bool,
    size: u64,
    modified: u64,
    thumb: String,
}

#[derive(Serialize)]
struct ScanResult {
    root: String,
    entries: Vec<ScanEntry>,
    took: u64,
    truncated: bool,
}

#[derive(Serialize, Clone)]
struct ScanProgress {
    root: String,
    count: usize,
    total: usize,
}

#[derive(Deserialize, Default)]
struct ScanOpts {
    #[serde(default)]
    quiet: bool,
    #[serde(default)]
    max_entries: Option<usize>,
}

#[derive(Serialize)]
struct PreviewResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Serialize)]
struct FileInspection {
    ok: bool,
    path: String,
    name: String,
    #[serde(rename = "isDir")]
    is_dir: bool,
    #[serde(rename = "isSymlink")]
    is_symlink: bool,
    #[serde(rename = "readOnly")]
    read_only: bool,
    size: u64,
    modified: u64,
    created: u64,
    ext: String,
    mime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
struct ActionResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn should_skip_dir(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_lowercase();
    SKIP_DIRS.contains(&lower.as_str())
}

fn mtime_millis(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn mime_for_ext(ext: &str) -> (&'static str, bool, bool) {
    match ext {
        "jpg" | "jpeg" => ("image/jpeg", true, false),
        "png" => ("image/png", true, false),
        "gif" => ("image/gif", true, false),
        "webp" => ("image/webp", true, false),
        "avif" => ("image/avif", true, false),
        "bmp" => ("image/bmp", true, false),
        "svg" => ("image/svg+xml", true, true),
        "ico" => ("image/x-icon", true, false),
        "mp4" | "m4v" => ("video/mp4", true, false),
        "webm" => ("video/webm", true, false),
        "mov" => ("video/quicktime", true, false),
        "mkv" => ("video/x-matroska", true, false),
        "mp3" => ("audio/mpeg", true, false),
        "wav" => ("audio/wav", true, false),
        "ogg" => ("audio/ogg", true, false),
        "flac" => ("audio/flac", true, false),
        "m4a" => ("audio/mp4", true, false),
        "aac" => ("audio/aac", true, false),
        "pdf" => ("application/pdf", true, false),
        "txt" | "md" | "markdown" | "mdx" | "log" | "nfo" | "readme" | "license"
        | "json" | "jsonc" | "json5" | "js" | "mjs" | "cjs" | "ts" | "mts" | "cts"
        | "tsx" | "jsx" | "css" | "scss" | "sass" | "less" | "styl" | "html" | "htm"
        | "xhtml" | "xml" | "xsl" | "yml" | "yaml" | "toml" | "ini" | "cfg" | "conf"
        | "env" | "sh" | "bash" | "zsh" | "fish" | "ps1" | "psm1" | "bat" | "cmd"
        | "py" | "pyw" | "rb" | "go" | "rs" | "java" | "kt" | "kts" | "c" | "h"
        | "cpp" | "cxx" | "hpp" | "hh" | "cc" | "cs" | "php" | "lua" | "swift"
        | "dart" | "vue" | "svelte" | "astro" | "sql" | "csv" | "tsv" | "ipynb"
        | "rst" | "adoc" | "tex" | "diff" | "patch" | "gitignore" | "gitattributes"
        | "editorconfig" | "gradle" | "cmake" | "makefile" | "dockerfile" | "properties" => {
            ("text/plain", false, true)
        }
        _ => ("application/octet-stream", false, false),
    }
}

fn collect_drives() -> Vec<String> {
    let mut roots = Vec::new();
    #[cfg(target_os = "windows")]
    {
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if Path::new(&root).exists() {
                roots.push(root);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        roots.push("/".to_string());
        if let Ok(read) = fs::read_dir("/Volumes") {
            for entry in read.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    roots.push(p.to_string_lossy().to_string());
                }
            }
        }
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Some(home) = dirs::home_dir() {
            roots.push(home.to_string_lossy().to_string());
        } else {
            roots.push("/".to_string());
        }
    }
    roots
}

fn walk_root(
    app: &AppHandle,
    root: &str,
    limit: usize,
    total_so_far: usize,
    quiet: bool,
) -> (Vec<ScanEntry>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let walker = WalkDir::new(root)
        .follow_links(false)
        .same_file_system(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() && should_skip_dir(e.path()) {
                return false;
            }
            true
        });

    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if out.len() >= limit || total_so_far + out.len() >= MAX_TOTAL {
            truncated = true;
            break;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let is_dir = meta.is_dir();
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let ext = if is_dir {
            String::new()
        } else {
            path.extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default()
        };
        out.push(ScanEntry {
            name,
            path: path.to_string_lossy().to_string(),
            ext,
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            modified: mtime_millis(&meta),
            thumb: String::new(),
        });
        if !quiet && out.len() % 500 == 0 {
            let _ = app.emit(
                "nova:scan-progress",
                ScanProgress {
                    root: root.to_string(),
                    count: out.len(),
                    total: total_so_far + out.len(),
                },
            );
        }
    }
    (out, truncated)
}

#[tauri::command]
fn platform(app: AppHandle) -> PlatformInfo {
    let os = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let version = app.package_info().version.to_string();
    let home = dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    PlatformInfo {
        platform: os,
        version: version.clone(),
        app_version: version,
        home,
        desktop: true,
        shell: "tauri-v2",
    }
}

#[tauri::command]
async fn pick_folders(app: AppHandle) -> Vec<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose folders to index in Nova Search")
        .pick_folders(move |picked| {
            let paths = picked
                .unwrap_or_default()
                .into_iter()
                .filter_map(|p| p.into_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            let _ = tx.send(paths);
        });
    rx.recv().unwrap_or_default()
}

#[tauri::command]
async fn scan_folder(
    app: AppHandle,
    folder: String,
    opts: Option<ScanOpts>,
) -> Result<ScanResult, String> {
    let opts = opts.unwrap_or_default();
    let limit = opts.max_entries.unwrap_or(MAX_PER_ROOT).min(MAX_TOTAL);
    let started = Instant::now();
    let folder_clone = folder.clone();
    let app_clone = app.clone();
    let (entries, truncated) = tauri::async_runtime::spawn_blocking(move || {
        walk_root(&app_clone, &folder_clone, limit, 0, opts.quiet)
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(ScanResult {
        root: folder,
        entries,
        took: started.elapsed().as_millis() as u64,
        truncated,
    })
}

#[tauri::command]
fn list_drives() -> Vec<String> {
    collect_drives()
}

#[tauri::command]
async fn scan_computer(app: AppHandle, opts: Option<ScanOpts>) -> Result<ScanResult, String> {
    let opts = opts.unwrap_or_default();
    let started = Instant::now();
    let roots = collect_drives();
    let app_clone = app.clone();
    let (entries, truncated) = tauri::async_runtime::spawn_blocking(move || {
        let mut all = Vec::new();
        let mut any_truncated = false;
        for root in roots {
            if all.len() >= MAX_TOTAL {
                any_truncated = true;
                break;
            }
            let remaining = MAX_TOTAL - all.len();
            let (batch, trunc) =
                walk_root(&app_clone, &root, remaining.min(MAX_PER_ROOT), all.len(), opts.quiet);
            all.extend(batch);
            if trunc {
                any_truncated = true;
            }
        }
        (all, any_truncated)
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(ScanResult {
        root: "This PC".to_string(),
        entries,
        took: started.elapsed().as_millis() as u64,
        truncated,
    })
}

#[tauri::command]
async fn read_preview(file: String) -> PreviewResult {
    let path = PathBuf::from(&file);
    let Ok(meta) = fs::metadata(&path) else {
        return PreviewResult {
            ok: false,
            kind: None,
            text: None,
            mime: None,
            url: None,
            size: None,
            truncated: None,
            reason: Some("not-found"),
        };
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let (mime, is_media, is_text) = mime_for_ext(&ext);
    let size = meta.len();

    if is_text && size <= MAX_TEXT_PREVIEW_BYTES {
        if let Ok(bytes) = fs::read(&path) {
            return PreviewResult {
                ok: true,
                kind: Some("text"),
                text: Some(String::from_utf8_lossy(&bytes).to_string()),
                mime: Some("text/plain".to_string()),
                url: None,
                size: Some(size),
                truncated: Some(false),
                reason: None,
            };
        }
    }

    if is_media {
        return PreviewResult {
            ok: true,
            kind: Some("media-url"),
            text: None,
            mime: Some(mime.to_string()),
            url: Some(file),
            size: Some(size),
            truncated: None,
            reason: None,
        };
    }

    PreviewResult {
        ok: false,
        kind: None,
        text: None,
        mime: Some(mime.to_string()),
        url: None,
        size: Some(size),
        truncated: None,
        reason: Some(if is_text { "file-too-large" } else { "unsupported" }),
    }
}

#[tauri::command]
fn inspect_file(target: String) -> FileInspection {
    let path = PathBuf::from(&target);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&target)
        .to_string();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let (mime, _, _) = mime_for_ext(&ext);

    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            let is_symlink = meta.file_type().is_symlink();
            let real_meta = fs::metadata(&path).unwrap_or_else(|_| meta.clone());
            let created = real_meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let sym_target = if is_symlink {
                fs::read_link(&path).ok().map(|p| p.to_string_lossy().to_string())
            } else {
                None
            };
            FileInspection {
                ok: true,
                path: target,
                name,
                is_dir: real_meta.is_dir(),
                is_symlink,
                read_only: real_meta.permissions().readonly(),
                size: if real_meta.is_dir() { 0 } else { real_meta.len() },
                modified: mtime_millis(&real_meta),
                created,
                ext,
                mime: mime.to_string(),
                target: sym_target,
                error: None,
            }
        }
        Err(e) => FileInspection {
            ok: false,
            path: target,
            name,
            is_dir: false,
            is_symlink: false,
            read_only: false,
            size: 0,
            modified: 0,
            created: 0,
            ext,
            mime: mime.to_string(),
            target: None,
            error: Some(e.to_string()),
        },
    }
}

#[tauri::command]
fn open_path(app: AppHandle, target: String) -> ActionResult {
    match app.opener().open_path(target, None::<&str>) {
        Ok(()) => ActionResult { ok: true, error: None },
        Err(e) => ActionResult { ok: false, error: Some(e.to_string()) },
    }
}

#[tauri::command]
fn reveal(app: AppHandle, target: String) -> ActionResult {
    match app.opener().reveal_item_in_dir(target) {
        Ok(()) => ActionResult { ok: true, error: None },
        Err(e) => ActionResult { ok: false, error: Some(e.to_string()) },
    }
}

#[tauri::command]
fn copy_path(app: AppHandle, target: String) -> ActionResult {
    match app.clipboard().write_text(target) {
        Ok(()) => ActionResult { ok: true, error: None },
        Err(e) => ActionResult { ok: false, error: Some(e.to_string()) },
    }
}

#[tauri::command]
fn trash_path(target: String) -> ActionResult {
    match trash::delete(&target) {
        Ok(()) => ActionResult { ok: true, error: None },
        Err(e) => ActionResult { ok: false, error: Some(e.to_string()) },
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            platform,
            pick_folders,
            scan_folder,
            list_drives,
            scan_computer,
            read_preview,
            inspect_file,
            open_path,
            reveal,
            copy_path,
            trash_path
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nova Search");
}
