//! Live filesystem watching: adds, renames and deletes update the index
//! without a rescan. A rename is reported as remove(old) + add(new), for
//! files and for whole folders (children included).
//!
//! Storm discipline (v2.0.1): whole-drive watching on Windows delivers
//! a constant stream of Temp/AppData/cache events Nova never indexes.
//! Those are dropped in the notify callback (junk/hidden segments),
//! survivors accumulate in a deduplicating pending set with a hard cap
//! (overflow is flagged in status instead of growing memory), and the
//! debounce thread in lib.rs coalesces ~800 ms of quiet before diffing.
//! Diffing itself is single-pass: one retain for all removals (the old
//! code rescanned the whole index, allocating per key, for every
//! deleted path), and a known directory's modify event no longer
//! re-walks its whole subtree (children get their own events; only a
//! newly-appearing directory — rename/move-in — is collected fully).

use crate::model::*;
use crate::scan::collect_subtree;
use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::Arc;

/// Cap on deduplicated pending watcher paths. Beyond this, events are
/// dropped and `watch_overflow` is set so status can tell the frontend
/// a rescan is advisable, instead of unbounded memory growth.
pub const MAX_PENDING_PATHS: usize = 200_000;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexChanged {
    pub added: Vec<Arc<Entry>>,
    pub removed: Vec<String>,
    pub modified: Vec<Arc<Entry>>,
}

impl IndexChanged {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.modified.is_empty()
    }
}

/// Start (or restart) the recursive watcher on `roots`. Changed paths
/// are filtered and accumulated into `shared.watch_pending`; `tx` is
/// only a wake-up signal for the debounce thread. Failure to watch a
/// root is non-fatal (the index still works, it just will not
/// live-update for that root) and is reported in the return value.
pub fn start_watcher(
    shared: &Arc<Shared>,
    roots: &[String],
    tx: Sender<()>,
) -> Result<(), String> {
    let shared_cb = Arc::clone(shared);
    let roots_cb: Vec<String> = roots.to_vec();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        if event.paths.is_empty() {
            return;
        }
        // Snapshot the two filter bools cheaply; roots are fixed for
        // this watcher's lifetime (restarted on scope change).
        let opts = {
            let inner = shared_cb.read();
            IndexOptions {
                include_hidden: inner.options.include_hidden,
                include_system: inner.options.include_system,
                ..Default::default()
            }
        };
        let mut pending = shared_cb
            .watch_pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut added_any = false;
        for path in event.paths {
            if is_junk_path(&path, &roots_cb, &opts) {
                continue;
            }
            if pending.len() >= MAX_PENDING_PATHS {
                shared_cb
                    .watch_overflow
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                continue;
            }
            added_any |= pending.insert(path);
        }
        drop(pending);
        if added_any {
            let _ = tx.send(());
        }
    })
    .map_err(|e| e.to_string())?;

    let mut watching_any = false;
    let mut last_err = String::new();
    for root in roots {
        let path = Path::new(root);
        if !path.is_dir() {
            continue;
        }
        match watcher.watch(path, RecursiveMode::Recursive) {
            Ok(()) => watching_any = true,
            Err(e) => last_err = e.to_string(),
        }
    }
    let mut inner = shared.write();
    inner.watcher = Some(watcher);
    inner.watching = watching_any;
    if watching_any || roots.is_empty() {
        Ok(())
    } else {
        Err(last_err)
    }
}

pub fn stop_watcher(shared: &Arc<Shared>) {
    let mut inner = shared.write();
    inner.watcher = None; // dropping the watcher stops it
    inner.watching = false;
}

/// Take all pending changed paths (debounce thread side).
pub fn drain_pending(shared: &Arc<Shared>) -> Vec<PathBuf> {
    let mut pending = shared
        .watch_pending
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    pending.drain().collect()
}

/// Sort + dedupe a path batch (watcher coalescing unit).
pub fn dedupe_paths(mut paths: Vec<PathBuf>) -> Vec<PathBuf> {
    paths.sort();
    paths.dedup();
    paths
}

