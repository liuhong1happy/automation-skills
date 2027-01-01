// core.ocr：终端服务端识图网关客户端（/api/agent/v1/ocr）。
// 读取 ~/.ops/config.toml 的 server 与 ~/.ops/credentials 的设备 token，
// 把截图 base64 发给服务端 vision provider 并返回文本/JSON。
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CAPTCHA_PROMPT = `这是一张 Google reCAPTCHA 图片验证截图。
请先识别顶部蓝色标题中的目标类别（中文或英文原文），再查看图片网格。
网格按从左到右、从上到下、逐行优先编号，从 0 开始（3x3 网格编号为 0..8；如果是其他行列数也按同样规则连续编号）。
只返回严格 JSON，不要 markdown 代码块，不要解释：
{"target":"目标类别原文","cells":[需要选择的格子编号]}
要求：选择所有包含目标类别的格子；没有合适的格子时 cells 返回 []。`;

export function parseServerAddress(tomlText) {
  const raw = typeof tomlText === 'string' ? tomlText : '';
  const m = /^\s*server\s*=\s*["']([^"']+)["']\s*$/m.exec(raw);
  if (!m) return '';
  return m[1].trim().replace(/\/+$/, '');
}

export function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const v = JSON.parse(cleaned);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* continue */ }
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const v = JSON.parse(cleaned.slice(start, i + 1));
          if (v && typeof v === 'object' && !Array.isArray(v)) return v;
        } catch { return null; }
      }
    }
  }
  return null;
}

export function parseCaptchaReply(text, maxTiles) {
  const obj = extractJsonObject(text);
  if (!obj || !Array.isArray(obj.cells)) return null;
  const limit = Number.isInteger(maxTiles) && maxTiles > 0 ? maxTiles : 100;
  const cells = [];
  for (const raw of obj.cells) {
    const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : raw;
    if (!Number.isInteger(n) || n < 0 || n >= limit) continue;
    if (!cells.includes(n)) cells.push(n);
  }
  cells.sort((a, b) => a - b);
  return { target: typeof obj.target === 'string' ? obj.target.trim() : '', cells };
}

export function buildOcrRequest(base64Image, mime = 'image/png', prompt = CAPTCHA_PROMPT) {
  return {
    image: `data:${mime};base64,${base64Image}`,
    prompt,
    jsonMode: true,
    maxTokens: 2048,
  };
}

export async function loadOcrConfig() {
  const opsHome = (process.env.OPS_HOME && process.env.OPS_HOME.trim()) || path.join(os.homedir(), '.ops');
  let cfgText = '';
  let token = '';
  try { cfgText = await readFile(path.join(opsHome, 'config.toml'), 'utf8'); } catch { cfgText = ''; }
  try { token = (await readFile(path.join(opsHome, 'credentials'), 'utf8')).trim(); } catch { token = ''; }
  const server = parseServerAddress(cfgText);
  if (!server || !token) return null;
  return { url: `${server}/api/agent/v1/ocr`, token };
}

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError' || error?.code === 'aborted';
}

/** 调用服务端 OCR 网关，返回识别文本；失败抛 need_human。 */
export async function requestOcr(ctx, pngBuffer, options = {}) {
  const { sdk, signal } = ctx;
  const cfg = await loadOcrConfig();
  if (!cfg) throw new sdk.SkillError('need_human', 'OCR 识图接口未配置：终端缺少 ~/.ops/config.toml 的 server 或 ~/.ops/credentials 设备 token');
  const body = buildOcrRequest(pngBuffer.toString('base64'), options.mime || 'image/png', options.prompt || CAPTCHA_PROMPT);
  const timeout = AbortSignal.timeout(30000);
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const request = fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Device ${cfg.token}` },
      body: JSON.stringify(body),
      signal: combined,
    });
    res = await (sdk.abortable ? sdk.abortable(request, signal) : request);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('need_human', `OCR 识图接口请求失败：${error?.message ?? error}`);
  }
  const raw = await res.text().catch(() => '');
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  if (!res.ok) {
    const message = json?.message || json?.details?.reason || `HTTP ${res.status}`;
    throw new sdk.SkillError('need_human', `OCR 识图接口返回错误：${String(message).slice(0, 220)}`);
  }
  const text = json?.data?.text ?? json?.text ?? '';
  if (typeof text !== 'string' || text.trim() === '') throw new sdk.SkillError('need_human', 'OCR 识图接口没有返回识别内容');
  return text;
}
