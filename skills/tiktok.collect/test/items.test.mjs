import assert from 'node:assert/strict';
import test from 'node:test';

import { finalizeCollect } from '../src/params.mjs';

const NOW = Date.UTC(2026, 11, 10);
const VIDEO = 'https://www.tiktok.com/@dealer/video/7312345678901234567';

test('finalizeCollect appends unified items[] and replies[] for TikTok videos', () => {
  const result = finalizeCollect({
    site: 'tiktok.com',
    target: { kind: 'profile', url: 'https://www.tiktok.com/@dealer', handle: 'dealer' },
    posts: [
      {
        url: VIDEO,
        text: 'Toyota Highlander 2017 for sale, price ₦18,000,000',
        postedAt: '2026-12-01T00:00:00Z',
        authorName: 'Dealer',
        authorProfileUrl: 'https://www.tiktok.com/@dealer',
        comments: [
          { authorName: 'Buyer', authorProfileUrl: 'https://www.tiktok.com/@buyer', text: 'How much?', postedAt: '2026-12-02T00:00:00Z', url: VIDEO },
          { authorName: 'Buyer2', authorProfileUrl: 'https://www.tiktok.com/@buyer2', text: 'Looking for this car', postedAt: '2026-12-02T00:00:00Z', url: VIDEO },
        ],
      },
      {
        url: 'https://www.tiktok.com/@other/video/7312345678901234568',
        text: 'Wanted: 2019 Honda Accord',
        postedAt: '2026-12-03T00:00:00Z',
        authorName: 'Other',
        authorProfileUrl: 'https://www.tiktok.com/@other',
      },
    ],
    limit: 10,
    xDays: 60,
    includeComments: true,
    maxComments: 5,
    now: NOW,
  });

  assert.equal(result.site, 'tiktok.com');
  assert.equal(result.count, 2);
  assert.equal(result.posts.length, 2);
  assert.equal(result.items.length, 2);

  const item = result.items[0];
  assert.equal(item.site, 'tiktok');
  assert.equal(item.sourceType, 'social_post');
  assert.equal(item.url, VIDEO);
  assert.equal(item.authorName, 'Dealer');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Highlander');
  assert.equal(item.year, 2017);
  assert.equal(item.price, 18000000);
  assert.equal(item.currency, 'NGN');
  assert.equal(item.relationType, 'sell');
  assert.ok(item.confidence <= 0.7);
  assert.equal(result.items[1].relationType, 'buy');
  assert.equal(result.items[1].brand, 'Honda');
  assert.equal(result.items[1].model, 'Accord');

  assert.equal(result.replies.length, 2);
  assert.equal(result.replies[0].site, 'tiktok');
  assert.equal(result.replies[0].sourceType, 'comment');
  assert.equal(result.replies[0].postUrl, VIDEO);
  assert.equal(result.replies[0].relationType, 'price_ask');
  assert.equal(result.replies[1].relationType, 'buy');
});

test('finalizeCollect without comments returns empty replies', () => {
  const result = finalizeCollect({
    site: 'tiktok.com',
    target: { kind: 'profile', url: 'https://www.tiktok.com/@dealer', handle: 'dealer' },
    posts: [{ url: VIDEO, text: 'Clean Toyota Corolla for sale', postedAt: '2026-12-01T00:00:00Z' }],
    limit: 5,
    xDays: 60,
    includeComments: false,
    now: NOW,
  });
  assert.deepEqual(result.replies, []);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].model, 'Corolla');
});
