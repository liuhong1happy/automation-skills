import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  MAX_ITEMS_DEFAULT,
  ParamError,
  TIMEOUT_DEFAULT_MS,
  buildCollectResult,
  detectCondition,
  inferRelationType,
  inferReplyRelationType,
  isAllowedJijiHost,
  normalizeListing,
  normalizeParams,
  normalizePrice,
  normalizeReply,
  parseJijiUrl,
  parsePostedAt,
  parseVehicleFields,
  toListingItem,
} from '../src/lib.mjs';
import { id, version } from '../src/skill.mjs';

test('identity: id and version match the package', () => {
  assert.equal(id, 'jiji.listing_collect');
  assert.equal(version, '0.2.0');
});

test('parseJijiUrl 只放行 jiji.ng / www.jiji.ng', () => {
  const ok = [
    'https://jiji.ng/cars',
    'http://www.jiji.ng/lagos/cars?page=2',
    'https://www.jiji.ng/lagos/cars/toyota-camry-2015-123456789',
  ];
  for (const raw of ok) {
    const parsed = parseJijiUrl(raw);
    assert.match(parsed.url, /^https?:\/\/(www\.)?jiji\.ng\//);
    assert.ok(ALLOWED_HOSTS.includes(parsed.hostname));
  }

  const rejected = [
    'https://jiji.com.ng/cars',
    'https://evil.jiji.ng/cars',
    'https://jiji.ng.evil.example/cars',
    'https://sub.jiji.ng/cars',
    'ftp://jiji.ng/cars',
    'https://user:pass@jiji.ng/cars',
    'https://jiji.ng:8443/cars',
    'not a url',
    '',
    null,
  ];
  for (const raw of rejected) {
    assert.throws(
      () => parseJijiUrl(raw),
      (error) => error instanceof ParamError && error.code === 'url_not_allowed',
      `should reject ${raw}`,
    );
  }
});

test('isAllowedJijiHost 大小写不敏感', () => {
  assert.equal(isAllowedJijiHost('JIJI.NG'), true);
  assert.equal(isAllowedJijiHost('www.Jiji.ng'), true);
  assert.equal(isAllowedJijiHost('jiji.ng.example.com'), false);
});

test('normalizePrice 归一价格与币种', () => {
  assert.deepEqual(normalizePrice('₦1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice(1250000), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('1.2m'), { amount: 1200000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('1.2M'), { amount: 1200000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('NGN 1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('₦ 1.25 million'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('2k'), { amount: 2000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('1.5 billion'), { amount: 1500000000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('$12,000'), { amount: 12000, currency: 'USD' });
  assert.deepEqual(normalizePrice('₦1.2m - ₦1.5m'), { amount: 1200000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('₦0'), { amount: 0, currency: 'NGN' });

  assert.deepEqual(normalizePrice(''), { amount: null, currency: null });
  assert.deepEqual(normalizePrice('call for price'), { amount: null, currency: null });
  assert.deepEqual(normalizePrice(-5), { amount: null, currency: null });
  assert.deepEqual(normalizePrice(NaN), { amount: null, currency: null });
});

test('normalizeParams 默认值与边界', () => {
  const base = { url: 'https://jiji.ng/cars' };

  const defaults = normalizeParams(base);
  assert.equal(defaults.url, 'https://jiji.ng/cars');
  assert.deepEqual(defaults.urls, ['https://jiji.ng/cars']);
  assert.equal(defaults.maxItems, MAX_ITEMS_DEFAULT);
  assert.equal(defaults.includeReplies, false);
  assert.equal(defaults.maxRepliesPerListing, 10);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, TIMEOUT_DEFAULT_MS);
  assert.equal(defaults.accountRef, 'jiji-main');
  assert.equal(defaults.profileDir, null);

  assert.equal(normalizeParams({ ...base, maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ ...base, maxItems: 51 }).maxItems, 51);
  assert.equal(normalizeParams({ ...base, maxItems: 201 }).maxItems, 200);
  assert.equal(normalizeParams({ ...base, maxItems: 200 }).maxItems, 200);
  assert.equal(normalizeParams({ ...base, maxItems: '30' }).maxItems, 30);
  assert.equal(normalizeParams({ ...base, maxItems: 'abc' }).maxItems, 20);

  assert.equal(normalizeParams({ ...base, includeReplies: true }).includeReplies, true);
  assert.equal(normalizeParams({ ...base, maxRepliesPerListing: 0 }).maxRepliesPerListing, 1);
  assert.equal(normalizeParams({ ...base, maxRepliesPerListing: 99 }).maxRepliesPerListing, 50);
  assert.equal(normalizeParams({ ...base, maxRepliesPerListing: '7' }).maxRepliesPerListing, 7);

  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 600000 }).timeoutMs, 600000);

  assert.equal(normalizeParams({ ...base, headless: false }).headless, false);
  assert.equal(normalizeParams({ ...base, profileDir: '/tmp/jiji-profile' }).profileDir, '/tmp/jiji-profile');

  assert.throws(() => normalizeParams({}), (error) => error.code === 'url_not_allowed');
  assert.throws(
    () => normalizeParams({ ...base, headless: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ ...base, includeReplies: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ ...base, profileDir: 'relative/path' }),
    (error) => error.code === 'invalid_params',
  );
});

test('normalizeParams supports urls[] without url and validates each URL', () => {
  const urls = [
    'https://jiji.ng/cars',
    'https://www.jiji.ng/lagos/cars?page=2',
    'https://jiji.ng/cars',
  ];
  const parsed = normalizeParams({ urls });
  assert.equal(parsed.url, urls[0]);
  assert.deepEqual(parsed.urls, [urls[0], urls[1]]);

  const combined = normalizeParams({
    url: 'https://jiji.ng/cars',
    urls: ['https://www.jiji.ng/lagos/cars'],
  });
  assert.deepEqual(combined.urls, ['https://jiji.ng/cars', 'https://www.jiji.ng/lagos/cars']);

  assert.throws(() => normalizeParams({ urls: [] }), (error) => error.code === 'url_not_allowed');
  assert.throws(() => normalizeParams({ urls: 'https://jiji.ng/cars' }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ urls: ['https://jiji.ng/cars', 'https://evil.example/cars'] }),
    (error) => error.code === 'url_not_allowed',
  );
  const tooMany = Array.from({ length: 21 }, (_, i) => `https://jiji.ng/cars?page=${i + 1}`);
  assert.throws(() => normalizeParams({ urls: tooMany }), (error) => error.code === 'invalid_params');
});

test('parseVehicleFields 从标题抽品牌/车型/年款，不确定给 null', () => {
  assert.deepEqual(parseVehicleFields('2015 Toyota Highlander'), {
    brand: 'Toyota',
    model: 'Highlander',
    year: 2015,
  });
  assert.deepEqual(parseVehicleFields('Toyota Camry 2015'), {
    brand: 'Toyota',
    model: 'Camry',
    year: 2015,
  });
  assert.deepEqual(parseVehicleFields('2022 Mercedes-Benz C300 4MATIC for sale'), {
    brand: 'Mercedes-Benz',
    model: 'C300 4MATIC',
    year: 2022,
  });
  assert.deepEqual(parseVehicleFields('Very clean 2019 Honda CR-V, Lagos'), {
    brand: 'Honda',
    model: 'CR-V',
    year: 2019,
  });
  assert.deepEqual(parseVehicleFields('Land Rover Range Rover Sport 2018'), {
    brand: 'Land Rover',
    model: 'Range Rover Sport',
    year: 2018,
  });
  // 2000cc 不是年款；无品牌 -> brand/model null。
  assert.deepEqual(parseVehicleFields('Clean car 2000cc'), {
    brand: null,
    model: null,
    year: null,
  });
  assert.deepEqual(parseVehicleFields(''), { brand: null, model: null, year: null });
  assert.deepEqual(parseVehicleFields('2015'), { brand: null, model: null, year: 2015 });
});

test('inferRelationType 区分 sell / buy / procurement', () => {
  assert.equal(inferRelationType('2015 Toyota Camry for sale').relationType, 'sell');
  assert.equal(inferRelationType('2015 Toyota Camry').relationType, 'sell');
  assert.equal(inferRelationType('Wanted: Toyota Highlander 2015').relationType, 'buy');
  assert.equal(inferRelationType('Looking for a clean Honda Accord').relationType, 'buy');
  assert.equal(inferRelationType('Toyota RAV4 needed urgently').relationType, 'buy');
  assert.equal(inferRelationType('Buying Toyota Camry 2012 upward').relationType, 'buy');
  assert.equal(inferRelationType('Need 20 units of Toyota Highlander, bulk purchase').relationType, 'procurement');
  assert.equal(
    inferRelationType('We import vehicles weekly, looking for supplier of Toyota Camry').relationType,
    'procurement',
  );
  assert.equal(inferRelationType('Urgent sale, no need for repairs').relationType, 'sell');
  assert.ok(inferRelationType('Wanted: Toyota Highlander').confidence >= 0.7);
  assert.ok(inferRelationType('2015 Toyota Camry').confidence <= 0.6);
  assert.equal(inferRelationType('', { defaultType: 'sell' }).relationType, 'sell');
});

test('inferReplyRelationType 识别询价/求购/卖家回复', () => {
  assert.equal(inferReplyRelationType('How much is this?').relationType, 'price_ask');
  assert.equal(inferReplyRelationType('What is your last price?').relationType, 'price_ask');
  assert.equal(inferReplyRelationType('Price?').relationType, 'price_ask');
  assert.equal(inferReplyRelationType('What is the price please').relationType, 'price_ask');
  assert.equal(inferReplyRelationType('I want to buy this car').relationType, 'buy');
  assert.equal(inferReplyRelationType('Still available? I am looking for one').relationType, 'buy');
  assert.equal(inferReplyRelationType('Yes it is available, come and see', { isSeller: true }).relationType, 'sell');
  assert.equal(inferReplyRelationType('Is it registered?', { isSeller: false }).relationType, 'sell');
});

test('parsePostedAt 解析 Jiji 相对时间与日期', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  assert.equal(parsePostedAt('Today', { now }), new Date(now).toISOString());
  assert.equal(parsePostedAt('2 hours ago', { now }), new Date(now - 2 * 3600000).toISOString());
  assert.equal(parsePostedAt('30 mins ago', { now }), new Date(now - 30 * 60000).toISOString());
  assert.equal(parsePostedAt('2026-12-01T10:00:00Z', { now }), '2026-12-01T10:00:00.000Z');
  assert.equal(parsePostedAt('not a date', { now }), null);
  assert.equal(parsePostedAt(null, { now }), null);
});

