import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  CURRENCY,
  DEFAULT_URL,
  ParamError,
  buildMegebeyaPageUrl,
  buildMegebeyaResult,
  decodeHtmlEntities,
  detectCondition,
  extractJsonLdNodes,
  inferRelationType,
  isAllowedMegebeyaHost,
  mergeMegebeyaDetail,
  normalizeAdType,
  normalizeParams,
  parseMegebeyaDetailHtml,
  parseMegebeyaListHtml,
  parseMegebeyaUrl,
  parsePostedAt,
  parsePriceText,
  parseVehicleFields,
  stripTags,
  toMegebeyaItem,
} from '../src/lib.mjs';
import { execute, id, version } from '../src/skill.mjs';

const LIST_HTML = `
<div class="row">
  <div class="col-lg-3 col-md-3 col-sm-4 col-xs-6 category-grid-box-1-wrap" id=".holder-160100">
    <div class="category-grid-box-1">
      <div class="image"><a href="https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/"><img width="400" height="300" src="https://www.megebeya.com/wp-content/uploads/2026/12/Toyota-Corolla-E120-3-3-400x300.jpg" class="img-responsive" alt="2003 Toyota Corolla" /></a></div>
      <div class="price-tag">
        <div class="price"><span><span class="mgb-price-amount">3,450,000</span>&nbsp;Birr&nbsp;<span class="mgb-price-type">(Negotiable)</span></span></div>
      </div>
      <div class="short-description-1 clearfix">
        <h3> <a href="https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/">2003 Toyota Corolla</a></h3>
        <div class="seller-phone">
          <a href="tel:+251911616516" class="mgb-tel" aria-label="Call +251 911 616 516">+251 911 616 516</a>
        </div>
        <p>
          <span class="features">
            <span class="years">2003 <span>|</span></span>
            <span class="condition">Used Cars ታርጋ የለጠፈ<span>|</span></span>
            <span class="transmissions">Automatic (AT) <span>|</span></span>
            <span class="type">Sell </span>
          </span>
        </p>
      </div>
      <div class="ad-info-1">
        <div class="ad-info-1-row">
          <span class="ad-info-1-date"><i class="flaticon-calendar"></i>&nbsp; Dec 29, 2026</span>
          <span class="home-card-broker ad-info-1-label">Broker</span>
        </div>
      </div>
    </div>
  </div>
  <div class="col-lg-3 col-md-3 col-sm-4 col-xs-6 category-grid-box-1-wrap" id=".holder-160090">
    <div class="category-grid-box-1">
      <div class="featured-ribbon"><span>Featured</span></div>
      <div class="image"><a href="https://megebeya.com/ad/hyundai-tucson-n-line-2020/"><img width="400" height="300" src="https://www.megebeya.com/wp-content/uploads/2026/12/Hyundai-Tucson-TL-400x300.jpg" class="img-responsive" alt="2020 Hyundai Tucson" /></a></div>
      <div class="price-tag">
        <div class="price"><span><span class="mgb-price-amount">5,800,000</span>&nbsp;Birr&nbsp;<span class="mgb-price-type"></span></span></div>
      </div>
      <div class="short-description-1 clearfix">
        <h3> <a href="https://megebeya.com/ad/hyundai-tucson-n-line-2020/">2020 Hyundai Tucson N-Line</a></h3>
        <p>
          <span class="features">
            <span class="years">2020 <span>|</span></span>
            <span class="condition">Brand New<span>|</span></span>
            <span class="transmissions">Automatic (AT) <span>|</span></span>
            <span class="type">Sell </span>
          </span>
        </p>
      </div>
      <div class="ad-info-1">
        <div class="ad-info-1-row">
          <span class="ad-info-1-date"><i class="flaticon-calendar"></i>&nbsp; Dec 28, 2026</span>
          <span class="home-card-broker ad-info-1-label">Owner</span>
        </div>
      </div>
    </div>
  </div>
</div>`;

