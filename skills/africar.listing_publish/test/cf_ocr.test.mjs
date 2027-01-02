import test from 'node:test';
import assert from 'node:assert/strict';
import { TURNSTILE_PROMPT, parseTurnstileReply } from '../deps/core.cloudflare/src/cloudflare.mjs';
import { parseServerAddress, buildOcrRequest } from '../deps/core.cloudflare/deps/core.ocr/src/ocr.mjs';

test('parseServerAddress reads server from ~/.ops/config.toml text', () => {
  assert.equal(parseServerAddress('server = "https://automation.17ued.top/"\nname = "x"'), 'https://automation.17ued.top');
  assert.equal(parseServerAddress('name = "x"'), '');
});

test('parseTurnstileReply parses normalized click coordinates and text', () => {
  assert.deepEqual(parseTurnstileReply('{"click":[120,320],"text":"Verify you are human"}'), {
    x: 120, y: 320, text: 'Verify you are human',
  });
  assert.deepEqual(parseTurnstileReply('```json\n{"x":0.25,"y":0.5}\n```'), { x: 250, y: 500, text: '' });
  assert.deepEqual(parseTurnstileReply('{"clicks":[[900,1000]]}'), { x: 900, y: 1000, text: '' });
  assert.equal(parseTurnstileReply('{"click":[]}'), null);
  assert.equal(parseTurnstileReply('not json'), null);
});

test('buildOcrRequest encodes image data url and prompt', () => {
  const body = buildOcrRequest('AAAA', 'image/png', TURNSTILE_PROMPT);
  assert.equal(body.image, 'data:image/png;base64,AAAA');
  assert.equal(body.jsonMode, true);
  assert.ok(body.prompt.includes('Turnstile'));
});
