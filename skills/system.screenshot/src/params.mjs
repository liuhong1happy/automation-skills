// system.screenshot 的纯函数层：参数校验、CDP 端口/标签页解析与 PNG 尺寸读取。
// 不 import 浏览器 / sidecar 内部模块，`node --test` 可直接跑。

export const SKILL_ID = 'system.screenshot';
export const SCREENSHOT_FILE = 'screenshot.png';
export const ACTIONS = ['list', 'browser', 'desktop'];

export const TIMEOUT_DEFAULT_MS = 30000;
export const TIMEOUT_MIN_MS = 3000;
export const TIMEOUT_MAX_MS = 120000;

export const INDEX_MAX = 999;

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

function invalid(message) {
  return new ParamError('invalid_params', message);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function asInteger(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  throw invalid(`${name} must be an integer`);
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  throw invalid(`${name} must be a boolean`);
}

function asOptionalString(value, name, max = 500) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${name} must be at most ${max} characters`);
  return trimmed === '' ? null : trimmed;
}

function asOptionalAbsoluteDir(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw invalid('artifactDir must be an absolute path');
  }
  return value;
}

/**
 * 参数归一：
 *   action        list | browser | desktop，默认 browser
 *   port          可选 Chrome CDP 端口 1..65535；不填自动发现
 *   targetId      可选，按 CDP target id 精确选择标签页
 *   urlContains / titleContains  可选，标签页过滤（不区分大小写子串）
 *   index         过滤后跨端口按端口号升序取第 index 个，默认 0，0..999
 *   fullPage      browser 是否截整页，默认 false
 *   timeoutMs     3000..120000，默认 30000
 *   artifactDir   runner 注入的绝对路径；browser/desktop 必填，list 可省略
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const action = String(input.action ?? 'browser').trim().toLowerCase();
  if (!ACTIONS.includes(action)) {
    throw invalid(`action must be one of ${ACTIONS.join('/')}`);
  }

  let port = null;
  if (input.port !== undefined && input.port !== null && input.port !== '') {
    port = asInteger(input.port, null, 'port');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw invalid('port must be an integer in 1..65535');
    }
  }

  const targetId = asOptionalString(input.targetId, 'targetId', 200);
  const urlContains = asOptionalString(input.urlContains, 'urlContains');
  const titleContains = asOptionalString(input.titleContains, 'titleContains');

  let index = asInteger(input.index, 0, 'index');
  if (index < 0 || index > INDEX_MAX) {
    throw invalid(`index must be in 0..${INDEX_MAX}`);
  }

  const fullPage = asBoolean(input.fullPage, false, 'fullPage');

  let timeoutMs = asInteger(input.timeoutMs, TIMEOUT_DEFAULT_MS, 'timeoutMs');
  timeoutMs = Math.min(Math.max(timeoutMs, TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);

  const artifactDir = asOptionalAbsoluteDir(input.artifactDir);
  if (action !== 'list' && !artifactDir) {
    throw invalid('artifactDir is required and must be an absolute path');
  }

  return {
    action,
    port,
    targetId,
    urlContains,
    titleContains,
    index,
    fullPage,
    timeoutMs,
    artifactDir,
  };
}

/** 从 `ps ax -o command` 输出解析 Chrome 远程调试端口，去重后按端口号升序。 */
export function parseDebugPorts(psOutput) {
  const ports = new Set();
  const text = typeof psOutput === 'string' ? psOutput : '';
  const re = /--remote-debugging-port=(\d{1,5})/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const port = Number(match[1]);
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && port !== 0) {
      ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/** 从 `lsof -nP -iTCP -sTCP:LISTEN` 输出里筛出 Chrome 系进程的本地监听端口。 */
export function parseChromeListeningPorts(lsofOutput) {
  const ports = new Set();
  const text = typeof lsofOutput === 'string' ? lsofOutput : '';
  for (const line of text.split(/\r?\n/)) {
    if (!/chrome|chromium|Google/i.test(line)) continue;
    const re = /(?:127\.0\.0\.1|\[::1\]|\*):(\d{1,5})/g;
    let match;
    while ((match = re.exec(line)) !== null) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/** 按 targetId 或 url/title 子串过滤标签页，再按 index 取一个。 */
export function selectTab(tabs, { targetId, urlContains, titleContains, index = 0 } = {}) {
  const list = Array.isArray(tabs) ? tabs : [];
  if (targetId) {
    return list.find((tab) => tab && tab.id === targetId) ?? null;
  }
  const urlNeedle = urlContains ? String(urlContains).toLowerCase() : '';
  const titleNeedle = titleContains ? String(titleContains).toLowerCase() : '';
  const matched = list.filter((tab) => {
    if (!tab) return false;
    if (urlNeedle && !String(tab.url || '').toLowerCase().includes(urlNeedle)) return false;
    if (titleNeedle && !String(tab.title || '').toLowerCase().includes(titleNeedle)) return false;
    return true;
  });
  return matched[index] ?? null;
}

/** 读取 PNG 头中的像素宽高；不是有效 PNG 时返回 null。 */
export function pngSize(buffer) {
  if (!buffer || typeof buffer.length !== 'number' || buffer.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) {
    if (buffer[i] !== sig[i]) return null;
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}