const DETAIL_HTML = `
<!doctype html><html><head>
<meta name="description" content="Buy a 2003 Toyota Corolla E120 1.3L Automatic in Addis Ababa. Champagne Metallic (586), GCC spec, LHD conversion, bank loan options." />
<script type="application/ld+json">
{"@context":"https://schema.org","@graph":[{"@type":"WebPage","@id":"https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/","url":"https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/","name":"2003 Corolla 1.3L Automatic (E120) for Sale | Megebeya.com","datePublished":"2026-12-29T14:19:24+00:00","dateModified":"2026-12-29T14:19:33+00:00","description":"Buy a 2003 Toyota Corolla E120 1.3L Automatic in Addis Ababa."}]}
</script>
</head><body>
  <h1>2003 Toyota Corolla</h1>
  <div class="price-line"><span class="mgb-price-amount">3,450,000</span>&nbsp;Birr&nbsp;<span class="mgb-price-type">(Negotiable)</span></div>
  <div class="megebeya-terms">
    <div class="terms-details"><span><strong>Date</strong> :</span> December 29, 2026 </div>
    <div class="terms-details"><span><strong>Mileage</strong> :</span> 120,000 km </div>
    <div class="terms-details"><span><strong>Condition</strong> :</span> Used Cars ታርጋ የለጠፈ </div>
    <div class="terms-details"><span><strong>Type</strong> :</span> Sell </div>
    <div class="terms-details"><span><strong>Year</strong> :</span> 2003 </div>
    <div class="terms-details"><span><strong>Body Type</strong> :</span> Sedan </div>
    <div class="terms-details"><span><strong>Transmission</strong> :</span> Automatic (AT) </div>
    <div class="terms-details"><span><strong>Engine Size</strong> :</span> 1.3 </div>
    <div class="terms-details"><span><strong>Engine Type</strong> :</span> Petrol </div>
    <div class="terms-details"><span><strong>Color</strong> :</span> Khaki </div>
  </div>
  <div class="desc-points">
    <p>2003 Toyota Corolla E120 1.3L Automatic Sedan for Sale in Addis Ababa<br />This 2003 Toyota Corolla E120 is available for sale in Addis Ababa through Megebeya.com.</p>
  </div>
</body></html>`;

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
  assert.equal(id, 'megebeya.listing_collect');
  assert.equal(version, '0.1.2');
  assert.equal(CURRENCY, 'ETB');
  assert.equal(DEFAULT_URL, 'https://megebeya.com/ad_condition/used-cars/');
  assert.deepEqual([...ALLOWED_HOSTS], ['megebeya.com', 'www.megebeya.com']);
});

test('allowed hosts only cover megebeya.com', () => {
  assert.equal(isAllowedMegebeyaHost('megebeya.com'), true);
  assert.equal(isAllowedMegebeyaHost('WWW.MEGEBEYA.COM'), true);
  for (const host of ['megebeya.com.evil.example', 'mekina.net', '']) {
    assert.equal(isAllowedMegebeyaHost(host), false, host);
  }
});

test('parseMegebeyaUrl validates host/protocol/credentials/path and classifies list vs detail', () => {
  const list = parseMegebeyaUrl('https://megebeya.com/ad_condition/used-cars/');
  assert.equal(list.kind, 'list');
  assert.equal(list.pageNumber, 1);

  const page2 = parseMegebeyaUrl('https://megebeya.com/ad_condition/used-cars/page/2/');
  assert.equal(page2.kind, 'list');
  assert.equal(page2.pageNumber, 2);

  const detail = parseMegebeyaUrl('https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/');
  assert.equal(detail.kind, 'detail');
  assert.equal(detail.slug, '2003-corolla-1-3l-automatic-e120-addis-ababa');

  for (const raw of [
    'https://megebeya.com/',
    'https://megebeya.com/wp-admin/',
    'https://megebeya.com/ad/',
    'https://megebeya.com/ad/a/b/',
    'https://megebeya.com.evil.example/ad_condition/used-cars/',
    'ftp://megebeya.com/ad_condition/used-cars/',
    'https://user:pass@megebeya.com/ad_condition/used-cars/',
    'https://megebeya.com:8443/ad_condition/used-cars/',
    'not a url',
    '',
    null,
  ]) {
    assert.throws(() => parseMegebeyaUrl(raw), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    }, `should reject ${raw}`);
  }
});

