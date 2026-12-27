//! File actions, previews and the honest update check.
//!
//! Every subprocess is silent on Windows (CREATE_NO_WINDOW) and Nova never
//! requests elevation for anything.

use crate::model::*;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn silent_command(program: &str) -> Command {
    #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn ok() -> serde_json::Value {
    serde_json::json!({ "ok": true })
}

fn err_value(error: impl std::fmt::Display) -> serde_json::Value {
    serde_json::json!({ "ok": false, "error": error.to_string() })
}

/* ------------------------------------------------------------------ */
/* Open / reveal / copy / trash / rename / properties                  */
/* ------------------------------------------------------------------ */

pub fn open_path(target: &str) -> serde_json::Value {
    let path = Path::new(target);
    if !path.exists() {
        return err_value("Path does not exist");
    }
    #[cfg(target_os = "windows")]
    {
        // ShellExecuteW opens with the associated app; no console, no shell
        // quoting hazards, no elevation ("open" verb only, never "runas").
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let verb: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
        let file: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1, // SW_SHOWNORMAL
            )
        };
        if result as isize > 32 {
            ok()
        } else {
            err_value(format!("Windows could not open this path (code {})", result as isize))
        }
    }
    #[cfg(target_os = "macos")]
    {
        match silent_command("open").arg(target).spawn() {
            Ok(_) => ok(),
            Err(e) => err_value(e),
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        match silent_command("xdg-open").arg(target).spawn() {
            Ok(_) => ok(),
            Err(e) => err_value(e),
        }
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        err_value("Opening paths is not supported on this platform")
    }
}

