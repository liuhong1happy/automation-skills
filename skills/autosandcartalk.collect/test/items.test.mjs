import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAutosMarketItems,
  buildCollectResult,
  inferMarketRelation,
  parseMarketPriceText,
  parseMarketVehicleFields,
} from '../src/skill.mjs';

test('buildCollectResult keeps its original shape (existing contract)', () => {
  const result = buildCollectResult('https://www.autosandcartalk.com/forums/toyota.16/', []);
  assert.deepEqual(Object.keys(result), ['site', 'boardUrl', 'posts', 'count']);
  assert.equal(result.count, 0);
});

test('buildAutosMarketItems maps forum posts to unified items[]', () => {
  const items = buildAutosMarketItems([
    {
      url: 'https://www.autosandcartalk.com/threads/toyota-camry-2015.123/',
      title: '2015 Toyota Camry for sale',
      author: 'Ada Motors',
      postedAt: '2026-12-01T10:00:00Z',
      excerpt: 'Price ₦5,500,000, clean used car in Lagos',
    },
    {
      url: 'https://www.autosandcartalk.com/threads/wanted-rav4.124/',
      title: 'Wanted: Toyota RAV4 2018',
      author: 'Bola',
      postedAt: '2026-12-02T10:00:00Z',
      excerpt: 'Looking for clean RAV4, budget 10m',
    },
    {
      url: 'https://www.autosandcartalk.com/threads/bulk-hilux.125/',
      title: 'Need 20 units Toyota Hilux, wholesale supply',
      author: 'Fleet Co',
      postedAt: '2026-12-03T10:00:00Z',
      excerpt: null,
    },
  ]);

  assert.equal(items.length, 3);
  const sell = items[0];
  assert.equal(sell.site, 'autosandcartalk');
  assert.equal(sell.sourceType, 'forum_post');
  assert.equal(sell.url, 'https://www.autosandcartalk.com/threads/toyota-camry-2015.123/');
  assert.equal(sell.postedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(sell.authorName, 'Ada Motors');
  assert.equal(sell.authorUrl, null);
  assert.equal(sell.countryCode, 'NG');
  assert.equal(sell.language, 'en');
  assert.match(sell.text, /2015 Toyota Camry for sale/);
  assert.match(sell.text, /Price ₦5,500,000/);
  assert.equal(sell.title, '2015 Toyota Camry for sale');
  assert.equal(sell.brand, 'Toyota');
  assert.equal(sell.model, 'Camry');
  assert.equal(sell.year, 2015);
  assert.equal(sell.price, 5500000);
  assert.equal(sell.currency, 'NGN');
  assert.equal(sell.condition, 'used');
  assert.equal(sell.relationType, 'sell');
  assert.ok(sell.confidence > 0 && sell.confidence <= 1);
  assert.equal(sell.evidenceUrl, sell.url);
  assert.equal(sell.raw.author, 'Ada Motors');

  assert.equal(items[1].relationType, 'buy');
  assert.equal(items[1].brand, 'Toyota');
  assert.equal(items[1].model, 'RAV4');
  assert.equal(items[1].year, 2018);
  assert.equal(items[2].relationType, 'procurement');
});

test('helper parsers: vehicle fields, prices, relation', () => {
  assert.deepEqual(parseMarketVehicleFields('2022 Honda Accord'), { brand: 'Honda', model: 'Accord', year: 2022 });
  assert.deepEqual(parseMarketPriceText('NGN 5.5m'), { amount: 5500000, currency: 'NGN' });
  assert.equal(inferMarketRelation('Toyota Corolla for sale').relationType, 'sell');
  assert.equal(inferMarketRelation('Looking for Toyota Corolla').relationType, 'buy');
  assert.equal(inferMarketRelation('We need a supplier of 50 units, bulk').relationType, 'procurement');
});
