/**
 * Optional, non-fatal read-only integration with `agy usage --json`.
 * Parses account quota pools, detects expired reset windows, computes burn-pace metrics,
 * and applies TTL caching + error backoff without ever throwing.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const WINDOW_DURATION_MS = Object.freeze({
  '5h': 5 * 3_600_000,
  weekly: 7 * 86_400_000,
});

const DEFAULT_TTL_MS = 180_000;
const DEFAULT_ERROR_BACKOFF_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 12_000;
const CACHE_FILENAME = 'quota-cache.json';

/** @type {{ lastSuccess: any, lastError: any }} */
let defaultMemoryCache = { lastSuccess: null, lastError: null };
/** @type {WeakMap<Function, { lastSuccess: any, lastError: any }>} */
const runnerMemoryCaches = new WeakMap();

function normalizePool(id, name, groupName, explicitPool) {
  if (explicitPool === 'gemini' || explicitPool === '3p') return explicitPool;
  const lowerId = typeof id === 'string' ? id.toLowerCase() : '';
  if (lowerId.startsWith('gemini-') || lowerId.includes('gemini')) return 'gemini';
  if (
    lowerId.startsWith('3p-') ||
    lowerId.includes('claude') ||
    lowerId.includes('gpt') ||
    lowerId.includes('3p')
  ) {
    return '3p';
  }

  const label = `${groupName ?? ''} ${name ?? ''}`;
  if (/gemini/i.test(label)) return 'gemini';
  if (/claude|gpt|3p|third[- ]?party/i.test(label)) return '3p';
  return 'unknown';
}

