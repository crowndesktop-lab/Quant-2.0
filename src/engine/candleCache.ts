import { canonicalSha256Hex } from './canonicalJson.js';

export type CanonicalTimeframe = '15m' | '30m' | '1h' | '2h' | '4h';

export const CANONICAL_TIMEFRAME_MS: Readonly<Record<CanonicalTimeframe, number>> = Object.freeze({
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '2h': 120 * 60_000,
  '4h': 240 * 60_000,
});

export interface ClosedOhlcvBar {
  readonly openTimeMs: number;
  readonly closeTimeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

export interface SymbolCandleSeries {
  readonly symbol: string;
  readonly candles: readonly ClosedOhlcvBar[];
}

export interface TrustedCandleBundle {
  readonly exchange: string;
  readonly marketType: string;
  readonly dataSourceIdentity: string;
  readonly timeframe: CanonicalTimeframe;
  readonly barDurationMs: number;
  readonly fetchedAtUtc: string;
  readonly isTestFixtureBundle: boolean;
  readonly seriesBySymbol: Readonly<Record<string, readonly ClosedOhlcvBar[]>>;
  readonly symbols: readonly string[];
  readonly candleSetHash: string;
  readonly rawObservationHash: string;
}

export interface WalkForwardHoldoutSplit {
  readonly walkForwardSeries: Readonly<Record<string, readonly ClosedOhlcvBar[]>>;
  readonly holdoutSeries: Readonly<Record<string, readonly ClosedOhlcvBar[]>>;
  readonly walkForwardStartTs: number;
  readonly walkForwardEndTs: number;
  readonly holdoutStartTs: number;
  readonly holdoutEndTs: number;
  readonly walkForwardHash: string;
  readonly holdoutHash: string;
  readonly rawHoldoutObservationHash: string;
  readonly holdoutPartitionId: string;
}

interface InternalBundleProvenance {
  readonly producerId: string;
  readonly candleSetHash: string;
  readonly rawObservationHash: string;
  readonly isTestFixtureBundle: boolean;
  readonly createdAtMs: number;
}

// STRICTLY NON-EXPORTED module-private authenticity boundary
const TRUSTED_BUNDLE_PROVENANCE = new WeakMap<object, InternalBundleProvenance>();

export class CandleCacheError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CandleCacheError';
    this.code = code;
  }
}

export function normalizeCanonicalTimeframe(raw: string): CanonicalTimeframe {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (cleaned === '15m' || cleaned === '15 min' || cleaned === '15min') return '15m';
  if (cleaned === '30m' || cleaned === '30 min' || cleaned === '30min') return '30m';
  if (
    cleaned === '1h' ||
    cleaned === '1 hour' ||
    cleaned === '1hour' ||
    cleaned === '60m' ||
    cleaned === '60 min'
  ) {
    return '1h';
  }
  if (cleaned === '2h' || cleaned === '2 hour' || cleaned === '2hour' || cleaned === '120m') {
    return '2h';
  }
  if (cleaned === '4h' || cleaned === '4 hour' || cleaned === '4hour' || cleaned === '240m') {
    return '4h';
  }
  throw new CandleCacheError(
    'UNSUPPORTED_TIMEFRAME',
    `Timeframe '${raw}' is outside canonical Stage 4A set (15m, 30m, 1h, 2h, 4h).`
  );
}

