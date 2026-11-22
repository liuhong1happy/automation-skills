// lead.export 的纯逻辑层：固定表头、CSV 编码、产物目录写入。
//
// 设计要点：
//   - 表头固定且有序，不随输入变化，方便下游按列名导入；
//   - CSV 固定 UTF-8（可选 BOM），使用 CRLF，按 RFC 4180 转义引号/逗号/换行；
//   - XLSX 只有在运行环境真的能加载到 XLSX 库时才写；否则明确 fallback 成 CSV，
//     并在 note 里说明，不产出坏文件、不假装成功；
//   - 只写 runner 注入的 artifactDir，文件名取 basename，拒绝目录穿越。

import fs from 'node:fs/promises';
import path from 'node:path';

export const SKILL_ID = 'lead.export';
export const MAX_ROWS = 100000;

export const FIXED_COLUMNS = Object.freeze([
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

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'InputError';
    this.code = code;
  }
}

function invalid(message) {
  return new InputError('invalid_params', message);
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function pick(obj, keys) {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function nested(value, keys) {
  if (value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return pick(value, keys);
  }
  return value;
}

/** 只在 value 是对象时取字段；字符串（如 "0812..."）不当作 e164。 */
function nestedObjectField(value, keys) {
  if (value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return pick(value, keys);
  }
  return undefined;
}

function stringify(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 把一条 lead（含归一化后的嵌套 phone/email/username）映射成固定列的行。 */
export function rowFromLead(lead) {
  if (lead === null || typeof lead !== 'object' || Array.isArray(lead)) {
    throw invalid('each lead must be an object');
  }

  const phone = nested(pick(lead, ['phone']), ['raw', 'number']);
  const phoneE164Raw = stringify(
    nestedObjectField(pick(lead, ['phone']), ['e164'])
      ?? pick(lead, ['phone_e164', 'phoneE164', 'e164']),
  );
  // 只导出严格 E.164；混入任意文本既可能是脏数据，也会在电子表格里变成公式。
  const phoneE164 = /^\+\d{7,15}$/.test(phoneE164Raw) ? phoneE164Raw : '';
  const email = nested(pick(lead, ['email']), ['normalized', 'email', 'raw']);
  const username = nested(pick(lead, ['username']), ['normalized', 'username', 'raw']);

  return {
    site: stringify(pick(lead, ['site', 'platform'])),
    account: stringify(pick(lead, ['account', 'accountRef', 'account_ref'])),
    source: stringify(pick(lead, ['source', 'sourceUrl', 'source_url', 'first_source_url'])),
    external_user_id: stringify(pick(lead, ['external_user_id', 'externalUserId', 'user_id', 'userId'])),
    profile_url: stringify(pick(lead, ['profile_url', 'profileUrl'])),
    display_name: stringify(pick(lead, ['display_name', 'displayName', 'name'])),
    phone: stringify(phone),
    phone_e164: stringify(phoneE164),
    email: stringify(email),
    username: stringify(username),
    kind: stringify(pick(lead, ['kind'])),
    region: stringify(pick(lead, ['region'])),
    language: stringify(pick(lead, ['language'])),
    intent_score: stringify(pick(lead, ['intent_score', 'intentScore'])),
    grade: stringify(pick(lead, ['grade'])),
    status: stringify(pick(lead, ['status'])),
    first_seen_at: stringify(pick(lead, ['first_seen_at', 'firstSeenAt'])),
    last_seen_at: stringify(pick(lead, ['last_seen_at', 'lastSeenAt'])),
    fingerprint: stringify(pick(lead, ['fingerprint'])),
    duplicate_count: stringify(
      pick(lead, ['duplicate_count', 'duplicateCount']),
    ) || '0',
  };
}

// 电子表格公式注入：以 = + - @ 制表符或回车开头的单元格，Excel/Sheets 可能当作公式。
// 统一在最前面加单引号，再按 RFC 4180 决定是否加引号。
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/** 给可能被电子表格当成公式的字符串加前导单引号。 */
export function prefixFormulaCell(value) {
  const text = stringify(value);
  return FORMULA_PREFIX_RE.test(text) ? `'${text}` : text;
}

export function escapeCsvCell(value) {
  const text = prefixFormulaCell(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * 生成 CSV 文本与字节数。
 * @param {object[]} leads
 * @param {{includeBom?: boolean, columns?: readonly string[]}} options
 */
export function buildCsv(leads, { includeBom = true, columns = FIXED_COLUMNS } = {}) {
  if (!Array.isArray(leads)) throw invalid('leads must be an array');
  if (leads.length > MAX_ROWS) throw invalid(`leads must have at most ${MAX_ROWS} rows`);

  const rows = leads.map(rowFromLead);
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((column) => escapeCsvCell(row[column])).join(','));
  }
  const text = `${includeBom ? '﻿' : ''}${lines.join('\r\n')}\r\n`;
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    rows: rows.length,
    columns: [...columns],
  };
}

function sanitizeBasename(value) {
  const base = path.basename(value).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  if (base === '' || base === '.' || base === '..') return '';
  return base;
}

/** 固定使用目标格式的扩展名；输入里的目录部分会被丢掉。 */
export function sanitizeFilename(value, extension) {
  const base = asString(value).trim() === '' ? `leads${extension}` : sanitizeBasename(value);
  const name = base === '' ? `leads${extension}` : base;
  const withoutExtension = name.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  return `${withoutExtension || 'leads'}${extension}`;
}

function asBoolean(value, fallback, name) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw invalid(`${name} must be a boolean`);
  return value;
}

export function normalizeParams(params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw invalid('params must be an object');
  }
  const { leads } = params;
  if (!Array.isArray(leads)) throw invalid('leads must be an array');
  if (leads.length > MAX_ROWS) throw invalid(`leads must have at most ${MAX_ROWS} rows`);

  const rawFormat = params.format === undefined || params.format === null
    ? 'csv'
    : String(params.format).trim().toLowerCase();
  if (rawFormat !== 'csv' && rawFormat !== 'xlsx') {
    throw invalid('format must be csv or xlsx');
  }

  if (params.filename !== undefined && params.filename !== null && typeof params.filename !== 'string') {
    throw invalid('filename must be a string');
  }

  return {
    leads,
    format: rawFormat,
    filename: asString(params.filename).trim(),
    includeBom: asBoolean(params.includeBom, true, 'includeBom'),
    artifactDir: asString(params.artifactDir).trim(),
  };
}

