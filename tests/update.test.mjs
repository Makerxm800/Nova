import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(read('public/js/update.js'), sandbox);
const U = sandbox.window.Nova.update;

test('version compare: semver, v-prefix, pre-release below release', () => {
  assert.equal(U.compareVersions('2.0.3', '2.0.2'), 1);
  assert.equal(U.compareVersions('v2.0.2', '2.0.2'), 0);
  assert.equal(U.compareVersions('2.0.1', '2.0.2'), -1);
  assert.equal(U.compareVersions('2.0.0', '2.0.0-beta.4'), 1);
  assert.equal(U.compareVersions('2.10.0', '2.9.9'), 1);
  assert.ok(U.isNewer('2.0.3', '2.0.2'));
  assert.ok(!U.isNewer('2.0.2', '2.0.2'));
});

test('update state machine: happy path, manual path, retry', () => {
  assert.ok(U.canTransition('idle', 'checking'));
  assert.ok(U.canTransition('checking', 'available'));
  assert.ok(U.canTransition('checking', 'up-to-date'));
  assert.ok(U.canTransition('available', 'downloading'));
  assert.ok(U.canTransition('downloading', 'verifying'));
  assert.ok(U.canTransition('verifying', 'installing'));
  assert.ok(U.canTransition('verifying', 'manual'));
  assert.ok(U.canTransition('installing', 'restarting'));
  assert.ok(U.canTransition('error', 'checking'));
  assert.ok(!U.canTransition('idle', 'installing'));
  assert.ok(!U.canTransition('restarting', 'checking'));
  assert.ok(U.isBusy('downloading') && !U.isBusy('available'));
});

test('install labels say what really happens per install type', () => {
  assert.match(U.installLabel({ latest: '2.0.3', canSilent: true }), /Update to 2\.0\.3 and restart/);
  assert.match(U.installLabel({ latest: '2.0.3', installKind: 'windows-portable' }), /portable/);
  assert.match(U.installLabel({ latest: '2.0.3', installKind: 'linux-deb' }), /\.deb/);
  assert.match(U.statusText('available', { latest: '2.0.3', canSilent: true }, '2.0.2'), /silently/);
  assert.match(U.statusText('error', { error: 'boom' }, '2.0.2'), /boom/);
  assert.equal(U.formatBytes(4970000), '4.7 MB');
});

test('silent update wiring: Rust commands, bridge, settings UI, no fake install', () => {
  const rust = read('src-tauri/src/update.rs');
  const lib = read('src-tauri/src/lib.rs');
  const bridge = read('public/js/tauri-bridge.js');
  const app = read('public/js/app.js');
  const html = read('public/index.html');
  const store = read('public/js/store.js');
  // Real latest-release check + exact asset + digest verify + NSIS silent.
  assert.match(rust, /api\.github\.com\/repos\/Makerxm800\/Nova\/releases\/latest/);
  assert.match(rust, /verify_download/);
  assert.match(rust, /sha256:/);
  assert.match(rust, /arg\("\/S"\)/);
  assert.match(rust, /\/D=/);
  assert.match(rust, /CREATE_NO_WINDOW/);
  assert.match(rust, /WindowsPortable/);
  assert.doesNotMatch(rust, /runas|ShellExecute.*elevat/i);
  assert.match(lib, /install_update/);
  assert.match(lib, /nova:\/\/update-progress/);
  assert.match(bridge, /invoke\('install_update'\)/);
  assert.match(bridge, /onUpdateProgress/);
  assert.match(app, /paintUpdateProgress/);
  assert.match(app, /autoCheckUpdates/);
  assert.doesNotMatch(app, /never installs by itself/);
  assert.doesNotMatch(html, /never installs anything by itself/);
  for (const id of ['btnCheckUpdate', 'btnInstallUpdate', 'updateProgress', 'updateFill', 'setAutoUpdate']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /js\/update\.js/);
  assert.match(store, /autoCheckUpdates: false/);
});