function validateAndFreezeBar(
  bar: ClosedOhlcvBar,
  barDurationMs: number,
  symbol: string,
  index: number,
  prevBar: ClosedOhlcvBar | null
): ClosedOhlcvBar {
  const fields: Array<[string, number]> = [
    ['openTimeMs', bar.openTimeMs],
    ['closeTimeMs', bar.closeTimeMs],
    ['open', bar.open],
    ['high', bar.high],
    ['low', bar.low],
    ['close', bar.close],
    ['volume', bar.volume],
  ];
  for (const [k, v] of fields) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new CandleCacheError(
        'INVALID_OHLCV_BAR',
        `Non-finite ${k} in ${symbol} bar[${index}].`
      );
    }
  }
  if (!Number.isInteger(bar.openTimeMs) || !Number.isInteger(bar.closeTimeMs)) {
    throw new CandleCacheError(
      'INVALID_OHLCV_BAR',
      `Timestamps must be integer ms in ${symbol} bar[${index}].`
    );
  }
  if (bar.closeTimeMs - bar.openTimeMs !== barDurationMs) {
    throw new CandleCacheError(
      'INVALID_HALF_OPEN_BAR_DURATION',
      `Bar[${index}] for ${symbol} violates half-open duration ${barDurationMs}ms (got ${bar.closeTimeMs - bar.openTimeMs}ms).`
    );
  }
  if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0 || bar.volume < 0) {
    throw new CandleCacheError(
      'INVALID_OHLCV_DOMAIN',
      `OHLC prices must be > 0 and volume >= 0 in ${symbol} bar[${index}].`
    );
  }
  if (bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close) || bar.low > bar.high) {
    throw new CandleCacheError(
      'INVALID_OHLCV_ENVELOPE',
      `High/Low envelope invariant violated in ${symbol} bar[${index}].`
    );
  }
  if (prevBar && bar.openTimeMs < prevBar.closeTimeMs) {
    throw new CandleCacheError(
      'NON_MONOTONIC_CANDLES',
      `Overlapping or non-monotonic candle timestamps in ${symbol} at index ${index}.`
    );
  }
  return Object.freeze({
    openTimeMs: bar.openTimeMs,
    closeTimeMs: bar.closeTimeMs,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  });
}

/**
 * Computes symbol-invariant & series-order-invariant raw observation hash over 7-tuple OHLCV rows:
 * [openTimeMs, closeTimeMs, open, high, low, close, volume].
 * Defeats metadata relabelling (renaming BTC/USDT -> XBT/USDT or reordering symbol keys).
 */
export function computeRawObservationHash(
  seriesBySymbol: Readonly<Record<string, readonly ClosedOhlcvBar[]>>
): string {
  const perSeriesDigests: string[] = [];
  for (const candles of Object.values(seriesBySymbol)) {
    const tuples = candles.map((c) => [
      c.openTimeMs,
      c.closeTimeMs,
      c.open,
      c.high,
      c.low,
      c.close,
      c.volume,
    ]);
    perSeriesDigests.push(canonicalSha256Hex(tuples));
  }
  perSeriesDigests.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return canonicalSha256Hex(perSeriesDigests);
}

export function computeLabeledCandleSetHash(
  seriesBySymbol: Readonly<Record<string, readonly ClosedOhlcvBar[]>>
): string {
  const ordered: Record<string, unknown> = Object.create(null);
  const symbols = Object.keys(seriesBySymbol).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const sym of symbols) {
    const series = seriesBySymbol[sym];
    if (!series) continue;
    ordered[sym] = series.map((c) => [
      c.openTimeMs,
      c.closeTimeMs,
      c.open,
      c.high,
      c.low,
      c.close,
      c.volume,
    ]);
  }
  return canonicalSha256Hex(ordered);
}

function buildAuthenticatedBundleInternal(params: {
  producerId: string;
  exchange: string;
  marketType: string;
  dataSourceIdentity: string;
  timeframe: CanonicalTimeframe;
  series: readonly SymbolCandleSeries[];
  fetchedAtUtc?: string;
  isTestFixtureBundle: boolean;
}): TrustedCandleBundle {
  const barDurationMs = CANONICAL_TIMEFRAME_MS[params.timeframe];
  if (!params.series || params.series.length === 0) {
    throw new CandleCacheError('EMPTY_CANDLE_BUNDLE', 'At least one symbol series is required.');
  }

  const seenSymbols = new Set<string>();
  const seriesMap: Record<string, readonly ClosedOhlcvBar[]> = Object.create(null);
  const sortedSeries = [...params.series].sort((a, b) =>
    a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0
  );

  for (const entry of sortedSeries) {
    const sym = String(entry.symbol || '').trim();
    if (!sym || seenSymbols.has(sym)) {
      throw new CandleCacheError('INVALID_OR_DUPLICATE_SYMBOL', `Invalid or duplicate symbol '${sym}'.`);
    }
    seenSymbols.add(sym);
    if (!Array.isArray(entry.candles) || entry.candles.length === 0) {
      throw new CandleCacheError('EMPTY_SYMBOL_SERIES', `Series for '${sym}' has zero candles.`);
    }
    const frozenBars: ClosedOhlcvBar[] = [];
    let prev: ClosedOhlcvBar | null = null;
    for (let i = 0; i < entry.candles.length; i++) {
      const validated = validateAndFreezeBar(entry.candles[i], barDurationMs, sym, i, prev);
      frozenBars.push(validated);
      prev = validated;
    }
    seriesMap[sym] = Object.freeze(frozenBars);
  }

  const frozenSeriesMap = Object.freeze(seriesMap);
  const symbols = Object.freeze(Object.keys(frozenSeriesMap));
  const candleSetHash = computeLabeledCandleSetHash(frozenSeriesMap);
  const rawObservationHash = computeRawObservationHash(frozenSeriesMap);

  const bundle: TrustedCandleBundle = Object.freeze({
    exchange: params.exchange,
    marketType: params.marketType,
    dataSourceIdentity: params.dataSourceIdentity,
    timeframe: params.timeframe,
    barDurationMs,
    fetchedAtUtc: params.fetchedAtUtc ?? new Date().toISOString(),
    isTestFixtureBundle: params.isTestFixtureBundle,
    seriesBySymbol: frozenSeriesMap,
    symbols,
    candleSetHash,
    rawObservationHash,
  });

  TRUSTED_BUNDLE_PROVENANCE.set(bundle, {
    producerId: params.producerId,
    candleSetHash,
    rawObservationHash,
    isTestFixtureBundle: params.isTestFixtureBundle,
    createdAtMs: Date.now(),
  });

  return bundle;
}

