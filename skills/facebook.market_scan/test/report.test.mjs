import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_REPORT_BYTES,
  buildMarketReport,
  mergeCustomerRecords,
  normalizeCustomer,
  normalizeVehicle,
  scoreCustomer,
} from '../src/params.mjs';

function vehicle(overrides = {}) {
  return {
    relationType: 'sell',
    vehicleStatus: 'for_sale',
    brand: 'Toyota',
    brandNormalized: 'Toyota',
    model: 'Camry',
    modelNormalized: 'Camry',
    year: 2016,
    price: 8500000,
    currency: 'NGN',
    mileageKm: 71000,
    condition: 'used',
    quantity: 1,
    sourcePostUrl: 'https://www.facebook.com/dealer/posts/1',
    targetPostUrl: null,
    postedAt: '2026-11-20T10:00:00.000Z',
    confidence: 0.9,
    evidence: 'TOYOTA CAMRY 2016 for sale',
    ...overrides,
  };
}

function customer(uid, overrides = {}) {
  return {
    uid,
    name: `Customer ${uid}`,
    profileUrl: `https://www.facebook.com/${uid}autos`,
    customerType: 'dealer',
    countryCode: 'NG',
    countryName: 'Nigeria',
    region: 'West Africa',
    city: 'Lagos',
    countrySource: 'profile_location',
    countryConfidence: 0.9,
    language: 'en',
    confidence: 0.9,
    source: 'following',
    vehicles: [vehicle()],
    ...overrides,
  };
}

test('normalizeCustomer: fixed shape, country fields and vehicle caps', () => {
  const normalized = normalizeCustomer(customer('john', {
    vehicles: Array.from({ length: 40 }, (_, index) => vehicle({
      model: `Camry ${index}`,
      sourcePostUrl: `https://www.facebook.com/johnautos/posts/${index}`,
    })),
  }));
  assert.ok(normalized);
  assert.deepEqual(Object.keys(normalized), [
    'uid', 'name', 'profileUrl', 'pageUrl', 'customerType', 'segment',
    'countryCode', 'countryName', 'region', 'city', 'countrySource', 'countryConfidence',
    'groupId', 'groupUrl', 'groupName',
    'language', 'confidence', 'score', 'grade', 'source', 'isNew', 'socialAccounts',
    'contact', 'notes', 'tags', 'evidence', 'recentPosts', 'lastPostAt', 'vehicles',
  ]);
  assert.equal(normalized.vehicles.length, 30);
  assert.equal(normalized.segment, 'b2b');
  assert.equal(normalized.countryCode, 'NG');
  assert.equal(normalized.countryName, 'Nigeria');
  assert.equal(normalized.countrySource, 'profile_location');
});

test('normalizeVehicle: rejects invalid relation and sanitizes URLs', () => {
  assert.equal(normalizeVehicle({ relationType: 'selling' }), null);
  const normalized = normalizeVehicle(vehicle({
    sourcePostUrl: 'http://www.facebook.com/x/posts/1',
    targetPostUrl: 'https://evil.example.com/posts/2',
  }));
  assert.equal(normalized.sourcePostUrl, null);
  assert.equal(normalized.targetPostUrl, null);

  const ok = normalizeVehicle(vehicle({ targetPostUrl: 'https://m.facebook.com/x/posts/2' }));
  assert.equal(ok.targetPostUrl, 'https://www.facebook.com/x/posts/2');
});

test('mergeCustomerRecords: same person dedupes to strongest type and unions vehicles', () => {
  const merged = mergeCustomerRecords([
    customer('john', {
      profileUrl: 'https://www.facebook.com/john.autos',
      customerType: 'buyer',
      segment: 'b2c',
      vehicles: [vehicle({
        relationType: 'buy_intent',
        vehicleStatus: 'unknown',
        sourcePostUrl: 'https://www.facebook.com/dealer/posts/2',
        targetPostUrl: 'https://www.facebook.com/dealer/posts/2',
      })],
      source: 'comment',
    }),
    customer('john', {
      profileUrl: 'https://www.facebook.com/john.autos',
      customerType: 'dealer',
      source: 'following',
    }),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].customerType, 'dealer');
  assert.equal(merged[0].segment, 'b2b');
  assert.equal(merged[0].source, 'following');
  assert.equal(merged[0].vehicles.length, 2);
  // relationType 不同，sell 与 buy_intent 都保留。
  const relations = new Set(merged[0].vehicles.map((entry) => entry.relationType));
  assert.ok(relations.has('sell'));
  assert.ok(relations.has('buy_intent'));
});

