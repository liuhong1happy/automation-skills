import test from 'node:test';
import assert from 'node:assert/strict';

import { execute } from '../src/skill.mjs';

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

class AbortError extends Error {
  constructor(message = 'aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

function makeCtx(overrides = {}) {
  return {
    signal: new AbortController().signal,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
    ...overrides,
  };
}

test('execute：默认模板返回 variants', async () => {
  const result = await execute({
    params: { vehicle: { brand: 'Toyota', model: 'Corolla', year: 2021 } },
    ctx: makeCtx(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'template');
  assert.equal(result.variants.length, 1);
  assert.ok(result.variants[0].title.includes('Toyota'));
});

test('execute：注入 ctx.sdk.llm 且 useLlm=true 时使用 provider', async () => {
  const result = await execute({
    params: { vehicle: { brand: 'Toyota', model: 'Corolla', year: 2021 }, useLlm: true },
    ctx: makeCtx({
      sdk: {
        SkillError,
        AbortError,
        llm: async () => ({ title: 'LLM title', body: 'LLM body', tags: ['#LLM'] }),
      },
    }),
  });
  assert.equal(result.source, 'llm');
  assert.equal(result.variants[0].title, 'LLM title');
});

test('execute：已取消时抛 AbortError', async () => {
  const controller = new AbortController();
  controller.abort();
  const sdk = { SkillError, AbortError };
  await assert.rejects(
    execute({
      params: { vehicle: { brand: 'Toyota' } },
      ctx: makeCtx({ signal: controller.signal, sdk }),
    }),
    (error) => error instanceof AbortError,
  );
});

test('execute：未知渠道抛 invalid_params', async () => {
  await assert.rejects(
    execute({
      params: { vehicle: { brand: 'Toyota' }, channel: 'myspace' },
      ctx: makeCtx(),
    }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
});
