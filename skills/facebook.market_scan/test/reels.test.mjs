import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isReelUrl,
  normalizeReelUrl,
  normalizeReelsUrl,
  pickReelAuthorHref,
  reelSkipReason,
} from '../src/reels.mjs';

test('isReelUrl: accepts /reel/<id> and /reels/<id>, rejects /watch and profile links', () => {
  assert.equal(isReelUrl('https://www.facebook.com/reel/1234567890'), true);
  assert.equal(isReelUrl('https://www.facebook.com/reels/1234567890/'), true);
  assert.equal(isReelUrl('https://m.facebook.com/reel/1234567890'), true);
  assert.equal(isReelUrl('/reel/1234567890'), true);
  assert.equal(isReelUrl('https://www.facebook.com/watch/?v=1234567890'), false);
  assert.equal(isReelUrl('https://www.facebook.com/videos/1234567890'), false);
  assert.equal(isReelUrl('https://www.facebook.com/alice'), false);
  // Reels 顶部导航也是 /reel/xxx，但不是单条 reel。
  assert.equal(isReelUrl('https://www.facebook.com/reel/following/'), false);
  assert.equal(isReelUrl('https://www.facebook.com/reel/profile/'), false);
  assert.equal(normalizeReelUrl('https://www.facebook.com/reel/following/'), null);
  assert.equal(isReelUrl('http://www.facebook.com/reel/123'), false);
  assert.equal(isReelUrl('https://evil.example.com/reel/123'), false);
  assert.equal(isReelUrl(null), false);
});

test('normalizeReelUrl: canonical https://www.facebook.com/reel/<id>/ or null', () => {
  assert.equal(
    normalizeReelUrl('https://www.facebook.com/reel/1234567890'),
    'https://www.facebook.com/reel/1234567890/',
  );
  assert.equal(
    normalizeReelUrl('https://m.facebook.com/reels/1234567890/?ref=share'),
    'https://www.facebook.com/reel/1234567890/',
  );
  assert.equal(normalizeReelUrl('/reels/1234567890/'), 'https://www.facebook.com/reel/1234567890/');
  // /watch/?v= 明确拒绝，不能当成 reel。
  assert.equal(normalizeReelUrl('https://www.facebook.com/watch/?v=1234567890'), null);
  assert.equal(normalizeReelUrl('https://www.facebook.com/groups/123/posts/456'), null);
  assert.equal(normalizeReelUrl(''), null);
});

test('normalizeReelsUrl: feed entry vs single reel', () => {
  assert.equal(normalizeReelsUrl('https://www.facebook.com/reels/'), 'https://www.facebook.com/reels/');
  assert.equal(normalizeReelsUrl('https://facebook.com/reels'), 'https://www.facebook.com/reels/');
  assert.equal(
    normalizeReelsUrl('https://www.facebook.com/reel/1234567890'),
    'https://www.facebook.com/reel/1234567890/',
  );
  assert.equal(normalizeReelsUrl('https://www.facebook.com/watch/?v=1'), null);
  assert.equal(normalizeReelsUrl('https://evil.example.com/reels/'), null);
});

test('pickReelAuthorHref: picks a personal profile and skips group/page links', () => {
  assert.equal(
    pickReelAuthorHref(['/groups/123456', '/groups/123456/user/61555875674144/']),
    'https://www.facebook.com/profile.php?id=61555875674144',
  );
  assert.equal(
    pickReelAuthorHref(['https://www.facebook.com/alice', 'https://www.facebook.com/bob']),
    'https://www.facebook.com/alice',
  );
  assert.equal(pickReelAuthorHref(['/groups/123456', '/pages/somepage']), null);
  assert.equal(pickReelAuthorHref([]), null);
  assert.equal(pickReelAuthorHref(null), null);
});

test('reelSkipReason: distinct reasons for missing permalink/author/caption', () => {
  const reel = 'https://www.facebook.com/reel/123/';
  assert.equal(reelSkipReason({ permalink: 'https://www.facebook.com/watch/?v=1', authorHref: '/alice', text: 'x' }), 'no_permalink');
  assert.equal(reelSkipReason({ permalink: reel, authorHref: '/groups/123456', text: 'x' }), 'author_unavailable');
  assert.equal(reelSkipReason({ permalink: reel, authorHref: '/alice', text: '   ' }), 'empty_caption');
  assert.equal(reelSkipReason({ permalink: reel, authorHref: '/alice', text: 'Toyota for sale' }), null);
});
