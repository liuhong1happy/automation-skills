// skill: lead.export@0.1.0
//
// 线索导出（纯 Node，无浏览器、无网络）：
//   - 固定表头，CSV 固定 UTF-8 + CRLF，可选 BOM；
//   - 写入 runner 注入的 artifactDir，文件名取 basename，拒绝目录穿越；
//   - 只有环境里真的存在 XLSX 依赖时才写 .xlsx，否则显式 fallback 成 CSV 并返回 note；
//   - 返回 path / rows / bytes / columns，调用方可直接核对产物。

import {
  InputError,
  exportLeads,
} from './export.mjs';

export const id = 'lead.export';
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
    // 日志失败不影响导出结果。
  }
}

function resolveXlsxLoader(ctx) {
  const sdk = ctx?.sdk;
  if (typeof sdk?.xlsxLoader === 'function') return sdk.xlsxLoader;
  if (sdk?.xlsx && typeof sdk.xlsx === 'object') return async () => sdk.xlsx;
  return null;
}

export async function execute({ params, ctx }) {
  let result;
  try {
    result = await exportLeads(params, { xlsxLoader: resolveXlsxLoader(ctx) });
  } catch (error) {
    throw toSkillError(error, ctx);
  }

  log(
    ctx,
    'info',
    `exported ${result.rows} row(s) to ${result.path} `
      + `(${result.bytes} bytes, format=${result.format}${result.fallback ? ', fallback' : ''})`,
  );
  return result;
}
