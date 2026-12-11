// skill: report.daily@0.1.0
//
// 生成运营日报文本。纯计算，不开浏览器、不访问网络。
// metrics 必须由调度/agent 传入；缺失时返回 missing_metrics，绝不编造数字。

import { ParamError, normalizeParams, renderSummary } from './params.mjs';

export const id = 'report.daily';
export const version = '0.1.0';

function toSkillError(error, sdk) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
}

export async function execute(ctx) {
  const sdk = ctx.sdk;
  try {
    const params = normalizeParams(ctx.params ?? {});
    const summary = renderSummary(params);
    if (params.format === 'json') {
      return {
        date: params.date,
        missingMetrics: summary.missingMetrics,
        metrics: params.metrics,
        text: summary.text,
      };
    }
    return {
      date: params.date,
      missingMetrics: summary.missingMetrics,
      text: summary.text,
    };
  } catch (error) {
    throw toSkillError(error, sdk);
  }
}
