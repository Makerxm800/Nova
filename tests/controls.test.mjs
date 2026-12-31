import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const ui = fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8');
const bridge = fs.readFileSync(new URL('../public/js/tauri-bridge.js', import.meta.url), 'utf8');
const conf = JSON.parse(fs.readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));

test('exactly one caption set, frameless shell', () => {
  assert.equal((html.match(/class="win-ctrls"/g) || []).length, 1);
  assert.equal((html.match(/data-win=/g) || []).length, 3);
  assert.equal(conf.app.windows[0].decorations, false);
});

test('caption buttons: wide hit areas, readable glyphs, X flush corner', () => {
  assert.match(css, /\.win-btn \{[^}]*width: 48px/);
  assert.match(css, /\.win-btn svg \{ width: 13px; height: 13px; stroke-width: 1\.35/);
  assert.match(css, /body\.is-desktop \.titlebar \{ padding-right: 0; \}/);
  assert.match(css, /\.win-ctrls \{ margin-right: 0;/);
});

test('X hover red like Windows, pressed + focus visible, both themes', () => {
  assert.match(css, /\.win-btn\.danger:hover \{ background: #e81123; color: #fff; \}/);
  assert.match(css, /\.win-btn\.danger:active \{ background: #c50f1f/);
  assert.match(css, /\[data-theme='light'\] \.win-btn\.danger:hover \{ background: #e81123/);
  assert.match(css, /\[data-theme='light'\] \.win-btn:active/);
  assert.match(css, /\.win-btn:focus-visible \{ box-shadow: inset/);
});

test('no animated garbage on any X: no spin/morph/bounce/scale', () => {
  const block = css.slice(css.indexOf('/* ==== window controls + every close X')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(block, /rotate|spin|bounce|scale\(|@keyframes/);
  assert.match(block, /\.icon-btn:active \{ transform: none;/);
  assert.match(block, /\.clear-btn:hover \{ transform: none;/);
});

test('maximize/restore: one glyph at a time, label follows state', () => {
  assert.match(css, /\.win-btn \.win-ic-restore \{ display: none; \}/);
  assert.match(css, /body\.maximized \.win-btn \.win-ic-max \{ display: none; \}/);
  assert.match(css, /body\.maximized \.win-btn \.win-ic-restore \{ display: block; \}/);
  assert.match(ui, /'Restore' : 'Maximise'/);
  assert.match(ui, /onWindowState/);
  // real state from Rust, not the old stub
  assert.match(bridge, /is-maximized/);
  assert.doesNotMatch(bridge, /onWindowState\(\) \{ return/);
});

test('caption buttons: pointerdown instant + keyboard click, no double-fire', () => {
  assert.match(ui, /addEventListener\('pointerdown'/);
  assert.match(ui, /Date\.now\(\) - lastPointer < 700/);
  for (const label of ['Minimise', 'Maximise', 'Close']) {
    assert.match(html, new RegExp(`aria-label="${label}" title="${label}"`));
  }
});

test('every close X has a real hit area and obvious hover', () => {
  assert.match(css, /\.icon-btn \{ width: 34px; height: 34px;/);
  assert.match(css, /\.icon-btn\.tiny \{ width: 28px; height: 28px; \}/);
  assert.match(css, /\.sheet-close, #pvClose, #lbClose \{ width: 36px; height: 36px; \}/);
  assert.match(css, /#lbClose:hover \{ background: #e81123; color: #fff; \}/);
});
