import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  buildHelperInvocation,
  describePlan,
  normalizeModifiers,
  normalizeParams,
  resolveKeyCode,
} from '../src/params.mjs';

function expectInvalid(fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params');
    return true;
  });
}

test('normalizeParams: defaults and status', () => {
  const n = normalizeParams({});
  assert.equal(n.action, 'status');
  assert.equal(n.dryRun, true);
  assert.equal(n.button, 'left');
  assert.equal(n.clickCount, 1);
  assert.equal(n.durationMs, 500);
  assert.equal(n.intervalMs, 8);
  assert.deepEqual(n.modifiers, []);
});

test('normalizeParams: coordinates and actions', () => {
  const move = normalizeParams({ action: 'move', x: 100, y: 200 });
  assert.equal(move.x, 100);
  assert.equal(move.y, 200);
  assert.deepEqual(buildHelperInvocation(move), { args: ['move', '100', '200'], stdin: '' });

  const click = normalizeParams({ action: 'click', x: '10.5', y: 20, button: 'RIGHT', clickCount: 2 });
  assert.equal(click.button, 'right');
  assert.equal(click.clickCount, 2);
  assert.deepEqual(buildHelperInvocation(click).args, ['click', '10.5', '20', 'right', '2']);

  const drag = normalizeParams({ action: 'drag', x: 1, y: 2, toX: 30, toY: 40, durationMs: 99999 });
  assert.equal(drag.durationMs, 10000);
  assert.deepEqual(buildHelperInvocation(drag).args, ['drag', '1', '2', '30', '40', '10000', 'left']);

  const scroll = normalizeParams({ action: 'scroll', dx: 0, dy: -300, x: 5, y: 6 });
  assert.equal(scroll.dy, -300);
  assert.deepEqual(buildHelperInvocation(scroll).args, ['scroll', '0', '-300', '5', '6']);
  expectInvalid(() => normalizeParams({ action: 'scroll', dx: 1 }));
  expectInvalid(() => normalizeParams({ action: 'scroll', dx: 99999, dy: 0 }));
});

test('normalizeParams: type and dryRun flag', () => {
  const type = normalizeParams({ action: 'type', text: 'hello 世界\n', dryRun: false, intervalMs: 999 });
  assert.equal(type.dryRun, false);
  assert.equal(type.intervalMs, 500);
  assert.deepEqual(buildHelperInvocation(type), { args: ['type', '500'], stdin: 'hello 世界\n' });
  const plan = describePlan(type);
  assert.equal(plan.textLength, 9);
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'text'), false);
  expectInvalid(() => normalizeParams({ action: 'type', text: '' }));
  expectInvalid(() => normalizeParams({ action: 'type', text: 'a'.repeat(5001) }));
});

test('normalizeParams: validation errors', () => {
  expectInvalid(() => normalizeParams({ action: 'nope' }));
  expectInvalid(() => normalizeParams({ action: 'move', x: 1 }));
  expectInvalid(() => normalizeParams({ action: 'click', x: 'abc', y: 1 }));
  expectInvalid(() => normalizeParams({ action: 'drag', x: 0, y: 0, toX: 1 }));
  expectInvalid(() => normalizeParams({ action: 'click', x: 0, y: 0, button: 'back' }));
  expectInvalid(() => normalizeParams({ action: 'click', x: 0, y: 0, clickCount: 5 }));
  expectInvalid(() => normalizeParams({ action: 'type', text: 'x', dryRun: 'false' }));
  expectInvalid(() => normalizeParams({ action: 'key' }));
});

test('resolveKeyCode: names, single chars, numeric keyCode', () => {
  assert.equal(resolveKeyCode({ key: 'enter' }), 36);
  assert.equal(resolveKeyCode({ key: 'RETURN' }), 36);
  assert.equal(resolveKeyCode({ key: 'a' }), 0);
  assert.equal(resolveKeyCode({ key: 'A' }), 0);
  assert.equal(resolveKeyCode({ key: '1' }), 18);
  assert.equal(resolveKeyCode({ key: 'esc' }), 53);
  assert.equal(resolveKeyCode({ key: 'left' }), 123);
  assert.equal(resolveKeyCode({ key: 'f12' }), 111);
  assert.equal(resolveKeyCode({ keyCode: 48 }), 48);
  assert.equal(resolveKeyCode({ key: '48' }), 48);
  expectInvalid(() => resolveKeyCode({ key: 'hyper' }));
  expectInvalid(() => resolveKeyCode({ keyCode: 200 }));
});

test('normalizeModifiers: aliases and dedupe', () => {
  assert.deepEqual(normalizeModifiers(['Command', 'shift', 'CMD', 'option', 'control']), ['cmd', 'shift', 'alt', 'ctrl']);
  assert.deepEqual(normalizeModifiers('cmd'), ['cmd']);
  assert.deepEqual(normalizeModifiers(undefined), []);
  expectInvalid(() => normalizeModifiers(['meta2']));
  expectInvalid(() => normalizeModifiers([42]));
});

test('buildHelperInvocation: key', () => {
  const key = normalizeParams({ action: 'key', key: 'c', modifiers: ['cmd'] });
  assert.equal(key.keyCode, 8);
  assert.deepEqual(buildHelperInvocation(key).args, ['key', '8', 'cmd']);
  assert.deepEqual(describePlan(key), { action: 'key', dryRun: true, keyCode: 8, modifiers: ['cmd'] });
});
