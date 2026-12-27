import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const search = require('../public/js/search.js');

const entry = (path, extra = {}) => ({
  name: path.split(/[\\/]/).pop(),
  path,
  dir: path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))),
  ext: 'txt', kind: 'text', size: 10, modified: 1, source: 'native', ...extra,
});

/* ------------------------------ scan scope ------------------------------ */

test('scope: first run with no index and no choice asks, never scans', () => {
  const d = search.resolveScanScope({ scope: null, paths: [], hasIndex: false, isDesktop: true });
  assert.equal(d.action, 'choose');
  assert.equal(d.scope, null);
});

test('scope: existing desktop index with no stored choice defaults to all, kept', () => {
  const d = search.resolveScanScope({ scope: null, paths: [], hasIndex: true, isDesktop: true });
  assert.equal(d.scope, 'all');
  assert.equal(d.action, 'use-index');
  assert.equal(d.migrated, true);
});

test('scope: existing browser index defaults to folders from its roots', () => {
  const d = search.resolveScanScope({
    scope: null, paths: [], hasIndex: true, isDesktop: false, rootPaths: ['Documents', 'Pictures'],
  });
  assert.equal(d.scope, 'folders');
  assert.deepEqual(d.paths, ['Documents', 'Pictures']);
  assert.equal(d.action, 'use-index');
});

test('scope: chosen all with no index scans all (desktop only)', () => {
  assert.equal(search.resolveScanScope({ scope: 'all', hasIndex: false, isDesktop: true }).action, 'scan-all');
  assert.equal(search.resolveScanScope({ scope: 'all', hasIndex: false, isDesktop: false }).action, 'choose');
  assert.equal(search.resolveScanScope({ scope: 'all', hasIndex: true, isDesktop: true }).action, 'use-index');
});

test('scope: chosen folders scans only those paths; none chosen asks', () => {
  const d = search.resolveScanScope({ scope: 'folders', paths: ['C:\\Docs'], hasIndex: false, isDesktop: true });
  assert.equal(d.action, 'scan-folders');
  assert.deepEqual(d.paths, ['C:\\Docs']);
  assert.equal(search.resolveScanScope({ scope: 'folders', paths: [], hasIndex: false, isDesktop: true }).action, 'choose');
  assert.equal(search.resolveScanScope({ scope: 'folders', paths: ['C:\\Docs'], hasIndex: true, isDesktop: true }).action, 'use-index');
});

test('scope: add paths dedupes case/separators and drops covered children', () => {
  let paths = search.addScanPaths([], ['C:\\Users\\Haidar\\Documents\\', 'c:/users/haidar/documents']);
  assert.deepEqual(paths, ['C:\\Users\\Haidar\\Documents']);
  paths = search.addScanPaths(paths, ['C:\\Users\\Haidar\\Documents\\Sub', 'D:\\Media']);
  assert.deepEqual(paths, ['C:\\Users\\Haidar\\Documents', 'D:\\Media']);
  // Adding a parent replaces previously chosen children.
  paths = search.addScanPaths(paths, ['C:\\Users\\Haidar']);
  assert.deepEqual(paths, ['D:\\Media', 'C:\\Users\\Haidar']);
  assert.deepEqual(search.addScanPaths([], ['', '  ', null]), []);
  assert.deepEqual(search.addScanPaths([], ['C:\\']), ['C:\\']);
});

test('scope: remove path is separator/case-insensitive', () => {
  const paths = ['C:\\Docs', 'D:\\Media'];
  assert.deepEqual(search.removeScanPath(paths, 'c:/docs/'), ['D:\\Media']);
  assert.deepEqual(search.removeScanPath(paths, 'E:\\Nope'), paths);
});

