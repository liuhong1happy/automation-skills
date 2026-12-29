// system.remote_ui 的纯函数层：命令解析/校验、按键映射、ops-input 参数构造。
// 命令字符串数组示例：["click 600 300", "type hello world", "key enter", "wait 500"]。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'system.remote_ui';
export const ACTIONS = ['observe', 'act'];
export const MAX_COMMANDS = 50;
export const MAX_WAIT_MS = 10000;
export const TEXT_MAX_LEN = 5000;

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError('invalid_params', message);
}

const NAMED_KEYS = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11,
  q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, '1': 18, '2': 19, '3': 20,
  '4': 21, '6': 22, '5': 23, '=': 24, '9': 25, '7': 26, '-': 27, '8': 28,
  '0': 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, l: 37, j: 38,
  "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46,
  '.': 47, '`': 50,
  return: 36, enter: 36, tab: 48, space: 49, backspace: 51, delete: 51,
  escape: 53, esc: 53, forwarddelete: 117,
  left: 123, arrowleft: 123, right: 124, arrowright: 124,
  down: 125, arrowdown: 125, up: 126, arrowup: 126,
  home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97,
  f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

function parseNumber(token, name) {
  if (token === undefined || token === null || token === '') throw invalid(`${name} is required`);
  const n = Number(token);
  if (!Number.isFinite(n)) throw invalid(`${name} must be a number`);
  if (n < -100000 || n > 100000) throw invalid(`${name} is out of range`);
  return n;
}

function parseInteger(token, name, min, max) {
  if (token === undefined || token === null || token === '') throw invalid(`${name} is required`);
  if (!/^-?\d+$/.test(String(token).trim())) throw invalid(`${name} must be an integer`);
  const n = Number(token);
  if (n < min || n > max) throw invalid(`${name} must be in ${min}..${max}`);
  return n;
}

function parseButton(token) {
  if (!token) return 'left';
  const b = String(token).toLowerCase();
  if (!['left', 'right', 'middle'].includes(b)) throw invalid(`button must be left/right/middle, got ${token}`);
  return b;
}

export function resolveKeyCode(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') throw invalid('key is required');
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    if (n < 0 || n > 127) throw invalid('keyCode must be in 0..127');
    return n;
  }
  const normalized = value.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, normalized)) return NAMED_KEYS[normalized];
  throw invalid(`unsupported key: ${value}`);
}

export function normalizeModifiers(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return [];
  const out = [];
  const seen = new Set();
  for (const part of text.split(/[\s,+]+/)) {
    const m = part.trim().toLowerCase();
    if (m === '') continue;
    let canonical;
    if (m === 'cmd' || m === 'command' || m === 'meta') canonical = 'cmd';
    else if (m === 'shift') canonical = 'shift';
    else if (m === 'alt' || m === 'option') canonical = 'alt';
    else if (m === 'ctrl' || m === 'control') canonical = 'ctrl';
    else throw invalid(`unsupported modifier: ${part}`);
    if (!seen.has(canonical)) { seen.add(canonical); out.push(canonical); }
  }
  return out;
}

