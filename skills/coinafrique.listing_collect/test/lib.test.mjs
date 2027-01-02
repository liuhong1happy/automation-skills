import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  DEFAULT_SITES,
  ParamError,
  SITE_IDS,
  SITES,
  buildCoinafriqueResult,
  detectBlocked,
  detectCondition,
  inferRelationType,
  isAllowedCoinafriqueHost,
  normalizeParams,
  parseCoinafriqueUrl,
  parseDetailHtml,
  parseListingHtml,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  siteKeyForHost,
  toCoinafriqueItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const listingHtml = readFileSync(new URL('./fixtures/listing.html', import.meta.url), 'utf8');
const detailHtml = readFileSync(new URL('./fixtures/detail.html', import.meta.url), 'utf8');

test('identity: id and version match the package', () => {
  assert.equal(id, 'coinafrique.listing_collect');
  assert.equal(version, '0.1.2');
});

test('site config covers 17 configured countries with 13 verified defaults', () => {
  assert.equal(SITE_IDS.length, 17);
  assert.deepEqual([...DEFAULT_SITES], ['ci', 'sn', 'bj', 'bf', 'ml', 'ne', 'tg', 'cm', 'cg', 'ga', 'cd', 'gn', 'mg']);
  assert.equal(SITES.ci.domain, 'ci.coinafrique.com');
  assert.equal(SITES.ci.defaultUrl, 'https://ci.coinafrique.com/categorie/voitures');
  assert.equal(SITES.ci.currency, 'XOF');
  assert.equal(SITES.sn.currency, 'XOF');
  assert.equal(SITES.cm.currency, 'XAF');
  assert.equal(SITES.cg.currency, 'XAF');
  assert.equal(SITES.ga.currency, 'XAF');
  assert.equal(SITES.cd.currency, 'CDF');
  assert.equal(SITES.gn.currency, 'GNF');
  assert.equal(SITES.mg.currency, 'MGA');
  assert.equal(SITES.rw.currency, 'RWF');
  assert.equal(SITES.mr.currency, 'MRU');
  assert.equal(SITES.ci.lang, 'fr');
  assert.equal(ALLOWED_HOSTS.length, 17);
});

test('allowed hosts only cover country subdomains', () => {
  for (const host of ALLOWED_HOSTS) assert.equal(isAllowedCoinafriqueHost(host), true, host);
  assert.equal(siteKeyForHost('cm.coinafrique.com'), 'cm');
  for (const host of ['www.coinafrique.com', 'coinafrique.com', 'ci.coinafrique.com.evil.example', 'jiji.ng']) {
    assert.equal(isAllowedCoinafriqueHost(host), false, host);
  }
});

