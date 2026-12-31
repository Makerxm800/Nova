//! Silent in-app updates from the latest Makerxm800/Nova GitHub release.
//!
//! Normal path (installed Windows, macOS .app, Linux AppImage): check the
//! real latest release, download the exact platform/architecture asset,
//! verify its size and SHA-256 digest when GitHub provides one, show
//! progress, then hand off to a copied helper process. The helper waits
//! for Nova to exit (so no file is locked), installs silently in place
//! (NSIS `/S /D=<same folder>` on Windows, bundle swap on macOS, AppImage
//! replace on Linux), relaunches Nova, and rolls back / relaunches the
//! old copy if the install step fails. Settings and the persistent index
//! live in the app-data folder, outside the install folder, so they
//! survive every path here.
//!
//! Honest fallbacks (never a silent conversion): a Windows portable copy
//! downloads the portable ZIP and reveals it; a Linux .deb install
//! downloads the .deb and reveals it (installing it needs the system
//! package manager / admin, which Nova never requests); a macOS copy
//! outside an .app bundle downloads the DMG and reveals it.
//!
//! Every subprocess is silent on Windows (CREATE_NO_WINDOW). Nova never
//! requests elevation. A failed download or verification leaves the
//! working version untouched and reports the exact error.

use crate::model::{version_is_newer, APP_VERSION};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const RELEASE_API: &str = "https://api.github.com/repos/Makerxm800/Nova/releases/latest";
const RELEASE_PAGE: &str = "https://github.com/Makerxm800/Nova/releases";
static UPDATE_RUNNING: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn silent_command(program: &Path) -> Command {
    #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asset {
    pub name: String,
    pub url: String,
    pub size: u64,
    pub digest: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallKind {
    WindowsInstalled,
    WindowsPortable,
    MacApp,
    MacManual,
    LinuxAppImage,
    LinuxDeb,
    LinuxManual,
    Unsupported,
}

impl InstallKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::WindowsInstalled => "windows-installed",
            Self::WindowsPortable => "windows-portable",
            Self::MacApp => "macos-app",
            Self::MacManual => "macos-manual",
            Self::LinuxAppImage => "linux-appimage",
            Self::LinuxDeb => "linux-deb",
            Self::LinuxManual => "linux-manual",
            Self::Unsupported => "unsupported",
        }
    }
    pub fn can_silent(self) -> bool {
        matches!(
            self,
            Self::WindowsInstalled | Self::MacApp | Self::LinuxAppImage
        )
    }
    pub fn manual_reason(self) -> Option<&'static str> {
        match self {
            Self::WindowsPortable => Some(
                "This is the portable copy, so Nova downloads the portable ZIP for you to unzip over it — it never turns a portable copy into an installed one.",
            ),
            Self::MacManual => Some(
                "Nova is not running from an app bundle, so it downloads the DMG for you to open instead of replacing itself.",
            ),
            Self::LinuxDeb => Some(
                "This copy was installed from the .deb package, so Nova downloads the new .deb for your package manager — installing it needs admin rights Nova never asks for.",
            ),
            Self::LinuxManual => Some(
                "Nova cannot tell how this Linux copy was installed, so it downloads the AppImage for you instead of replacing itself.",
            ),
            Self::Unsupported => Some("No Nova download matches this platform and architecture."),
            _ => None,
        }
    }
}

/// Pure install-kind detection (unit-tested). `uninstall_exists` is the
/// NSIS marker: the Tauri NSIS installer always drops `uninstall.exe`
/// beside the app, the portable ZIP contains only `Nova Search.exe`.
pub fn detect_kind(
    os: &str,
    exe: &Path,
    appimage_env: Option<&str>,
    uninstall_exists: bool,
) -> InstallKind {
    let path = exe.to_string_lossy().replace('\\', "/");
    match os {
        "windows" => {
            if uninstall_exists {
                InstallKind::WindowsInstalled
            } else {
                InstallKind::WindowsPortable
            }
        }
        "macos" => {
            if path.contains(".app/Contents/MacOS/") {
                InstallKind::MacApp
            } else {
                InstallKind::MacManual
            }
        }
        "linux" => {
            if appimage_env.map(|v| !v.trim().is_empty()).unwrap_or(false) {
                InstallKind::LinuxAppImage
            } else if path.starts_with("/usr/") || path.starts_with("/opt/") {
                InstallKind::LinuxDeb
            } else {
                InstallKind::LinuxManual
            }
        }
        _ => InstallKind::Unsupported,
    }
}

