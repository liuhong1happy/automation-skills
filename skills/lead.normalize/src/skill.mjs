// skill: lead.normalize@0.1.0
//
// 线索清洗去重（纯 Node，无浏览器、无网络）：
//   - 电话按 E.164-ish 归一，邮箱 trim+lowercase，用户名 trim/去 @/小写；
//   - 按 sha256(`site|account|identityType:normalizedIdentity`) 生成稳定指纹；
//   - 同指纹合并为一个 canonical lead，保留全部原始下标与来源；
//   - 每条无效记录都带 reasons 返回，并给出 invalidReasons 计数，绝不静默丢弃。

import {
  InputError,
  normalizeLeads,
  normalizeParams,
} from './normalize.mjs';

export const id = 'lead.normalize';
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
    // 日志失败不影响归一结果。
  }
}

export async function execute({ params, ctx }) {
  let normalized;
  try {
    normalized = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, ctx);
  }

  // runner 注入的租户密钥优先且不可被任务参数覆盖；两者不一致时显式拒绝。
  // 该值只用于 HMAC，不写日志、不进入输出。
  const runnerSecret = (typeof ctx?.sdk?.fingerprintSecret === 'string'
    ? ctx.sdk.fingerprintSecret
    : '')
    || (typeof ctx?.sdk?.tenantSecret === 'string' ? ctx.sdk.tenantSecret : '');
  let fingerprintSecret = runnerSecret;
  if (normalized.fingerprintSecret) {
    if (runnerSecret && normalized.fingerprintSecret !== runnerSecret) {
      throw toSkillError(
        new InputError('invalid_params', 'fingerprintSecret conflicts with the runner-injected secret'),
        ctx,
      );
    }
    if (!runnerSecret) fingerprintSecret = normalized.fingerprintSecret;
  }

  try {
    const result = normalizeLeads({ ...normalized, fingerprintSecret });
    log(
      ctx,
      'info',
      `normalize ${result.counts.total} record(s): `
        + `${result.counts.unique} lead(s), ${result.counts.duplicates} duplicate(s), `
        + `${result.counts.invalid} invalid`,
    );
    return result;
  } catch (error) {
    throw toSkillError(error, ctx);
  }
}
