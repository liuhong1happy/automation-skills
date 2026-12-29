import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  describeCommands,
  helperInvocation,
  normalizeModifiers,
  normalizeParams,
  parseCommand,
  resolveKeyCode,
} from '../src/params.mjs';

const ARTIFACT = '/tmp/ops-artifacts/run-1';

function expectInvalid(fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params');
    return true;
  });
}

test('parseCommand: mouse ops', () => {
  assert.deepEqual(parseCommand('click 100 200'), { op: 'click', x: 100, y: 200, button: 'left', clickCount: 1 });
  assert.deepEqual(parseCommand('click 10.5 20 right 2'), { op: 'click', x: 10.5, y: 20, button: 'right', clickCount: 2 });
  assert.deepEqual(parseCommand('move 1 2'), { op: 'move', x: 1, y: 2 });
  assert.deepEqual(parseCommand('drag 1 2 30 40 800 middle'), { op: 'drag', x: 1, y: 2, toX: 30, toY: 40, durationMs: 800, button: 'middle' });
  assert.deepEqual(parseCommand('scroll 0 -300'), { op: 'scroll', dx: 0, dy: -300, x: null, y: null });
  assert.deepEqual(parseCommand('scroll 10 20 5 6'), { op: 'scroll', dx: 10, dy: 20, x: 5, y: 6 });
  expectInvalid(() => parseCommand('click 1'));
  expectInvalid(() => parseCommand('click 1 2 back'));
  expectInvalid(() => parseCommand('click 1 2 left 9'));
  expectInvalid(() => parseCommand('scroll 99999 0'));
});

test('parseCommand: type/key/wait', () => {
  assert.deepEqual(parseCommand('type hello world'), { op: 'type', text: 'hello world' });
  assert.deepEqual(parseCommand('type  hello'), { op: 'type', text: 'hello' });
  assert.deepEqual(parseCommand('type line1\nline2'), { op: 'type', text: 'line1\nline2' });
  assert.deepEqual(parseCommand('clipboard hello 世界'), { op: 'clipboard', text: 'hello 世界' });
  assert.deepEqual(parseCommand('paste https://example.com/a'), { op: 'paste', text: 'https://example.com/a' });
  assert.deepEqual(parseCommand('paste'), { op: 'paste', text: null });
  expectInvalid(() => parseCommand('clipboard'));
  expectInvalid(() => parseCommand('clipboard ' + 'a'.repeat(5001)));
  expectInvalid(() => parseCommand('type'));
  expectInvalid(() => parseCommand('type ' + 'a'.repeat(5001)));
  assert.deepEqual(parseCommand('key enter'), { op: 'key', keyCode: 36, modifiers: [] });
  assert.deepEqual(parseCommand('key s cmd+shift'), { op: 'key', keyCode: 1, modifiers: ['cmd', 'shift'] });
  assert.deepEqual(parseCommand('key 48'), { op: 'key', keyCode: 48, modifiers: [] });
  expectInvalid(() => parseCommand('key hyper'));
  expectInvalid(() => parseCommand('key s cmd+hyper'));
  assert.deepEqual(parseCommand('wait 250'), { op: 'wait', ms: 250 });
  expectInvalid(() => parseCommand('wait 99999'));
  expectInvalid(() => parseCommand('unknown 1 2'));
  expectInvalid(() => parseCommand(''));
  expectInvalid(() => parseCommand(123));
});

test('normalizeParams: observe defaults and act validation', () => {
  const obs = normalizeParams({ artifactDir: ARTIFACT });
  assert.equal(obs.action, 'observe');
  assert.equal(obs.dryRun, true);
  assert.equal(obs.captureAfter, true);
  assert.deepEqual(obs.commands, []);

  const act = normalizeParams({ action: 'act', artifactDir: ARTIFACT, commands: ['click 1 2', 'wait 10'], dryRun: false });
  assert.equal(act.action, 'act');
  assert.equal(act.dryRun, false);
  assert.equal(act.commands.length, 2);

  expectInvalid(() => normalizeParams({ action: 'act', artifactDir: ARTIFACT }));
  expectInvalid(() => normalizeParams({ action: 'act', artifactDir: ARTIFACT, commands: [] }));
  expectInvalid(() => normalizeParams({ action: 'act', artifactDir: ARTIFACT, commands: Array(51).fill('wait 1') }));
  expectInvalid(() => normalizeParams({ action: 'nope', artifactDir: ARTIFACT }));
  expectInvalid(() => normalizeParams({ action: 'observe' }));
  expectInvalid(() => normalizeParams({ action: 'observe', artifactDir: ARTIFACT, dryRun: 'false' }));
});

test('helperInvocation and describeCommands', () => {
  const cmd = parseCommand('type secret 123');
  assert.deepEqual(helperInvocation(cmd), { args: ['type', '8'], stdin: 'secret 123' });
  assert.deepEqual(describeCommands([cmd]), [{ op: 'type', textLength: 10 }]);
  assert.deepEqual(describeCommands([parseCommand('clipboard abc'), parseCommand('paste'), parseCommand('paste xyz')]), [
    { op: 'clipboard', textLength: 3 }, { op: 'paste', textLength: 0 }, { op: 'paste', textLength: 3 },
  ]);
  assert.deepEqual(helperInvocation(parseCommand('click 5 6 right 2')).args, ['click', '5', '6', 'right', '2']);
  assert.deepEqual(helperInvocation(parseCommand('drag 1 2 3 4')).args, ['drag', '1', '2', '3', '4', '500', 'left']);
  assert.deepEqual(helperInvocation(parseCommand('scroll 0 -300 5 6')).args, ['scroll', '0', '-300', '5', '6']);
  assert.deepEqual(helperInvocation(parseCommand('key a cmd')).args, ['key', '0', 'cmd']);
});

test('resolveKeyCode/normalizeModifiers', () => {
  assert.equal(resolveKeyCode('enter'), 36);
  assert.equal(resolveKeyCode('A'), 0);
  assert.equal(resolveKeyCode('esc'), 53);
  assert.deepEqual(normalizeModifiers('cmd+shift+option'), ['cmd', 'shift', 'alt']);
  assert.deepEqual(normalizeModifiers(''), []);
});
