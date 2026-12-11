Nova Search is a private, on-device file search with real video and music players.
No account, no server, no telemetry, and no demo data — it indexes the machine it
runs on.

**Beta 4** is the plain-search release: one field, real results, and the two
things a file tool always needs — a way to open things in the right player and a
way to delete them.

## New in this build

**Search is plain now.** Type what you want to find; Nova matches it against file
names and folder paths as you type. There is no Smart mode, no fuzzy mode, no
search syntax to learn and no suggestions dropdown — the query box does exactly
one thing, and it does it instantly over the index already warm in memory.

**Delete files, with a context menu.** Right-click any result for the full menu:
Open, Open containing folder, Copy path, Rename, and **Delete…**. Delete asks
first, then sends the file to the Windows Recycle Bin or the macOS Trash — nothing
is destroyed without confirmation, and nothing bypasses the OS recovery folder.
`Del` on a selected row does the same two-step flow.

**Two players that look like what they play.**
- **Video** is a cinema stage: the frame owns the panel, the title strip sits on
  top, and the transport only appears when you reach for it. Click to
  pause, double-click for full screen, picture-in-picture on the badge.
- **Music** is a deck: a spinning platter with the artwork, a live spectrum,
  chunky transport with a real scrub bar and volume, and an **Up next** queue
  you can click to jump tracks.

**Windows and macOS only.** Linux packaging and launch scripts are gone; the
build, the README and the installers now target exactly those two platforms.

## Improvements

- The hero format strip doubles as a filter — click **Models**, **Archives** or
  any format to drill into it, click again to clear.
- Previews update the header (name, path, kind, star) so the panel always says
  which file you are looking at.
- The Library view opens with a clean field: searching there no longer leaves a
  stale query behind.
- The theme shortcut (`Ctrl/Cmd+Shift+L`) no longer loses to the focus shortcut
  (`Ctrl/Cmd+L`); both work.

## Fixes

- Result counts, scope badges and the index pill now refresh immediately after
  a folder scan instead of waiting for the next query.
- The command palette, filters popover and shortcuts sheet all close cleanly on
  `Escape` without touching your query.

## Screenshots

All 21 screenshots in `docs/screens/` were recaptured against this build. The
Ask Nova and old single-player shots are gone with the features they showed.

## Upgrading

Beta 3 → Beta 4 keeps your index, roots, settings and history. The Smart/Fuzzy
controls and Ask Nova disappear; everything else you had is still there.

**Known beta limitations:** unsigned builds (SmartScreen / Open Anyway), and a
whole-PC scan can take a few minutes the first time.
