import crypto from 'node:crypto';
import {
  TrustedCandleBundle,
  assertTrustedCandleBundleAuthentic,
  splitWalkForwardAndHoldout,
} from './candleCache.js';
import { ExchangeCostConfig, validateConfiguredCostSchedule } from './costModel.js';
import { ExactDecimalLedger, decimalFromNumber } from './decimalLedger.js';
import {
  HybridIntelligenceDiagnosticReport,
  generateHybridIntelligenceReport,
} from './hybridIntelligence.js';
import { ParsedPineParameters } from './pineParser.js';
import {
  DeflatedSharpeResult,
  LoAutocorrelationSharpeResult,
  computeDeflatedSharpeRatio,
  computeLoAutocorrelationAdjustedSharpe,
} from './quantAnalytics.js';
import { SecurityPostureReport } from './runtimeGuard.js';
import { evaluateStrategyOnSeries } from './signalEvaluator.js';
import {
  WalkForwardEvaluationResult,
  runChronologicalWalkForward,
} from './walkForwardEvaluator.js';
import {
  HermesSqliteStore,
  StoredLabCandidate,
  StoredLabRun,
} from '../server/sqliteStore.js';

export interface EvolutionLabParentStrategy {
  id: number;
  name: string;
  timeframe: string;
  params: Partial<ParsedPineParameters>;
  weights?: Record<string, number>;
}

export interface EvolutionLabCandidateResult {
  candidateId: string;
  name: string;
  parentStrategyId: number;
  timeframe: string;
  params: ParsedPineParameters;
  weights: Record<string, number>;
  walkForward: WalkForwardEvaluationResult;
  deflatedSharpe: DeflatedSharpeResult;
  loSharpe: LoAutocorrelationSharpeResult;
  ledgerConserved: boolean;
  ledgerEndingBalance: string;
  hybridReport: HybridIntelligenceDiagnosticReport;
  productionEligible: boolean;
}

export interface EvolutionLabRunResult {
  runId: string;
  parentStrategyId: number;
  timeframe: string;
  dataSource: string;
  costMode: string;
  trialCountBefore: number;
  trialCountAfter: number;
  candidates: EvolutionLabCandidateResult[];
  bestCandidateId: string | null;
  createdAtUtc: string;
}

