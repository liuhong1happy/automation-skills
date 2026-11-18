import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_HOSTS,
  MAX_ITEMS_DEFAULT,
  ParamError,
  TIMEOUT_DEFAULT_MS,
  buildCollectResult,
  isAllowedJijiHost,
  normalizeListing,
  normalizeParams,
  normalizePrice,
  parseJijiUrl,
} from '../src/lib.mjs';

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
  assert.equal(defaults.maxItems, MAX_ITEMS_DEFAULT);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, TIMEOUT_DEFAULT_MS);
  assert.equal(defaults.accountRef, 'jiji-main');
  assert.equal(defaults.profileDir, null);

  assert.equal(normalizeParams({ ...base, maxItems: 0 }).maxItems, 1);
  assert.equal(normalizeParams({ ...base, maxItems: 51 }).maxItems, 50);
  assert.equal(normalizeParams({ ...base, maxItems: 50 }).maxItems, 50);
  assert.equal(normalizeParams({ ...base, maxItems: '30' }).maxItems, 30);
  assert.equal(normalizeParams({ ...base, maxItems: 'abc' }).maxItems, 20);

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
    () => normalizeParams({ ...base, profileDir: 'relative/path' }),
    (error) => error.code === 'invalid_params',
  );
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

test('buildCollectResult 固定输出形状，0 条也返回 count=0', () => {
  const listing = normalizeListing({ title: 'Camry', url: 'https://jiji.ng/cars/camry-123456' });

  assert.deepEqual(buildCollectResult('https://jiji.ng/cars', [listing]), {
    site: 'jiji.ng',
    url: 'https://jiji.ng/cars',
    listings: [listing],
    count: 1,
  });

  assert.deepEqual(buildCollectResult('https://jiji.ng/cars', []), {
    site: 'jiji.ng',
    url: 'https://jiji.ng/cars',
    listings: [],
    count: 0,
  });
});
