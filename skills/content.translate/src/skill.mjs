// skill: content.translate@0.1.0
//
// 中→英（预留 ru/fr/es）结构化文案翻译：
//   - 入参是一组字段，逐字段翻译并逐字段返回，不把多字段拼成一段；
//   - 默认只用本地领域词典，零网络、零浏览器；VIN/URL/邮箱/电话/价格先做占位符保护；
//   - 只有调用方显式注入 ctx.llm / ctx.sdk.llm 时才尝试 LLM，失败退回词典并记入 warnings；
//   - 翻不干净如实标 partial / untranslated，不静默返回「看起来成功」的中文。

import {
  InputError,
  normalizeParams,
  resolveLlm,
  translateFields,
} from './translate.mjs';

export const id = 'content.translate';
export const version = '0.1.0';

export { InputError };

function toSkillError(error, ctx) {
  const SdkError = ctx?.sdk?.SkillError;
  if (error instanceof InputError) {
    return typeof SdkError === 'function' ? new SdkError(error.code, error.message) : error;
  }
  return error;
}

function log(ctx, level, message) {
  try {
    ctx?.log?.(level, message);
  } catch {
    // 日志失败不影响翻译结果。
  }
}

export async function execute({ params, ctx }) {
  let normalized;
  try {
    normalized = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, ctx);
  }

  const llm = resolveLlm(ctx);
  log(
    ctx,
    'info',
    `translate ${normalized.fieldNames.length} field(s) to ${normalized.targetLang} `
      + `engine=${llm ? 'llm' : 'glossary'}`,
  );

  try {
    return await translateFields({
      ...normalized,
      llm,
      signal: ctx?.signal ?? null,
    });
  } catch (error) {
    throw toSkillError(error, ctx);
  }
}
