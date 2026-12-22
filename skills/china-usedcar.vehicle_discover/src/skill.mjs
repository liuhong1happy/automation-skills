// skill: china-usedcar.vehicle_discover@0.1.0
//
// 只读发现 China Used Car（china-usedcar.com）最新车源：调用站点公开目录接口
// POST /web/car/search，按上架时间倒序返回最多 maxItems 条标准化候选车源。
// 返回的 url 是车辆详情页（/<lang>/vehicle/<VIN>），供后续 collect / 发帖步骤使用。
//
// 错误码：invalid_params / page_load_timeout / upstream_error / rate_limited。

import {
  API_BASE,
  DETAIL_BASE,
  ParamError,
  SEARCH_PATH,
  SITE_ID,
  buildSearchRequest,
  mapSearchResponse,
  normalizeParams,
} from './lib.mjs';

export const id = 'china-usedcar.vehicle_discover';
export const version = '0.1.0';

function toSkillError(sdk, error) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (error?.name === 'AbortError') return error;
  if (error?.name === 'SkillError' || error instanceof sdk.SkillError) return error;
  return new sdk.SkillError('upstream_error', error?.message ?? String(error));
}

export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  const signal = ctx.signal;

  let opts;
  try {
    opts = normalizeParams(params);
  } catch (error) {
    throw toSkillError(sdk, error);
  }

  const searchUrl = `${API_BASE}${SEARCH_PATH}?lang=zh`;
  const requestBody = buildSearchRequest(opts);
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  ctx.log?.('info', `discovering latest vehicles from ${DETAIL_BASE} (maxItems=${opts.maxItems})`);

  let response;
  try {
    response = await sdk.abortable(
      fetch(searchUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'ops-vehicle-discover/0.1',
        },
        body: JSON.stringify(requestBody),
        signal: combined,
      }),
      combined,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new sdk.SkillError('page_load_timeout', `catalogue request timed out after ${opts.timeoutMs}ms`);
    }
    throw new sdk.SkillError('upstream_error', `catalogue request failed: ${error?.message ?? error}`);
  }

  if (response.status === 429) {
    throw new sdk.SkillError('rate_limited', `catalogue returned HTTP 429: ${searchUrl}`);
  }
  if (!response.ok) {
    throw new sdk.SkillError('upstream_error', `catalogue returned HTTP ${response.status}: ${searchUrl}`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new sdk.SkillError('upstream_error', `catalogue returned invalid JSON: ${error?.message ?? error}`);
  }
  if (payload?.code !== 200) {
    throw new sdk.SkillError(
      'upstream_error',
      `catalogue API returned code ${payload?.code ?? 'unknown'}: ${payload?.msg ?? '<no message>'}`,
    );
  }

  const items = mapSearchResponse(payload, { maxItems: opts.maxItems });
  ctx.log?.('info', `discovered ${items.length} vehicle candidate(s) from ${SITE_ID}`);
  return {
    site: SITE_ID,
    sourceUrl: searchUrl,
    items,
    count: items.length,
    fetchedAt: new Date().toISOString(),
  };
}
