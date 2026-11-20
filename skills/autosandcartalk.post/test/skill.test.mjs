import test from 'node:test';
import assert from 'node:assert/strict';

import {
  id,
  version,
  parseBoardUrl,
  derivePostThreadUrl,
  buildPostBody,
  buildPostResult,
  normalizeParams,
  matchRateLimitNotice,
  partitionUploadable,
  execute,
} from '../src/skill.mjs';

const FORUM = 'https://www.autosandcartalk.com/forums/toyota.16/';
const codeIs = (code) => (error) => error.code === code;

test('identity: id and version match the package', () => {
  assert.equal(id, 'autosandcartalk.post');
  assert.equal(version, '0.1.0');
});

test('parseBoardUrl accepts apex and www hosts', () => {
  assert.equal(parseBoardUrl(FORUM).hostname, 'www.autosandcartalk.com');
  assert.equal(parseBoardUrl('https://autosandcartalk.com/').hostname, 'autosandcartalk.com');
});

test('parseBoardUrl rejects foreign hosts and non-http protocols', () => {
  assert.throws(() => parseBoardUrl('https://nairaland.com/autos'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('https://www.autosandcartalk.com.evil.test/'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('javascript:alert(1)'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('https://user:pass@www.autosandcartalk.com/'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl(''), codeIs('url_not_allowed'));
});

test('derivePostThreadUrl appends post-thread to a forum board', () => {
  assert.equal(derivePostThreadUrl(FORUM), 'https://www.autosandcartalk.com/forums/toyota.16/post-thread');
  assert.equal(
    derivePostThreadUrl('https://www.autosandcartalk.com/forums/toyota.16'),
    'https://www.autosandcartalk.com/forums/toyota.16/post-thread',
  );
});

test('derivePostThreadUrl drops query/hash and keeps an existing post-thread path', () => {
  assert.equal(
    derivePostThreadUrl('https://www.autosandcartalk.com/forums/hyundai.166/?page=2#top'),
    'https://www.autosandcartalk.com/forums/hyundai.166/post-thread',
  );
  assert.equal(
    derivePostThreadUrl('https://www.autosandcartalk.com/forums/honda.162/post-thread?draft=1'),
    'https://www.autosandcartalk.com/forums/honda.162/post-thread',
  );
});

test('derivePostThreadUrl rejects thread and category pages', () => {
  assert.throws(
    () => derivePostThreadUrl('https://www.autosandcartalk.com/threads/x.1520/'),
    codeIs('board_required'),
  );
  assert.throws(
    () => derivePostThreadUrl('https://www.autosandcartalk.com/categories/foreign-used-clean-title.12/'),
    codeIs('board_required'),
  );
  assert.throws(
    () => derivePostThreadUrl('https://evil.test/forums/toyota.16/'),
    codeIs('url_not_allowed'),
  );
});

test('normalizeParams defaults: dryRun true, default account, no images', () => {
  const params = normalizeParams({ subject: 'Title', body: 'Body' });
  assert.equal(params.subject, 'Title');
  assert.equal(params.body, 'Body');
  assert.equal(params.boardUrl, null);
  assert.deepEqual(params.imageUrls, []);
  assert.equal(params.dryRun, true);
  assert.equal(params.vin, null);
  assert.equal(params.accountRef, 'autosandcartalk-main');
  assert.equal(params.timeoutMs, 180000);
  assert.equal(params.artifactDir, null);
});

test('normalizeParams keeps explicit dryRun=false', () => {
  const params = normalizeParams({ subject: 'Title', body: 'Body', dryRun: false });
  assert.equal(params.dryRun, false);
});

test('normalizeParams rejects non-boolean dryRun', () => {
  assert.throws(
    () => normalizeParams({ subject: 'Title', body: 'Body', dryRun: 'false' }),
    codeIs('invalid_params'),
  );
});

test('subject boundary: 1..120 characters', () => {
  assert.equal(normalizeParams({ subject: 'a', body: 'b' }).subject, 'a');
  assert.equal(normalizeParams({ subject: 'a'.repeat(120), body: 'b' }).subject.length, 120);
  assert.throws(() => normalizeParams({ subject: 'a'.repeat(121), body: 'b' }), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ subject: '   ', body: 'b' }), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ body: 'b' }), codeIs('invalid_params'));
});

