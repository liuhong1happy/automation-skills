import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CAPTCHA_PROMPT,
  buildOcrRequest,
  extractJsonObject,
  parseCaptchaReply,
  parseServerAddress,
} from '../deps/core.recaptcha/deps/core.ocr/src/ocr.mjs';

test('parseServerAddress reads TOML server and strips trailing slash', () => {
  assert.equal(parseServerAddress('server = "https://automation.example.com/"\nagent_id = "ag_1"\n'), 'https://automation.example.com');
  assert.equal(parseServerAddress("server = 'https://a.test'\n"), 'https://a.test');
  assert.equal(parseServerAddress('agent_id = "ag_1"\n'), '');
  assert.equal(parseServerAddress(null), '');
});

test('extractJsonObject tolerates markdown fences and extra prose', () => {
  assert.deepEqual(extractJsonObject('```json\n{"cells":[1,2]}\n```'), { cells: [1, 2] });
  assert.deepEqual(extractJsonObject('结果如下：{"target":"楼梯","cells":[0,3]} 完毕'), { target: '楼梯', cells: [0, 3] });
  assert.equal(extractJsonObject('not json'), null);
  assert.equal(extractJsonObject('[1,2,3]'), null);
});

test('parseCaptchaReply normalizes cells and enforces bounds', () => {
  const r = parseCaptchaReply('{"target":" 楼梯 ","cells":["5", 0, 0, 12, -1, "x", 3]}', 9);
  assert.deepEqual(r, { target: '楼梯', cells: [0, 3, 5] });
  assert.deepEqual(parseCaptchaReply('{"target":"none","cells":[]}', 9), { target: 'none', cells: [] });
  assert.equal(parseCaptchaReply('{"target":"x"}', 9), null);
  assert.equal(parseCaptchaReply('no json', 9), null);
});

test('buildOcrRequest builds data URL body and prompt', () => {
  const body = buildOcrRequest('AAAA', 'image/png');
  assert.equal(body.image, 'data:image/png;base64,AAAA');
  assert.equal(body.prompt, CAPTCHA_PROMPT);
  assert.equal(body.jsonMode, true);
  assert.equal(body.maxTokens, 2048);
  assert.ok(body.prompt.includes('"target"') && body.prompt.includes('"cells"'));
});
