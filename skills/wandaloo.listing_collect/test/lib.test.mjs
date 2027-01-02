import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  CURRENCY,
  DEFAULT_URL,
  ParamError,
  buildWandalooPageUrl,
  buildWandalooResult,
  decodeHtmlEntities,
  inferRelationType,
  isAllowedWandalooHost,
  mergeWandalooDetail,
  normalizeParams,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  parseWandalooDetailHtml,
  parseWandalooListHtml,
  parseWandalooUrl,
  stripTags,
  toWandalooItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const LIST_HTML = `
<div id="result">
  <ul class="items">
    <!-- result-item -->
    <li class="even" >
      <a href="https://www.wandaloo.com/occasion/toyota-corolla-cross-hybride-occasion-tanger-maroc/45362.html" target="_blank" class="img"> <img src="https://www.wandaloo.com/files/Voiture-Occasion/2026/12/toyota-corolla-cross-45362-671c.webp" class="img-responsive" />
        <div class="post-info"><p class="vue">37 vues</p></div>
      </a>
      <p class="titre"><a href="https://www.wandaloo.com/occasion/toyota-corolla-cross-hybride-occasion-tanger-maroc/45362.html" target="_blank">TOYOTA Corolla Cross</a></p>
      <p class="prix"><span>240.000</span> <sup>DH</sup></p>
      <ul class="detail">
        <li>Hybride</li>
        <li>2021</li>
        <li>10 cv</li>
        <li>125.000 km</li>
      </ul>
      <p class="infos"> <span class="dateHeure"><!--publiée le : -->29 décembre 2026</span> <span class="city"> <i class="fa fa-map-marker" aria-hidden="true"></i> Tanger </span> </p>
      <a href="https://www.wandaloo.com/occasion/toyota-corolla-cross-hybride-occasion-tanger-maroc/45362.html" target="_blank" class="btn gris-blanc medium">Afficher l'annonce &raquo;</a> </li>
    <!-- result-item -->
    <li class="odd" >
      <a href="https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html" target="_blank" class="img"> <img src="https://www.wandaloo.com/files/Voiture-Occasion/2026/12/audi-q8-45331-6f9e.webp" class="img-responsive" />
        <div class="post-info"><p class="vue">423 vues</p></div>
      </a>
      <p class="titre"><a href="https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html" target="_blank">AUDI Q8</a></p>
      <p class="prix"><span>775.000</span> <sup>DH</sup></p>
      <ul class="detail">
        <li>Diesel</li>
        <li>2021</li>
        <li>12 cv</li>
        <li>97.946 km</li>
      </ul>
      <p class="infos"> <span class="dateHeure"><!--publiée le : -->30 décembre 2026</span> <span class="city"> <i class="fa fa-map-marker" aria-hidden="true"></i> Casablanca </span> </p>
      <a href="https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html" target="_blank" class="btn gris-blanc medium">Afficher l'annonce &raquo;</a> </li>
  </ul>
</div>`;

const DETAIL_HTML = `
<div class="body" id="annonce">
  <h1 class="hide-xs">AUDI Q8 2021 Diesel Occasion Casablanca Maroc</h1>
  <div id="details">
    <h3>AUDI Q8 2021 <span class="hidden">Occasion Maroc</span></h3>
    <h4>50 TDI 286 quattro S-line</h4>
    <p class="prix">775.000 <sup>DH</sup></p>
    <ul class="detail">
      <li>Diesel</li>
      <li>12 cv</li>
      <li>286 ch</li>
      <li>423 vues</li>
      <li>publié le : 30 décembre 2026</li>
    </ul>
  </div>
  <ul class="icons clearfix">
    <li><p class="titre">Modèle</p><p class="tag">2021</p></li>
    <li><p class="titre">Carburant</p><p class="tag">Diesel</p></li>
    <li><p class="titre">Kilométrage</p><p class="tag">97.946 km</p></li>
    <li><p class="titre">Transmision</p><p class="tag">Automatique</p></li>
    <li><p class="titre">Ville</p><p class="tag">Casablanca</p></li>
    <li><p class="titre">Vendeur</p><p class="tag">Particulier</p></li>
  </ul>
  <p class="information">Audi Q8 50 TDI quattro S LINE – 286 CH – FULL OPTIONS – 2021 – PREMIÈRE MAIN.<br><br>Prix : 850 000 DH. Visible à Casablanca.</p>
</div>`;