/// Diff a batch of changed paths against the index, update the index, and
/// return what changed. Pure with respect to events: it looks at what
/// exists on disk now, so add / rename (old gone + new present) / delete
/// all fall out of the same logic regardless of OS event flavour.
pub fn process_changed_paths(shared: &Arc<Shared>, paths: &[PathBuf]) -> IndexChanged {
    let (opts, roots) = {
        let inner = shared.read();
        (inner.options.clone(), inner.roots.clone())
    };
    let mut changed = IndexChanged::default();
    let unique = dedupe_paths(paths.to_vec());

    // Filter junk and out-of-scope paths before any index work: a
    // deleted temp file must not trigger an index scan.
    let scope_folders = opts.scope_is_folders();
    let unique: Vec<PathBuf> = unique
        .into_iter()
        .filter(|p| {
            if is_junk_path(p, &roots, &opts) {
                return false;
            }
            if scope_folders {
                let s = path_string(p);
                if !opts.scope_paths.iter().any(|r| path_under(&s, r)) {
                    return false;
                }
            }
            true
        })
        .collect();

    // Partition gone vs existing with one metadata call per path.
    let mut gone: Vec<String> = Vec::new();
    let mut existing: Vec<(PathBuf, std::fs::Metadata)> = Vec::new();
    for path in unique {
        match std::fs::symlink_metadata(&path) {
            Ok(meta) => existing.push((path, meta)),
            Err(_) => gone.push(path_string(&path)),
        }
    }

    // Removals: single retain pass over the index for ALL gone paths
    // (including every indexed child of a deleted/renamed folder).
    if !gone.is_empty() {
        // Drop gone paths already covered by a shorter gone ancestor.
        gone.sort_by_key(|g| g.len());
        let mut roots_gone: Vec<String> = Vec::new();
        for g in gone {
            if !roots_gone.iter().any(|r| path_under(&g, r)) {
                roots_gone.push(g);
            }
        }
        let mut inner = shared.write();
        if roots_gone.len() <= 32 {
            inner.entries.retain(|key, _| {
                if roots_gone.iter().any(|g| path_under(key, g)) {
                    changed.removed.push(key.clone());
                    false
                } else {
                    true
                }
            });
        } else {
            // Many deletions: ancestor-set lookup per entry instead of
            // O(entries x gone) prefix scans. Ancestors are normalized
            // into a reused buffer (no per-entry allocation).
            let gone_set: HashSet<String> = roots_gone.iter().map(|g| norm_path(g)).collect();
            let mut buf = String::new();
            inner.entries.retain(|key, _| {
                let bytes = key.as_bytes();
                let mut hit = false;
                // Check every ancestor prefix (and the full key).
                let mut ends: Vec<usize> = bytes
                    .iter()
                    .enumerate()
                    .filter(|(_, b)| **b == b'/' || **b == b'\\')
                    .map(|(i, _)| i)
                    .collect();
                ends.push(bytes.len());
                for end in ends {
                    if end == 0 {
                        continue;
                    }
                    buf.clear();
                    buf.extend(
                        key[..end]
                            .chars()
                            .map(|c| if c == '\\' { '/' } else { c.to_ascii_lowercase() }),
                    );
                    let trimmed = buf.trim_end_matches('/');
                    if gone_set.contains(trimmed) {
                        hit = true;
                        break;
                    }
                }
                if hit {
                    changed.removed.push(key.clone());
                    false
                } else {
                    true
                }
            });
        }
    }

    // Additions / modifications. A newly-appearing folder brings its
    // whole subtree (rename-in / move-in); a known folder's modify
    // event only refreshes itself (children arrive as own events) —
    // re-walking known subtrees on every parent event was a storm cost.
    // Nested new folders are collected once via their topmost ancestor.
    let mut candidates: Vec<Arc<Entry>> = Vec::new();
    let mut collected_dirs: Vec<String> = Vec::new();
    for (path, meta) in &existing {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path_string(path));
        // The root itself is not an entry; its children get own events.
        // (Collecting a root event would re-walk the whole drive.)
        let path_str = path_string(path);
        if roots.iter().any(|r| path_under(r, &path_str) && path_under(&path_str, r)) {
            continue;
        }
        if is_excluded(path, &name, meta.is_dir(), 1, meta, &opts) {
            continue;
        }
        if meta.is_dir() {
            if collected_dirs.iter().any(|d| path_under(&path_str, d)) {
                continue;
            }
            let known = shared.read().entries.contains_key(&path_str);
            if known {
                candidates.push(Arc::new(entry_from_named(path, meta, name)));
            } else {
                collected_dirs.push(path_str);
                candidates.extend(collect_subtree(path, &opts));
            }
        } else {
            candidates.push(Arc::new(entry_from_named(path, meta, name)));
        }
    }
    if !candidates.is_empty() {
        let mut inner = shared.write();
        for cand in candidates {
            match inner.entries.get(&cand.path) {
                None => {
                    inner.entries.insert(cand.path.clone(), Arc::clone(&cand));
                    changed.added.push(cand);
                }
                Some(old) => {
                    if old.size != cand.size
                        || old.modified != cand.modified
                        || old.is_dir != cand.is_dir
                    {
                        inner.entries.insert(cand.path.clone(), Arc::clone(&cand));
                        changed.modified.push(cand);
                    }
                }
            }
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::scan_roots;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nova-test-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn scan_into(shared: &Arc<Shared>, dir: &Path) {
        let gen = shared.begin_scan();
        scan_roots(
            shared,
            &[path_string(dir)],
            &IndexOptions::default(),
            gen,
            |_, _, _| {},
        );
        shared.write().roots = vec![path_string(dir)];
    }

    #[test]
    fn dedupe_paths_coalesces() {
        let paths = vec![
            PathBuf::from("/b"),
            PathBuf::from("/a"),
            PathBuf::from("/b"),
            PathBuf::from("/a"),
            PathBuf::from("/c"),
        ];
        assert_eq!(
            dedupe_paths(paths),
            vec![PathBuf::from("/a"), PathBuf::from("/b"), PathBuf::from("/c")]
        );
    }

    #[test]
    fn diff_add_rename_delete() {
        let dir = temp_dir("diff");
        std::fs::write(dir.join("a.txt"), b"a").unwrap();
        let shared = Shared::new();
        scan_into(&shared, &dir);
        assert_eq!(shared.read().entries.len(), 1);

        // Add
        let b = dir.join("b.txt");
        std::fs::write(&b, b"b").unwrap();
        let ch = process_changed_paths(&shared, std::slice::from_ref(&b));
        assert_eq!(ch.added.len(), 1);
        assert_eq!(ch.added[0].name, "b.txt");
        assert_eq!(shared.read().entries.len(), 2);

        // Rename: remove old + add new, both reported.
        let a_old = dir.join("a.txt");
        let a_new = dir.join("renamed.txt");
        std::fs::rename(&a_old, &a_new).unwrap();
        let ch = process_changed_paths(&shared, &[a_old.clone(), a_new.clone()]);
        assert!(ch.removed.iter().any(|p| p.ends_with("a.txt")), "{ch:?}");
        assert!(ch.added.iter().any(|e| e.name == "renamed.txt"), "{ch:?}");
        assert_eq!(shared.read().entries.len(), 2);

        // Modify
        std::fs::write(&b, b"much longer content").unwrap();
        let ch = process_changed_paths(&shared, std::slice::from_ref(&b));
        assert_eq!(ch.modified.len(), 1);
        assert_eq!(ch.modified[0].size, 19);

        // Delete
        std::fs::remove_file(&b).unwrap();
        let ch = process_changed_paths(&shared, std::slice::from_ref(&b));
        assert_eq!(ch.removed.len(), 1);
        assert_eq!(shared.read().entries.len(), 1);

        // Folder rename brings children along.
        let folder = dir.join("folder");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("inside.txt"), b"x").unwrap();
        let ch = process_changed_paths(&shared, std::slice::from_ref(&folder));
        assert!(ch.added.iter().any(|e| e.name == "inside.txt"));
        let folder2 = dir.join("folder2");
        std::fs::rename(&folder, &folder2).unwrap();
        let ch = process_changed_paths(&shared, &[folder.clone(), folder2.clone()]);
        assert!(ch.removed.iter().any(|p| p.ends_with("inside.txt")), "{ch:?}");
        assert!(
            ch.added
                .iter()
                .any(|e| e.name == "inside.txt" && e.path.contains("folder2")),
            "{ch:?}"
        );

        // Junk/hidden churn is ignored entirely (no index scan, no emit).
        let junk = dir.join(".cache").join("gone.tmp");
        let ch = process_changed_paths(&shared, std::slice::from_ref(&junk));
        assert!(ch.is_empty(), "{ch:?}");
        std::fs::create_dir_all(dir.join(".cache")).unwrap();
        std::fs::write(dir.join(".cache").join("x.tmp"), b"x").unwrap();
        let ch = process_changed_paths(&shared, &[dir.join(".cache").join("x.tmp")]);
        assert!(ch.is_empty(), "{ch:?}");

        // A root event itself never re-walks the root.
        let before = shared.read().entries.len();
        let ch = process_changed_paths(&shared, std::slice::from_ref(&dir));
        assert!(ch.is_empty(), "{ch:?}");
        assert_eq!(shared.read().entries.len(), before);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn watcher_integration_add_rename_delete() {
        // Real notify watcher on a temp dir: create, rename, delete a file
        // and confirm each change is observed via the pending set and
        // diffed correctly.
        let dir = temp_dir("watch");
        let shared = Shared::new();
        shared.write().roots = vec![path_string(&dir)];
        let (tx, rx) = mpsc::channel::<()>();
        start_watcher(&shared, &[path_string(&dir)], tx).expect("watcher starts");
        assert!(shared.read().watching);
        std::thread::sleep(Duration::from_millis(300));

        let collect_until = |shared: &Arc<Shared>,
                             rx: &mpsc::Receiver<()>,
                             want: &dyn Fn(&IndexChanged) -> bool|
         -> IndexChanged {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut all = IndexChanged::default();
            while Instant::now() < deadline {
                match rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(()) => {
                        let paths = drain_pending(shared);
                        let ch = process_changed_paths(shared, &paths);
                        all.added.extend(ch.added);
                        all.removed.extend(ch.removed);
                        all.modified.extend(ch.modified);
                        if want(&all) {
                            return all;
                        }
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(_) => break,
                }
            }
            all
        };

        let file = dir.join("live.txt");
        std::fs::write(&file, b"hello").unwrap();
        let ch = collect_until(&shared, &rx, &|c| {
            c.added.iter().any(|e| e.name == "live.txt")
        });
        assert!(
            ch.added.iter().any(|e| e.name == "live.txt"),
            "add not observed: {ch:?}"
        );

        let renamed = dir.join("live-renamed.txt");
        std::fs::rename(&file, &renamed).unwrap();
        let ch = collect_until(&shared, &rx, &|c| {
            c.removed.iter().any(|p| p.ends_with("live.txt"))
                && c.added.iter().any(|e| e.name == "live-renamed.txt")
        });
        assert!(
            ch.removed.iter().any(|p| p.ends_with("live.txt")),
            "rename-remove not observed: {ch:?}"
        );
        assert!(
            ch.added.iter().any(|e| e.name == "live-renamed.txt"),
            "rename-add not observed: {ch:?}"
        );

        std::fs::remove_file(&renamed).unwrap();
        let ch = collect_until(&shared, &rx, &|c| {
            c.removed.iter().any(|p| p.ends_with("live-renamed.txt"))
        });
        assert!(
            ch.removed.iter().any(|p| p.ends_with("live-renamed.txt")),
            "delete not observed: {ch:?}"
        );

        stop_watcher(&shared);
        assert!(!shared.read().watching);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
