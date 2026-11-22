import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FIXED_COLUMNS,
  InputError,
  buildCsv,
  escapeCsvCell,
  exportLeads,
  normalizeParams,
  rowFromLead,
  sanitizeFilename,
} from '../src/export.mjs';
import * as skill from '../src/skill.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const leads = JSON.parse(readFileSync(path.join(here, 'fixtures/leads.json'), 'utf8'));

const root = mkdtempSync(path.join(tmpdir(), 'lead-export-test-'));
let counter = 0;

after(() => {
  rmSync(root, { recursive: true, force: true });
});

function tempDir() {
  counter += 1;
  return path.join(root, `case-${counter}`);
}

function fakeSdk() {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  return { SkillError };
}

test('fixed headers are stable and complete', () => {
  assert.deepEqual(FIXED_COLUMNS, [
    'site',
    'account',
    'source',
    'external_user_id',
    'profile_url',
    'display_name',
    'phone',
    'phone_e164',
    'email',
    'username',
    'kind',
    'region',
    'language',
    'intent_score',
    'grade',
    'status',
    'first_seen_at',
    'last_seen_at',
    'fingerprint',
    'duplicate_count',
  ]);
});

test('CSV escaping quotes commas, quotes and line breaks', () => {
  assert.equal(escapeCsvCell('plain'), 'plain');
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('Ada, "The" Boss'), '"Ada, ""The"" Boss"');
  assert.equal(escapeCsvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvCell(null), '');
  assert.equal(escapeCsvCell(7), '7');
});