test('scope: prune on switch keeps chosen + manual, drops other native, in place', () => {
  const index = [];
  search.mergeEntries(index, [
    entry('C:\\Docs\\a.txt'),
    entry('C:\\Docs\\sub\\b.txt'),
    entry('C:\\Windows\\System32\\c.dll', { ext: 'dll', kind: 'exec' }),
    entry('D:\\Media\\d.mp4', { ext: 'mp4', kind: 'video' }),
    entry('imported.txt', { source: 'manual' }),
  ]);
  const sameArray = index;
  const { removed, removedEntries } = search.pruneToScanPaths(index, ['C:\\Docs']);
  assert.equal(index, sameArray);
  assert.equal(removed, 2);
  assert.equal(removedEntries.length, 2);
  assert.deepEqual(index.map((e) => e.path).sort(), ['C:\\Docs\\a.txt', 'C:\\Docs\\sub\\b.txt', 'imported.txt']);
  // Merge still works after prune (cached path map stayed valid).
  const r = search.mergeEntries(index, [entry('C:\\Docs\\e.txt')]);
  assert.equal(r.added, 1);
  assert.equal(search.run(index, 'e.txt').total, 1);
});

test('scope: persistence shape sanitises to all|folders|null + deduped paths', () => {
  assert.deepEqual(
    search.sanitizeScanSettings({ scanScope: 'folders', scanPaths: ['C:\\Docs', 'c:/docs'] }),
    { scanScope: 'folders', scanPaths: ['C:\\Docs'] },
  );
  assert.deepEqual(search.sanitizeScanSettings({ scanScope: 'everything', scanPaths: 'nope' }),
    { scanScope: null, scanPaths: [] });
  assert.deepEqual(search.sanitizeScanSettings(undefined), { scanScope: null, scanPaths: [] });
  assert.deepEqual(search.sanitizeScanSettings({ scanScope: 'all', scanPaths: [] }),
    { scanScope: 'all', scanPaths: [] });
});

test('scope: per-path counts in one pass', () => {
  const index = [entry('C:\\Docs\\a.txt'), entry('C:\\Docs\\sub\\b.txt'), entry('D:\\Media\\c.txt')];
  assert.deepEqual(search.countUnderPaths(index, ['C:\\Docs', 'D:\\Media', 'E:\\None']), [2, 1, 0]);
});

/* ------------------------- search cancellation -------------------------- */

test('latest-wins: only the newest scheduled search executes', async () => {
  const executed = [];
  const delivered = [];
  const runner = search.createLatestRunner({
    delay: 5,
    execute: (v) => { executed.push(v); return v.toUpperCase(); },
    onResult: (r) => delivered.push(r),
  });
  runner.schedule('r');
  runner.schedule('re');
  runner.schedule('report');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(executed, ['report']);
  assert.deepEqual(delivered, ['REPORT']);
});

test('latest-wins: a superseded async run never delivers', async () => {
  const delivered = [];
  const runner = search.createLatestRunner({
    delay: 1,
    execute: (v) => new Promise((res) => setTimeout(() => res(v), v === 'slow' ? 30 : 1)),
    onResult: (r) => delivered.push(r),
  });
  runner.schedule('slow');
  await new Promise((r) => setTimeout(r, 10)); // slow starts
  runner.flush('fast');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(delivered, ['fast']);
});

test('run: shouldContinue aborts a stale scan', () => {
  const index = Array.from({ length: 50000 }, (_, i) => entry(`C:\\Docs\\file-${i}.txt`));
  let checks = 0;
  const run = search.run(index, 'file', { shouldContinue: () => ++checks < 2 });
  assert.equal(run.cancelled, true);
  assert.equal(run.results.length, 0);
});

test('run: limit is partial selection — top-K equals full sort, counts cover all', () => {
  const index = Array.from({ length: 20000 }, (_, i) => entry(`C:\\Docs\\report-${i}.txt`, {
    size: i, modified: 1700000000000 + ((i * 7919) % 20000),
  }));
  const full = search.run(index, 'report', { sort: 'date' });
  const top = search.run(index, 'report', { sort: 'date', limit: 10 });
  assert.equal(top.total, full.total);
  assert.equal(top.totalSize, full.totalSize);
  assert.deepEqual(top.facets, full.facets);
  assert.deepEqual(
    top.results.map((r) => r.entry.path),
    full.results.slice(0, 10).map((r) => r.entry.path),
  );
  const countsOnly = search.run(index, 'report', { limit: 0 });
  assert.equal(countsOnly.total, 20000);
  assert.equal(countsOnly.results.length, 0);
});

