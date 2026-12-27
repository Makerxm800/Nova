Nova Search 2.0.0 is a ground-up remake of Nova as a small native app
(Tauri + Rust) for Windows, macOS and Linux. Nova is an original instant
filename search app with a modern interface, rich previews and real
video/music players. It is fully local: no account, no server, no telemetry.

## Highlights

- **Instant search** over a persistent index that a file watcher keeps
  current — type and results are already there.
- **Search operators**: `ext:`, `size:`, `dm:`/date ranges, `path:`,
  `file:`/`folder:`, wildcards, quotes, NOT/OR, plus regex, case,
  whole-word and match-path modes.
- **Remade previews and players**: video cinema, music deck, and previews for
  images, PDF, code, markdown, spreadsheets, fonts, archives and metadata,
  with smooth open/close animations (reduced motion respected).
- **Keyboard-first**: global hotkey summon, arrow-key navigation, open,
  reveal, rename and trash from the keyboard or right-click menu.
- **Bookmarks, saved searches and history**, run counts, and a status bar
  that shows index state honestly.
- **Light / dark / device themes** and a settings popup over the app.

## Downloads

- Windows x64: `Nova-Search-2.0.0-windows-x64-setup.exe`,
  `Nova-Search-2.0.0-windows-x64-portable.zip`
- Windows x86: `Nova-Search-2.0.0-windows-x86-setup.exe`,
  `Nova-Search-2.0.0-windows-x86-portable.zip`
- macOS: `Nova-Search-2.0.0-macos-arm64.dmg` (Apple silicon),
  `Nova-Search-2.0.0-macos-x64.dmg` (Intel)
- Linux x64: `Nova-Search-2.0.0-linux-x64.AppImage`,
  `Nova-Search-2.0.0-linux-x64.deb`

Downloads stay small — the Windows setup is expected to be roughly 3–6 MB.
The portable ZIP needs no install.

## Honest gaps

- Indexing walks the folders/drives you choose and then watches them; Nova
  does not use NTFS MFT/USN journal indexing, so a first whole-drive index
  takes a little while before search becomes instant.
- Builds are unsigned and macOS builds are unnotarized, so Windows
  SmartScreen (More info → Run anyway) and macOS Gatekeeper
  (right-click → Open) may warn on first launch.
- Some exotic media codecs or very large files preview as metadata instead
  of playing inline.
