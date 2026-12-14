import { sha256Hex } from './canonicalJson.js';
import { CanonicalTimeframe } from './candleCache.js';

export interface ParsedPineParameters {
  readonly rsi_period: number;
  readonly rsi_oversold: number;
  readonly rsi_overbought: number;
  readonly bb_period: number;
  readonly bb_std: number;
  readonly ema_fast: number;
  readonly ema_slow: number;
}

export interface ReadOnlyPineValidationArtifact {
  readonly strategyTitle: string | null;
  readonly pineVersion: number | null;
  readonly pineSourceSha256: string;
  readonly pineSourceByteLength: number;
  readonly detectedCanonicalTimeframe: CanonicalTimeframe | null;
  readonly legacyUnsupportedTimeframeFound: string | null;
  readonly params: ParsedPineParameters;
  readonly hasLongCondition: boolean;
  readonly hasShortCondition: boolean;
  readonly readOnlyArtifactNotice: 'IN_MEMORY_ONLY_DB_STATE_PINE_SOURCE_UNMODIFIED';
}

/**
 * Fixes legacy 1H/2H/4H regex bugs and standardizes canonical timeframe extraction
 * across 15m, 30m, 1h, 2h, 4h while flagging legacy 1m/5m tags explicitly.
 */
export function detectCanonicalTimeframeFromText(text: string): {
  canonical: CanonicalTimeframe | null;
  legacyUnsupported: string | null;
} {
  const src = String(text || '');
  // Check canonical multi-hour / minute forms first with strict word/token boundaries
  if (/(?:^|[^0-9A-Za-z])(4\s*(?:h|hr|hrs|hour|hours)|240\s*(?:m|min|mins)?)(?:$|[^0-9A-Za-z])/i.test(src)) {
    return { canonical: '4h', legacyUnsupported: null };
  }
  if (/(?:^|[^0-9A-Za-z])(2\s*(?:h|hr|hrs|hour|hours)|120\s*(?:m|min|mins)?)(?:$|[^0-9A-Za-z])/i.test(src)) {
    return { canonical: '2h', legacyUnsupported: null };
  }
  if (/(?:^|[^0-9A-Za-z])(1\s*(?:h|hr|hrs|hour|hours)|60\s*(?:m|min|mins))(?:$|[^0-9A-Za-z])/i.test(src)) {
    return { canonical: '1h', legacyUnsupported: null };
  }
  if (/(?:^|[^0-9A-Za-z])(30\s*(?:m|min|mins|minute|minutes))(?:$|[^0-9A-Za-z])/i.test(src)) {
    return { canonical: '30m', legacyUnsupported: null };
  }
  if (/(?:^|[^0-9A-Za-z])(15\s*(?:m|min|mins|minute|minutes))(?:$|[^0-9A-Za-z])/i.test(src)) {
    return { canonical: '15m', legacyUnsupported: null };
  }
  // Explicitly detect unsupported legacy 1m / 5m references without silently coercing
  const legacyMatch = /(?:^|[^0-9A-Za-z])(1\s*(?:m|min|mins)|5\s*(?:m|min|mins))(?:$|[^0-9A-Za-z])/i.exec(src);
  if (legacyMatch && legacyMatch[1]) {
    return { canonical: null, legacyUnsupported: legacyMatch[1].trim().toLowerCase() };
  }
  return { canonical: null, legacyUnsupported: null };
}

/**
 * Strictly read-only PineScript analyzer:
 * - Never modifies or rewrites pine_source in /db_state.json
 * - Computes exact byte-for-byte SHA-256 digest in memory only
 * - Extracts RSI, Bollinger Band, and EMA parameters deterministically
 */
export function parsePineSourceReadOnly(
  pineSource: string,
  strategyNameHint?: string
): ReadOnlyPineValidationArtifact {
  const bytes = Buffer.from(pineSource, 'utf8');
  const pineSourceSha256 = sha256Hex(bytes);

  const versionMatch = /\/\/@version=(\d+)/.exec(pineSource);
  const titleMatch = /(?:strategy|indicator)\(\s*["']([^"']+)["']/.exec(pineSource);

  const rsiPeriodMatch = /ta\.rsi\(\s*close\s*,\s*(\d+)\s*\)/.exec(pineSource);
  const bbMatch = /ta\.bb\(\s*close\s*,\s*(\d+)\s*,\s*(\d+(?:\.\d+)?)\s*\)/.exec(pineSource);
  const emaMatches = [...pineSource.matchAll(/ta\.ema\(\s*close\s*,\s*(\d+)\s*\)/g)].map((m) =>
    Number(m[1])
  );
  const oversoldMatch = /rsi\s*<\s*(\d+(?:\.\d+)?)/.exec(pineSource);
  const overboughtMatch = /rsi\s*>\s*(\d+(?:\.\d+)?)/.exec(pineSource);

  const sortedEmas = emaMatches.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  const emaFast = sortedEmas[0] ?? 8;
  const emaSlow = sortedEmas[1] ?? Math.max(emaFast + 5, 21);

  const tfHint = detectCanonicalTimeframeFromText(
    `${strategyNameHint ?? ''} ${titleMatch?.[1] ?? ''} ${pineSource}`
  );

  return Object.freeze({
    strategyTitle: titleMatch?.[1] ?? null,
    pineVersion: versionMatch ? Number(versionMatch[1]) : null,
    pineSourceSha256,
    pineSourceByteLength: bytes.length,
    detectedCanonicalTimeframe: tfHint.canonical,
    legacyUnsupportedTimeframeFound: tfHint.legacyUnsupported,
    params: Object.freeze({
      rsi_period: rsiPeriodMatch ? Number(rsiPeriodMatch[1]) : 14,
      rsi_oversold: oversoldMatch ? Number(oversoldMatch[1]) : 30,
      rsi_overbought: overboughtMatch ? Number(overboughtMatch[1]) : 70,
      bb_period: bbMatch ? Number(bbMatch[1]) : 20,
      bb_std: bbMatch ? Number(bbMatch[2]) : 2.0,
      ema_fast: emaFast,
      ema_slow: emaSlow,
    }),
    hasLongCondition: /\blongCond\b|strategy\.long/i.test(pineSource),
    hasShortCondition: /\bshortCond\b|strategy\.short/i.test(pineSource),
    readOnlyArtifactNotice: 'IN_MEMORY_ONLY_DB_STATE_PINE_SOURCE_UNMODIFIED',
  });
}
