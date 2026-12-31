import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

/* Regression tests for silent video/music previews (v2.0.2).
   Root cause: Windows media is served cross-origin from
   http://asset.localhost while the app origin is http://tauri.localhost.
   Routing a no-CORS media element through createMediaElementSource()
   taint-silences WebAudio output — picture plays, no sound. These tests
   load the exact shipped player.js / tauri-bridge.js in a vm. */

const playerSrc = readFileSync(new URL('../public/js/player.js', import.meta.url), 'utf8');
const bridgeSrc = readFileSync(new URL('../public/js/tauri-bridge.js', import.meta.url), 'utf8');

function loadPlayer({ ctxState = 'running', resumeToRunning = false } = {}) {
  const calls = { sources: [], sourceConnect: [], analyserConnect: [], resumes: 0 };
  class FakeAudioContext {
    constructor() { this.state = ctxState; this.destination = { name: 'destination' }; }
    createAnalyser() {
      return {
        fftSize: 0, smoothingTimeConstant: 0, frequencyBinCount: 256,
        connect: (d) => calls.analyserConnect.push(d),
        getByteFrequencyData() {},
      };
    }
    createMediaElementSource(media) {
      calls.sources.push(media);
      return { connect: (d) => calls.sourceConnect.push(d) };
    }
    resume() {
      calls.resumes++;
      if (resumeToRunning) this.state = 'running';
      return Promise.resolve();
    }
  }
  const window = {
    location: { href: 'http://tauri.localhost/', origin: 'http://tauri.localhost' },
    AudioContext: FakeAudioContext,
    Nova: {
      util: {
        esc: (s) => String(s),
        hashString: () => 7,
        trimExt: (n) => String(n).replace(/\.[^.]+$/, ''),
        parentFolder: () => '',
      },
      icon: () => '<svg></svg>',
      ui: { toast() {} },
    },
  };
  const sandbox = {
    window,
    navigator: { userAgent: 'node-test' },
    document: {
      createElement: () => ({ load() {} }),
      addEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    URL, console, setTimeout, clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(playerSrc, sandbox);
  return { player: window.Nova.player, calls };
}

const ASSET = 'http://asset.localhost/C%3A%2FUsers%2Fhaidar%2FMusic%2Fsong.mp3';
const media = (extra = {}) => ({
  src: ASSET, currentSrc: ASSET, crossOrigin: null,
  paused: true, volume: 1, muted: false,
  play: () => Promise.resolve(),
  ...extra,
});

test('markup: asset-protocol media is CORS-mode, remote media is not forced', () => {
  const { player } = loadPlayer();
  const audio = player.audioMarkup({ id: 1, name: 'song.mp3', ext: 'mp3', url: ASSET, meta: {} }, 'k1');
  assert.match(audio, /<audio[^>]*crossorigin="anonymous"/);
  const video = player.videoMarkup({ id: 2, name: 'clip.mp4', ext: 'mp4', url: ASSET.replace('song.mp3', 'clip.mp4'), meta: {} }, 'k2');
  assert.match(video, /<video[^>]*crossorigin="anonymous"/);
  assert.match(audio, /data-muted-badge hidden>Muted</);
  const remote = player.audioMarkup({ id: 3, name: 'x.mp3', ext: 'mp3', url: 'https://example.com/x.mp3', meta: {} }, 'k3');
  assert.doesNotMatch(remote, /crossorigin/);
  const blob = player.audioMarkup({ id: 4, name: 'x.mp3', ext: 'mp3', url: 'blob:http://tauri.localhost/abc', meta: {} }, 'k4');
  assert.match(blob, /crossorigin="anonymous"/);
});

test('analyser graph: source -> analyser -> destination when CORS-clean', () => {
  const { player, calls } = loadPlayer();
  const m = media({ crossOrigin: 'anonymous' });
  const an = player._audio.wireAnalyser(m);
  assert.ok(an, 'analyser returned');
  assert.equal(calls.sources.length, 1);
  assert.equal(calls.sourceConnect[0], an, 'media source feeds the analyser');
  assert.equal(calls.analyserConnect[0].name, 'destination', 'analyser feeds the speakers');
});

test('analyser never wires a tainted (no-CORS cross-origin) element', () => {
  const { player, calls } = loadPlayer();
  const m = media(); // asset URL, crossOrigin null = old silent state
  assert.equal(player._audio.isCorsClean(m), false);
  assert.equal(player._audio.wireAnalyser(m), null);
  assert.equal(calls.sources.length, 0, 'element stays direct/audible');
});

test('suspended AudioContext: no wiring (direct sound), wires once running', async () => {
  const stuck = loadPlayer({ ctxState: 'suspended', resumeToRunning: false });
  const m1 = media({ crossOrigin: 'anonymous' });
  assert.equal(stuck.player._audio.wireAnalyser(m1), null);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(stuck.calls.sources.length, 0, 'never routed into a suspended context');

  const wakes = loadPlayer({ ctxState: 'suspended', resumeToRunning: true });
  const m2 = media({ crossOrigin: 'anonymous' });
  let wired = null;
  wakes.player._audio.wireAnalyser(m2, (a) => { wired = a; });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(wakes.calls.sources.length, 1, 'wired after resume');
  assert.ok(wired, 'spectrum callback received the live analyser');
});

test('volume defaults: sane default, persisted 0 becomes explicit muted', () => {
  const { player } = loadPlayer();
  const init = player._audio.initialVolumeState;
  assert.deepEqual({ ...init(null, null) }, { volume: 1, muted: false });
  assert.deepEqual({ ...init('0', null) }, { volume: 0, muted: true });
  assert.deepEqual({ ...init('0.5', '1') }, { volume: 0.5, muted: true });
  assert.deepEqual({ ...init('garbage', null) }, { volume: 1, muted: false });
  assert.deepEqual({ ...init('2', '0') }, { volume: 1, muted: false });
});

test('mute toggle: unmuting from volume 0 restores audible volume', () => {
  const { player } = loadPlayer();
  const t = player._audio.toggleMuteState;
  assert.deepEqual({ ...t({ volume: 0, muted: true }, 0.8) }, { volume: 0.8, muted: false });
  assert.deepEqual({ ...t({ volume: 0.6, muted: true }, 0.8) }, { volume: 0.6, muted: false });
  assert.deepEqual({ ...t({ volume: 0.6, muted: false }, 0.8) }, { volume: 0.6, muted: true });
});

test('playMedia: rejection is surfaced, success reported, video bypasses WebAudio', async () => {
  const { player, calls } = loadPlayer();
  let blocked = 0; let playing = 0;
  const bad = media({ crossOrigin: 'anonymous', play: () => Promise.reject(new Error('NotAllowedError')) });
  assert.equal(await player._audio.playMedia(bad, {
    kind: 'audio', onBlocked: () => blocked++, onPlaying: () => playing++,
  }), false);
  assert.equal(blocked, 1);
  assert.equal(playing, 0);

  const vid = media({ crossOrigin: 'anonymous' });
  assert.equal(await player._audio.playMedia(vid, { kind: 'video', onPlaying: () => playing++ }), true);
  assert.equal(playing, 1);
  // Only the audio attempt wired a source; video output stays direct.
  assert.equal(calls.sources.length, 1);
  assert.equal(calls.sources[0], bad);
});

test('bridge: asset URL construction + readPreview conversion', async () => {
  const window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd) => {
        assert.equal(cmd, 'read_preview');
        return { ok: true, kind: 'media-url', mime: 'audio/mpeg', url: 'C:\\Users\\haidar\\Music\\song.mp3' };
      },
      convertFileSrc: (p) => 'http://asset.localhost/' + encodeURIComponent(p),
    },
  };
  const sandbox = {
    window,
    document: { documentElement: { dataset: {} } },
    navigator: {},
    URL, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(bridgeSrc, sandbox);
  assert.equal(window.nova.assetUrl('C:\\a b.mp3'), 'http://asset.localhost/C%3A%5Ca%20b.mp3');
  const out = await window.nova.readPreview('C:\\Users\\haidar\\Music\\song.mp3', { kind: 'audio' });
  assert.equal(out.url, 'http://asset.localhost/C%3A%5CUsers%5Chaidar%5CMusic%5Csong.mp3');
});
