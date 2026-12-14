import crypto from 'crypto';
import { canonicalSha256Hex } from './canonicalJson.js';
import {
  CanonicalTimeframe,
  TrustedCandleBundle,
  assertTrustedCandleBundleAuthentic,
  splitWalkForwardAndHoldout,
} from './candleCache.js';
import { ExchangeCostConfig, computeCostConfigHash, validateConfiguredCostSchedule } from './costModel.js';
import { finalizeHoldoutInspection, reserveHoldoutInspection } from './holdoutLedger.js';
import { ParsedPineParameters } from './pineParser.js';
import { FsSyncHooks } from './persistence.js';
import {
  EvaluatedBarTrade,
  LatencyModelConfig,
  evaluateStrategyOnSeries,
} from './signalEvaluator.js';

export const EVALUATOR_VERSION = 'stage4a-rev14-v1';

export interface ConfidenceInterval {
  readonly lower: number;
  readonly upper: number;
  readonly level: 0.95;
}

export interface FoldEvaluationSummary {
  readonly foldIndex: number;
  readonly trainEndIndexBySymbol: Record<string, number>;
  readonly oosStartIndexBySymbol: Record<string, number>;
  readonly oosEndIndexBySymbol: Record<string, number>;
  readonly tradeCount: number;
  readonly netWins: number;
  readonly netWinRate: number | null;
  readonly meanNetReturnBps: number | null;
}

export interface BreakdownBucket {
  readonly key: string;
  readonly trades: number;
  readonly netWins: number;
  readonly netWinRate: number;
  readonly meanNetReturnBps: number;
}

export interface WalkForwardEvaluationResult {
  readonly status: 'PASSED_SAMPLE_GATE' | 'INSUFFICIENT_SAMPLE_REJECTED';
  readonly foldsCount: number;
  readonly candidatesEvaluatedCount: number;
  readonly totalOosTrades: number;
  readonly netWins: number;
  readonly netWinRate: number | null;
  readonly grossWinRate: number | null;
  readonly meanNetReturnBps: number | null;
  readonly profitFactor: number | null;
  readonly wilson95Ci: ConfidenceInterval | null;
  readonly bootstrapMeanBps95Ci: ConfidenceInterval | null;
  readonly folds: readonly FoldEvaluationSummary[];
  readonly byPair: readonly BreakdownBucket[];
  readonly byRegime: readonly BreakdownBucket[];
  readonly timeframe: CanonicalTimeframe;
  readonly isTestFixtureResult: boolean;
  readonly costValidated: boolean;
  readonly productionEligible: boolean;
}

export interface FrozenEvaluationSpec {
  readonly evaluatorVersion: string;
  readonly evaluatorCodeHash: string;
  readonly exchange: string;
  readonly marketType: string;
  readonly dataSourceIdentity: string;
  readonly symbols: readonly string[];
  readonly timeframe: CanonicalTimeframe;
  readonly walkForwardStartTs: number;
  readonly walkForwardEndTs: number;
  readonly walkForwardHash: string;
  readonly holdoutStartTs: number;
  readonly holdoutEndTs: number;
  readonly holdoutHash: string;
  readonly holdoutPartitionId: string;
  readonly rawHoldoutObservationHash: string;
  readonly strategyId: number;
  readonly strategyName: string;
  readonly strategyParams: ParsedPineParameters;
  readonly thresholds: Record<string, number>;
  readonly latencyConfig: LatencyModelConfig;
  readonly costConfigHash: string;
  readonly specFreezeHash: string;
}

export interface HoldoutInspectionResult {
  readonly reservationId: string;
  readonly frozenSpec: FrozenEvaluationSpec;
  readonly totalTrades: number;
  readonly netWins: number;
  readonly netWinRate: number | null;
  readonly meanNetReturnBps: number | null;
  readonly wilson95Ci: ConfidenceInterval | null;
  readonly bootstrapMeanBps95Ci: ConfidenceInterval | null;
  readonly byPair: readonly BreakdownBucket[];
  readonly byRegime: readonly BreakdownBucket[];
  readonly isTestFixtureResult: boolean;
  readonly costValidated: boolean;
  readonly productionEligible: boolean;
  readonly ledgerEntryIndex: number;
}