/**
 * Production adapter bundle constructor (used by verified market data adapters such as
 * the read-only Binance Spot Testnet adapter).
 */
export function createTrustedCandleBundleFromAdapter(params: {
  producerId: string;
  exchange: string;
  marketType: string;
  dataSourceIdentity: string;
  timeframe: CanonicalTimeframe;
  series: readonly SymbolCandleSeries[];
  fetchedAtUtc?: string;
}): TrustedCandleBundle {
  return buildAuthenticatedBundleInternal({
    ...params,
    isTestFixtureBundle: false,
  });
}

/**
 * Gap 3 offline test seam: constructs a strictly validated TrustedCandleBundle
 * stamped isTestFixtureBundle: true without weakening WeakMap provenance checks.
 */
export function createTestFixtureCandleBundle(params: {
  exchange?: string;
  marketType?: string;
  dataSourceIdentity?: string;
  timeframe: CanonicalTimeframe;
  series: readonly SymbolCandleSeries[];
  fetchedAtUtc?: string;
}): TrustedCandleBundle {
  return buildAuthenticatedBundleInternal({
    producerId: 'STAGE4A_TEST_FIXTURE_PRODUCER',
    exchange: params.exchange ?? 'FIXTURE_EXCHANGE',
    marketType: params.marketType ?? 'SPOT_FIXTURE',
    dataSourceIdentity: params.dataSourceIdentity ?? 'offline-fixture://stage4a',
    timeframe: params.timeframe,
    series: params.series,
    fetchedAtUtc: params.fetchedAtUtc,
    isTestFixtureBundle: true,
  });
}

/**
 * Verifies TrustedCandleBundle authenticity against the non-exported WeakMap AND
 * recomputes its cryptographic hashes so clones, plain objects, mutated copies,
 * and deserialized JSON always fail closed.
 */
export function assertTrustedCandleBundleAuthentic(bundle: unknown): TrustedCandleBundle {
  if (!bundle || typeof bundle !== 'object') {
    throw new CandleCacheError(
      'HOLDOUT_BLOCKED_UNAUTHENTICATED_BUNDLE_PRODUCER',
      'Bundle is null or not an object.'
    );
  }
  const provenance = TRUSTED_BUNDLE_PROVENANCE.get(bundle as object);
  if (!provenance) {
    throw new CandleCacheError(
      'HOLDOUT_BLOCKED_UNAUTHENTICATED_BUNDLE_PRODUCER',
      'Candle bundle failed module-private WeakMap producer authenticity check.'
    );
  }
  const typed = bundle as TrustedCandleBundle;
  const recomputedSetHash = computeLabeledCandleSetHash(typed.seriesBySymbol);
  const recomputedRawHash = computeRawObservationHash(typed.seriesBySymbol);
  if (
    recomputedSetHash !== provenance.candleSetHash ||
    recomputedRawHash !== provenance.rawObservationHash ||
    typed.candleSetHash !== provenance.candleSetHash ||
    typed.rawObservationHash !== provenance.rawObservationHash
  ) {
    throw new CandleCacheError(
      'HOLDOUT_BLOCKED_UNAUTHENTICATED_BUNDLE_PRODUCER',
      'Candle bundle contents diverged from authenticated producer provenance hashes.'
    );
  }
  return typed;
}

