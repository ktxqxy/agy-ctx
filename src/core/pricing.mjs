/**
 * Reference model pricing engine, cache-savings calculator, and multi-currency converter.
 * Zero runtime dependencies; Node.js >= 22.13 ESM.
 */

import { MODEL_CATALOG, normalizeModelId, resolveModelInfo } from './models.mjs';

function freezeRate(input, cacheRead, cacheWrite, output) {
  return Object.freeze({ input, cacheRead, cacheWrite, output });
}

/**
 * Built-in reference pricing table (USD per 1,000,000 tokens).
 * Rates represent transparent API-equivalent estimates for cost analytics and cache-savings attribution.
 */
export const DEFAULT_PRICING_TABLE = Object.freeze({
  // Gemini 4 / element-named models
  'gemini-4-neon': freezeRate(2.5, 0.25, 2.5, 15.0),
  'gemini-4-carbon': freezeRate(1.25, 0.125, 1.25, 10.0),
  'gemini-helium': freezeRate(0.5, 0.05, 0.5, 3.0),
  'gemini-4-hydrogen': freezeRate(0.3, 0.03, 0.3, 2.5),
  'gemini-4-argon': freezeRate(0.75, 0.075, 0.75, 5.0),

  // Gemini Orchestrators
  'gemini-pro-orchestrator-neon': freezeRate(2.5, 0.25, 2.5, 15.0),
  'gemini-pro-orchestrator': freezeRate(1.25, 0.125, 1.25, 10.0),
  'gemini-pro-orchestrator-argon': freezeRate(0.75, 0.075, 0.75, 5.0),
  'gemini-pro-orchestrator-hydrogen': freezeRate(0.3, 0.03, 0.3, 2.5),
  'gemini-orchestrator': freezeRate(1.25, 0.125, 1.25, 10.0),

  // Gemini 3.8 & 3.1
  'gemini-3-8-flash': freezeRate(0.3, 0.03, 0.3, 2.5),
  'gemini-3-1-pro': freezeRate(2.0, 0.2, 2.0, 12.0),
  'gemini-3-1-flash': freezeRate(0.15, 0.015, 0.15, 0.6),

  // Claude 5.5
  'claude-opus-5-5': freezeRate(15.0, 1.5, 18.75, 75.0),
  'claude-sonnet-5-5': freezeRate(3.0, 0.3, 3.75, 15.0),
  'claude-haiku-5-5': freezeRate(1.0, 0.1, 1.25, 5.0),

  // Claude 4.6
  'claude-opus-4-6': freezeRate(15.0, 1.5, 18.75, 75.0),
  'claude-sonnet-4-6': freezeRate(3.0, 0.3, 3.75, 15.0),
  'claude-haiku-4-6': freezeRate(1.0, 0.1, 1.25, 5.0),

  // Claude 4.5
  'claude-opus-4-5': freezeRate(15.0, 1.5, 18.75, 75.0),
  'claude-sonnet-4-5': freezeRate(3.0, 0.3, 3.75, 15.0),
  'claude-haiku-4-5': freezeRate(0.8, 0.08, 1.0, 4.0),

  // OpenAI GPT-5, GPT-OSS, GPT-4o
  'gpt-5': freezeRate(2.5, 0.25, 2.5, 10.0),
  'gpt-5-pro': freezeRate(15.0, 1.5, 15.0, 60.0),
  'gpt-5-codex': freezeRate(2.5, 0.25, 2.5, 10.0),
  'gpt-5-mini': freezeRate(0.5, 0.05, 0.5, 2.0),
  'gpt-5-nano': freezeRate(0.1, 0.01, 0.1, 0.4),
  'gpt-oss-120b': freezeRate(0.4, 0.04, 0.4, 1.6),
  'gpt-4o': freezeRate(2.5, 1.25, 2.5, 10.0),
  'gpt-4o-mini': freezeRate(0.15, 0.075, 0.15, 0.6),
});

