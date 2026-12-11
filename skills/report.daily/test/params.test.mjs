import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ParamError,
  normalizeDate,
  normalizeMetrics,
  normalizeParams,
  renderSummary,
  todayInShanghai,
} from '../src/params.mjs';

test('todayInShanghai is YYYY-MM-DD', () => {
  assert.match(todayInShanghai(new Date('2026-12-11T16:30:00Z')), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(todayInShanghai(new Date('2026-12-11T16:30:00Z')), '2026-12-12');
});

test('date defaults to today and validates real dates', () => {
  assert.equal(normalizeDate(undefined, new Date('2026-12-11T16:30:00Z')), '2026-12-12');
  assert.equal(normalizeDate('2026-12-01'), '2026-12-01');
  assert.throws(() => normalizeDate('2026/12/01'), ParamError);
  assert.throws(() => normalizeDate('2026-02-30'), ParamError);
});

test('metrics accepts known numeric fields', () => {
  assert.deepEqual(normalizeMetrics({ runs: 10, succeeded: 9, failed: 1 }), {
    runs: 10,
    succeeded: 9,
    failed: 1,
  });
});

test('metrics rejects negative and non-numeric values', () => {
  assert.throws(() => normalizeMetrics({ runs: -1 }), ParamError);
  assert.throws(() => normalizeMetrics({ runs: 'ten' }), ParamError);
  assert.throws(() => normalizeMetrics({ unknown: 1 }), ParamError);
});

test('metrics missing or empty', () => {
  assert.equal(normalizeMetrics(undefined), null);
  assert.throws(() => normalizeMetrics({}), ParamError);
});

test('renderSummary only includes supplied metrics', () => {
  const { text, missingMetrics } = renderSummary({
    date: '2026-12-12',
    metrics: { runs: 4, succeeded: 3, failed: 1, leads: 12 },
  });
  assert.equal(missingMetrics, false);
  assert.match(text, /2026-12-12 运营日报/);
  assert.match(text, /任务跑量：4/);
  assert.match(text, /新增线索：12/);
  assert.doesNotMatch(text, /待复核/);
});

test('renderSummary computes success rate when runs present', () => {
  const { text } = renderSummary({
    date: '2026-12-12',
    metrics: { runs: 8, succeeded: 6 },
  });
  assert.match(text, /成功率：75%/);
});

test('renderSummary handles missing metrics explicitly', () => {
  const out = renderSummary({ date: '2026-12-12', metrics: null });
  assert.equal(out.missingMetrics, true);
  assert.match(out.text, /缺少 metrics/);
});

test('normalizeParams defaults format and date', () => {
  const p = normalizeParams({ metrics: { leads: 1 } }, new Date('2026-12-11T16:30:00Z'));
  assert.equal(p.format, 'text');
  assert.equal(p.date, '2026-12-12');
});

test('normalizeParams rejects unknown format', () => {
  assert.throws(() => normalizeParams({ format: 'markdown' }), ParamError);
});

test('note is trimmed and capped', () => {
  const m = normalizeMetrics({ leads: 2, note: '  x'.repeat(400) });
  assert.ok(m.note.length <= 500);
  assert.equal(m.note.startsWith('x'), true);
});
