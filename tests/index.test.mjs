import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const search = require('../public/js/search.js');

const kindOf = (name) => (name.endsWith('.mp4') ? 'video' : name.endsWith('.pdf') ? 'pdf' : 'other');
const synth = (i) => ({
  name: `file-${i}.mp4`,
  path: `C:/Drive/folder-${i % 1000}/file-${i}.mp4`,
  dir: `C:/Drive/folder-${i % 1000}`,
  ext: 'mp4',
  size: i,
  modified: 1700000000000 + i,
  isDir: false,
});

test('no cap: index store holds >240k entries, search returns all matches', () => {
  const total = 260000;
  const index = [];
  // Ingest in streamed batches like a whole-PC scan.
  for (let start = 0; start < total; start += 20000) {
    const batch = [];
    for (let i = start; i < Math.min(total, start + 20000); i++) batch.push(synth(i));
    search.mergeEntries(index, batch, kindOf);
  }
  assert.equal(index.length, total);
  const run = search.run(index, 'ext:mp4');
  assert.equal(run.total, total);
  assert.equal(run.results.length, total);
  const one = search.run(index, 'file-259999');
  assert.equal(one.total, 1);
});

test('persistence across restart: serialize + rehydrate whole index', () => {
  const index = [];
  search.mergeEntries(index, Array.from({ length: 5000 }, (_, i) => synth(i)), kindOf);
  const json = search.serializeIndex(index, { roots: ['C:/Drive'], lastScan: 123 });
  const restored = search.deserializeIndex(json);
  assert.equal(restored.entries.length, 5000);
  assert.equal(restored.meta.lastScan, 123);
  assert.equal(search.run(restored.entries, 'file-4999').total, 1);
  assert.deepEqual(search.deserializeIndex('not json'), { entries: [], meta: {} });
});

test('merge dedupes by path and keeps stars/tags', () => {
  const index = [];
  search.mergeEntries(index, [{ ...synth(1), starred: true, tags: ['keep'] }], kindOf);
  const { added, updated } = search.mergeEntries(index, [{ ...synth(1), size: 999 }], kindOf);
  assert.equal(added, 0);
  assert.equal(updated, 1);
  assert.equal(index.length, 1);
  assert.equal(index[0].size, 999);
  assert.equal(index[0].starred, true);
  assert.deepEqual(index[0].tags, ['keep']);
});

test('watcher reducer: add / change / delete / rename / batch', () => {
  const index = [];
  search.mergeEntries(index, [synth(1), synth(2)], kindOf);

  let r = search.applyIndexEvent(index, { type: 'add', entry: synth(3) }, kindOf);
  assert.equal(index.length, 3);
  assert.ok(r.changed >= 1);

  r = search.applyIndexEvent(index, { type: 'change', entry: { ...synth(3), size: 4242 } }, kindOf);
  assert.equal(index.find((e) => e.name === 'file-3.mp4').size, 4242);

  r = search.applyIndexEvent(index, {
    type: 'rename',
    from: 'C:/Drive/folder-1/file-1.mp4',
    to: 'C:/Drive/folder-1/renamed.mp4',
  }, kindOf);
  assert.ok(index.some((e) => e.name === 'renamed.mp4' && e.path.endsWith('renamed.mp4')));
  assert.ok(!index.some((e) => e.name === 'file-1.mp4'));

  // Folder rename rewrites children paths too.
  search.applyIndexEvent(index, { type: 'add', entry: { name: 'inner.pdf', path: 'C:/Docs/inner.pdf', dir: 'C:/Docs', ext: 'pdf', size: 1, modified: 1 } }, kindOf);
  search.applyIndexEvent(index, { type: 'rename', from: 'C:/Docs', to: 'C:/Documents' }, kindOf);
  assert.ok(index.some((e) => e.path === 'C:/Documents/inner.pdf' && e.dir === 'C:/Documents'));

  r = search.applyIndexEvent(index, { type: 'delete', path: 'C:/Drive/folder-2/file-2.mp4' }, kindOf);
  assert.ok(!index.some((e) => e.name === 'file-2.mp4'));

  // Batch + alternate shapes (kind/event, oldPath/newPath).
  search.applyIndexEvent(index, {
    events: [
      { kind: 'created', entry: synth(10) },
      { event: 'renamed', oldPath: synth(10).path, newPath: 'C:/Drive/folder-10/moved.mp4' },
      { type: 'removed', path: 'C:/Documents/inner.pdf' },
    ],
  }, kindOf);
  assert.ok(index.some((e) => e.name === 'moved.mp4'));
  assert.ok(!index.some((e) => e.name === 'inner.pdf'));

  // Unknown/garbage events never crash.
  assert.doesNotThrow(() => search.applyIndexEvent(index, { type: 'mystery' }, kindOf));
  assert.doesNotThrow(() => search.applyIndexEvent(index, null, kindOf));
});

test('search during indexing: partial index answers, then grows with batches', () => {
  const index = [];
  const batch = (from, to) => Array.from({ length: to - from }, (_, i) => synth(from + i));

  search.mergeEntries(index, batch(0, 1000), kindOf);
  let run = search.run(index, 'ext:mp4');
  assert.equal(run.total, 1000); // usable while indexing

  search.mergeEntries(index, batch(1000, 5000), kindOf);
  run = search.run(index, 'ext:mp4');
  assert.equal(run.total, 5000);

  // A query typed mid-scan keeps working as more batches land.
  assert.equal(search.run(index, 'file-4999').total, 1);
  search.mergeEntries(index, batch(5000, 6000), kindOf);
  assert.equal(search.run(index, 'file-5999').total, 1);
  assert.equal(search.run(index, 'ext:mp4').total, 6000);
});

test('facets count kinds without capping', () => {
  const index = [];
  search.mergeEntries(index, [synth(1), synth(2), { name: 'a.pdf', path: 'C:/a.pdf', dir: 'C:', ext: 'pdf', size: 1, modified: 1 }], kindOf);
  const run = search.run(index, '');
  const video = run.facets.find((f) => f.kind === 'video');
  assert.equal(video.count, 2);
});
