//! Live filesystem watching: adds, renames and deletes update the index
//! without a rescan. A rename is reported as remove(old) + add(new), for
//! files and for whole folders (children included).

use crate::model::*;
use crate::scan::collect_subtree;
use notify::{RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexChanged {
    pub added: Vec<Entry>,
    pub removed: Vec<String>,
    pub modified: Vec<Entry>,
}

impl IndexChanged {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.modified.is_empty()
    }
}

/// Start (or restart) the recursive watcher on `roots`. Changed paths are
/// sent into `tx`; debouncing/diffing happens on the receiving thread.
/// Failure to watch a root is non-fatal (the index still works, it just
/// will not live-update for that root) and is reported in the return value.
pub fn start_watcher(
    shared: &Arc<Shared>,
    roots: &[String],
    tx: Sender<Vec<PathBuf>>,
) -> Result<(), String> {
    let tx_cb = tx.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            if !event.paths.is_empty() {
                let _ = tx_cb.send(event.paths);
            }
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

/// Diff a batch of changed paths against the index, update the index, and
/// return what changed. Pure with respect to events: it looks at what
/// exists on disk now, so add / rename (old gone + new present) / delete
/// all fall out of the same logic regardless of OS event flavour.
pub fn process_changed_paths(shared: &Arc<Shared>, paths: &[PathBuf]) -> IndexChanged {
    let opts = shared.read().options.clone();
    let mut changed = IndexChanged::default();
    let mut seen: HashSet<String> = HashSet::new();
    let unique: Vec<PathBuf> = paths
        .iter()
        .filter(|p| seen.insert(path_string(p)))
        .cloned()
        .collect();

    // Pass 1: paths that no longer exist -> removals (including every
    // indexed child when a folder was deleted or renamed away).
    for path in &unique {
        if std::fs::symlink_metadata(path).is_ok() {
            continue;
        }
        let gone = path_string(path);
        let mut inner = shared.write();
        let doomed: Vec<String> = inner
            .entries
            .keys()
            .filter(|k| path_under(k, &gone))
            .cloned()
            .collect();
        for key in doomed {
            inner.entries.remove(&key);
            changed.removed.push(key);
        }
    }

    // Pass 2: paths that exist -> additions / modifications. A folder
    // brings its whole subtree (rename-in / move-in of a folder).
    for path in &unique {
        let Some(entry) = entry_for_path(path) else {
            continue;
        };
        if is_excluded(
            path,
            &entry.name,
            entry.is_dir,
            1,
            &match std::fs::symlink_metadata(path) {
                Ok(m) => m,
                Err(_) => continue,
            },
            &opts,
        ) {
            continue;
        }
        let candidates = if entry.is_dir {
            collect_subtree(path, &opts)
        } else {
            vec![entry]
        };
        let mut inner = shared.write();
        for cand in candidates {
            match inner.entries.get(&cand.path) {
                None => {
                    inner.entries.insert(cand.path.clone(), cand.clone());
                    changed.added.push(cand);
                }
                Some(old) => {
                    if old.size != cand.size
                        || old.modified != cand.modified
                        || old.is_dir != cand.is_dir
                    {
                        inner.entries.insert(cand.path.clone(), cand.clone());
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

    #[test]
    fn diff_add_rename_delete() {
        let dir = temp_dir("diff");
        std::fs::write(dir.join("a.txt"), b"a").unwrap();
        let shared = Shared::new();
        scan_roots(
            &shared,
            &[path_string(&dir)],
            &IndexOptions::default(),
            |_, _, _| {},
        );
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
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn watcher_integration_add_rename_delete() {
        // Real notify watcher on a temp dir: create, rename, delete a file
        // and confirm each change is observed and diffed correctly.
        let dir = temp_dir("watch");
        let shared = Shared::new();
        let (tx, rx) = mpsc::channel::<Vec<PathBuf>>();
        start_watcher(&shared, &[path_string(&dir)], tx).expect("watcher starts");
        assert!(shared.read().watching);
        // Give the OS watcher a moment to arm.
        std::thread::sleep(Duration::from_millis(300));

        let collect_until = |shared: &Arc<Shared>,
                             rx: &mpsc::Receiver<Vec<PathBuf>>,
                             want: &dyn Fn(&IndexChanged) -> bool|
         -> IndexChanged {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut all = IndexChanged::default();
            while Instant::now() < deadline {
                match rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(paths) => {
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
