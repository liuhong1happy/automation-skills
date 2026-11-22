// Independent audit tests for lead.export: manifest contract, static safety,
// filename sanitisation, XLSX fallback variants and confinement to artifactDir.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as skill from '../src/skill.mjs';
import {
  FIXED_COLUMNS,
  InputError,
  MAX_ROWS,
  buildCsv,
  exportLeads,
  normalizeParams,
  rowFromLead,
  sanitizeFilename,
} from '../src/export.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'lead.export';
const EXPECTED_SIDE_EFFECTS = false;

const root = mkdtempSync(path.join(tmpdir(), 'lead-export-audit-'));
let counter = 0;
after(() => rmSync(root, { recursive: true, force: true }));
function tempDir() {
  counter += 1;
  return path.join(root, `case-${counter}`);
}

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}
function packageFiles(all) {
  return all.filter((rel) => rel === 'icon.svg' || rel.startsWith('src/')).sort();
}
async function loadManifest() {
  return JSON.parse(await readFile(path.join(SKILL_DIR, 'manifest.json'), 'utf8'));
}

/* ------------------------------------------------------------------ */
/* manifest contract                                                    */
/* ------------------------------------------------------------------ */

test('manifest: identity, category, executor, sideEffects, entry, files', async () => {
  const manifest = await loadManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, SKILL_ID);
  assert.equal(path.basename(SKILL_DIR), manifest.id);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.name && manifest.name.length > 0);
  assert.ok(manifest.summary && [...manifest.summary].length <= 140);
  assert.equal(manifest.category, 'transform');
  assert.equal(manifest.executor, 'sidecar');
  assert.equal(manifest.entry, 'src/skill.mjs');
  assert.equal(manifest.sideEffects, EXPECTED_SIDE_EFFECTS);
  assert.ok(manifest.requires.runtimes.includes('node'));
  assert.ok(manifest.timeout.defaultMs <= manifest.timeout.maxMs);
  assert.equal(manifest.install.source, 'market');
  assert.ok(manifest.icon.endsWith('.svg'));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.icon)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.entry)));
  assert.deepEqual(manifest.files, packageFiles(await walk(SKILL_DIR)));

  const names = manifest.params.map((param) => param.name);
  assert.equal(new Set(names).size, names.length);
  for (const param of manifest.params) assert.match(param.name, /^[a-z][A-Za-z0-9]*$/);
  assert.ok(manifest.outputs.length > 0);
});

test('manifest: entry module exports id/version/execute matching manifest', async () => {
  const manifest = await loadManifest();
  const mod = await import(pathToFileURL(path.join(SKILL_DIR, manifest.entry)).href);
  assert.equal(mod.id, manifest.id);
  assert.equal(mod.version, manifest.version);
  assert.equal(typeof mod.execute, 'function');
});

test('static safety: no dynamic code, credential logging or cookie reads', async () => {
  for (const rel of await walk(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', rel), 'utf8');
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function/, `${rel}`);
    assert.doesNotMatch(source, /document\.cookie/i, `${rel}`);
    assert.doesNotMatch(source, /log\([^)]*(?:password|cookie|token|secret)/i, `${rel}`);
  }
});

/* ------------------------------------------------------------------ */
/* output shape                                                         */
/* ------------------------------------------------------------------ */

test('result shape matches manifest top-level outputs (note is conditional)', async () => {
  const manifest = await loadManifest();
  const topLevel = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))];
  const result = await skill.execute({
    params: { leads: [], artifactDir: tempDir() },
    ctx: { sdk: { SkillError }, log: () => {} },
  });
  for (const key of Object.keys(result)) assert.ok(topLevel.includes(key), `unexpected ${key}`);
  const expected = topLevel.filter((name) => name !== 'note').sort();
  assert.deepEqual(Object.keys(result).sort(), expected);
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('filename sanitisation blocks separators/control characters', () => {
  assert.equal(sanitizeFilename('../../evil.csv', '.csv'), 'evil.csv');
  assert.equal(sanitizeFilename('dir/sub/evil.csv', '.csv'), 'evil.csv');
  assert.equal(sanitizeFilename('a\u0001b<c>.csv', '.csv'), 'a_b_c_.csv');
  assert.equal(sanitizeFilename('a:b?c*.csv', '.csv'), 'a_b_c_.csv');
  assert.equal(sanitizeFilename('..', '.csv'), 'leads.csv');
  assert.equal(sanitizeFilename('', '.csv'), 'leads.csv');
});

