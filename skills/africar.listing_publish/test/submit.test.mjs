import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildResult,
  classifySubmitOutcome,
  matchLoginWallNotice,
  matchRateLimitNotice,
  parseCongratulationUrl,
  parseListingUrl,
  resolveSiteConfig,
} from '../src/lib.mjs';

const gambia = resolveSiteConfig('cargambia');
const carisowo = resolveSiteConfig('carisowo');
const carmunu = resolveSiteConfig('carmunu');

test('matchRateLimitNotice：英文限流/维护', () => {
  assert.ok(matchRateLimitNotice('Too many requests. Please slow down.'));
  assert.ok(matchRateLimitNotice("You've reached the limit of free ads."));
  assert.ok(matchRateLimitNotice('The site is temporarily unavailable.'));
  assert.ok(matchRateLimitNotice('We are down for maintenance tonight.'));
  assert.ok(matchRateLimitNotice('Service under maintenance, please try again later.'));
  assert.ok(matchRateLimitNotice('Sorry, something went wrong. Please try again later.'));
});

test('matchRateLimitNotice：法文/葡文提示', () => {
  assert.ok(matchRateLimitNotice('Trop de requêtes, veuillez réessayer plus tard.'));
  assert.ok(matchRateLimitNotice('Vous avez atteint la limite de publication.'));
  assert.ok(matchRateLimitNotice('Le site est en maintenance, réessayez plus tard.'));
  assert.ok(matchRateLimitNotice('Service momentanément indisponible.'));
  assert.ok(matchRateLimitNotice('Muitas solicitações. Tente novamente mais tarde.'));
  assert.ok(matchRateLimitNotice('Você atingiu o limite de anúncios.'));
  assert.ok(matchRateLimitNotice('Site em manutenção, tente novamente.'));
  assert.ok(matchRateLimitNotice('Serviço temporariamente indisponível.'));
});

test('matchRateLimitNotice：正常车源页面不误报', () => {
  assert.equal(matchRateLimitNotice('2021 Toyota Corolla 34,172 km — XAF 6,014,000'), null);
  assert.equal(matchRateLimitNotice('Price range from 5539 to 16619577'), null);
  assert.equal(matchRateLimitNotice('The car is in China, not in Angola.'), null);
  assert.equal(matchRateLimitNotice(''), null);
  assert.equal(matchRateLimitNotice(null), null);
});

test('matchRateLimitNotice 只回命中那一行（截断 200）', () => {
  const text = 'Toyota Corolla\nSome other text\nToo many requests, please try again later.\nFooter';
  assert.equal(matchRateLimitNotice(text), 'Too many requests, please try again later.');
  assert.equal(matchRateLimitNotice(`${'x'.repeat(500)} under maintenance`).length, 200);
});

test('matchLoginWallNotice：游客投稿被退回登录页', () => {
  assert.ok(matchLoginWallNotice(
    "You've already posted on our website, please sign in to continue.",
  ));
  assert.ok(matchLoginWallNotice(
    'Usuário com essas credenciais já existe, por favor entre',
  ));
  assert.ok(matchLoginWallNotice('Vous avez déjà posté sur notre site'));
  assert.equal(matchLoginWallNotice('2021 Honda CR-V for sale'), null);
  assert.equal(matchLoginWallNotice(null), null);
});

test('parseListingUrl：只认本站的 /<lang>/vehicle_listings/<id>', () => {
  assert.deepEqual(
    parseListingUrl(gambia, 'https://www.cargambia.com/en/vehicle_listings/3159'),
    {
      id: '3159',
      lang: 'en',
      listingUrl: 'https://www.cargambia.com/en/vehicle_listings/3159',
    },
  );
  assert.deepEqual(
    parseListingUrl(carisowo, 'https://carisowo.com/fr/vehicle_listings/25667/'),
    {
      id: '25667',
      lang: 'fr',
      listingUrl: 'https://www.carisowo.com/fr/vehicle_listings/25667',
    },
  );
  assert.equal(
    parseListingUrl(carmunu, 'https://www.carmunu.com/fr/vehicle_listings/9470').id,
    '9470',
  );

  for (const bad of [
    'https://www.cargambia.com/en/ads/3159',
    'https://www.cargambia.com/en/vehicle_listings/abc',
    'https://evil.cargambia.com/en/vehicle_listings/1',
    'https://www.carliberia.com/en/vehicle_listings/5281',
    'not a url',
    '',
    null,
  ]) {
    assert.equal(parseListingUrl(gambia, bad), null, `reject ${bad}`);
  }
});