export class WalkForwardError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'WalkForwardError';
    this.code = code;
  }
}

export function computeWilson95Ci(wins: number, total: number): ConfidenceInterval | null {
  if (total <= 0) return null;
  const z = 1.959963984540054;
  const p = wins / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    lower: Math.max(0, Number((center - margin).toFixed(6))),
    upper: Math.min(1, Number((center + margin).toFixed(6))),
    level: 0.95,
  };
}

// Seeded deterministic Mulberry32 PRNG (zero Math.random()!)
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeSeededBootstrapMeanCi(
  values: readonly number[],
  options?: { seed?: number; iterations?: number }
): ConfidenceInterval | null {
  if (values.length === 0) return null;
  const rand = mulberry32(options?.seed ?? 20261210);
  const iterations = options?.iterations ?? 400;
  const n = values.length;
  const means: number[] = new Array(iterations);

  for (let b = 0; b < iterations; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += values[Math.floor(rand() * n)] ?? 0;
    }
    means[b] = sum / n;
  }
  means.sort((a, b) => a - b);
  const loIdx = Math.floor(0.025 * (iterations - 1));
  const hiIdx = Math.ceil(0.975 * (iterations - 1));
  const loVal = means[loIdx] ?? 0;
  const hiVal = means[hiIdx] ?? 0;
  return {
    lower: Number(loVal.toFixed(4)),
    upper: Number(hiVal.toFixed(4)),
    level: 0.95,
  };
}

function summarizeBuckets(
  trades: readonly EvaluatedBarTrade[],
  keyFn: (t: EvaluatedBarTrade) => string
): BreakdownBucket[] {
  const map = new Map<string, EvaluatedBarTrade[]>();
  for (const t of trades) {
    const k = keyFn(t);
    const list = map.get(k);
    if (list) list.push(t);
    else map.set(k, [t]);
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, list]) => {
      const wins = list.filter((t) => t.netWin).length;
      const meanBps = list.reduce((acc, t) => acc + t.netReturnBps, 0) / list.length;
      return {
        key,
        trades: list.length,
        netWins: wins,
        netWinRate: Number((wins / list.length).toFixed(6)),
        meanNetReturnBps: Number(meanBps.toFixed(4)),
      };
    });
}

function computeProfitFactor(trades: readonly EvaluatedBarTrade[]): number | null {
  if (trades.length === 0) return null;
  let grossProfit = 0;
  let grossLoss = 0;
  for (const t of trades) {
    if (t.netReturnBps > 0) grossProfit += t.netReturnBps;
    else if (t.netReturnBps < 0) grossLoss += -t.netReturnBps;
  }
  if (grossLoss === 0) return grossProfit > 0 ? 999 : 0;
  return Number((grossProfit / grossLoss).toFixed(4));
}

