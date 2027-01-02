import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  CURRENCY,
  DEFAULT_URL,
  ParamError,
  buildChekiPageUrl,
  buildChekiResult,
  decodeHtmlEntities,
  detectCondition,
  extractJsonLdNodes,
  inferRelationType,
  isAllowedChekiHost,
  normalizeParams,
  normalizeVehicleKey,
  parseChekiCards,
  parseChekiListHtml,
  parseChekiUrl,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  stripTags,
  toChekiItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const LIST_HTML = `<!doctype html><html><head>
<script type="application/ld+json">
  {
    "@context": "http://schema.org",
    "@type": "ItemList",
    "url": "https://cheki.com.gh/cars",
    "name": "All Cars for Sale in Ghana",
    "numberOfItems": 2,
    "itemListElement": [
      {
        "@type": "ListItem",
        "position": 1,
        "name": "Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider",
        "url": "https://cheki.com.gh/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6"
      },
      {
        "@type": "ListItem",
        "position": 2,
        "name": "Hyundai Tucson",
        "url": "https://cheki.com.gh/vehicle/hyundai-tucson-dn4jv2"
      }
    ]
  }
</script>
</head><body>
<ul class="listing-unit__container">
  <li data-listing-id="2161539" data-listing-title="Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider" class="listing-unit metrics-see-more-vehicle-details-tol default-listing-unit">
    <div class="listing-unit__image-container">
      <img class="view-desktop" data-lazy="https://cheki.com.gh/m/1_inventory2161539_1587987701.jpg" alt="Toyota Hilux" />
    </div>
    <div class="card-main">
      <a href="/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6"><span class="card-header ellipses"><span class="ellipses">2019 Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider</span></span></a>
      <ul class="card-features">
        <li class="ellipses location-container"><span>Accra</span></li>
        <li class="ellipses"><span>Automatic</span></li>
        <li class="ellipses"><span>Grey</span></li>
        <li class="ellipses"><span>Brand New</span></li>
        <li class="ellipses"><span>2019</span></li>
        <li class="ellipses"><span>Diesel</span></li>
      </ul>
    </div>
    <div class="right-side-desktop-card">
      <a href="/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6"><h2 class="listing-price">¢309,400</h2></a>
      <h4 class="label">Negotiable</h4>
    </div>
    <div class="listing-unit__cta-container show-contact-btn">
      <div data-listing-id="2161539" data-listing-title="Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider" data-vehicle-url="https://cheki.com.gh/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6" data-dealer-title="Swiss Group Limited" data-dealer-phone="+233500888880" class="listing-unit__cta">SHOW CONTACT</div>
    </div>
  </li>
  <script>OAM.ready(function () {});</script>
  <li data-listing-id="2221018" data-listing-title="Hyundai Tucson" class="listing-unit">
    <div class="listing-unit__image-container">
      <img class="view-desktop" data-lazy="https://cheki.com.gh/m/1_inventory2221018_1596464653.jpg" alt="Hyundai Tucson" />
    </div>
    <div class="card-main">
      <a href="/vehicle/hyundai-tucson-dn4jv2"><span class="card-header ellipses"><span class="ellipses">2018 Hyundai Tucson</span></span></a>
      <ul class="card-features">
        <li class="ellipses location-container"><span>Accra</span></li>
        <li class="ellipses"><span>Automatic</span></li>
        <li class="ellipses"><span>White</span></li>
        <li class="ellipses"><span>Foreign Used</span></li>
        <li class="ellipses"><span>2018</span></li>
        <li class="ellipses"><span>Petrol</span></li>
      </ul>
    </div>
    <div class="right-side-desktop-card">
      <a href="/vehicle/hyundai-tucson-dn4jv2"><h2 class="listing-price">¢130,000</h2></a>
      <h4 class="label">Negotiable</h4>
    </div>
    <div class="listing-unit__cta-container">
      <div data-vehicle-url="https://cheki.com.gh/vehicle/hyundai-tucson-dn4jv2" data-dealer-title="Aniropa Autos" data-dealer-phone="+233243023952" class="listing-unit__cta">SHOW CONTACT</div>
    </div>
  </li>
</ul>
</body></html>`;