/** 解析单条命令字符串为结构化操作。 */
export function parseCommand(raw, index = 0) {
  if (typeof raw !== 'string') throw invalid(`commands[${index}] must be a string`);
  const text = raw;
  if (text.trim() === '') throw invalid(`commands[${index}] is empty`);
  const m = text.match(/^\s*([A-Za-z]+)(?:\s+([\s\S]*))?$/);
  if (!m) throw invalid(`commands[${index}] invalid: ${text.slice(0, 40)}`);
  const verb = m[1].toLowerCase();
  const rest = m[2] ?? '';
  const tokens = rest.trim() === '' ? [] : rest.trim().split(/\s+/);

  if (verb === 'wait') {
    const ms = parseInteger(tokens[0], 'wait ms', 0, MAX_WAIT_MS);
    return { op: 'wait', ms };
  }
  if (verb === 'move') {
    if (tokens.length !== 2) throw invalid('move requires: move x y');
    return { op: 'move', x: parseNumber(tokens[0], 'x'), y: parseNumber(tokens[1], 'y') };
  }
  if (verb === 'click') {
    if (tokens.length < 2 || tokens.length > 4) throw invalid('click requires: click x y [left|right|middle] [count]');
    const x = parseNumber(tokens[0], 'x');
    const y = parseNumber(tokens[1], 'y');
    const button = parseButton(tokens[2]);
    const clickCount = tokens[3] === undefined ? 1 : parseInteger(tokens[3], 'clickCount', 1, 3);
    return { op: 'click', x, y, button, clickCount };
  }
  if (verb === 'drag') {
    if (tokens.length < 4 || tokens.length > 6) throw invalid('drag requires: drag x y toX toY [durationMs] [button]');
    const x = parseNumber(tokens[0], 'x');
    const y = parseNumber(tokens[1], 'y');
    const toX = parseNumber(tokens[2], 'toX');
    const toY = parseNumber(tokens[3], 'toY');
    const durationMs = tokens[4] === undefined ? 500 : Math.min(Math.max(parseInteger(tokens[4], 'durationMs', 100, 10000), 100), 10000);
    const button = parseButton(tokens[5]);
    return { op: 'drag', x, y, toX, toY, durationMs, button };
  }
  if (verb === 'scroll') {
    if (tokens.length !== 2 && tokens.length !== 4) throw invalid('scroll requires: scroll dx dy [x y]');
    const dx = parseInteger(tokens[0], 'dx', -5000, 5000);
    const dy = parseInteger(tokens[1], 'dy', -5000, 5000);
    const out = { op: 'scroll', dx, dy, x: null, y: null };
    if (tokens.length === 4) {
      out.x = parseNumber(tokens[2], 'x');
      out.y = parseNumber(tokens[3], 'y');
    }
    return out;
  }
  if (verb === 'type') {
    // 保留 type 后面的完整文本（包含内部空格/换行；开头的空格/制表符作为分隔符去掉）。
    const content = text.replace(/^\s*type[ \t]*/i, '');
    if (content.length === 0) throw invalid('type requires non-empty text');
    if (content.length > TEXT_MAX_LEN) throw invalid(`type text must be at most ${TEXT_MAX_LEN} characters`);
    return { op: 'type', text: content };
  }
  if (verb === 'clipboard') {
    const content = text.replace(/^\s*clipboard[ \t]*/i, '');
    if (content.length === 0) throw invalid('clipboard requires non-empty text');
    if (content.length > TEXT_MAX_LEN) throw invalid(`clipboard text must be at most ${TEXT_MAX_LEN} characters`);
    return { op: 'clipboard', text: content };
  }
  if (verb === 'paste') {
    // paste 无文本 = 仅发送 Cmd+V（使用当前剪贴板）；带文本 = 先写剪贴板再 Cmd+V。
    const content = text.replace(/^\s*paste[ \t]*/i, '');
    if (content.length > TEXT_MAX_LEN) throw invalid(`paste text must be at most ${TEXT_MAX_LEN} characters`);
    return { op: 'paste', text: content.length > 0 ? content : null };
  }
  if (verb === 'key') {
    if (tokens.length < 1 || tokens.length > 2) throw invalid('key requires: key <key> [cmd+shift]');
    const keyCode = resolveKeyCode(tokens[0]);
    const modifiers = normalizeModifiers(tokens[1] ?? '');
    return { op: 'key', keyCode, modifiers };
  }
  throw invalid(`unsupported command: ${verb}`);
}

export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = String(input.action ?? 'observe').trim().toLowerCase();
  if (!ACTIONS.includes(action)) throw invalid('action must be observe or act');
  const dryRun = typeof input.dryRun === 'boolean' ? input.dryRun : true;
  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') throw invalid('dryRun must be a boolean');
  const captureAfter = input.captureAfter === undefined ? true : input.captureAfter;
  if (typeof captureAfter !== 'boolean') throw invalid('captureAfter must be a boolean');
  const artifactDir = input.artifactDir;
  if (typeof artifactDir !== 'string' || !artifactDir.startsWith('/')) {
    throw invalid('artifactDir is required and must be an absolute path');
  }
  let commands = [];
  if (action === 'act') {
    if (!Array.isArray(input.commands) || input.commands.length === 0) {
      throw invalid('act requires non-empty commands array');
    }
    if (input.commands.length > MAX_COMMANDS) throw invalid(`commands must contain at most ${MAX_COMMANDS} items`);
    commands = input.commands.map((cmd, i) => parseCommand(cmd, i));
  }
  return { action, dryRun, captureAfter, artifactDir, commands };
}

/** 命令描述（type 只暴露长度，不回显文本）。 */
export function describeCommands(commands) {
  return commands.map((c) => {
    if (c.op === 'type' || c.op === 'clipboard') return { op: c.op, textLength: c.text.length };
    if (c.op === 'paste') return { op: c.op, textLength: c.text ? c.text.length : 0 };
    return { ...c };
  });
}

/** 生成 ops-input helper 的调用参数。 */
export function helperInvocation(cmd) {
  if (cmd.op === 'move') return { args: ['move', String(cmd.x), String(cmd.y)], stdin: '' };
  if (cmd.op === 'click') return { args: ['click', String(cmd.x), String(cmd.y), cmd.button, String(cmd.clickCount)], stdin: '' };
  if (cmd.op === 'drag') return { args: ['drag', String(cmd.x), String(cmd.y), String(cmd.toX), String(cmd.toY), String(cmd.durationMs), cmd.button], stdin: '' };
  if (cmd.op === 'scroll') {
    const args = ['scroll', String(cmd.dx), String(cmd.dy)];
    if (cmd.x !== null && cmd.y !== null) args.push(String(cmd.x), String(cmd.y));
    return { args, stdin: '' };
  }
  if (cmd.op === 'type') return { args: ['type', '8'], stdin: cmd.text };
  if (cmd.op === 'key') return { args: ['key', String(cmd.keyCode), cmd.modifiers.join(',')], stdin: '' };
  throw invalid(`unsupported op: ${cmd.op}`);
}