test('buildMegebeyaPageUrl builds /page/N/ paths', () => {
  assert.equal(buildMegebeyaPageUrl('https://megebeya.com/ad_condition/used-cars/', 1), 'https://megebeya.com/ad_condition/used-cars/');
  assert.equal(buildMegebeyaPageUrl('https://megebeya.com/ad_condition/used-cars/', 2), 'https://megebeya.com/ad_condition/used-cars/page/2/');
  assert.equal(buildMegebeyaPageUrl('https://megebeya.com/ad_condition/used-cars/page/2/', 3), 'https://megebeya.com/ad_condition/used-cars/page/3/');
  assert.equal(buildMegebeyaPageUrl('https://megebeya.com/ad_condition/new-cars', 4), 'https://megebeya.com/ad_condition/new-cars/page/4/');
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
    url: 'https://megebeya.com/ad_condition/used-cars/',
    urls: ['https://megebeya.com/ad_condition/used-cars/', 'https://megebeya.com/ad/hyundai-tucson-n-line-2020/'],
    maxItems: 999,
    maxPages: 0,
    includeDetails: false,
    headless: false,
    timeoutMs: 1,
  });
  assert.deepEqual(p.urls, [
    'https://megebeya.com/ad_condition/used-cars/',
    'https://megebeya.com/ad/hyundai-tucson-n-line-2020/',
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
  assert.throws(() => normalizeParams({ urls: ['https://evil.example/ad_condition/used-cars/'] }), (error) => error.code === 'url_not_allowed');
});

