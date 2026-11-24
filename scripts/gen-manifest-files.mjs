#!/usr/bin/env node
// 为每个 skills/<id>/manifest.json 补全 `files` 字段。
//
// 服务端按 manifest.json 的 URL 抓包时，只下载 manifest.files 里声明的文件
// （相对 manifest.json 所在目录）。运行期需要的是图标与 src/ 下的模块，测试
// 文件不需要下发。第三方 skill 可以手写这个字段；本仓库统一用脚本生成，避免
// 加模块时忘记登记导致终端装出来的包缺文件。
//
//   node scripts/gen-manifest-files.mjs          # 写入
//   node scripts/gen-manifest-files.mjs --check  # 只检查（CI 用）

import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skillsDir = path.join(root, 'skills');
const checkOnly = process.argv.includes('--check');

async function walk(dir, base = dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walk(full, base)));
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function packageFiles(all) {
  return all
    .filter((rel) => rel === 'icon.svg' || rel.startsWith('src/') || rel.startsWith('data/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

let changed = 0;
let failures = 0;
const dirs = (await readdir(skillsDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

for (const id of dirs) {
  const skillDir = path.join(skillsDir, id);
  const manifestPath = path.join(skillDir, 'manifest.json');
  try {
    await stat(manifestPath);
  } catch {
    continue; // 不是 skill 目录
  }

  const files = packageFiles(await walk(skillDir));
  const text = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(text);
  const current = Array.isArray(manifest.files) ? manifest.files : [];
  const same =
    current.length === files.length && current.every((value, index) => value === files[index]);
  if (same) continue;

  if (checkOnly) {
    failures += 1;
    console.error(`${id}: files 与磁盘不一致（应为 ${files.length} 个）`);
    continue;
  }
  manifest.files = files;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  changed += 1;
  console.log(`${id}: files = ${files.join(', ')}`);
}

if (checkOnly) {
  if (failures > 0) process.exit(1);
  console.log(`ok: ${dirs.length} 个 skill 的 files 已是最新`);
} else {
  console.log(changed === 0 ? 'ok: 无需更新' : `updated ${changed} manifest(s)`);
}
