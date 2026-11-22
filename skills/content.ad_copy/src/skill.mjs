// skill: content.ad_copy@0.1.0
//
// 从归一后的车辆字段生成各渠道标题/正文/话题标签。
// 默认纯模板、无网络；只有 params.useLlm=true 且 runner 注入了 ctx.sdk.llm 时才调用
// 外部 provider，provider 失败会回退模板并写 warning，不影响任务成功。

import {
  InputError,
  buildAdCopyResult,
  generateAdCopy,
} from './copy.mjs';

export const id = 'content.ad_copy';
export const version = '0.1.0';

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(error, sdk, signal) {
  return signal?.aborted
    || error instanceof sdk.AbortError
    || error?.name === 'AbortError'
    || error?.message === 'aborted';
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

/**
 * @param {{ params: object, ctx: {signal?: AbortSignal, log?: Function, progress?: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  try {
    const llm = ctx.sdk?.llm ?? ctx.llm ?? null;
    const result = await generateAdCopy(params, { llm, signal: ctx.signal });
    log(
      ctx,
      'info',
      `generated ${result.variants.length} variant(s) in ${result.language} `
        + `(${result.source}, ${result.warnings.length} warning(s))`,
    );
    try { ctx.progress(100, 'done'); } catch { /* 进度失败不影响结果 */ }
    return buildAdCopyResult(result);
  } catch (error) {
    if (isAbort(error, sdk, ctx.signal)) throw new sdk.AbortError();
    throw toSkillError(error, sdk);
  }
}
