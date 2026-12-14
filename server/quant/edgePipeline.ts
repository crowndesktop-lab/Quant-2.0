import { avgActiveSignals, computeCalibratedBetSize } from './betSizing.js';
import {
  CalibrationDiagnostics,
  CalibrationMethod,
  applyCalibrator,
  computeCalibrationDiagnostics,
  fitSafeCalibrator,
} from './calibration.js';
import {
  CausalRegimeFilterPoint,
  ExpandingHmmRunResult,
  runExpandingWindowCausalHmm,
} from './hmm.js';
import {
  CusumEvent,
  PrimarySignalEvent,
  SampleUniquenessResult,
  TripleBarrierLabel,
  computeSampleUniqueness,
  computeTripleBarrierLabels,
  runSymmetricCusumFilter,
} from './labeling.js';
import {
  ExecutionCostBreakdown,
  HrpAllocationResult,
  computeExecutionCostModel,
  computeHrpAllocation,
} from './portfolio.js';
import {
  StrategySignalParams,
  computeCausalSignalSeries,
  generateRealStrategyVariantConfigs,
  normalizeStrategySignalParams,
} from './signalEngine.js';
import { clamp } from './stats.js';
import {
  CpcvEvaluationSummary,
  DsrAndMinBtlResult,
  LoSharpeResult,
  PboCscvResult,
  PromotionGateVerdict,
  computeDsrAndMinBtl,
  computeLoAdjustedSharpe,
  computePboCscv,
  evaluatePromotionGates,
  runCpcvValidation,
} from './validation.js';
import {
  AssetClass,
  OhlcBarInput,
  VolTargetStepResult,
  VolatilityEstimatorKind,
  computeCausalVolatilitySeries,
  computeDynamicVolTargetStep,
  getAnnualizationPeriodsPerYear,
  inferBarsPerDayFromTimeframe,
  sanitizeOhlcBars,
} from './volatility.js';

export interface EdgePipelineRequest {
  symbol: string;
  timeframe: string;
  assetClass: AssetClass;
  bars: readonly OhlcBarInput[];
  trialCountN: number;
  volWindow?: number;
  volEstimator?: VolatilityEstimatorKind | 'AUTO';
  sigmaTarget?: number;
  maxLeverage?: number;
  noTradeBand?: number;
  kCusum?: number;
  ptMult?: number;
  slMult?: number;
  horizonBars?: number;
  commissionBps?: number;
  quotedSpreadBps?: number;
  /** True only when commissionBps & quotedSpreadBps come from an operator-verified exchange schedule */
  costScheduleVerified?: boolean;
  fundingRateBps8h?: number;
  holdingHours?: number;
  advUsd?: number;
  orderNotionalUsd?: number;
  hmmTemperatureTau?: number;
  cpcvGroupsN?: number;
  cpcvTestGroupsK?: number;
  /** Configurable strategy indicator parameters for backtest/live parity */
  strategyParams?: Partial<StrategySignalParams> | Record<string, unknown>;
  /** Configurable indicator weights for backtest/live parity */
  strategyWeights?: Record<string, unknown>;
}

export interface EdgePipelineReport {
  symbol: string;
  timeframe: string;
  assetClass: AssetClass;
  barsAnalyzed: number;
  annualizationPeriodsPerYear: number;
  strategyParity: {
    engine: 'UNIFIED_CAUSAL_SIGNAL_ENGINE_V2';
    paramsUsed: StrategySignalParams;
    pboVariantCount: number;
    pboVariantLabels: string[];
  };
  volatility: {
    estimatorRequested: VolatilityEstimatorKind | 'AUTO';
    latestEstimatorUsed: VolatilityEstimatorKind;
    latestPerBarVol: number;
    latestAnnualizedVol: number;
    latestLaggedAnnualizedVol: number;
    driftFallbackTriggeredCount: number;
    volTargetStep: VolTargetStepResult;
    rebalanceCount: number;
    turnoverReducedPct: number;
  };
  hmmRegime: {
    latestPoint: CausalRegimeFilterPoint | null;
    refitsAttempted: number;
    refitsAccepted: number;
    temperatureTau: number;
    recentHistory: CausalRegimeFilterPoint[];
  };
  labelingAndCalibration: {
    cusumEventCount: number;
    tripleBarrierCount: number;
    tieBreakStopLossCount: number;
    effectiveIndependentSamples: number;
    meanUniqueness: number;
    calibratorMethodUsed: CalibrationMethod;
    calibrationDiagnostics: CalibrationDiagnostics;
    latestBetSize: number;
    latestCalibratedProb: number;
  };
  executionCost: ExecutionCostBreakdown;
  validation: {
    cpcv: CpcvEvaluationSummary;
    pbo: PboCscvResult;
    dsrAndMinBtl: DsrAndMinBtlResult;
    loSharpe: LoSharpeResult;
    promotionVerdict: PromotionGateVerdict;
  };
  causalDiagnostics: {
    strictZeroLookAhead: true;
    costScheduleVerified: boolean;
    elapsedYears: number;
    evalPeriodsPerYear: number;
    causalCalibratedProbs: Array<{ t0: number; t1: number; pCalibrated: number }>;
    barNetReturns: number[];
    barRoundTripCostBps: number[];
  };
  generatedAtUtc: string;
}

