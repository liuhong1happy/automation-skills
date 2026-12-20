import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_ITEMS_DEFAULT,
  MAX_PAGES_DEFAULT,
  ParamError,
  buildBoardResult,
  extractPrice,
  inferRelationType,
  mergeTopics,
  normalizeParams,
  parseBoardUrl,
  parsePriceText,
  parsePostedAt,
  parseVehicleFields,
  pickNextPageUrl,
  toForumItem,
  topicKey,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const BOARD = 'https://www.nairaland.com/autos';

test('identity: id and version match the package', () => {
  assert.equal(id, 'nairaland.board_collect');
  assert.equal(version, '0.1.0');
});

test('parseBoardUrl accepts board and search pages on nairaland.com hosts', () => {
  assert.equal(parseBoardUrl(BOARD).hostname, 'www.nairaland.com');
  assert.equal(parseBoardUrl('https://www.nairaland.com/autos/2').pathname, '/autos/2');
  assert.equal(parseBoardUrl('https://nairaland.com/search?q=toyota&p=2').hostname, 'nairaland.com');
  assert.match(parseBoardUrl('http://www.nairaland.com/').url, /^http:\/\/www\.nairaland\.com\//);
});

test('parseBoardUrl rejects foreign hosts, threads and non-http urls', () => {
  for (const raw of [
    'https://evil.com/autos',
    'https://www.nairaland.com.evil.com/autos',
    'https://m.nairaland.com/autos',
    'https://www.nairaland.com/8784892/2022-toyota-rav4',
    'https://www.nairaland.com/8784892/slug/2',
    'ftp://www.nairaland.com/autos',
    'https://user:pass@www.nairaland.com/autos',
    'https://www.nairaland.com:8443/autos',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseBoardUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults and clamps', () => {
  const defaults = normalizeParams({ url: BOARD });
  assert.equal(defaults.url, BOARD);
  assert.deepEqual(defaults.urls, [BOARD]);
  assert.equal(defaults.maxPages, MAX_PAGES_DEFAULT);
  assert.equal(defaults.maxItems, MAX_ITEMS_DEFAULT);
  assert.equal(defaults.headless, false);
  assert.equal(defaults.timeoutMs, 180000);
  assert.equal(defaults.accountRef, 'nairaland-main');

  assert.equal(normalizeParams({ url: BOARD, maxPages: 0 }).maxPages, 1);
  assert.equal(normalizeParams({ url: BOARD, maxPages: 99 }).maxPages, 10);
  assert.equal(normalizeParams({ url: BOARD, maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ url: BOARD, maxItems: 500 }).maxItems, 100);
  assert.equal(normalizeParams({ url: BOARD, maxItems: '12' }).maxItems, 12);
  assert.equal(normalizeParams({ url: BOARD, timeoutMs: 1000 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ url: BOARD, timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ url: BOARD, headless: true }).headless, true);
});

test('normalizeParams supports urls[] and validates inputs', () => {
  const parsed = normalizeParams({ urls: [BOARD, 'https://www.nairaland.com/cars', BOARD] });
  assert.equal(parsed.url, BOARD);
  assert.deepEqual(parsed.urls, [BOARD, 'https://www.nairaland.com/cars']);

  assert.throws(() => normalizeParams({}), (error) => error.code === 'url_not_allowed');
  assert.throws(() => normalizeParams({ url: BOARD, headless: 'no' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ url: BOARD, profileDir: 'rel/path' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: ['https://evil.example/autos'] }), (error) => error.code === 'url_not_allowed');
  const many = Array.from({ length: 21 }, (_, i) => `https://www.nairaland.com/autos/${i + 1}`);
  assert.throws(() => normalizeParams({ urls: many }), (error) => error.code === 'invalid_params');
});

test('parseVehicleFields extracts brand/model/year heuristically', () => {
  assert.deepEqual(parseVehicleFields('2015 Toyota Highlander for sale'), {
    brand: 'Toyota',
    model: 'Highlander',
    year: 2015,
  });
  assert.deepEqual(parseVehicleFields('Neat Honda Accord 2012'), {
    brand: 'Honda',
    model: 'Accord',
    year: 2012,
  });
  assert.deepEqual(parseVehicleFields('Mercedes Benz C300 4MATIC 2018'), {
    brand: 'Mercedes-Benz',
    model: 'C300 4MATIC',
    year: 2018,
  });
  assert.deepEqual(parseVehicleFields('random post about cars'), {
    brand: null,
    model: null,
    year: null,
  });
});

test('relation inference: sell default, buy, procurement', () => {
  assert.equal(inferRelationType('2015 Toyota Camry for sale').relationType, 'sell');
  assert.equal(inferRelationType('Wanted: Toyota RAV4 2016').relationType, 'buy');
  assert.equal(inferRelationType('Looking for a clean Honda CR-V').relationType, 'buy');
  assert.equal(inferRelationType('I need a Toyota Corolla urgently').relationType, 'buy');
  assert.equal(inferRelationType('Request: Lexus RX350').relationType, 'buy');
  assert.equal(inferRelationType('Need 20 units Toyota Highlander, wholesale supply').relationType, 'procurement');
  assert.equal(inferRelationType('Bulk purchase of Toyota Camry, import request').relationType, 'procurement');
});

test('price parsing supports NGN and other currencies', () => {
  assert.deepEqual(parsePriceText('₦1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('NGN 5.5m'), { amount: 5500000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('GMD 1,637,000', { defaultCurrency: 'GMD' }), { amount: 1637000, currency: 'GMD' });
  assert.deepEqual(parsePriceText('1.200.000 FCFA', { defaultCurrency: 'XAF' }), { amount: 1200000, currency: 'XAF' });
  assert.deepEqual(parsePriceText('$6,800', { defaultCurrency: 'USD' }), { amount: 6800, currency: 'USD' });
  assert.deepEqual(extractPrice('Toyota Camry 2015 for sale, price 5.5m', { defaultCurrency: 'NGN' }), { amount: 5500000, currency: 'NGN' });
  assert.deepEqual(extractPrice('Clean 2016 Toyota Corolla', { defaultCurrency: 'NGN' }), { amount: null, currency: null });
  assert.deepEqual(extractPrice('Selling at ₦4,200,000', { defaultCurrency: 'NGN' }), { amount: 4200000, currency: 'NGN' });
});

test('parsePostedAt parses Nairaland-style dates and relative text', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  assert.equal(parsePostedAt('Today 10:00 AM', { now }), new Date(Date.UTC(2026, 11, 20, 10, 0, 0)).toISOString());
  assert.equal(parsePostedAt('Yesterday', { now }), new Date(now - 86400000).toISOString());
  assert.equal(parsePostedAt('Jan 02, 2026', { now }), new Date(Date.UTC(2026, 0, 2, 12, 0, 0)).toISOString());
  assert.equal(
    parsePostedAt('10:30am On Jan 02, 2020', { now }),
    new Date(Date.UTC(2020, 0, 2, 12, 0, 0)).toISOString(),
  );
  assert.equal(parsePostedAt('45 mins ago', { now }), new Date(now - 45 * 60000).toISOString());
  assert.equal(parsePostedAt('unknown time', { now }), null);
});

test('pickNextPageUrl chooses next rel/label or page+1 on same board', () => {
  assert.equal(
    pickNextPageUrl(BOARD, [{ href: '/autos/2', text: 'Next' }]),
    'https://www.nairaland.com/autos/2',
  );
  assert.equal(
    pickNextPageUrl('https://www.nairaland.com/autos/2', [
      { href: '/autos', text: '1' },
      { href: '/autos/3', text: '3' },
    ]),
    'https://www.nairaland.com/autos/3',
  );
  assert.equal(
    pickNextPageUrl('https://www.nairaland.com/autos/2', [{ href: '/autos/3', text: '3' }], ['https://www.nairaland.com/autos/3']),
    null,
  );
  // 其他版块的页码不跟。
  assert.equal(
    pickNextPageUrl(BOARD, [{ href: '/cars/2', text: '2' }]),
    null,
  );
  // 外部主机不跟。
  assert.equal(
    pickNextPageUrl(BOARD, [{ href: 'https://evil.example/autos/2', text: 'Next' }]),
    null,
  );
  // 搜索页用 p / page 参数。
  assert.equal(
    pickNextPageUrl('https://www.nairaland.com/search?q=toyota&p=2', [
      { href: '/search?q=toyota&p=3', text: '3' },
    ]),
    'https://www.nairaland.com/search?q=toyota&p=3',
  );
});

test('mergeTopics dedupes by URL and caps maxItems', () => {
  const topics = [];
  const seen = new Set();
  const added1 = mergeTopics(topics, seen, [
    { url: 'https://www.nairaland.com/10001/toyota-camry', title: 'Toyota Camry for sale', author: 'Ada', postedAt: 'Today', replies: 3 },
    { url: 'https://nairaland.com/10001/toyota-camry', title: 'duplicate', author: 'X' },
    { url: 'https://www.nairaland.com/10002/wanted-rav4', title: 'Wanted RAV4', author: 'Bola', replies: '5' },
  ], 10);
  assert.equal(added1, 2);
  assert.equal(topics.length, 2);
  assert.equal(topics[1].replies, 5);
  const added2 = mergeTopics(topics, seen, [
    { url: 'https://www.nairaland.com/10003/lexus', title: 'Lexus for sale' },
    { url: 'https://www.nairaland.com/10004/honda', title: 'Honda for sale' },
  ], 3);
  assert.equal(added2, 1);
  assert.equal(topics.length, 3);
  assert.equal(topicKey('https://nairaland.com/10001/toyota-camry/'), 'https://www.nairaland.com/10001/toyota-camry');
});

test('toForumItem maps unified fields', () => {
  const item = toForumItem({
    url: 'https://www.nairaland.com/10001/2015-toyota-highlander',
    title: '2015 Toyota Highlander for sale',
    author: 'Ada Motors',
    authorUrl: 'https://www.nairaland.com/adamotors',
    postedAt: 'Today 10:00 AM',
    replies: 4,
    snippet: 'Price ₦12,500,000, clean used car',
  });
  assert.equal(item.site, 'nairaland');
  assert.equal(item.sourceType, 'forum_post');
  assert.equal(item.url, 'https://www.nairaland.com/10001/2015-toyota-highlander');
  assert.equal(item.authorName, 'Ada Motors');
  assert.equal(item.authorUrl, 'https://www.nairaland.com/adamotors');
  assert.equal(item.countryCode, 'NG');
  assert.equal(item.language, 'en');
  assert.match(item.text, /2015 Toyota Highlander for sale/);
  assert.equal(item.title, '2015 Toyota Highlander for sale');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Highlander');
  assert.equal(item.year, 2015);
  assert.equal(item.price, 12500000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.ok(item.confidence > 0 && item.confidence <= 1);
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.raw.replies, 4);

  const wanted = toForumItem({
    url: 'https://www.nairaland.com/10002/wanted-rav4',
    title: 'Wanted: 2018 Toyota RAV4',
    snippet: 'Looking for clean RAV4, budget 10m',
  });
  assert.equal(wanted.relationType, 'buy');
  assert.equal(wanted.year, 2018);
  assert.equal(wanted.brand, 'Toyota');

  const offsite = toForumItem({ url: 'https://evil.example/1/x', title: 'Toyota Camry' });
  assert.equal(offsite.url, null);
});

test('buildBoardResult returns fixed shape and count 0', () => {
  const result = buildBoardResult({
    boardUrl: BOARD,
    urls: [BOARD],
    topics: [{ url: 'https://www.nairaland.com/10001/a', title: 'Toyota Camry for sale' }],
    pagesFetched: 2,
  });
  assert.deepEqual(Object.keys(result), ['site', 'boardUrl', 'urls', 'items', 'count', 'pagesFetched']);
  assert.equal(result.site, 'nairaland.com');
  assert.equal(result.boardUrl, BOARD);
  assert.equal(result.count, 1);
  assert.equal(result.pagesFetched, 2);
  assert.equal(result.items[0].site, 'nairaland');

  const empty = buildBoardResult({ boardUrl: BOARD, topics: [], pagesFetched: 1 });
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
});

test('execute rejects a foreign url before launching Chrome', async () => {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  let launched = false;
  const sdk = {
    SkillError,
    AbortError: class AbortError extends Error {},
    assertPublicHttpUrl: async () => {},
    ensureProfileDir: () => '/tmp/profile',
    launchChrome: async () => {
      launched = true;
      throw new Error('must not launch');
    },
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
  };
  await assert.rejects(
    execute({
      params: { url: 'https://evil.example/autos' },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.equal(launched, false);
});
