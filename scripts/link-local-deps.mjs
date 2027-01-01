#!/usr/bin/env node
// 本地开发用：按各 skill manifest.dependencies 生成 skills/<id>/deps/<depId> -> ../../<depId> 相对软链接。
// 线上分发不需要这些软链接：服务端下发时会把依赖真实文件嵌入安装包的 deps/ 目录。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const skillsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
let created = 0;
let skipped = 0;
for (const name of fs.readdirSync(skillsDir)) {
  const dir = path.join(skillsDir, name);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
  const manifestPath = path.join(dir, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { continue; }
  const deps = manifest.dependencies;
  if (!deps || typeof deps !== 'object') continue;
  for (const depId of Object.keys(deps)) {
    if (!fs.statSync(path.join(skillsDir, depId), { throwIfNoEntry: false })?.isDirectory()) {
      console.warn(`skip ${name}: dependency skill ${depId} not found`);
      skipped += 1;
      continue;
    }
    const depsDir = path.join(dir, 'deps');
    fs.mkdirSync(depsDir, { recursive: true });
    const link = path.join(depsDir, depId);
    const target = path.join('..', '..', depId);
    const existing = fs.lstatSync(link, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() && fs.readlinkSync(link) === target) { skipped += 1; continue; }
      console.warn(`skip ${name}: ${link} already exists and is not expected symlink`);
      skipped += 1;
      continue;
    }
    fs.symlinkSync(target, link, 'dir');
    console.log(`linked skills/${name}/deps/${depId} -> ${target}`);
    created += 1;
  }
}
console.log(`done: created=${created} skipped=${skipped}`);
