import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  ParamError,
  SITE_IDS,
  SITES,
  buildCariResult,
  getSiteConfig,
  inferRelationType,
  isAllowedCariHost,
  normalizeParams,
  parseCariUrl,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  siteKeyForHost,
  toCariItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

test('identity: id and version match the package', () => {
  assert.equal(id, 'cari.listing_collect');
  assert.equal(version, '0.1.0');
});

test('site config covers the 13 left-hand-drive country portals', () => {
  assert.deepEqual([...SITE_IDS], ['ao', 'bf', 'cd', 'ci', 'cm', 'dz', 'et', 'gh', 'ml', 'rw', 'sd', 'sn', 'tn']);
  assert.equal(SITES.ao.domain, 'carros.ao.cari.africa');
  assert.equal(SITES.ao.path, '/carros');
  assert.equal(SITES.ao.currency, 'AOA');
  assert.equal(SITES.ao.lang, 'pt');
  assert.equal(SITES.gh.defaultUrl, 'https://cars.gh.cari.africa/cars');
  assert.equal(SITES.ci.path, '/voitures');
  assert.equal(SITES.ci.siteId, 'cari-ci');
  assert.equal(SITES.cd.currency, 'CDF');
  assert.equal(SITES.dz.currency, 'DZD');
  assert.equal(SITES.et.currency, 'ETB');
  assert.equal(SITES.gh.currency, 'GHS');
  assert.equal(SITES.rw.currency, 'RWF');
  assert.equal(SITES.sd.currency, 'SDG');
  assert.equal(SITES.tn.currency, 'TND');
  assert.equal(ALLOWED_HOSTS.length, 13);
  assert.equal(getSiteConfig('GH').key, 'gh');
  assert.equal(getSiteConfig('xx'), null);
});

test('allowed hosts only cover the 13 official car portals', () => {
  for (const host of ALLOWED_HOSTS) assert.equal(isAllowedCariHost(host), true, host);
  assert.equal(siteKeyForHost('cars.gh.cari.africa'), 'gh');
  for (const host of ['cari.africa', 'arabalar.cari.forsale', 'cars.gh.cari.africa.evil.com', 'jiji.ng']) {
    assert.equal(isAllowedCariHost(host), false, host);
  }
});

