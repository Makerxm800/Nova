Nova Search 2.0.2 fixes video and music previews you can actually hear,
window buttons that make sense when you use them, and adds silent
in-app updates like the other apps.

## Sound in previews

- Video previews now play with sound. Before, the picture played but
  the audio was silently swallowed on Windows.
- Music previews are audible again, with a volume control and mute
  that really work — and a clear **Muted** badge so silent playback
  never looks like a bug.
- If playback is ever blocked, Nova shows a clear play button instead
  of pretending to play silently.

## Window buttons remade

- Minimize, maximize and close are clean and clearly visible, with
  proper Windows-size hit areas and the close button flush in the
  top-right corner.
- Close hovers red like Windows; minimize/maximize have clear hover
  and pressed states in dark and light themes.
- The maximize button becomes a restore button when the window is
  maximized — including after snapping — and says so in its tooltip.
- Every close X in the app (settings, preview, dialogs) got the same
  treatment: bigger, clearer, no spinning or bouncing animations.

## Silent updates

- Settings → Updates → **Check for updates**: Nova asks GitHub for the
  latest release, downloads the right build for your platform and
  architecture, verifies its size and SHA-256 digest, installs it
  silently in the same folder and restarts into the new version.
  No wizard, and your settings and index stay exactly as they were.
- Download progress is shown while it works; if anything fails, your
  current Nova is left untouched and the error says why.
- Portable copies download the portable ZIP to unzip over the old copy,
  and .deb installs download the new .deb — Nova never silently turns
  one kind of install into another, and never asks for admin rights.
- Optional **Check for updates on launch** toggle (off by default):
  it only checks and tells you; installing is always your tap.

## Downloads

- Windows x64: `Nova-Search-2.0.2-windows-x64-setup.exe`,
  `Nova-Search-2.0.2-windows-x64-portable.zip`
- Windows x86: `Nova-Search-2.0.2-windows-x86-setup.exe`,
  `Nova-Search-2.0.2-windows-x86-portable.zip`
- macOS: `Nova-Search-2.0.2-macos-arm64.dmg` (Apple silicon),
  `Nova-Search-2.0.2-macos-x64.dmg` (Intel)
- Linux x64: `Nova-Search-2.0.2-linux-x64.AppImage`,
  `Nova-Search-2.0.2-linux-x64.deb`

## Honest gaps

- Indexing walks the drives/folders in your chosen scope and then watches
  them; Nova does not use NTFS MFT/USN journal indexing, so a first
  whole-drive index takes a while before search becomes instant.
- Builds are unsigned and macOS builds are unnotarized, so Windows
  SmartScreen (More info → Run anyway) and macOS Gatekeeper
  (right-click → Open) may warn on first launch.
- Silent update is proven by logic and local tests; the first real
  silent install is the update from 2.0.2 to the next release on your
  machine.