const JSONLD_ONLY_HTML = `<html><head>
<script type="application/ld+json">
{"@context":"http://schema.org","@type":"ItemList","numberOfItems":1,"itemListElement":[
  {"@type":"ListItem","position":1,"name":"2017 Honda Civic","url":"https://cheki.com.gh/vehicle/honda-civic-abc123"}
]}
</script></head><body><p>No listing markup here</p></body></html>`;

const CARD_ONLY_HTML = `<html><body><ul class="listing-unit__container">
  <li data-listing-id="1" data-listing-title="Kia Sportage" class="listing-unit">
    <a href="/vehicle/kia-sportage-xyz"><span class="card-header ellipses"><span class="ellipses">2020 Kia Sportage</span></span></a>
    <ul class="card-features"><li><span>Kumasi</span></li><li><span>Manual</span></li><li><span>Blue</span></li><li><span>Used</span></li><li><span>2020</span></li><li><span>Petrol</span></li></ul>
    <h2 class="listing-price">¢88,000</h2>
    <div data-dealer-title="Kumasi Motors" class="listing-unit__cta">SHOW CONTACT</div>
  </li>
</ul></body></html>`;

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
  assert.equal(id, 'cheki.listing_collect');
  assert.equal(version, '0.1.2');
  assert.equal(CURRENCY, 'GHS');
  assert.equal(DEFAULT_URL, 'https://cheki.com.gh/cars');
  assert.deepEqual([...ALLOWED_HOSTS], ['cheki.com.gh', 'www.cheki.com.gh']);
});

test('allowed hosts only cover cheki.com.gh', () => {
  assert.equal(isAllowedChekiHost('cheki.com.gh'), true);
  assert.equal(isAllowedChekiHost('WWW.CHEKI.COM.GH'), true);
  for (const host of ['cheki.com.gh.evil.example', 'cheki.co.ke', 'cheki.com.ng', '']) {
    assert.equal(isAllowedChekiHost(host), false, host);
  }
});

