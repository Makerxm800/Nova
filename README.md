<p align="center">
  <img src="public/assets/icon.svg" width="96" alt="Nova Search logo">
</p>

# Nova Search

Instant, private file search for Windows, macOS and Linux — type, and the file is already there.

![Nova Search](docs/screenshots/hero.png)

Nova is an original, modern instant filename search app with its own design:
a fast local index, rich previews and real video/music players, in a small
native app. It all runs on your machine. No account, no server, no
telemetry, no uploading your file list anywhere.

## What it does

- **Instant search** over a persistent local index, kept current by a file
  watcher — results update as you type and as files change.
- **Search operators** for extension, size, date, path and type, plus regex,
  case, whole-word and match-path modes.
- **Previews and players** — video, music, images, PDF, code, markdown,
  spreadsheets, fonts, archives and file metadata, without opening another app.
- **Keyboard-first** — summon Nova with a global hotkey, search, open, reveal,
  rename or trash, all without the mouse.
- **Private by design** — the index lives on your disk, in your user profile.
  Nothing leaves the machine.
- **Light, dark or device theme**, with settings in a small popup over the app.
- **Silent updates** — Settings → Updates checks the latest GitHub release,
  downloads and verifies the right build for your platform, installs it
  silently in place and restarts Nova. Settings and your index stay put.
  Portable and .deb copies download the matching file instead, honestly.

## Screenshots

| Search (dark) | Video player |
| --- | --- |
| ![Search dark](docs/screenshots/search-dark.png) | ![Video player](docs/screenshots/video-player.png) |
| **Music deck** | **Settings popup** |
| ![Music player](docs/screenshots/music-player.png) | ![Settings](docs/screenshots/settings.png) |
| **Search (light)** | |
| ![Search light](docs/screenshots/search-light.png) | |

## Download

| Platform | Download |
| --- | --- |
| Windows x64 | `Nova-Search-2.0.2-windows-x64-setup.exe` or `Nova-Search-2.0.2-windows-x64-portable.zip` |
| Windows x86 | `Nova-Search-2.0.2-windows-x86-setup.exe` or `Nova-Search-2.0.2-windows-x86-portable.zip` |
| macOS (Apple silicon) | `Nova-Search-2.0.2-macos-arm64.dmg` |
| macOS (Intel) | `Nova-Search-2.0.2-macos-x64.dmg` |
| Linux x64 | `Nova-Search-2.0.2-linux-x64.AppImage` or `Nova-Search-2.0.2-linux-x64.deb` |

Downloads are small — the Windows setup is expected to be roughly 3–6 MB.
The portable ZIP needs no install: unzip and run `Nova Search.exe`.

## Search syntax

| Query | Finds |
| --- | --- |
| `report` | Names and paths containing "report" |
| `*.png` / `ext:png` | PNG files (`ext:` takes several: `ext:png,jpg`) |
| `size:>10mb` | Files larger than 10 MB (`<`, ranges too) |
| `dm:today` / `dm:2026-01-01..2026-01-31` | Modified today / in a date range |
| `path:projects` | Only under paths containing "projects" |
| `file:` / `folder:` | Only files / only folders |
| `"annual report"` | Exact phrase |
| `photo NOT raw` / `photo -raw` | Contains "photo", excludes "raw" |
| `cat OR dog` | Either term |
| `regex:^IMG_\d+` | Regular expression match |

Case-sensitive, whole-word and match-path toggles sit next to the search box.

## Keyboard

| Key | Action |
| --- | --- |
| `Ctrl/Cmd+Alt+N` | Show / bring Nova to front (desktop) |
| Type | Search instantly |
| `↑` / `↓` | Move through results |
| `Enter` | Open the selected file |
| `Esc` | Close preview or popup, then clear the search |
| `Del` | Move the selected file to the Trash / Recycle Bin (asks first) |
| `Ctrl/Cmd+Shift+L` | Switch light / dark theme |

## Build from source

You need Node 24 and a current stable Rust toolchain, plus the Tauri system
dependencies for your platform.

```sh
npm ci
npm run tauri dev
```

Other useful commands: `npm test`, `npm run check`,
`npm run build:standalone` (the single-file `Nova Search.html`), and
`npm run tauri -- build` for a release bundle.

## Honest limits

- Nova indexes by walking the folders/drives you choose, then watches them for
  changes. It does **not** read the NTFS master file table or USN journal, so
  the very first index of a whole drive takes a little while; after that,
  search is instant and the index persists between launches.
- Builds are **unsigned**: Windows SmartScreen may warn on first run
  (More info → Run anyway), and macOS builds are unnotarized
  (right-click → Open the first time).
- Previews cover common formats; exotic codecs or very large files may fall
  back to metadata and "open with" instead of inline playback.

## License

MIT — see [LICENSE](LICENSE).
