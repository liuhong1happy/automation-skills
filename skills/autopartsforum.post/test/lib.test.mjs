import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  forumName,
  normalizeForumId,
  normalizeParams,
  pickCredentials,
} from '../src/lib.mjs';

test('normalizeForumId accepts ids and aliases', () => {
  assert.equal(normalizeForumId(undefined), 42);
  assert.equal(normalizeForumId(34), 34);
  assert.equal(normalizeForumId('42'), 42);
  assert.equal(normalizeForumId('classifieds'), 42);
  assert.equal(normalizeForumId('suppliers'), 34);
  assert.equal(forumName(42), 'Auto Parts Classifieds');
  assert.equal(forumName(999), 'Forum #999');
  assert.throws(() => normalizeForumId('bad'), ParamError);
  assert.throws(() => normalizeForumId(0), ParamError);
});

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams({ title: '  Hello   world  ', body: ' Body text ' });
  assert.equal(p.title, 'Hello world');
  assert.equal(p.body, 'Body text');
  assert.equal(p.forumId, 42);
  assert.equal(p.forumName, 'Auto Parts Classifieds');
  assert.equal(p.accountRef, 'autopartsforum-main');
  assert.equal(p.dryRun, true);
  assert.equal(p.timeoutMs, 180000);
  assert.throws(() => normalizeParams({ title: '', body: 'x' }), ParamError);
  assert.throws(() => normalizeParams({ title: 'a', body: 'x' }), ParamError);
  assert.throws(() => normalizeParams({ title: 'ok', body: '' }), ParamError);
  assert.throws(() => normalizeParams({ title: 'ok', body: 'x', accountRef: 'bad/name' }), ParamError);
});

test('pickCredentials matches accountRef and fallback', () => {
  const secrets = {
    'autopartsforum-soniaschlief798702': { username: 'sonia@example.com', password: 'p1' },
    autopartsforum: { username: 'main', password: 'p2' },
  };
  assert.deepEqual(pickCredentials(secrets, 'autopartsforum-soniaschlief798702'), { username: 'sonia@example.com', password: 'p1' });
  assert.deepEqual(pickCredentials(secrets, 'autopartsforum-main'), { username: 'main', password: 'p2' });
  assert.equal(pickCredentials(secrets, 'autopartsforum-unknown'), null);
  assert.equal(pickCredentials(null, 'x'), null);
});

test('buildResult fields', () => {
  const r = buildResult({ status: 'pending_approval', dryRun: false, title: 'Hi', forumId: 42, moderationPending: true });
  assert.equal(r.site, 'autopartsforum');
  assert.equal(r.status, 'pending_approval');
  assert.equal(r.moderationPending, true);
  assert.equal(r.forumName, 'Auto Parts Classifieds');
});