test('body boundary: 1..5000 characters', () => {
  assert.equal(normalizeParams({ subject: 's', body: 'b'.repeat(5000) }).body.length, 5000);
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b'.repeat(5001) }),
    codeIs('invalid_params'),
  );
  assert.throws(() => normalizeParams({ subject: 's', body: '\n\t' }), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ subject: 's' }), codeIs('invalid_params'));
});

test('imageUrls: at most 4, https only, deduplicated', () => {
  const four = [1, 2, 3, 4].map((n) => `https://cdn.test/${n}.jpg`);
  assert.deepEqual(normalizeParams({ subject: 's', body: 'b', imageUrls: four }).imageUrls, four);
  assert.deepEqual(
    normalizeParams({ subject: 's', body: 'b', imageUrls: [four[0], four[0]] }).imageUrls,
    [four[0]],
  );
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', imageUrls: [...four, five()] }),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', imageUrls: ['http://cdn.test/1.jpg'] }),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', imageUrls: 'https://cdn.test/1.jpg' }),
    codeIs('invalid_params'),
  );
});

function five() {
  return 'https://cdn.test/5.jpg';
}

test('normalizeParams validates vin, accountRef and artifactDir', () => {
  assert.equal(normalizeParams({ subject: 's', body: 'b', vin: ' LVG123 ' }).vin, 'LVG123');
  assert.throws(() => normalizeParams({ subject: 's', body: 'b', vin: 123 }), codeIs('invalid_params'));
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', accountRef: ' ' }),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', artifactDir: 'relative/dir' }),
    codeIs('invalid_params'),
  );
  assert.equal(
    normalizeParams({ subject: 's', body: 'b', artifactDir: '/tmp/out' }).artifactDir,
    '/tmp/out',
  );
});

test('normalizeParams clamps timeoutMs to 30000..600000', () => {
  assert.equal(normalizeParams({ subject: 's', body: 'b', timeoutMs: 1 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ subject: 's', body: 'b', timeoutMs: 999999 }).timeoutMs, 600000);
});

test('buildPostBody returns the body unchanged without images', () => {
  assert.equal(buildPostBody('hello'), 'hello');
  assert.equal(buildPostBody('hello', []), 'hello');
  assert.equal(buildPostBody('hello', ['  ', '']), 'hello');
});

test('buildPostBody appends image URLs on separate lines', () => {
  assert.equal(
    buildPostBody('Line one\nLine two', ['https://cdn.test/a.jpg', 'https://cdn.test/b.jpg']),
    'Line one\nLine two\n\nhttps://cdn.test/a.jpg\nhttps://cdn.test/b.jpg',
  );
});

test('buildPostBody trims trailing whitespace before appending', () => {
  assert.equal(
    buildPostBody('Body\n\n  ', ['https://cdn.test/a.jpg']),
    'Body\n\nhttps://cdn.test/a.jpg',
  );
});

test('buildPostResult shape: dryRun has no postUrl', () => {
  const result = buildPostResult({ dryRun: true });
  assert.deepEqual(result, { site: 'autosandcartalk.com', dryRun: true });
  assert.deepEqual(Object.keys(result), ['site', 'dryRun']);
});

test('buildPostResult shape: publish includes postUrl', () => {
  const result = buildPostResult({ dryRun: false, postUrl: 'https://www.autosandcartalk.com/threads/x.1520/' });
  assert.deepEqual(result, {
    site: 'autosandcartalk.com',
    dryRun: false,
    postUrl: 'https://www.autosandcartalk.com/threads/x.1520/',
  });
});