pub fn current_kind() -> (InstallKind, PathBuf) {
    let exe = std::env::current_exe().unwrap_or_default();
    let uninstall = exe
        .parent()
        .map(|d| d.join("uninstall.exe").exists())
        .unwrap_or(false);
    let appimage = std::env::var("APPIMAGE").ok();
    (
        detect_kind(
            std::env::consts::OS,
            &exe,
            appimage.as_deref(),
            uninstall,
        ),
        exe,
    )
}

fn arch_id(arch: &str) -> Option<&'static str> {
    match arch {
        "x86_64" => Some("x64"),
        "x86" | "i686" => Some("x86"),
        "aarch64" => Some("arm64"),
        _ => None,
    }
}

/// Exact release asset name for this copy, e.g.
/// `Nova-Search-2.0.3-windows-x64-setup.exe`. None = no matching asset
/// exists in the release matrix (honest unsupported, never a wrong-arch
/// download).
pub fn asset_name(version: &str, os: &str, arch: &str, kind: InstallKind) -> Option<String> {
    let v = version.trim().trim_start_matches(['v', 'V']);
    let a = arch_id(arch)?;
    let name = match (os, kind) {
        ("windows", InstallKind::WindowsInstalled) if a == "x64" || a == "x86" => {
            format!("Nova-Search-{v}-windows-{a}-setup.exe")
        }
        ("windows", InstallKind::WindowsPortable) if a == "x64" || a == "x86" => {
            format!("Nova-Search-{v}-windows-{a}-portable.zip")
        }
        ("macos", InstallKind::MacApp | InstallKind::MacManual) if a == "arm64" || a == "x64" => {
            format!("Nova-Search-{v}-macos-{a}.dmg")
        }
        ("linux", InstallKind::LinuxAppImage | InstallKind::LinuxManual) if a == "x64" => {
            format!("Nova-Search-{v}-linux-x64.AppImage")
        }
        ("linux", InstallKind::LinuxDeb) if a == "x64" => {
            format!("Nova-Search-{v}-linux-x64.deb")
        }
        _ => return None,
    };
    Some(name)
}

pub fn select_asset<'a>(
    assets: &'a [Asset],
    version: &str,
    os: &str,
    arch: &str,
    kind: InstallKind,
) -> Option<&'a Asset> {
    let wanted = asset_name(version, os, arch, kind)?;
    assets.iter().find(|a| a.name == wanted)
}

fn agent(timeout: Duration) -> ureq::Agent {
    let _ = rustls::crypto::ring::default_provider().install_default();
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .build()
        .into()
}

pub(crate) struct Release {
    pub(crate) latest: String,
    pub(crate) url: String,
    pub(crate) assets: Vec<Asset>,
}

fn fetch_latest() -> Result<Release, String> {
    let mut response = agent(Duration::from_secs(15))
        .get(RELEASE_API)
        .header("User-Agent", format!("Nova-Search/{APP_VERSION}"))
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| e.to_string())?;
    let body: serde_json::Value = response
        .body_mut()
        .read_json()
        .map_err(|e| e.to_string())?;
    parse_release(&body)
}