export function runChronologicalWalkForward(params: {
  bundle: TrustedCandleBundle;
  strategyParams: ParsedPineParameters;
  latencyConfig: LatencyModelConfig;
  costConfig: ExchangeCostConfig;
  foldsCount?: number;
  minOosTrades?: number;
  candidatesEvaluatedCount?: number;
  bootstrapSeed?: number;
}): WalkForwardEvaluationResult {
  const verifiedBundle = assertTrustedCandleBundleAuthentic(params.bundle);
  validateConfiguredCostSchedule(params.costConfig);

  const foldsCount = params.foldsCount ?? 3;
  const minOosTrades = params.minOosTrades ?? 30;
  const candidatesEvaluatedCount = params.candidatesEvaluatedCount ?? 1;

  if (!Number.isInteger(foldsCount) || foldsCount < 3) {
    throw new WalkForwardError(
      'INSUFFICIENT_FOLDS_REJECTED',
      `Walk-forward requires >= 3 chronological folds (got ${foldsCount}).`
    );
  }
  if (!Number.isInteger(candidatesEvaluatedCount) || candidatesEvaluatedCount < 1) {
    throw new WalkForwardError('INVALID_CANDIDATES_COUNT', 'candidatesEvaluatedCount must be >= 1.');
  }

  // Strictly operate on the first 80% partition ONLY
  const split = splitWalkForwardAndHoldout(verifiedBundle, 0.2);

  const foldSummaries: FoldEvaluationSummary[] = [];
  const allOosTrades: EvaluatedBarTrade[] = [];

  for (let fold = 0; fold < foldsCount; fold++) {
    const trainEndIndexBySymbol: Record<string, number> = {};
    const oosStartIndexBySymbol: Record<string, number> = {};
    const oosEndIndexBySymbol: Record<string, number> = {};
    const foldTrades: EvaluatedBarTrade[] = [];

    for (const sym of verifiedBundle.symbols) {
      const wfBars = split.walkForwardSeries[sym];
      if (!wfBars) {
        throw new WalkForwardError('MISSING_SYMBOL_SERIES', `Missing walk-forward bars for '${sym}'.`);
      }
      const warmup = Math.max(
        params.strategyParams.rsi_period + 2,
        params.strategyParams.bb_period,
        params.strategyParams.ema_slow,
        15
      );
      const evaluableLen = wfBars.length - warmup - 1;
      if (evaluableLen < foldsCount * 5) {
        throw new WalkForwardError(
          'INSUFFICIENT_WF_BARS',
          `Symbol '${sym}' has too few walk-forward bars (${wfBars.length}) for ${foldsCount} folds.`
        );
      }
      // Expanding-window chronological folds with 1-bar embargo gap
      const segmentSize = Math.floor(evaluableLen / (foldsCount + 1));
      const trainEnd = warmup + segmentSize * (fold + 1);
      const oosStart = trainEnd + 1; // 1-bar embargo matching 1x TF hold
      const oosEnd = fold === foldsCount - 1 ? wfBars.length - 1 : Math.min(wfBars.length - 1, oosStart + segmentSize);

      trainEndIndexBySymbol[sym] = trainEnd;
      oosStartIndexBySymbol[sym] = oosStart;
      oosEndIndexBySymbol[sym] = oosEnd;

      const trades = evaluateStrategyOnSeries({
        symbol: sym,
        bars: wfBars,
        strategyParams: params.strategyParams,
        latencyConfig: params.latencyConfig,
        costConfig: params.costConfig,
        startIndex: oosStart,
        endIndexExclusive: oosEnd,
      });
      foldTrades.push(...trades);
    }

    allOosTrades.push(...foldTrades);
    const foldWins = foldTrades.filter((t) => t.netWin).length;
    foldSummaries.push({
      foldIndex: fold + 1,
      trainEndIndexBySymbol,
      oosStartIndexBySymbol,
      oosEndIndexBySymbol,
      tradeCount: foldTrades.length,
      netWins: foldWins,
      netWinRate: foldTrades.length > 0 ? Number((foldWins / foldTrades.length).toFixed(6)) : null,
      meanNetReturnBps:
        foldTrades.length > 0
          ? Number(
              (foldTrades.reduce((a, t) => a + t.netReturnBps, 0) / foldTrades.length).toFixed(4)
            )
          : null,
    });
  }

  const totalOosTrades = allOosTrades.length;
  const netWins = allOosTrades.filter((t) => t.netWin).length;
  const grossWins = allOosTrades.filter((t) => t.grossWin).length;
  const isFixture =
    verifiedBundle.isTestFixtureBundle || params.costConfig.configSource === 'TEST_FIXTURE_ONLY';
  const costValidated = params.costConfig.configSource === 'OPERATOR_VERIFIED_SCHEDULE';

  return {
    status: totalOosTrades >= minOosTrades ? 'PASSED_SAMPLE_GATE' : 'INSUFFICIENT_SAMPLE_REJECTED',
    foldsCount,
    candidatesEvaluatedCount,
    totalOosTrades,
    netWins,
    netWinRate: totalOosTrades > 0 ? Number((netWins / totalOosTrades).toFixed(6)) : null,
    grossWinRate: totalOosTrades > 0 ? Number((grossWins / totalOosTrades).toFixed(6)) : null,
    meanNetReturnBps:
      totalOosTrades > 0
        ? Number(
            (allOosTrades.reduce((a, t) => a + t.netReturnBps, 0) / totalOosTrades).toFixed(4)
          )
        : null,
    profitFactor: computeProfitFactor(allOosTrades),
    wilson95Ci: computeWilson95Ci(netWins, totalOosTrades),
    bootstrapMeanBps95Ci: computeSeededBootstrapMeanCi(
      allOosTrades.map((t) => t.netReturnBps),
      { seed: params.bootstrapSeed }
    ),
    folds: foldSummaries,
    byPair: summarizeBuckets(allOosTrades, (t) => t.symbol),
    byRegime: summarizeBuckets(allOosTrades, (t) => t.regime),
    timeframe: verifiedBundle.timeframe,
    isTestFixtureResult: isFixture,
    costValidated,
    productionEligible: !isFixture && costValidated && totalOosTrades >= minOosTrades,
  };
}