test('buildMarketReport: deterministic ordering and counts', () => {
  const input = [
    customer('b', { customerType: 'buyer', segment: 'b2c', vehicles: [vehicle({ relationType: 'buy_intent', vehicleStatus: 'unknown' })] }),
    customer('a', { vehicles: [vehicle(), vehicle({ model: 'Corolla', year: 2018 }), vehicle({ model: 'RAV4', year: 2020 })] }),
    customer('c', { customerType: 'importer', vehicles: [vehicle({ relationType: 'procure_intent', vehicleStatus: 'unknown' })] }),
  ];
  const forward = buildMarketReport({ sourceMode: 'both', xDays: 30, scanned: 3, customers: input, ignoredCount: 4, tookMs: 1234.6 });
  const reversed = buildMarketReport({ sourceMode: 'both', xDays: 30, scanned: 3, customers: [...input].reverse(), ignoredCount: 4, tookMs: 1234.6 });
  assert.deepEqual(reversed, forward);

  assert.equal(forward.site, 'facebook.com');
  assert.equal(forward.sourceMode, 'both');
  assert.equal(forward.tookMs, 1235);
  assert.equal(forward.ignoredCount, 4);
  assert.equal(forward.counts.dealers, 1);
  assert.equal(forward.counts.importers, 1);
  assert.equal(forward.counts.buyers, 1);
  assert.equal(forward.counts.listings, 3);
  assert.equal(forward.counts.inquiries, 2);
  assert.equal(forward.counts.people, 3);
  assert.equal(forward.customers[0].uid, 'a'); // 最高分 dealer
  assert.deepEqual(Object.keys(forward), [
    'site', 'sourceMode', 'xDays', 'regions', 'countries', 'scanned',
    'counts', 'customers', 'review', 'blacklist', 'skipped', 'ignoredCount', 'tookMs',
  ]);
});

test('buildMarketReport: maxDealers and hard 300-customer cap', () => {
  const dealers = [
    customer('a'), customer('b'), customer('c'),
  ];
  const limited = buildMarketReport({ customers: dealers, maxDealers: 1 });
  assert.equal(limited.customers.length, 1);
  assert.equal(limited.customers[0].customerType, 'dealer');
  const reasons = limited.skipped.filter((entry) => entry.reason === 'dealer_limit');
  assert.equal(reasons.length, 2);
  assert.ok(reasons.every((entry) => /^[0-9a-f]{10}$/.test(entry.target)));

  const many = Array.from({ length: 305 }, (_, i) => customer(`u${String(i).padStart(3, '0')}`, {
    customerType: 'buyer',
    segment: 'b2c',
    source: 'comment',
    vehicles: [vehicle({ relationType: 'buy_intent', vehicleStatus: 'unknown' })],
  }));
  const report = buildMarketReport({ customers: many, maxDealers: 100 });
  assert.ok(report.customers.length <= 300);
  assert.ok(report.skipped.some((entry) => entry.reason === 'customer_limit'));
});

test('buildMarketReport: skipped are deduped/hashed and stays <=200', () => {
  const skipped = Array.from({ length: 260 }, (_, i) => ({
    stage: 'profile',
    target: `https://www.facebook.com/dealer${i}`,
    reason: i % 2 ? 'profile_unavailable' : 'feed_read_failed',
  }));
  skipped.push({ stage: 'profile', target: 'https://www.facebook.com/dealer0', reason: 'profile_unavailable' });
  const report = buildMarketReport({ skipped });
  assert.equal(report.skipped.length, 200);
  assert.ok(report.skipped.every((entry) => /^[0-9a-f]{10}$/.test(entry.target)));
  assert.equal(report.skipped.some((entry) => String(entry.target).includes('facebook')), false);
  assert.equal(report.counts.skipped, 200);
  assert.ok(report.skipped.some((entry) => entry.stage === 'profile'));
});

test('buildMarketReport: < 4 MiB, 30 vehicles per customer and ignoredCount preserved', () => {
  const evidence = 'x'.repeat(500);
  const customers = Array.from({ length: 305 }, (_, i) => customer(`p${String(i).padStart(3, '0')}`, {
    customerType: 'buyer',
    segment: 'b2c',
    source: 'comment',
    vehicles: Array.from({ length: 30 }, (_, j) => vehicle({
      relationType: 'buy_intent',
      vehicleStatus: 'unknown',
      model: `Model ${i}-${j}`,
      sourcePostUrl: `https://www.facebook.com/dealer${i}/posts/${j}`,
      targetPostUrl: `https://www.facebook.com/dealer${i}/posts/${j}`,
      evidence,
    })),
  }));
  const report = buildMarketReport({ customers, ignoredCount: 999, maxDealers: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(report), 'utf8') < MAX_REPORT_BYTES);
  assert.ok(report.customers.length <= 300);
  assert.ok(report.customers.every((entry) => entry.vehicles.length <= 30));
  assert.equal(report.ignoredCount, 999);
  assert.ok(report.skipped.some((entry) => entry.reason === 'report_truncated'));
  assert.ok(report.skipped.length <= 200);
});

test('buildMarketReport: ignored items never enter skipped', () => {
  const report = buildMarketReport({ customers: [], skipped: [], ignoredCount: 12 });
  assert.equal(report.customers.length, 0);
  assert.deepEqual(report.skipped, []);
  assert.equal(report.ignoredCount, 12);
  assert.equal(report.counts.skipped, 0);
});

test('scoreCustomer: deterministic score and grade', () => {
  const score = scoreCustomer({
    customerType: 'dealer',
    vehicles: [
      vehicle(), vehicle({ model: 'Corolla' }), vehicle({ model: 'RAV4' }),
    ],
    recentPosts: 8,
    contact: { phone: '+2348031234567', whatsapp: null, email: null },
  });
  assert.equal(score.grade, 'B');
  assert.ok(score.score >= 0.6 && score.score < 0.8);
  assert.deepEqual(scoreCustomer({
    customerType: 'dealer', vehicles: [], recentPosts: 0, contact: null,
  }), { score: 0.37, grade: 'C' });
});
