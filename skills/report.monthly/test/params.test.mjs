import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_TEXT_LENGTH,
  ParamError,
  normalizeMetrics,
  normalizeMonth,
  normalizeParams,
  previousMonthInShanghai,
  renderMonthlyReport,
} from '../src/params.mjs';
import { execute, id, version } from '../src/skill.mjs';

test('identity: id and version match the package', () => {
  assert.equal(id, 'report.monthly');
  assert.equal(version, '0.1.0');
});

test('default month is previous month in Asia/Shanghai', () => {
  assert.equal(previousMonthInShanghai(new Date('2026-12-11T16:30:00Z')), '2026-11');
  // 2026-12-31T16:30Z 是上海 2027-01-01 00:30，上月应为 2026-12。
  assert.equal(previousMonthInShanghai(new Date('2026-12-31T16:30:00Z')), '2026-12');
  assert.equal(normalizeMonth(undefined, new Date('2026-03-15T00:00:00Z')), '2026-02');
  assert.equal(normalizeMonth('2026-01', new Date('2026-03-15T00:00:00Z')), '2026-01');
});

test('normalizeMonth rejects malformed months', () => {
  for (const bad of ['2026-13', '2026-00', '2026/11', '2026-1', 'abc', '1999-12']) {
    assert.throws(() => normalizeMonth(bad), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'invalid_params');
      return true;
    }, bad);
  }
});

test('normalizeMetrics parses object and JSON string', () => {
  const metrics = normalizeMetrics({
    bySite: [{ site: 'jiji', count: 10 }],
    byRelationType: [{ relationType: 'sell', count: 10 }],
    topModels: {
      sell: [{ brand: 'Toyota', model: 'Camry', count: 5, medianPriceUsd: 12000, prevCount: 4 }],
    },
    chinaBrandShare: 0.125,
  });
  assert.equal(metrics.bySite[0].site, 'jiji');
  assert.equal(metrics.topModels.sell[0].brand, 'Toyota');
  assert.equal(metrics.chinaBrandShare, 0.125);

  const fromString = normalizeMetrics(JSON.stringify({ bySite: [{ site: 'jiji', count: 1 }] }));
  assert.equal(fromString.bySite[0].count, 1);
});

test('normalizeMetrics supports topModels array and maps relationType buckets', () => {
  const metrics = normalizeMetrics({
    topModels: [
      { relationType: 'sell', brand: 'Toyota', model: 'Camry', count: 5 },
      { relationType: 'buy', brand: 'Honda', model: 'Accord', count: 3 },
      { relationType: 'procurement', brand: 'Toyota', model: 'Hilux', count: 2 },
      { relationType: 'price_ask', brand: 'Lexus', model: 'RX350', count: 4 },
    ],
  });
  assert.deepEqual(metrics.topModels.sell.map((entry) => entry.model), ['Camry']);
  assert.deepEqual(metrics.topModels.demand.map((entry) => entry.model), ['Accord', 'Hilux']);
  assert.deepEqual(metrics.topModels.inquiry.map((entry) => entry.model), ['RX350']);
});

test('normalizeMetrics missing/empty returns null; bad shapes throw', () => {
  assert.equal(normalizeMetrics(undefined), null);
  assert.equal(normalizeMetrics(null), null);
  assert.equal(normalizeMetrics({}), null);
  assert.throws(() => normalizeMetrics({ bySite: [{ site: 'jiji', count: -1 }] }), ParamError);
  assert.throws(() => normalizeMetrics({ chinaBrandShare: 150 }), ParamError);
  assert.throws(() => normalizeMetrics('[1,2]'), ParamError);
  assert.throws(() => normalizeMetrics('not json'), ParamError);
  assert.throws(() => normalizeMetrics([]), ParamError);
});

test('supplyDemandGap computes gap = demand - supply when omitted', () => {
  const metrics = normalizeMetrics({
    supplyDemandGap: [{ brand: 'Toyota', model: 'Camry', supply: 10, demand: 3 }],
  });
  assert.equal(metrics.supplyDemandGap[0].gap, -7);
});

test('missing metrics yields missingMetrics=true and says so', () => {
  const out = renderMonthlyReport({ month: '2026-11', metrics: null });
  assert.equal(out.missingMetrics, true);
  assert.match(out.text, /2026-11 热销车型月报/);
  assert.match(out.text, /缺少 metrics/);
});