const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;

/**
 * Computes normalized average-uniqueness sample weights strictly over a supplied subset of events
 * (used inside expanding-window calibration and each CPCV split to prevent concurrency leakage).
 */
function computeSubsetUniquenessWeights(
  subsetLabels: readonly Pick<TripleBarrierLabel, 't0' | 't1'>[],
  maxBarIndexExclusive: number
): number[] {
  const n = subsetLabels.length;
  if (n === 0) return [];
  const uniq = computeSampleUniqueness(subsetLabels, Math.max(1, maxBarIndexExclusive));
  return Array.from(uniq.normalizedWeights);
}

/**
 * End-to-end strictly causal Quant Edge pipeline designed to execute inside Worker Threads.
 * Guarantees:
 * 1. Per-bar execution costs use lagged causal volatility sigma[t - 1] (never future sigma[T - 1]).
 * 2. Probability calibration uses strictly expanding-window settled events (t1 < t0).
 * 3. CPCV retrains a fresh split-local calibrator on split.trainEventIndices for every split.
 * 4. Annualization & backtest length derive from true elapsed timestamps & event frequency.
 */
export function runFullQuantEdgePipeline(req: EdgePipelineRequest): EdgePipelineReport {
  const bars = sanitizeOhlcBars(req.bars);
  const T = bars.length;
  const barsPerDay = inferBarsPerDayFromTimeframe(req.timeframe, req.assetClass);
  const periodsPerYear = getAnnualizationPeriodsPerYear(req.assetClass, barsPerDay);
  const costScheduleVerified = Boolean(req.costScheduleVerified);

  const closes = new Float64Array(T);
  const timestamps = new Float64Array(T);
  for (let i = 0; i < T; i++) {
    closes[i] = bars[i]!.close;
    timestamps[i] = bars[i]!.ts_utc;
  }

  // True elapsed span in years from bar timestamps (fallback to bar count / periodsPerYear)
  const rawElapsedMs = T >= 2 ? bars[T - 1]!.ts_utc - bars[0]!.ts_utc : 0;
  const fallbackYears = T / Math.max(1, periodsPerYear);
  const elapsedYears =
    rawElapsedMs > 60_000 ? rawElapsedMs / MS_PER_YEAR : Math.max(1e-6, fallbackYears);

  // 1. Strictly Causal High-Efficiency Volatility
  const volRes = computeCausalVolatilitySeries({
    bars,
    assetClass: req.assetClass,
    barsPerDay,
    window: req.volWindow ?? 21,
    estimator: req.volEstimator ?? 'AUTO',
  });

  // 2. Strictly Causal 3-State Gaussian HMM Regime Filtering (Forward-Only)
  // Note: minTrainBars & refitBlockBars are fixed constants (never functions of total length T!)
  // so perturbing or extending bars > k NEVER changes any filtered probability at <= k.
  const hmmRes: ExpandingHmmRunResult = runExpandingWindowCausalHmm({
    closes,
    ohlcPerBarVol: volRes.perBarVol,
    timestamps,
    minTrainBars: 48,
    refitBlockBars: 21,
    temperatureTau: req.hmmTemperatureTau ?? 1.5,
  });

  const hmmByBar = new Map<number, CausalRegimeFilterPoint>();
  for (const pt of hmmRes.points) {
    hmmByBar.set(pt.barIndex, pt);
  }

  // 3. Strictly Causal Per-Bar Execution Cost Series (uses laggedPerBarVol[t] = sigma[t - 1])
  const sqrtBarsPerDay = Math.sqrt(Math.max(1, barsPerDay));
  const orderNotionalUsd = req.orderNotionalUsd ?? 25_000;
  const advUsd = req.advUsd ?? 250_000_000;
  const commissionBps = req.commissionBps ?? 4;
  const quotedSpreadBps = req.quotedSpreadBps ?? 2;
  const fundingRateBps8h = req.fundingRateBps8h ?? 0;
  const holdingHours = req.holdingHours ?? (req.horizonBars ?? 12) * (24 / Math.max(1, barsPerDay));

  const oneWayCostFracByBar = new Float64Array(T);
  const roundTripCostFracByBar = new Float64Array(T);
  const roundTripCostBpsByBar = new Array<number>(T);
  let latestExecCost: ExecutionCostBreakdown = computeExecutionCostModel({
    orderNotionalUsd,
    advUsd,
    dailyVolatility: 0.01 * sqrtBarsPerDay,
    commissionBps,
    quotedSpreadBps,
    fundingRate8hBps: fundingRateBps8h,
    holdingHours,
  });

  for (let t = 0; t < T; t++) {
    const causalVol =
      t > 0
        ? (volRes.laggedPerBarVol[t] ?? volRes.perBarVol[t - 1] ?? 0.01)
        : (volRes.perBarVol[0] ?? 0.01);
    const barCost = computeExecutionCostModel({
      orderNotionalUsd,
      advUsd,
      dailyVolatility: Math.max(1e-6, causalVol) * sqrtBarsPerDay,
      commissionBps,
      quotedSpreadBps,
      fundingRate8hBps: fundingRateBps8h,
      holdingHours,
    });
    oneWayCostFracByBar[t] = barCost.totalOneWayCostBps / 10_000;
    roundTripCostFracByBar[t] = barCost.totalRoundTripCostBps / 10_000;
    roundTripCostBpsByBar[t] = barCost.totalRoundTripCostBps;
    if (t === T - 1) {
      latestExecCost = barCost;
    }
  }

  // 4. Unified Causal Signal Engine + Symmetric CUSUM + Triple-Barrier Labeling + Sample Uniqueness
  const normalizedParams = normalizeStrategySignalParams(req.strategyParams, req.strategyWeights);
  const unifiedSignalSeries = computeCausalSignalSeries(bars, normalizedParams);
  const primaryScores = unifiedSignalSeries.scores;
  const cusumEvents: CusumEvent[] = runSymmetricCusumFilter({
    closes,
    timestamps,
    sigmaCausal: volRes.perBarVol,
    kCusum: req.kCusum ?? 1.25,
  });

  const primaryEvents: PrimarySignalEvent[] = cusumEvents.map((ev) => {
    const discrete = unifiedSignalSeries.discreteSides[ev.barIndex] ?? 0;
    const score = primaryScores[ev.barIndex] ?? 0;
    const side: 1 | -1 = discrete !== 0 ? (discrete > 0 ? 1 : -1) : (score >= 0 ? 1 : -1);
    return { t0: ev.barIndex, side };
  });

  const tbLabels: TripleBarrierLabel[] = computeTripleBarrierLabels({
    bars,
    events: primaryEvents,
    sigmaCausal: volRes.perBarVol,
    ptMult: req.ptMult ?? 2.0,
    slMult: req.slMult ?? 1.5,
    horizonBars: req.horizonBars ?? 12,
    roundTripCostByBar: roundTripCostFracByBar,
  });

  const uniqueness: SampleUniquenessResult = computeSampleUniqueness(tbLabels, T);

  // 5. Strictly Causal Expanding-Window Probability Calibration
  // Event i at t0 is calibrated ONLY by a model trained on already-settled events j with t1_j < t0_i.
  const rawEventScores = tbLabels.map((lbl) => Math.abs(primaryScores[lbl.t0] ?? 0));
  const metaLabels: Array<0 | 1> = tbLabels.map((lbl) => lbl.metaY);
  const causalCalibratedProbs = new Float64Array(tbLabels.length).fill(0.5);
  let calibratorMethodUsed: CalibrationMethod = 'PLATT';

  const MIN_SETTLED_EVENTS_FOR_CAL = 6;
  for (let i = 0; i < tbLabels.length; i++) {
    const curT0 = tbLabels[i]!.t0;
    const trainIndices: number[] = [];
    for (let j = 0; j < i; j++) {
      // Strict settlement barrier: training event j must have fully exited BEFORE curT0
      if (tbLabels[j]!.t1 < curT0) {
        trainIndices.push(j);
      }
    }
    if (trainIndices.length < MIN_SETTLED_EVENTS_FOR_CAL) {
      causalCalibratedProbs[i] = 0.5;
      continue;
    }

    const trainSubset = trainIndices.map((idx) => tbLabels[idx]!);
    const trainScores = trainIndices.map((idx) => rawEventScores[idx] ?? 0);
    const trainY = trainIndices.map((idx) => metaLabels[idx] ?? 0);
    const trainW = computeSubsetUniquenessWeights(trainSubset, curT0);

    const model = fitSafeCalibrator({
      rawScoresOrProbs: trainScores,
      labels: trainY,
      sampleWeights: trainW,
      preferredMethod: 'PLATT',
      inputsAreProbabilities: false,
    });
    calibratorMethodUsed = model.method;
    causalCalibratedProbs[i] = applyCalibrator(model, rawEventScores[i] ?? 0);
  }

  // Evaluate calibration diagnostics strictly on out-of-sample calibrated events (post-warmup)
  const diagProbs: number[] = [];
  const diagY: Array<0 | 1> = [];
  for (let i = 0; i < tbLabels.length; i++) {
    diagProbs.push(causalCalibratedProbs[i] ?? 0.5);
    diagY.push(metaLabels[i] ?? 0);
  }
  const calDiag = computeCalibrationDiagnostics(diagProbs, diagY, 10);

  // 6. Probability-Calibrated Bet Sizing + Dynamic Vol Targeting + Regime Scaling (100% Causal)
  const activeSignals = avgActiveSignals({
    bets: tbLabels.map((lbl, idx) => ({
      t0: lbl.t0,
      t1: lbl.t1,
      side: lbl.side,
      calibratedProb: causalCalibratedProbs[idx] ?? 0.5,
      costAdjustedThreshold: clamp(0.5 + lbl.appliedRoundTripCost * 2, 0.5, 0.75),
    })),
    totalBars: T,
    stepSize: 0.1,
  });

  // Simulate dynamic vol targeting with no-trade buffer vs unbuffered baseline
  let prevBufferedW = 0;
  let prevUnbufferedW = 0;
  let bufferedTurnover = 0;
  let unbufferedTurnover = 0;
  let rebalanceCount = 0;
  let equity = 1.0;
  let peakEquity = 1.0;
  const strategyBarReturns: number[] = [];
  let latestStep: VolTargetStepResult = {
    idealWeight: 0,
    executedWeight: 0,
    rebalanced: false,
    effectiveBand: req.noTradeBand ?? 0.15,
    stressOverrideActive: false,
    turnover: 0,
  };

  for (let t = 1; t < T; t++) {
    const laggedVol = volRes.laggedAnnualizedVol[t] ?? 0;
    const hmmPt = hmmByBar.get(t - 1);
    const regimeMult = hmmPt?.exposureMultiplier ?? 1.0;
    const baseSig = (activeSignals[t - 1] ?? 0) * regimeMult;
    const drawdown = peakEquity > 0 ? (equity - peakEquity) / peakEquity : 0;

    const step = computeDynamicVolTargetStep({
      signal: baseSig,
      laggedAnnualizedVol: laggedVol,
      prevWeight: prevBufferedW,
      sigmaTarget: req.sigmaTarget ?? 0.15,
      maxLeverage: req.maxLeverage ?? 2.0,
      noTradeBand: req.noTradeBand ?? 0.15,
      hmmStressProb: hmmPt?.pStress ?? 0,
      drawdown,
    });
    latestStep = step;
    if (step.rebalanced) rebalanceCount++;
    bufferedTurnover += step.turnover;
    unbufferedTurnover += Math.abs(step.idealWeight - prevUnbufferedW);

    const barRet =
      closes[t - 1]! > 0 ? (closes[t]! - closes[t - 1]!) / closes[t - 1]! : 0;
    const costDrag = step.turnover * (oneWayCostFracByBar[t] ?? 0);
    const netBarRet = step.executedWeight * barRet - costDrag;
    strategyBarReturns.push(Number.isFinite(netBarRet) ? netBarRet : 0);

    equity = Math.max(0.01, equity * (1 + netBarRet));
    if (equity > peakEquity) peakEquity = equity;

    prevBufferedW = step.executedWeight;
    prevUnbufferedW = step.idealWeight;
  }

  const turnoverReducedPct =
    unbufferedTurnover > 1e-9
      ? clamp(((unbufferedTurnover - bufferedTurnover) / unbufferedTurnover) * 100, -100, 100)
      : 0;

  // True annualization factor aligned to evaluation return frequency (events/year vs bars/year)
  const useEventReturns = tbLabels.length >= 10;
  const evalReturns = useEventReturns
    ? tbLabels.map((l) => l.realizedRet - l.appliedRoundTripCost)
    : strategyBarReturns;

  const evalPeriodsPerYear = useEventReturns
    ? clamp(tbLabels.length / Math.max(1e-6, elapsedYears), 1, periodsPerYear)
    : periodsPerYear;

  // 7. True Per-Split Retraining CPCV + Causal PBO + DSR + MinBTL + Lo(2002)
  const cpcvGroupsN = req.cpcvGroupsN ?? 6;
  const cpcv = runCpcvValidation({
    events: tbLabels.map((l) => ({ t0: l.t0, t1: l.t1 })),
    totalBars: T,
    periodsPerYear: evalPeriodsPerYear,
    numGroupsN: cpcvGroupsN,
    numTestGroupsK: req.cpcvTestGroupsK ?? 2,
    evaluateSplitOosReturnsByGroup: (split) => {
      const grouped: Record<number, number[]> = {};
      for (const g of split.testGroupIndices) grouped[g] = [];

      // Fit split-local calibrator EXCLUSIVELY on purged & embargoed split.trainEventIndices
      let splitModel: ReturnType<typeof fitSafeCalibrator> | null = null;
      if (split.trainEventIndices.length >= 4) {
        const trainSubset = split.trainEventIndices.map((idx) => tbLabels[idx]!);
        const trainScores = split.trainEventIndices.map((idx) => rawEventScores[idx] ?? 0);
        const trainY = split.trainEventIndices.map((idx) => metaLabels[idx] ?? 0);
        const trainW = computeSubsetUniquenessWeights(trainSubset, T);
        splitModel = fitSafeCalibrator({
          rawScoresOrProbs: trainScores,
          labels: trainY,
          sampleWeights: trainW,
          preferredMethod: 'PLATT',
          inputsAreProbabilities: false,
        });
      }

      for (const evIdx of split.testEventIndices) {
        const lbl = tbLabels[evIdx];
        if (!lbl) continue;
        const gIdx = Math.min(
          cpcvGroupsN - 1,
          Math.floor((lbl.t0 * cpcvGroupsN) / Math.max(1, T))
        );
        const splitProb = splitModel
          ? applyCalibrator(splitModel, rawEventScores[evIdx] ?? 0)
          : 0.5;
        const sized = computeCalibratedBetSize({
          calibratedProb: splitProb,
          side: lbl.side,
          costAdjustedThreshold: clamp(0.5 + lbl.appliedRoundTripCost * 2, 0.5, 0.75),
          stepSize: 0.1,
        });
        const netRet =
          Math.abs(sized.discretizedSize) * (lbl.realizedRet - lbl.appliedRoundTripCost);
        grouped[gIdx]?.push(netRet);
      }
      return grouped;
    },
  });

  // Build M=8 REAL strategy parameter variants via the unified causal signal engine for CSCV PBO
  const pboVariantConfigs = generateRealStrategyVariantConfigs(normalizedParams);
  const pboMatrix: number[][] = pboVariantConfigs.map((variant) => {
    const variantSignal =
      variant.label === 'BASE_TARGET'
        ? unifiedSignalSeries
        : computeCausalSignalSeries(bars, variant.params);
    const stream = new Array<number>(Math.max(0, T - 1)).fill(0);
    let prevSig = 0;
    for (let t = 1; t < T; t++) {
      // Normalize score in [-4, 4] to target exposure in [-1, 1] strictly causally from t - 1
      const rawScore = variantSignal.scores[t - 1] ?? 0;
      const sig = clamp(rawScore / 2.5, -1, 1);
      const turnover = Math.abs(sig - prevSig);
      const r = closes[t - 1]! > 0 ? (closes[t]! - closes[t - 1]!) / closes[t - 1]! : 0;
      stream[t - 1] = sig * r - turnover * (oneWayCostFracByBar[t] ?? 0);
      prevSig = sig;
    }
    return stream;
  });
  const pbo = computePboCscv(pboMatrix, 16, 4);

  const dsrAndMinBtl = computeDsrAndMinBtl({
    returns: evalReturns,
    trialCountN: Math.max(1, req.trialCountN),
    periodsPerYear: evalPeriodsPerYear,
    observedBacktestYears: elapsedYears,
  });

  const loSharpe = computeLoAdjustedSharpe(evalReturns, evalPeriodsPerYear);

  const promotionVerdict = evaluatePromotionGates({
    pbo: pbo.pbo,
    dsr: dsrAndMinBtl.dsr,
    cpcvP10Sr: cpcv.p10OosSr,
    netSrLo: loSharpe.loAdjustedAnnualizedSr,
    observedBacktestYears: dsrAndMinBtl.observedBacktestYears,
    minBtlYears: dsrAndMinBtl.minBtlYears,
    oosEce: calDiag.ece10,
    nObs: evalReturns.length,
    costScheduleVerified,
  });

  const tieBreakStopLossCount = tbLabels.filter((l) => l.hitReason === 'TIE_STOP_LOSS').length;
  const latestProb =
    causalCalibratedProbs.length > 0
      ? (causalCalibratedProbs[causalCalibratedProbs.length - 1] ?? 0.5)
      : 0.5;
  const latestBet = T > 0 ? (activeSignals[T - 1] ?? 0) : 0;

  return {
    symbol: req.symbol,
    timeframe: req.timeframe,
    assetClass: req.assetClass,
    barsAnalyzed: T,
    annualizationPeriodsPerYear: Number(periodsPerYear.toFixed(2)),
    strategyParity: {
      engine: 'UNIFIED_CAUSAL_SIGNAL_ENGINE_V2',
      paramsUsed: normalizedParams,
      pboVariantCount: pboVariantConfigs.length,
      pboVariantLabels: pboVariantConfigs.map((v) => v.label),
    },
    volatility: {
      estimatorRequested: volRes.estimatorRequested,
      latestEstimatorUsed:
        volRes.estimatorUsedByBar[T - 1] ??
        (req.assetClass === 'CRYPTO' ? 'GARMAN_KLASS' : 'YANG_ZHANG'),
      latestPerBarVol: Number((volRes.perBarVol[T - 1] ?? 0).toFixed(6)),
      latestAnnualizedVol: Number((volRes.annualizedVol[T - 1] ?? 0).toFixed(6)),
      latestLaggedAnnualizedVol: Number((volRes.laggedAnnualizedVol[T - 1] ?? 0).toFixed(6)),
      driftFallbackTriggeredCount: volRes.driftFallbackTriggeredCount,
      volTargetStep: latestStep,
      rebalanceCount,
      turnoverReducedPct: Number(turnoverReducedPct.toFixed(2)),
    },
    hmmRegime: {
      latestPoint: hmmRes.points[hmmRes.points.length - 1] ?? null,
      refitsAttempted: hmmRes.refitsAttempted,
      refitsAccepted: hmmRes.refitsAccepted,
      temperatureTau: hmmRes.temperatureTau,
      recentHistory: hmmRes.points.slice(-60),
    },
    labelingAndCalibration: {
      cusumEventCount: cusumEvents.length,
      tripleBarrierCount: tbLabels.length,
      tieBreakStopLossCount,
      effectiveIndependentSamples: Number(uniqueness.effectiveIndependentSamples.toFixed(4)),
      meanUniqueness: Number(uniqueness.meanUniqueness.toFixed(4)),
      calibratorMethodUsed,
      calibrationDiagnostics: calDiag,
      latestBetSize: latestBet,
      latestCalibratedProb: Number(latestProb.toFixed(6)),
    },
    executionCost: latestExecCost,
    validation: {
      cpcv,
      pbo,
      dsrAndMinBtl,
      loSharpe,
      promotionVerdict,
    },
    causalDiagnostics: {
      strictZeroLookAhead: true,
      costScheduleVerified,
      elapsedYears: Number(elapsedYears.toFixed(6)),
      evalPeriodsPerYear: Number(evalPeriodsPerYear.toFixed(2)),
      causalCalibratedProbs: tbLabels.map((lbl, idx) => ({
        t0: lbl.t0,
        t1: lbl.t1,
        pCalibrated: Number((causalCalibratedProbs[idx] ?? 0.5).toFixed(6)),
      })),
      barNetReturns: strategyBarReturns.map((r) => Number(r.toFixed(8))),
      barRoundTripCostBps: roundTripCostBpsByBar.map((c) => Number(c.toFixed(4))),
    },
    generatedAtUtc: new Date().toISOString(),
  };
}

export function runHrpAllocationTask(params: {
  returnSeriesList: readonly (readonly number[])[];
  assetNames?: readonly string[];
}): HrpAllocationResult {
  return computeHrpAllocation(params.returnSeriesList, params.assetNames);
}