pub fn reveal_path(target: &str) -> serde_json::Value {
    let path = Path::new(target);
    if !path.exists() {
        return err_value("Path does not exist");
    }
    #[cfg(target_os = "windows")]
    {
        match silent_command("explorer.exe")
            .arg(format!("/select,{target}"))
            .spawn()
        {
            Ok(_) => ok(),
            Err(e) => err_value(e),
        }
    }
    #[cfg(target_os = "macos")]
    {
        match silent_command("open").arg("-R").arg(target).spawn() {
            Ok(_) => ok(),
            Err(e) => err_value(e),
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // No portable "select file" on Linux; open the containing folder.
        let dir = if path.is_dir() {
            target.to_string()
        } else {
            path.parent()
                .map(path_string)
                .unwrap_or_else(|| target.to_string())
        };
        match silent_command("xdg-open").arg(dir).spawn() {
            Ok(_) => ok(),
            Err(e) => err_value(e),
        }
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        err_value("Reveal is not supported on this platform")
    }
}

/// Copy text to the OS clipboard via arboard. On failure the path is still
/// returned so the frontend can fall back to navigator.clipboard.
pub fn copy_path(target: &str) -> serde_json::Value {
    match arboard::Clipboard::new().and_then(|mut c| c.set_text(target.to_string())) {
        Ok(()) => serde_json::json!({ "ok": true, "path": target }),
        Err(e) => serde_json::json!({ "ok": false, "path": target, "error": e.to_string() }),
    }
}

/// Safe delete: OS trash / Recycle Bin via the `trash` crate, never unlink.
pub fn trash_path(target: &str) -> serde_json::Value {
    if !Path::new(target).exists() {
        return err_value("Path does not exist");
    }
    match trash::delete(target) {
        Ok(()) => ok(),
        Err(e) => err_value(e),
    }
}

/// Rename within the same folder. Validates the new name (no separators,
/// no reserved names) and never overwrites an existing path.
pub fn rename_path(target: &str, new_name: &str) -> serde_json::Value {
    let name = match validate_new_name(new_name) {
        Ok(n) => n,
        Err(e) => return err_value(e),
    };
    let path = Path::new(target);
    if !path.exists() {
        return err_value("Path does not exist");
    }
    let parent: PathBuf = path.parent().map(Path::to_path_buf).unwrap_or_default();
    let dest = parent.join(&name);
    if dest == path {
        return serde_json::json!({ "ok": true, "newPath": target, "path": target });
    }
    if dest.exists() {
        return err_value(format!("\"{name}\" already exists in this folder"));
    }
    match std::fs::rename(path, &dest) {
        Ok(()) => {
            let new_path = path_string(&dest);
            serde_json::json!({ "ok": true, "newPath": new_path, "path": new_path })
        }
        Err(e) => err_value(e),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Properties {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    pub is_dir: bool,
    pub readonly: bool,
    pub ext: String,
}

pub fn properties(target: &str) -> Result<Properties, String> {
    let path = Path::new(target);
    let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    let entry = entry_from(path, &meta);
    Ok(Properties {
        name: entry.name,
        path: entry.path,
        size: entry.size,
        modified: entry.modified,
        created: entry.created,
        is_dir: entry.is_dir,
        readonly: meta.permissions().readonly(),
        ext: entry.ext,
    })
}

/// Real per-file OS icons: extracting shell icons on Windows/macOS needs
/// platform icon APIs (SHGetFileInfo + bitmap conversion / NSWorkspace)
/// that are not honestly shippable untested here, and a generic embedded
/// icon set would be fake. So this returns None and the frontend keeps its
/// own honest per-kind icons. The command exists so the bridge contract is
/// stable if real extraction lands later.
pub fn file_icon(_target: &str) -> Option<String> {
    None
}

/* ------------------------------------------------------------------ */
/* Preview                                                             */
/* ------------------------------------------------------------------ */

pub fn mime_for(ext: &str) -> &'static str {
    match ext {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "opus" => "audio/opus",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

pub fn is_text_ext(ext: &str) -> bool {
    matches!(
        ext,
        "txt" | "md" | "markdown" | "mdx" | "log" | "nfo" | "json" | "jsonc" | "js" | "mjs"
            | "cjs" | "ts" | "tsx" | "jsx" | "css" | "scss" | "sass" | "less" | "html" | "htm"
            | "xml" | "yml" | "yaml" | "toml" | "ini" | "cfg" | "conf" | "env" | "sh" | "bash"
            | "zsh" | "fish" | "ps1" | "bat" | "cmd" | "py" | "rb" | "go" | "rs" | "java"
            | "kt" | "c" | "h" | "cpp" | "hpp" | "cs" | "php" | "lua" | "swift" | "dart"
            | "vue" | "svelte" | "astro" | "sql" | "csv" | "tsv" | "rst" | "tex" | "gitignore"
            | "editorconfig" | "makefile" | "properties"
    )
}

/// Same shapes as the Electron bridge:
/// - text:  {ok:true, kind:"text", text, mime:"text/plain", size, truncated}
/// - media: {ok:true, kind:"media-url", mime, url:<filesystem path>, size}
///   The frontend adapter turns `url` (a raw path, exactly as Electron
///   returned it) into a Tauri asset-protocol URL for streaming/seeking.
/// - else:  {ok:false, reason:"unsupported"|"error", mime?, size?, error?}
/// Text is capped (default 1 MiB, opts.maxBytes overrides); larger text
/// files return the first chunk with truncated:true instead of failing.
pub fn read_preview(target: &str, opts: &serde_json::Value) -> serde_json::Value {
    let path = Path::new(target);
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) => {
            return serde_json::json!({ "ok": false, "reason": "error", "error": e.to_string() })
        }
    };
    if meta.is_dir() {
        return serde_json::json!({ "ok": false, "reason": "unsupported", "size": 0 });
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = ext_of(&name);
    let mime = mime_for(&ext);
    let size = meta.len();
    let is_media = mime.starts_with("image/")
        || mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime == "application/pdf";

    if is_text_ext(&ext) {
        let cap = opts
            .get("maxBytes")
            .and_then(|v| v.as_u64())
            .filter(|n| *n > 0)
            .unwrap_or(1024 * 1024);
        let to_read = size.min(cap);
        match std::fs::File::open(path).and_then(|f| {
            let mut buf = Vec::with_capacity(to_read as usize);
            f.take(to_read).read_to_end(&mut buf)?;
            Ok(buf)
        }) {
            Ok(buf) => {
                return serde_json::json!({
                    "ok": true,
                    "kind": "text",
                    "text": String::from_utf8_lossy(&buf),
                    "mime": "text/plain",
                    "size": size,
                    "truncated": size > cap,
                });
            }
            Err(e) => {
                return serde_json::json!({
                    "ok": false, "reason": "error", "error": e.to_string(), "size": size
                });
            }
        }
    }
    if is_media {
        return serde_json::json!({
            "ok": true, "kind": "media-url", "mime": mime, "url": target, "size": size
        });
    }
    serde_json::json!({ "ok": false, "reason": "unsupported", "mime": mime, "size": size })
}

/* ------------------------------------------------------------------ */
/* Update check (honest, manual)                                       */
/* ------------------------------------------------------------------ */

/// Ask GitHub for the latest Makerxm800/Nova release. Any failure (offline,
/// no releases yet, rate limit) is reported honestly with ok:false; Nova
/// never pretends an update check succeeded.
pub fn check_update() -> serde_json::Value {
    let current = APP_VERSION;
    // Install the ring crypto provider for ureq's rustls (no-op if set).
    let _ = rustls::crypto::ring::default_provider().install_default();
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(10)))
        .build();
    let agent: ureq::Agent = config.into();
    let response = agent
        .get("https://api.github.com/repos/Makerxm800/Nova/releases/latest")
        .header("User-Agent", format!("Nova-Search/{current}"))
        .header("Accept", "application/vnd.github+json")
        .call();
    let mut response = match response {
        Ok(r) => r,
        Err(e) => {
            return serde_json::json!({
                "ok": false, "current": current, "latest": null, "url": null,
                "updateAvailable": false, "error": e.to_string(),
            });
        }
    };
    let body: serde_json::Value = match response.body_mut().read_json() {
        Ok(v) => v,
        Err(e) => {
            return serde_json::json!({
                "ok": false, "current": current, "latest": null, "url": null,
                "updateAvailable": false, "error": e.to_string(),
            });
        }
    };
    let tag = body
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let url = body
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/Makerxm800/Nova/releases")
        .to_string();
    if tag.is_empty() {
        return serde_json::json!({
            "ok": false, "current": current, "latest": null, "url": url,
            "updateAvailable": false, "error": "GitHub returned no release tag",
        });
    }
    let latest = tag.trim_start_matches(['v', 'V']).to_string();
    serde_json::json!({
        "ok": true,
        "current": current,
        "latest": latest,
        "url": url,
        "updateAvailable": version_is_newer(&latest, current),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_shapes() {
        let dir = std::env::temp_dir().join(format!("nova-test-preview-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let txt = dir.join("notes.md");
        std::fs::write(&txt, b"# hello").unwrap();
        let v = read_preview(&path_string(&txt), &serde_json::json!({}));
        assert_eq!(v["ok"], true);
        assert_eq!(v["kind"], "text");
        assert_eq!(v["text"], "# hello");
        assert_eq!(v["truncated"], false);

        // Oversized text truncates honestly instead of failing.
        let big = dir.join("big.log");
        std::fs::write(&big, vec![b'x'; 5000]).unwrap();
        let v = read_preview(&path_string(&big), &serde_json::json!({ "maxBytes": 100 }));
        assert_eq!(v["kind"], "text");
        assert_eq!(v["truncated"], true);
        assert_eq!(v["text"].as_str().unwrap().len(), 100);

        let mp4 = dir.join("clip.mp4");
        std::fs::write(&mp4, b"not really video").unwrap();
        let v = read_preview(&path_string(&mp4), &serde_json::json!({}));
        assert_eq!(v["kind"], "media-url");
        assert_eq!(v["mime"], "video/mp4");
        assert_eq!(v["url"], path_string(&mp4));

        let bin = dir.join("data.bin");
        std::fs::write(&bin, b"\x00\x01").unwrap();
        let v = read_preview(&path_string(&bin), &serde_json::json!({}));
        assert_eq!(v["ok"], false);
        assert_eq!(v["reason"], "unsupported");

        let v = read_preview(&path_string(&dir.join("missing.txt")), &serde_json::json!({}));
        assert_eq!(v["ok"], false);
        assert_eq!(v["reason"], "error");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rename_and_properties() {
        let dir = std::env::temp_dir().join(format!("nova-test-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.txt");
        let b = dir.join("b.txt");
        std::fs::write(&a, b"a").unwrap();
        std::fs::write(&b, b"b").unwrap();

        // No overwrite.
        let v = rename_path(&path_string(&a), "b.txt");
        assert_eq!(v["ok"], false);
        // No escaping the folder.
        let v = rename_path(&path_string(&a), "../evil.txt");
        assert_eq!(v["ok"], false);
        // Happy path.
        let v = rename_path(&path_string(&a), "renamed.txt");
        assert_eq!(v["ok"], true);
        assert!(v["newPath"].as_str().unwrap().ends_with("renamed.txt"));
        assert!(dir.join("renamed.txt").exists());

        let p = properties(&path_string(&b)).unwrap();
        assert_eq!(p.name, "b.txt");
        assert_eq!(p.ext, "txt");
        assert_eq!(p.size, 1);
        assert!(!p.is_dir);
        assert!(properties(&path_string(&dir.join("missing"))).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
