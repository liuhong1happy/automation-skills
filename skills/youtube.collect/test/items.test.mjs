import assert from 'node:assert/strict';
import test from 'node:test';

import { finalizeCollect } from '../src/params.mjs';

const NOW = Date.UTC(2026, 11, 10);
const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

test('finalizeCollect appends unified video items[] and comment replies[] for YouTube', () => {
  const result = finalizeCollect({
    site: 'youtube.com',
    target: { kind: 'video', url: VIDEO, handle: 'dQw4w9WgXcQ' },
    posts: [
      {
        url: VIDEO,
        text: '2016 Toyota Land Cruiser for sale $25,000',
        postedAt: '2026-12-01T00:00:00Z',
        authorName: 'Dealer Channel',
        authorProfileUrl: 'https://www.youtube.com/@dealer',
        comments: [
          { authorName: 'Buyer', authorProfileUrl: 'https://www.youtube.com/@buyer', text: 'What is the last price?', postedAt: '2026-12-02T00:00:00Z', url: VIDEO },
          { authorName: 'Buyer2', authorProfileUrl: 'https://www.youtube.com/@buyer2', text: 'How much is this?', postedAt: '2026-12-02T00:00:00Z', url: VIDEO },
        ],
      },
    ],
    limit: 5,
    xDays: 60,
    includeComments: true,
    maxComments: 5,
    now: NOW,
  });

  assert.equal(result.site, 'youtube.com');
  assert.equal(result.count, 1);
  assert.equal(result.posts.length, 1);
  assert.equal(result.items.length, 1);

  const item = result.items[0];
  assert.equal(item.site, 'youtube');
  assert.equal(item.sourceType, 'video');
  assert.equal(item.url, VIDEO);
  assert.equal(item.title, '2016 Toyota Land Cruiser for sale $25,000');
  assert.equal(item.text, '2016 Toyota Land Cruiser for sale $25,000');
  assert.equal(item.authorName, 'Dealer Channel');
  assert.equal(item.authorUrl, 'https://www.youtube.com/@dealer');
  assert.equal(item.brand, 'Toyota');
  assert.equal(item.model, 'Land Cruiser');
  assert.equal(item.year, 2016);
  assert.equal(item.price, 25000);
  assert.equal(item.currency, 'USD');
  assert.equal(item.relationType, 'sell');
  assert.equal(item.confidence, 0.68);

  assert.equal(result.replies.length, 2);
  assert.equal(result.replies[0].site, 'youtube');
  assert.equal(result.replies[0].sourceType, 'comment');
  assert.equal(result.replies[0].postUrl, VIDEO);
  assert.equal(result.replies[0].relationType, 'price_ask');
  assert.equal(result.replies[1].relationType, 'price_ask');
});

test('YouTube channel videos list yields items without replies', () => {
  const result = finalizeCollect({
    site: 'youtube.com',
    target: { kind: 'channel', url: 'https://www.youtube.com/@dealer', handle: 'dealer' },
    posts: [
      { url: VIDEO, text: 'Wanted Toyota Hilux 2020', postedAt: '2026-12-01T00:00:00Z', authorName: 'Dealer Channel' },
    ],
    limit: 5,
    xDays: 60,
    includeComments: false,
    now: NOW,
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].relationType, 'buy');
  assert.deepEqual(result.replies, []);
});