test('price parsing handles Birr formats and placeholders', () => {
  assert.deepEqual(parsePriceText('3,450,000 Birr (Negotiable)', { defaultCurrency: 'ETB' }), { amount: 3450000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('ETB 2,800,000', { defaultCurrency: 'ETB' }), { amount: 2800000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('1 550 000 Birr', { defaultCurrency: 'ETB' }), { amount: 1550000, currency: 'ETB' });
  assert.deepEqual(parsePriceText('Contact Seller', { defaultCurrency: 'ETB' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('Price on request', { defaultCurrency: 'ETB' }), { amount: null, currency: null });
  assert.deepEqual(parsePriceText('', { defaultCurrency: 'ETB' }), { amount: null, currency: null });
});

test('vehicle fields, condition, relation type and posted-at parsing', () => {
  assert.deepEqual(parseVehicleFields('2003 Toyota Corolla'), { brand: 'Toyota', model: 'Corolla', year: 2003 });
  assert.deepEqual(parseVehicleFields('2020 Hyundai Tucson N-Line'), { brand: 'Hyundai', model: 'Tucson N-Line', year: 2020 });
  assert.deepEqual(parseVehicleFields('1991 Toyota Corolla 5-Door Hatchback'), { brand: 'Toyota', model: 'Corolla', year: 1991 });
  assert.equal(detectCondition('Used Cars ታርጋ የለጠፈ'), 'used');
  assert.equal(detectCondition('Brand New'), 'new');
  assert.equal(detectCondition(''), null);
  assert.equal(normalizeAdType('Sell'), 'sell');
  assert.equal(normalizeAdType('Buy'), 'buy');
  assert.equal(normalizeAdType(''), null);
  assert.equal(inferRelationType('2003 Toyota Corolla').relationType, 'sell');
  assert.equal(inferRelationType('Wanted Toyota Corolla').relationType, 'buy');
  assert.equal(inferRelationType('Wholesale fleet order').relationType, 'procurement');

  assert.equal(parsePostedAt('Dec 29, 2026'), new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('December 29, 2026'), new Date(Date.UTC(2026, 11, 29, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt('2026-12-29T14:19:24+00:00'), '2026-12-29T14:19:24.000Z');
  assert.equal(parsePostedAt('2 days ago', { now: Date.UTC(2026, 11, 30, 12, 0, 0) }), new Date(Date.UTC(2026, 11, 28, 12, 0, 0)).toISOString());
  assert.equal(parsePostedAt(''), null);
});

test('HTML helpers decode entities and strip tags', () => {
  assert.equal(stripTags(' <span>3,450,000</span>&nbsp;Birr '), '3,450,000 Birr');
  assert.equal(decodeHtmlEntities('A &amp; B &eacute;t&eacute; &#039;ok&#39;'), "A & B été 'ok'");
  assert.equal(extractJsonLdNodes('<script type="application/ld+json">{"@type":"WebPage","name":"x"}</script>').length, 1);
});

test('parseMegebeyaListHtml extracts cards', () => {
  const snapshot = parseMegebeyaListHtml(LIST_HTML, { baseUrl: DEFAULT_URL });
  assert.equal(snapshot.hasListingDom, true);
  assert.equal(snapshot.emptyHint, false);
  assert.equal(snapshot.cards.length, 2);
  const [first, second] = snapshot.cards;
  assert.equal(first.url, 'https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/');
  assert.equal(first.listingId, '160100');
  assert.equal(first.title, '2003 Toyota Corolla');
  assert.equal(first.priceText, '3,450,000 Birr (Negotiable)');
  assert.equal(first.priceType, '(Negotiable)');
  assert.equal(first.year, 2003);
  assert.equal(first.conditionText, 'Used Cars ታርጋ የለጠፈ');
  assert.equal(first.transmission, 'Automatic (AT)');
  assert.equal(first.adType, 'Sell');
  assert.equal(first.postedAtText, 'Dec 29, 2026');
  assert.equal(first.sellerType, 'Broker');
  assert.equal(first.phone, '+251911616516');
  assert.equal(first.imageUrl, 'https://www.megebeya.com/wp-content/uploads/2026/12/Toyota-Corolla-E120-3-3-400x300.jpg');
  assert.equal(second.title, '2020 Hyundai Tucson N-Line');
  assert.equal(second.featured, 'Featured');
  assert.equal(second.sellerType, 'Owner');

  const empty = parseMegebeyaListHtml('<div class="ads-wrapper"><p>No ads found</p></div>');
  assert.equal(empty.cards.length, 0);
  assert.equal(empty.emptyHint, true);
});

test('parseMegebeyaDetailHtml extracts detail fields and merges with the list card', () => {
  const detailUrl = 'https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/';
  const detail = parseMegebeyaDetailHtml(DETAIL_HTML, detailUrl);
  assert.equal(detail.title, '2003 Toyota Corolla');
  assert.equal(detail.priceText, '3,450,000 Birr');
  assert.equal(detail.postedAtIso, '2026-12-29T14:19:24+00:00');
  assert.equal(detail.postedAtText, 'December 29, 2026');
  assert.equal(detail.city, 'Addis Ababa');
  assert.equal(detail.mileage, '120,000 km');
  assert.equal(detail.conditionText, 'Used Cars ታርጋ የለጠፈ');
  assert.equal(detail.adType, 'Sell');
  assert.equal(detail.year, 2003);
  assert.equal(detail.bodyType, 'Sedan');
  assert.equal(detail.transmission, 'Automatic (AT)');
  assert.equal(detail.engineSize, '1.3');
  assert.equal(detail.fuel, 'Petrol');
  assert.equal(detail.color, 'Khaki');
  assert.match(detail.description, /2003 Toyota Corolla E120 1\.3L Automatic Sedan for Sale in Addis Ababa/);
  assert.equal(detail.detailFetched, true);

  const listCard = parseMegebeyaListHtml(LIST_HTML).cards[0];
  const merged = mergeMegebeyaDetail(listCard, detail);
  assert.equal(merged.title, '2003 Toyota Corolla');
  assert.equal(merged.priceText, '3,450,000 Birr (Negotiable)');
  assert.equal(merged.city, 'Addis Ababa');
  assert.equal(merged.sellerType, 'Broker');
  assert.equal(merged.detailFetched, true);
});

test('toMegebeyaItem maps unified fields without fabricating missing values', () => {
  const card = parseMegebeyaListHtml(LIST_HTML).cards[0];
  const detail = parseMegebeyaDetailHtml(DETAIL_HTML, card.url);
  const item = toMegebeyaItem(mergeMegebeyaDetail(card, detail));
  assert.equal(item.site, 'megebeya');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, 'https://megebeya.com/ad/2003-corolla-1-3l-automatic-e120-addis-ababa/');
  assert.equal(item.evidenceUrl, item.url);
  assert.equal(item.postedAt, '2026-12-29T14:19:24.000Z');
  assert.equal(item.authorName, null);
  assert.equal(item.authorUrl, null);
  assert.equal(item.countryCode, 'ET');
  assert.equal(item.language, 'en');
  assert.match(item.text, /available for sale in Addis Ababa/);
  assert.equal(item.title, '2003 Toyota Corolla');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Corolla');
  assert.equal(item.year, 2003);
  assert.equal(item.price, 3450000);
  assert.equal(item.currency, 'ETB');
  assert.equal(item.condition, 'used');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.8);
  assert.equal(item.raw.city, 'Addis Ababa');
  assert.equal(item.raw.mileage, '120,000 km');
  assert.equal(item.raw.fuel, 'Petrol');
  assert.equal(item.raw.priceText, '3,450,000 Birr (Negotiable)');
  assert.equal(item.raw.detailFetched, true);

  const listOnly = toMegebeyaItem(parseMegebeyaListHtml(LIST_HTML).cards[1]);
  assert.equal(listOnly.brand, 'Hyundai');
  assert.equal(listOnly.model, 'Tucson N-Line');
  assert.equal(listOnly.year, 2020);
  assert.equal(listOnly.price, 5800000);
  assert.equal(listOnly.currency, 'ETB');
  assert.equal(listOnly.condition, 'new');
  assert.equal(listOnly.text, '2020 Hyundai Tucson N-Line');

  const noPrice = toMegebeyaItem({ url: 'https://megebeya.com/ad/x/', title: '2003 Toyota Corolla', priceText: 'Contact Seller' });
  assert.equal(noPrice.price, null);
  assert.equal(noPrice.currency, null);

  const offsite = toMegebeyaItem({ url: 'https://evil.example/ad/x/', title: 'Toyota' });
  assert.equal(offsite.url, null);
});

test('buildMegebeyaResult returns the unified output shape', () => {
  const items = [toMegebeyaItem(parseMegebeyaListHtml(LIST_HTML).cards[0])];
  const result = buildMegebeyaResult({ items, urls: [DEFAULT_URL], pages: [DEFAULT_URL] });
  assert.equal(result.site, 'megebeya');
  assert.equal(result.count, 1);
  assert.equal(result.url, DEFAULT_URL);
  assert.deepEqual(result.urls, [DEFAULT_URL]);
  assert.deepEqual(result.pages, [DEFAULT_URL]);
  const empty = buildMegebeyaResult({});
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
      execute({ params: { urls: ['https://evil.example/ad_condition/used-cars/'] }, ctx: makeCtx(sdk) }),
      (error) => error.code === 'url_not_allowed',
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(fetched, false);
});

test('execute paginates, enriches details and respects maxItems', async () => {
  const sdk = makeSdk();
  const page2Html = LIST_HTML.replaceAll('2003-corolla-1-3l-automatic-e120-addis-ababa', '2010-toyota-hilux-vigo-extra-cab-4wd-for-sale-ethiopia')
    .replaceAll('2003 Toyota Corolla', '2010 Toyota Hilux Vigo')
    .replaceAll('3,450,000', '6,350,000');
  await withMockFetch((url) => {
    if (url.includes('/page/2/')) return page2Html;
    if (url.includes('/ad/')) return DETAIL_HTML;
    return LIST_HTML;
  }, async ({ calls }) => {
    const result = await execute({
      params: { url: DEFAULT_URL, maxItems: 3, maxPages: 2, includeDetails: true },
      ctx: makeCtx(sdk),
    });
    assert.equal(result.site, 'megebeya');
    assert.equal(result.count, 3);
    assert.equal(result.pages.length, 2);
    assert.equal(result.pages[1], 'https://megebeya.com/ad_condition/used-cars/page/2/');
    assert.equal(result.items[0].raw.detailFetched, true);
    assert.equal(result.items[0].raw.city, 'Addis Ababa');
    assert.equal(result.items[0].postedAt, '2026-12-29T14:19:24.000Z');
    assert.equal(result.items.length, 3);
    assert.equal(calls[0], 'https://megebeya.com/ad_condition/used-cars/');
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

  await withMockFetch(() => '<div class="ads-wrapper"><p>No ads found</p></div>', async () => {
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