// 不动态 import 未声明的 npm 包：市场 skill 安装目录里没有 node_modules，静默
// import('xlsx') 既可能加载到不可控的同名模块，也会让「是否装了依赖」变成隐式行为。
// XLSX 写出必须由 runner 显式注入（ctx.sdk.xlsx / ctx.sdk.xlsxLoader），否则走 CSV。

function buildXlsxBuffer(leads, columns, xlsx) {
  if (!xlsx || typeof xlsx.write !== 'function' || !xlsx.utils?.aoa_to_sheet) {
    throw new Error('xlsx module does not expose write/aoa_to_sheet');
  }
  const aoa = [columns.slice()];
  for (const lead of leads) {
    const row = rowFromLead(lead);
    // XLSX 同样做公式注入防护：字符串单元格统一加前导单引号。
    aoa.push(columns.map((column) => prefixFormulaCell(row[column])));
  }
  const sheet = xlsx.utils.aoa_to_sheet(aoa);
  const workbook = { SheetNames: ['Leads'], Sheets: { Leads: sheet } };
  const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('xlsx writer returned an empty buffer');
  }
  return buffer;
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  // `..foo` 是目录内的合法文件名，只有 `..` 或 `../` 才是越界。
  return rel === ''
    || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function writeArtifact({ artifactDir, filename, data }) {
  if (artifactDir === '' || !path.isAbsolute(artifactDir)) {
    throw new InputError(
      'artifact_write_failed',
      'artifactDir must be an absolute path injected by the runner',
    );
  }

  let root;
  let displayRoot;
  try {
    await fs.mkdir(artifactDir, { recursive: true });
    displayRoot = path.resolve(artifactDir);
    root = await fs.realpath(displayRoot);
    const rootStat = await fs.stat(root);
    if (!rootStat.isDirectory()) throw new Error('artifactDir is not a directory');
  } catch (error) {
    throw new InputError(
      'artifact_write_failed',
      `artifactDir is not usable: ${error?.message ?? error}`,
    );
  }

  const base = path.basename(filename);
  if (
    base === ''
    || base === '.'
    || base === '..'
    || base !== filename
    || /[\\/\u0000]/.test(base)
  ) {
    throw new InputError('artifact_write_failed', `refusing to write unsafe filename: ${filename}`);
  }
  // 对外返回调用方传入的 artifactDir 路径；真正写入前用 realpath 复核父目录。
  const target = path.join(displayRoot, base);
  if (!isInside(target, displayRoot)) {
    throw new InputError('artifact_write_failed', `refusing to write outside artifactDir: ${filename}`);
  }
  try {
    const parentReal = await fs.realpath(path.dirname(target));
    if (!isInside(parentReal, root)) {
      throw new InputError('artifact_write_failed', 'artifactDir realpath escaped the injected root');
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(
      'artifact_write_failed',
      `cannot verify artifactDir: ${error?.message ?? error}`,
    );
  }

  try {
    let existing = null;
    try {
      existing = await fs.lstat(target);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (existing?.isSymbolicLink()) {
      throw new InputError('artifact_write_failed', 'refusing to write through a symlink');
    }
    if (existing) {
      if (!existing.isFile()) {
        throw new InputError('artifact_write_failed', 'artifact target is not a regular file');
      }
      await fs.unlink(target);
    }

    // 先写同目录临时文件再原子 rename：rename 不会跟随目标 symlink，最后一步
    // 只会替换目录项；即使检查后被塞入 symlink，也不会写到链接目标。
    const temp = path.join(
      displayRoot,
      `.lead-export-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`,
    );
    const handle = await fs.open(temp, 'wx', 0o600);
    let bytes;
    try {
      await handle.writeFile(data);
      await handle.sync();
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size === 0) throw new Error('written file is empty');
      bytes = stat.size;
    } finally {
      await handle.close().catch(() => {});
    }
    try {
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    return { path: target, bytes };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('artifact_write_failed', `failed to write ${target}: ${error?.message ?? error}`);
  }
}

/**
 * 导出 lead 到 artifactDir。
 * format=xlsx 但环境没有 XLSX 依赖时，明确 fallback 成 CSV 并返回 note。
 */
export async function exportLeads(params, { xlsxLoader = null } = {}) {
  const normalized = normalizeParams(params);
  const requestedFormat = normalized.format;
  let format = requestedFormat;
  let note;
  let fallback = false;

  if (requestedFormat === 'xlsx') {
    let xlsx = null;
    try {
      xlsx = await xlsxLoader();
    } catch {
      xlsx = null;
    }
    if (!xlsx) {
      format = 'csv';
      fallback = true;
      note = 'XLSX export is unavailable: no XLSX writer was injected (ctx.sdk.xlsx / xlsxLoader); wrote CSV instead.';
    } else {
      const filename = sanitizeFilename(normalized.filename, '.xlsx');
      let buffer;
      try {
        buffer = buildXlsxBuffer(normalized.leads, FIXED_COLUMNS, xlsx);
      } catch (error) {
        format = 'csv';
        fallback = true;
        note = `XLSX export failed (${error?.message ?? error}); wrote CSV instead.`;
      }
      if (format === 'xlsx') {
        const written = await writeArtifact({
          artifactDir: normalized.artifactDir,
          filename,
          data: buffer,
        });
        return {
          path: written.path,
          format: 'xlsx',
          requestedFormat,
          fallback: false,
          rows: normalized.leads.length,
          columns: [...FIXED_COLUMNS],
          bytes: written.bytes,
          encoding: 'binary',
          bom: false,
          artifactDir: normalized.artifactDir,
          filename,
        };
      }
    }
  }

  const csv = buildCsv(normalized.leads, { includeBom: normalized.includeBom });
  const filename = sanitizeFilename(normalized.filename, '.csv');
  const written = await writeArtifact({
    artifactDir: normalized.artifactDir,
    filename,
    data: csv.text,
  });

  return {
    path: written.path,
    format,
    requestedFormat,
    fallback,
    ...(note ? { note } : {}),
    rows: csv.rows,
    columns: csv.columns,
    bytes: written.bytes,
    encoding: 'utf-8',
    bom: normalized.includeBom,
    artifactDir: normalized.artifactDir,
    filename,
  };
}
