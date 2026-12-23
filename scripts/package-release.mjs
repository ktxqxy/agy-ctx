#!/usr/bin/env node
/**
 * @fileoverview Zero-dependency RFC-compatible ZIP release packager & SHA-256 writer
 * for `agy-ctx`.
 *
 * Uses ONLY Node.js built-ins (`node:zlib`, `node:crypto`, `node:fs`, `node:path`, `node:url`)
 * to construct deterministic release archives preserving Unix executable permissions (`0755`)
 * and standard `sha256sum`-compatible checksum files.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(THIS_DIR, '..');

const REQUIRED_ROOT_FILES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'package.json',
]);

const OPTIONAL_ROOT_FILES = Object.freeze([
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'llms.txt',
  'install.sh',
  'install.ps1',
]);

const CURATED_DIRS = Object.freeze([
  { name: 'assets', required: true },
  { name: 'bin', required: true },
  { name: 'src', required: true },
  { name: 'sidecars', required: true },
  { name: 'skills', required: true },
  { name: 'docs', required: false },
]);

const CURATED_EXTRA_FILES = Object.freeze([
  'scripts/install.mjs',
]);

const EXCLUDED_DIRS = new Set([
  '.git',
  '.github',
  'tests',
  'dist',
  'node_modules',
  'coverage',
  'tmp',
  '.agy-ctx-cache',
]);

const EXCLUDED_FILENAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'AGENTS.md',
  'GEMINI.md',
]);

const EXECUTABLE_PATHS = new Set([
  'bin/agy-ctx.mjs',
  'install.sh',
  'scripts/install.mjs',
  'src/hooks/shortcut-hook.mjs',
  'src/hooks/governor-stop-hook.mjs',
  'src/mcp/agy-ctx-mcp.mjs',
]);

/**
 * Precomputed IEEE 802.3 CRC-32 lookup table.
 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes unsigned 32-bit IEEE CRC-32 checksum over a Buffer or Uint8Array.
 * @param {Buffer | Uint8Array} buf
 * @returns {number}
 */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Converts a Date (or timestamp ms) into MS-DOS packed time and date 16-bit integers.
 * Clamps years into valid DOS range `1980..2107`.
 * @param {Date | number | undefined} input
 * @returns {{ dosTime: number, dosDate: number }}
 */
