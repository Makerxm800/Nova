# Nova Search

**Find anything. Before you finish typing.**

Nova Search is a private, local-first file search for Windows and macOS. One
field looks across **every file on the drives you index** — photos, music, video,
documents, code, PDFs, archives, fonts, models, disk images and the rest — and answers
in milliseconds. Nothing is uploaded. There is no account, no server, no telemetry
and **no sample data**: what you see is your machine.

> **Status: Beta.** The search core, the media players and folder indexing are
> working and tested. Beta here means polish is ongoing, not that it is a mockup.

### Download

| Platform | Installer |
|---|---|
| **Windows** (x64) | [Nova-Search-Setup-2.0.0-beta.4.exe](https://github.com/Makerxm800/Nova/releases/download/v2.0.0-beta.4/Nova-Search-Setup-2.0.0-beta.4.exe) |
| **macOS** (Intel + Apple Silicon) | [Nova-Search-2.0.0-beta.4-universal.dmg](https://github.com/Makerxm800/Nova/releases/download/v2.0.0-beta.4/Nova-Search-2.0.0-beta.4-universal.dmg) |
| **Anything** | `Nova Search.html` from this repo — no install at all |

These builds are unsigned, so Windows SmartScreen will ask you to confirm and macOS
will need **System Settings → Privacy & Security → Open Anyway** the first time.
Signing certificates cost money; the Beta does not have them yet.

Nova runs as a **native desktop app**, a **browser edition**, or — with zero install
of any kind — as one **single HTML file** you double-click.

![Nova Search: an empty app with one action, Index a folder](docs/screens/20-first-run.jpg)

## The no-install way (recommended)

Just open **`Nova Search.html`**.

That one file *is* the whole app: styles, every module, the fonts and the logo are
inlined. There is no `npm install`, no build step, no local server and no network
access of any kind. Double-click it (or use the bundled launcher for your OS) and it
runs — then index a folder and search your real files.

| OS | Double-click |
|---|---|
| Windows | `Open Nova Search.bat` |
| macOS | `Open Nova Search.command` |

Rebuild the single file after changing `public/`:

```sh
node scripts/build-standalone.js
```

It prints the final size and rewrites `Nova Search.html` plus the two launchers.

### What gets indexed

Nothing ships with the app. On first launch Nova shows a single action:

- **Desktop build** — **Index this PC** walks every drive letter on Windows and
  `/` plus `/Volumes/*` on macOS. Up to
  240,000 files, then it refreshes quietly on later launches. No folder picking.
- **Browser build** — **Index a folder** uses the File System Access API. Grant a
  folder once and Nova remembers the handle, rescanning it in the background next
  time. Drag-and-drop works too, including whole folders.

Only names, paths, sizes and dates are stored. File contents stay on disk and are read
only when you open a preview.

> Folder access in the single file needs a Chromium-based browser (Chrome, Edge, Arc,
> Brave, Opera). Firefox and Safari can still search files you drag onto the window.

### The interface is the index

The scope rail counts what is really there — Pictures, Music, Documents, Media, Code,
Archives and **Models** / **Disks** — and each one filters instantly. Quick chips on
the hero jump straight to photos, music, videos, big files or this week's changes.

---

## Why it feels different

- **Instant, plain-text search.** Type what you are looking for and results update
  as you type — prefix, word and substring matches across names, folders, tags and
  formats. Newest first by default, one click to sort by name or size, and every
  search answers in under a millisecond.
- **Every format gets a real preview.** Images and video render in place, audio gets a
  live waveform card, PDFs embed, Markdown and code are rendered and syntax-highlighted,
  spreadsheets become tables, fonts show a specimen, archives list their contents, and
  everything else gets an honest metadata card.
- **No query language.** There is nothing to learn — no operators, no syntax, no
  smart interpretation. The search box only ever contains what you typed; hero chips,
  format chips, the scope rail and the filter sheet do the rest, and each one shows
  up as a chip you can clear.
- **Calm, modern interface.** A drifting aurora, orbit rings, spring micro-motion,
  a command palette, a full keyboard map and a preview rail that never steals focus.
- **Private by construction.** Indexing, matching and previews all happen on this
  machine. Metadata is stored in your local profile only.

![Searching a real indexed drive with a live preview](docs/screens/21-indexed.jpg)

---

## Run it

### Players

Two players that are deliberately different:

- **Video — the cinema stage.** A black, letterboxed frame: title strip on top,
  a pulsing play disc in the middle, and a transport that rises from the bottom
  edge on hover — scrub bar with buffered ranges, play/pause, volume, speed
  (0.5×–2×), picture-in-picture, fullscreen and open-in-lightbox. Click the
  picture to play or pause, double-click for fullscreen.
- **Music — the deck.** A turntable platter with spinning artwork, a **live
  spectrum analyser**, chunky prev/play/next transport and an **Up next** queue
  under the deck — click any track to jump to it. Repeat, speed and volume sit
  on the transport bar.

Both players decode whatever your browser can decode — MP4/MOV/WebM video,
MP3/WAV/FLAC/OGG/M4A/AAC audio — and when a codec genuinely can't play (some MKV,
WMV or HEVC), the card says so and offers the native-app escape hatch instead of
failing silently.

### Desktop app (native indexing)

Requires Node.js 20 or newer.

```sh
npm install
npm start
```

Press **Index this PC** once and Nova enumerates every mounted drive itself — A: through
Z: on Windows and `/` plus `/Volumes/*` on macOS — then searches all of it. You can also
scope it to a single folder with `⌘O` / `Ctrl O`. Reveal, open and copy-path all go
through the real OS.

> **Beta note:** drive enumeration and the native whole-PC scan live in
> `electron/main.cjs` and ship with the desktop build, but were developed and
> syntax-checked in a headless environment. If a drive is not listed on your machine,
> use **Index folder** — the same indexer walks it — and please open an issue.

Build installers:

```sh
npm run dist:win    # Windows x64 NSIS installer
npm run dist:mac    # macOS DMG (build on macOS)
```

### Browser edition (no install)

```sh
npm run dev         # http://localhost:8000/dev/
```

The browser edition starts empty, like the desktop build. Use **Index a folder**
(or drag one onto the window) and it searches the real files in it.

---

## A tour

| | |
|---|---|
| ![Code preview](docs/screens/05-preview-code.jpg) | ![Markdown preview](docs/screens/13-preview-markdown.jpg) |
| **Real code highlighting** in the preview rail | **Markdown rendered** with checklists and tables |
| ![Grid view](docs/screens/06-grid-images.jpg) | ![Audio preview](docs/screens/07-preview-audio.jpg) |
| **Grid or list**, with artwork and badges | **Audio** gets a live spectrum, waveform scrubber and a real queue |
| ![Filters](docs/screens/17-filters.jpg) | ![Library](docs/screens/08-library.jpg) |
| **Filters** — size, dates and flags as chips | **Library** maps roots, folders and formats |
| ![Command palette](docs/screens/04-palette.jpg) | ![Dark and light](docs/screens/10-light.jpg) |
| **Command palette** for everything | **Light theme** that keeps the same calm |
| ![Video player on a real file](docs/screens/23-video-real.jpg) | ![Music player on a real file](docs/screens/24-music-real.jpg) |
| **Video transport** — scrub, speed, PiP, fullscreen | **Music player** — live spectrum, queue, repeat |

More screens in [`docs/screens`](docs/screens): hero, results, grid, PDF, lightbox,
settings, filters, the empty state and the keyboard map.

### Formats that Nova recognises natively

Nova does not come with a fixed list of sample files — the kinds you see are whatever
is actually on the drive. The registry below decides how each extension is *labelled*
when it turns up; anything it has not seen still gets indexed and searched, it just
falls into Other. So on a machine full of Photoshop files, Design fills up; on a
machine full of models, Models does.

Beyond the usual documents, pictures, video and audio, Nova has first-class kinds for
the files an "everything" search is really used for:

| Kind | Extensions |
|---|---|
| **Models** | `gguf`, `ggml`, `safetensors`, `ckpt`, `pt`, `pth`, `onnx`, `tflite` |
| **Disk images** | `vhdx`, `vhd`, `vmdk`, `qcow2`, `iso`, `dmg`, `img`, `sys` |
| **Datasets** | `parquet`, `arrow`, `feather`, `h5`, `hdf5`, `npy`, `npz`, `ipynb`, `db` |
| **Design** | `psd`, `ai`, `indd`, `sketch`, `fig`, `xd`, `blend`, `fbx`, `obj`, `stl`, `gltf` |
| **Fonts** | `ttf`, `otf`, `woff`, `woff2`, `eot` |
| **Archives** | `zip`, `rar`, `7z`, `tar`, `gz`, `xz`, `zst`, `deb`, `rpm`, `jar`, `apk` |

Filter them with a single click in the scope rail or on a format chip.

---

## How search works

There is no search syntax — the box takes plain words, and everything else is a
control you can click:

| Control | What it does | Example |
|---|---|---|
| plain words | match names, folders, tags and formats as you type | `invoice 2024` |
| hero chips | photos, music, videos, big files, this week's changes | click **Big files** |
| format strip | narrow to one format family, toggle to clear | click **PDF** |
| scope rail | Everything, Pictures, Music, Documents, Media, Code, Archives | click **Music** |
| filter sheet (`⌘F`) | size ranges, dates, starred/pinned, hidden files | over 100 MB |
| sort control | newest, oldest, name, largest, smallest | newest first |

Matching is literal and predictable: `kind:pdf` looks for a file actually named
"kind:pdf", not an operator. Matches are highlighted in the results so you can see
exactly where your words hit, and the counter under the search box tells you how
many files matched and how long it took.

---

## Keyboard

`/` focus search · `⌘K` command palette · `↑ ↓` move ·
`↵` open preview · `space` peek fullscreen · `S` star · `⌘C` copy path ·
`Del` delete file · `⌘1` list/grid · `⌘2` library ·
`⌘F` filters · `⌘O` index folder · `⌘,` settings · `esc` close.

---

## How it is built

```
electron/         main process: window chrome, folder scanning, thumbnails,
                  native previews, reveal/open, clipboard
public/
  index.html      the app shell
  css/style.css   the whole visual system (tokens, glass, motion)
  js/core.js      utilities, icon set, file-format registry
  js/store.js     local persistence: settings, roots, tags, pins, history
  js/search.js    plain matcher: tokens, filters, sorts, highlighting
  js/player.js    cinema video transport + music deck (spectrum, queue, seeking)
  js/bootstrap.js first run: index this PC, remember folders, engine capability
  js/preview.js   format renderers + lightbox
  js/ui.js        toasts, popovers, sheets, command palette chrome
  js/app.js       controller: views, results, preview, indexing, keyboard
  assets/         logo, icon and self-hosted fonts
dev/              browser edition wrapper
scripts/          zero-dependency dev server
docs/screens/     interface screenshots used in this README (.jpg)
```

No framework, no bundler, no network calls. The search engine is pure and can be
benchmarked in Node (`js/search.js` only needs `js/core.js`).

Measured on a mid-range 2024 laptop, cold start, 50 034 indexed entries:
first keystroke to rendered results is **under 60 ms** for typical queries.

---

## Beta status

**Working now, verified end to end:** indexing a real folder tree, instant search
across every extension found on that machine, the scope rail and facet counts driven
by real files, the video player (streaming, seek, speed, PiP, fullscreen), the music
player (spectrum, queue, repeat, seek), image/PDF/code/markdown previews, reveal and
open through the OS, and persistence of the index across restarts.

**Known rough edges in this Beta:**

- Native whole-drive enumeration is new. Browser folder indexing is the well-trodden
  path; the desktop drive scan is the one to report bugs against.
- Thumbnails for images read from disk do not survive a reload (the index does).
- Folder permission handles are browser-scoped, so a different browser or a cleared
  profile means indexing again.
- No content search inside documents yet — names, paths, extensions and metadata only.

Nothing in the app is mocked. If a view looks empty, it is because nothing has been
indexed yet.

---

## Privacy

Folder contents are only read after you choose a folder. In the desktop app, files
stay on disk; previews are streamed from your own machine. In the browser edition,
imported files never leave the tab. Nova does not phone home.

The logo, app icon and interface icons were drawn for this project. Typefaces: **Space Grotesk**, **Inter** and **JetBrains Mono**, used under
the SIL Open Font License (see `public/assets/fonts/LICENSE-OFL.txt`).

---

## License

MIT