test('merge: deltas report added/updated for incremental counts', () => {
  const index = [];
  const first = search.mergeEntries(index, [entry('C:\\Docs\\a.txt')], null, { deltas: true });
  assert.equal(first.addedEntries.length, 1);
  const second = search.mergeEntries(index, [entry('C:\\Docs\\a.txt', { size: 99 })], null, { deltas: true });
  assert.equal(second.addedEntries.length, 0);
  assert.equal(second.updatedEntries.length, 1);
  assert.equal(second.updatedEntries[0].prevSize, 10);
  assert.equal(index[0].size, 99);
  // Unchanged re-merge (duplicate batch) touches nothing.
  const third = search.mergeEntries(index, [entry('C:\\Docs\\a.txt', { size: 99 })], null, { deltas: true });
  assert.equal(third.updatedEntries.length, 0);
});

/* --------------------------- large-index latency ------------------------ */

test('latency: 500k-entry index answers common queries within a generous bound', () => {
  const N = 500000;
  const kinds = [['pdf', 'pdf'], ['mp4', 'video'], ['jpg', 'image'], ['dll', 'exec'], ['txt', 'text']];
  const words = ['report', 'photo', 'invoice', 'project', 'backup', 'notes', 'budget', 'final'];
  const index = new Array(N);
  for (let i = 0; i < N; i++) {
    const [ext, kind] = kinds[i % kinds.length];
    const name = `${words[i % words.length]}_${words[(i >> 3) % words.length]}_${i}.${ext}`;
    const dir = `C:\\Users\\Haidar\\Documents\\sub${i % 500}`;
    index[i] = {
      id: `n-${i}`, name, path: `${dir}\\${name}`, dir, ext, kind, isDir: false,
      size: i % 1000000, modified: 1700000000000 + i, source: 'native',
    };
  }
  search.run(index, 'report', { sort: 'date' }); // warm folded fields
  const timed = (label, fn) => {
    const t0 = performance.now();
    const out = fn();
    const ms = performance.now() - t0;
    assert.ok(ms < 4000, `${label} took ${ms.toFixed(0)}ms (bound 4000ms)`);
    return out;
  };
  assert.ok(timed('report', () => search.run(index, 'report', { sort: 'date' })).total > 0);
  assert.ok(timed('wildcard *.mp4', () => search.run(index, '*.mp4', { sort: 'date' })).total > 0);
  assert.ok(timed('no match', () => search.run(index, 'zzzznope', { sort: 'date' })).total === 0);
  const hero = timed('hero top-64', () => search.run(index, '', { sort: 'date', limit: 64 }));
  assert.equal(hero.total, N);
  assert.equal(hero.results.length, 64);
});

/* ------------------------- frameless window chrome ---------------------- */

test('chrome: exactly one custom caption set, drag region, hidden off-desktop, v2.0.1', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');
  const core = readFileSync(new URL('../public/js/core.js', import.meta.url), 'utf8');
  assert.equal((html.match(/class="win-ctrls"/g) || []).length, 1);
  assert.equal((html.match(/data-win=/g) || []).length, 3);
  assert.match(html, /<header class="titlebar" id="titlebar" data-tauri-drag-region(="deep")?>/);
  assert.match(css, /body:not\(\.is-desktop\) \.win-ctrls \{ display: none; \}/);
  assert.match(core, /NS\.version = '2\.0\.1'/);
  assert.ok(!html.includes('2.0.0'), 'index.html version strings bumped');
  assert.match(html, /id="setScanScope"/);
  assert.match(html, /data-scan-scope="all"/);
  assert.match(html, /data-scan-scope="folders"/);
});