const FAMILY_FALLBACK_RATES = Object.freeze({
  geminiPro: freezeRate(1.25, 0.125, 1.25, 10.0),
  geminiFlash: freezeRate(0.3, 0.03, 0.3, 2.5),
  claudeOpus: freezeRate(15.0, 1.5, 18.75, 75.0),
  claudeSonnet: freezeRate(3.0, 0.3, 3.75, 15.0),
  claudeHaiku: freezeRate(1.0, 0.1, 1.25, 5.0),
  gptStandard: freezeRate(2.5, 0.25, 2.5, 10.0),
  gptMini: freezeRate(0.5, 0.05, 0.5, 2.0),
  generic: freezeRate(1.25, 0.125, 1.25, 10.0),
});

/**
 * Default reference FX conversion rates relative to 1.00 USD.
 */
export const CURRENCY_RATES = Object.freeze({
  USD: 1.0,
  CNY: 7.25,
  EUR: 0.92,
  GBP: 0.79,
  JPY: 155.0,
  HKD: 7.78,
  TWD: 32.5,
  KRW: 1380.0,
  SGD: 1.34,
  AUD: 1.54,
  CAD: 1.38,
});

/**
 * Currency display symbols for supported currencies.
 */
export const CURRENCY_SYMBOLS = Object.freeze({
  USD: '$',
  CNY: '¥',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  HKD: 'HK$',
  TWD: 'NT$',
  KRW: '₩',
  SGD: 'S$',
  AUD: 'A$',
  CAD: 'C$',
});

