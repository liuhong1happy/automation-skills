// Pure helpers for report.monthly.
//
// The skill never invents numbers: metrics must be supplied by the caller
// (server aggregation / pipeline / agent). Missing metrics produce a clear
// `missingMetrics=true` result whose text says so, never fake zeros.

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const MAX_TEXT = 4000;

export const TOP_LIMIT = 10;
export const RANK_LABELS = Object.freeze({
  sell: '经销商推广车型',
  demand: '本地采购/求购车型',
  inquiry: '询价车型',
});

function fail(code, message) {
  throw new ParamError(code, message);
}

/** Current month in Asia/Shanghai as { year, month }. */
function currentMonthShanghai(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return { year: Number(get('year')), month: Number(get('month')) };
}

/** Previous month in Asia/Shanghai as YYYY-MM. */
export function previousMonthInShanghai(now = new Date()) {
  const { year, month } = currentMonthShanghai(now);
  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear = month === 1 ? year - 1 : year;
  return `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
}

export function normalizeMonth(value, now = new Date()) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return previousMonthInShanghai(now);
  }
  const month = String(value).trim();
  const match = MONTH_RE.exec(month);
  if (!match) fail('invalid_params', 'month 必须是 YYYY-MM');
  const year = Number(match[1]);
  if (year < 2000 || year > 2100) fail('invalid_params', `month 年份超出范围：${month}`);
  return month;
}

function numberOrThrow(value, label, { allowNegative = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) fail('invalid_params', `${label} 必须是数字`);
  if (!allowNegative && num < 0) fail('invalid_params', `${label} 不能为负数`);
  return num;
}

function countOrThrow(value, label) {
  const num = numberOrThrow(value, label);
  if (num === null) return 0;
  return Math.trunc(num);
}

function textOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeCountList(raw, label, field) {
  if (raw === undefined || raw === null) return undefined;
  let entries;
  if (Array.isArray(raw)) entries = raw;
  else if (typeof raw === 'object') {
    entries = Object.entries(raw).map(([key, count]) => ({ [field]: key, count }));
  } else {
    fail('invalid_params', `${label} 必须是数组`);
  }
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const key = textOrNull(entry[field]);
    if (!key) continue;
    const count = countOrThrow(entry.count, `${label}[].count`);
    out.push({ [field]: key, count });
  }
  return out;
}

function mapRelationBucket(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (key === 'sell' || key === 'selling' || key === 'dealer') return 'sell';
  if (['demand', 'buy', 'procurement', 'buy_intent', 'procure_intent', 'buying'].includes(key)) return 'demand';
  if (['inquiry', 'price_ask', 'ask', 'inquiry_price', 'inquiry_price_ask'].includes(key)) return 'inquiry';
  return null;
}

function normalizeTopEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const brand = textOrNull(entry.brand);
  const model = textOrNull(entry.model);
  if (!brand && !model) return null;
  const out = {
    brand,
    model,
    count: countOrThrow(entry.count, 'topModels[].count'),
    medianPriceUsd: numberOrThrow(entry.medianPriceUsd, 'topModels[].medianPriceUsd'),
    prevCount: numberOrThrow(entry.prevCount, 'topModels[].prevCount'),
    deltaPct: numberOrThrow(entry.deltaPct, 'topModels[].deltaPct', { allowNegative: true }),
  };
  if (Array.isArray(entry.sites)) out.sites = entry.sites.filter((item) => typeof item === 'string');
  if (Array.isArray(entry.countries)) out.countries = entry.countries.filter((item) => typeof item === 'string');
  return out;
}

function normalizeTopModels(raw) {
  if (raw === undefined || raw === null) return undefined;
  const buckets = { sell: [], demand: [], inquiry: [] };
  let present = false;
  if (Array.isArray(raw)) {
    present = true;
    for (const entry of raw) {
      const bucket = mapRelationBucket(entry?.relationType);
      if (!bucket) continue;
      const normalized = normalizeTopEntry(entry);
      if (normalized) buckets[bucket].push(normalized);
    }
  } else if (typeof raw === 'object') {
    present = true;
    for (const [key, list] of Object.entries(raw)) {
      const bucket = mapRelationBucket(key);
      if (!bucket || !Array.isArray(list)) continue;
      for (const entry of list) {
        const normalized = normalizeTopEntry(entry);
        if (normalized) buckets[bucket].push(normalized);
      }
    }
  } else {
    fail('invalid_params', 'metrics.topModels 必须是对象或数组');
  }
  if (!present) return undefined;
  for (const key of Object.keys(buckets)) {
    buckets[key].sort((a, b) => b.count - a.count);
  }
  return buckets;
}

function normalizeGap(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) fail('invalid_params', 'metrics.supplyDemandGap 必须是数组');
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const brand = textOrNull(entry.brand);
    const model = textOrNull(entry.model);
    if (!brand && !model) continue;
    const supply = countOrThrow(entry.supply, 'supplyDemandGap[].supply');
    const demand = countOrThrow(entry.demand, 'supplyDemandGap[].demand');
    const explicitGap = numberOrThrow(entry.gap, 'supplyDemandGap[].gap', { allowNegative: true });
    out.push({ brand, model, supply, demand, gap: explicitGap ?? (demand - supply) });
  }
  out.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
  return out;
}

function normalizeCoverage(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('invalid_params', 'metrics.coverage 必须是对象');
  }
  const sites = [];
  for (const entry of Array.isArray(raw.sites) ? raw.sites : []) {
    if (!entry || typeof entry !== 'object') continue;
    const site = textOrNull(entry.site);
    if (!site) continue;
    sites.push({
      site,
      count: countOrThrow(entry.count, 'coverage.sites[].count'),
      firstAt: textOrNull(entry.firstAt),
      lastAt: textOrNull(entry.lastAt),
      status: textOrNull(entry.status) ?? 'ok',
    });
  }
  const missingSites = [];
  for (const entry of Array.isArray(raw.missingSites) ? raw.missingSites : []) {
    const site = textOrNull(typeof entry === 'object' ? entry?.site : entry);
    if (site && !missingSites.includes(site)) missingSites.push(site);
  }
  return { sites, missingSites };
}

/**
 * 归一 metrics（对齐市场月报聚合口径）：
 *   bySite / byCountry / byRelationType / topModels（对象三类或数组）/
 *   supplyDemandGap / chinaBrandShare / coverage / prevMonth
 * 未提供或空对象返回 null（由渲染层标记 missingMetrics=true）。
 */
export function normalizeMetrics(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail('invalid_params', 'metrics 必须是 JSON 对象');
    }
    raw = parsed;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('invalid_params', 'metrics 必须是对象');
  }

  const out = {};
  const bySite = normalizeCountList(raw.bySite, 'metrics.bySite', 'site');
  if (bySite !== undefined) out.bySite = bySite;
  const byCountry = normalizeCountList(raw.byCountry, 'metrics.byCountry', 'countryCode');
  if (byCountry !== undefined) out.byCountry = byCountry;
  const byRelationType = normalizeCountList(raw.byRelationType, 'metrics.byRelationType', 'relationType');
  if (byRelationType !== undefined) out.byRelationType = byRelationType;

  const topModels = normalizeTopModels(raw.topModels);
  if (topModels !== undefined) out.topModels = topModels;
  const supplyDemandGap = normalizeGap(raw.supplyDemandGap);
  if (supplyDemandGap !== undefined) out.supplyDemandGap = supplyDemandGap;
  const coverage = normalizeCoverage(raw.coverage);
  if (coverage !== undefined) out.coverage = coverage;

  if (raw.chinaBrandShare !== undefined && raw.chinaBrandShare !== null && raw.chinaBrandShare !== '') {
    const share = numberOrThrow(raw.chinaBrandShare, 'metrics.chinaBrandShare');
    if (share > 100) fail('invalid_params', 'metrics.chinaBrandShare 应在 0–1（比例）或 0–100（百分比）之间');
    out.chinaBrandShare = share;
  }
  if (raw.prevMonth !== undefined && raw.prevMonth !== null && raw.prevMonth !== '') {
    if (typeof raw.prevMonth === 'string') {
      const prev = raw.prevMonth.trim();
      if (prev !== '') out.prevMonth = prev;
    } else if (typeof raw.prevMonth === 'object') {
      out.prevMonth = raw.prevMonth;
    }
  }

  if (Object.keys(out).length === 0) return null;
  return out;
}

export function normalizeParams(input = {}, now = new Date()) {
  const format = String(input.format ?? 'text').trim().toLowerCase();
  if (format !== 'text' && format !== 'json') {
    fail('invalid_params', 'format 只支持 text / json');
  }
  return {
    month: normalizeMonth(input.month, now),
    metrics: normalizeMetrics(input.metrics),
    format,
  };
}

function fmtInt(value) {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '—';
}

function fmtPrice(value) {
  if (!Number.isFinite(value)) return '中位价 —';
  return `中位价 US$${Math.round(value).toLocaleString('en-US')}`;
}

function fmtDelta(entry) {
  if (Number.isFinite(entry.deltaPct)) {
    const sign = entry.deltaPct > 0 ? '+' : '';
    return `环比 ${sign}${entry.deltaPct.toFixed(1)}%`;
  }
  if (Number.isFinite(entry.prevCount)) {
    if (entry.prevCount === 0) return entry.count > 0 ? '环比 新增' : '环比 0.0%';
    const pct = ((entry.count - entry.prevCount) / entry.prevCount) * 100;
    const sign = pct > 0 ? '+' : '';
    return `环比 ${sign}${pct.toFixed(1)}%（上月 ${entry.prevCount} 次）`;
  }
  return '环比 —';
}

function labelOf(entry) {
  return [entry.brand, entry.model].filter(Boolean).join(' ') || '未知车型';
}

function renderTopSection(bucket, list, { supplied }) {
  const lines = [`【${RANK_LABELS[bucket]} Top ${TOP_LIMIT}】`];
  if (!supplied) {
    lines.push('（未提供）');
    return lines;
  }
  if (!Array.isArray(list) || list.length === 0) {
    lines.push('暂无数据');
    return lines;
  }
  list.slice(0, TOP_LIMIT).forEach((entry, index) => {
    lines.push(`${index + 1}. ${labelOf(entry)}：${entry.count} 次，${fmtPrice(entry.medianPriceUsd)}，${fmtDelta(entry)}`);
  });
  return lines;
}

const RELATION_LABELS = Object.freeze({
  sell: '经销商推广',
  buy: '求购',
  procurement: '本地采购',
  price_ask: '询价',
});

/** 渲染中文月报文本；只渲染实际传入的指标，不补零。 */
export function renderMonthlyReport({ month, metrics }) {
  if (!metrics) {
    return {
      missingMetrics: true,
      text: `${month} 热销车型月报：缺少 metrics，未生成统计（请由调度/agent 传入当月聚合指标）。`,
    };
  }
  const lines = [`${month} 热销车型月报`];
  if (typeof metrics.prevMonth === 'string') lines.push(`对比月份：${metrics.prevMonth}`);

  if (Array.isArray(metrics.bySite)) {
    const total = metrics.bySite.reduce((sum, item) => sum + item.count, 0);
    lines.push(`数据覆盖：${metrics.bySite.length} 个站点，共 ${fmtInt(total)} 条信号`);
  } else if (Array.isArray(metrics.byRelationType)) {
    const total = metrics.byRelationType.reduce((sum, item) => sum + item.count, 0);
    lines.push(`信号总量：${fmtInt(total)} 条`);
  }

  if (Array.isArray(metrics.byRelationType) && metrics.byRelationType.length > 0) {
    const parts = metrics.byRelationType.map(
      (item) => `${RELATION_LABELS[item.relationType] ?? item.relationType} ${item.count}`,
    );
    lines.push(`意向分布：${parts.join(' / ')}`);
  }

  lines.push('');
  lines.push('一、车型榜');
  const top = metrics.topModels ?? {};
  lines.push(...renderTopSection('sell', top.sell, { supplied: Boolean(metrics.topModels) }));
  lines.push(...renderTopSection('demand', top.demand, { supplied: Boolean(metrics.topModels) }));
  lines.push(...renderTopSection('inquiry', top.inquiry, { supplied: Boolean(metrics.topModels) }));

  lines.push('');
  lines.push('二、供需缺口（需求 - 供给）');
  if (!Array.isArray(metrics.supplyDemandGap)) {
    lines.push('（未提供）');
  } else if (metrics.supplyDemandGap.length === 0) {
    lines.push('暂无数据');
  } else {
    for (const entry of metrics.supplyDemandGap.slice(0, TOP_LIMIT)) {
      const sign = entry.gap > 0 ? '+' : '';
      lines.push(`${labelOf(entry)}：在售 ${entry.supply}，求购/采购 ${entry.demand}，缺口 ${sign}${entry.gap}`);
    }
  }

  lines.push('');
  lines.push('三、中国品牌占比');
  if (typeof metrics.chinaBrandShare === 'number') {
    const pct = metrics.chinaBrandShare <= 1 ? metrics.chinaBrandShare * 100 : metrics.chinaBrandShare;
    lines.push(`中国品牌占比：${pct.toFixed(1)}%`);
  } else {
    lines.push('（未提供）');
  }

  lines.push('');
  lines.push('四、站点覆盖与分布');
  if (metrics.coverage) {
    if (metrics.coverage.sites.length === 0) {
      lines.push('站点覆盖：暂无数据');
    } else {
      const siteParts = metrics.coverage.sites.map((entry) => {
        const range = entry.firstAt || entry.lastAt
          ? `，${String(entry.firstAt ?? '?').slice(0, 10)} ~ ${String(entry.lastAt ?? '?').slice(0, 10)}`
          : '';
        const status = entry.status && entry.status !== 'ok' ? `，${entry.status}` : '';
        return `${entry.site} ${entry.count} 条${range}${status}`;
      });
      lines.push(`站点覆盖：${siteParts.join('；')}`);
    }
    if (metrics.coverage.missingSites.length > 0) {
      lines.push(`缺失/未采集站点：${metrics.coverage.missingSites.join('、')}`);
    }
  } else {
    lines.push('站点覆盖：（未提供）');
  }
  if (Array.isArray(metrics.bySite) && metrics.bySite.length > 0) {
    lines.push(`站点分布：${metrics.bySite.map((item) => `${item.site} ${item.count}`).join('、')}`);
  }
  if (Array.isArray(metrics.byCountry) && metrics.byCountry.length > 0) {
    lines.push(`国家分布：${metrics.byCountry.map((item) => `${item.countryCode} ${item.count}`).join('、')}`);
  }

  const text = lines.join('\n');
  return {
    missingMetrics: false,
    text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
  };
}

export const MAX_TEXT_LENGTH = MAX_TEXT;
