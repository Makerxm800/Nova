import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const search = require('../public/js/search.js');

const NOW = new Date(2026, 11, 27, 12, 0, 0).getTime(); // 2026-12-27 local
const DAY = 86400000;
const E = (name, path, extra = {}) => ({
  name,
  path,
  dir: path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))),
  ext: name.includes('.') ? name.split('.').pop().toLowerCase() : '',
  size: 1024,
  modified: NOW,
  kind: 'other',
  ...extra,
});

const entries = [
  E('Annual Report 2026.pdf', 'C:/Docs/Annual Report 2026.pdf', { kind: 'pdf', size: 5 * 1048576 }),
  E('report-draft.docx', 'C:/Docs/report-draft.docx', { kind: 'doc', size: 2048, modified: NOW - DAY }),
  E('IMG_0042.jpg', 'D:/Photos/IMG_0042.jpg', { kind: 'image', size: 3 * 1048576, modified: NOW - 3 * DAY }),
  E('IMG_0043.png', 'D:/Photos/IMG_0043.png', { kind: 'image', size: 900 * 1024 }),
  E('movie.mp4', 'D:/Videos/movie.mp4', { kind: 'video', size: 900 * 1048576, modified: NOW - 40 * DAY }),
  E('song.mp3', 'D:/Music/song.mp3', { kind: 'audio', size: 8 * 1048576 }),
  E('setup.exe', 'C:/Downloads/setup.exe', { kind: 'exec', size: 120 * 1048576 }),
  E('archive.zip', 'C:/Downloads/archive.zip', { kind: 'archive', size: 50 * 1048576 }),
  E('app.js', 'C:/Projects/nova/app.js', { kind: 'code', size: 4096 }),
  E('Photos', 'D:/Photos', { kind: 'folder', isDir: true, ext: '', size: 0 }),
  E('cathedral.txt', 'C:/Docs/cathedral.txt', { kind: 'text' }),
  E('cat.txt', 'C:/Docs/cat.txt', { kind: 'text' }),
  E('Résumé.pdf', 'C:/Docs/Résumé.pdf', { kind: 'pdf' }),
];
const names = (run) => run.results.map((r) => r.entry.name).sort();
const q = (query, opts = {}) => search.run(entries, query, { now: NOW, ...opts });

test('plain words AND, accent-insensitive, name or path', () => {
  assert.deepEqual(names(q('report 2026')), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('resume')), ['Résumé.pdf']);
  assert.deepEqual(names(q('photos img')), ['IMG_0042.jpg', 'IMG_0043.png']);
});

test('quoted phrase', () => {
  assert.deepEqual(names(q('"annual report"')), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('"report annual"')), []);
});

test('ext: single, list, leading dot', () => {
  assert.deepEqual(names(q('ext:pdf')), ['Annual Report 2026.pdf', 'Résumé.pdf']);
  assert.deepEqual(names(q('ext:jpg,png')), ['IMG_0042.jpg', 'IMG_0043.png']);
  assert.deepEqual(names(q('ext:.mp4')), ['movie.mp4']);
});

test('size: comparisons, range, bucket', () => {
  assert.deepEqual(names(q('size:>100mb')), ['movie.mp4', 'setup.exe']);
  assert.deepEqual(names(q('size:<10kb')), ['Photos', 'Résumé.pdf', 'app.js', 'cat.txt', 'cathedral.txt', 'report-draft.docx']);
  assert.deepEqual(names(q('size:1mb..10mb')), ['Annual Report 2026.pdf', 'IMG_0042.jpg', 'song.mp3']);
  assert.deepEqual(names(q('size:5mb')), ['Annual Report 2026.pdf']);
  assert.equal(search.parseSize('>100mb')[0].value, 100 * 1048576);
  assert.equal(search.parseSize('banana'), null);
});

test('dm:/date: today, yesterday, thisweek, explicit range', () => {
  assert.ok(names(q('dm:today')).includes('movie.mp4') === false);
  assert.ok(names(q('dm:today')).includes('Annual Report 2026.pdf'));
  assert.deepEqual(names(q('dm:yesterday')), ['report-draft.docx']);
  assert.ok(names(q('date:thismonth')).includes('IMG_0042.jpg'));
  assert.ok(names(q('date:thisweek')).includes('Annual Report 2026.pdf'));
  const range = q('dm:2026-01-01..2026-12-31');
  assert.ok(range.total >= 10);
  assert.deepEqual(names(q('dm:2025-01-01..2025-12-31')), []);
  assert.ok(search.parseDateRange('2026-12-27', NOW));
  assert.equal(search.parseDateRange('2026-13-40', NOW), null);
});

