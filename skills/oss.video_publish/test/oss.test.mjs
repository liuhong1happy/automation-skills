import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  objectDate,
  localPathFor,
  isRelevantObject,
  resolveDateArg,
  extractCode,
} from '../src/oss.mjs';

test('resolveDateArg: yesterday / today / explicit', () => {
  const now = new Date('2026-12-31T18:00:00Z'); // 上海 2026-01-01 02:00? 实为 2027? 用固定值验证逻辑
  const y = resolveDateArg('yesterday', now);
  const t = resolveDateArg('today', now);
  assert.equal(addDays(t, -1), y);
  assert.equal(resolveDateArg('2026-12-30', now), '2026-12-30');
  assert.throws(() => resolveDateArg('12/30'));
});

test('objectDate prefers date in key, otherwise LastModified in Shanghai tz', () => {
  assert.equal(objectDate({ key: 'sinoautocars/2026-12-30/a.mp4' }), '2026-12-30');
  assert.equal(objectDate({ key: 'sinoautocars/video_20261230_01.mp4' }), '2026-12-30');
  // 2026-12-29T17:00:00Z = 上海 2026-12-30 01:00
  assert.equal(objectDate({ key: 'sinoautocars/a.mp4', lastModified: '2026-12-29T17:00:00.000Z' }), '2026-12-30');
});

test('localPathFor strips prefix and duplicate date segment', () => {
  assert.equal(
    localPathFor('/tmp/root', '2026-12-30', 'sinoautocars/2026-12-30/foo.mp4', 'sinoautocars/'),
    '/tmp/root/2026-12-30/foo.mp4',
  );
  assert.equal(
    localPathFor('/tmp/root', '2026-12-30', 'sinoautocars/bar.mp4', 'sinoautocars/'),
    '/tmp/root/2026-12-30/bar.mp4',
  );
});

test('only videos and text/caption files are relevant (skip zip)', () => {
  assert.equal(isRelevantObject('sinoautocars/a.mp4'), true);
  assert.equal(isRelevantObject('sinoautocars/a.txt'), true);
  assert.equal(isRelevantObject('sinoautocars/videos.zip'), false);
  assert.equal(isRelevantObject('sinoautocars/x.jpg'), false);
});

test('extractCode handles captions and security codes', () => {
  assert.equal(extractCode('64995437 是你的安全码'), '64995437');
  assert.equal(extractCode('Your verification code is 123456'), '123456');
  assert.equal(extractCode('nothing here'), null);
});
