#!/usr/bin/env node
/**
 * @fileoverview Executable CLI entrypoint for `agy-ctx`.
 * Delegates argument parsing and execution to `src/cli/commands.mjs`,
 * handles harmless `EPIPE` pipe closures cleanly, and sets `process.exitCode`.
 */

import { runCli } from '../src/cli/commands.mjs';

function ignoreEpipe(stream) {
  if (!stream || typeof stream.on !== 'function') return;
  stream.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      return;
    }
    throw err;
  });
}

ignoreEpipe(process.stdout);
ignoreEpipe(process.stderr);

try {
  const exitCode = await runCli(process.argv.slice(2), {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    cwd: process.cwd(),
  });
  process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
} catch (err) {
  if (err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'EPIPE') {
    process.exitCode = 0;
  } else {
    const message = err instanceof Error ? err.message : String(err);
    try {
      process.stderr.write(`Error: ${message}\n`);
    } catch {
      // Ignore stderr write errors during fatal exit
    }
    process.exitCode = 1;
  }
}