function normalizeWindow(rawWindow, id) {
  if (typeof rawWindow === 'string' && rawWindow.trim()) {
    const w = rawWindow.trim().toLowerCase();
    if (w === '5h' || w === '5hr' || w === '5-hour') return '5h';
    if (w === 'weekly' || w === '7d' || w === '1w') return 'weekly';
    return w;
  }
  const lowerId = typeof id === 'string' ? id.toLowerCase() : '';
  if (lowerId.endsWith('-5h')) return '5h';
  if (lowerId.endsWith('-weekly') || lowerId.endsWith('-7d')) return 'weekly';
  return 'unknown';
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Computes burn pace, window elapsed fraction, expiry state, and estimated time to exhaustion
 * (in milliseconds remaining from `nowMs`, or `null` if unknown/expired/zero burn) for a single quota bucket.
 *
 * @param {Record<string, any>} bucket
 * @param {number} [nowMs=Date.now()]
 */
export function computeBucketPace(bucket, nowMs = Date.now()) {
  const safeBucket = bucket && typeof bucket === 'object' ? bucket : {};
  const id = typeof safeBucket.id === 'string' ? safeBucket.id : 'unknown';
  const name =
    typeof safeBucket.name === 'string' && safeBucket.name.trim() ? safeBucket.name.trim() : id;
  const pool = normalizePool(id, name, safeBucket.groupName, safeBucket.pool);
  const window = normalizeWindow(safeBucket.window, id);
  const windowMs = Object.prototype.hasOwnProperty.call(WINDOW_DURATION_MS, window)
    ? WINDOW_DURATION_MS[window]
    : null;

  const rawReset = safeBucket.reset_time ?? safeBucket.resetTime ?? null;
  const resetTime = typeof rawReset === 'string' && rawReset.trim() ? rawReset.trim() : null;
  const resetTimeMs = parseTimestampMs(rawReset);
  const isExpired = resetTimeMs !== null && resetTimeMs <= nowMs;

  if (isExpired) {
    return {
      id,
      name,
      pool,
      window,
      windowMs,
      remainingFraction: null,
      usedFraction: null,
      resetTime,
      resetTimeMs,
      resetInMs: 0,
      isExpired: true,
      windowElapsedFraction: 1,
      paceRatio: null,
      paceStatus: 'expired',
      estimatedExhaustionMs: null,
    };
  }

  const rawRemaining = safeBucket.remaining_fraction ?? safeBucket.remainingFraction;
  const hasValidRemaining = typeof rawRemaining === 'number' && Number.isFinite(rawRemaining);
  const remainingFraction = hasValidRemaining
    ? Math.max(0, Math.min(1, rawRemaining))
    : null;
  const usedFraction = remainingFraction !== null ? Math.max(0, Math.min(1, 1 - remainingFraction)) : null;

  const resetInMs = resetTimeMs !== null ? Math.max(0, resetTimeMs - nowMs) : null;

  let windowElapsedFraction = null;
  let elapsedMs = null;
  if (resetTimeMs !== null && windowMs !== null && windowMs > 0) {
    const windowStartMs = resetTimeMs - windowMs;
    elapsedMs = Math.max(0, Math.min(windowMs, nowMs - windowStartMs));
    windowElapsedFraction = elapsedMs / windowMs;
  }

  let paceRatio = null;
  let paceStatus = 'unknown';
  let estimatedExhaustionMs = null;

  if (remainingFraction !== null && usedFraction !== null) {
    if (windowElapsedFraction !== null) {
      if (usedFraction === 0) {
        paceRatio = 0;
        estimatedExhaustionMs = null;
      } else if (windowElapsedFraction === 0) {
        paceRatio = Number.POSITIVE_INFINITY;
        estimatedExhaustionMs = remainingFraction === 0 ? 0 : null;
      } else {
        paceRatio = usedFraction / windowElapsedFraction;
        if (remainingFraction === 0) {
          estimatedExhaustionMs = 0;
        } else if (elapsedMs !== null && elapsedMs > 0) {
          estimatedExhaustionMs = elapsedMs * (remainingFraction / usedFraction);
        }
      }

      if (remainingFraction <= 0.1 || (paceRatio !== null && paceRatio >= 1.5)) {
        paceStatus = 'critical';
      } else if (
        (paceRatio !== null && paceRatio >= 1.15) ||
        (remainingFraction <= 0.25 && paceRatio !== null && paceRatio >= 1.0)
      ) {
        paceStatus = 'fast';
      } else if (paceRatio !== null && paceRatio >= 0.85) {
        paceStatus = 'on-pace';
      } else {
        paceStatus = 'under-pace';
      }
    } else if (remainingFraction <= 0.1) {
      paceStatus = 'critical';
    }
  }

  return {
    id,
    name,
    pool,
    window,
    windowMs,
    remainingFraction,
    usedFraction,
    resetTime,
    resetTimeMs,
    resetInMs,
    isExpired: false,
    windowElapsedFraction,
    paceRatio,
    paceStatus,
    estimatedExhaustionMs,
  };
}

/**
 * Parses `agy usage --json` output (JSON string or object) per protocol-spec §5.
 * Normalizes quota pools (`gemini` vs `3p`), detects expired reset windows, and calculates pace.
 *
 * @param {string | Record<string, any>} rawJsonOrObj
 * @param {number} [nowMs=Date.now()]
 */
export function parseUsageJsonOutput(rawJsonOrObj, nowMs = Date.now()) {
  let obj = rawJsonOrObj;
  if (typeof rawJsonOrObj === 'string') {
    const trimmed = rawJsonOrObj.trim();
    if (!trimmed) {
      return { ok: false, error: 'Empty usage output', groups: [], buckets: [], byId: {} };
    }
    try {
      obj = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        error: `Invalid JSON from agy usage: ${err instanceof Error ? err.message : String(err)}`,
        groups: [],
        buckets: [],
        byId: {},
      };
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'Invalid usage payload object', groups: [], buckets: [], byId: {} };
  }

  if (typeof obj.status === 'string' && obj.status.toUpperCase() !== 'SUCCESS') {
    return {
      ok: false,
      error: `Usage command status: ${obj.status}`,
      groups: [],
      buckets: [],
      byId: {},
    };
  }

  const rawGroups = obj.command?.data?.groups;
  if (!Array.isArray(rawGroups)) {
    return {
      ok: false,
      error: 'Missing command.data.groups in usage output',
      groups: [],
      buckets: [],
      byId: {},
    };
  }

  const groups = [];
  const buckets = [];
  /** @type {Record<string, ReturnType<typeof computeBucketPace>>} */
  const byId = {};

  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const groupName = typeof rawGroup.name === 'string' ? rawGroup.name : '';
    const groupDescription = typeof rawGroup.description === 'string' ? rawGroup.description : '';
    const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];

    const parsedBuckets = [];
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const paced = computeBucketPace({ ...rawBucket, groupName }, nowMs);
      parsedBuckets.push(paced);
      buckets.push(paced);
      byId[paced.id] = paced;
    }

    const groupPool =
      parsedBuckets.find((b) => b.pool !== 'unknown')?.pool ??
      normalizePool('', '', groupName, null);

    groups.push({
      name: groupName,
      description: groupDescription,
      pool: groupPool,
      buckets: parsedBuckets,
    });
  }

  return {
    ok: true,
    error: null,
    description: typeof obj.command?.data?.description === 'string' ? obj.command.data.description : null,
    groups,
    buckets,
    byId,
  };
}