pub(crate) fn parse_release(body: &serde_json::Value) -> Result<Release, String> {
    let tag = body
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if tag.is_empty() {
        return Err("GitHub returned no release tag".into());
    }
    let assets = body
        .get("assets")
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|a| {
                    Some(Asset {
                        name: a.get("name")?.as_str()?.to_string(),
                        url: a.get("browser_download_url")?.as_str()?.to_string(),
                        size: a.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
                        digest: a
                            .get("digest")
                            .and_then(|v| v.as_str())
                            .map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Release {
        latest: tag.trim_start_matches(['v', 'V']).to_string(),
        url: body
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or(RELEASE_PAGE)
            .to_string(),
        assets,
    })
}

fn release_value(release: &Release) -> serde_json::Value {
    let (kind, _exe) = current_kind();
    let asset = select_asset(
        &release.assets,
        &release.latest,
        std::env::consts::OS,
        std::env::consts::ARCH,
        kind,
    );
    serde_json::json!({
        "ok": true,
        "current": APP_VERSION,
        "latest": release.latest,
        "url": release.url,
        "updateAvailable": version_is_newer(&release.latest, APP_VERSION),
        "installKind": kind.id(),
        "canSilent": kind.can_silent() && asset.is_some(),
        "manualReason": if asset.is_none() {
            Some("No Nova download matches this platform and architecture.")
        } else {
            kind.manual_reason()
        },
        "asset": asset.map(|a| serde_json::json!({
            "name": a.name, "size": a.size, "digest": a.digest,
        })),
    })
}

/// Ask GitHub for the latest Makerxm800/Nova release. Any failure
/// (offline, rate limit) is reported honestly with ok:false.
pub fn check_update() -> serde_json::Value {
    match fetch_latest() {
        Ok(release) => release_value(&release),
        Err(e) => serde_json::json!({
            "ok": false, "current": APP_VERSION, "latest": null, "url": null,
            "updateAvailable": false, "error": e,
        }),
    }
}

/* ------------------------------------------------------------------ */
/* Download + verification                                             */
/* ------------------------------------------------------------------ */

/// Copy `reader` to `out`, hashing as we go and reporting progress.
/// Returns (bytes, sha256 hex). Pure over the reader so tests drive it
/// with in-memory data (mock download).
pub fn copy_with_progress<R: Read>(
    reader: &mut R,
    out: &mut dyn Write,
    total: u64,
    mut progress: impl FnMut(u64, u64),
) -> Result<(u64, String), String> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut done: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_millis(200);
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        hasher.update(&buf[..n]);
        done += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(100) || done == total {
            progress(done, total);
            last_emit = Instant::now();
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    progress(done, total);
    let hex: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    Ok((done, hex))
}

/// Verify downloaded bytes against the release metadata. Size must match
/// exactly when known; the SHA-256 digest must match when GitHub
/// provides one (`sha256:<hex>`).
pub fn verify_download(
    bytes: u64,
    sha256_hex: &str,
    expected_size: u64,
    expected_digest: Option<&str>,
) -> Result<(), String> {
    if expected_size > 0 && bytes != expected_size {
        return Err(format!(
            "Download size mismatch: got {bytes} bytes, expected {expected_size}"
        ));
    }
    if let Some(digest) = expected_digest {
        let want = digest
            .trim()
            .strip_prefix("sha256:")
            .unwrap_or(digest.trim())
            .to_ascii_lowercase();
        if !want.is_empty() && want != sha256_hex.to_ascii_lowercase() {
            return Err("Download digest mismatch — the file was not installed".into());
        }
    }
    Ok(())
}

fn downloads_dir() -> PathBuf {
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let d = PathBuf::from(home).join("Downloads");
        if d.is_dir() {
            return d;
        }
    }
    std::env::temp_dir().join("Nova Search Updates")
}

fn progress_value(
    state: &str,
    version: &str,
    downloaded: u64,
    total: u64,
    message: &str,
) -> serde_json::Value {
    let percent = if total > 0 {
        ((downloaded as f64 / total as f64) * 100.0).round() as u64
    } else {
        0
    };
    serde_json::json!({
        "state": state, "version": version, "downloaded": downloaded,
        "total": total, "percent": percent.min(100), "message": message,
    })
}

/// Download + verify + install the latest release. Emits progress values
/// through `emit`. Result states:
/// - `restarting`: silent helper spawned; the caller must exit Nova so
///   the helper can replace it and relaunch the new version.
/// - `manual`: file downloaded and revealed; Nova keeps running.
/// - `up-to-date` / `error`: nothing changed, working version intact.
pub fn install_update(mut emit: impl FnMut(serde_json::Value)) -> serde_json::Value {
    if UPDATE_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return serde_json::json!({
            "ok": false, "state": "error",
            "error": "An update is already in progress",
        });
    }
    let result = install_update_inner(&mut emit);
    UPDATE_RUNNING.store(false, Ordering::SeqCst);
    if result.get("state").and_then(|v| v.as_str()) == Some("error") {
        emit(progress_value(
            "error",
            APP_VERSION,
            0,
            0,
            result
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Update failed"),
        ));
    }
    result
}