test('parseCoinafriqueUrl validates host/protocol/credentials and detects detail pages', () => {
  const list = parseCoinafriqueUrl('https://sn.coinafrique.com/categorie/voitures?page=2');
  assert.equal(list.siteKey, 'sn');
  assert.equal(list.kind, 'listing');
  assert.equal(list.config.currency, 'XOF');
  assert.equal(list.url, 'https://sn.coinafrique.com/categorie/voitures?page=2');

  const detail = parseCoinafriqueUrl('https://ci.coinafrique.com/annonce/voitures/mitsubishi-outlander-2020-6144319');
  assert.equal(detail.kind, 'annonce');
  assert.equal(detail.siteKey, 'ci');

  for (const raw of [
    'https://www.coinafrique.com/categorie/voitures',
    'https://ci.coinafrique.com.evil.example/categorie/voitures',
    'ftp://ci.coinafrique.com/categorie/voitures',
    'https://user:pass@ci.coinafrique.com/categorie/voitures',
    'https://ci.coinafrique.com:8443/categorie/voitures',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseCoinafriqueUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('normalizeParams defaults to 13 verified sites and clamps ranges', () => {
  const defaults = normalizeParams({});
  assert.deepEqual(defaults.sites, [...DEFAULT_SITES]);
  assert.equal(defaults.targets.length, 13);
  assert.equal(defaults.maxItems, 20);
  assert.equal(defaults.maxPages, 1);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 180000);
  assert.ok(defaults.targets.every((target) => target.urls.length === 1 && target.urls[0].kind === 'listing'));

  const p = normalizeParams({ sites: ['ci', 'cm'], maxItems: 999, maxPages: 99, timeoutMs: 1, headless: false });
  assert.deepEqual(p.sites, ['ci', 'cm']);
  assert.equal(p.maxItems, 200);
  assert.equal(p.maxPages, 20);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(p.headless, false);
  assert.equal(normalizeParams({ maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ maxPages: 0 }).maxPages, 1);
  assert.deepEqual(normalizeParams({ sites: 'ci,cm' }).sites, ['ci', 'cm']);

  assert.throws(() => normalizeParams({ sites: ['ke'] }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'https://ci.coinafrique.com/categorie/voitures' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ sites: ['ci'], urls: ['https://sn.coinafrique.com/categorie/voitures'] }), (error) => error.code === 'invalid_params');

  const urlsOnly = normalizeParams({ urls: ['https://cm.coinafrique.com/annonce/voitures/toyota-corolla-2015-1234567'] });
  assert.deepEqual(urlsOnly.sites, ['cm']);
  assert.equal(urlsOnly.targets[0].urls[0].kind, 'annonce');
});

test('price parsing supports XOF/XAF/CDF/GNF/MGA/USD and placeholders', () => {
  assert.deepEqual(parsePriceText('10 000 000 CFA', { defaultCurrency: 'XOF' }), { amount: 10000000, currency: 'XOF' });
  assert.deepEqual(parsePriceText('18 000 000 CFA', { defaultCurrency: 'XAF' }), { amount: 18000000, currency: 'XAF' });
  assert.deepEqual(parsePriceText('70 000 000 GNF', { defaultCurrency: 'GNF' }), { amount: 70000000, currency: 'GNF' });
  assert.deepEqual(parsePriceText('102 500 000 MGA', { defaultCurrency: 'MGA' }), { amount: 102500000, currency: 'MGA' });
  assert.deepEqual(parsePriceText('4 000 USD', { defaultCurrency: 'CDF' }), { amount: 4000, currency: 'USD' });
  assert.deepEqual(parsePriceText('1 600 000 FC', { defaultCurrency: 'CDF' }), { amount: 1600000, currency: 'CDF' });
  assert.deepEqual(parsePriceText('11,000,000 FRW', { defaultCurrency: 'RWF' }), { amount: 11000000, currency: 'RWF' });
  assert.deepEqual(parsePriceText('250 000 UM', { defaultCurrency: 'MRU' }), { amount: 250000, currency: 'MRU' });
  assert.deepEqual(parsePriceText('2\u00a0000\u00a0000\u00a0CFA', { defaultCurrency: 'XOF' }), { amount: 2000000, currency: 'XOF' });
  assert.deepEqual(parsePriceText('Prix sur demande', { defaultCurrency: 'XOF' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('', { defaultCurrency: 'XOF' }), { amount: null, currency: null });
});

test('posted-at parsing handles French bare relative times and dates', () => {
  const now = Date.UTC(2026, 11, 30, 12, 0, 0);
  assert.equal(parsePostedAt('8 minutes', { now }), new Date(now - 8 * 60000).toISOString());
  assert.equal(parsePostedAt('2 heures', { now }), new Date(now - 2 * 3600000).toISOString());
  assert.equal(parsePostedAt('3 jours', { now }), new Date(now - 3 * 86400000).toISOString());
  assert.equal(parsePostedAt('5 minutes il y a', { now }), new Date(now - 5 * 60000).toISOString());
  assert.equal(parsePostedAt('à l\'instant', { now }), new Date(now).toISOString());
  assert.equal(parsePostedAt('hier', { now }), new Date(now - 86400000).toISOString());
  assert.equal(parsePostedAt('19 déc. 2026', { now }), new Date(Date.UTC(2026, 11, 19, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('14 Dec 2026', { now }), new Date(Date.UTC(2026, 11, 14, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('', { now }), null);
});

test('vehicle parsing / relation / condition heuristics', () => {
  assert.deepEqual(parseVehicleFields('Mitsubishi Outlander 2020'), { brand: 'Mitsubishi', model: 'Outlander', year: 2020 });
  assert.deepEqual(parseVehicleFields('Mercedes-benz GLE 350 2021'), { brand: 'Mercedes-Benz', model: 'GLE 350', year: 2021 });
  assert.equal(inferRelationType('Toyota Corolla 2015 à vendre').relationType, 'sell');
  assert.equal(inferRelationType('Recherche Toyota Corolla').relationType, 'buy');
  assert.equal(inferRelationType('Achat en gros véhicules').relationType, 'procurement');
  assert.equal(detectCondition('Toyota Corolla neuve'), 'new');
  assert.equal(detectCondition('Toyota Corolla occasion'), 'used');
  assert.equal(detectCondition('Toyota Corolla 2015'), null);
});

test('parseListingHtml extracts cards from fixture', () => {
  const snapshot = parseListingHtml(listingHtml, SITES.ci);
  assert.equal(snapshot.blocked, false);
  assert.equal(snapshot.emptyHint, false);
  assert.equal(snapshot.hasListingDom, true);
  assert.equal(snapshot.cards.length, 3);
  const [first, second] = snapshot.cards;
  assert.equal(first.url, 'https://ci.coinafrique.com/annonce/voitures/mitsubishi-outlander-2020-6144319');
  assert.equal(first.adId, '6144319');
  assert.equal(first.title, 'Mitsubishi Outlander 2020');
  assert.equal(first.priceText, '10 000 000 CFA');
  assert.equal(first.location, "Cocody, Abidjan, Côte d'Ivoire");
  assert.equal(first.sellerName, 'Auto Boss Compagnie');
  assert.equal(first.sellerUrl, 'https://ci.coinafrique.com/profil/53f06ebf-c451-4a96-b365-48d44fe17a37');
  assert.equal(first.postedAtText, '8 minutes');
  assert.equal(second.title, 'Kia Rio 2015');
});

test('toCoinafriqueItem maps unified fields and site currency', () => {
  const snapshot = parseListingHtml(listingHtml, SITES.ci);
  const item = toCoinafriqueItem(snapshot.cards[0], SITES.ci);
  assert.equal(item.site, 'coinafrique');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.countryCode, 'CI');
  assert.equal(item.language, 'fr');
  assert.equal(item.title, 'Mitsubishi Outlander 2020');
  assert.equal(item.brand, 'Mitsubishi');
  assert.equal(item.model, 'Outlander');
  assert.equal(item.year, 2020);
  assert.equal(item.price, 10000000);
  assert.equal(item.currency, 'XOF');
  assert.equal(item.authorName, 'Auto Boss Compagnie');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.raw.adId, '6144319');
  assert.ok(item.postedAt);

  const cmItem = toCoinafriqueItem({ ...snapshot.cards[0], url: 'https://cm.coinafrique.com/annonce/voitures/x-1', priceText: '18 000 000 CFA' }, SITES.cm);
  assert.equal(cmItem.countryCode, 'CM');
  assert.equal(cmItem.currency, 'XAF');
  const noPrice = toCoinafriqueItem({ ...snapshot.cards[0], priceText: 'Contacter le vendeur', priceAttr: null }, SITES.ci);
  assert.equal(noPrice.price, null);
  assert.equal(noPrice.currency, null);
  const offsite = toCoinafriqueItem({ ...snapshot.cards[0], url: 'https://evil.example/annonce/voitures/x-1' }, SITES.ci);
  assert.equal(offsite.url, null);
});

test('parseDetailHtml extracts detail page fields', () => {
  const detail = parseDetailHtml(detailHtml, {
    config: SITES.ci,
    url: 'https://ci.coinafrique.com/annonce/voitures/mitsubishi-outlander-2020-6144319',
  });
  assert.equal(detail.blocked, false);
  assert.equal(detail.hasDetailDom, true);
  const card = detail.card;
  assert.equal(card.title, 'Mitsubishi Outlander 2020');
  assert.equal(card.priceText, '10 000 000 CFA');
  assert.equal(card.sellerName, 'Auto Boss Compagnie');
  assert.equal(card.mileage, '69000 km');
  assert.equal(card.transmission, 'Automatique');
  assert.equal(card.fuel, 'Essence');
  assert.equal(card.concreteBrand, 'Mitsubishi');
  assert.equal(card.concreteModel, 'outlander');
  assert.match(card.description, /69000 km/);

  const item = toCoinafriqueItem(card, SITES.ci);
  assert.equal(item.price, 10000000);
  assert.equal(item.currency, 'XOF');
  assert.equal(item.raw.detailFetched, true);
  assert.equal(item.raw.mileage, '69000 km');
  assert.match(item.text, /climatisé/);
});

test('blocked / empty pages are detected', () => {
  assert.equal(detectBlocked('<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>'), true);
  assert.equal(detectBlocked(listingHtml), false);
  const empty = parseListingHtml('<html><body><div class="adcard__listing"></div><p>Aucune annonce pour le moment</p></body></html>', SITES.ci);
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.emptyHint, true);
  const garbage = parseListingHtml('<html><body><p>hello</p></body></html>', SITES.ci);
  assert.equal(garbage.cards.length, 0);
  assert.equal(garbage.hasListingDom, false);
  assert.equal(garbage.emptyHint, false);
});

test('buildCoinafriqueResult returns per-site summary and count', () => {
  const snapshot = parseListingHtml(listingHtml, SITES.ci);
  const item = toCoinafriqueItem(snapshot.cards[0], SITES.ci);
  const result = buildCoinafriqueResult({
    items: [item],
    perSite: [
      { site: 'coinafrique-ci', siteKey: 'ci', domain: 'ci.coinafrique.com', countryCode: 'CI', language: 'fr', currency: 'XOF', url: SITES.ci.defaultUrl, count: 1, status: 'ok' },
      { site: 'coinafrique-sn', siteKey: 'sn', domain: 'sn.coinafrique.com', countryCode: 'SN', language: 'fr', currency: 'XOF', url: SITES.sn.defaultUrl, count: 0, status: 'error', error: { code: 'page_load_timeout', message: 'timeout' } },
    ],
  });
  assert.equal(result.site, 'coinafrique');
  assert.equal(result.count, 1);
  assert.equal(result.perSite.length, 2);
  assert.equal(result.perSite[1].error.code, 'page_load_timeout');
  const empty = buildCoinafriqueResult({ items: [], perSite: [] });
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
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

test('execute collects items via fetch and returns count=0 for empty pages', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(listingHtml, { status: 200 });
    const out = await execute({
      params: { sites: ['ci'], maxItems: 2, maxPages: 1 },
      ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
    });
    assert.equal(out.site, 'coinafrique');
    assert.equal(out.count, 2);
    assert.equal(out.items.length, 2);
    assert.equal(out.perSite.length, 1);
    assert.equal(out.perSite[0].status, 'ok');
    assert.equal(out.perSite[0].countryCode, 'CI');

    globalThis.fetch = async () => new Response('<html><body><div class="adcard__listing"></div><p>Aucune annonce</p></body></html>', { status: 200 });
    const empty = await execute({
      params: { sites: ['ci'] },
      ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
    });
    assert.equal(empty.count, 0);
    assert.equal(empty.perSite[0].status, 'ok');

    globalThis.fetch = async () => new Response('<html><body><p>changed layout</p></body></html>', { status: 200 });
    await assert.rejects(
      execute({
        params: { sites: ['ci'] },
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
      }),
      (error) => error.code === 'selector_timeout',
    );

    globalThis.fetch = async () => new Response('Too many requests', { status: 429 });
    await assert.rejects(
      execute({
        params: { sites: ['ci'] },
        ctx: { sdk: makeSdk(), signal: new AbortController().signal, timeoutMs: 30000, log() {}, progress() {} },
      }),
      (error) => error.code === 'rate_limited',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
