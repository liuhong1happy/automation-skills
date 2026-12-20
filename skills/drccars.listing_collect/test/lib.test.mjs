import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  DEFAULT_URL,
  ParamError,
  buildDrccarsResult,
  fromDomCard,
  inferRelationType,
  isAllowedDrccarsHost,
  matchRateLimit,
  mergeDetailIntoCard,
  normalizeJsonCar,
  normalizeParams,
  parseDrccarsUrl,
  parsePriceText,
  parseVehicleFields,
  toDrccarsItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

test('identity: id and version match the package', () => {
  assert.equal(id, 'drccars.listing_collect');
  assert.equal(version, '0.1.0');
});

test('parseDrccarsUrl allows only drccars.com hosts', () => {
  assert.equal(parseDrccarsUrl('https://www.drccars.com/cars').hostname, 'www.drccars.com');
  assert.equal(parseDrccarsUrl('https://drccars.com/cars?page=2').pathname, '/cars');
  assert.deepEqual([...ALLOWED_HOSTS], ['drccars.com', 'www.drccars.com']);
  assert.equal(isAllowedDrccarsHost('WWW.DRCCARS.COM'), true);
  for (const raw of [
    'https://evil.example/cars',
    'https://www.drccars.com.evil.example/cars',
    'https://m.drccars.com/cars',
    'ftp://www.drccars.com/cars',
    'https://user:pass@www.drccars.com/cars',
    'https://www.drccars.com:8443/cars',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseDrccarsUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults and clamps', () => {
  const defaults = normalizeParams({});
  assert.equal(defaults.url, DEFAULT_URL);
  assert.equal(defaults.maxItems, 20);
  assert.equal(defaults.includeDetails, false);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 180000);
  assert.equal(defaults.accountRef, 'drccars-main');

  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxItems: 500 }).maxItems, 100);
  assert.equal(normalizeParams({ maxItems: '30' }).maxItems, 30);
  assert.equal(normalizeParams({ timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ includeDetails: true }).includeDetails, true);
  assert.equal(normalizeParams({ headless: false }).headless, false);

  assert.throws(
    () => normalizeParams({ url: 'https://evil.example/cars' }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.throws(
    () => normalizeParams({ includeDetails: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ headless: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
});

test('normalizeJsonCar maps Supabase/Next car JSON', () => {
  const card = normalizeJsonCar({
    id: '8dbbc30c-1b25-4cfc-a5eb-e7c33cd5a53a',
    title: 'Toyota prado',
    price: 15000,
    make: 'Toyota',
    model: 'TX',
    year: 2009,
    type: 'Pick up',
    province: 'Goma',
    city: null,
    currency: 'USD',
    condition: 'used',
    mileage: 61000,
    created_at: '2026-08-13T06:42:41.359957+00:00',
    listing_type: 'sale',
    is_sold: false,
    transmission: 'automatic',
    fuel_type: 'essence',
  });
  assert.equal(card.url, 'https://www.drccars.com/cars/8dbbc30c-1b25-4cfc-a5eb-e7c33cd5a53a');
  assert.equal(card.title, 'Toyota prado');
  assert.equal(card.make, 'Toyota');
  assert.equal(card.model, 'TX');
  assert.equal(card.year, 2009);
  assert.equal(card.priceRaw, 15000);
  assert.equal(card.currency, 'USD');
  assert.equal(card.province, 'Goma');
  assert.equal(card.condition, 'used');
  assert.equal(card.mileage, 61000);
  assert.equal(card.listingType, 'sale');

  const sold = normalizeJsonCar({ id: 'abc', title: 'x', is_sold: true });
  assert.equal(sold.isSold, true);
});

test('toDrccarsItem maps unified fields and relation', () => {
  const card = normalizeJsonCar({
    id: '26eeda1c-842d-4dbb-a2e4-2c627c5fd1af',
    title: 'Toyota prado TXL',
    price: 22000,
    make: 'Toyota',
    model: 'Land cruiser prado TXL',
    year: 2013,
    province: 'Goma',
    currency: 'USD',
    condition: 'used',
    mileage: 120000,
    created_at: '2026-08-13T06:35:17.09132+00:00',
  });
  const item = toDrccarsItem(card);
  assert.equal(item.site, 'drccars');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://www.drccars.com/cars/26eeda1c-842d-4dbb-a2e4-2c627c5fd1af');
  assert.equal(item.countryCode, 'CD');
  assert.equal(item.language, 'fr');
  assert.equal(item.authorName, null);
  assert.equal(item.authorUrl, null);
  assert.equal(item.title, 'Toyota prado TXL');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Land cruiser prado TXL');
  assert.equal(item.year, 2013);
  assert.equal(item.price, 22000);
  assert.equal(item.currency, 'USD');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.ok(item.confidence > 0 && item.confidence <= 1);
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.postedAt, '2026-08-13T06:35:17.091Z');
  assert.equal(item.raw.province, 'Goma');
  assert.equal(item.raw.mileage, 120000);

  const cdf = toDrccarsItem({
    url: 'https://www.drccars.com/cars/abc12345',
    title: '2019 Toyota Corolla',
    priceRaw: 'CDF 6 014 000',
    currency: 'CDF',
  });
  assert.equal(cdf.price, 6014000);
  assert.equal(cdf.currency, 'CDF');
  assert.equal(cdf.brand, 'Toyota');
  assert.equal(cdf.model, 'Corolla');
  assert.equal(cdf.year, 2019);
});

test('French wanted ads become relationType buy', () => {
  assert.equal(inferRelationType('Recherche Toyota Hilux 2019').relationType, 'buy');
  assert.equal(inferRelationType('Achat véhicule utilitaire, budget 15000 USD').relationType, 'buy');
  assert.equal(inferRelationType('Wanted Toyota RAV4').relationType, 'buy');
  assert.equal(inferRelationType('2021 Toyota Corolla à vendre').relationType, 'sell');

  const item = toDrccarsItem({
    url: 'https://www.drccars.com/cars/abc12345',
    title: 'Recherche Toyota Hilux',
    description: 'Achat Toyota Hilux double cabine',
    priceRaw: '$15,000',
  });
  assert.equal(item.relationType, 'buy');
  assert.equal(item.price, 15000);
  assert.equal(item.currency, 'USD');
});

test('fromDomCard parses SSR card fallback shape', () => {
  const card = fromDomCard({
    id: '8dbbc30c-1b25-4cfc-a5eb-e7c33cd5a53a',
    url: '/cars/8dbbc30c-1b25-4cfc-a5eb-e7c33cd5a53a',
    title: 'Suzuki Swift',
    make: 'Suzuki',
    model: 'Swift',
    priceText: '$6,596',
    year: 2016,
    condition: 'Neuf',
    mileage: '12,000 km',
  });
  assert.equal(card.url, 'https://www.drccars.com/cars/8dbbc30c-1b25-4cfc-a5eb-e7c33cd5a53a');
  assert.equal(card.condition, 'new');
  const item = toDrccarsItem(card);
  assert.equal(item.brand, 'Suzuki');
  assert.equal(item.model, 'Swift');
  assert.equal(item.year, 2016);
  assert.equal(item.price, 6596);
  assert.equal(item.currency, 'USD');
  assert.equal(item.condition, 'new');
  assert.equal(item.raw.mileage, '12,000 km');
});

test('mergeDetailIntoCard enriches description/city/condition/seller/postedAt', () => {
  const merged = mergeDetailIntoCard(
    normalizeJsonCar({ id: '8dbbc30c-1b25-4cfc-a5eb-e7c33cd5a53a', title: 'Suzuki Swift', price: 6800, currency: 'USD' }),
    {
      description: 'Suzuki Swift Blanche – État Impeccable à Lubumbashi !',
      city: 'Lubumbashi',
      sellerName: 'Jean K',
      condition: 'Neuf',
      postedAt: 'il y a 23 jours',
      priceText: '$6,596',
    },
  );
  assert.equal(merged.description, 'Suzuki Swift Blanche – État Impeccable à Lubumbashi !');
  assert.equal(merged.city, 'Lubumbashi');
  assert.equal(merged.sellerName, 'Jean K');
  assert.equal(merged.condition, 'new');
  assert.equal(merged.createdAt, 'il y a 23 jours');
  const item = toDrccarsItem(merged);
  assert.match(item.text, /Suzuki Swift Blanche/);
  assert.equal(item.authorName, 'Jean K');
  assert.equal(item.raw.city, 'Lubumbashi');
  assert.ok(item.postedAt);
});

test('parsePriceText handles USD/CDF formats', () => {
  assert.deepEqual(parsePriceText('$6,800', { defaultCurrency: 'USD' }), { amount: 6800, currency: 'USD' });
  assert.deepEqual(parsePriceText('CDF 6 014 000', { defaultCurrency: 'CDF' }), { amount: 6014000, currency: 'CDF' });
  assert.deepEqual(parsePriceText('6 000 000 FC', { defaultCurrency: 'CDF' }), { amount: 6000000, currency: 'CDF' });
  assert.deepEqual(parsePriceText('', { defaultCurrency: 'USD' }), { amount: null, currency: null });
});

test('parseVehicleFields basic heuristic', () => {
  assert.deepEqual(parseVehicleFields('2016 Suzuki Swift'), { brand: 'Suzuki', model: 'Swift', year: 2016 });
  assert.deepEqual(parseVehicleFields('Nissan juke'), { brand: 'Nissan', model: 'juke', year: null });
});

test('matchRateLimit detects French maintenance/rate-limit notices', () => {
  assert.ok(matchRateLimit('Le site est en maintenance, réessayez plus tard'));
  assert.ok(matchRateLimit('Trop de demandes, veuillez réessayer plus tard'));
  assert.equal(matchRateLimit('Suzuki Swift à vendre'), null);
});

test('buildDrccarsResult fixed shape and count 0', () => {
  const item = toDrccarsItem({ url: 'https://www.drccars.com/cars/abc12345', title: 'Toyota Camry' });
  const result = buildDrccarsResult(DEFAULT_URL, [item], { source: 'embedded' });
  assert.deepEqual(Object.keys(result), ['site', 'url', 'items', 'count', 'source']);
  assert.equal(result.site, 'drccars.com');
  assert.equal(result.count, 1);
  assert.equal(result.source, 'embedded');

  const empty = buildDrccarsResult(DEFAULT_URL, []);
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
});

test('execute rejects disallowed url before launching Chrome', async () => {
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
      params: { url: 'https://evil.example/cars' },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.equal(launched, false);
});