test('renderMonthlyReport renders three rankings, gap, china share, coverage', () => {
  const metrics = normalizeMetrics({
    bySite: [{ site: 'jiji', count: 12 }, { site: 'drccars', count: 8 }],
    byCountry: [{ countryCode: 'NG', count: 12 }, { countryCode: 'CD', count: 8 }],
    byRelationType: [
      { relationType: 'sell', count: 12 },
      { relationType: 'buy', count: 5 },
      { relationType: 'procurement', count: 2 },
      { relationType: 'price_ask', count: 1 },
    ],
    topModels: {
      sell: [
        { brand: 'Toyota', model: 'Camry', count: 6, medianPriceUsd: 12500, prevCount: 4 },
        { brand: 'Honda', model: 'Accord', count: 3, medianPriceUsd: 11000, deltaPct: -12.5 },
      ],
      demand: [{ brand: 'Toyota', model: 'Hilux', count: 4, medianPriceUsd: 25000, prevCount: 0 }],
      inquiry: [{ brand: 'Lexus', model: 'RX350', count: 2, medianPriceUsd: null }],
    },
    supplyDemandGap: [{ brand: 'Toyota', model: 'Camry', supply: 6, demand: 2 }],
    chinaBrandShare: 0.125,
    coverage: {
      sites: [
        { site: 'jiji', count: 12, firstAt: '2026-11-01T00:00:00Z', lastAt: '2026-11-30T00:00:00Z', status: 'ok' },
      ],
      missingSites: ['nairaland', 'reddit'],
    },
  });
  const out = renderMonthlyReport({ month: '2026-11', metrics });
  assert.equal(out.missingMetrics, false);
  assert.match(out.text, /^2026-11 热销车型月报/);
  assert.match(out.text, /经销商推广车型/);
  assert.match(out.text, /本地采购\/求购车型/);
  assert.match(out.text, /询价车型/);
  assert.match(out.text, /Toyota Camry：6 次，中位价 US\$12,500，环比 \+50\.0%（上月 4 次）/);
  assert.match(out.text, /Honda Accord：3 次，中位价 US\$11,000，环比 -12\.5%/);
  assert.match(out.text, /Toyota Hilux：4 次.*环比 新增/);
  assert.match(out.text, /Toyota Camry：在售 6，求购\/采购 2，缺口 -4/);
  assert.match(out.text, /中国品牌占比：12\.5%/);
  assert.match(out.text, /jiji 12 条/);
  assert.match(out.text, /缺失\/未采集站点：nairaland、reddit/);
  assert.ok(out.text.length <= MAX_TEXT_LENGTH);
});

test('renderMonthlyReport does not fabricate absent sections', () => {
  const metrics = normalizeMetrics({ bySite: [{ site: 'jiji', count: 3 }] });
  const out = renderMonthlyReport({ month: '2026-11', metrics });
  assert.match(out.text, /【经销商推广车型 Top 10】\n（未提供）/);
  assert.match(out.text, /供需缺口（需求 - 供给）\n（未提供）/);
  assert.match(out.text, /中国品牌占比\n（未提供）/);
  assert.match(out.text, /站点覆盖：（未提供）/);
  assert.doesNotMatch(out.text, /中位价 US\$0/);
});

test('renderMonthlyReport truncates to 4000 characters', () => {
  const top = Array.from({ length: 10 }, (_, i) => ({
    brand: 'BrandWithLongName',
    model: `Model-${i}-${'x'.repeat(80)}`,
    count: 100 - i,
    medianPriceUsd: 12000,
    prevCount: 80,
  }));
  const metrics = normalizeMetrics({ topModels: { sell: top, demand: top, inquiry: top }, chinaBrandShare: 12 });
  const out = renderMonthlyReport({ month: '2026-11', metrics });
  assert.equal(out.text.length, MAX_TEXT_LENGTH);
  assert.ok(out.text.endsWith('…'));
});

test('normalizeParams defaults and format validation', () => {
  const p = normalizeParams({}, new Date('2026-12-11T16:30:00Z'));
  assert.equal(p.month, '2026-11');
  assert.equal(p.format, 'text');
  assert.equal(p.metrics, null);
  assert.throws(() => normalizeParams({ format: 'markdown' }), ParamError);
});

test('execute returns text and json shapes', async () => {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  const sdk = { SkillError };
  const ctx = { sdk, params: { month: '2026-11', metrics: { bySite: [{ site: 'jiji', count: 2 }] } } };
  const textResult = await execute(ctx);
  assert.deepEqual(Object.keys(textResult), ['month', 'missingMetrics', 'text']);
  assert.equal(textResult.month, '2026-11');
  assert.equal(textResult.missingMetrics, false);

  const jsonResult = await execute({ sdk, params: { ...ctx.params, format: 'json' } });
  assert.deepEqual(Object.keys(jsonResult), ['month', 'missingMetrics', 'text', 'metrics']);
  assert.equal(jsonResult.metrics.bySite[0].site, 'jiji');

  const missing = await execute({ sdk, params: { month: '2026-11' } });
  assert.equal(missing.missingMetrics, true);

  await assert.rejects(
    execute({ sdk, params: { month: 'bad' } }),
    (error) => error.code === 'invalid_params',
  );
});
