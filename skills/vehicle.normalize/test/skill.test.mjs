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

class AbortError extends Error {}

function makeCtx() {
  return {
    signal: new AbortController().signal,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
  };
}

test('execute：返回固定结果形状', async () => {
  const result = await execute({
    params: { brand: 'Toyota', model: 'Corolla', year: 2021, price: 'USD 12,800' },
    ctx: makeCtx(),
  });
  assert.equal(result.ok, true);
  assert.equal(result.vehicle.brand, 'Toyota');
  assert.equal(result.vehicle.price.text, 'USD 12,800.00');
});

test('execute：无车辆字段时抛 invalid_params', async () => {
  await assert.rejects(
    execute({ params: {}, ctx: makeCtx() }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
});
