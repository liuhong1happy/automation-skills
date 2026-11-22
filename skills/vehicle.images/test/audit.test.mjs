// Independent audit tests for vehicle.images: manifest contract, static safety,
// and unasserted behaviours around input aliases, path confinement and failure shapes.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  InputError,
  buildFfmpegArgs,
  buildFilter,
  buildImagesResult,
  buildWatermarkFilter,
  isPathInside,
  normalizeImageList,
  normalizeParams,
  outputName,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'vehicle.images';
const EXPECTED_SIDE_EFFECTS = false;

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}
class AbortError extends Error {}

function makeCtx() {
  return {
    signal: new AbortController().signal,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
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
  assert.ok(manifest.requires.tools.includes('ffmpeg'));
  assert.ok(manifest.timeout.defaultMs <= manifest.timeout.maxMs);
  assert.equal(manifest.install.source, 'market');
  assert.ok(manifest.icon.endsWith('.svg'));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.icon)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.entry)));
  assert.deepEqual(manifest.files, packageFiles(await walk(SKILL_DIR)));

  const names = manifest.params.map((param) => param.name);
  assert.equal(new Set(names).size, names.length);
  for (const param of manifest.params) {
    assert.match(param.name, /^[a-z][A-Za-z0-9]*$/);
    assert.ok(typeof param.type === 'string' && param.type.length > 0);
  }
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

test('result shape matches manifest top-level outputs, including all-failure', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-audit-'));
  try {
    const result = await execute({
      params: { images: [path.join(dir, 'missing.jpg')], artifactDir: dir },
      ctx: makeCtx(),
    });
    assert.deepEqual(Object.keys(result).sort(), expected);
    assert.equal(result.ok, false);
    assert.equal(result.failed, result.errors.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('imageUrls alias is accepted', () => {
  const options = normalizeParams({
    imageUrls: ['/tmp/art/a.jpg'],
    artifactDir: '/tmp/art',
  });
  assert.deepEqual(options.images, [{ kind: 'path', value: '/tmp/art/a.jpg', index: 0 }]);
  assert.equal(options.outDir, '/tmp/art');
});

test('outDir must stay inside artifactDir (path traversal blocked)', () => {
  assert.equal(isPathInside('/tmp/art/sub', '/tmp/art'), true);
  assert.equal(isPathInside('/tmp/art/../evil', '/tmp/art'), false);
  assert.equal(isPathInside('/tmp/artifact', '/tmp/art'), false);
  assert.throws(
    () => normalizeParams({
      images: ['/tmp/art/a.jpg'],
      artifactDir: '/tmp/art',
      outDir: '/tmp/art/../evil',
    }),
    (error) => error instanceof InputError && error.code === 'invalid_params',
  );
});

test('local inputs must be decodable image files inside the input root', () => {
  assert.throws(
    () => normalizeParams({ images: ['/etc/hosts'], artifactDir: '/tmp/art' }),
    (error) => error instanceof InputError && error.code === 'invalid_params',
  );
  // 任意绝对路径不再被接受，即使扩展名是图片。
  assert.throws(
    () => normalizeParams({ images: ['/etc/passwd.jpg'], artifactDir: '/tmp/art' }),
    (error) => error instanceof InputError && error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ images: ['/tmp/art/../escape.jpg'], artifactDir: '/tmp/art' }),
    (error) => error instanceof InputError && error.code === 'invalid_params',
  );
  const options = normalizeParams({ images: ['/tmp/art/a.jpg'], artifactDir: '/tmp/art' });
  assert.equal(options.images[0].kind, 'path');
});

test('watermark text cannot smuggle a path into ffmpeg', () => {
  assert.throws(() => buildWatermarkFilter({ textFile: '../wm.txt' }));
  assert.throws(() => buildWatermarkFilter({ textFile: 'a/b.txt' }));
  assert.throws(() => buildWatermarkFilter({ textFile: 'a\u0000b.txt' }));
  const filter = buildFilter({ watermark: true, watermarkPosition: 'center' });
  assert.ok(filter.includes("textfile='watermark.txt'"));
});

test('buildFfmpegArgs refuses relative input/output paths', () => {
  assert.throws(() => buildFfmpegArgs({
    inputPath: 'relative.jpg',
    outputPath: '/tmp/out/01.jpg',
    filter: 'scale=1:1',
  }));
  assert.throws(() => buildFfmpegArgs({
    inputPath: '/tmp/in.jpg',
    outputPath: 'relative.jpg',
    filter: 'scale=1:1',
  }));
});

test('buildImagesResult sorts errors and never reports ok with zero images', () => {
  const result = buildImagesResult({
    requested: 2,
    artifactDir: '/tmp/a',
    images: [],
    errors: [
      { index: 2, source: 'c', code: 'x', message: 'c' },
      { index: 0, source: 'a', code: 'x', message: 'a' },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.count, 0);
  assert.equal(result.failed, 2);
  assert.deepEqual(result.errors.map((error) => error.index), [0, 2]);
});

test('outputName is deterministic and rejects unknown formats', () => {
  assert.equal(outputName(0, 'jpeg'), '01.jpg');
  assert.equal(outputName(41, 'png'), '42.png');
  assert.throws(() => outputName(0, 'gif'));
});

test('remote images require the runner-injected download helpers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-audit-remote-'));
  try {
    await assert.rejects(
      execute({
        params: { images: ['https://cdn.example.com/a.jpg'], artifactDir: dir },
        ctx: makeCtx(), // no downloadImages / assertPublicHttpUrl
      }),
      (error) => error instanceof SkillError && error.code === 'invalid_params',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeImageList rejects credentials and non-https schemes', () => {
  assert.throws(() => normalizeImageList(['https://u:p@cdn.example.com/a.jpg']),
    (error) => error instanceof InputError && error.code === 'url_not_allowed');
  assert.throws(() => normalizeImageList(['http://cdn.example.com/a.jpg']),
    (error) => error instanceof InputError && error.code === 'url_not_allowed');
});