test('parseCariUrl validates host/protocol/credentials and maps site', () => {
  const parsed = parseCariUrl('https://voitures.ci.cari.africa/voitures?page=2');
  assert.equal(parsed.siteKey, 'ci');
  assert.equal(parsed.config.currency, 'XOF');
  assert.equal(parsed.url, 'https://voitures.ci.cari.africa/voitures?page=2');
  for (const raw of [
    'https://cari.africa/',
    'https://cars.gh.cari.africa.evil.example/cars',
    'ftp://cars.gh.cari.africa/cars',
    'https://user:pass@cars.gh.cari.africa/cars',
    'https://cars.gh.cari.africa:8443/cars',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseCariUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults to all 13 sites with shared profile', () => {
  const defaults = normalizeParams({});
  assert.deepEqual(defaults.sites, [...SITE_IDS]);
  assert.equal(defaults.targets.length, 13);
  assert.equal(defaults.targets[0].siteId, 'cari-ao');
  assert.equal(defaults.targets[0].accountRef, 'cari-main');
  assert.deepEqual(defaults.targets[0].urls, ['https://carros.ao.cari.africa/carros']);
  assert.equal(defaults.maxItemsPerSite, 20);
  assert.equal(defaults.maxPagesPerSite, 1);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 240000);
});

test('normalizeParams clamps ranges and validates sites/urls', () => {
  const p = normalizeParams({ sites: ['gh', 'ci'], maxItemsPerSite: 99, maxPagesPerSite: 9, timeoutMs: 1, headless: false });
  assert.deepEqual(p.sites, ['gh', 'ci']);
  assert.equal(p.maxItemsPerSite, 50);
  assert.equal(p.maxPagesPerSite, 5);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(p.headless, false);
  assert.equal(normalizeParams({ maxItemsPerSite: 0 }).maxItemsPerSite, 1);
  assert.equal(normalizeParams({ maxPagesPerSite: 0 }).maxPagesPerSite, 1);
  assert.throws(() => normalizeParams({ sites: ['ke'] }), (error) => error.code === 'invalid_params');
  assert.deepEqual(normalizeParams({ sites: 'gh,ci' }).sites, ['gh', 'ci']);
  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
  const urlsOnly = normalizeParams({ urls: ['https://cars.gh.cari.africa/cars/toyota-corolla'] });
  assert.deepEqual(urlsOnly.sites, ['gh']);
  assert.deepEqual(urlsOnly.targets[0].urls, ['https://cars.gh.cari.africa/cars/toyota-corolla']);
  assert.throws(
    () => normalizeParams({ sites: ['gh'], urls: ['https://cars.et.cari.africa/cars'] }),
    (error) => error.code === 'invalid_params',
  );
});

test('price parsing supports each Cari currency and contact-seller placeholders', () => {
  assert.deepEqual(parsePriceText('GH₵310,000', { defaultCurrency: 'GHS' }), { amount: 310000, currency: 'GHS' });
  assert.deepEqual(parsePriceText('10 016 286 F CFA', { defaultCurrency: 'XOF' }), { amount: 10016286, currency: 'XOF' });
  assert.deepEqual(parsePriceText('88 610 FCFA', { defaultCurrency: 'XAF' }), { amount: 88610, currency: 'XAF' });
  assert.deepEqual(parsePriceText('1 600 000 FC', { defaultCurrency: 'CDF' }), { amount: 1600000, currency: 'CDF' });
  assert.deepEqual(parsePriceText('12 800 DA', { defaultCurrency: 'DZD' }), { amount: 12800, currency: 'DZD' });
  assert.deepEqual(parsePriceText('33 500 DT', { defaultCurrency: 'TND' }), { amount: 33500, currency: 'TND' });
  assert.deepEqual(parsePriceText('EBT 9,000,000', { defaultCurrency: 'ETB' }), { amount: 9000000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('RF 11,000,000', { defaultCurrency: 'RWF' }), { amount: 11000000, currency: 'RWF' });
  assert.deepEqual(parsePriceText('SDD 9,800,000', { defaultCurrency: 'SDG' }), { amount: 9800000, currency: 'SDG' });
  assert.deepEqual(parsePriceText('18 000 000 Kz', { defaultCurrency: 'AOA' }), { amount: 18000000, currency: 'AOA' });
  assert.deepEqual(parsePriceText('Contact Seller', { defaultCurrency: 'GHS' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('Contacter le vendeur', { defaultCurrency: 'XOF' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('Négociable', { defaultCurrency: 'XOF' }), { amount: null, currency: null });
});

test('posted-at parsing handles English/French/Portuguese relative and date formats', () => {
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  assert.equal(parsePostedAt('14 Dec 2026', { now }), new Date(Date.UTC(2026, 11, 14, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('19 nov. 2026', { now }), new Date(Date.UTC(2026, 10, 19, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('3 day ago', { now }), new Date(now - 3 * 86400000).toISOString());
  assert.equal(parsePostedAt('6 jour il y a', { now }), new Date(now - 6 * 86400000).toISOString());
  assert.equal(parsePostedAt('5 hora atrás', { now }), new Date(now - 5 * 3600000).toISOString());
  assert.equal(parsePostedAt('Yesterday 3:13 am', { now }), new Date(Date.UTC(2026, 11, 20, 3, 13, 0, 0)).toISOString());
  assert.equal(parsePostedAt('', { now }), null);
});

test('vehicle parsing from card titles', () => {
  assert.deepEqual(parseVehicleFields('2023 Hyundai Elantra'), { brand: 'Hyundai', model: 'Elantra', year: 2023 });
  assert.deepEqual(parseVehicleFields('Toyota Corolla 2011'), { brand: 'Toyota', model: 'Corolla', year: 2011 });
  assert.equal(inferRelationType('2020 Toyota RAV4').relationType, 'sell');
  assert.equal(inferRelationType('Recherche Toyota Corolla').relationType, 'buy');
});

test('toCariItem maps unified fields per site', () => {
  const item = toCariItem({
    url: 'https://cars.gh.cari.africa/cars/view/1142329/2023-hyundai-elantra',
    title: '2023 Hyundai Elantra',
    priceText: 'GH₵310,000',
    city: 'Accra',
    postedAt: '14 Dec 2026',
    sourceSite: 'carghana.com',
    year: 2023,
    mileage: '32,000 km',
    transmission: 'Automatic',
    fuel: 'Petrol',
    totalCount: 17062,
  }, SITES.gh);
  assert.equal(item.site, 'cari-gh');
  assert.equal(item.siteId, undefined);
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.countryCode, 'GH');
  assert.equal(item.language, 'en');
  assert.equal(item.brand, 'Hyundai');
  assert.equal(item.model, 'Elantra');
  assert.equal(item.year, 2023);
  assert.equal(item.price, 310000);
  assert.equal(item.currency, 'GHS');
  assert.equal(item.raw.city, 'Accra');
  assert.equal(item.raw.mileage, '32,000 km');
  assert.equal(item.raw.sourceSite, 'carghana.com');
  assert.equal(item.raw.totalCount, 17062);
  assert.equal(item.relationType, 'sell');

  const noPrice = toCariItem({
    url: 'https://cars.ci.cari.africa/cars/view/1/x',
    title: 'Toyota Corolla 2011',
    priceText: 'Contacter le vendeur',
  }, SITES.ci);
  assert.equal(noPrice.price, null);
  assert.equal(noPrice.currency, null);

  const offsite = toCariItem({ url: 'https://evil.example/x', title: 'Toyota' }, SITES.gh);
  assert.equal(offsite.url, null);
});

test('buildCariResult returns per-site summary and count', () => {
  const item = toCariItem({
    url: 'https://cars.gh.cari.africa/cars/view/1142329/2023-hyundai-elantra',
    title: '2023 Hyundai Elantra',
    priceText: 'GH₵310,000',
  }, SITES.gh);
  const result = buildCariResult({
    items: [item],
    perSite: [
      { site: 'cari-gh', siteKey: 'gh', domain: 'cars.gh.cari.africa', countryCode: 'GH', language: 'en', currency: 'GHS', url: SITES.gh.defaultUrl, count: 1, totalCount: 17062, status: 'ok' },
      { site: 'cari-ci', siteKey: 'ci', domain: 'voitures.ci.cari.africa', countryCode: 'CI', language: 'fr', currency: 'XOF', url: SITES.ci.defaultUrl, count: 0, totalCount: null, status: 'error', error: { code: 'need_human', message: 'challenge' } },
    ],
  });
  assert.equal(result.site, 'cari');
  assert.equal(result.count, 1);
  assert.equal(result.perSite.length, 2);
  assert.equal(result.perSite[0].totalCount, 17062);
  assert.equal(result.perSite[1].error.code, 'need_human');
  const empty = buildCariResult({ items: [], perSite: [] });
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
});

test('execute rejects disallowed urls before launching Chrome', async () => {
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
      params: { urls: ['https://evil.example/cars'] },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.equal(launched, false);
});