export function buildFrozenEvaluationSpec(params: {
  bundle: TrustedCandleBundle;
  strategyId: number;
  strategyName: string;
  strategyParams: ParsedPineParameters;
  thresholds: Record<string, number>;
  latencyConfig: LatencyModelConfig;
  costConfig: ExchangeCostConfig;
  evaluatorCodeHash?: string;
}): FrozenEvaluationSpec {
  const verifiedBundle = assertTrustedCandleBundleAuthentic(params.bundle);
  validateConfiguredCostSchedule(params.costConfig);
  const split = splitWalkForwardAndHoldout(verifiedBundle, 0.2);
  const costConfigHash = computeCostConfigHash(params.costConfig);
  const evaluatorCodeHash =
    params.evaluatorCodeHash ??
    canonicalSha256Hex({ evaluatorVersion: EVALUATOR_VERSION, holdoutFraction: 0.2 });

  const unsignedSpec: Omit<FrozenEvaluationSpec, 'specFreezeHash'> = {
    evaluatorVersion: EVALUATOR_VERSION,
    evaluatorCodeHash,
    exchange: verifiedBundle.exchange,
    marketType: verifiedBundle.marketType,
    dataSourceIdentity: verifiedBundle.dataSourceIdentity,
    symbols: verifiedBundle.symbols,
    timeframe: verifiedBundle.timeframe,
    walkForwardStartTs: split.walkForwardStartTs,
    walkForwardEndTs: split.walkForwardEndTs,
    walkForwardHash: split.walkForwardHash,
    holdoutStartTs: split.holdoutStartTs,
    holdoutEndTs: split.holdoutEndTs,
    holdoutHash: split.holdoutHash,
    holdoutPartitionId: split.holdoutPartitionId,
    rawHoldoutObservationHash: split.rawHoldoutObservationHash,
    strategyId: params.strategyId,
    strategyName: params.strategyName,
    strategyParams: params.strategyParams,
    thresholds: params.thresholds,
    latencyConfig: params.latencyConfig,
    costConfigHash,
  };

  return Object.freeze({
    ...unsignedSpec,
    specFreezeHash: canonicalSha256Hex(unsignedSpec),
  });
}

/**
 * Single-use final 20% holdout inspection gated through HoldoutInspectionLedger:
 * 1. Authenticates TrustedCandleBundle & multi-symbol cutoff
 * 2. Freezes FrozenEvaluationSpec
 * 3. Durably writes INSPECTION_RESERVED BEFORE any holdout computation
 * 4. Computes holdout metrics and durably writes INSPECTION_COMPLETED (or INSPECTION_ABORTED on failure)
 */
