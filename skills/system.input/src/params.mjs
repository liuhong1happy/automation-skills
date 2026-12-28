// system.input 的纯函数层：参数校验、按键名→macOS virtual keyCode 映射、helper 参数构造。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'system.input';
export const ACTIONS = ['status', 'request_permission', 'move', 'click', 'drag', 'scroll', 'type', 'key'];
export const INPUT_ACTIONS = new Set(['move', 'click', 'drag', 'scroll', 'type', 'key']);
export const BUTTONS = ['left', 'right', 'middle'];
export const MODIFIERS = ['cmd', 'shift', 'alt', 'ctrl'];

export const CLICK_COUNT_MIN = 1;
export const CLICK_COUNT_MAX = 3;
export const DURATION_DEFAULT_MS = 500;
export const DURATION_MIN_MS = 100;
export const DURATION_MAX_MS = 10000;
export const INTERVAL_DEFAULT_MS = 8;
export const INTERVAL_MAX_MS = 500;
export const TEXT_MAX_LEN = 5000;
export const SCROLL_MAX = 5000;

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

function isInputAction(action) {
  return INPUT_ACTIONS.has(action);
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asNumber(value, name) {
  if (value === undefined || value === null || value === '') throw invalid(`${name} is required`);
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value.trim());
  else throw invalid(`${name} must be a number`);
  if (!Number.isFinite(n)) throw invalid(`${name} must be a finite number`);
  if (n < -100000 || n > 100000) throw invalid(`${name} is out of range`);
  return n;
}

function asOptionalNumber(value, name) {
  if (value === undefined || value === null || value === '') return null;
  return asNumber(value, name);
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  let n;
  if (typeof value === 'number' && Number.isInteger(value)) n = value;
  else if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) n = Number(value.trim());
  else throw invalid(`${name} must be an integer`);
  return n;
}

function asBoundedInteger(value, fallback, min, max, name) {
  const n = asInteger(value, fallback, name);
  if (n < min || n > max) throw invalid(`${name} must be in ${min}..${max}`);
  return n;
}

/* ------------------------------------------------------------------ */
/* 按键映射（US 布局 macOS virtual keyCode）                             */
/* ------------------------------------------------------------------ */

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

/** 把 key 名称（或单字符）或数字 keyCode 解析成 0..127 的 virtual keyCode。 */
export function resolveKeyCode({ key, keyCode } = {}) {
  if (keyCode !== undefined && keyCode !== null && keyCode !== '') {
    const n = asInteger(keyCode, null, 'keyCode');
    if (n < 0 || n > 127) throw invalid('keyCode must be in 0..127');
    return n;
  }
  if (typeof key !== 'string' || key.trim() === '') {
    throw invalid('key (name or single character) or keyCode is required');
  }
  const raw = key.trim();
  if (/^\d{1,3}$/.test(raw) && raw.length > 1) {
    const n = Number(raw);
    if (n < 0 || n > 127) throw invalid('keyCode must be in 0..127');
    return n;
  }
  const normalized = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(NAMED_KEYS, normalized)) return NAMED_KEYS[normalized];
  throw invalid(`unsupported key: ${raw}（已知按键：enter/tab/esc/space/backspace/delete/方向键/F1-F12/单字符字母数字）`);
}