test('CSV formula injection is neutralised for = + - @ tab and CR', () => {
  assert.equal(escapeCsvCell('=1+1'), "'=1+1");
  assert.equal(escapeCsvCell('+123'), "'+123");
  assert.equal(escapeCsvCell('-5'), "'-5");
  assert.equal(escapeCsvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(escapeCsvCell('\tcmd'), "'\tcmd");
  assert.equal(escapeCsvCell('\rcmd'), "\"'\rcmd\"");
  assert.equal(escapeCsvCell('=HYPERLINK("x,y")'), "\"'=HYPERLINK(\"\"x,y\"\")\"");
  // 不含危险前缀的值保持不变。
  assert.equal(escapeCsvCell('plain'), 'plain');
});

test('phone_e164 is kept only when it matches strict E.164', () => {
  assert.equal(rowFromLead({ phone: { e164: '+2348031234567' } }).phone_e164, '+2348031234567');
  assert.equal(rowFromLead({ phone_e164: '+15550109999' }).phone_e164, '+15550109999');
  for (const bad of ['8031234567', '=1+1', '+1', '+1234567890123456', '']) {
    assert.equal(rowFromLead({ phone_e164: bad }).phone_e164, '', bad);
  }
});

test('rowFromLead extracts nested identity objects and aliases', () => {
  const first = rowFromLead(leads[0]);
  assert.equal(first.display_name, 'Ada, "The" Boss');
  assert.equal(first.phone, '0803 123 4567');
  assert.equal(first.phone_e164, '+2348031234567');
  assert.equal(first.email, 'ada@example.com');
  assert.equal(first.username, 'ada_cars');
  assert.equal(first.intent_score, '80');
  assert.equal(first.duplicate_count, '2');

  const second = rowFromLead(leads[1]);
  assert.equal(second.display_name, 'Bob');
  assert.equal(second.phone, '0812 000 0000');
  assert.equal(second.phone_e164, '');
  assert.equal(second.username, '@bob');
  assert.equal(second.intent_score, '55');
  assert.equal(second.duplicate_count, '0');

  const third = rowFromLead(leads[2]);
  assert.equal(third.external_user_id, '10001');
  assert.equal(third.profile_url, 'https://facebook.com/ada');
  assert.equal(third.phone_e164, '+15550109999');
  assert.equal(third.display_name, 'Cara');
  assert.equal(third.duplicate_count, '0');

  assert.throws(() => rowFromLead(42), (error) => error.code === 'invalid_params');
});

test('buildCsv produces deterministic header, rows and byte count', () => {
  const csv = buildCsv(leads);
  assert.equal(csv.rows, 3);
  assert.deepEqual(csv.columns, [...FIXED_COLUMNS]);
  assert.ok(csv.text.startsWith('﻿'));
  const withoutBom = csv.text.slice(1);
  assert.ok(withoutBom.startsWith(`${FIXED_COLUMNS.join(',')}\r\n`));
  assert.ok(withoutBom.endsWith('\r\n'));
  assert.ok(withoutBom.includes('"Ada, ""The"" Boss"'));
  assert.ok(withoutBom.includes('"line1\nline2"'));
  assert.equal(csv.bytes, Buffer.byteLength(csv.text, 'utf8'));

  const noBom = buildCsv(leads, { includeBom: false });
  assert.equal(noBom.text.startsWith('﻿'), false);
  assert.equal(noBom.bytes, Buffer.byteLength(noBom.text, 'utf8'));
});

test('empty leads still produce a header-only CSV', () => {
  const csv = buildCsv([]);
  assert.equal(csv.rows, 0);
  assert.equal(csv.text, `﻿${FIXED_COLUMNS.join(',')}\r\n`);
});

test('sanitizeFilename drops directories and rewrites the extension', () => {
  assert.equal(sanitizeFilename('leads.csv', '.csv'), 'leads.csv');
  assert.equal(sanitizeFilename('../../evil.csv', '.csv'), 'evil.csv');
  assert.equal(sanitizeFilename('export.xlsx', '.csv'), 'export.csv');
  assert.equal(sanitizeFilename('', '.csv'), 'leads.csv');
  assert.equal(sanitizeFilename('.', '.csv'), 'leads.csv');
  assert.equal(sanitizeFilename('my leads', '.csv'), 'my leads.csv');
});

test('exportLeads writes CSV into artifactDir and reports path/rows/bytes', async () => {
  const dir = tempDir();
  const result = await exportLeads({
    leads,
    artifactDir: dir,
    filename: 'leads.csv',
  });

  assert.equal(result.format, 'csv');
  assert.equal(result.requestedFormat, 'csv');
  assert.equal(result.fallback, false);
  assert.equal(result.rows, 3);
  assert.equal(result.encoding, 'utf-8');
  assert.equal(result.bom, true);
  assert.equal(result.artifactDir, dir);
  assert.equal(result.filename, 'leads.csv');
  assert.equal(result.path, path.join(dir, 'leads.csv'));
  assert.equal(path.isAbsolute(result.path), true);
  assert.equal(result.bytes, statSync(result.path).size);

  const content = readFileSync(result.path, 'utf8');
  assert.ok(content.startsWith('﻿'));
  assert.ok(content.includes(`${FIXED_COLUMNS.join(',')}\r\n`));
  assert.ok(content.includes('"Ada, ""The"" Boss"'));
  assert.ok(content.includes('"line1\nline2"'));
  assert.deepEqual(result.columns, [...FIXED_COLUMNS]);
});

test('exportLeads keeps the file inside artifactDir even with a traversal filename', async () => {
  const dir = tempDir();
  const result = await exportLeads({
    leads: leads.slice(0, 1),
    artifactDir: dir,
    filename: '../../evil.csv',
  });
  assert.equal(path.dirname(result.path), dir);
  assert.equal(path.basename(result.path), 'evil.csv');
  assert.deepEqual(readdirSync(dir), ['evil.csv']);
});

test('symlinked target inside artifactDir is refused, outside file untouched', async () => {
  const dir = tempDir();
  const outsideDir = tempDir();
  mkdirSync(dir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const outside = path.join(outsideDir, 'outside.csv');
  writeFileSync(outside, 'ORIGINAL');
  const link = path.join(dir, 'leads.csv');
  symlinkSync(outside, link);

  await assert.rejects(
    () => exportLeads({ leads: [], artifactDir: dir, filename: 'leads.csv' }),
    (error) => error instanceof InputError && error.code === 'artifact_write_failed',
  );
  assert.equal(readFileSync(outside, 'utf8'), 'ORIGINAL');
  assert.equal(lstatSync(link).isSymbolicLink(), true);
});

test('xlsx request falls back to CSV when no XLSX dependency exists', async () => {
  const dir = tempDir();
  const result = await exportLeads({
    leads: leads.slice(0, 1),
    artifactDir: dir,
    format: 'xlsx',
  });
  assert.equal(result.requestedFormat, 'xlsx');
  assert.equal(result.format, 'csv');
  assert.equal(result.fallback, true);
  assert.match(result.note, /XLSX export is unavailable/);
  assert.equal(result.filename, 'leads.csv');
  assert.equal(result.path.endsWith('.csv'), true);
  assert.ok(statSync(result.path).size > 0);
});

test('xlsx branch writes a real workbook when an XLSX writer is injected', async () => {
  const dir = tempDir();
  const captured = [];
  const fakeXlsx = {
    utils: {
      aoa_to_sheet(aoa) {
        captured.push(aoa);
        return { aoa };
      },
    },
    write(workbook) {
      return Buffer.from(JSON.stringify(workbook.Sheets.Leads.aoa), 'utf8');
    },
  };

  const result = await exportLeads(
    {
      leads: leads.slice(0, 2),
      artifactDir: dir,
      format: 'xlsx',
      filename: 'leads.xlsx',
    },
    { xlsxLoader: async () => fakeXlsx },
  );

  assert.equal(result.format, 'xlsx');
  assert.equal(result.requestedFormat, 'xlsx');
  assert.equal(result.fallback, false);
  assert.equal(result.encoding, 'binary');
  assert.equal(result.bom, false);
  assert.equal(result.rows, 2);
  assert.equal(result.filename, 'leads.xlsx');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].length, 3); // header + 2 rows
  assert.deepEqual(captured[0][0], [...FIXED_COLUMNS]);

  const buffer = readFileSync(result.path);
  const aoa = JSON.parse(buffer.toString('utf8'));
  assert.equal(aoa.length, 3);
  assert.equal(result.bytes, buffer.length);
});

