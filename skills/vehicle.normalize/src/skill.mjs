// skill: vehicle.normalize@0.1.0
//
// 把来源各异的车辆字段归一成稳定 JSON（品牌/车型/年款/价格/里程/变速箱/币种/单位）。
// 纯计算，无网络、无浏览器、不写盘；缺失字段返回 null + warning，完全不认识才失败。

import {
  InputError,
  buildNormalizeResult,
  normalizeParams,
  normalizeVehicle,
} from './params.mjs';

export const id = 'vehicle.normalize';
export const version = '0.1.0';

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

/**
 * @param {{ params: object, ctx: { log?: Function, progress?: Function, sdk: object } }} input
 */
export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  let options;
  try {
    options = normalizeParams(params);
    const normalized = normalizeVehicle(options.vehicle, {
      targetCurrency: options.targetCurrency,
      targetMileageUnit: options.targetMileageUnit,
      exchangeRates: options.exchangeRates,
    });

    log(
      ctx,
      'info',
      `normalized ${normalized.vehicle.brand ?? '?'} ${normalized.vehicle.model ?? '?'} `
        + `(${normalized.missing.length} missing field(s), ${normalized.warnings.length} warning(s))`,
    );
    try { ctx.progress(100, 'done'); } catch { /* 进度失败不影响结果 */ }
    return buildNormalizeResult(normalized);
  } catch (error) {
    throw toSkillError(error, sdk);
  }
}
