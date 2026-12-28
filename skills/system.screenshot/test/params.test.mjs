import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ParamError,
  SCREENSHOT_FILE,
  normalizeParams,
  parseChromeListeningPorts,
  parseDebugPorts,
  pngSize,
  selectTab,
} from '../src/params.mjs';

const ARTIFACT = '/tmp/ops-artifacts/run-1';

function expectParamError(fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ParamError, `expected ParamError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params');
    return true;
  });
}

test('normalizeParams: applies documented defaults', () => {
  const n = normalizeParams({ artifactDir: ARTIFACT });
  assert.equal(n.action, 'browser');
  assert.equal(n.port, null);
  assert.equal(n.targetId, null);
  assert.equal(n.urlContains, null);
  assert.equal(n.titleContains, null);
  assert.equal(n.index, 0);
  assert.equal(n.fullPage, false);
  assert.equal(n.timeoutMs, 30000);
  assert.equal(n.artifactDir, ARTIFACT);
  assert.equal(SCREENSHOT_FILE, 'screenshot.png');
});

test('normalizeParams: action enum and list without artifactDir', () => {
  assert.equal(normalizeParams({ action: 'list' }).artifactDir, null);
  assert.equal(normalizeParams({ action: 'DESKTOP', artifactDir: ARTIFACT }).action, 'desktop');
  expectParamError(() => normalizeParams({ action: 'video', artifactDir: ARTIFACT }));
  expectParamError(() => normalizeParams({ action: 'list', port: 0 }));
  expectParamError(() => normalizeParams({ action: 'list', port: 70000 }));
  expectParamError(() => normalizeParams({ action: 'list', port: 'abc' }));
});

test('normalizeParams: artifactDir required and absolute for capture actions', () => {
  expectParamError(() => normalizeParams({ action: 'browser' }));
  expectParamError(() => normalizeParams({ action: 'desktop' }));
  expectParamError(() => normalizeParams({ action: 'browser', artifactDir: 'relative/dir' }));
  expectParamError(() => normalizeParams({ action: 'desktop', artifactDir: 42 }));
});

test('normalizeParams: filters, index, fullPage, timeout', () => {
  const n = normalizeParams({
    artifactDir: ARTIFACT,
    port: '9444',
    targetId: 'ABC123',
    urlContains: ' facebook ',
    titleContains: 'Page',
    index: 2,
    fullPage: true,
    timeoutMs: 999999,
  });
  assert.equal(n.port, 9444);
  assert.equal(n.targetId, 'ABC123');
  assert.equal(n.urlContains, 'facebook');
  assert.equal(n.titleContains, 'Page');
  assert.equal(n.index, 2);
  assert.equal(n.fullPage, true);
  assert.equal(n.timeoutMs, 120000);

  assert.equal(normalizeParams({ artifactDir: ARTIFACT, timeoutMs: 1 }).timeoutMs, 3000);
  expectParamError(() => normalizeParams({ artifactDir: ARTIFACT, index: -1 }));
  expectParamError(() => normalizeParams({ artifactDir: ARTIFACT, index: 1000 }));
  expectParamError(() => normalizeParams({ artifactDir: ARTIFACT, fullPage: 'true' }));
  expectParamError(() => normalizeParams({ artifactDir: ARTIFACT, urlContains: 42 }));
});

test('parseDebugPorts: extracts unique sorted ports and ignores 0', () => {
  const ps = [
    'Google Chrome --headless=new --remote-debugging-port=9555 --user-data-dir=/tmp/a',
    'Google Chrome --headless=new --remote-debugging-port=9444 --user-data-dir=/tmp/b',
    'Google Chrome --headless=new --remote-debugging-port=9555 --user-data-dir=/tmp/c',
    'Google Chrome --remote-debugging-port=0 --user-data-dir=/tmp/d',
    'other --remote-debugging-port=99999',
  ].join('\n');
  assert.deepEqual(parseDebugPorts(ps), [9444, 9555]);
  assert.deepEqual(parseDebugPorts(''), []);
});

test('parseChromeListeningPorts: only Chrome lines on loopback', () => {
  const lsof = [
    'COMMAND   PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
    'Google   123 user 10u IPv4 0x1 0t0 TCP 127.0.0.1:9444 (LISTEN)',
    'Google   124 user 11u IPv6 0x2 0t0 TCP [::1]:9555 (LISTEN)',
    'node     125 user 12u IPv4 0x3 0t0 TCP 127.0.0.1:8123 (LISTEN)',
    'Google   126 user 13u IPv4 0x4 0t0 TCP *:9666 (LISTEN)',
  ].join('\n');
  assert.deepEqual(parseChromeListeningPorts(lsof), [9444, 9555, 9666]);
});

test('selectTab: targetId exact match, filters + index', () => {
  const tabs = [
    { port: 9444, id: 'a', title: 'Home', url: 'https://example.com/' },
    { port: 9444, id: 'b', title: 'Facebook Page', url: 'https://facebook.com/page' },
    { port: 9555, id: 'c', title: 'Other', url: 'https://other.com/' },
  ];
  assert.equal(selectTab(tabs, { targetId: 'c' }).id, 'c');
  assert.equal(selectTab(tabs, { targetId: 'missing' }), null);
  assert.equal(selectTab(tabs, { urlContains: 'FACEBOOK' }).id, 'b');
  assert.equal(selectTab(tabs, { titleContains: 'home' }).id, 'a');
  assert.equal(selectTab(tabs, { titleContains: 'o', index: 1 }).id, 'b');
  assert.equal(selectTab(tabs, { titleContains: 'o', index: 5 }), null);
  assert.equal(selectTab([], {}), null);
});

test('pngSize: reads IHDR dimensions and rejects invalid buffers', () => {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(1280, 16);
  buf.writeUInt32BE(720, 20);
  assert.deepEqual(pngSize(buf), { width: 1280, height: 720 });
  assert.equal(pngSize(Buffer.alloc(10)), null);
  assert.equal(pngSize(Buffer.from('not a png at all, definitely not')), null);
});
