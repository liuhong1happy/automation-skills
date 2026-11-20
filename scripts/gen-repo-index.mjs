import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
const skip = new Set(['.git', 'node_modules', '.DS_Store', 'repo-index.json']);
const files = [];
function walk(dir, rel = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name) || entry.name.includes('.tmp.')) continue;
    const full = path.join(dir, entry.name);
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(full, next);
    else if (entry.isFile()) files.push(next);
  }
}
walk(root);
files.sort();
fs.writeFileSync(path.join(root, 'repo-index.json'), JSON.stringify({ files }, null, 2) + '\n');
console.log('indexed', files.length);
