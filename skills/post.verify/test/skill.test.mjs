import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import * as skill from '../src/skill.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(here, '..', 'manifest.json'), 'utf8'));

test('post.verify manifest and exports stay aligned', () => {
  assert.equal(manifest.id, 'post.verify');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(skill.id, manifest.id);
  assert.equal(skill.version, manifest.version);
  assert.equal(typeof skill.execute, 'function');
  assert.equal(manifest.sideEffects, false);
  assert.ok(manifest.permissions.includes('account:read'));
  const names = manifest.params.map((p) => p.name);
  for (const name of ['url', 'accountRef', 'postId', 'site']) {
    assert.ok(names.includes(name), `missing param ${name}`);
  }
});

test('post.verify rejects empty params before touching the browser', async () => {
  await assert.rejects(
    () => skill.execute({ params: {}, ctx: { sdk: { SkillError: class extends Error { constructor(code, message) { super(message); this.code = code; } } } } }),
    /url is required/,
  );
});