export interface PromotionEligibilityDecision {
  allowed: boolean;
  candidateId: string;
  unmetGates: string[];
  checkedAtUtc: string;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampInt(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

function clampFloat(val: number, min: number, max: number): number {
  return Number(Math.max(min, Math.min(max, val)).toFixed(2));
}

export function normalizeBaseParams(raw: Partial<ParsedPineParameters>): ParsedPineParameters {
  const rsiPeriod = clampInt(Number(raw.rsi_period ?? 14), 5, 35);
  const rsiOversold = clampInt(Number(raw.rsi_oversold ?? 35), 15, 48);
  const rsiOverbought = clampInt(Number(raw.rsi_overbought ?? 65), 52, 85);
  const bbPeriod = clampInt(Number(raw.bb_period ?? 20), 10, 50);
  const bbStd = clampFloat(Number(raw.bb_std ?? 1.8), 1.0, 3.5);
  const emaFast = clampInt(Number(raw.ema_fast ?? 9), 3, 30);
  const emaSlow = clampInt(Number(raw.ema_slow ?? 21), emaFast + 2, 80);

  return {
    rsi_period: rsiPeriod,
    rsi_oversold: rsiOversold,
    rsi_overbought: rsiOverbought,
    bb_period: bbPeriod,
    bb_std: bbStd,
    ema_fast: emaFast,
    ema_slow: emaSlow,
  };
}

/**
 * Generates deterministic isolated parameter mutations around a parent strategy without mutating it.
 */
export function generateIsolatedCandidateParams(
  parentParams: ParsedPineParameters,
  candidateCount: number,
  seed: number
): ParsedPineParameters[] {
  const rand = mulberry32(seed);
  const out: ParsedPineParameters[] = [];
  const count = Math.max(1, Math.min(12, Math.floor(candidateCount)));

  for (let i = 0; i < count; i++) {
    if (i === 0) {
      // Candidate 0 is always the exact unmodified parent baseline for apples-to-apples benchmark
      out.push({ ...parentParams });
      continue;
    }
    const rsiPeriod = clampInt(parentParams.rsi_period + Math.round((rand() - 0.5) * 6), 5, 35);
    const rsiOversold = clampInt(parentParams.rsi_oversold + Math.round((rand() - 0.5) * 8), 15, 48);
    const rsiOverbought = clampInt(
      parentParams.rsi_overbought + Math.round((rand() - 0.5) * 8),
      52,
      85
    );
    const bbPeriod = clampInt(parentParams.bb_period + Math.round((rand() - 0.5) * 8), 10, 50);
    const bbStd = clampFloat(parentParams.bb_std + (rand() - 0.5) * 0.6, 1.0, 3.5);
    const emaFast = clampInt(parentParams.ema_fast + Math.round((rand() - 0.5) * 6), 3, 30);
    const emaSlow = clampInt(
      parentParams.ema_slow + Math.round((rand() - 0.5) * 10),
      emaFast + 2,
      80
    );

    out.push({
      rsi_period: rsiPeriod,
      rsi_oversold: rsiOversold,
      rsi_overbought: rsiOverbought,
      bb_period: bbPeriod,
      bb_std: bbStd,
      ema_fast: emaFast,
      ema_slow: emaSlow,
    });
  }

  return out;
}

/**
 * Runs an isolated Stage 4B Evolution Lab batch on a TrustedCandleBundle.
 * - Never modifies Champion #1 or db_state.json
 * - Persists exact trial count N in SQLite WAL for Deflated Sharpe Ratio (DSR)
 * - Computes Lo (2002) autocorrelation-adjusted Sharpe & exact BigInt ledger conservation
 * - Respects UNCONFIGURED_BLOCKED / TEST_FIXTURE_ONLY cost gates strictly
 */
export async function runIsolatedEvolutionLabBatch(params: {
  store: HermesSqliteStore;
  parent: EvolutionLabParentStrategy;
  bundle: TrustedCandleBundle;
  costConfig: ExchangeCostConfig;
  securityPosture: SecurityPostureReport;
  candidateCount?: number;
  seed?: number;
  enableRemoteAdvisory?: boolean;
}): Promise<EvolutionLabRunResult> {
  const verifiedBundle = assertTrustedCandleBundleAuthentic(params.bundle);
  validateConfiguredCostSchedule(params.costConfig);

  const createdAtUtc = new Date().toISOString();
  const runId = `lab_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const baseParams = normalizeBaseParams(params.parent.params);
  const baseWeights = params.parent.weights ?? { rsi_weight: 0.4, bb_weight: 0.35, ema_weight: 0.25 };
  const candidateCount = Math.max(1, Math.min(8, Math.floor(params.candidateCount ?? 4)));
  const seed = params.seed ?? 20261210;
  const latencyConfig = {
    modeledEntryLatencyMs: 300,
    modeledExitDispatchDelayMs: 120,
  };

  const trialCountBefore = params.store.getTrialCount('global');
  const trialCountAfter = params.store.incrementTrialCount(
    candidateCount,
    params.parent.name,
    'global'
  );

  // Strictly operate on the first 80% walk-forward partition ONLY (never touching the 20% holdout)
  const split = splitWalkForwardAndHoldout(verifiedBundle, 0.2);

  const paramVariants = generateIsolatedCandidateParams(baseParams, candidateCount, seed);
  const results: EvolutionLabCandidateResult[] = [];
  const storedCandidates: StoredLabCandidate[] = [];

  for (let i = 0; i < paramVariants.length; i++) {
    const candParams = paramVariants[i];
    if (!candParams) continue;

    const candidateId = `${runId}_c${i}`;
    const name =
      i === 0
        ? `${params.parent.name} [Baseline]`
        : `${params.parent.name} [Lab-v${trialCountBefore + i + 1}]`;

    const wf = runChronologicalWalkForward({
      bundle: verifiedBundle,
      strategyParams: candParams,
      latencyConfig,
      costConfig: params.costConfig,
      foldsCount: 3,
      minOosTrades: 30,
      candidatesEvaluatedCount: trialCountAfter,
      bootstrapSeed: seed + i * 97,
    });

    // Reconstruct exact OOS trade return stream across the walk-forward folds for DSR, Lo Sharpe, and exact decimal ledger
    const oosReturns: number[] = [];
    const ledger = new ExactDecimalLedger(10_000, 8);
    let tradeSeq = 0;

    for (const fold of wf.folds) {
      for (const sym of verifiedBundle.symbols) {
        const wfBars = split.walkForwardSeries[sym];
        const oosStart = fold.oosStartIndexBySymbol[sym];
        const oosEnd = fold.oosEndIndexBySymbol[sym];
        if (!wfBars || oosStart === undefined || oosEnd === undefined) continue;

        const foldTrades = evaluateStrategyOnSeries({
          symbol: sym,
          bars: wfBars,
          strategyParams: candParams,
          latencyConfig,
          costConfig: params.costConfig,
          startIndex: oosStart,
          endIndexExclusive: oosEnd,
        });

        for (const t of foldTrades) {
          oosReturns.push(t.netReturnBps / 10_000);
          tradeSeq++;
          const notionalMinor = decimalFromNumber(1_000, 8);
          const grossPnlMinor = decimalFromNumber(1_000 * (t.grossReturnBps / 10_000), 8);
          ledger.recordFill({
            refId: `${candidateId}_t${tradeSeq}`,
            asset: t.symbol,
            notionalMinor,
            grossPnlMinor,
            feeBps: t.cost.appliedFeeBpsPerSide * 2,
            spreadBps: t.cost.appliedSpreadBps,
            slippageBps: t.cost.appliedSlippageBpsPerSide * 2,
          });
        }
      }
    }
    const conservation = ledger.verifyConservation();

    const deflatedSharpe = computeDeflatedSharpeRatio({
      returns: oosReturns,
      trialCountN: trialCountAfter,
    });
    const wfElapsedMs = Math.max(
      verifiedBundle.barDurationMs,
      split.walkForwardEndTs - split.walkForwardStartTs
    );
    const wfElapsedYears = wfElapsedMs / (365.25 * 24 * 60 * 60 * 1000);
    const barsPerYearForTf = Math.max(
      12,
      Math.round((365 * 24 * 60 * 60 * 1000) / verifiedBundle.barDurationMs)
    );
    const effectivePeriodsPerYearQ =
      oosReturns.length >= 3 && wfElapsedYears > 0
        ? Math.max(2, Math.min(barsPerYearForTf, Math.round(oosReturns.length / wfElapsedYears)))
        : barsPerYearForTf;
    const loSharpe = computeLoAutocorrelationAdjustedSharpe({
      returns: oosReturns,
      periodsPerYearQ: effectivePeriodsPerYearQ,
    });

    const hybridReport = await generateHybridIntelligenceReport({
      securityPosture: params.securityPosture,
      costConfigSource: params.costConfig.configSource,
      walkForward: wf,
      enableRemoteAdvisory: Boolean(params.enableRemoteAdvisory),
    });

    const productionEligible =
      hybridReport.deterministicVerdict.productionEligible &&
      wf.productionEligible &&
      wf.costValidated &&
      !wf.isTestFixtureResult &&
      wf.status === 'PASSED_SAMPLE_GATE' &&
      deflatedSharpe.passesOverfitGate &&
      conservation.conserved;

    results.push({
      candidateId,
      name,
      parentStrategyId: params.parent.id,
      timeframe: verifiedBundle.timeframe,
      params: candParams,
      weights: baseWeights,
      walkForward: wf,
      deflatedSharpe,
      loSharpe,
      ledgerConserved: conservation.conserved,
      ledgerEndingBalance: conservation.endingBalance,
      hybridReport,
      productionEligible,
    });

    storedCandidates.push({
      candidateId,
      runId,
      parentStrategyId: params.parent.id,
      name,
      timeframe: verifiedBundle.timeframe,
      paramsJson: JSON.stringify(candParams),
      weightsJson: JSON.stringify(baseWeights),
      oosTrades: wf.totalOosTrades,
      oosWinRate: wf.netWinRate ?? 0,
      oosSharpe: deflatedSharpe.observedSharpe,
      loAdjustedSharpe: loSharpe.loAdjustedAnnualizedSharpe,
      deflatedSharpeProb: deflatedSharpe.deflatedSharpeProbability,
      trialCountN: trialCountAfter,
      costValidated: wf.costValidated,
      isTestFixtureResult: wf.isTestFixtureResult,
      productionEligible,
      overallStatus: hybridReport.deterministicVerdict.overallStatus,
      verdictHash: hybridReport.deterministicVerdict.verdictHash,
      reportJson: JSON.stringify({
        deflatedSharpe,
        loSharpe,
        ledgerConservation: conservation,
        walkForwardStatus: wf.status,
        totalOosTrades: wf.totalOosTrades,
        netWinRate: wf.netWinRate,
        meanNetReturnBps: wf.meanNetReturnBps,
        profitFactor: wf.profitFactor,
        deterministicVerdict: hybridReport.deterministicVerdict,
      }),
      createdAtUtc,
    });
  }

  results.sort((a, b) => {
    if (b.deflatedSharpe.deflatedSharpeProbability !== a.deflatedSharpe.deflatedSharpeProbability) {
      return b.deflatedSharpe.deflatedSharpeProbability - a.deflatedSharpe.deflatedSharpeProbability;
    }
    return b.loSharpe.loAdjustedAnnualizedSharpe - a.loSharpe.loAdjustedAnnualizedSharpe;
  });

  const bestCandidateId = results[0]?.candidateId ?? null;
  const runRecord: StoredLabRun = {
    runId,
    parentStrategyId: params.parent.id,
    timeframe: verifiedBundle.timeframe,
    dataSource: verifiedBundle.dataSourceIdentity,
    costMode: params.costConfig.configSource,
    candidateCount: results.length,
    bestCandidateId,
    trialCountAfter,
    createdAtUtc,
  };

  params.store.saveLabRunAndCandidates(runRecord, storedCandidates);

  return {
    runId,
    parentStrategyId: params.parent.id,
    timeframe: verifiedBundle.timeframe,
    dataSource: verifiedBundle.dataSourceIdentity,
    costMode: params.costConfig.configSource,
    trialCountBefore,
    trialCountAfter,
    candidates: results,
    bestCandidateId,
    createdAtUtc,
  };
}

/**
 * Fail-closed promotion gate: a lab candidate can NEVER promote to live production
 * unless all Stage 3 security controls, verified exchange cost schedules, OOS sample size,
 * and Deflated Sharpe overfitting checks pass.
 */
export function evaluateCandidatePromotionEligibility(params: {
  candidate: StoredLabCandidate;
  securityPosture: SecurityPostureReport;
}): PromotionEligibilityDecision {
  const unmetGates: string[] = [];

  if (!params.securityPosture.allSecurityPrerequisitesMet) {
    unmetGates.push('STAGE3_SECURITY_PREREQUISITES_UNMET');
  }
  if (!params.candidate.costValidated || params.candidate.isTestFixtureResult) {
    unmetGates.push('EXECUTION_COSTS_NOT_PRODUCTION_VERIFIED');
  }
  if (params.candidate.oosTrades < 30) {
    unmetGates.push(`INSUFFICIENT_OOS_TRADES (${params.candidate.oosTrades} < 30)`);
  }
  if (params.candidate.deflatedSharpeProb < 0.95) {
    unmetGates.push(
      `DEFLATED_SHARPE_OVERFIT_GATE_FAILED (${params.candidate.deflatedSharpeProb.toFixed(4)} < 0.95)`
    );
  }
  if (!params.candidate.productionEligible) {
    unmetGates.push('CANDIDATE_MARKED_NON_PRODUCTION_ELIGIBLE');
  }

  return {
    allowed: unmetGates.length === 0,
    candidateId: params.candidate.candidateId,
    unmetGates,
    checkedAtUtc: new Date().toISOString(),
  };
}