test('XLSX cells also get the formula-injection prefix', async () => {
  const dir = tempDir();
  let captured = null;
  const fakeXlsx = {
    utils: {
      aoa_to_sheet(aoa) {
        captured = aoa;
        return { aoa };
      },
    },
    write: () => Buffer.from('xlsx', 'utf8'),
  };
  await exportLeads(
    {
      leads: [{ display_name: '=1+1', username: '@evil', phone_e164: '+2348031234567' }],
      artifactDir: dir,
      format: 'xlsx',
    },
    { xlsxLoader: async () => fakeXlsx },
  );
  const row = captured[1];
  const byColumn = Object.fromEntries(FIXED_COLUMNS.map((column, index) => [column, row[index]]));
  assert.equal(byColumn.display_name, "'=1+1");
  assert.equal(byColumn.username, "'@evil");
  assert.equal(byColumn.phone_e164, "'+2348031234567");
});

test('missing or relative artifactDir fails with artifact_write_failed', async () => {
  for (const artifactDir of [undefined, '', 'relative/path']) {
    await assert.rejects(
      () => exportLeads({ leads: [], artifactDir }),
      (error) => {
        assert.ok(error instanceof InputError);
        assert.equal(error.code, 'artifact_write_failed');
        return true;
      },
    );
  }
});

test('invalid params and rows fail explicitly', async () => {
  const dir = tempDir();
  assert.throws(() => normalizeParams({ leads: 'x' }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ leads: [], format: 'pdf' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ leads: [], includeBom: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ leads: new Array(100001).fill({}) }),
    (error) => error.code === 'invalid_params',
  );
  await assert.rejects(
    () => exportLeads({ leads: [42], artifactDir: dir }),
    (error) => error.code === 'invalid_params',
  );
});

test('empty leads export a header-only file with rows=0', async () => {
  const dir = tempDir();
  const result = await exportLeads({ leads: [], artifactDir: dir, includeBom: false });
  assert.equal(result.rows, 0);
  assert.equal(result.bom, false);
  assert.equal(
    readFileSync(result.path, 'utf8'),
    `${FIXED_COLUMNS.join(',')}\r\n`,
  );
});

test('execute uses an explicitly injected ctx.sdk.xlsx writer', async () => {
  const dir = tempDir();
  const xlsx = {
    utils: { aoa_to_sheet: (aoa) => ({ aoa }) },
    write: (workbook) => Buffer.from(JSON.stringify(workbook.Sheets.Leads.aoa), 'utf8'),
  };
  const ctx = { sdk: { ...fakeSdk(), xlsx }, log() {}, signal: null };
  const result = await skill.execute({
    params: { leads: [{}], artifactDir: dir, format: 'xlsx' },
    ctx,
  });
  assert.equal(result.format, 'xlsx');
  assert.equal(result.fallback, false);
  assert.equal(result.filename, 'leads.xlsx');
});

test('execute returns the export result and maps InputError to SkillError', async () => {
  const dir = tempDir();
  const ctx = { sdk: fakeSdk(), log() {}, signal: null };
  const result = await skill.execute({
    params: { leads: leads.slice(0, 1), artifactDir: dir },
    ctx,
  });
  assert.equal(result.rows, 1);
  assert.equal(result.format, 'csv');

  await assert.rejects(
    () => skill.execute({ params: { leads: 'nope' }, ctx }),
    (error) => {
      assert.equal(error.name, 'SkillError');
      assert.equal(error.code, 'invalid_params');
      return true;
    },
  );
});