/** 规范化修饰键列表：只接受 cmd/shift/alt/ctrl（含 command/option/control 别名），去重保序。 */
export function normalizeModifiers(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') throw invalid('modifiers must be an array of strings');
    const m = item.trim().toLowerCase();
    if (m === '') continue;
    let canonical;
    if (m === 'cmd' || m === 'command' || m === 'meta') canonical = 'cmd';
    else if (m === 'shift') canonical = 'shift';
    else if (m === 'alt' || m === 'option') canonical = 'alt';
    else if (m === 'ctrl' || m === 'control') canonical = 'ctrl';
    else throw invalid(`unsupported modifier: ${item}`);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * 参数归一。action 默认 status；输入类动作默认 dryRun=true（只校验并返回计划，不投递事件）。
 *
 *   status / request_permission  无额外必填
 *   move                          x, y
 *   click                         x, y；可选 button(left/right/middle)、clickCount(1..3)
 *   drag                          x, y, toX, toY；可选 durationMs(100..10000)、button
 *   scroll                        dx, dy（-5000..5000）；可选 x, y 先移动光标
 *   type                          text（1..5000 字符）；可选 intervalMs(0..500)
 *   key                           key 或 keyCode；可选 modifiers[]
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = String(input.action ?? 'status').trim().toLowerCase();
  if (!ACTIONS.includes(action)) {
    throw invalid(`action must be one of ${ACTIONS.join('/')}`);
  }
  const dryRun = asBoolean(input.dryRun, true, 'dryRun');

  let button = String(input.button ?? 'left').trim().toLowerCase();
  if (!BUTTONS.includes(button)) throw invalid('button must be left/right/middle');
  const clickCount = asBoundedInteger(input.clickCount, 1, CLICK_COUNT_MIN, CLICK_COUNT_MAX, 'clickCount');

  let durationMs = asInteger(input.durationMs, DURATION_DEFAULT_MS, 'durationMs');
  durationMs = Math.min(Math.max(durationMs, DURATION_MIN_MS), DURATION_MAX_MS);

  let intervalMs = asInteger(input.intervalMs, INTERVAL_DEFAULT_MS, 'intervalMs');
  intervalMs = Math.min(Math.max(intervalMs, 0), INTERVAL_MAX_MS);

  const x = asOptionalNumber(input.x, 'x');
  const y = asOptionalNumber(input.y, 'y');
  const toX = asOptionalNumber(input.toX, 'toX');
  const toY = asOptionalNumber(input.toY, 'toY');

  let dx = null;
  let dy = null;
  if (action === 'scroll') {
    dx = asBoundedInteger(input.dx, null, -SCROLL_MAX, SCROLL_MAX, 'dx');
    dy = asBoundedInteger(input.dy, null, -SCROLL_MAX, SCROLL_MAX, 'dy');
    if (dx === null || dy === null) throw invalid('scroll requires dx and dy');
  }

  const modifiers = normalizeModifiers(input.modifiers);

  const out = {
    action, dryRun, button, clickCount, durationMs, intervalMs,
    x, y, toX, toY, dx, dy, modifiers,
    text: null,
    key: null,
    keyCode: null,
  };

  if (action === 'move') {
    if (x === null || y === null) throw invalid('move requires x and y');
  } else if (action === 'click') {
    if (x === null || y === null) throw invalid('click requires x and y');
  } else if (action === 'drag') {
    if (x === null || y === null || toX === null || toY === null) {
      throw invalid('drag requires x, y, toX and toY');
    }
  } else if (action === 'type') {
    if (typeof input.text !== 'string' || input.text.length === 0) {
      throw invalid('type requires non-empty text');
    }
    if (input.text.length > TEXT_MAX_LEN) throw invalid(`text must be at most ${TEXT_MAX_LEN} characters`);
    out.text = input.text;
  } else if (action === 'key') {
    out.keyCode = resolveKeyCode({ key: input.key, keyCode: input.keyCode });
  }
  return out;
}

/**
 * 生成 ops-input helper 的参数与 stdin（text 走 stdin，避免命令行长度/转义问题）。
 * 返回 { args, stdin }；不修改 helper 参数里的任何用户文本。
 */
export function buildHelperInvocation(options) {
  const { action } = options;
  if (action === 'status') return { args: ['status'], stdin: '' };
  if (action === 'request_permission') return { args: ['request'], stdin: '' };
  if (action === 'move') {
    return { args: ['move', String(options.x), String(options.y)], stdin: '' };
  }
  if (action === 'click') {
    return {
      args: ['click', String(options.x), String(options.y), options.button, String(options.clickCount)],
      stdin: '',
    };
  }
  if (action === 'drag') {
    return {
      args: [
        'drag', String(options.x), String(options.y),
        String(options.toX), String(options.toY),
        String(options.durationMs), options.button,
      ],
      stdin: '',
    };
  }
  if (action === 'scroll') {
    const args = ['scroll', String(options.dx), String(options.dy)];
    if (options.x !== null && options.y !== null) args.push(String(options.x), String(options.y));
    return { args, stdin: '' };
  }
  if (action === 'type') {
    return { args: ['type', String(options.intervalMs)], stdin: options.text ?? '' };
  }
  if (action === 'key') {
    return { args: ['key', String(options.keyCode), options.modifiers.join(',')], stdin: '' };
  }
  throw invalid(`unsupported action: ${action}`);
}

/** 输出里不包含 type 的明文（避免把口令/隐私写进任务结果与日志）。 */
export function describePlan(options) {
  const base = { action: options.action, dryRun: options.dryRun };
  if (!isInputAction(options.action)) return base;
  if (options.action === 'move') return { ...base, x: options.x, y: options.y };
  if (options.action === 'click') {
    return { ...base, x: options.x, y: options.y, button: options.button, clickCount: options.clickCount };
  }
  if (options.action === 'drag') {
    return {
      ...base, x: options.x, y: options.y, toX: options.toX, toY: options.toY,
      durationMs: options.durationMs, button: options.button,
    };
  }
  if (options.action === 'scroll') {
    return { ...base, dx: options.dx, dy: options.dy, x: options.x, y: options.y };
  }
  if (options.action === 'type') {
    return { ...base, textLength: options.text?.length ?? 0, intervalMs: options.intervalMs };
  }
  if (options.action === 'key') {
    return { ...base, keyCode: options.keyCode, modifiers: options.modifiers };
  }
  return base;
}
