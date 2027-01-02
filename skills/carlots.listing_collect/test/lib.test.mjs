import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ParamError,
  SITE,
  buildCarlotsResult,
  buildPageUrl,
  detectCondition,
  inferRelationType,
  isAllowedCarlotsHost,
  mapConditionText,
  normalizeParams,
  parseCarlotsUrl,
  parseDetailHtml,
  parseListingHtml,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  toCarlotsItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const listingHtml = readFileSync(new URL('./fixtures/listing.html', import.meta.url), 'utf8');
const jsonLdOnlyHtml = readFileSync(new URL('./fixtures/jsonld_only.html', import.meta.url), 'utf8');
const detailHtml = readFileSync(new URL('./fixtures/detail.html', import.meta.url), 'utf8');

test('identity: id and version match the package', () => {
  assert.equal(id, 'carlots.listing_collect');
  assert.equal(version, '0.1.2');
  assert.equal(SITE.domain, 'carlots.ng');
  assert.equal(SITE.currency, 'NGN');
  assert.equal(SITE.countryCode, 'NG');
  assert.equal(SITE.defaultUrl, 'https://carlots.ng/cars');
});

test('allowed hosts cover carlots.ng and merged carmart.ng', () => {
  for (const host of ['carlots.ng', 'www.carlots.ng', 'carmart.ng', 'www.carmart.ng']) {
    assert.equal(isAllowedCarlotsHost(host), true, host);
  }
  for (const host of ['carlots.ng.evil.example', 'jiji.ng', 'evil.example']) {
    assert.equal(isAllowedCarlotsHost(host), false, host);
  }
});

test('parseCarlotsUrl validates host/protocol/credentials and canonicalizes carmart.ng', () => {
  const list = parseCarlotsUrl('https://www.carlots.ng/cars?page=2');
  assert.equal(list.url, 'https://carlots.ng/cars?page=2');
  assert.equal(list.kind, 'listing');

  const merged = parseCarlotsUrl('https://carmart.ng/cars/foreign-used-toyota-corolla-2005_i20070');
  assert.equal(merged.url, 'https://carlots.ng/cars/foreign-used-toyota-corolla-2005_i20070');
  assert.equal(merged.kind, 'detail');

  const detail = parseCarlotsUrl('https://carlots.ng/cars/foreign-used-toyota-corolla-2012-in-apapa-lagos-nigeria_i20068');
  assert.equal(detail.kind, 'detail');

  for (const raw of [
    'https://carlots.ng.evil.example/cars',
    'https://carmart.ng.evil.example/cars',
    'ftp://carlots.ng/cars',
    'https://user:pass@carlots.ng/cars',
    'https://carlots.ng:8443/cars',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseCarlotsUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults and clamps', () => {
  const defaults = normalizeParams({});
  assert.deepEqual(defaults.urls, [{ url: 'https://carlots.ng/cars', kind: 'listing' }]);
  assert.equal(defaults.maxItems, 20);
  assert.equal(defaults.maxPages, 1);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 120000);

  const p = normalizeParams({ maxItems: 999, maxPages: 99, timeoutMs: 1, headless: false });
  assert.equal(p.maxItems, 200);
  assert.equal(p.maxPages, 20);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(p.headless, false);
  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxPages: 0 }).maxPages, 1);

  const urls = normalizeParams({ urls: ['https://carlots.ng/cars', 'https://carlots.ng/cars', 'https://carmart.ng/cars/toyota-for-sale'] });
  assert.equal(urls.urls.length, 2);
  assert.equal(urls.urls[1].url, 'https://carlots.ng/cars/toyota-for-sale');

  assert.throws(() => normalizeParams({ urls: 'https://carlots.ng/cars' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ urls: Array.from({ length: 21 }, (_, i) => `https://carlots.ng/cars/${i + 2}`) }),
    (error) => error.code === 'invalid_params',
  );
});

test('buildPageUrl follows /cars/N pagination and falls back to ?page=', () => {
  assert.equal(buildPageUrl('https://carlots.ng/cars', 1), 'https://carlots.ng/cars');
  assert.equal(buildPageUrl('https://carlots.ng/cars', 2), 'https://carlots.ng/cars/2');
  assert.equal(buildPageUrl('https://carlots.ng/cars', 12), 'https://carlots.ng/cars/12');
  assert.equal(buildPageUrl('https://carlots.ng/cars/5', 6), 'https://carlots.ng/cars/6');
  assert.equal(buildPageUrl('https://carlots.ng/cars/toyota-for-sale?sort=1', 3), 'https://carlots.ng/cars/toyota-for-sale?sort=1&page=3');
});

