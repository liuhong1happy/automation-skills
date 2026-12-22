import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSearchRequest,
  detailUrlForVin,
  mapSearchResponse,
  normalizeParams,
} from '../src/lib.mjs';

test('normalizeParams clamps and defaults', () => {
  assert.deepEqual(normalizeParams(undefined), { maxItems: 100, includePinned: true, timeoutMs: 30000 });
  assert.deepEqual(normalizeParams({ maxItems: 500, includePinned: false, timeoutMs: 1000 }), {
    maxItems: 200,
    includePinned: false,
    timeoutMs: 3000,
  });
  assert.deepEqual(normalizeParams({ maxItems: 0 }), { maxItems: 1, includePinned: true, timeoutMs: 30000 });
});

test('buildSearchRequest uses DATE ordering and optional non-pinned filter', () => {
  assert.deepEqual(buildSearchRequest({ maxItems: 20, includePinned: true }), {
    page: 1,
    limit: 20,
    orderBy: 'DATE',
  });
  assert.deepEqual(buildSearchRequest({ maxItems: 20, includePinned: false }), {
    page: 1,
    limit: 20,
    orderBy: 'DATE',
    recommendStatus: 'NO_TYPE',
  });
});

test('detailUrlForVin builds canonical detail page URL', () => {
  assert.equal(detailUrlForVin(' LVGDC46A3EG594515 '), 'https://www.china-usedcar.com/en/vehicle/LVGDC46A3EG594515');
  assert.equal(detailUrlForVin(''), '');
});

test('mapSearchResponse normalizes, drops empty VIN and sorts newest first', () => {
  const payload = {
    code: 200,
    data: {
      records: [
        {
          vin: 'OLD1',
          brand: '铃木',
          saleType: '铃木 GRAND VITARA',
          price: 39000,
          exwPrice: 5810,
          createdTime: '2026-12-20 10:00:00',
          status: 'ON_SALE',
          mile: 1200,
          oilType: 'GASOLINE',
          color: '白色',
          recommendStatus: 'YES_TYPE',
        },
        { vin: null, brand: '无 VIN' },
        {
          vin: 'NEW1',
          brand: '福特',
          saleType: '福特 锐际 2020款',
          price: 50000,
          exwPrice: '7449',
          createdTime: '2026-12-22 10:23:45',
          status: 'ON_SALE',
          mile: '30000',
          oilType: 'GASOLINE',
          color: '蓝色',
          recommendStatus: 'NO_TYPE',
        },
      ],
    },
  };
  const items = mapSearchResponse(payload, { maxItems: 10 });
  assert.equal(items.length, 2);
  assert.equal(items[0].vin, 'NEW1');
  assert.equal(items[0].url, 'https://www.china-usedcar.com/en/vehicle/NEW1');
  assert.equal(items[0].price, 50000);
  assert.equal(items[0].exwPrice, 7449);
  assert.equal(items[0].mile, 30000);
  assert.equal(items[1].vin, 'OLD1');
  assert.equal(items[1].recommendStatus, 'YES_TYPE');
  assert.equal('_createdAt' in items[0], false);
});

test('mapSearchResponse returns empty list for malformed payload', () => {
  assert.deepEqual(mapSearchResponse({}), []);
  assert.deepEqual(mapSearchResponse({ data: { records: 'nope' } }), []);
});
