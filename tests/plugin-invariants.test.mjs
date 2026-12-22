/**
 * @fileoverview Wave 4A verification tests covering:
 *  - Static invariant gate (`scripts/check-invariants.mjs`) — positive & negative detection
 *  - Zero-dependency ZIP release packager (`scripts/package-release.mjs`) + `agy plugin validate --strict`
 *  - Cross-platform installer & uninstaller (`scripts/install.mjs`, `src/cli/commands.mjs`, `install.sh`)
 *    across isolated temporary HOME lifecycles (`install -> doctor -> uninstall`).
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runInvariantChecks } from '../scripts/check-invariants.mjs';
import { install, runInstallCli, uninstall } from '../scripts/install.mjs';
import { buildZipBuffer, collectReleaseFiles, packageRelease } from '../scripts/package-release.mjs';
import { runCli } from '../src/cli/commands.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanDir(dirPath) {
  if (!dirPath) return;
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function createMockIo() {
  let out = '';
  let err = '';
  return {
    stdout: {
      write(chunk) {
        out += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk) {
        err += String(chunk);
        return true;
      },
    },
    getStdout: () => out,
    getStderr: () => err,
  };
}

/**
 * Parses Central Directory headers from a ZIP Buffer to verify structure,
 * entry names, count, EOCD, and Unix file mode bits without external tools.
 * @param {Buffer} zipBuf
 */
function inspectZipStructure(zipBuf) {
  assert.ok(zipBuf.length >= 22, 'ZIP buffer too small');
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50, 'Missing Local File Header signature');

  // Locate End of Central Directory (no archive comment -> last 22 bytes)
  const eocdOffset = zipBuf.length - 22;
  assert.equal(zipBuf.readUInt32LE(eocdOffset), 0x06054b50, 'Missing EOCD signature');
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  assert.equal(cdOffset + cdSize, eocdOffset, 'Central directory bounds do not match EOCD');

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, `Missing CD signature at entry ${i}`);
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compressedSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompressedSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const externalAttrs = zipBuf.readUInt32LE(ptr + 38);
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    const unixMode = (externalAttrs >>> 16) & 0o777;
    entries.push({ name, method, compressedSize, uncompressedSize, unixMode });
    ptr += 46 + nameLen + extraLen + commentLen;
  }

  assert.equal(ptr, eocdOffset, 'Central directory cursor did not finish cleanly at EOCD');
  return { totalEntries, entries };
}

// ===========================================================================
// 1. Static Invariant Gate (scripts/check-invariants.mjs)
// ===========================================================================