export function executeFrozenHoldoutInspection(params: {
  ledgerDir: string;
  bundle: TrustedCandleBundle;
  strategyId: number;
  strategyName: string;
  strategyParams: ParsedPineParameters;
  thresholds: Record<string, number>;
  latencyConfig: LatencyModelConfig;
  costConfig: ExchangeCostConfig;
  evaluatorCodeHash?: string;
  bootstrapSeed?: number;
  hooks?: FsSyncHooks;
}): HoldoutInspectionResult {
  const verifiedBundle = assertTrustedCandleBundleAuthentic(params.bundle);
  const frozenSpec = buildFrozenEvaluationSpec({
    bundle: verifiedBundle,
    strategyId: params.strategyId,
    strategyName: params.strategyName,
    strategyParams: params.strategyParams,
    thresholds: params.thresholds,
    latencyConfig: params.latencyConfig,
    costConfig: params.costConfig,
    evaluatorCodeHash: params.evaluatorCodeHash,
  });

  const reservationId = `res-${crypto.randomBytes(8).toString('hex')}`;

  // Pre-computation durable reservation (fails closed on duplicate partition OR relabelled raw hash)
  reserveHoldoutInspection({
    ledgerDir: params.ledgerDir,
    reservationId,
    holdoutPartitionId: frozenSpec.holdoutPartitionId,
    rawHoldoutObservationHash: frozenSpec.rawHoldoutObservationHash,
    specFreezeHash: frozenSpec.specFreezeHash,
    metadata: {
      strategyId: frozenSpec.strategyId,
      strategyName: frozenSpec.strategyName,
      timeframe: frozenSpec.timeframe,
    },
    hooks: params.hooks,
  });

  try {
    const split = splitWalkForwardAndHoldout(verifiedBundle, 0.2);
    const allHoldoutTrades: EvaluatedBarTrade[] = [];

    for (const sym of verifiedBundle.symbols) {
      // Combine WF history solely for causal indicator warmup, evaluating trades strictly on holdout indices
      const fullBars = verifiedBundle.seriesBySymbol[sym];
      const wfBars = split.walkForwardSeries[sym];
      if (!fullBars || !wfBars) {
        throw new WalkForwardError('MISSING_SYMBOL_SERIES', `Missing holdout series for '${sym}'.`);
      }
      const holdoutStartIdx = wfBars.length;
      const trades = evaluateStrategyOnSeries({
        symbol: sym,
        bars: fullBars,
        strategyParams: params.strategyParams,
        latencyConfig: params.latencyConfig,
        costConfig: params.costConfig,
        startIndex: holdoutStartIdx,
        endIndexExclusive: fullBars.length - 1,
      });
      allHoldoutTrades.push(...trades);
    }

    const totalTrades = allHoldoutTrades.length;
    const netWins = allHoldoutTrades.filter((t) => t.netWin).length;
    const meanNetReturnBps =
      totalTrades > 0
        ? Number(
            (allHoldoutTrades.reduce((a, t) => a + t.netReturnBps, 0) / totalTrades).toFixed(4)
          )
        : null;

    const finalized = finalizeHoldoutInspection({
      ledgerDir: params.ledgerDir,
      reservationId,
      outcome: 'INSPECTION_COMPLETED',
      holdoutPartitionId: frozenSpec.holdoutPartitionId,
      rawHoldoutObservationHash: frozenSpec.rawHoldoutObservationHash,
      specFreezeHash: frozenSpec.specFreezeHash,
      metadata: {
        totalTrades,
        netWins,
        meanNetReturnBps,
      },
      hooks: params.hooks,
    });

    const isFixture =
      verifiedBundle.isTestFixtureBundle || params.costConfig.configSource === 'TEST_FIXTURE_ONLY';
    const costValidated = params.costConfig.configSource === 'OPERATOR_VERIFIED_SCHEDULE';

    return {
      reservationId,
      frozenSpec,
      totalTrades,
      netWins,
      netWinRate: totalTrades > 0 ? Number((netWins / totalTrades).toFixed(6)) : null,
      meanNetReturnBps,
      wilson95Ci: computeWilson95Ci(netWins, totalTrades),
      bootstrapMeanBps95Ci: computeSeededBootstrapMeanCi(
        allHoldoutTrades.map((t) => t.netReturnBps),
        { seed: params.bootstrapSeed }
      ),
      byPair: summarizeBuckets(allHoldoutTrades, (t) => t.symbol),
      byRegime: summarizeBuckets(allHoldoutTrades, (t) => t.regime),
      isTestFixtureResult: isFixture,
      costValidated,
      productionEligible: !isFixture && costValidated && totalTrades > 0,
      ledgerEntryIndex: finalized.entry.index,
    };
  } catch (err: any) {
    finalizeHoldoutInspection({
      ledgerDir: params.ledgerDir,
      reservationId,
      outcome: 'INSPECTION_ABORTED',
      holdoutPartitionId: frozenSpec.holdoutPartitionId,
      rawHoldoutObservationHash: frozenSpec.rawHoldoutObservationHash,
      specFreezeHash: frozenSpec.specFreezeHash,
      metadata: { error: err?.message ?? String(err) },
      hooks: params.hooks,
    });
    throw err;
  }
}