function makeSdk() {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  class AbortError extends Error {
    constructor() {
      super('aborted');
      this.name = 'AbortError';
    }
  }
  return {
    SkillError,
    AbortError,
    assertPublicHttpUrl: async (value) => new URL(value),
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
  };
}

function makeCtx(sdk) {
  return { sdk, signal: new AbortController().signal, log() {}, progress() {}, timeoutMs: 30000 };
}

async function withMockFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    calls.push(target);
    const result = await handler(target, init);
    if (result instanceof Error) throw result;
    const body = typeof result === 'string' ? result : result.html;
    const status = typeof result === 'object' && result.status !== undefined ? result.status : 200;
    const finalUrl = typeof result === 'object' && result.url ? result.url : target;
    return {
      status,
      url: finalUrl,
      ok: status >= 200 && status < 300,
      text: async () => body,
      headers: { get: () => 'text/html' },
    };
  };
  try {
    return await run({ calls });
  } finally {
    globalThis.fetch = original;
  }
}

test('identity: id and version match the package', () => {
  assert.equal(id, 'wandaloo.listing_collect');
  assert.equal(version, '0.1.2');
  assert.equal(CURRENCY, 'MAD');
  assert.equal(DEFAULT_URL, 'https://www.wandaloo.com/occasion/');
  assert.deepEqual([...ALLOWED_HOSTS], ['www.wandaloo.com', 'wandaloo.com']);
});

test('allowed hosts only cover wandaloo.com', () => {
  assert.equal(isAllowedWandalooHost('www.wandaloo.com'), true);
  assert.equal(isAllowedWandalooHost('WANDALOO.COM'), true);
  for (const host of ['wandaloo.com.evil.example', 'forum.wandaloo.com', 'moteur.ma', '']) {
    assert.equal(isAllowedWandalooHost(host), false, host);
  }
});

test('parseWandalooUrl validates host/protocol/credentials/path and classifies list vs detail', () => {
  const list = parseWandalooUrl('https://www.wandaloo.com/occasion/?marque=3&pg=2');
  assert.equal(list.kind, 'list');
  assert.equal(list.listingId, null);
  assert.equal(list.url, 'https://www.wandaloo.com/occasion/?marque=3&pg=2');

  const detail = parseWandalooUrl('https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html');
  assert.equal(detail.kind, 'detail');
  assert.equal(detail.listingId, '45331');

  for (const raw of [
    'https://www.wandaloo.com/forum/',
    'https://www.wandaloo.com/',
    'https://www.wandaloo.com/occasion-evil/',
    'https://www.wandaloo.com.evil.example/occasion/',
    'ftp://www.wandaloo.com/occasion/',
    'https://user:pass@www.wandaloo.com/occasion/',
    'https://www.wandaloo.com:8443/occasion/',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseWandalooUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('buildWandalooPageUrl sets pg while preserving filters', () => {
  assert.equal(buildWandalooPageUrl('https://www.wandaloo.com/occasion/', 1), 'https://www.wandaloo.com/occasion/');
  assert.equal(buildWandalooPageUrl('https://www.wandaloo.com/occasion/', 2), 'https://www.wandaloo.com/occasion/?pg=2');
  assert.equal(
    buildWandalooPageUrl('https://www.wandaloo.com/occasion/?marque=3&pg=1', 4),
    'https://www.wandaloo.com/occasion/?marque=3&pg=4',
  );
});

test('normalizeParams defaults, clamps and validates', () => {
  const defaults = normalizeParams({});
  assert.deepEqual(defaults.urls, [DEFAULT_URL]);
  assert.equal(defaults.maxItems, 20);
  assert.equal(defaults.maxPages, 1);
  assert.equal(defaults.includeDetails, true);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 120000);

  const p = normalizeParams({
    url: 'https://www.wandaloo.com/occasion/',
    urls: ['https://www.wandaloo.com/occasion/', 'https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html'],
    maxItems: 999,
    maxPages: 0,
    includeDetails: false,
    headless: false,
    timeoutMs: 1,
  });
  assert.deepEqual(p.urls, [
    'https://www.wandaloo.com/occasion/',
    'https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html',
  ]);
  assert.equal(p.maxItems, 200);
  assert.equal(p.maxPages, 1);
  assert.equal(p.includeDetails, false);
  assert.equal(p.headless, false);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(normalizeParams({ maxItems: 0, maxPages: 99 }).maxPages, 20);

  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ includeDetails: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'not-array' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: Array.from({ length: 21 }, () => DEFAULT_URL) }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: ['https://evil.example/occasion/'] }), (error) => error.code === 'url_not_allowed');
});