test('buildPostResult requires postUrl when dryRun is false', () => {
  assert.throws(() => buildPostResult({ dryRun: false }), TypeError);
  assert.throws(() => buildPostResult({ dryRun: false, postUrl: '' }), TypeError);
});

test('matchRateLimitNotice detects XenForo throttling and maintenance notices', () => {
  assert.ok(matchRateLimitNotice('You must wait at least 30 seconds before performing this action.'));
  assert.ok(matchRateLimitNotice('You are posting too fast, please slow down.'));
  assert.ok(matchRateLimitNotice('The server is currently under heavy load.'));
  assert.ok(matchRateLimitNotice('The site is down for maintenance.'));
  assert.ok(matchRateLimitNotice('操作过于频繁，请稍后再试'));
  assert.equal(matchRateLimitNotice('Post thread'), null);
  assert.equal(matchRateLimitNotice(''), null);
  assert.equal(matchRateLimitNotice(null), null);
});

test('matchRateLimitNotice returns the matched line, not the whole page', () => {
  const text = 'Autos\nYou have to wait 60 seconds before posting again.\nFooter';
  assert.equal(matchRateLimitNotice(text), 'You have to wait 60 seconds before posting again.');
});

test('partitionUploadable separates files over the 2MB upload ceiling', () => {
  const images = [
    { sourceUrl: 'https://cdn.test/small.jpg', bytes: 1000 },
    { sourceUrl: 'https://cdn.test/big.jpg', bytes: 3 * 1024 * 1024 },
    { sourceUrl: 'https://cdn.test/unknown.jpg' },
  ];
  const { uploadable, oversized } = partitionUploadable(images);
  assert.deepEqual(uploadable.map((image) => image.sourceUrl), [
    'https://cdn.test/small.jpg',
    'https://cdn.test/unknown.jpg',
  ]);
  assert.deepEqual(oversized.map((image) => image.sourceUrl), ['https://cdn.test/big.jpg']);
  assert.deepEqual(partitionUploadable([]), { uploadable: [], oversized: [] });
});

test('normalizeParams records sourceUrl and rejects non-http(s) values', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.equal(normalizeParams({ subject: 's', body: 'b', sourceUrl: source }).sourceUrl, source);
  assert.equal(normalizeParams({ subject: 's', body: 'b' }).sourceUrl, null);
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', sourceUrl: 'javascript:alert(1)' }),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', sourceUrl: 'not a url' }),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ subject: 's', body: 'b', sourceUrl: 123 }),
    codeIs('invalid_params'),
  );
});

test('buildPostResult echoes sourceUrl without treating it as the post URL', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.deepEqual(buildPostResult({ dryRun: true, sourceUrl: source }), {
    site: 'autosandcartalk.com',
    dryRun: true,
    sourceUrl: source,
  });
  const published = buildPostResult({
    dryRun: false,
    postUrl: 'https://www.autosandcartalk.com/threads/x.1520/',
    sourceUrl: source,
  });
  assert.equal(published.postUrl, 'https://www.autosandcartalk.com/threads/x.1520/');
  assert.equal(published.sourceUrl, source);
  assert.equal('sourceUrl' in buildPostResult({ dryRun: true }), false);
});

test('execute rejects invalid params before touching the network', async () => {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  let touched = false;
  const sdk = {
    SkillError,
    AbortError: class AbortError extends Error {},
    assertPublicHttpUrl: async () => {
      touched = true;
    },
    ensureProfileDir: () => '/tmp/profile',
    launchChrome: async () => {
      touched = true;
      throw new Error('must not launch');
    },
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
    downloadImages: async () => ({ images: [], skipped: 0, totalBytes: 0 }),
  };
  await assert.rejects(
    execute({
      params: { body: 'body without subject' },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    codeIs('invalid_params'),
  );
  assert.equal(touched, false);
});
