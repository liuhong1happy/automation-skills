import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ParamError,
  SITE,
  buildCarxusResult,
  buildPageUrl,
  countryForLocation,
  inferRelationType,
  isAllowedCarxusHost,
  normalizeParams,
  parseCarxusUrl,
  parseDetailHtml,
  parseListingHtml,
  parsePostedAt,
  parsePriceFields,
  parsePriceText,
  parseVehicleFields,
  toCarxusItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const listingHtml = readFileSync(new URL('./fixtures/listing.html', import.meta.url), 'utf8');
const detailHtml = readFileSync(new URL('./fixtures/detail.html', import.meta.url), 'utf8');

test('identity: id and version match the package', () => {
  assert.equal(id, 'carxus.listing_collect');
  assert.equal(version, '0.1.0');
  assert.equal(SITE.domain, 'www.carxus.com');
  assert.equal(SITE.defaultUrl, 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20');
});

test('allowed hosts cover www.carxus.com and carxus.com', () => {
  for (const host of ['www.carxus.com', 'carxus.com']) assert.equal(isAllowedCarxusHost(host), true, host);
  for (const host of ['www.carxus.com.evil.example', 'jiji.ng', 'carlots.ng']) assert.equal(isAllowedCarxusHost(host), false, host);
});

test('parseCarxusUrl validates host/protocol/credentials and detects detail pages', () => {
  const list = parseCarxusUrl('https://carxus.com/en/Inventory/Search?page=2&pageSize=20');
  assert.equal(list.url, 'https://www.carxus.com/en/Inventory/Search?page=2&pageSize=20');
  assert.equal(list.kind, 'listing');

  const detail = parseCarxusUrl('https://www.carxus.com/en/Inventory/Vehicle/2007-Toyota-Camry-18950151');
  assert.equal(detail.kind, 'detail');
  assert.equal(detail.url, 'https://www.carxus.com/en/Inventory/Vehicle/2007-Toyota-Camry-18950151');

  for (const raw of [
    'https://www.carxus.com.evil.example/en/Inventory/Search',
    'ftp://www.carxus.com/en/Inventory/Search',
    'https://user:pass@www.carxus.com/en/Inventory/Search',
    'https://www.carxus.com:8443/en/Inventory/Search',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseCarxusUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults, country filter and clamps', () => {
  const defaults = normalizeParams({});
  assert.equal(defaults.country, 'all');
  assert.deepEqual(defaults.urls, [{ url: 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20', kind: 'listing' }]);
  assert.equal(defaults.maxItems, 20);
  assert.equal(defaults.maxPages, 1);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 120000);

  const ng = normalizeParams({ country: 'NG' });
  assert.equal(ng.country, 'ng');
  assert.equal(ng.urls[0].url, 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20&country=151');
  const gh = normalizeParams({ country: 'gh' });
  assert.equal(gh.urls[0].url, 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20&country=78');

  const custom = normalizeParams({ country: 'gh', urls: ['https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20&country=151'] });
  assert.equal(custom.urls[0].url, 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20&country=151');

  const p = normalizeParams({ maxItems: 999, maxPages: 999, timeoutMs: 1, headless: false });
  assert.equal(p.maxItems, 200);
  assert.equal(p.maxPages, 50);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(p.headless, false);
  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxPages: 0 }).maxPages, 1);

  assert.throws(() => normalizeParams({ country: 'us' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'https://www.carxus.com/en/Inventory/Search' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
});

test('buildPageUrl sets page and keeps pageSize', () => {
  assert.equal(
    buildPageUrl('https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20', 3),
    'https://www.carxus.com/en/Inventory/Search?page=3&pageSize=20',
  );
  assert.equal(
    buildPageUrl('https://www.carxus.com/en/Inventory/Search?country=151', 2),
    'https://www.carxus.com/en/Inventory/Search?country=151&page=2&pageSize=20',
  );
});

test('price / postedAt / vehicle / relation parsers', () => {
  assert.equal(parsePriceText('2,250 USD', { defaultCurrency: 'USD' }).amount, 2250);
  assert.equal(parsePriceText('2,250 USD').currency, 'USD');
  assert.equal(parsePriceText('₦5,500,000', { defaultCurrency: 'NGN' }).amount, 5500000);
  assert.equal(parsePriceText('Price on request').amount, null);
  const prices = parsePriceFields('<div class="c_Currency_US_DOLLARS c_all_Currency">2,250</div><div class="c_Currency_NAIRA c_all_Currency">448,987</div><div class="c_Currency_GHS c_all_Currency">8,617</div>');
  assert.deepEqual(prices, { USD: 2250, NGN: 448987, GHS: 8617 });

  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  assert.equal(parsePostedAt('12/29/2026', { now }), new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('1 day ago', { now }), new Date(now - 86400000).toISOString());
  assert.equal(parsePostedAt('3 hours ago', { now }), new Date(now - 3 * 3600000).toISOString());
  assert.equal(parsePostedAt('', { now }), null);

  assert.deepEqual(parseVehicleFields('2007 Toyota Camry'), { brand: 'Toyota', model: 'Camry', year: 2007 });
  assert.deepEqual(parseVehicleFields('2012 Mercedes Benz Ml'), { brand: 'Mercedes-Benz', model: 'Ml', year: 2012 });
  assert.deepEqual(parseVehicleFields('2019 Land Rover Range Rover Sport'), { brand: 'Land Rover', model: 'Range Rover Sport', year: 2019 });
  assert.equal(countryForLocation('United States'), 'US');
  assert.equal(countryForLocation('Nigeria'), 'NG');
  assert.equal(countryForLocation('Ghana'), 'GH');
  assert.equal(countryForLocation(''), null);
  assert.equal(inferRelationType('2007 Toyota Camry').relationType, 'sell');
  assert.equal(inferRelationType('Looking for Toyota Camry').relationType, 'buy');
  assert.equal(inferRelationType('Wholesale bulk cars').relationType, 'procurement');
});

test('parseListingHtml extracts cards from fixture', () => {
  const snapshot = parseListingHtml(listingHtml);
  assert.equal(snapshot.blocked, false);
  assert.equal(snapshot.emptyHint, false);
  assert.equal(snapshot.hasListingDom, true);
  assert.equal(snapshot.totalCount, 21270);
  assert.equal(snapshot.cards.length, 3);
  const [first, second] = snapshot.cards;
  assert.equal(first.url, 'https://www.carxus.com/en/Inventory/Vehicle/2007-Toyota-Camry-18950151');
  assert.equal(first.vehicleId, '18950151');
  assert.equal(first.title, '2007 Toyota Camry');
  assert.equal(first.location, 'United States');
  assert.equal(first.mileage, '220,732 mi.');
  assert.equal(first.dealerSlug, 'AUCTIONEXPORT-162');
  assert.equal(first.priceUsd, 2250);
  assert.equal(first.priceNgn, 448987);
  assert.equal(first.priceGhs, 8617);
  assert.equal(second.title, '2026 Toyota Tundra');
});

test('toCarxusItem maps unified fields and picks price by location currency', () => {
  const snapshot = parseListingHtml(listingHtml);
  const item = toCarxusItem(snapshot.cards[0], SITE);
  assert.equal(item.site, 'carxus');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.countryCode, 'US');
  assert.equal(item.language, 'en');
  assert.equal(item.title, '2007 Toyota Camry');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Camry');
  assert.equal(item.year, 2007);
  assert.equal(item.price, 2250);
  assert.equal(item.currency, 'USD');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.raw.vehicleId, '18950151');
  assert.equal(item.raw.priceNgn, 448987);

  const ngItem = toCarxusItem({ ...snapshot.cards[0], location: 'Nigeria' }, SITE);
  assert.equal(ngItem.countryCode, 'NG');
  assert.equal(ngItem.price, 448987);
  assert.equal(ngItem.currency, 'NGN');
  const ghItem = toCarxusItem({ ...snapshot.cards[0], location: 'Ghana' }, SITE);
  assert.equal(ghItem.countryCode, 'GH');
  assert.equal(ghItem.price, 8617);
  assert.equal(ghItem.currency, 'GHS');

  const offsite = toCarxusItem({ ...snapshot.cards[0], url: 'https://evil.example/en/Inventory/Vehicle/x-1' }, SITE);
  assert.equal(offsite.url, null);
  const noPrice = toCarxusItem({ ...snapshot.cards[0], priceUsd: null, priceNgn: null, priceGhs: null, priceText: null }, SITE);
  assert.equal(noPrice.price, null);
  assert.equal(noPrice.currency, null);
});

test('parseDetailHtml extracts detail page fields', () => {
  const detail = parseDetailHtml(detailHtml, {
    url: 'https://www.carxus.com/en/Inventory/Vehicle/2007-Toyota-Camry-18950151',
  });
  assert.equal(detail.blocked, false);
  assert.equal(detail.hasDetailDom, true);
  const card = detail.card;
  assert.equal(card.title, '2007 Toyota Camry');
  assert.equal(card.location, 'United States');
  assert.equal(card.mileage, '220732mi');
  assert.equal(card.bodyType, 'Sedan');
  assert.equal(card.transmission, 'Automatic');
  assert.equal(card.fuel, 'Petrol');
  assert.equal(card.engine, '2.4L 4-Cylinder GAS');
  assert.equal(card.color, 'GOLD');
  assert.equal(card.priceUsd, 2250);

  const item = toCarxusItem(card, SITE);
  assert.equal(item.price, 2250);
  assert.equal(item.currency, 'USD');
  assert.equal(item.countryCode, 'US');
  assert.equal(item.raw.detailFetched, true);
  assert.equal(item.raw.fuel, 'Petrol');
});

test('blocked / empty / garbage pages are detected', () => {
  const blocked = parseListingHtml('<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>');
  assert.equal(blocked.blocked, true);
  const empty = parseListingHtml('<html><body><div id="id_FoundVehiclesList"><p>No vehicles found</p></div></body></html>');
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.emptyHint, true);
  const garbage = parseListingHtml('<html><body><p>hello</p></body></html>');
  assert.equal(garbage.cards.length, 0);
  assert.equal(garbage.hasListingDom, false);
  assert.equal(garbage.emptyHint, false);
});

test('buildCarxusResult shapes output', () => {
  const snapshot = parseListingHtml(listingHtml);
  const item = toCarxusItem(snapshot.cards[0], SITE);
  const result = buildCarxusResult({ items: [item], urls: ['https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20'], totalCount: 21270 });
  assert.equal(result.site, 'carxus');
  assert.equal(result.count, 1);
  assert.equal(result.totalCount, 21270);
  assert.equal(result.url, 'https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20');
  const empty = buildCarxusResult({ items: [] });
  assert.equal(empty.count, 0);
  assert.equal(empty.totalCount, null);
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
        params: { urls: ['https://evil.example/en/Inventory/Search'] },
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, log() {}, progress() {} },
      }),
      (error) => error.code === 'url_not_allowed',
    );
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('execute paginates page=N and handles empty/error pages', async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  try {
    globalThis.fetch = async (url) => {
      requested.push(String(url));
      if (String(url).includes('page=2')) {
        return new Response('<html><body><div id="id_FoundVehiclesList"></div><p>No vehicles found</p></body></html>', { status: 200 });
      }
      return new Response(listingHtml, { status: 200 });
    };
    const out = await execute({
      params: { country: 'ng', maxItems: 4, maxPages: 3 },
      ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
    });
    assert.equal(out.site, 'carxus');
    assert.equal(out.count, 3);
    assert.equal(out.totalCount, 21270);
    assert.equal(requested.length, 2);
    assert.match(requested[0], /country=151/);
    assert.match(requested[1], /page=2/);
    assert.match(requested[1], /pageSize=20/);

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
