import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAILY_CREATE_LIMIT,
  InputError,
  countCreationsOn,
  localDateKey,
  normalizeDailyState,
  recordCreation,
  buildResult,
  extractCreationRateLimitError,
  extractNameValidationError,
  extractPageId,
  findCreatedPage,
  isAuthPath,
  matchLoginRequired,
  matchRiskControl,
  normalizeParams,
  pageUrlForId,
  parseWebsiteUrl,
  pickCategoryOption,
} from '../src/params.mjs';

const ARTIFACT = '/tmp/ops-artifacts/run-1';
const base = (overrides = {}) => ({
  pageName: 'SinoAutoCars',
  category: 'Car Dealership',
  artifactDir: ARTIFACT,
  ...overrides,
});

function expectInvalid(fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params');
    return true;
  });
}

test('normalizeParams: defaults', () => {
  const n = normalizeParams(base());
  assert.equal(n.pageName, 'SinoAutoCars');
  assert.equal(n.category, 'Car Dealership');
  assert.equal(n.bio, null);
  assert.equal(n.website, null);
  assert.equal(n.dryRun, true);
  assert.equal(n.accountRef, 'facebook-main');
  assert.equal(n.headless, false);
  assert.equal(n.timeoutMs, 300000);
  assert.equal(n.artifactDir, ARTIFACT);
  assert.equal(n.profileDir, null);
});

test('normalizeParams: required and range checks', () => {
  expectInvalid(() => normalizeParams({ category: 'Car Dealership', artifactDir: ARTIFACT }));
  expectInvalid(() => normalizeParams({ pageName: 'X', artifactDir: ARTIFACT }));
  expectInvalid(() => normalizeParams(base({ pageName: 'a'.repeat(76) })));
  expectInvalid(() => normalizeParams(base({ category: 'a'.repeat(81) })));
  expectInvalid(() => normalizeParams(base({ bio: 'a'.repeat(256) })));
  expectInvalid(() => normalizeParams(base({ artifactDir: undefined })));
  expectInvalid(() => normalizeParams(base({ artifactDir: 'rel/path' })));
  expectInvalid(() => normalizeParams(base({ dryRun: 'false' })));
  expectInvalid(() => normalizeParams(base({ timeoutMs: 'soon' })));
  expectInvalid(() => normalizeParams(base({ accountRef: 'a/b' })));
});

test('normalizeParams: clamp timeout and parse website', () => {
  assert.equal(normalizeParams(base({ timeoutMs: 1 })).timeoutMs, 30000);
  assert.equal(normalizeParams(base({ timeoutMs: 9999999 })).timeoutMs, 900000);
  assert.equal(normalizeParams(base({ website: 'https://www.sinoautocars.com' })).website, 'https://www.sinoautocars.com/');
  expectInvalid(() => normalizeParams(base({ website: 'javascript:alert(1)' })));
  expectInvalid(() => normalizeParams(base({ website: 'not a url' })));
  assert.equal(parseWebsiteUrl(''), null);
});

test('auth/risk/login text detection', () => {
  assert.equal(isAuthPath('https://www.facebook.com/login.php?next=x'), true);
  assert.equal(isAuthPath('https://www.facebook.com/checkpoint/123'), true);
  assert.equal(isAuthPath('https://www.facebook.com/pages/create'), false);
  assert.match(matchLoginRequired('尚未登录 请登录后再继续'), /尚未登录/);
  assert.equal(matchLoginRequired('创建公共主页'), null);
  assert.match(matchRiskControl('Security Check Required'), /Security/i);
  assert.match(matchRiskControl('操作已被阻止'), /操作已被阻止/);
  assert.equal(matchRiskControl('公共主页名称'), null);
});

test('pickCategoryOption: exact, contains, reverse', () => {
  const options = ['汽车经销商', 'Car Dealership', 'Automotive Company', '汽车维修'];
  assert.equal(pickCategoryOption(options, 'car dealership'), 'Car Dealership');
  assert.equal(pickCategoryOption(options, '汽车经销'), '汽车经销商');
  assert.equal(pickCategoryOption(options, 'Local Car Dealership business'), 'Car Dealership');
  assert.equal(pickCategoryOption(options, 'Bakery'), null);
  assert.equal(pickCategoryOption([], 'x'), null);
});