function toDosDateTime(input) {
  const d = input instanceof Date ? input : typeof input === 'number' ? new Date(input) : new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const minutes = d.getUTCMinutes();
  const seconds = Math.floor(d.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Normalizes and validates an archive entry path to clean POSIX relative format.
 * @param {string} rawName
 * @returns {string}
 */
function normalizeZipEntryName(rawName) {
  const normalized = String(rawName).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.endsWith('/')) {
    throw new Error(`Invalid ZIP file entry name: "${rawName}"`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe ZIP file entry path: "${rawName}"`);
  }
  return normalized;
}

/**
 * Builds a standard RFC-compatible ZIP archive `Buffer` from file entries using only
 * Node.js built-ins (`node:zlib` `deflateRawSync`).
 *
 * Preserves Unix regular file mode bits (`0o755` / `0o644`) in Central Directory
 * external attributes and sets the UTF-8 filename flag (`0x0800`).
 *
 * @param {Array<{
 *   name: string,
 *   data: Buffer | Uint8Array | string,
 *   mode?: number,
 *   mtime?: Date | number,
 * }>} entries
 * @returns {Buffer}
 */
export function buildZipBuffer(entries) {
  if (!Array.isArray(entries)) {
    throw new Error('buildZipBuffer expects an array of file entries.');
  }

  const localParts = [];
  const centralParts = [];
  const seenNames = new Set();
  let offset = 0;

  for (const entry of entries) {
    const name = normalizeZipEntryName(entry.name);
    if (seenNames.has(name)) {
      throw new Error(`Duplicate ZIP entry name: "${name}"`);
    }
    seenNames.add(name);

    const rawData = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data instanceof Uint8Array
        ? Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength)
        : Buffer.from(String(entry.data ?? ''), 'utf8');

    const nameBuf = Buffer.from(name, 'utf8');
    const checksum = crc32(rawData);
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);

    let method = 0; // STORE
    let payload = rawData;
    if (rawData.length > 0) {
      const deflated = deflateRawSync(rawData, { level: 9 });
      if (deflated.length < rawData.length) {
        method = 8; // DEFLATE
        payload = deflated;
      }
    }

    const modeBits = typeof entry.mode === 'number' ? entry.mode & 0o777 : 0o644;
    const unixAttrs = ((0o100000 | modeBits) << 16) >>> 0;
    const flags = 0x0800; // UTF-8 filename encoding
    const versionMadeBy = (3 << 8) | 20; // Unix (3), spec 2.0 (20)
    const versionNeeded = 20; // 2.0 (DEFLATE support)

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Signature
    localHeader.writeUInt16LE(versionNeeded, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length >>> 0, 18);
    localHeader.writeUInt32LE(rawData.length >>> 0, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Signature
    centralHeader.writeUInt16LE(versionMadeBy, 4);
    centralHeader.writeUInt16LE(versionNeeded, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length >>> 0, 20);
    centralHeader.writeUInt32LE(rawData.length >>> 0, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal file attributes
    centralHeader.writeUInt32LE(unixAttrs, 38); // external file attributes (Unix mode)
    centralHeader.writeUInt32LE(offset >>> 0, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralDirectory.length >>> 0, 12); // size of central directory
  eocd.writeUInt32LE(offset >>> 0, 16); // offset of start of central directory
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

/**
 * Resolves Unix file permission mode for a curated release file.
 * @param {string} relPosixPath
 * @param {fs.Stats} stat
 * @returns {number}
 */
function resolveArchiveMode(relPosixPath, stat) {
  if (EXECUTABLE_PATHS.has(relPosixPath)) {
    return 0o755;
  }
  if (process.platform !== 'win32' && (stat.mode & 0o111) !== 0) {
    return 0o755;
  }
  return 0o644;
}

/**
 * Collects the curated list of release plugin files from `repoRoot`, sorted
 * lexicographically by POSIX relative path.
 *
 * Strictly excludes `.git`, `tests`, `dist`, `node_modules`, `.github`, `*.zip`,
 * `.DS_Store`, `AGENTS.md`, `GEMINI.md`, and build/gate scripts.
 *
 * @param {string} [repoRoot=DEFAULT_REPO_ROOT]
 * @returns {Array<{ name: string, absPath: string, size: number, mode: number, mtime: Date }>}
 */
export function collectReleaseFiles(repoRoot = DEFAULT_REPO_ROOT) {
  const resolvedRoot = path.resolve(repoRoot);
  const files = [];
  const seen = new Set();

  const addFile = (relPosixPath, { required = false } = {}) => {
    const absPath = path.join(resolvedRoot, ...relPosixPath.split('/'));
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      if (required) {
        throw new Error(`Required release file missing: ${relPosixPath}`);
      }
      return;
    }
    if (!stat.isFile()) {
      if (required) {
        throw new Error(`Required release path is not a file: ${relPosixPath}`);
      }
      return;
    }
    if (seen.has(relPosixPath)) return;
    seen.add(relPosixPath);
    files.push({
      name: relPosixPath,
      absPath,
      size: stat.size,
      mode: resolveArchiveMode(relPosixPath, stat),
      mtime: stat.mtime,
    });
  };

  for (const rel of REQUIRED_ROOT_FILES) {
    addFile(rel, { required: true });
  }
  for (const rel of OPTIONAL_ROOT_FILES) {
    addFile(rel, { required: false });
  }
  for (const rel of CURATED_EXTRA_FILES) {
    addFile(rel, { required: false });
  }

  const walkDir = (relDir) => {
    const absDir = path.join(resolvedRoot, ...relDir.split('/'));
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        walkDir(`${relDir}/${entry.name}`);
      } else if (entry.isFile()) {
        if (EXCLUDED_FILENAMES.has(entry.name)) continue;
        if (entry.name.endsWith('.zip') || entry.name.endsWith('.bak')) continue;
        addFile(`${relDir}/${entry.name}`);
      }
    }
  };

  for (const dirSpec of CURATED_DIRS) {
    const absDir = path.join(resolvedRoot, dirSpec.name);
    let stat;
    try {
      stat = fs.statSync(absDir);
    } catch {
      if (dirSpec.required) {
        throw new Error(`Required release directory missing: ${dirSpec.name}`);
      }
      continue;
    }
    if (stat.isDirectory()) {
      walkDir(dirSpec.name);
    } else if (dirSpec.required) {
      throw new Error(`Required release path is not a directory: ${dirSpec.name}`);
    }
  }

  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return files;
}

/**
 * Reads package version from `package.json` (falling back to `plugin.json`).
 * @param {string} repoRoot
 * @returns {string}
 */
function readReleaseVersion(repoRoot) {
  for (const file of ['package.json', 'plugin.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, file), 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next file
    }
  }
  return '1.0.0';
}

/**
 * Packages the curated `agy-ctx` release ZIP archive and matching `.sha256` checksum file.
 *
 * @param {{
 *   repoRoot?: string,
 *   outDir?: string,
 *   out?: string,
 *   prefix?: string,
 *   dryRun?: boolean,
 * }} [options]
 * @returns {{
 *   ok: true,
 *   version: string,
 *   zipPath: string,
 *   sha256Path: string,
 *   sha256: string,
 *   bytes: number,
 *   fileCount: number,
 *   files: string[],
 *   dryRun: boolean,
 * }}
 */
export function packageRelease(options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const repoRoot = safeOpts.repoRoot ? path.resolve(safeOpts.repoRoot) : DEFAULT_REPO_ROOT;
  const version = readReleaseVersion(repoRoot);
  const dryRun = Boolean(safeOpts.dryRun);
  const prefix =
    typeof safeOpts.prefix === 'string' && safeOpts.prefix.trim()
      ? `${safeOpts.prefix.trim().replace(/^\/+|\/+$/g, '')}/`
      : '';

  const collected = collectReleaseFiles(repoRoot);
  const zipEntries = collected.map((f) => ({
    name: `${prefix}${f.name}`,
    data: fs.readFileSync(f.absPath),
    mode: f.mode,
    mtime: f.mtime,
  }));

  const zipBuffer = buildZipBuffer(zipEntries);
  const sha256 = createHash('sha256').update(zipBuffer).digest('hex');

  const zipPath =
    typeof safeOpts.out === 'string' && safeOpts.out.trim()
      ? path.resolve(safeOpts.out.trim())
      : path.join(
          safeOpts.outDir ? path.resolve(safeOpts.outDir) : path.join(repoRoot, 'dist'),
          `agy-ctx-v${version}.zip`,
        );
  const sha256Path = `${zipPath}.sha256`;

  if (!dryRun) {
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fs.writeFileSync(zipPath, zipBuffer);
    fs.writeFileSync(sha256Path, `${sha256}  ${path.basename(zipPath)}\n`, 'utf8');
  }

  return {
    ok: true,
    version,
    zipPath,
    sha256Path,
    sha256,
    bytes: zipBuffer.length,
    fileCount: zipEntries.length,
    files: zipEntries.map((e) => e.name),
    dryRun,
  };
}

function parseCliArgv(argv) {
  const opts = {
    outDir: undefined,
    out: undefined,
    prefix: '',
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '-h' || token === '--help') {
      opts.help = true;
    } else if (token === '--dry-run') {
      opts.dryRun = true;
    } else if (token === '--json') {
      opts.json = true;
    } else if (token === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (token.startsWith('--out-dir=')) {
      opts.outDir = token.slice('--out-dir='.length);
    } else if (token === '--out' && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (token.startsWith('--out=')) {
      opts.out = token.slice('--out='.length);
    } else if (token === '--prefix' && argv[i + 1]) {
      opts.prefix = argv[++i];
    } else if (token.startsWith('--prefix=')) {
      opts.prefix = token.slice('--prefix='.length);
    } else {
      throw new Error(`Unknown option: "${token}"`);
    }
  }
  return opts;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isDirectExecution()) {
  try {
    const cliOpts = parseCliArgv(process.argv.slice(2));
    if (cliOpts.help) {
      process.stdout.write(
        [
          'agy-ctx Zero-Dependency Release ZIP Packager',
          '',
          'Usage: node scripts/package-release.mjs [options]',
          '',
          'Options:',
          '  --out-dir <dir>   Output directory (default: dist/)',
          '  --out <zipPath>   Explicit output ZIP file path',
          '  --dry-run         Build archive in memory without writing files',
          '  --json            Emit structured JSON report',
          '  -h, --help        Show help',
          '',
        ].join('\n'),
      );
    } else {
      const result = packageRelease(cliOpts);
      if (cliOpts.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const tag = result.dryRun ? '[DRY-RUN] ' : '';
        process.stdout.write(
          `${tag}Packaged agy-ctx v${result.version}: ${result.fileCount} files, ${result.bytes} bytes\n` +
            `  ZIP:    ${result.zipPath}\n` +
            `  SHA256: ${result.sha256}\n`,
        );
      }
    }
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
