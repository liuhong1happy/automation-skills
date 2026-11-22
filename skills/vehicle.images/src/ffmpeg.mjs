// ffmpeg / 字体探测。单独成模块，保证 src/skill.mjs 只导出 id/version/execute
// （市场 skill 契约要求入口模块不要暴露其它导出）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { InputError } from './params.mjs';

const FONT_CANDIDATES = [
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/Library/Fonts/Arial Unicode.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/System/Library/Fonts/PingFang.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
];

export function isExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * imageio-ffmpeg 在常见 venv 里的二进制路径（存在才返回）。
 * 不写死业务目录：只看当前激活的 venv、conda 环境与用户/项目级 .venv。
 */
export function imageioFfmpegCandidates(home = os.homedir()) {
  // 只接受显式激活的虚拟环境、conda 环境与用户级 venv。
  // 不再探测 ./（cwd）下的 .venv：runner 的 cwd 可能是任务目录，执行其中的二进制
  // 等同于执行不可信输入。
  const roots = [...new Set([
    process.env.VIRTUAL_ENV,
    process.env.CONDA_PREFIX,
    path.join(home, '.venv'),
  ].filter(Boolean).map((root) => path.resolve(root)))];
  const found = [];
  for (const root of roots) {
    const libDir = path.join(root, 'lib');
    let versions = [];
    try {
      versions = fs.readdirSync(libDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('python'))
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const version of versions) {
      const binDir = path.join(libDir, version, 'site-packages', 'imageio_ffmpeg', 'binaries');
      let files = [];
      try {
        files = fs.readdirSync(binDir);
      } catch {
        continue;
      }
      for (const file of files.sort()) {
        if (!file.startsWith('ffmpeg-')) continue;
        const candidate = path.join(binDir, file);
        if (isExecutableFile(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

/** 在 PATH 上找可执行文件；跳过相对目录，返回绝对路径。 */
function resolveExecutableOnPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir === '' || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * 解析 ffmpeg。顺序：$VEHICLE_IMAGES_FFMPEG_BIN -> PATH -> python3 的 imageio-ffmpeg
 * -> 常见 venv 里的 imageio-ffmpeg 二进制。
 * ffmpeg / python3 都必须是绝对可执行路径；调用 python 时加 `-I` 隔离环境变量与
 * 当前目录，避免 cwd 里的同名模块被 import。
 * @returns {{path: string, source: string}}
 */
export function resolveFfmpeg() {
  const override = process.env.VEHICLE_IMAGES_FFMPEG_BIN;
  if (override !== undefined && override.trim() !== '') {
    const raw = override.trim();
    if (!path.isAbsolute(raw)) {
      throw new InputError(
        'ffmpeg_not_found',
        `VEHICLE_IMAGES_FFMPEG_BIN must be an absolute path: ${raw}`,
      );
    }
    const candidate = path.normalize(raw);
    if (!isExecutableFile(candidate)) {
      throw new InputError(
        'ffmpeg_not_found',
        `VEHICLE_IMAGES_FFMPEG_BIN is not executable: ${candidate}`,
      );
    }
    return { path: candidate, source: 'env' };
  }

  const ffmpeg = resolveExecutableOnPath('ffmpeg');
  if (ffmpeg) return { path: ffmpeg, source: 'path' };

  const python = resolveExecutableOnPath('python3');
  if (python) {
    try {
      const result = spawnSync(
        python,
        ['-I', '-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
        { encoding: 'utf8', timeout: 8000 },
      );
      const candidate = String(result.stdout || '').trim().split('\n').pop();
      if (result.status === 0 && candidate && path.isAbsolute(candidate) && isExecutableFile(candidate)) {
        return { path: candidate, source: 'imageio-ffmpeg' };
      }
    } catch {
      // python3 存在但没有 imageio-ffmpeg，继续找 venv。
    }
  }

  const venvCandidate = imageioFfmpegCandidates()[0];
  if (venvCandidate) return { path: venvCandidate, source: 'imageio-ffmpeg-venv' };

  throw new InputError(
    'ffmpeg_not_found',
    'ffmpeg not found: install it (brew install ffmpeg), set VEHICLE_IMAGES_FFMPEG_BIN, '
      + 'or install imageio-ffmpeg (python3 -m pip install imageio-ffmpeg)',
  );
}

/** 找一个能渲染中文/西里尔的字体；找不到返回 null（水印会显式失败，不静默出无水印图）。 */
export function findFont() {
  for (const candidate of FONT_CANDIDATES) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 继续找下一个。
    }
  }
  return null;
}