test('extractPageId/pageUrlForId/findCreatedPage', () => {
  assert.equal(extractPageId('https://www.facebook.com/profile.php?id=61596043388599'), '61596043388599');
  assert.equal(extractPageId('/sinoautocars-61596043388599/'), '61596043388599');
  assert.equal(extractPageId('/sinoautocars/'), null);
  assert.equal(pageUrlForId('61596043388599'), 'https://www.facebook.com/profile.php?id=61596043388599');

  const anchors = [
    { href: '/pages/?category=your_pages', text: '主页' },
    { href: 'https://www.facebook.com/profile.php?id=61596043388599', text: 'SinoAutoCars' },
  ];
  assert.deepEqual(findCreatedPage(anchors, 'sinoautocars'), {
    pageId: '61596043388599',
    url: 'https://www.facebook.com/profile.php?id=61596043388599',
    name: 'SinoAutoCars',
  });
  assert.equal(findCreatedPage(anchors, 'China Used Car'), null);
});

test('buildResult: stable shape', () => {
  const options = normalizeParams(base({ bio: 'hello', website: 'https://example.com' }));
  const r = buildResult({
    status: 'created',
    options,
    page: { pageId: '123456789', url: 'https://www.facebook.com/profile.php?id=123456789' },
    previewPath: '/tmp/p.png',
    screenshots: ['/tmp/p.png'],
    steps: [{ step: 'fill_name' }],
    message: 'ok',
  });
  assert.equal(r.status, 'created');
  assert.equal(r.pageId, '123456789');
  assert.equal(r.bio, 'hello');
  assert.equal(r.website, 'https://example.com/');
  assert.equal(r.message, 'ok');
});

test('extractNameValidationError: parses invalid name and suggestion', () => {
  const text = '名称“SinoAutoCars”无效。我们建议使用“Sinoautocars”。 输入公共主页名称（必填）无效。';
  const err = extractNameValidationError(text);
  assert.ok(err);
  assert.equal(err.suggestedName, 'Sinoautocars');
  assert.match(err.message, /无效/);
  const simple = extractNameValidationError('输入公共主页名称（必填）无效。');
  assert.ok(simple);
  assert.equal(simple.suggestedName, null);
  assert.equal(extractNameValidationError('创建公共主页'), null);
  assert.equal(extractNameValidationError(''), null);
});

test('extractCreationRateLimitError: detects temporary creation limit', () => {
  const msg = '输入类别（必填）有效。 你近期创建的公共主页数量过多，请稍后再试。';
  assert.match(extractCreationRateLimitError(msg), /数量过多/);
  assert.match(extractCreationRateLimitError("You've created too many Pages recently. Please try again later."), /too many/i);
  assert.equal(extractCreationRateLimitError('创建公共主页'), null);
  assert.equal(extractCreationRateLimitError(''), null);
});


test('daily quota helpers: local date, normalize, count and record', () => {
  assert.equal(DAILY_CREATE_LIMIT, 1);
  assert.equal(localDateKey(new Date(2026, 11, 29, 23, 59)), '2026-12-29');
  assert.equal(localDateKey(new Date(2026, 0, 5, 0, 1)), '2026-01-05');

  const state = normalizeDailyState({
    entries: [
      { date: '2026-12-28', pageName: 'Old Page', status: 'created' },
      { date: '2026-12-29', pageName: 'Today Page', pageId: '123', status: 'created' },
      { date: '2026-12-29', pageName: 'Bad', status: 'failed' },
      { date: 'bad', pageName: 'Bad', status: 'created' },
    ],
  }, 'facebook-main');
  assert.equal(state.accountRef, 'facebook-main');
  assert.equal(state.entries.length, 2);
  assert.equal(countCreationsOn(state, '2026-12-28'), 1);
  assert.equal(countCreationsOn(state, '2026-12-29'), 1);
  assert.equal(countCreationsOn(state, '2026-12-30'), 0);

  const next = recordCreation(state, {
    date: '2026-12-30',
    pageName: 'Next Page',
    pageId: null,
    status: 'unconfirmed',
    at: '2026-12-30T01:00:00.000Z',
  });
  assert.equal(countCreationsOn(next, '2026-12-30'), 1);
  assert.equal(next.entries.at(-1).status, 'unconfirmed');

  // failed status does not consume quota
  const ignored = recordCreation(state, { date: '2026-12-29', pageName: 'X', status: 'failed' });
  assert.equal(countCreationsOn(ignored, '2026-12-29'), 1);
});