function getCacheStore(options) {
  if (typeof options.cacheDir === 'string' && options.cacheDir.trim()) {
    const cacheFile = path.join(options.cacheDir, CACHE_FILENAME);
    try {
      const raw = fs.readFileSync(cacheFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          lastSuccess: parsed.lastSuccess ?? null,
          lastError: parsed.lastError ?? null,
        };
      }
    } catch {
      // Missing or corrupted cache file -> fresh state
    }
    return { lastSuccess: null, lastError: null };
  }

  if (typeof options.runner === 'function') {
    let store = runnerMemoryCaches.get(options.runner);
    if (!store) {
      store = { lastSuccess: null, lastError: null };
      runnerMemoryCaches.set(options.runner, store);
    }
    return store;
  }

  return defaultMemoryCache;
}

function saveCacheStore(options, store) {
  if (typeof options.cacheDir === 'string' && options.cacheDir.trim()) {
    const dir = options.cacheDir;
    const cacheFile = path.join(dir, CACHE_FILENAME);
    const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpFile, JSON.stringify(store), 'utf8');
      fs.renameSync(tmpFile, cacheFile);
    } catch {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup errors on read-only filesystem
      }
    }
    return;
  }

  if (typeof options.runner === 'function') {
    runnerMemoryCaches.set(options.runner, store);
    return;
  }

  defaultMemoryCache = store;
}