test('price parsing handles Moroccan DH formats and placeholders', () => {
  assert.deepEqual(parsePriceText('775.000 DH', { defaultCurrency: 'MAD' }), { amount: 775000, currency: 'MAD' });
  assert.deepEqual(parsePriceText('240.000 DH', { defaultCurrency: 'MAD' }), { amount: 240000, currency: 'MAD' });
  assert.deepEqual(parsePriceText('1 250 000 dirhams', { defaultCurrency: 'MAD' }), { amount: 1250000, currency: 'MAD' });
  assert.deepEqual(parsePriceText('Sur demande', { defaultCurrency: 'MAD' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('Prix à négocier', { defaultCurrency: 'MAD' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('', { defaultCurrency: 'MAD' }), { amount: null, currency: null });
});

test('vehicle fields, relation type and posted-at parsing', () => {
  assert.deepEqual(parseVehicleFields('AUDI Q8'), { brand: 'Audi', model: 'Q8', year: null });
  assert.deepEqual(parseVehicleFields('TOYOTA Corolla Cross'), { brand: 'Toyota', model: 'Corolla Cross', year: null });
  assert.deepEqual(parseVehicleFields('MERCEDES CLA Coupé'), { brand: 'Mercedes-Benz', model: 'CLA Coupé', year: null });
  assert.deepEqual(parseVehicleFields('2019 Toyota Hilux 3.0 D-4D Double Cab'), { brand: 'Toyota', model: 'Hilux', year: 2019 });
  assert.equal(inferRelationType('AUDI Q8 Diesel').relationType, 'sell');
  assert.equal(inferRelationType('Recherche Toyota Corolla').relationType, 'buy');
  assert.equal(inferRelationType('Achat en gros / wholesale').relationType, 'procurement');

  assert.equal(parsePostedAt('29 décembre 2026'), new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('1 février 2026'), new Date(Date.UTC(2026, 1, 1, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('Dec 29, 2026'), new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('2026-12-29T14:19:24+00:00'), '2026-12-29T14:19:24.000Z');
  assert.equal(parsePostedAt(''), null);
  assert.equal(parsePostedAt(null), null);
});

test('HTML helpers decode entities and strip tags', () => {
  assert.equal(stripTags(' <span>240.000</span> <sup>DH</sup> '), '240.000 DH');
  assert.equal(decodeHtmlEntities('Afficher &raquo; &amp; &eacute;t&eacute;'), 'Afficher » & été');
  assert.equal(decodeHtmlEntities('&#039;ok&#39;'), "'ok'");
});

test('parseWandalooListHtml extracts cards from the result list', () => {
  const snapshot = parseWandalooListHtml(LIST_HTML, { baseUrl: DEFAULT_URL });
  assert.equal(snapshot.hasListingDom, true);
  assert.equal(snapshot.emptyHint, false);
  assert.equal(snapshot.cards.length, 2);
  const [first, second] = snapshot.cards;
  assert.equal(first.url, 'https://www.wandaloo.com/occasion/toyota-corolla-cross-hybride-occasion-tanger-maroc/45362.html');
  assert.equal(first.listingId, '45362');
  assert.equal(first.title, 'TOYOTA Corolla Cross');
  assert.equal(first.priceText, '240.000 DH');
  assert.equal(first.year, 2021);
  assert.equal(first.fuel, 'Hybride');
  assert.equal(first.power, '10 cv');
  assert.equal(first.mileage, '125.000 km');
  assert.equal(first.postedAtText, '29 décembre 2026');
  assert.equal(first.city, 'Tanger');
  assert.equal(first.views, '37 vues');
  assert.equal(first.imageUrl, 'https://www.wandaloo.com/files/Voiture-Occasion/2026/12/toyota-corolla-cross-45362-671c.webp');
  assert.equal(second.title, 'AUDI Q8');
  assert.equal(second.priceText, '775.000 DH');

  const empty = parseWandalooListHtml('<div id="result"><ul class="items"></ul><p>Aucune annonce ne correspond à votre recherche</p></div>');
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.emptyHint, true);
  assert.equal(empty.hasListingDom, true);
});

test('parseWandalooDetailHtml extracts detail fields and merges with the list card', () => {
  const detailUrl = 'https://www.wandaloo.com/occasion/audi-q8-diesel-occasion-casablanca-maroc/45331.html';
  const detail = parseWandalooDetailHtml(DETAIL_HTML, detailUrl);
  assert.equal(detail.title, 'AUDI Q8');
  assert.equal(detail.subtitle, '50 TDI 286 quattro S-line');
  assert.equal(detail.priceText, '775.000 DH');
  assert.equal(detail.year, 2021);
  assert.equal(detail.fuel, 'Diesel');
  assert.equal(detail.gearbox, 'Automatique');
  assert.equal(detail.mileage, '97.946 km');
  assert.equal(detail.city, 'Casablanca');
  assert.equal(detail.sellerType, 'Particulier');
  assert.equal(detail.postedAtText, '30 décembre 2026');
  assert.match(detail.description, /Audi Q8 50 TDI quattro/);
  assert.equal(detail.detailFetched, true);

  const listCard = parseWandalooListHtml(LIST_HTML).cards[1];
  const merged = mergeWandalooDetail(listCard, detail);
  assert.equal(merged.title, 'AUDI Q8');
  assert.equal(merged.description, detail.description);
  assert.equal(merged.gearbox, 'Automatique');
  assert.equal(merged.detailFetched, true);
});

test('toWandalooItem maps unified fields without fabricating missing values', () => {
  const card = parseWandalooListHtml(LIST_HTML).cards[0];
  const item = toWandalooItem(card);
  assert.equal(item.site, 'wandaloo');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://www.wandaloo.com/occasion/toyota-corolla-cross-hybride-occasion-tanger-maroc/45362.html');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.postedAt, new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(item.authorName, null);
  assert.equal(item.authorUrl, null);
  assert.equal(item.countryCode, 'MA');
  assert.equal(item.language, 'fr');
  assert.equal(item.text, 'TOYOTA Corolla Cross');
  assert.equal(item.title, 'TOYOTA Corolla Cross');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Corolla Cross');
  assert.equal(item.year, 2021);
  assert.equal(item.price, 240000);
  assert.equal(item.currency, 'MAD');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.75);
  assert.equal(item.raw.city, 'Tanger');
  assert.equal(item.raw.fuel, 'Hybride');
  assert.equal(item.raw.mileage, '125.000 km');
  assert.equal(item.raw.priceText, '240.000 DH');
  assert.equal(item.raw.detailFetched, false);

  const noPrice = toWandalooItem({ url: 'https://www.wandaloo.com/occasion/x/1.html', title: 'RENAULT Clio', priceText: 'Sur demande' });
  assert.equal(noPrice.price, null);
  assert.equal(noPrice.currency, null);

  const offsite = toWandalooItem({ url: 'https://evil.example/occasion/x/1.html', title: 'Toyota' });
  assert.equal(offsite.url, null);
});

test('buildWandalooResult returns the unified output shape', () => {
  const items = [toWandalooItem(parseWandalooListHtml(LIST_HTML).cards[0])];
  const result = buildWandalooResult({ items, urls: [DEFAULT_URL], pages: [DEFAULT_URL] });
  assert.equal(result.site, 'wandaloo');
  assert.equal(result.count, 1);
  assert.equal(result.url, DEFAULT_URL);
  assert.deepEqual(result.urls, [DEFAULT_URL]);
  assert.deepEqual(result.pages, [DEFAULT_URL]);
  const empty = buildWandalooResult({});
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.items, []);
});

test('execute rejects disallowed urls before any fetch', async () => {
  const sdk = makeSdk();
  let fetched = false;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { fetched = true; throw new Error('must not fetch'); };
  try {
    await assert.rejects(
      execute({ params: { urls: ['https://evil.example/occasion/'] }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'url_not_allowed',
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(fetched, false);
});

test('execute paginates, enriches details and respects maxItems', async () => {
  const sdk = makeSdk();
  const page2Html = LIST_HTML.replaceAll('45362', '45399').replaceAll('toyota-corolla-cross-hybride-occasion-tanger-maroc', 'renault-clio-diesel-occasion-agadir-maroc');
  await withMockFetch((url) => {
    if (url.includes('pg=2')) return page2Html;
    if (url.endsWith('45362.html')) {
      return DETAIL_HTML
        .replace('AUDI Q8 2021', 'TOYOTA Corolla Cross 2021')
        .replace('775.000', '240.000')
        .replace('<p class="information">', '<p class="information">Corolla Cross hybride très propre. ');
    }
    if (url.endsWith('45331.html') || url.endsWith('45399.html')) return DETAIL_HTML;
    return LIST_HTML;
  }, async ({ calls }) => {
    const result = await execute({
      params: { url: DEFAULT_URL, maxItems: 3, maxPages: 2, includeDetails: true },
      ctx: makeCtx(sdk),
    });
    assert.equal(result.site, 'wandaloo');
    assert.equal(result.count, 3);
    assert.equal(result.pages.length, 2);
    assert.equal(result.pages[1], 'https://www.wandaloo.com/occasion/?pg=2');
    assert.equal(result.items[0].raw.detailFetched, true);
    assert.match(result.items[0].text, /Corolla Cross hybride/);
    assert.equal(result.items.length, 3);
    assert.ok(calls[0] === 'https://www.wandaloo.com/occasion/');
  });
});

test('execute maps HTTP errors and empty/structure anomalies to skill error codes', async () => {
  const sdk = makeSdk();

  await withMockFetch(() => ({ status: 429, html: 'slow down' }), async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL, includeDetails: false }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'rate_limited',
    );
  });

  await withMockFetch(() => ({ status: 403, html: 'blocked' }), async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL, includeDetails: false }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'need_human',
    );
  });

  await withMockFetch(() => '<html><head><title>Just a moment...</title></head><body>checking your browser</body></html>', async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL, includeDetails: false }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'need_human',
    );
  });

  await withMockFetch(() => '<html><body><h1>Changed layout</h1></body></html>', async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL, includeDetails: false }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'selector_timeout',
    );
  });

  await withMockFetch(() => '<div id="result"><ul class="items"></ul><p>Aucune annonce ne correspond à votre recherche</p></div>', async () => {
    const result = await execute({ params: { url: DEFAULT_URL, includeDetails: false }, ctx: makeCtx(sdk) });
    assert.equal(result.count, 0);
    assert.deepEqual(result.items, []);
  });

  await withMockFetch(() => { throw new TypeError('network down'); }, async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL, includeDetails: false, timeoutMs: 5000 }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'page_load_timeout',
    );
  });
});
