// 纯函数：reCAPTCHA 截图 OCR prompt、模型响应解析、~/.ops 配置读取。
// 不依赖浏览器/网络，方便 node --test 单测。

export const CAPTCHA_PROMPT = `这是一张 Google reCAPTCHA 图片验证截图。
请先识别顶部蓝色标题中的目标类别（中文或英文原文），再查看图片网格。
网格按从左到右、从上到下、逐行优先编号，从 0 开始（3x3 网格编号为 0..8；如果是其他行列数也按同样规则连续编号）。
只返回严格 JSON，不要 markdown 代码块，不要解释：
{"target":"目标类别原文","cells":[需要选择的格子编号]}
要求：选择所有包含目标类别的格子；没有合适的格子时 cells 返回 []。`;

/** 从 ~/.ops/config.toml 文本读取 server 地址（去掉结尾斜杠）。 */
export function parseServerAddress(tomlText) {
  const raw = typeof tomlText === 'string' ? tomlText : '';
  const m = /^\s*server\s*=\s*["']([^"']+)["']\s*$/m.exec(raw);
  if (!m) return '';
  return m[1].trim().replace(/\/+$/, '');
}

/** 从模型输出里截取第一个可解析的 JSON 对象（容忍 ```json 包裹或前后废话）。 */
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

/**
 * 解析 OCR 模型回复，返回 { target, cells }；无法解析时返回 null。
 * cells 会去重、排序并过滤到 [0, maxTiles)。
 */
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

/** 组装给服务端 OCR 接口的请求体（image 为 data URL，jsonMode 返回严格 JSON）。 */
export function buildOcrRequest(base64Image, mime = 'image/png', prompt = CAPTCHA_PROMPT) {
  return {
    image: `data:${mime};base64,${base64Image}`,
    prompt,
    jsonMode: true,
    maxTokens: 2048,
  };
}