test('xlsx writer failure falls back to CSV with an explicit note', async () => {
  const dir = tempDir();
  const fakeXlsx = {
    utils: { aoa_to_sheet: () => ({}) },
    write() { throw new Error('writer boom'); },
  };
  const result = await exportLeads(
    { leads: [{}], artifactDir: dir, format: 'xlsx', filename: 'leads.xlsx' },
    { xlsxLoader: async () => fakeXlsx },
  );
  assert.equal(result.format, 'csv');
  assert.equal(result.fallback, true);
  assert.match(result.note, /XLSX export failed \(writer boom\)/);
  assert.equal(result.filename, 'leads.csv');
  assert.ok(statSync(result.path).size > 0);
});

test('xlsx module without write/aoa_to_sheet falls back to CSV', async () => {
  const dir = tempDir();
  const result = await exportLeads(
    { leads: [], artifactDir: dir, format: 'xlsx' },
    { xlsxLoader: async () => ({ notAnXlsx: true }) },
  );
  assert.equal(result.format, 'csv');
  assert.equal(result.fallback, true);
  assert.match(result.note, /does not expose write\/aoa_to_sheet/);
});

test('includeBom=false writes no BOM and is reflected in the result', async () => {
  const dir = tempDir();
  const result = await exportLeads({ leads: [], artifactDir: dir, includeBom: false });
  assert.equal(result.bom, false);
  const text = readFileSync(result.path, 'utf8');
  assert.equal(text.charCodeAt(0), 's'.charCodeAt(0));
  assert.ok(text.startsWith(FIXED_COLUMNS.join(',')));
});

test('traversal-looking filenames stay inside artifactDir', async () => {
  const dir = tempDir();
  const result = await exportLeads({
    leads: [{}],
    artifactDir: dir,
    filename: '../../evil.csv',
  });
  assert.equal(path.dirname(result.path), dir);
  assert.deepEqual(readdirSync(dir), ['evil.csv']);
});

test('rowFromLead handles string phone/email/username without inventing e164', () => {
  const row = rowFromLead({
    phone: '0812 000 0000',
    email: 'bob@example.com',
    username: '@bob',
  });
  assert.equal(row.phone, '0812 000 0000');
  assert.equal(row.phone_e164, '');
  assert.equal(row.email, 'bob@example.com');
  assert.equal(row.username, '@bob');
});

test('row/parameter limits are enforced', () => {
  assert.throws(() => normalizeParams({ leads: new Array(MAX_ROWS + 1).fill({}) }),
    (error) => error instanceof InputError && error.code === 'invalid_params');
  assert.throws(() => buildCsv(new Array(MAX_ROWS + 1).fill({})),
    (error) => error instanceof InputError && error.code === 'invalid_params');
});

test('CSV always ends with CRLF and quotes per RFC 4180', () => {
  const csv = buildCsv([{ display_name: 'a,b', source: 'x\ny' }], { includeBom: false });
  assert.ok(csv.text.endsWith('\r\n'));
  assert.ok(csv.text.includes('"a,b"'));
  assert.ok(csv.text.includes('"x\ny"'));
  assert.equal(csv.bytes, Buffer.byteLength(csv.text, 'utf8'));
});

test('execute maps bad params to SkillError and requires absolute artifactDir', async () => {
  const ctx = { sdk: { SkillError }, log: () => {} };
  await assert.rejects(
    skill.execute({ params: { leads: 'x' }, ctx }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
  await assert.rejects(
    skill.execute({ params: { leads: [], artifactDir: 'relative' }, ctx }),
    (error) => error instanceof SkillError && error.code === 'artifact_write_failed',
  );
});
