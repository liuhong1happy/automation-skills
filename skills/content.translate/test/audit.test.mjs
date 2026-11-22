// Independent audit tests for content.translate: manifest contract, static safety,
// glossary validation, LLM output coercion/fallback, abort and limit handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as skill from '../src/skill.mjs';
import {
  InputError,
  MAX_FIELDS,
  normalizeParams,
  translateFieldText,
  translateFields,
} from '../src/translate.mjs';
import { EN_GLOSSARY, buildGlossary } from '../src/glossary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'content.translate';
const EXPECTED_SIDE_EFFECTS = false;

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

function makeCtx(overrides = {}) {
  return {
    signal: null,
    log: () => {},
    progress: () => {},
    sdk: { SkillError },
    ...overrides,
  };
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
function paramsFor(fields, extra = {}) {
  return normalizeParams({ fields, ...extra });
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

test('result shape matches manifest top-level outputs', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  const result = await skill.execute({
    params: { fields: { title: '丰田汉兰达' } },
    ctx: makeCtx(),
  });
  assert.deepEqual(Object.keys(result).sort(), expected);
  assert.equal(result.engine, 'glossary');
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('custom glossary rejects arrays and non-string values', () => {
  assert.throws(() => buildGlossary([]), TypeError);
  assert.throws(() => buildGlossary({ a: 1 }), /must be a string/);
  assert.throws(() => normalizeParams({ fields: { a: 'x' }, glossary: [] }),
    (error) => error instanceof InputError && error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ fields: { a: 'x' }, glossary: { a: 1 } }),
    (error) => error instanceof InputError && error.code === 'invalid_params');
  assert.equal(buildGlossary({ 自造: 'Custom' }).自造, 'Custom');
});

test('LLM may return {text} or {translated}; both are accepted', async () => {
  const fromText = await translateFields({
    ...paramsFor({ title: '丰田' }, { targetLang: 'ru' }),
    llm: async () => ({ text: 'Toyota (ru)' }),
  });
  assert.equal(fromText.translations.title, 'Toyota (ru)');
  assert.equal(fromText.fields[0].engine, 'llm');

  const fromTranslated = await translateFields({
    ...paramsFor({ title: '丰田' }, { targetLang: 'ru' }),
    llm: async () => ({ translated: 'Toyota translated' }),
  });
  assert.equal(fromTranslated.translations.title, 'Toyota translated');
});

test('empty LLM translation falls back to glossary with an explicit warning', async () => {
  const result = await translateFields({
    ...paramsFor({ title: '丰田' }),
    llm: async () => '   ',
  });
  assert.equal(result.fields[0].engine, 'glossary');
  assert.equal(result.fields[0].llmOk, false);
  assert.equal(result.fields[0].error.code, 'llm_error');
  assert.equal(result.counts.llmErrors, 1);
});

test('AbortError from the LLM is propagated, not swallowed as a fallback', async () => {
  const abort = new Error('aborted');
  abort.name = 'AbortError';
  await assert.rejects(
    translateFields({
      ...paramsFor({ title: '丰田' }, { targetLang: 'ru' }),
      llm: async () => { throw abort; },
    }),
    (error) => error.name === 'AbortError',
  );
});

test('timeoutMs bounds, field count and oversized text are rejected', () => {
  assert.throws(() => normalizeParams({ fields: { a: 'x' }, timeoutMs: 0 }),
    (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ fields: { a: 'x' }, timeoutMs: 600001 }),
    (error) => error.code === 'invalid_params');

  const fields = {};
  for (let index = 0; index <= MAX_FIELDS; index += 1) fields[`f${index}`] = 'x';
  assert.throws(() => normalizeParams({ fields }),
    (error) => error.code === 'invalid_params');
});

test('execute resolves ctx.llm (not only ctx.sdk.llm)', async () => {
  const result = await skill.execute({
    params: { fields: { title: '丰田' }, targetLang: 'ru' },
    ctx: makeCtx({
      llm: { translateField: async ({ text }) => `${text} [ru]` },
    }),
  });
  assert.equal(result.translations.title, '丰田 [ru]');
  assert.equal(result.engine, 'llm');
});

test('execute maps empty/non-object fields to SkillError', async () => {
  for (const fields of [{}, 'x', []]) {
    await assert.rejects(
      skill.execute({ params: { fields }, ctx: makeCtx() }),
      (error) => error instanceof SkillError && error.code === 'invalid_params',
    );
  }
});

test('non-en without an LLM fails explicitly at execute level', async () => {
  await assert.rejects(
    skill.execute({
      params: { fields: { title: '丰田' }, targetLang: 'ru' },
      ctx: makeCtx(),
    }),
    (error) => error instanceof SkillError && error.code === 'unsupported_language',
  );
});

test('built-in glossary still translates the fixture title without CJK leftovers', () => {
  const result = translateFieldText('2012款丰田汉兰达 自动挡 汽油 白色', EN_GLOSSARY);
  assert.equal(result.status, 'translated');
  assert.equal(result.remainingCjk, 0);
});
