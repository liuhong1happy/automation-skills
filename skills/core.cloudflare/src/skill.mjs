// core.cloudflare@0.1.0：通用 Cloudflare / Turnstile 验证处理库（依赖 core.ocr）。
import {
  CHALLENGE_RE,
  TURNSTILE_PROMPT,
  challengePresent,
  parseTurnstileReply,
  settleChallenge,
  solveTurnstile,
  fetchWithBrowserFallback,
} from './cloudflare.mjs';

export const id = 'core.cloudflare';
export const version = '0.1.7';
export {
  CHALLENGE_RE,
  TURNSTILE_PROMPT,
  challengePresent,
  parseTurnstileReply,
  settleChallenge,
  solveTurnstile,
  fetchWithBrowserFallback,
};

export async function execute() {
  return { ok: true, skill: id, version, message: 'core.cloudflare 是通用依赖库，请由其他 skill 调用 settleChallenge/solveTurnstile，不直接执行' };
}