/**
 * Splits an authenticated TrustedCandleBundle into 80% chronological walk-forward
 * and final 20% holdout partitions, enforcing Gap 3 multi-symbol cutoff:
 *   max(wfSeries[last].closeTimeMs) <= min(holdoutSeries[0].openTimeMs)
 */
export function splitWalkForwardAndHoldout(
  bundle: TrustedCandleBundle,
  holdoutFraction: number = 0.2
): WalkForwardHoldoutSplit {
  const verified = assertTrustedCandleBundleAuthentic(bundle);
  if (!Number.isFinite(holdoutFraction) || holdoutFraction <= 0 || holdoutFraction >= 0.5) {
    throw new CandleCacheError(
      'INVALID_HOLDOUT_FRACTION',
      'holdoutFraction must be in (0, 0.5).'
    );
  }

  const wfMap: Record<string, readonly ClosedOhlcvBar[]> = Object.create(null);
  const hoMap: Record<string, readonly ClosedOhlcvBar[]> = Object.create(null);

  let wfMinOpen = Infinity;
  let wfMaxClose = -Infinity;
  let hoMinOpen = Infinity;
  let hoMaxClose = -Infinity;

  for (const sym of verified.symbols) {
    const bars = verified.seriesBySymbol[sym];
    if (!bars) {
      throw new CandleCacheError(
        'MISSING_SYMBOL_SERIES',
        `Symbol '${sym}' missing from verified candle bundle.`
      );
    }
    const splitIdx = Math.floor(bars.length * (1 - holdoutFraction));
    if (splitIdx < 30 || bars.length - splitIdx < 10) {
      throw new CandleCacheError(
        'INSUFFICIENT_BARS_FOR_SPLIT',
        `Symbol '${sym}' has insufficient bars (${bars.length}) for chronological 80/20 split.`
      );
    }
    const wfBars = Object.freeze(bars.slice(0, splitIdx));
    const hoBars = Object.freeze(bars.slice(splitIdx));

    wfMap[sym] = wfBars;
    hoMap[sym] = hoBars;

    const wfFirst = wfBars[0];
    const wfLast = wfBars[wfBars.length - 1];
    const hoFirst = hoBars[0];
    const hoLast = hoBars[hoBars.length - 1];
    if (!wfFirst || !wfLast || !hoFirst || !hoLast) {
      throw new CandleCacheError('INSUFFICIENT_BARS_FOR_SPLIT', `Empty partition for symbol '${sym}'.`);
    }

    wfMinOpen = Math.min(wfMinOpen, wfFirst.openTimeMs);
    wfMaxClose = Math.max(wfMaxClose, wfLast.closeTimeMs);
    hoMinOpen = Math.min(hoMinOpen, hoFirst.openTimeMs);
    hoMaxClose = Math.max(hoMaxClose, hoLast.closeTimeMs);
  }

  // Gap 3: Multi-symbol shared cutoff enforcement to block cross-symbol future leakage
  if (wfMaxClose > hoMinOpen) {
    throw new CandleCacheError(
      'HOLDOUT_BLOCKED_CROSS_SYMBOL_LEAKAGE',
      `Multi-symbol cutoff violation: max(wfSeries[last].closeTimeMs)=${wfMaxClose} > min(holdoutSeries[0].openTimeMs)=${hoMinOpen}.`
    );
  }

  const frozenWf = Object.freeze(wfMap);
  const frozenHo = Object.freeze(hoMap);
  const walkForwardHash = computeLabeledCandleSetHash(frozenWf);
  const holdoutHash = computeLabeledCandleSetHash(frozenHo);
  const rawHoldoutObservationHash = computeRawObservationHash(frozenHo);

  const holdoutPartitionId = canonicalSha256Hex({
    exchange: verified.exchange,
    marketType: verified.marketType,
    timeframe: verified.timeframe,
    symbols: verified.symbols,
    holdoutStartTs: hoMinOpen,
    holdoutEndTs: hoMaxClose,
    holdoutHash,
  });

  return Object.freeze({
    walkForwardSeries: frozenWf,
    holdoutSeries: frozenHo,
    walkForwardStartTs: wfMinOpen,
    walkForwardEndTs: wfMaxClose,
    holdoutStartTs: hoMinOpen,
    holdoutEndTs: hoMaxClose,
    walkForwardHash,
    holdoutHash,
    rawHoldoutObservationHash,
    holdoutPartitionId,
  });
}