test('path:, file:, folder:', () => {
  assert.deepEqual(names(q('path:projects')), ['app.js']);
  assert.deepEqual(names(q('file:report')), ['Annual Report 2026.pdf', 'report-draft.docx']);
  assert.deepEqual(names(q('folder:')), ['Photos']);
  assert.deepEqual(names(q('folder:photos')), ['Photos']);
  assert.deepEqual(names(q('file:photos')), []);
});

test('wildcards * and ?', () => {
  assert.deepEqual(names(q('*.mp4')), ['movie.mp4']);
  assert.deepEqual(names(q('IMG_004?.jpg')), ['IMG_0042.jpg']);
  assert.deepEqual(names(q('rep*')), ['Annual Report 2026.pdf', 'report-draft.docx']);
});

test('NOT, -term, OR', () => {
  assert.deepEqual(names(q('report -draft')), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('report NOT draft')), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('ext:mp3 OR ext:mp4')), ['movie.mp4', 'song.mp3']);
  assert.deepEqual(names(q('cat OR dog')), ['cat.txt', 'cathedral.txt']);
});

test('regex: operator and toggle, invalid regex is a hint not a crash', () => {
  assert.deepEqual(names(q('regex:^IMG_\\d+\\.jpg$')), ['IMG_0042.jpg']);
  assert.deepEqual(names(q('^IMG_\\d+', { regex: true })), ['IMG_0042.jpg', 'IMG_0043.png']);
  const bad = q('regex:([invalid');
  assert.ok(bad.errors.length >= 1);
  assert.ok(bad.total > 0); // rest of search still runs
});

test('case: operator and toggle', () => {
  assert.deepEqual(names(q('case:Report')), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('Report', { caseSensitive: true })), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('report', { caseSensitive: true })), ['report-draft.docx']);
});

test('wholeword: operator and toggle', () => {
  assert.deepEqual(names(q('wholeword:cat')), ['cat.txt']);
  assert.deepEqual(names(q('cat', { wholeWord: true })), ['cat.txt']);
  assert.deepEqual(names(q('cat')), ['cat.txt', 'cathedral.txt']);
});

test('matchpath toggle off = name only', () => {
  assert.deepEqual(names(q('projects', { matchPath: true })), ['app.js']);
  assert.deepEqual(names(q('projects', { matchPath: false })), []);
  assert.deepEqual(names(q('matchpath:projects', { matchPath: false })), ['app.js']);
});

test('combined operators', () => {
  assert.deepEqual(names(q('ext:jpg,png size:>1mb')), ['IMG_0042.jpg']);
  assert.deepEqual(names(q('report ext:pdf dm:today')), ['Annual Report 2026.pdf']);
  assert.deepEqual(names(q('ext:pdf OR ext:mp3 size:>1mb')), ['Annual Report 2026.pdf', 'Résumé.pdf', 'song.mp3']);
});

test('invalid operator = honest hint, never crash', () => {
  const run = q('bogus:thing report');
  assert.ok(run.errors.some((e) => e.includes('bogus')));
  const bad = q('size:huge');
  assert.ok(bad.errors.length >= 1);
  const badDate = q('dm:someday');
  assert.ok(badDate.errors.length >= 1);
});

test('filters: scope kinds, kindsAny, size/date/flags, hidden', () => {
  assert.deepEqual(names(q('', { scopeKinds: ['audio', 'video'] })), ['movie.mp4', 'song.mp3']);
  assert.deepEqual(names(q('', { kindsAny: ['exec'] })), ['setup.exe']);
  const starred = entries.map((e) => (e.name === 'song.mp3' ? { ...e, starred: true } : e));
  assert.deepEqual(
    search.run(starred, '', { filters: { flags: ['starred'] } }).results.map((r) => r.entry.name),
    ['song.mp3'],
  );
  const withHidden = [...entries, E('.secret.txt', 'C:/Docs/.secret.txt', { kind: 'text' })];
  assert.equal(search.run(withHidden, 'secret', { showHidden: false }).total, 0);
  assert.equal(search.run(withHidden, 'secret', { showHidden: true }).total, 1);
});