fn install_update_inner(emit: &mut dyn FnMut(serde_json::Value)) -> serde_json::Value {
    let fail = |e: String| serde_json::json!({ "ok": false, "state": "error", "error": e });

    emit(progress_value("checking", APP_VERSION, 0, 0, "Checking GitHub…"));
    let release = match fetch_latest() {
        Ok(r) => r,
        Err(e) => return fail(format!("Could not check for updates: {e}")),
    };
    if !version_is_newer(&release.latest, APP_VERSION) {
        emit(progress_value(
            "up-to-date",
            &release.latest,
            0,
            0,
            "You are on the latest release.",
        ));
        return serde_json::json!({
            "ok": true, "state": "up-to-date",
            "current": APP_VERSION, "latest": release.latest, "url": release.url,
        });
    }
    let (kind, exe) = current_kind();
    let asset = match select_asset(
        &release.assets,
        &release.latest,
        std::env::consts::OS,
        std::env::consts::ARCH,
        kind,
    ) {
        Some(a) => a.clone(),
        None => {
            return fail(format!(
                "Nova {} is out, but no download matches this platform and architecture. Open the release page: {}",
                release.latest, release.url
            ))
        }
    };

    // Where the download lands. AppImage replaces itself in place, so the
    // new file must sit beside the old one; manual fallbacks go to
    // Downloads where the user can see them; silent installs use temp.
    let appimage_target = std::env::var_os("APPIMAGE").map(PathBuf::from);
    let dest = match kind {
        InstallKind::LinuxAppImage => match appimage_target
            .as_ref()
            .and_then(|t| t.parent().map(|d| d.join(format!(".{}.nova-new", asset.name))))
        {
            Some(d) => d,
            None => return fail("Could not find the running AppImage to replace".into()),
        },
        k if k.can_silent() => std::env::temp_dir()
            .join(format!("nova-update-{}", release.latest))
            .join(&asset.name),
        _ => downloads_dir().join(&asset.name),
    };
    if let Some(parent) = dest.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return fail(format!("Could not prepare the download folder: {e}"));
        }
    }
    let part = dest.with_extension(format!(
        "{}.part",
        dest.extension().and_then(|e| e.to_str()).unwrap_or("download")
    ));

    emit(progress_value(
        "downloading",
        &release.latest,
        0,
        asset.size,
        &format!("Downloading Nova {}…", release.latest),
    ));
    let downloaded = (|| -> Result<(u64, String), String> {
        let mut response = agent(Duration::from_secs(600))
            .get(&asset.url)
            .header("User-Agent", format!("Nova-Search/{APP_VERSION}"))
            .call()
            .map_err(|e| e.to_string())?;
        let mut reader = response.body_mut().as_reader();
        let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        let version = release.latest.clone();
        let mut last_percent = u64::MAX;
        copy_with_progress(&mut reader, &mut file, asset.size, |done, total| {
            let p = progress_value("downloading", &version, done, total, "Downloading…");
            let percent = p["percent"].as_u64().unwrap_or(0);
            if percent != last_percent {
                last_percent = percent;
                emit(p);
            }
        })
    })();
    let (bytes, sha) = match downloaded {
        Ok(v) => v,
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            return fail(format!("Download failed: {e}. Nova {} is unchanged.", APP_VERSION));
        }
    };

    emit(progress_value(
        "verifying",
        &release.latest,
        bytes,
        asset.size,
        "Verifying download…",
    ));
    if let Err(e) = verify_download(bytes, &sha, asset.size, asset.digest.as_deref()) {
        let _ = std::fs::remove_file(&part);
        return fail(format!("{e}. Nova {APP_VERSION} is unchanged."));
    }
    if let Err(e) = std::fs::rename(&part, &dest) {
        let _ = std::fs::remove_file(&part);
        return fail(format!("Could not save the download: {e}"));
    }
    #[cfg(unix)]
    if kind == InstallKind::LinuxAppImage {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
    }

    if !kind.can_silent() {
        // Honest fallback: reveal the downloaded file, keep running.
        let _ = crate::platform_ops::reveal_path(&dest.to_string_lossy());
        let reason = kind.manual_reason().unwrap_or("Downloaded for manual install.");
        emit(progress_value("manual", &release.latest, bytes, asset.size, reason));
        return serde_json::json!({
            "ok": true, "state": "manual", "latest": release.latest,
            "path": dest.to_string_lossy(), "message": reason,
            "installKind": kind.id(), "url": release.url,
        });
    }

    // Silent path: spawn the copied helper, then the caller exits Nova.
    emit(progress_value(
        "installing",
        &release.latest,
        bytes,
        asset.size,
        &format!("Installing Nova {}… Nova will restart.", release.latest),
    ));
    let (helper_kind, target, relaunch) = match kind {
        InstallKind::WindowsInstalled => (
            "windows-setup",
            exe.parent().map(Path::to_path_buf).unwrap_or_default(),
            exe.clone(),
        ),
        InstallKind::MacApp => {
            let bundle = mac_bundle(&exe).unwrap_or_default();
            ("mac-dmg", bundle.clone(), bundle)
        }
        InstallKind::LinuxAppImage => (
            "linux-appimage",
            appimage_target.clone().unwrap_or_default(),
            appimage_target.unwrap_or_default(),
        ),
        _ => unreachable!(),
    };
    if target.as_os_str().is_empty() {
        return fail("Could not find the current Nova install to update".into());
    }
    match spawn_helper(helper_kind, &dest, &target, &relaunch) {
        Ok(()) => {
            emit(progress_value(
                "restarting",
                &release.latest,
                bytes,
                asset.size,
                "Restarting into the new version…",
            ));
            serde_json::json!({
                "ok": true, "state": "restarting", "latest": release.latest,
                "installKind": kind.id(),
            })
        }
        Err(e) => fail(format!(
            "Could not start the silent installer: {e}. Nova {APP_VERSION} is unchanged."
        )),
    }
}