test('parseCongratulationUrl：/<lang>/congratulation?id=<digits>', () => {
  assert.deepEqual(
    parseCongratulationUrl(carmunu, 'https://www.carmunu.com/en/congratulation?id=9470'),
    { id: '9470', lang: 'en' },
  );
  assert.deepEqual(
    parseCongratulationUrl(gambia, 'https://www.cargambia.com/en/congratulation/?id=3159'),
    { id: '3159', lang: 'en' },
  );
  assert.equal(
    parseCongratulationUrl(gambia, 'https://www.cargambia.com/en/congratulation'),
    null,
  );
  assert.equal(
    parseCongratulationUrl(gambia, 'https://www.cargambia.com/en/congratulation?id=abc'),
    null,
  );
  assert.equal(
    parseCongratulationUrl(gambia, 'https://evil.example/en/congratulation?id=1'),
    null,
  );
});

test('classifySubmitOutcome：提交后的四种结论', () => {
  // 没点 = 还没提交，调用方按 post_failed 处理。
  assert.equal(classifySubmitOutcome({ clicked: false }), 'not_clicked');

  // congratulation + 公开页 200 = 已上线（四站实测提交即公开）。
  assert.equal(classifySubmitOutcome({
    clicked: true,
    listingId: '3159',
    viaCongratulation: true,
    publicReachable: true,
  }), 'published');

  // 只有 congratulation、公开页还不可访问 = 待审核（CarMunu/DRCCARS 风格的验证文案）。
  assert.equal(classifySubmitOutcome({
    clicked: true,
    listingId: '9470',
    viaCongratulation: true,
    publicReachable: false,
  }), 'pending_review');

  // 直接落在 /vehicle_listings/<id> = 已上线。
  assert.equal(classifySubmitOutcome({
    clicked: true,
    listingId: '40151',
    viaCongratulation: false,
    publicReachable: false,
  }), 'published');

  // 游客接口 /users/listings：可能已经创建，绝不能当失败。
  assert.equal(classifySubmitOutcome({
    clicked: true,
    listingId: '1',
    guestPath: true,
    publicReachable: true,
  }), 'post_unknown');

  // 页面命中限流/维护提示：结果不确定。
  assert.equal(classifySubmitOutcome({
    clicked: true,
    listingId: '1',
    notice: 'Too many requests',
  }), 'post_unknown');

  // 拿不到 id。
  assert.equal(classifySubmitOutcome({ clicked: true }), 'post_unknown');
  assert.equal(classifySubmitOutcome(), 'not_clicked');
});

test('buildResult：dryRun 与发布后的输出形状', () => {
  const dry = buildResult({
    site: 'cargambia',
    dryRun: true,
    status: 'dry_run',
    title: '2021 Honda CR-V',
    price: 1097000,
    currency: 'GMD',
    attachments: 4,
    previewPath: '/tmp/art/preview.png',
  });
  assert.deepEqual(Object.keys(dry), [
    'site', 'dryRun', 'listingUrl', 'listingId', 'status',
    'title', 'price', 'currency', 'attachments', 'postedAt', 'previewPath',
  ]);
  assert.equal(dry.listingUrl, null);
  assert.equal(dry.listingId, null);
  assert.equal(dry.status, 'dry_run');
  assert.equal(dry.postedAt, null);
  assert.equal(dry.previewPath, '/tmp/art/preview.png');

  const published = buildResult({
    site: 'carliberia',
    dryRun: false,
    status: 'published',
    listingUrl: 'https://www.carliberia.com/en/vehicle_listings/5285',
    listingId: '5285',
    title: '2016 Haval H6 Coupe',
    price: 530000,
    currency: 'LRD',
    attachments: 4,
    postedAt: '2026-11-21T10:00:00.000Z',
    sourceUrl: 'https://www.sinoautocars.com/vehicle/LVG123',
  });
  assert.equal(published.status, 'published');
  assert.equal(published.price, 530000);
  assert.equal(published.currency, 'LRD');
  assert.equal(published.attachments, 4);
  assert.equal(published.postedAt, '2026-11-21T10:00:00.000Z');
  assert.equal(published.sourceUrl, 'https://www.sinoautocars.com/vehicle/LVG123');
  assert.equal('previewPath' in published, false);
});