test('detectCondition 识别新车/二手车况', () => {
  assert.equal(detectCondition('Brand new 2024 Toyota Corolla'), 'new');
  assert.equal(detectCondition('Foreign used Toyota Camry'), 'used');
  assert.equal(detectCondition('2015 Toyota Camry'), null);
});

test('normalizeListing 输出固定字段，抽不到给 null', () => {
  const listing = normalizeListing({
    id: 'ad-1',
    title: '  Toyota  Camry 2015 ',
    price: '₦1,250,000',
    location: 'Lagos',
    sellerName: 'Ada Motors',
    url: 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789',
    postedAt: 'Today',
    thumbnailUrl: 'https://jiji.ng/img/1.jpg',
  });

  assert.deepEqual(Object.keys(listing), [
    'id', 'title', 'price', 'currency', 'location', 'sellerName', 'url', 'postedAt', 'thumbnailUrl',
  ]);
  assert.equal(listing.id, 'ad-1');
  assert.equal(listing.title, 'Toyota Camry 2015');
  assert.equal(listing.price, 1250000);
  assert.equal(listing.currency, 'NGN');
  assert.equal(listing.location, 'Lagos');
  assert.equal(listing.sellerName, 'Ada Motors');
  assert.equal(listing.url, 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789');
  assert.equal(listing.postedAt, 'Today');
  assert.equal(listing.thumbnailUrl, 'https://jiji.ng/img/1.jpg');

  const missing = normalizeListing({});
  assert.deepEqual(missing, {
    id: null,
    title: null,
    price: null,
    currency: null,
    location: null,
    sellerName: null,
    url: null,
    postedAt: null,
    thumbnailUrl: null,
  });

  // 非 jiji.ng 链接与非法缩略图不进入输出。
  const offsite = normalizeListing({
    title: 'x',
    url: 'https://evil.example/cars/1',
    thumbnailUrl: 'javascript:alert(1)',
  });
  assert.equal(offsite.url, null);
  assert.equal(offsite.thumbnailUrl, null);

  // 没有 id 时从链接末段数字推导。
  const derived = normalizeListing({ url: 'https://jiji.ng/lagos/cars/toyota-123456789' });
  assert.equal(derived.id, '123456789');
});

test('toListingItem 映射统一 items[] 字段', () => {
  const listing = normalizeListing({
    id: 'ad-1',
    title: '2015 Toyota Highlander',
    price: '₦12,500,000',
    location: 'Lagos',
    sellerName: 'Ada Motors',
    url: 'https://jiji.ng/lagos/cars/toyota-highlander-2015-123456789',
    postedAt: '2026-12-01T10:00:00Z',
  });
  const item = toListingItem(listing);
  assert.equal(item.site, 'jiji');
  assert.equal(item.sourceType, 'listing');
  assert.equal(item.url, listing.url);
  assert.equal(item.postedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(item.authorName, 'Ada Motors');
  assert.equal(item.authorUrl, null);
  assert.equal(item.countryCode, 'NG');
  assert.equal(item.language, 'en');
  assert.equal(item.text, '2015 Toyota Highlander');
  assert.equal(item.title, '2015 Toyota Highlander');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Highlander');
  assert.equal(item.year, 2015);
  assert.equal(item.price, 12500000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.phonePublic, null);
  assert.equal(item.condition, null);
  assert.equal(item.relationType, 'sell');
  assert.ok(item.confidence > 0 && item.confidence <= 1);
  assert.equal(item.evidenceUrl, listing.url);
  assert.equal(item.raw.location, 'Lagos');

  const buyItem = toListingItem({ title: 'Wanted Toyota Camry 2015', url: 'https://jiji.ng/cars/camry-123456' });
  assert.equal(buyItem.relationType, 'buy');
  const bulkItem = toListingItem({ title: 'Bulk purchase of 20 Toyota Camry needed', url: 'https://jiji.ng/cars/camry-123456' });
  assert.equal(bulkItem.relationType, 'procurement');
});

test('normalizeReply 归一回复与询价去向', () => {
  const listing = {
    url: 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789',
    sellerName: 'Ada Motors',
  };
  const ask = normalizeReply(
    { authorName: 'Buyer B', text: 'How much last price?', postedAt: '2 hours ago' },
    { listing, index: 1, sellerName: 'Ada Motors' },
  );
  assert.equal(ask.site, 'jiji');
  assert.equal(ask.sourceType, 'comment');
  assert.equal(ask.postUrl, listing.url);
  assert.equal(ask.url, `${listing.url}#reply-1`);
  assert.equal(ask.authorName, 'Buyer B');
  assert.equal(ask.text, 'How much last price?');
  assert.equal(ask.relationType, 'price_ask');
  assert.equal(ask.evidenceUrl, listing.url);
  assert.ok(ask.confidence > 0.5);

  const sellerReply = normalizeReply(
    { authorName: 'ada motors', text: 'Yes available, come and inspect', url: 'https://jiji.ng/comment/99' },
    { listing, index: 2, sellerName: 'Ada Motors' },
  );
  assert.equal(sellerReply.relationType, 'sell');
  assert.equal(sellerReply.url, 'https://jiji.ng/comment/99');
  assert.equal(sellerReply.evidenceUrl, 'https://jiji.ng/comment/99');

  const buyReply = normalizeReply(
    { authorName: 'Kunle', text: 'I want to buy, can we meet?' },
    { listing, index: 3, sellerName: 'Ada Motors' },
  );
  assert.equal(buyReply.relationType, 'buy');

  // 非 jiji 链接不采纳，回落到 #reply-index；空文本丢弃。
  const offsite = normalizeReply(
    { authorName: 'X', text: 'Price?', url: 'https://evil.example/c' },
    { listing, index: 4 },
  );
  assert.equal(offsite.url, `${listing.url}#reply-4`);
  assert.equal(normalizeReply({ text: '   ' }, { listing, index: 5 }), null);
});

test('buildCollectResult 固定输出形状，0 条也返回 count=0', () => {
  const listing = normalizeListing({ title: 'Camry', url: 'https://jiji.ng/cars/camry-123456' });
  const item = toListingItem(listing);
  const reply = normalizeReply(
    { authorName: 'A', text: 'How much?' },
    { listing, index: 1 },
  );

  assert.deepEqual(
    buildCollectResult('https://jiji.ng/cars', [listing], { urls: ['https://jiji.ng/cars'], items: [item], replies: [reply] }),
    {
      site: 'jiji.ng',
      url: 'https://jiji.ng/cars',
      urls: ['https://jiji.ng/cars'],
      listings: [listing],
      items: [item],
      replies: [reply],
      count: 1,
      replyCount: 1,
    },
  );

  const empty = buildCollectResult('https://jiji.ng/cars', []);
  assert.equal(empty.count, 0);
  assert.equal(empty.replyCount, 0);
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.replies, []);
  assert.deepEqual(empty.urls, ['https://jiji.ng/cars']);
});