fn mac_bundle(exe: &Path) -> Option<PathBuf> {
    let mut dir = exe.parent()?;
    loop {
        if dir.extension().and_then(|e| e.to_str()) == Some("app") {
            return Some(dir.to_path_buf());
        }
        dir = dir.parent()?;
    }
}

/* ------------------------------------------------------------------ */
/* Helper process (copied exe, waits for Nova to exit, installs)       */
/* ------------------------------------------------------------------ */

fn spawn_helper(kind: &str, downloaded: &Path, target: &Path, relaunch: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // Copy ourselves: on Windows the running exe file is locked, so the
    // helper must not be the file the installer replaces.
    let helper_name = if cfg!(target_os = "windows") {
        "nova-update-helper.exe"
    } else {
        "nova-update-helper"
    };
    let helper = std::env::temp_dir().join(format!("{}-{}", helper_name, std::process::id()));
    std::fs::copy(&exe, &helper).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755));
    }
    silent_command(&helper)
        .args([
            "--nova-update-helper",
            &std::process::id().to_string(),
            kind,
            &downloaded.to_string_lossy(),
            &target.to_string_lossy(),
            &relaunch.to_string_lossy(),
        ])
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Entry point checked in main() before the Tauri app starts. Returns
/// true when this process is the update helper (and has finished).
pub fn run_helper_if_requested() -> bool {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|a| a.as_str()) != Some("--nova-update-helper") {
        return false;
    }
    let pid: u32 = args.get(2).and_then(|a| a.parse().ok()).unwrap_or(0);
    let kind = args.get(3).cloned().unwrap_or_default();
    let downloaded = PathBuf::from(args.get(4).cloned().unwrap_or_default());
    let target = PathBuf::from(args.get(5).cloned().unwrap_or_default());
    let relaunch = PathBuf::from(args.get(6).cloned().unwrap_or_default());
    if pid > 0 {
        wait_for_exit(pid, Duration::from_secs(120));
    }
    let ok = match kind.as_str() {
        "windows-setup" => helper_windows(&downloaded, &target),
        "mac-dmg" => helper_mac(&downloaded, &target),
        "linux-appimage" => helper_appimage(&downloaded, &target),
        _ => false,
    };
    // Relaunch either way: the new version on success, the untouched old
    // copy on failure. The user never ends up with no Nova.
    relaunch_app(&relaunch, &kind);
    let _ = ok;
    true
}

