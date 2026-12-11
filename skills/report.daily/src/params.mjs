// Pure helpers for report.daily.
//
// The skill never invents numbers: metrics must be supplied by the caller
// (pipeline/agent). Missing metrics produce a clear `missing_metrics` result so
// the operator can wire the data source instead of receiving a fake report.

export class ParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ParamError';
    this.code = code;
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 2000;

const METRIC_KEYS = [
  ['runs', '任务跑量'],
  ['succeeded', '成功'],
  ['failed', '失败'],
  ['needsReview', '待复核'],
  ['leads', '新增线索'],
  ['batches', '线索批次'],
  ['buyers', '求购者/意向买家'],
  ['loginIssues', '登录态异常'],
];

/** Today in Asia/Shanghai as YYYY-MM-DD. */
export function todayInShanghai(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function normalizeDate(value, now = new Date()) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return todayInShanghai(now);
  }
  const date = String(value).trim();
  if (!DATE_RE.test(date)) {
    throw new ParamError('invalid_params', 'date 必须是 YYYY-MM-DD');
  }
  const [y, m, d] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (
    parsed.getUTCFullYear() !== y
    || parsed.getUTCMonth() !== m - 1
    || parsed.getUTCDate() !== d
  ) {
    throw new ParamError('invalid_params', `date 不是有效日期：${date}`);
  }
  return date;
}

function metricNumber(metrics, key) {
  const value = metrics[key];
  if (value === undefined || value === null) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw new ParamError('invalid_params', `metrics.${key} 必须是非负数字`);
  }
  return Math.trunc(num);
}

export function normalizeMetrics(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  // Task params travel as strings; accept a JSON object string too.
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new ParamError('invalid_params', 'metrics 必须是 JSON 对象');
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ParamError('invalid_params', 'metrics 必须是对象');
  }
  const out = {};
  let present = 0;
  for (const [key] of METRIC_KEYS) {
    const value = metricNumber(raw, key);
    if (value !== null) {
      out[key] = value;
      present += 1;
    }
  }
  if (typeof raw.note === 'string' && raw.note.trim() !== '') {
    out.note = raw.note.trim().slice(0, 500);
  }
  if (present === 0 && !out.note) {
    throw new ParamError('invalid_params', 'metrics 至少包含一个统计字段');
  }
  return out;
}

export function normalizeParams(input = {}, now = new Date()) {
  const format = String(input.format ?? 'text').trim().toLowerCase();
  if (format !== 'text' && format !== 'json') {
    throw new ParamError('invalid_params', "format 只支持 text / json");
  }
  return {
    date: normalizeDate(input.date, now),
    metrics: normalizeMetrics(input.metrics),
    format,
  };
}

/** Render a compact Chinese daily summary; only supplied metrics appear. */
export function renderSummary({ date, metrics }) {
  if (!metrics) {
    return {
      missingMetrics: true,
      text: `${date} 运营日报：缺少 metrics，未生成统计（请由调度/agent 传入指标）。`,
    };
  }
  const lines = [`${date} 运营日报`];
  for (const [key, label] of METRIC_KEYS) {
    if (metrics[key] === undefined) continue;
    lines.push(`${label}：${metrics[key]}`);
  }
  if (metrics.runs > 0 && metrics.succeeded !== undefined) {
    const rate = Math.round((metrics.succeeded / metrics.runs) * 1000) / 10;
    lines.push(`成功率：${rate}%`);
  }
  if (metrics.note) lines.push(`备注：${metrics.note}`);
  const text = lines.join('\n');
  return { missingMetrics: false, text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text };
}

export const METRIC_LABELS = METRIC_KEYS;
