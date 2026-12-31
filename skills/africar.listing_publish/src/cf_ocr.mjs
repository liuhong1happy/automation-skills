// Cloudflare Turnstile 截图 OCR：把挑战框截图交给服务端 /api/agent/v1/ocr，
// 由视觉模型给出需要点击的目标位置（千分比坐标），再自动点击。
// 纯函数单独放这里，方便 node --test 单测。

export const CF_TURNSTILE_PROMPT = `这是一张 Cloudflare / Turnstile 安全验证的截图。
请找出需要点击的复选框、按钮或图形目标（例如 “Verify you are human / 请验证您是真人 / 确认您是真人” 前面的复选框，或图片验证里要求点击的对象）。
只返回严格 JSON，不要 markdown 代码块，不要解释：
{"click":[x,y],"text":"目标文字或描述"}
其中 x、y 是目标中心相对整张截图的千分比坐标：左上角为 0,0，右下角为 1000,1000。只点一个最明显的目标；找不到时 click 返回 []。`;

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

function normalizeCoordinate(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  // 千分比 0..1000；也兼容模型偶尔返回 0..1 的比例坐标
  if (n <= 1) return Math.round(n * 1000);
  if (n <= 1000) return Math.round(n);
  return null;
}

/** 解析 OCR 回复：{ x, y, text }，x/y 为 0..1000 千分比；无法解析返回 null。 */
export function parseTurnstileReply(text) {
  const obj = extractJsonObject(text);
  if (!obj) return null;
  let pair = null;
  if (Array.isArray(obj.click) && obj.click.length >= 2) pair = obj.click;
  else if (Array.isArray(obj.clicks) && Array.isArray(obj.clicks[0])) pair = obj.clicks[0];
  else if (obj.x !== undefined && obj.y !== undefined) pair = [obj.x, obj.y];
  else if (Array.isArray(obj.point) && obj.point.length >= 2) pair = obj.point;
  if (!pair) return null;
  const x = normalizeCoordinate(pair[0]);
  const y = normalizeCoordinate(pair[1]);
  if (x === null || y === null) return null;
  return { x, y, text: typeof obj.text === 'string' ? obj.text.trim() : '' };
}

export function buildOcrRequest(base64Image, mime = 'image/png', prompt = CF_TURNSTILE_PROMPT) {
  return {
    image: `data:${mime};base64,${base64Image}`,
    prompt,
    jsonMode: true,
    maxTokens: 1024,
  };
}
