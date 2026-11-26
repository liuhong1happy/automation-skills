import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadBlacklistCache, mergeBlacklistCache } from '../src/local-cache.mjs';

function tempProfile() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ops-cache-'));
}

test('local cache: merges entries, canonicalizes URLs and survives reload', () => {
  const dir = tempProfile();
  mergeBlacklistCache(dir, 'facebook.market_scan', [
    { entryType: 'group', entryUrl: 'https://www.facebook.com/groups/123456/?ref=bookmarks', count: 4 },
    { entryType: 'profile', entryUrl: 'https://m.facebook.com/profile.php?id=61595567276881', count: 3 },
    { entryType: 'profile', entryUrl: 'https://example.com/nope', count: 9 },
  ]);
  const cache = loadBlacklistCache(dir, 'facebook.market_scan');
  assert.equal(cache.size, 2);
  assert.ok(cache.has('https://www.facebook.com/groups/123456'));
  assert.ok(cache.has('https://www.facebook.com/profile.php?id=61595567276881'));
  assert.equal(cache.get('https://www.facebook.com/groups/123456').count, 4);
});

test('local cache: corrupted file is treated as empty', () => {
  const dir = tempProfile();
  const file = path.join(dir, '.ops-facebook.market_scan.blacklist.json');
  fs.writeFileSync(file, '{not json');
  assert.equal(loadBlacklistCache(dir, 'facebook.market_scan').size, 0);
});

test('local cache: newest metadata wins without dropping other entries', () => {
  const dir = tempProfile();
  mergeBlacklistCache(dir, 'facebook.audience_analyze', [
    { entryType: 'profile', entryUrl: 'https://www.facebook.com/a', count: 3, entryName: 'A' },
    { entryType: 'profile', entryUrl: 'https://www.facebook.com/b', count: 3, entryName: 'B' },
  ]);
  mergeBlacklistCache(dir, 'facebook.audience_analyze', [
    { entryType: 'profile', entryUrl: 'https://www.facebook.com/a', count: 5, entryName: 'A2' },
  ]);
  const cache = loadBlacklistCache(dir, 'facebook.audience_analyze');
  assert.equal(cache.size, 2);
  assert.equal(cache.get('https://www.facebook.com/a').count, 5);
  assert.equal(cache.get('https://www.facebook.com/a').name, 'A2');
});
