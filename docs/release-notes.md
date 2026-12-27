Nova Search 2.0.1 is a small update focused on one thing: no more lag.

## Scan all, or choose your folders

You now choose what Nova scans, with a clear toggle in Settings:

- **Scan all drives** — Nova indexes every drive, gently in the background.
- **Choose folders** — Nova scans only the paths you pick. Add or remove
  folders any time; switching stops the all-drive scan immediately and
  keeps what is already indexed for the folders you keep.

First launch asks which you want instead of silently scanning the whole
PC. Updating from 2.0.0 keeps your existing index.

## Lag fixes

- Indexing is paced and low-priority so it stops fighting your PC for
  disk and CPU, and Pause/Resume actually stops the walk.
- Search-as-you-type is debounced with stale results cancelled, and
  large indexes no longer re-sort and re-count everything per keystroke.
- Scan batches, watcher updates and status refreshes are coalesced
  instead of re-rendering the whole UI many times a second.
- The saved index is written on completion and debounced changes, not
  rewritten constantly while scanning.

## Downloads

- Windows x64: `Nova-Search-2.0.1-windows-x64-setup.exe`,
  `Nova-Search-2.0.1-windows-x64-portable.zip`
- Windows x86: `Nova-Search-2.0.1-windows-x86-setup.exe`,
  `Nova-Search-2.0.1-windows-x86-portable.zip`
- macOS: `Nova-Search-2.0.1-macos-arm64.dmg` (Apple silicon),
  `Nova-Search-2.0.1-macos-x64.dmg` (Intel)
- Linux x64: `Nova-Search-2.0.1-linux-x64.AppImage`,
  `Nova-Search-2.0.1-linux-x64.deb`

## Honest gaps

- Indexing walks the drives/folders in your chosen scope and then watches
  them; Nova does not use NTFS MFT/USN journal indexing, so a first
  whole-drive index takes a while before search becomes instant.
- Builds are unsigned and macOS builds are unnotarized, so Windows
  SmartScreen (More info → Run anyway) and macOS Gatekeeper
  (right-click → Open) may warn on first launch.