test('price / postedAt / vehicle / condition / relation parsers', () => {
  assert.deepEqual(parsePriceText('₦1,800,000.00', { defaultCurrency: 'NGN' }), { amount: 1800000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('₦2,800,000', { defaultCurrency: 'NGN' }), { amount: 2800000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('NGN 31,000,000', { defaultCurrency: 'NGN' }), { amount: 31000000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('₦\n5,500,000', { defaultCurrency: 'NGN' }), { amount: 5500000, currency: 'NGN' });
  assert.deepEqual(parsePriceText('Price on request', { defaultCurrency: 'NGN' }), { amount: null, currency: null });

  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  assert.equal(parsePostedAt('just now', { now }), new Date(now).toISOString());
  assert.equal(parsePostedAt('16 hours, 50 minutes ago', { now }), new Date(now - 16 * 3600000 - 50 * 60000).toISOString());
  assert.equal(parsePostedAt('3 days, 3 hours ago', { now }), new Date(now - 3 * 86400000 - 3 * 3600000).toISOString());
  assert.equal(parsePostedAt('2 hours ago', { now }), new Date(now - 2 * 3600000).toISOString());
  assert.equal(parsePostedAt('yesterday', { now }), new Date(now - 86400000).toISOString());
  assert.equal(parsePostedAt('14 Dec 2026', { now }), new Date(Date.UTC(2026, 11, 14, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('', { now }), null);

  assert.deepEqual(parseVehicleFields('Foreign Used Toyota Corolla 2012 Silver for sale in Apapa, Lagos'), { brand: 'Toyota', model: 'Corolla', year: 2012 });
  assert.equal(mapConditionText('Tokunbo'), 'used');
  assert.equal(mapConditionText('Nigerian Used'), 'used');
  assert.equal(mapConditionText('Brand New'), 'new');
  assert.equal(detectCondition('Foreign Used Toyota Corolla 2012'), 'used');
  assert.equal(inferRelationType('Toyota Corolla 2012 for sale').relationType, 'sell');
  assert.equal(inferRelationType('Wanted Toyota Corolla').relationType, 'buy');
  // "Used" alone must not be confused by stop words; relation stays sell.
  assert.equal(inferRelationType('Foreign Used Toyota Corolla 2012').relationType, 'sell');
});

test('parseListingHtml extracts SSR cards and enriches with JSON-LD', () => {
  const snapshot = parseListingHtml(listingHtml);
  assert.equal(snapshot.blocked, false);
  assert.equal(snapshot.emptyHint, false);
  assert.equal(snapshot.hasListingDom, true);
  assert.equal(snapshot.cards.length, 3);
  assert.equal(snapshot.jsonLdCount, 3);
  const [first] = snapshot.cards;
  assert.equal(first.url, 'https://carlots.ng/cars/foreign-used-toyota-corolla-2005-in-abuja-abuja-nigeria_i20070');
  assert.equal(first.adId, '20070');
  assert.equal(first.title, 'Foreign Used Toyota Corolla 2005 Red for sale in Abuja');
  assert.equal(first.brandCat, 'Toyota');
  assert.equal(first.priceText, '₦1,800,000.00');
  assert.equal(first.conditionText, 'Tokunbo');
  assert.equal(first.postedAtText, '16 hours, 50 minutes ago');
  assert.equal(first.locationText, 'Abuja');
});

test('parseListingHtml falls back to JSON-LD ItemList when cards are absent', () => {
  const snapshot = parseListingHtml(jsonLdOnlyHtml);
  assert.equal(snapshot.hasListingDom, false);
  assert.equal(snapshot.jsonLdCount, 3);
  assert.equal(snapshot.cards.length, 3);
  const [first] = snapshot.cards;
  assert.equal(first.source, 'jsonld');
  assert.equal(first.url, 'https://carlots.ng/cars/foreign-used-toyota-corolla-2005-in-abuja-abuja-nigeria_i20070');
  assert.equal(first.priceAmount, 1800000);
  assert.equal(first.priceCurrency, 'NGN');
  const item = toCarlotsItem(first, SITE);
  assert.equal(item.price, 1800000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Corolla');
  assert.equal(item.year, 2005);
  assert.equal(item.countryCode, 'NG');
  assert.equal(item.language, 'en');
});

test('toCarlotsItem maps unified fields', () => {
  const snapshot = parseListingHtml(listingHtml);
  const item = toCarlotsItem(snapshot.cards[0], SITE);
  assert.equal(item.site, 'carlots');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.title, 'Foreign Used Toyota Corolla 2005 Red for sale in Abuja');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Corolla');
  assert.equal(item.year, 2005);
  assert.equal(item.price, 1800000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.authorName, null);
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.raw.adId, '20070');
  assert.equal(item.raw.locationText, 'Abuja');
  assert.ok(item.postedAt);

  const offsite = toCarlotsItem({ ...snapshot.cards[0], url: 'https://evil.example/cars/x_i1' }, SITE);
  assert.equal(offsite.url, null);
  const noPrice = toCarlotsItem({ ...snapshot.cards[0], priceText: 'Price on request', priceAmount: null, priceCurrency: null }, SITE);
  assert.equal(noPrice.price, null);
  assert.equal(noPrice.currency, null);
});

test('parseDetailHtml extracts JSON-LD Vehicle + DOM specs', () => {
  const detail = parseDetailHtml(detailHtml, {
    url: 'https://carlots.ng/cars/foreign-used-toyota-corolla-2012-in-apapa-lagos-nigeria_i20068',
  });
  assert.equal(detail.blocked, false);
  assert.equal(detail.hasDetailDom, true);
  const card = detail.card;
  assert.equal(card.title, 'Toyota Corolla 2012');
  assert.equal(card.brand, 'Toyota');
  assert.equal(card.model, 'Corolla');
  assert.equal(card.year, 2012);
  assert.equal(card.priceAmount, 2800000);
  assert.equal(card.priceCurrency, 'NGN');
  assert.equal(card.conditionText, 'used');
  assert.equal(card.mileage, '21000');
  assert.equal(card.transmission, 'Automatic');
  assert.equal(card.fuel, 'Petrol');
  assert.match(card.description, /perfect condition/);

  const item = toCarlotsItem(card, SITE);
  assert.equal(item.price, 2800000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.condition, 'used');
  assert.equal(item.raw.detailFetched, true);
  assert.equal(item.raw.mileage, '21000');
  assert.match(item.text, /perfect condition/);
});

test('blocked / empty / garbage pages are detected', () => {
  const blocked = parseListingHtml('<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>');
  assert.equal(blocked.blocked, true);
  const empty = parseListingHtml('<html><body><ul class="listings"></ul><p>No cars found</p></body></html>');
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.emptyHint, true);
  const garbage = parseListingHtml('<html><body><p>hello</p></body></html>');
  assert.equal(garbage.cards.length, 0);
  assert.equal(garbage.hasListingDom, false);
  assert.equal(garbage.emptyHint, false);
});

test('buildCarlotsResult shapes output', () => {
  const snapshot = parseListingHtml(listingHtml);
  const item = toCarlotsItem(snapshot.cards[0], SITE);
  const result = buildCarlotsResult({ items: [item], urls: ['https://carlots.ng/cars'] });
  assert.equal(result.site, 'carlots');
  assert.equal(result.count, 1);
  assert.equal(result.url, 'https://carlots.ng/cars');
  assert.deepEqual(result.urls, ['https://carlots.ng/cars']);
  const empty = buildCarlotsResult({ items: [] });
  assert.equal(empty.count, 0);
  assert.equal(empty.url, 'https://carlots.ng/cars');
});

function makeSdk() {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  class AbortError extends Error {}
  return {
    SkillError,
    AbortError,
    assertPublicHttpUrl: async () => {},
    abortable: (promise) => promise,
  };
}

test('execute rejects disallowed urls before any fetch', async () => {
  let fetched = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetched = true;
    throw new Error('must not fetch');
  };
  try {
    await assert.rejects(
      execute({
        params: { urls: ['https://evil.example/cars'] },
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, log() {}, progress() {} },
      }),
      (error) => error.code === 'url_not_allowed',
    );
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('execute paginates via /cars/N and handles errors', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  try {
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      if (String(url).endsWith('/cars/2')) {
        return new Response('<html><body><ul class="listings"></ul><p>No cars found</p></body></html>', { status: 200 });
      }
      return new Response(listingHtml, { status: 200 });
    };
    const out = await execute({
      params: { maxItems: 4, maxPages: 3 },
      ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
    });
    assert.equal(out.site, 'carlots');
    assert.equal(out.count, 3);
    assert.deepEqual(requested, ['https://carlots.ng/cars', 'https://carlots.ng/cars/2']);
    assert.equal(out.urls.length, 2);

    globalThis.fetch = async () => new Response('<html><body><p>changed layout</p></body></html>', { status: 200 });
    await assert.rejects(
      execute({
        params: {},
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
      }),
      (error) => error.code === 'selector_timeout',
    );

    globalThis.fetch = async () => new Response('', { status: 403 });
    await assert.rejects(
      execute({
        params: {},
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
      }),
      (error) => error.code === 'need_human',
    );

    globalThis.fetch = async () => new Response('', { status: 429 });
    await assert.rejects(
      execute({
        params: {},
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
      }),
      (error) => error.code === 'rate_limited',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