test('sorts: name/path/size/date/kind asc+desc, recent, runCount', () => {
  const by = (sort, opts = {}) => q('', { sort, ...opts }).results.map((r) => r.entry.name);
  assert.equal(by('name')[0], 'Annual Report 2026.pdf');
  assert.equal(by('nameDesc')[0], 'song.mp3');
  assert.equal(by('size')[0], 'movie.mp4');
  assert.equal(by('sizeAsc')[0], 'Photos');
  assert.equal(by('date')[by('date').length - 1], 'movie.mp4');
  assert.equal(by('dateAsc')[0], 'movie.mp4');
  assert.ok(by('path')[0].startsWith('Annual') || by('path')[0] === 'app.js');
  assert.notDeepEqual(by('path'), by('pathDesc'));
  assert.notDeepEqual(by('kind'), by('kindDesc'));
  const runCounts = {};
  search.recordRun(runCounts, 'D:/Music/song.mp3', NOW - 1000);
  search.recordRun(runCounts, 'D:/Music/song.mp3', NOW);
  search.recordRun(runCounts, 'D:/Videos/movie.mp4', NOW - 5000);
  assert.equal(by('recent', { runCounts })[0], 'song.mp3');
  assert.equal(by('runCount', { runCounts })[0], 'song.mp3');
  assert.deepEqual(names(q('', { recentOnly: true, runCounts })), ['movie.mp4', 'song.mp3']);
});

test('highlight indices land on the name', () => {
  const run = q('report');
  const hit = run.results.find((r) => r.entry.name === 'report-draft.docx');
  assert.ok(hit.indices.includes(0) && hit.indices.includes(5));
  assert.equal(search.highlight('report', hit.indices), '<mark>report</mark>');
});

test('virtualWindow math for 100k+ rows', () => {
  const top = search.virtualWindow({ scrollTop: 0, viewportHeight: 600, rowHeight: 59, count: 150000, overscan: 10 });
  assert.equal(top.start, 0);
  assert.ok(top.end < 40);
  assert.equal(top.totalHeight, 150000 * 59);
  const mid = search.virtualWindow({ scrollTop: 59000, viewportHeight: 600, rowHeight: 59, count: 150000, overscan: 10 });
  assert.equal(mid.start, 990);
  assert.equal(mid.offsetTop, 990 * 59);
  const end = search.virtualWindow({ scrollTop: 1e12, viewportHeight: 600, rowHeight: 59, count: 150000 });
  assert.equal(end.end, 150000);
  assert.deepEqual(search.virtualWindow({ count: 0 }), { start: 0, end: 0, offsetTop: 0, totalHeight: 0, rowHeight: 56, count: 0 });
});

test('bookmarks + history + run-count persistence logic', () => {
  let saved = [];
  saved = search.addBookmark(saved, { name: 'PDFs', query: 'ext:pdf', scope: 'docs' });
  saved = search.addBookmark(saved, { name: 'PDFs', query: 'ext:pdf', scope: 'docs' });
  assert.equal(saved.length, 1); // deduped
  saved = search.addBookmark(saved, { name: 'Big', query: 'size:>100mb' });
  assert.equal(saved.length, 2);
  saved = search.removeBookmark(saved, saved[0].id);
  assert.equal(saved.length, 1);

  let history = [];
  history = search.addHistory(history, { query: 'report', count: 2 });
  history = search.addHistory(history, { query: 'movie', count: 1 });
  history = search.addHistory(history, { query: 'report', count: 2 });
  assert.equal(history.length, 2);
  assert.equal(history[0].query, 'report');

  const counts = {};
  search.recordRun(counts, 'C:/a.txt', 100);
  search.recordRun(counts, 'C:/a.txt', 200);
  search.recordRun(counts, 'C:/b.txt', 300);
  assert.equal(counts['C:/a.txt'].count, 2);
  assert.deepEqual(search.recentPaths(counts).map((r) => r.path), ['C:/b.txt', 'C:/a.txt']);
});

test('canonicalEntry adapts the Rust shape', () => {
  const e = search.canonicalEntry(
    { name: 'x.mp4', path: 'C:\\Videos\\x.mp4', dir: 'C:\\Videos', ext: 'MP4', size: 10, modified: 5, created: 4, isDir: false },
    () => 'video',
  );
  assert.equal(e.kind, 'video');
  assert.equal(e.ext, 'mp4');
  assert.ok(e.id);
  const d = search.canonicalEntry({ name: 'Videos', path: 'C:\\Videos', isDir: true }, () => 'video');
  assert.equal(d.kind, 'folder');
});