test('parseChekiUrl validates host/protocol/credentials/path and rejects detail pages', () => {
  const list = parseChekiUrl('https://cheki.com.gh/cars');
  assert.equal(list.pageNumber, 1);
  assert.equal(parseChekiUrl('https://cheki.com.gh/cars?page=2').pageNumber, 2);
  assert.equal(parseChekiUrl('https://www.cheki.com.gh/cars/toyota').pageNumber, 1);

  for (const raw of [
    'https://cheki.com.gh/vehicle/hyundai-tucson-dn4jv2',
    'https://cheki.com.gh/',
    'https://cheki.com.gh/trucks',
    'https://cheki.com.gh.evil.example/cars',
    'ftp://cheki.com.gh/cars',
    'https://user:pass@cheki.com.gh/cars',
    'https://cheki.com.gh:8443/cars',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseChekiUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('buildChekiPageUrl sets page param while preserving others', () => {
  assert.equal(buildChekiPageUrl('https://cheki.com.gh/cars', 1), 'https://cheki.com.gh/cars');
  assert.equal(buildChekiPageUrl('https://cheki.com.gh/cars', 2), 'https://cheki.com.gh/cars?page=2');
  assert.equal(buildChekiPageUrl('https://cheki.com.gh/cars?page=2', 3), 'https://cheki.com.gh/cars?page=3');
  assert.equal(buildChekiPageUrl('https://cheki.com.gh/cars?brand=toyota', 4), 'https://cheki.com.gh/cars?brand=toyota&page=4');
});

test('normalizeParams defaults, clamps and validates', () => {
  const defaults = normalizeParams({});
  assert.deepEqual(defaults.urls, [DEFAULT_URL]);
  assert.equal(defaults.maxItems, 20);
  assert.equal(defaults.maxPages, 1);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 120000);

  const p = normalizeParams({
    url: 'https://cheki.com.gh/cars',
    urls: ['https://cheki.com.gh/cars', 'https://www.cheki.com.gh/cars?page=2'],
    maxItems: 999,
    maxPages: 0,
    headless: false,
    timeoutMs: 1,
  });
  assert.deepEqual(p.urls, ['https://cheki.com.gh/cars', 'https://www.cheki.com.gh/cars?page=2']);
  assert.equal(p.maxItems, 200);
  assert.equal(p.maxPages, 1);
  assert.equal(p.headless, false);
  assert.equal(p.timeoutMs, 5000);
  assert.equal(normalizeParams({ maxItems: 0, maxPages: 99 }).maxPages, 20);

  assert.throws(() => normalizeParams({ headless: 'yes' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: 'not-array' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: Array.from({ length: 21 }, () => DEFAULT_URL) }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ urls: ['https://evil.example/cars'] }), (error) => error.code === 'url_not_allowed');
});

test('price parsing handles Ghana cedi formats and placeholders', () => {
  assert.deepEqual(parsePriceText('¢309,400', { defaultCurrency: 'GHS' }), { amount: 309400, currency: 'GHS' });
  assert.deepEqual(parsePriceText('GH₵309,400', { defaultCurrency: 'GHS' }), { amount: 309400, currency: 'GHS' });
  assert.deepEqual(parsePriceText('GH¢ 44,000', { defaultCurrency: 'GHS' }), { amount: 44000, currency: 'GHS' });
  assert.deepEqual(parsePriceText('GHS 44,000', { defaultCurrency: 'GHS' }), { amount: 44000, currency: 'GHS' });
  assert.deepEqual(parsePriceText('Call for price', { defaultCurrency: 'GHS' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('Negotiable', { defaultCurrency: 'GHS' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('', { defaultCurrency: 'GHS' }), { amount: null, currency: null });
});

test('vehicle fields, condition, relation type and posted-at parsing', () => {
  assert.deepEqual(parseVehicleFields('Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider'), { brand: 'Toyota', model: 'Hilux', year: null });
  assert.deepEqual(parseVehicleFields('2018 Hyundai Tucson'), { brand: 'Hyundai', model: 'Tucson', year: 2018 });
  assert.deepEqual(parseVehicleFields('Land Rover Range Rover'), { brand: 'Land Rover', model: 'Range Rover', year: null });
  assert.equal(detectCondition('Brand New'), 'new');
  assert.equal(detectCondition('Foreign Used'), 'used');
  assert.equal(detectCondition(''), null);
  assert.equal(inferRelationType('2019 Toyota Hilux').relationType, 'sell');
  assert.equal(inferRelationType('Looking for a Hilux').relationType, 'buy');
  assert.equal(inferRelationType('Wholesale fleet order').relationType, 'procurement');
  assert.equal(parsePostedAt('Dec 29, 2026'), new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('2026-12-29T14:19:24+00:00'), '2026-12-29T14:19:24.000Z');
  assert.equal(parsePostedAt(''), null);
});

test('HTML helpers decode entities and normalize vehicle keys', () => {
  assert.equal(stripTags(' <h2>¢309,400</h2> '), '¢309,400');
  assert.equal(decodeHtmlEntities('A &amp; B &eacute;'), 'A & B é');
  assert.equal(extractJsonLdNodes('<script type="application/ld+json">{"@type":"ItemList","itemListElement":[]}</script>').length, 1);
  assert.equal(normalizeVehicleKey('https://cheki.com.gh/vehicle/x/'), 'cheki.com.gh/vehicle/x');
  assert.equal(normalizeVehicleKey('https://cheki.com.gh/vehicle/x?ref=1'), 'cheki.com.gh/vehicle/x');
});

test('parseChekiCards extracts card enrichment fields', () => {
  const cards = parseChekiCards(LIST_HTML, { baseUrl: DEFAULT_URL });
  assert.equal(cards.length, 2);
  const [first, second] = cards;
  assert.equal(first.url, 'https://cheki.com.gh/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6');
  assert.equal(first.listingId, '2161539');
  assert.equal(first.title, '2019 Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider');
  assert.equal(first.priceText, '¢309,400');
  assert.equal(first.priceLabel, 'Negotiable');
  assert.equal(first.city, 'Accra');
  assert.equal(first.transmission, 'Automatic');
  assert.equal(first.color, 'Grey');
  assert.equal(first.conditionText, 'Brand New');
  assert.equal(first.year, 2019);
  assert.equal(first.fuel, 'Diesel');
  assert.equal(first.dealerName, 'Swiss Group Limited');
  assert.equal(first.dealerPhone, '+233500888880');
  assert.equal(first.imageUrl, 'https://cheki.com.gh/m/1_inventory2161539_1587987701.jpg');
  assert.equal(second.title, '2018 Hyundai Tucson');
  assert.equal(second.conditionText, 'Foreign Used');
  assert.equal(second.dealerName, 'Aniropa Autos');
});

test('parseChekiListHtml uses JSON-LD ItemList as primary and merges card enrichment', () => {
  const snapshot = parseChekiListHtml(LIST_HTML, { baseUrl: DEFAULT_URL });
  assert.equal(snapshot.hasJsonLd, true);
  assert.equal(snapshot.numberOfItems, 2);
  assert.equal(snapshot.hasListingDom, true);
  assert.equal(snapshot.emptyHint, false);
  assert.equal(snapshot.cards.length, 2);
  const [first, second] = snapshot.cards;
  assert.equal(first.url, 'https://cheki.com.gh/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6');
  assert.equal(first.title, 'Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider');
  assert.equal(first.priceText, '¢309,400');
  assert.equal(first.year, 2019);
  assert.equal(first.source, 'jsonld+card');
  assert.equal(second.title, 'Hyundai Tucson');
  assert.equal(second.priceText, '¢130,000');
  assert.equal(second.source, 'jsonld+card');
});

test('parseChekiListHtml falls back to JSON-LD-only or card-only pages', () => {
  const jsonldOnly = parseChekiListHtml(JSONLD_ONLY_HTML, { baseUrl: DEFAULT_URL });
  assert.equal(jsonldOnly.cards.length, 1);
  assert.equal(jsonldOnly.cards[0].title, '2017 Honda Civic');
  assert.equal(jsonldOnly.cards[0].priceText, null);
  assert.equal(jsonldOnly.cards[0].source, 'jsonld');

  const cardOnly = parseChekiListHtml(CARD_ONLY_HTML, { baseUrl: DEFAULT_URL });
  assert.equal(cardOnly.hasJsonLd, false);
  assert.equal(cardOnly.cards.length, 1);
  assert.equal(cardOnly.cards[0].title, '2020 Kia Sportage');
  assert.equal(cardOnly.cards[0].priceText, '¢88,000');
  assert.equal(cardOnly.cards[0].source, 'card');

  const empty = parseChekiListHtml('<script type="application/ld+json">{"@type":"ItemList","itemListElement":[]}</script><p>No cars found</p>');
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.emptyHint, true);
});

test('toChekiItem maps unified fields without fabricating missing values', () => {
  const card = parseChekiListHtml(LIST_HTML).cards[0];
  const item = toChekiItem(card);
  assert.equal(item.site, 'cheki');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://cheki.com.gh/vehicle/toyota-hilux-30-d-4d-double-cab-4x4-raider-2g0pp6');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.postedAt, null);
  assert.equal(item.authorName, 'Swiss Group Limited');
  assert.equal(item.authorUrl, null);
  assert.equal(item.countryCode, 'GH');
  assert.equal(item.language, 'en');
  assert.equal(item.text, 'Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider');
  assert.equal(item.title, 'Toyota Hilux 3.0 D-4D Double Cab 4x4 Raider');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Hilux');
  assert.equal(item.year, 2019);
  assert.equal(item.price, 309400);
  assert.equal(item.currency, 'GHS');
  assert.equal(item.condition, 'new');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.75);
  assert.equal(item.raw.listingId, '2161539');
  assert.equal(item.raw.city, 'Accra');
  assert.equal(item.raw.priceText, '¢309,400');
  assert.equal(item.raw.source, 'jsonld+card');

  const jsonldOnly = toChekiItem(parseChekiListHtml(JSONLD_ONLY_HTML).cards[0]);
  assert.equal(jsonldOnly.price, null);
  assert.equal(jsonldOnly.currency, null);
  assert.equal(jsonldOnly.authorName, null);
  assert.equal(jsonldOnly.condition, null);
  assert.equal(jsonldOnly.year, 2017);
  assert.equal(jsonldOnly.brand, 'Honda');
  assert.equal(jsonldOnly.model, 'Civic');

  const offsite = toChekiItem({ url: 'https://evil.example/vehicle/x', title: 'Toyota' });
  assert.equal(offsite.url, null);
});

test('buildChekiResult returns the unified output shape', () => {
  const items = [toChekiItem(parseChekiListHtml(LIST_HTML).cards[0])];
  const result = buildChekiResult({ items, urls: [DEFAULT_URL], pages: [DEFAULT_URL] });
  assert.equal(result.site, 'cheki');
  assert.equal(result.count, 1);
  assert.equal(result.url, DEFAULT_URL);
  assert.deepEqual(result.urls, [DEFAULT_URL]);
  assert.deepEqual(result.pages, [DEFAULT_URL]);
  const empty = buildChekiResult({});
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
      execute({ params: { urls: ['https://cheki.com.gh/vehicle/hyundai-tucson-dn4jv2'] }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'url_not_allowed',
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(fetched, false);
});

test('execute paginates and respects maxItems/maxPages', async () => {
  const sdk = makeSdk();
  const page2Html = JSONLD_ONLY_HTML;
  await withMockFetch((url) => {
    if (url.includes('page=2')) return page2Html;
    return LIST_HTML;
  }, async ({ calls }) => {
    const result = await execute({
      params: { url: DEFAULT_URL, maxItems: 3, maxPages: 2 },
      ctx: makeCtx(sdk),
    });
    assert.equal(result.site, 'cheki');
    assert.equal(result.count, 3);
    assert.equal(result.pages.length, 2);
    assert.equal(result.pages[1], 'https://cheki.com.gh/cars?page=2');
    assert.equal(result.items[0].price, 309400);
    assert.equal(result.items[0].currency, 'GHS');
    assert.equal(result.items[2].url, 'https://cheki.com.gh/vehicle/honda-civic-abc123');
    assert.equal(calls[0], 'https://cheki.com.gh/cars');
  });
});

test('execute maps HTTP errors and empty/structure anomalies to skill error codes', async () => {
  const sdk = makeSdk();

  await withMockFetch(() => ({ status: 429, html: 'slow down' }), async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'rate_limited',
    );
  });

  await withMockFetch(() => ({ status: 403, html: 'blocked' }), async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'need_human',
    );
  });

  await withMockFetch(() => '<html><head><title>Just a moment...</title></head><body>checking your browser</body></html>', async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'need_human',
    );
  });

  await withMockFetch(() => '<html><body><h1>Changed layout</h1></body></html>', async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'selector_timeout',
    );
  });

  await withMockFetch(() => '<script type="application/ld+json">{"@type":"ItemList","itemListElement":[]}</script><p>No cars found</p>', async () => {
    const result = await execute({ params: { url: DEFAULT_URL }, ctx: makeCtx(sdk) });
    assert.equal(result.count, 0);
    assert.deepEqual(result.items, []);
  });

  await withMockFetch(() => { throw new TypeError('network down'); }, async () => {
    await assert.rejects(
      execute({ params: { url: DEFAULT_URL, timeoutMs: 5000 }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'page_load_timeout',
    );
  });
});