describe('scripts/check-invariants.mjs', () => {
  it('passes 100% of all 6 static invariants on the live agy-ctx repository', () => {
    const report = runInvariantChecks(REPO_ROOT);

    assert.equal(
      report.ok,
      true,
      `Invariant gate failed:\n${JSON.stringify(report.checks.filter((c) => c.status !== 'pass'), null, 2)}`,
    );
    assert.equal(report.summary.fail, 0);
    assert.equal(report.summary.pass, 6);
    assert.equal(report.summary.total, 6);

    const ids = report.checks.map((c) => c.id);
    assert.deepEqual(ids, [
      'zero-runtime-deps',
      'no-third-party-imports',
      'no-circular-imports',
      'manifest-and-components',
      'privacy-and-security',
      'syntax-check',
    ]);
  });

  it('catches third-party imports, circular imports, enabled hooks, leaks, and unsafe frontend sinks in synthetic repo', () => {
    const badRoot = makeTempDir('agy-ctx-bad-invariants-');
    try {
      fs.mkdirSync(path.join(badRoot, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(badRoot, 'src'), { recursive: true });
      fs.mkdirSync(path.join(badRoot, 'sidecars', 'monitor', 'public'), { recursive: true });
      fs.mkdirSync(path.join(badRoot, 'skills', 'demo-skill'), { recursive: true });

      fs.writeFileSync(
        path.join(badRoot, 'package.json'),
        JSON.stringify({
          name: 'bad-pkg',
          version: '1.0.0',
          type: 'module',
          engines: { node: '>=18.0.0' },
          dependencies: { lodash: '^4.0.0' },
          bin: { 'agy-ctx': './bin/agy-ctx.mjs' },
        }),
      );
      fs.writeFileSync(path.join(badRoot, 'bin', 'agy-ctx.mjs'), '#!/usr/bin/env node\nimport x from "chalk";\nconsole.log(x);\n');
      fs.chmodSync(path.join(badRoot, 'bin', 'agy-ctx.mjs'), 0o755);

      // Circular import a <-> b
      fs.writeFileSync(path.join(badRoot, 'src', 'a.mjs'), "import './b.mjs';\n");
      fs.writeFileSync(path.join(badRoot, 'src', 'b.mjs'), "import './a.mjs';\n");

      // Manifest + enabled hook + stray AGENTS.md + mismatched skill name
      fs.writeFileSync(path.join(badRoot, 'plugin.json'), JSON.stringify({ name: 'bad', version: '1.0.0', description: 'bad', logo: 'missing.svg' }));
      fs.writeFileSync(path.join(badRoot, 'hooks.json'), JSON.stringify({ badHook: { enabled: true } }));
      fs.writeFileSync(path.join(badRoot, 'AGENTS.md'), '# stray\n');
      fs.writeFileSync(path.join(badRoot, 'sidecars', 'monitor', 'sidecar.json'), JSON.stringify({ ui_config: { views: [] } }));
      fs.writeFileSync(path.join(badRoot, 'sidecars', 'monitor', 'server.mjs'), 'export {};\n');
      fs.writeFileSync(path.join(badRoot, 'sidecars', 'monitor', 'public', 'index.html'), '<!doctype html>\n');
      fs.writeFileSync(path.join(badRoot, 'sidecars', 'monitor', 'public', 'styles.css'), 'body{}\n');

      // Construct leak & sink fixtures dynamically so this test file itself stays 100% leak-free
      const badSink = 'inner' + 'HTML';
      const badUrl = 'https' + '://cdn.example.invalid/lib.js';
      fs.writeFileSync(
        path.join(badRoot, 'sidecars', 'monitor', 'public', 'app.js'),
        `const el = document.body; el.${badSink} = "${badUrl}";\n`,
      );

      const badHome = '/' + 'home' + '/synthperson/work';
      const badEmail = 'synth' + '@' + 'gmail.com';
      const badToken = 'ya29' + '.syntheticTokenPayload123456';
      fs.writeFileSync(
        path.join(badRoot, 'src', 'leak.mjs'),
        `export const info = "${badHome} ${badEmail} ${badToken}";\n`,
      );

      fs.writeFileSync(
        path.join(badRoot, 'skills', 'demo-skill', 'SKILL.md'),
        '---\nname: wrong-name\ndescription: demo\n---\nBody\n',
      );

      const report = runInvariantChecks(badRoot, { skipSyntaxCheck: true });
      assert.equal(report.ok, false);
      assert.equal(report.summary.fail, 5);

      const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
      assert.equal(byId['zero-runtime-deps'].status, 'fail');
      assert.equal(byId['no-third-party-imports'].status, 'fail');
      assert.equal(byId['no-circular-imports'].status, 'fail');
      assert.equal(byId['manifest-and-components'].status, 'fail');
      assert.equal(byId['privacy-and-security'].status, 'fail');
      assert.ok(byId['privacy-and-security'].violations.length >= 5);
    } finally {
      cleanDir(badRoot);
    }
  });
});

// ===========================================================================
// 2. Zero-Dependency Release ZIP Packager (scripts/package-release.mjs)
// ===========================================================================

describe('scripts/package-release.mjs', () => {
  let tmpOutDir;

  before(() => {
    tmpOutDir = makeTempDir('agy-ctx-pkg-test-');
  });

  after(() => {
    cleanDir(tmpOutDir);
  });

  it('builds valid ZIP buffers with CRC-32, deflate/store, Unix permissions, and path safety', () => {
    const buf = buildZipBuffer([
      { name: 'hello.txt', data: 'hello world '.repeat(20), mode: 0o644 },
      { name: 'bin/run.sh', data: '#!/bin/sh\necho hi\n', mode: 0o755 },
      { name: 'empty.txt', data: Buffer.alloc(0), mode: 0o644 },
    ]);

    const parsed = inspectZipStructure(buf);
    assert.equal(parsed.totalEntries, 3);
    const byName = Object.fromEntries(parsed.entries.map((e) => [e.name, e]));
    assert.equal(byName['hello.txt'].method, 8, 'compressible text should use DEFLATE (8)');
    assert.equal(byName['bin/run.sh'].unixMode, 0o755);
    assert.equal(byName['empty.txt'].method, 0, 'empty file should use STORE (0)');

    assert.throws(() => buildZipBuffer([{ name: '../escape.txt', data: 'x' }]), /Unsafe ZIP/);
    assert.throws(
      () =>
        buildZipBuffer([
          { name: 'dup.txt', data: 'a' },
          { name: 'dup.txt', data: 'b' },
        ]),
      /Duplicate ZIP/,
    );
  });

  it('collects only curated release files and supports dry-run without writing artifacts', () => {
    const files = collectReleaseFiles(REPO_ROOT);
    const names = files.map((f) => f.name);

    assert.ok(names.includes('plugin.json'));
    assert.ok(names.includes('hooks.json'));
    assert.ok(names.includes('package.json'));
    assert.ok(names.includes('bin/agy-ctx.mjs'));
    assert.ok(names.includes('scripts/install.mjs'));
    assert.ok(names.includes('sidecars/monitor/sidecar.json'));
    assert.ok(names.includes('sidecars/monitor/server.mjs'));
    assert.ok(names.includes('skills/agy-ctx-inspect/SKILL.md'));
    assert.ok(names.includes('skills/agy-ctx-setup/SKILL.md'));

    // Strictly excluded paths
    assert.ok(!names.some((n) => n.startsWith('tests/')));
    assert.ok(!names.some((n) => n.startsWith('.git')));
    assert.ok(!names.some((n) => n.startsWith('dist/')));
    assert.ok(!names.includes('scripts/package-release.mjs'));
    assert.ok(!names.includes('scripts/check-invariants.mjs'));

    const dryOutDir = path.join(tmpOutDir, 'dry-run-dir');
    const dryRes = packageRelease({ repoRoot: REPO_ROOT, outDir: dryOutDir, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.match(dryRes.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(dryOutDir), false, 'dry-run must not create outDir');
  });

  it('writes valid ZIP + matching SHA-256 and passes `agy plugin validate --strict` if agy is installed', () => {
    const res = packageRelease({ repoRoot: REPO_ROOT, outDir: tmpOutDir });

    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.ok(fs.existsSync(res.zipPath), 'ZIP file must be written');
    assert.ok(fs.existsSync(res.sha256Path), '.sha256 file must be written');

    const zipBuf = fs.readFileSync(res.zipPath);
    assert.equal(zipBuf.length, res.bytes);

    const actualSha = createHash('sha256').update(zipBuf).digest('hex');
    assert.equal(actualSha, res.sha256);

    const shaFile = fs.readFileSync(res.sha256Path, 'utf8');
    assert.equal(shaFile, `${res.sha256}  ${path.basename(res.zipPath)}\n`);

    const parsed = inspectZipStructure(zipBuf);
    assert.equal(parsed.totalEntries, res.fileCount);
    const byName = Object.fromEntries(parsed.entries.map((e) => [e.name, e]));
    assert.equal(byName['bin/agy-ctx.mjs'].unixMode, 0o755);
    assert.equal(byName['install.sh'].unixMode, 0o755);

    // Empirically validate the produced ZIP with `agy plugin validate --strict` when available
    const agyProbe = spawnSync('agy', ['--version'], { encoding: 'utf8' });
    if (agyProbe.status === 0) {
      const val = spawnSync('agy', ['plugin', 'validate', '--strict', '--json', res.zipPath], {
        encoding: 'utf8',
      });
      assert.equal(
        val.status,
        0,
        `agy plugin validate --strict failed on ZIP:\nstdout: ${val.stdout}\nstderr: ${val.stderr}`,
      );
      const report = JSON.parse(val.stdout);
      assert.equal(report.name, 'agy-ctx');
      assert.deepEqual(report.findings, []);
    }
  });
});

// ===========================================================================
// 3. Installer -> Doctor -> Uninstaller Isolated HOME Lifecycle
// ===========================================================================

describe('scripts/install.mjs isolated HOME lifecycle', () => {
  let tmpBase;
  const okAgyRunner = async (_cmd, args) => {
    if (args[0] === '--version') {
      return { exitCode: 0, stdout: 'agy 1.5.32\n', stderr: '', error: null };
    }
    return { exitCode: 1, stdout: '', stderr: '', error: 'unsupported' };
  };

  before(() => {
    tmpBase = makeTempDir('agy-ctx-install-test-');
  });

  after(() => {
    cleanDir(tmpBase);
  });

  it('Case 1 (Fresh empty HOME): install -> doctor passes statusline-config -> uninstall cleans completely', async () => {
    const freshHome = path.join(tmpBase, 'fresh-home');
    fs.mkdirSync(freshHome, { recursive: true });

    const instRes = install({ homeDir: freshHome, repoRoot: REPO_ROOT });
    assert.equal(instRes.ok, true);
    assert.equal(instRes.plugin.changed, true);
    assert.equal(instRes.statusline.changed, true);
    assert.equal(instRes.statusline.backupCreated, false);

    const pluginDest = path.join(freshHome, '.gemini', 'config', 'plugins', 'agy-ctx');
    const settingsPath = path.join(freshHome, '.gemini', 'antigravity-cli', 'settings.json');
    const markerPath = path.join(freshHome, '.gemini', 'antigravity-cli', '.agy-ctx-install.json');

    assert.ok(fs.existsSync(path.join(pluginDest, 'plugin.json')));
    assert.ok(fs.existsSync(settingsPath));
    assert.ok(fs.existsSync(markerPath));

    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(settings.statusLine.type, 'command');
    assert.equal(settings.statusLine.enabled, true);
    assert.equal(settings.statusLine.padding, 0);
    assert.equal(settings.statusLine.stack_with_default, false);
    assert.ok(settings.statusLine.command.includes('statusline'));
    assert.ok(settings.statusLine.command.includes('--style pills --lines auto'));

    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(marker.createdSettingsFile, true);
    assert.equal(marker.hadPreviousStatusLine, false);
    assert.equal(marker.previousStatusLine, null);

    // Doctor must pass statusline-config on the installed HOME
    const doctorReport = await runDoctor({
      homeDir: freshHome,
      projectRoot: REPO_ROOT,
      runner: okAgyRunner,
    });
    assert.equal(doctorReport.ok, true);
    const slCheck = doctorReport.checks.find((c) => c.id === 'statusline-config');
    assert.equal(slCheck.status, 'pass');

    // Create an empty cache dir to verify uninstall cleans it up
    const cacheDir = path.join(freshHome, '.gemini', 'antigravity-cli', '.agy-ctx-cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    const uninstRes = uninstall({ homeDir: freshHome });
    assert.equal(uninstRes.ok, true);
    assert.equal(uninstRes.plugin.removed, true);
    assert.equal(uninstRes.statusline.removedSettingsFile, true);
    assert.equal(uninstRes.markerRemoved, true);
    assert.equal(uninstRes.cacheCleaned, true);
    assert.equal(uninstRes.alreadyUninstalled, false);

    assert.equal(fs.existsSync(pluginDest), false);
    assert.equal(fs.existsSync(settingsPath), false);
    assert.equal(fs.existsSync(markerPath), false);
    assert.equal(fs.existsSync(cacheDir), false);

    // Second uninstall must be strictly idempotent with zero error
    const repeatUninst = uninstall({ homeDir: freshHome });
    assert.equal(repeatUninst.ok, true);
    assert.equal(repeatUninst.alreadyUninstalled, true);
  });

  it('Case 2 (Pre-existing HOME with custom settings.json): preserves keys, backs up once, and restores previous statusLine', async () => {
    const customHome = path.join(tmpBase, 'custom-home');
    const cliDir = path.join(customHome, '.gemini', 'antigravity-cli');
    const settingsPath = path.join(cliDir, 'settings.json');
    const backupPath = path.join(cliDir, 'settings.json.agy-ctx.bak');
    fs.mkdirSync(cliDir, { recursive: true });

    const originalSettings = {
      theme: 'dark',
      statusLine: { type: 'command', command: 'old-cmd' },
    };
    const originalRaw = `${JSON.stringify(originalSettings, null, 2)}\n`;
    fs.writeFileSync(settingsPath, originalRaw, 'utf8');

    // 1st install
    const first = install({
      homeDir: customHome,
      repoRoot: REPO_ROOT,
      style: 'classic',
      lines: '2',
      ascii: true,
    });
    assert.equal(first.ok, true);
    assert.equal(first.statusline.backupCreated, true);
    assert.equal(fs.readFileSync(backupPath, 'utf8'), originalRaw);

    const afterFirst = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterFirst.theme, 'dark');
    assert.ok(afterFirst.statusLine.command.includes('--style classic --lines 2 --ascii'));

    // 2nd repeated install MUST NOT clobber original pre-install backup or original previousStatusLine
    const second = install({
      homeDir: customHome,
      repoRoot: REPO_ROOT,
      style: 'lines',
      lines: '1',
    });
    assert.equal(second.ok, true);
    assert.equal(second.statusline.backupCreated, false);
    assert.equal(fs.readFileSync(backupPath, 'utf8'), originalRaw);

    const afterSecond = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(afterSecond.theme, 'dark');
    assert.ok(afterSecond.statusLine.command.includes('--style lines --lines 1'));
    assert.equal(afterSecond.statusLine.command.includes('--ascii'), false);

    // Doctor check
    const doctorReport = await runDoctor({
      homeDir: customHome,
      projectRoot: REPO_ROOT,
      runner: okAgyRunner,
    });
    assert.equal(doctorReport.ok, true);
    assert.equal(doctorReport.checks.find((c) => c.id === 'statusline-config').status, 'pass');

    // Uninstall restores original statusLine and preserves theme: "dark"
    const uninst = uninstall({ homeDir: customHome });
    assert.equal(uninst.ok, true);
    assert.equal(uninst.statusline.restoredPrevious, true);
    assert.equal(uninst.statusline.removedSettingsFile, false);
    assert.equal(uninst.backupRemoved, true);

    assert.equal(fs.existsSync(backupPath), false);
    const restored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(restored, originalSettings);
  });

  it('Case 3: supports --dry-run, --copy, --no-statusline, CLI routing via commands.mjs, and install.sh', async () => {
    // 3a. --dry-run creates zero files
    const dryHome = path.join(tmpBase, 'dry-home');
    fs.mkdirSync(dryHome, { recursive: true });
    const dryRes = install({ homeDir: dryHome, repoRoot: REPO_ROOT, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(path.join(dryHome, '.gemini')), false);

    // 3b. --copy + --no-statusline creates real copied dir without settings.json
    const copyHome = path.join(tmpBase, 'copy-home');
    fs.mkdirSync(copyHome, { recursive: true });
    const copyRes = install({
      homeDir: copyHome,
      repoRoot: REPO_ROOT,
      copy: true,
      noStatusline: true,
    });
    assert.equal(copyRes.ok, true);
    assert.equal(copyRes.plugin.method, 'copy');
    assert.equal(copyRes.statusline.requested, false);

    const copiedDest = path.join(copyHome, '.gemini', 'config', 'plugins', 'agy-ctx');
    assert.equal(fs.lstatSync(copiedDest).isSymbolicLink(), false);
    assert.ok(fs.existsSync(path.join(copiedDest, 'plugin.json')));
    assert.equal(fs.existsSync(path.join(copyHome, '.gemini', 'antigravity-cli', 'settings.json')), false);

    // 3c. CLI routing through src/cli/commands.mjs (`agy-ctx install` / `agy-ctx uninstall`)
    const cliHome = path.join(tmpBase, 'cli-home');
    fs.mkdirSync(cliHome, { recursive: true });
    const ioInst = createMockIo();
    const instCode = await runCli(['install', '--home', cliHome, '--json'], ioInst);
    assert.equal(instCode, 0, ioInst.getStderr());
    const instPayload = JSON.parse(ioInst.getStdout());
    assert.equal(instPayload.ok, true);
    assert.equal(instPayload.action, 'install');
    assert.ok(fs.existsSync(path.join(cliHome, '.gemini', 'antigravity-cli', 'settings.json')));

    const ioUninst = createMockIo();
    const uninstCode = await runCli(['uninstall', '--home', cliHome, '--json'], ioUninst);
    assert.equal(uninstCode, 0, ioUninst.getStderr());
    const uninstPayload = JSON.parse(ioUninst.getStdout());
    assert.equal(uninstPayload.ok, true);
    assert.equal(uninstPayload.action, 'uninstall');
    assert.equal(fs.existsSync(path.join(cliHome, '.gemini', 'antigravity-cli', 'settings.json')), false);

    // 3d. Direct runInstallCli(argv, io) validation & error codes
    const ioBad = createMockIo();
    assert.equal(await runInstallCli(['install', '--style', 'invalid-style'], ioBad), 2);

    // 3e. POSIX install.sh end-to-end under isolated HOME
    if (process.platform !== 'win32') {
      const shHome = path.join(tmpBase, 'sh-home');
      fs.mkdirSync(shHome, { recursive: true });
      const shEnv = { ...process.env, HOME: shHome };

      const shInstall = spawnSync(
        path.join(REPO_ROOT, 'install.sh'),
        ['--style', 'pills', '--lines', 'auto', '--json'],
        { env: shEnv, encoding: 'utf8' },
      );
      assert.equal(shInstall.status, 0, `install.sh failed: ${shInstall.stderr}`);
      assert.equal(JSON.parse(shInstall.stdout).ok, true);

      const shUninstall = spawnSync(
        path.join(REPO_ROOT, 'install.sh'),
        ['--uninstall', '--json'],
        { env: shEnv, encoding: 'utf8' },
      );
      assert.equal(shUninstall.status, 0, `install.sh --uninstall failed: ${shUninstall.stderr}`);
      assert.equal(JSON.parse(shUninstall.stdout).ok, true);
    }
  });
});
