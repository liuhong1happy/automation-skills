import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_CATEGORY,
  DESCRIPTION_MAX,
  IMAGE_MAX,
  ParamError,
  TITLE_MAX,
  buildPublishResult,
  isAllowedJijiHost,
  normalizeParams,
  normalizePrice,
  parseJijiUrl,
} from '../src/lib.mjs';

const base = {
  title: 'Toyota Camry 2015',
  description: 'Clean Nigerian-used Camry, full service history.',
  price: 1250000,
  location: 'Lagos',
};

test('parseJijiUrl 只放行 jiji.ng / www.jiji.ng', () => {
  for (const raw of ['https://jiji.ng/lagos/cars', 'http://www.jiji.ng/post-ad']) {
    assert.ok(parseJijiUrl(raw).hostname.endsWith('jiji.ng'));
  }

  const rejected = [
    'https://jiji.com.ng/cars',
    'https://evil.jiji.ng/cars',
    'https://sub.jiji.ng/cars',
    'https://jiji.ng.evil.example/cars',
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

  assert.equal(isAllowedJijiHost('www.JIJI.ng'), true);
  assert.equal(isAllowedJijiHost('jiji.ng.example.com'), false);
});

test('normalizePrice 归一价格与币种', () => {
  assert.deepEqual(normalizePrice('₦1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice(1250000), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('1.2m'), { amount: 1200000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('NGN 1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('$12,000'), { amount: 12000, currency: 'USD' });
  assert.deepEqual(normalizePrice(''), { amount: null, currency: null });
  assert.deepEqual(normalizePrice('call for price'), { amount: null, currency: null });
  assert.deepEqual(normalizePrice(-1), { amount: null, currency: null });
});

test('normalizeParams 默认值：category=cars、dryRun=true', () => {
  const normalized = normalizeParams(base);

  assert.equal(normalized.title, base.title);
  assert.equal(normalized.description, base.description);
  assert.equal(normalized.price, 1250000);
  assert.equal(normalized.currency, 'NGN');
  assert.equal(normalized.category, DEFAULT_CATEGORY);
  assert.equal(normalized.location, 'Lagos');
  assert.deepEqual(normalized.imageUrls, []);
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.vin, null);
  assert.equal(normalized.accountRef, 'jiji-main');
  assert.equal(normalized.timeoutMs, 180000);
  assert.equal(normalized.profileDir, null);
  assert.equal(normalized.artifactDir, null);
});

test('normalizeParams 标题/正文/位置边界', () => {
  assert.equal(normalizeParams({ ...base, title: 'a'.repeat(TITLE_MAX) }).title.length, TITLE_MAX);
  assert.throws(
    () => normalizeParams({ ...base, title: 'a'.repeat(TITLE_MAX + 1) }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(() => normalizeParams({ ...base, title: '' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ ...base, title: '   ' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ ...base, title: 123 }), (error) => error.code === 'invalid_params');

  assert.equal(
    normalizeParams({ ...base, description: 'd'.repeat(DESCRIPTION_MAX) }).description.length,
    DESCRIPTION_MAX,
  );
  assert.throws(
    () => normalizeParams({ ...base, description: 'd'.repeat(DESCRIPTION_MAX + 1) }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(() => normalizeParams({ ...base, description: '' }), (error) => error.code === 'invalid_params');

  assert.throws(() => normalizeParams({ ...base, location: '' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ ...base, location: '   ' }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ ...base, location: undefined }), (error) => error.code === 'invalid_params');
});

test('normalizeParams 价格必须是正的 NGN', () => {
  assert.equal(normalizeParams({ ...base, price: '₦1,250,000' }).price, 1250000);
  assert.equal(normalizeParams({ ...base, price: '1.2m' }).price, 1200000);
  assert.equal(normalizeParams({ ...base, price: '1250000' }).price, 1250000);

  for (const price of [0, -1, 'free', '', '$100', '0']) {
    assert.throws(
      () => normalizeParams({ ...base, price }),
      (error) => error.code === 'invalid_params',
      `should reject price ${price}`,
    );
  }
});

test('normalizeParams 图片、dryRun、vin、category', () => {
  const urls = Array.from({ length: IMAGE_MAX }, (_, index) => `https://img.example.com/${index}.jpg`);
  assert.equal(normalizeParams({ ...base, imageUrls: urls }).imageUrls.length, IMAGE_MAX);
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: [...urls, 'https://img.example.com/10.jpg'] }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: ['http://img.example.com/1.jpg'] }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: ['https://user:pass@img.example.com/1.jpg'] }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: 'https://img.example.com/1.jpg' }),
    (error) => error.code === 'invalid_params',
  );

  assert.equal(normalizeParams({ ...base, dryRun: false }).dryRun, false);
  assert.throws(
    () => normalizeParams({ ...base, dryRun: 'false' }),
    (error) => error.code === 'invalid_params',
  );

  assert.equal(normalizeParams({ ...base, vin: 'lvgcb1aa1rk123456' }).vin, 'LVGCB1AA1RK123456');
  assert.equal(normalizeParams({ ...base, vin: '   ' }).vin, null);

  assert.equal(normalizeParams({ ...base, category: 'cars' }).category, 'cars');
  assert.equal(normalizeParams({ ...base, category: 'Cars' }).category, 'Cars');
  assert.throws(
    () => normalizeParams({ ...base, category: '' }),
    (error) => error.code === 'invalid_params',
  );

  assert.equal(normalizeParams({ ...base, accountRef: 'jiji-alt' }).accountRef, 'jiji-alt');
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ ...base, profileDir: '/tmp/jiji' }).profileDir, '/tmp/jiji');
  assert.equal(normalizeParams({ ...base, artifactDir: '/tmp/art' }).artifactDir, '/tmp/art');
  assert.throws(
    () => normalizeParams({ ...base, artifactDir: 'relative' }),
    (error) => error.code === 'invalid_params',
  );
});

test('buildPublishResult 输出形状', () => {
  const dry = buildPublishResult(true);
  assert.deepEqual(Object.keys(dry), ['site', 'dryRun']);
  assert.deepEqual(dry, { site: 'jiji.ng', dryRun: true });

  const published = buildPublishResult(false, 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789');
  assert.deepEqual(Object.keys(published), ['site', 'dryRun', 'listingUrl']);
  assert.deepEqual(published, {
    site: 'jiji.ng',
    dryRun: false,
    listingUrl: 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789',
  });

  assert.deepEqual(buildPublishResult(false), {
    site: 'jiji.ng',
    dryRun: false,
    listingUrl: null,
  });
});