function defaultExecRunner(cmd, args, { timeoutMs }) {
  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            const exitCode =
              typeof error.code === 'number'
                ? error.code
                : error.killed
                  ? 124
                  : 1;
            resolve({
              stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
              stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
              exitCode,
              error: error.message || String(error),
            });
            return;
          }
          resolve({
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
            exitCode: 0,
            error: null,
          });
        },
      );
    } catch (err) {
      resolve({
        stdout: '',
        stderr: '',
        exitCode: 1,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function reevaluateCachedSuccess(cachedSuccess, nowMs) {
  if (!cachedSuccess || !cachedSuccess.rawPayload) return null;
  const parsed = parseUsageJsonOutput(cachedSuccess.rawPayload, nowMs);
  if (!parsed.ok) return null;
  return {
    groups: parsed.groups,
    buckets: parsed.buckets,
    byId: parsed.byId,
  };
}

/**
 * Reads Antigravity account quota via `agy usage --json` (or injectable `options.runner`)
 * with TTL caching and error backoff. Guaranteed non-fatal (never throws).
 *
 * @param {{
 *   runner?: (cmd: string, args: string[], opts: { timeoutMs: number }) => any,
 *   agyBin?: string,
 *   cacheDir?: string,
 *   ttlMs?: number,
 *   errorBackoffMs?: number,
 *   timeoutMs?: number,
 *   forceRefresh?: boolean,
 *   nowMs?: number,
 * }} [options]
 */
export async function readAccountQuota(options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const nowMs =
    typeof safeOpts.nowMs === 'number' && Number.isFinite(safeOpts.nowMs)
      ? safeOpts.nowMs
      : Date.now();
  const ttlMs =
    typeof safeOpts.ttlMs === 'number' && Number.isFinite(safeOpts.ttlMs) && safeOpts.ttlMs >= 0
      ? safeOpts.ttlMs
      : DEFAULT_TTL_MS;
  const errorBackoffMs =
    typeof safeOpts.errorBackoffMs === 'number' &&
    Number.isFinite(safeOpts.errorBackoffMs) &&
    safeOpts.errorBackoffMs >= 0
      ? safeOpts.errorBackoffMs
      : DEFAULT_ERROR_BACKOFF_MS;
  const timeoutMs =
    typeof safeOpts.timeoutMs === 'number' &&
    Number.isFinite(safeOpts.timeoutMs) &&
    safeOpts.timeoutMs > 0
      ? safeOpts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const forceRefresh = safeOpts.forceRefresh === true;
  const agyBin = typeof safeOpts.agyBin === 'string' && safeOpts.agyBin.trim() ? safeOpts.agyBin.trim() : 'agy';
  const runner = typeof safeOpts.runner === 'function' ? safeOpts.runner : defaultExecRunner;

  const store = getCacheStore(safeOpts);

  // 1. Fresh cache hit within TTL
  if (
    !forceRefresh &&
    store.lastSuccess &&
    typeof store.lastSuccess.fetchedAtMs === 'number' &&
    nowMs - store.lastSuccess.fetchedAtMs < ttlMs
  ) {
    const refreshed = reevaluateCachedSuccess(store.lastSuccess, nowMs);
    if (refreshed) {
      return {
        available: true,
        fetchedAtMs: store.lastSuccess.fetchedAtMs,
        fromCache: true,
        stale: false,
        error: null,
        groups: refreshed.groups,
        buckets: refreshed.buckets,
        byId: refreshed.byId,
      };
    }
  }

  // 2. Active error backoff window
  if (
    !forceRefresh &&
    store.lastError &&
    typeof store.lastError.atMs === 'number' &&
    nowMs - store.lastError.atMs < errorBackoffMs
  ) {
    const staleData = reevaluateCachedSuccess(store.lastSuccess, nowMs);
    if (staleData) {
      return {
        available: true,
        fetchedAtMs: store.lastSuccess.fetchedAtMs,
        fromCache: true,
        stale: true,
        error: store.lastError.message,
        groups: staleData.groups,
        buckets: staleData.buckets,
        byId: staleData.byId,
      };
    }
    return {
      available: false,
      fetchedAtMs: null,
      fromCache: true,
      stale: true,
      error: store.lastError.message,
      groups: [],
      buckets: [],
      byId: {},
    };
  }

  // 3. Execute runner safely
  let rawPayload = null;
  let execError = null;

  try {
    const res = await runner(agyBin, ['usage', '--json'], { timeoutMs });
    if (typeof res === 'string') {
      rawPayload = res;
    } else if (res && typeof res === 'object') {
      if ('exitCode' in res || 'stdout' in res || 'stderr' in res || 'error' in res) {
        const exitCode = res.exitCode ?? 0;
        if (exitCode !== 0 || res.error) {
          execError =
            (typeof res.error === 'string' && res.error) ||
            (typeof res.stderr === 'string' && res.stderr.trim()) ||
            `agy usage exited with code ${exitCode}`;
        } else {
          rawPayload = res.stdout ?? '';
        }
      } else {
        // Direct parsed JSON object returned by test runner
        rawPayload = res;
      }
    } else {
      execError = 'Empty response from quota runner';
    }
  } catch (err) {
    execError = err instanceof Error ? err.message : String(err);
  }

  if (!execError) {
    const parsed = parseUsageJsonOutput(rawPayload, nowMs);
    if (parsed.ok) {
      let storedRaw = rawPayload;
      if (typeof rawPayload === 'string') {
        try {
          storedRaw = JSON.parse(rawPayload);
        } catch {
          storedRaw = rawPayload;
        }
      }
      store.lastSuccess = {
        fetchedAtMs: nowMs,
        rawPayload: storedRaw,
      };
      store.lastError = null;
      saveCacheStore(safeOpts, store);

      return {
        available: true,
        fetchedAtMs: nowMs,
        fromCache: false,
        stale: false,
        error: null,
        groups: parsed.groups,
        buckets: parsed.buckets,
        byId: parsed.byId,
      };
    }
    execError = parsed.error || 'Failed to parse agy usage output';
  }

  // 4. Record error backoff and fall back to stale cache if available
  store.lastError = {
    atMs: nowMs,
    message: execError,
  };
  saveCacheStore(safeOpts, store);

  const staleData = reevaluateCachedSuccess(store.lastSuccess, nowMs);
  if (staleData) {
    return {
      available: true,
      fetchedAtMs: store.lastSuccess.fetchedAtMs,
      fromCache: true,
      stale: true,
      error: execError,
      groups: staleData.groups,
      buckets: staleData.buckets,
      byId: staleData.byId,
    };
  }

  return {
    available: false,
    fetchedAtMs: null,
    fromCache: false,
    stale: false,
    error: execError,
    groups: [],
    buckets: [],
    byId: {},
  };
}