fn wait_for_exit(pid: u32, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    #[cfg(target_os = "windows")]
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !handle.is_null() {
            let ms = timeout.as_millis().min(u32::MAX as u128) as u32;
            WaitForSingleObject(handle, ms);
            CloseHandle(handle);
            // Give the OS a beat to release file locks.
            std::thread::sleep(Duration::from_millis(400));
            return;
        }
    }
    while Instant::now() < deadline {
        if !process_alive(pid) {
            std::thread::sleep(Duration::from_millis(300));
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    unsafe {
        // kill(pid, 0): 0 = alive, EPERM = alive but not ours.
        libc::kill(pid as i32, 0) == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

/// Tauri's NSIS installer: `/S` is silent, `/D=<dir>` pins the existing
/// install folder (must be the last argument, unquoted). No wizard, no
/// elevation for the default per-user install.
fn helper_windows(setup: &Path, install_dir: &Path) -> bool {
    let status = silent_command(setup)
        .arg("/S")
        .arg(format!("/D={}", install_dir.to_string_lossy()))
        .status();
    let ok = status.map(|s| s.success()).unwrap_or(false);
    if ok {
        let _ = std::fs::remove_file(setup);
    }
    ok
}

fn helper_mac(dmg: &Path, bundle: &Path) -> bool {
    let mount = std::env::temp_dir().join(format!("nova-update-mount-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&mount);
    let attached = silent_command(Path::new("hdiutil"))
        .args(["attach", "-nobrowse", "-readonly", "-mountpoint"])
        .arg(&mount)
        .arg(dmg)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if !attached {
        return false;
    }
    let source = std::fs::read_dir(&mount).ok().and_then(|entries| {
        entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
    });
    let mut ok = false;
    if let Some(source) = source {
        let backup = bundle.with_extension(format!("app.nova-old-{}", std::process::id()));
        let moved_old = std::fs::rename(bundle, &backup).is_ok();
        if moved_old {
            let copied = silent_command(Path::new("ditto"))
                .arg(&source)
                .arg(bundle)
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if copied {
                // Unsigned build: clear quarantine so Gatekeeper does not
                // block the swapped bundle (same as right-click → Open).
                let _ = silent_command(Path::new("xattr"))
                    .args(["-dr", "com.apple.quarantine"])
                    .arg(bundle)
                    .status();
                let _ = std::fs::remove_dir_all(&backup);
                ok = true;
            } else {
                let _ = std::fs::remove_dir_all(bundle);
                let _ = std::fs::rename(&backup, bundle);
            }
        }
    }
    let _ = silent_command(Path::new("hdiutil"))
        .args(["detach", "-quiet"])
        .arg(&mount)
        .status();
    if ok {
        let _ = std::fs::remove_file(dmg);
    }
    ok
}

fn helper_appimage(downloaded: &Path, target: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(downloaded, std::fs::Permissions::from_mode(0o755));
    }
    let backup = target.with_extension(format!("AppImage.nova-old-{}", std::process::id()));
    if std::fs::rename(target, &backup).is_err() {
        return false;
    }
    match std::fs::rename(downloaded, target) {
        Ok(()) => {
            let _ = std::fs::remove_file(&backup);
            true
        }
        Err(_) => {
            let _ = std::fs::rename(&backup, target);
            false
        }
    }
}

fn relaunch_app(relaunch: &Path, kind: &str) {
    if relaunch.as_os_str().is_empty() {
        return;
    }
    match kind {
        "mac-dmg" => {
            let _ = silent_command(Path::new("open")).arg(relaunch).spawn();
        }
        _ => {
            let _ = silent_command(relaunch).spawn();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assets(version: &str) -> Vec<Asset> {
        [
            format!("Nova-Search-{version}-windows-x64-setup.exe"),
            format!("Nova-Search-{version}-windows-x64-portable.zip"),
            format!("Nova-Search-{version}-windows-x86-setup.exe"),
            format!("Nova-Search-{version}-windows-x86-portable.zip"),
            format!("Nova-Search-{version}-macos-arm64.dmg"),
            format!("Nova-Search-{version}-macos-x64.dmg"),
            format!("Nova-Search-{version}-linux-x64.AppImage"),
            format!("Nova-Search-{version}-linux-x64.deb"),
        ]
        .into_iter()
        .map(|name| Asset {
            url: format!("https://example.invalid/{name}"),
            size: 1234,
            digest: Some("sha256:abc".into()),
            name,
        })
        .collect()
    }

    #[test]
    fn asset_selection_per_platform_arch_and_install_type() {
        let list = assets("2.0.3");
        let pick = |os, arch, kind| {
            select_asset(&list, "2.0.3", os, arch, kind).map(|a| a.name.as_str())
        };
        assert_eq!(
            pick("windows", "x86_64", InstallKind::WindowsInstalled),
            Some("Nova-Search-2.0.3-windows-x64-setup.exe")
        );
        assert_eq!(
            pick("windows", "x86", InstallKind::WindowsInstalled),
            Some("Nova-Search-2.0.3-windows-x86-setup.exe")
        );
        // Portable never gets the installer (no silent conversion).
        assert_eq!(
            pick("windows", "x86_64", InstallKind::WindowsPortable),
            Some("Nova-Search-2.0.3-windows-x64-portable.zip")
        );
        assert_eq!(
            pick("macos", "aarch64", InstallKind::MacApp),
            Some("Nova-Search-2.0.3-macos-arm64.dmg")
        );
        assert_eq!(
            pick("macos", "x86_64", InstallKind::MacApp),
            Some("Nova-Search-2.0.3-macos-x64.dmg")
        );
        assert_eq!(
            pick("linux", "x86_64", InstallKind::LinuxAppImage),
            Some("Nova-Search-2.0.3-linux-x64.AppImage")
        );
        assert_eq!(
            pick("linux", "x86_64", InstallKind::LinuxDeb),
            Some("Nova-Search-2.0.3-linux-x64.deb")
        );
        // No wrong-arch download: Windows arm64 / Linux arm64 have no asset.
        assert_eq!(pick("windows", "aarch64", InstallKind::WindowsInstalled), None);
        assert_eq!(pick("linux", "aarch64", InstallKind::LinuxAppImage), None);
        // Stale asset list for another version never matches.
        assert_eq!(
            select_asset(&list, "9.9.9", "windows", "x86_64", InstallKind::WindowsInstalled),
            None
        );
    }

    #[test]
    fn install_kind_detection() {
        assert_eq!(
            detect_kind("windows", Path::new("C:/Users/x/AppData/Local/Nova Search/Nova Search.exe"), None, true),
            InstallKind::WindowsInstalled
        );
        assert_eq!(
            detect_kind("windows", Path::new("D:/Tools/Nova Search.exe"), None, false),
            InstallKind::WindowsPortable
        );
        assert_eq!(
            detect_kind("macos", Path::new("/Applications/Nova Search.app/Contents/MacOS/nova-search"), None, false),
            InstallKind::MacApp
        );
        assert_eq!(
            detect_kind("macos", Path::new("/Users/x/Downloads/nova-search"), None, false),
            InstallKind::MacManual
        );
        assert_eq!(
            detect_kind("linux", Path::new("/tmp/.mount/nova"), Some("/home/x/Nova.AppImage"), false),
            InstallKind::LinuxAppImage
        );
        assert_eq!(
            detect_kind("linux", Path::new("/usr/bin/nova-search"), None, false),
            InstallKind::LinuxDeb
        );
        assert_eq!(
            detect_kind("linux", Path::new("/home/x/nova-search"), None, false),
            InstallKind::LinuxManual
        );
        assert!(InstallKind::WindowsInstalled.can_silent());
        assert!(!InstallKind::WindowsPortable.can_silent());
        assert!(!InstallKind::LinuxDeb.can_silent());
    }

    #[test]
    fn mock_download_progress_and_digest_verify() {
        let data = vec![7u8; 200_000];
        let mut reader: &[u8] = &data;
        let mut out: Vec<u8> = Vec::new();
        let mut seen: Vec<u64> = Vec::new();
        let (bytes, sha) = copy_with_progress(&mut reader, &mut out, data.len() as u64, |done, _| {
            seen.push(done)
        })
        .unwrap();
        assert_eq!(bytes, 200_000);
        assert_eq!(out, data);
        assert_eq!(seen.last(), Some(&200_000));
        // Known SHA-256 of 200k 0x07 bytes is whatever we computed; verify
        // accepts it with/without prefix and rejects tampering + bad size.
        assert!(verify_download(bytes, &sha, 200_000, Some(&format!("sha256:{sha}"))).is_ok());
        assert!(verify_download(bytes, &sha, 200_000, None).is_ok());
        assert!(verify_download(bytes, &sha, 199_999, None).is_err());
        assert!(verify_download(bytes, &sha, 200_000, Some("sha256:deadbeef")).is_err());
        // Empty-file digest is the well-known SHA-256 of "".
        let mut empty: &[u8] = &[];
        let mut sink: Vec<u8> = Vec::new();
        let (n, empty_sha) = copy_with_progress(&mut empty, &mut sink, 0, |_, _| {}).unwrap();
        assert_eq!(n, 0);
        assert_eq!(
            empty_sha,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn release_parsing_and_version_compare() {
        let body = serde_json::json!({
            "tag_name": "v2.0.3",
            "html_url": "https://github.com/Makerxm800/Nova/releases/tag/v2.0.3",
            "assets": [{
                "name": "Nova-Search-2.0.3-windows-x64-setup.exe",
                "browser_download_url": "https://example.invalid/setup.exe",
                "size": 4970000,
                "digest": "sha256:abc123"
            }]
        });
        let release = parse_release(&body).unwrap();
        assert_eq!(release.latest, "2.0.3");
        assert_eq!(release.assets.len(), 1);
        assert_eq!(release.assets[0].size, 4_970_000);
        assert_eq!(release.assets[0].digest.as_deref(), Some("sha256:abc123"));
        assert!(version_is_newer("2.0.3", "2.0.2"));
        assert!(!version_is_newer("2.0.2", "2.0.2"));
        assert!(!version_is_newer("2.0.1", "2.0.2"));
        assert!(parse_release(&serde_json::json!({})).is_err());
    }

    #[test]
    fn appimage_helper_swap_and_rollback_shape() {
        let dir = std::env::temp_dir().join(format!("nova-update-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("Nova.AppImage");
        let downloaded = dir.join(".Nova.AppImage.nova-new");
        std::fs::write(&target, b"old").unwrap();
        std::fs::write(&downloaded, b"new").unwrap();
        assert!(helper_appimage(&downloaded, &target));
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