function toNonNegFinite(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeRateSpec(override, base) {
  if (!override || typeof override !== 'object') return null;
  const input = toNonNegFinite(override.input, base.input);
  const cacheRead = toNonNegFinite(
    override.cacheRead ?? override.cache_read,
    override.input != null && override.cacheRead == null && override.cache_read == null
      ? input * 0.1
      : base.cacheRead,
  );
  const cacheWrite = toNonNegFinite(
    override.cacheWrite ?? override.cache_write,
    override.input != null && override.cacheWrite == null && override.cache_write == null
      ? input
      : base.cacheWrite,
  );
  const output = toNonNegFinite(override.output, base.output);
  return { input, cacheRead, cacheWrite, output };
}

function stripEffortAndVariant(slug) {
  return slug.replace(/-(?:xhigh|high|medium|low|thinking)$/, '');
}

function resolveBuiltinOrFallback(modelInfo) {
  const canonicalId = modelInfo.id;
  const stripped = stripEffortAndVariant(canonicalId);

  // 1. Exact catalog ID match (important for gpt-5-mini, orchestrators, etc.)
  if (DEFAULT_PRICING_TABLE[canonicalId]) {
    return {
      pricingSource: 'builtin-reference',
      rates: { ...DEFAULT_PRICING_TABLE[canonicalId] },
    };
  }

  // 2. Effort/variant stripped match (e.g. gemini-4-neon-high -> gemini-4-neon)
  if (DEFAULT_PRICING_TABLE[stripped]) {
    return {
      pricingSource: 'builtin-reference',
      rates: { ...DEFAULT_PRICING_TABLE[stripped] },
    };
  }

  // 3. Family match only when the model is a recognized catalog entry
  if (MODEL_CATALOG[canonicalId] && DEFAULT_PRICING_TABLE[modelInfo.family]) {
    return {
      pricingSource: 'builtin-reference',
      rates: { ...DEFAULT_PRICING_TABLE[modelInfo.family] },
    };
  }

  // 4. Family fallback inference for unknown / future / placeholder models
  const lower = canonicalId.toLowerCase();
  let fallback = FAMILY_FALLBACK_RATES.generic;

  if (modelInfo.provider === 'google' || lower.includes('gemini')) {
    if (lower.includes('flash') || lower.includes('hydrogen') || lower.includes('helium')) {
      fallback = FAMILY_FALLBACK_RATES.geminiFlash;
    } else {
      fallback = FAMILY_FALLBACK_RATES.geminiPro;
    }
  } else if (modelInfo.provider === 'anthropic' || lower.includes('claude')) {
    if (lower.includes('opus')) {
      fallback = FAMILY_FALLBACK_RATES.claudeOpus;
    } else if (lower.includes('haiku')) {
      fallback = FAMILY_FALLBACK_RATES.claudeHaiku;
    } else {
      fallback = FAMILY_FALLBACK_RATES.claudeSonnet;
    }
  } else if (modelInfo.provider === 'openai' || lower.startsWith('gpt-') || /^o[134](?:-|$)/.test(lower)) {
    if (lower.includes('mini') || lower.includes('nano') || lower.includes('oss')) {
      fallback = FAMILY_FALLBACK_RATES.gptMini;
    } else {
      fallback = FAMILY_FALLBACK_RATES.gptStandard;
    }
  }

  return {
    pricingSource: 'family-fallback',
    rates: { ...fallback },
  };
}

function findCustomOverride(rawModelId, modelInfo, customOverrides) {
  if (!customOverrides || typeof customOverrides !== 'object') return null;

  const candidateKeys = [];
  if (typeof rawModelId === 'string' && rawModelId.trim()) {
    candidateKeys.push(rawModelId.trim(), rawModelId.trim().toLowerCase());
  }
  const canonicalId = modelInfo.id;
  const stripped = stripEffortAndVariant(canonicalId);
  candidateKeys.push(canonicalId, stripped, modelInfo.family);

  // Direct lookup first
  for (const key of candidateKeys) {
    if (key && Object.prototype.hasOwnProperty.call(customOverrides, key)) {
      const val = customOverrides[key];
      if (val && typeof val === 'object') return val;
    }
  }

  // Normalized key lookup so user overrides using aliases/display labels still match
  const targetSet = new Set(candidateKeys.filter(Boolean));
  for (const [overrideKey, overrideVal] of Object.entries(customOverrides)) {
    if (!overrideVal || typeof overrideVal !== 'object') continue;
    const normKey = normalizeModelId(overrideKey);
    if (targetSet.has(normKey) || targetSet.has(stripEffortAndVariant(normKey))) {
      return overrideVal;
    }
  }

  return null;
}

/**
 * Resolves USD/1M-token pricing rates for a given model ID or numeric enum,
 * honoring optional custom overrides and exposing transparent pricing provenance.
 *
 * @param {string | number | null | undefined} modelId
 * @param {Record<string, { input?: number, cacheRead?: number, cacheWrite?: number, output?: number }> | null} [customOverrides]
 * @param {{ modelEnum?: number, responseModel?: string, displayName?: string, effort?: string }} [hints]
 * @returns {{
 *   modelId: string,
 *   pricingSource: 'custom-override' | 'builtin-reference' | 'family-fallback',
 *   rates: { input: number, cacheRead: number, cacheWrite: number, output: number },
 * }}
 */
export function resolveModelPricing(modelId, customOverrides = null, hints = {}) {
  const modelInfo = resolveModelInfo(modelId, hints);
  const baseResolved = resolveBuiltinOrFallback(modelInfo);

  const customSpec = findCustomOverride(modelId, modelInfo, customOverrides);
  if (customSpec) {
    const mergedRates = normalizeRateSpec(customSpec, baseResolved.rates);
    if (mergedRates) {
      return {
        modelId: modelInfo.id,
        pricingSource: 'custom-override',
        rates: mergedRates,
      };
    }
  }

  return {
    modelId: modelInfo.id,
    pricingSource: baseResolved.pricingSource,
    rates: baseResolved.rates,
  };
}

/**
 * Normalizes a currency code to an uppercase ISO-like code (defaults to `'USD'`).
 * @param {string | null | undefined} currency
 * @returns {string}
 */
function normalizeCurrencyCode(currency) {
  if (typeof currency !== 'string' || !currency.trim()) return 'USD';
  return currency.trim().toUpperCase();
}

/**
 * Resolves an FX rate relative to USD, honoring optional custom rate overrides.
 * @param {string} currencyCode
 * @param {Record<string, number> | null | undefined} customRates
 * @returns {number}
 */
function lookupCurrencyRate(currencyCode, customRates) {
  if (customRates && typeof customRates === 'object') {
    if (typeof customRates[currencyCode] === 'number' && Number.isFinite(customRates[currencyCode]) && customRates[currencyCode] > 0) {
      return customRates[currencyCode];
    }
    for (const [k, v] of Object.entries(customRates)) {
      if (k.toUpperCase() === currencyCode && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        return v;
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(CURRENCY_RATES, currencyCode)) {
    return CURRENCY_RATES[currencyCode];
  }
  return 1.0;
}

/**
 * Converts a USD amount into the target currency using built-in or custom FX rates.
 *
 * @param {number} usdAmount
 * @param {string} [currency='USD']
 * @param {Record<string, number> | null} [customRates=null]
 * @returns {number}
 */
export function convertCurrency(usdAmount, currency = 'USD', customRates = null) {
  if (typeof usdAmount !== 'number' || !Number.isFinite(usdAmount)) return 0;
  const code = normalizeCurrencyCode(currency);
  const rate = lookupCurrencyRate(code, customRates);
  return usdAmount * rate;
}

/**
 * Calculates itemized USD cost, cache-read savings, and converted target-currency totals
 * for a token usage object and model identifier.
 *
 * @param {{
 *   freshInputTokens?: number,
 *   inputTokens?: number,
 *   input_tokens?: number,
 *   cacheReadTokens?: number,
 *   cache_read_tokens?: number,
 *   cache_read_input_tokens?: number,
 *   cacheWriteTokens?: number,
 *   cacheCreationTokens?: number,
 *   cache_creation_tokens?: number,
 *   cache_creation_input_tokens?: number,
 *   outputTokens?: number,
 *   output_tokens?: number,
 *   thinkingTokens?: number,
 *   responseTokens?: number,
 * } | null | undefined} usage
 * @param {string | number | null | undefined} modelId
 * @param {{
 *   currency?: string,
 *   customOverrides?: Record<string, { input?: number, cacheRead?: number, cacheWrite?: number, output?: number }> | null,
 *   customPricing?: Record<string, { input?: number, cacheRead?: number, cacheWrite?: number, output?: number }> | null,
 *   customRates?: Record<string, number> | null,
 *   hints?: { modelEnum?: number, responseModel?: string, displayName?: string, effort?: string },
 * }} [options]
 */
export function calculateTokenCost(usage, modelId, options = {}) {
  const safeUsage = usage && typeof usage === 'object' ? usage : {};
  const safeOpts = options && typeof options === 'object' ? options : {};

  const currency = normalizeCurrencyCode(safeOpts.currency);
  const overrides = safeOpts.customOverrides ?? safeOpts.customPricing ?? null;
  const { pricingSource, rates } = resolveModelPricing(modelId, overrides, safeOpts.hints);

  const freshInputTokens = toNonNegFinite(
    safeUsage.freshInputTokens ?? safeUsage.inputTokens ?? safeUsage.input_tokens,
    0,
  );
  const cacheReadTokens = toNonNegFinite(
    safeUsage.cacheReadTokens ?? safeUsage.cache_read_tokens ?? safeUsage.cache_read_input_tokens,
    0,
  );
  const cacheWriteTokens = toNonNegFinite(
    safeUsage.cacheWriteTokens ??
      safeUsage.cacheCreationTokens ??
      safeUsage.cache_creation_tokens ??
      safeUsage.cache_creation_input_tokens,
    0,
  );

  let outputTokens = toNonNegFinite(safeUsage.outputTokens ?? safeUsage.output_tokens, 0);
  if (outputTokens === 0) {
    const thinking = toNonNegFinite(safeUsage.thinkingTokens, 0);
    const response = toNonNegFinite(safeUsage.responseTokens, 0);
    if (thinking > 0 || response > 0) {
      outputTokens = thinking + response;
    }
  }

  const inputCostUsd = (freshInputTokens / 1e6) * rates.input;
  const cacheReadCostUsd = (cacheReadTokens / 1e6) * rates.cacheRead;
  const cacheWriteCostUsd = (cacheWriteTokens / 1e6) * rates.cacheWrite;
  const outputCostUsd = (outputTokens / 1e6) * rates.output;
  const totalCostUsd = inputCostUsd + cacheReadCostUsd + cacheWriteCostUsd + outputCostUsd;
  const cacheSavedUsd = (cacheReadTokens / 1e6) * Math.max(0, rates.input - rates.cacheRead);

  const totalCost = convertCurrency(totalCostUsd, currency, safeOpts.customRates);
  const cacheSaved = convertCurrency(cacheSavedUsd, currency, safeOpts.customRates);

  return {
    inputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    outputCostUsd,
    totalCostUsd,
    cacheSavedUsd,
    currency,
    totalCost,
    cacheSaved,
    pricingSource,
    rates,
  };
}
