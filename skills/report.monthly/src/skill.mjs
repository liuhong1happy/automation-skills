// skill: report.monthly@0.1.0
//
// 生成中文「热销车型月报」文本 +（format=json 时）归一后的 metrics。
// 纯计算：不开浏览器、不访问网络、不读取远端数据。
// metrics 必须由调度/服务端聚合传入；缺失时返回 missingMetrics=true 并在文本中说明，
// 绝不补零或编造数字。

import { ParamError, normalizeParams, renderMonthlyReport } from './params.mjs';

export const id = 'report.monthly';
export const version = '0.1.0';

function toSkillError(error, sdk) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
}

// 运行时按契约调用 execute({ params, ctx })；单测直接传 execute(ctx)（含 sdk/params），两者都兼容。
export async function execute(input) {
  const ctx = input?.ctx ?? input ?? {};
  const sdk = ctx.sdk;
  try {
    const params = normalizeParams(input?.params ?? ctx.params ?? {});
    const rendered = renderMonthlyReport({ month: params.month, metrics: params.metrics });
    if (params.format === 'json') {
      return {
        month: params.month,
        missingMetrics: rendered.missingMetrics,
        text: rendered.text,
        metrics: params.metrics,
      };
    }
    return {
      month: params.month,
      missingMetrics: rendered.missingMetrics,
      text: rendered.text,
    };
  } catch (error) {
    throw toSkillError(error, sdk);
  }
}
