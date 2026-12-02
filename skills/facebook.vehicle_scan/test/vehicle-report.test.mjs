import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildVehicleReport } from '../src/skill.mjs';
import {
  buildTermSets,
  extractVehiclesFromText,
  normalizeParams,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');

async function loadTerms() {
  const [vehicle, buyer] = await Promise.all([
    readFile(path.join(DATA, 'vehicle_terms.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'buyer_terms.json'), 'utf8').then(JSON.parse),
  ]);
  return buildTermSets(vehicle, buyer);
}

function post(overrides = {}) {
  return {
    url: 'https://www.facebook.com/groups/1/posts/2',
    text: '2019 Toyota Camry for sale, price N8,500,000',
    postedAt: '2026-11-20T10:00:00.000Z',
    group: { id: '1', url: 'https://www.facebook.com/groups/1', name: 'Cars' },
    author: { uid: '42', name: 'Alpha Motors', profileUrl: 'https://www.facebook.com/alphamotors' },
    commentCount: 3,
    dealerType: 'dealer',
    dealerCountryCode: 'NG',
    dict: {
      brand: 'Toyota',
      brandNormalized: 'Toyota',
      model: 'Camry',
      modelNormalized: 'Camry',
      year: 2019,
      priceText: 'N8,500,000',
      price: 8500000,
      currency: 'NGN',
      condition: 'unknown',
    },
    ...overrides,
  };
}

function inquiry(overrides = {}) {
  return {
    postUrl: 'https://www.facebook.com/groups/1/posts/2',
    commentUrl: 'https://www.facebook.com/groups/1/posts/2?comment_id=9',
    text: 'How much is this car?',
    postedAt: '2026-11-20T11:00:00.000Z',
    author: { uid: '43', name: 'John Buyer', profileUrl: 'https://www.facebook.com/john.buyer' },
    matchedTerms: ['how much'],
    confidence: 0.65,
    ...overrides,
  };
}

test('buildVehicleReport: exact ingest shape and counts', () => {
  const report = buildVehicleReport({
    sourceMode: 'group',
    posts: [post(), post({ url: 'https://www.facebook.com/groups/1/posts/3', text: '' })],
    inquiries: [inquiry()],
    skipped: [],
    tookMs: 1234.6,
  });

  assert.deepEqual(Object.keys(report), [
    'site', 'sourceMode', 'posts', 'inquiries', 'counts', 'skipped', 'tookMs',
  ]);
  assert.equal(report.site, 'facebook.com');
  assert.equal(report.sourceMode, 'group');
  assert.equal(report.tookMs, 1235);
  assert.deepEqual(report.counts, { posts: 2, inquiries: 1, skipped: 0 });
  assert.deepEqual(Object.keys(report.posts[0]), [
    'url', 'text', 'postedAt', 'group', 'author', 'commentCount',
    'dealerType', 'dealerCountryCode', 'dict',
  ]);
  assert.deepEqual(Object.keys(report.posts[0].dict), [
    'brand', 'brandNormalized', 'model', 'modelNormalized',
    'year', 'priceText', 'price', 'currency', 'condition',
  ]);
  assert.deepEqual(Object.keys(report.inquiries[0]), [
    'postUrl', 'commentUrl', 'text', 'postedAt', 'author', 'matchedTerms', 'confidence',
  ]);
});

test('buildVehicleReport: batchKey is optional and omitted when empty', () => {
  const without = buildVehicleReport({ sourceMode: 'feed' });
  assert.equal('batchKey' in without, false);

  const withKey = buildVehicleReport({ sourceMode: 'feed', batchKey: 'run-2026-12-02' });
  assert.equal(withKey.batchKey, 'run-2026-12-02');
  assert.deepEqual(Object.keys(withKey), [
    'site', 'sourceMode', 'batchKey', 'posts', 'inquiries', 'counts', 'skipped', 'tookMs',
  ]);
});

test('buildVehicleReport: skipped entries are fixed-shape, deduped and capped at 200', () => {
  const skipped = Array.from({ length: 260 }, (_, i) => ({
    stage: 'comments',
    target: `target-${i}`,
    reason: i % 2 ? 'comments_unavailable' : 'deadline_reached',
  }));
  skipped.push({ stage: 'comments', target: 'target-0', reason: 'deadline_reached' });
  const report = buildVehicleReport({ sourceMode: 'group', skipped });
  assert.equal(report.skipped.length, 200);
  assert.equal(report.counts.skipped, 200);
  assert.deepEqual(Object.keys(report.skipped[0]), ['stage', 'target', 'reason']);
});

test('extractVehiclesFromText: priceText is available for dict.priceText', async () => {
  const terms = await loadTerms();
  const [vehicle] = extractVehiclesFromText(
    '2019 Toyota Camry for sale, price N8,500,000, 45,000km',
    { terms },
  );
  assert.equal(vehicle.brand, 'Toyota');
  assert.equal(vehicle.model, 'Camry');
  assert.equal(vehicle.year, 2019);
  assert.equal(vehicle.price, 8500000);
  assert.equal(vehicle.priceText, 'N8,500,000');
  assert.equal(vehicle.currency, 'NGN');
});

test('normalizeParams: maxPosts defaults to 200 and accepts 1-300', () => {
  assert.equal(normalizeParams({}).maxPosts, 200);
  assert.equal(normalizeParams({ maxPosts: 1 }).maxPosts, 1);
  assert.equal(normalizeParams({ maxPosts: 300 }).maxPosts, 300);
  assert.throws(() => normalizeParams({ maxPosts: 301 }));
  assert.throws(() => normalizeParams({ maxPosts: 0 }));
});

test('normalizeParams: batchKey is optional and validated', () => {
  assert.equal(normalizeParams({}).batchKey, null);
  assert.equal(normalizeParams({ batchKey: ' run-1 ' }).batchKey, 'run-1');
  assert.equal(normalizeParams({ batchKey: '   ' }).batchKey, null);
  assert.throws(() => normalizeParams({ batchKey: 1 }));
  assert.throws(() => normalizeParams({ batchKey: 'x'.repeat(201) }));
});

test('normalizeParams: groupLimit defaults to 20 and accepts 1-50', () => {
  assert.equal(normalizeParams({}).groupLimit, 20);
  assert.equal(normalizeParams({ groupLimit: 1 }).groupLimit, 1);
  assert.equal(normalizeParams({ groupLimit: 50 }).groupLimit, 50);
  assert.throws(() => normalizeParams({ groupLimit: 51 }));
  assert.throws(() => normalizeParams({ groupLimit: 0 }));
});

test('normalizeParams: maxPostsPerGroup defaults to 15 and accepts 1-30', () => {
  assert.equal(normalizeParams({}).maxPostsPerGroup, 15);
  assert.equal(normalizeParams({ maxPostsPerGroup: 1 }).maxPostsPerGroup, 1);
  assert.equal(normalizeParams({ maxPostsPerGroup: 30 }).maxPostsPerGroup, 30);
  assert.throws(() => normalizeParams({ maxPostsPerGroup: 31 }));
});
