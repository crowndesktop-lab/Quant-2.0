import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuantDatabase, toMicroUnits } from '../server/db/database.js';
import { avgActiveSignals, computeCalibratedBetSize, discreteSignal } from '../server/quant/betSizing.js';
import {
  applyCalibrator,
  computeCalibrationDiagnostics,
  fitBetaCalibrator,
  fitIsotonicCalibrator,
  fitPlattCalibrator,
  fitSafeCalibrator,
} from '../server/quant/calibration.js';
import { runFullQuantEdgePipeline } from '../server/quant/edgePipeline.js';
import { runExpandingWindowCausalHmm } from '../server/quant/hmm.js';
import { computeCausalSignalSeries } from '../server/quant/signalEngine.js';
import { computeOhlcvParityFeatureSeries } from '../src/engine/signalEvaluator.js';
import { HermesSqliteStore } from '../src/server/sqliteStore.js';
import {
  computeSampleUniqueness,
  computeTripleBarrierLabels,
  runSymmetricCusumFilter,
} from '../server/quant/labeling.js';
import {
  computeExecutionCostModel,
  computeHrpAllocation,
  computeLedoitWolfCovariance,
} from '../server/quant/portfolio.js';
import { normalCdf, normalInvCdf } from '../server/quant/stats.js';
import {
  buildCpcvPlan,
  computeDsrAndMinBtl,
  computeLoAdjustedSharpe,
  computePboCscv,
  evaluatePromotionGates,
  runCpcvValidation,
} from '../server/quant/validation.js';
import {
  OhlcBarInput,
  computeCausalVolatilitySeries,
  computeDynamicVolTargetStep,
  getAnnualizationPeriodsPerYear,
  sanitizeOhlcBars,
} from '../server/quant/volatility.js';
import { QuantWorkerPool } from '../server/workers/quantPool.js';

function makeDeterministicBars(
  count: number,
  options?: { driftPerBar?: number; volScale?: number; startPrice?: number }
): OhlcBarInput[] {
  const drift = options?.driftPerBar ?? 0.0004;
  const volScale = options?.volScale ?? 0.008;
  let price = options?.startPrice ?? 50_000;
  let seed = 421337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const randNormal = () => {
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const bars: OhlcBarInput[] = [];
  const startTs = 1_700_000_000_000;
  for (let i = 0; i < count; i++) {
    // Inject a regime shift mid-series for realistic HMM testing
    const regimeVol = i >= Math.floor(count * 0.55) && i < Math.floor(count * 0.8) ? volScale * 2.8 : volScale;
    const open = price;
    const ret = drift + randNormal() * regimeVol;
    const close = Math.max(1, open * Math.exp(ret));
    const wickUp = Math.abs(randNormal()) * regimeVol * 0.7;
    const wickDown = Math.abs(randNormal()) * regimeVol * 0.7;
    const high = Math.max(open, close) * (1 + wickUp);
    const low = Math.max(0.5, Math.min(open, close) * (1 - wickDown));
    bars.push({
      ts_utc: startTs + i * 15 * 60 * 1000,
      open,
      high,
      low,
      close,
      volume: 100 + rand() * 500,
    });
    price = close;
  }
  return bars;
}

test('Stats: normalCdf and Acklam normalInvCdf invert accurately across domain and clamp extremes', () => {
  for (const p of [1e-6, 0.01, 0.05, 0.25, 0.5, 0.75, 0.95, 0.99, 1 - 1e-6]) {
    const z = normalInvCdf(p);
    const pBack = normalCdf(z);
    assert.ok(Math.abs(pBack - p) < 1e-5, `Inversion mismatch at p=${p}: got ${pBack}`);
  }
  assert.ok(Number.isFinite(normalInvCdf(0)));
  assert.ok(Number.isFinite(normalInvCdf(1)));
  assert.ok(normalInvCdf(0) < -7);
  assert.ok(normalInvCdf(1) > 7);
});

test('Zero Look-Ahead Bias: Causal Volatility series is bit-for-bit invariant to future bar perturbations', () => {
  const baseBars = makeDeterministicBars(180);
  const cutoff = 110;
  const perturbedBars = baseBars.map((b, i) =>
    i <= cutoff
      ? { ...b }
      : {
          ...b,
          open: b.open * 4.5,
          high: b.high * 9.0,
          low: b.low * 0.15,
          close: b.close * 6.0,
        }
  );

  const volA = computeCausalVolatilitySeries({
    bars: baseBars,
    assetClass: 'CRYPTO',
    barsPerDay: 96,
    window: 21,
    estimator: 'AUTO',
  });
  const volB = computeCausalVolatilitySeries({
    bars: perturbedBars,
    assetClass: 'CRYPTO',
    barsPerDay: 96,
    window: 21,
    estimator: 'AUTO',
  });

  for (let i = 0; i <= cutoff; i++) {
    assert.equal(volA.perBarVol[i], volB.perBarVol[i], `Look-ahead leak in perBarVol at bar ${i}`);
    assert.equal(
      volA.laggedAnnualizedVol[i],
      volB.laggedAnnualizedVol[i],
      `Look-ahead leak in laggedAnnualizedVol at bar ${i}`
    );
    assert.equal(
      volA.estimatorUsedByBar[i],
      volB.estimatorUsedByBar[i],
      `Look-ahead leak in estimator selection at bar ${i}`
    );
  }
});

test('Zero Look-Ahead Bias: Expanding-Window Forward-Only HMM is strictly invariant to future bar perturbations', () => {
  const baseBars = makeDeterministicBars(210);
  const cutoff = 135;
  const perturbedBars = baseBars.map((b, i) =>
    i <= cutoff
      ? { ...b }
      : {
          ...b,
          open: b.open * 3.2,
          high: b.high * 5.4,
          low: b.low * 0.25,
          close: b.close * 4.1,
        }
  );

  const runHmm = (bars: OhlcBarInput[]) => {
    const vol = computeCausalVolatilitySeries({
      bars,
      assetClass: 'CRYPTO',
      barsPerDay: 96,
      window: 21,
      estimator: 'AUTO',
    });
    const closes = new Float64Array(bars.map((b) => b.close));
    const timestamps = new Float64Array(bars.map((b) => b.ts_utc));
    return runExpandingWindowCausalHmm({
      closes,
      ohlcPerBarVol: vol.perBarVol,
      timestamps,
      minTrainBars: 70,
      refitBlockBars: 25,
      temperatureTau: 1.5,
    });
  };

  const hmmA = runHmm(baseBars);
  const hmmB = runHmm(perturbedBars);

  const ptsA = hmmA.points.filter((p) => p.barIndex <= cutoff);
  const ptsB = hmmB.points.filter((p) => p.barIndex <= cutoff);
  assert.ok(ptsA.length >= 40, 'Expected causal HMM points before cutoff');
  assert.equal(ptsA.length, ptsB.length);

  for (let i = 0; i < ptsA.length; i++) {
    assert.equal(ptsA[i]!.pCalm, ptsB[i]!.pCalm, `HMM pCalm leak at point ${i}`);
    assert.equal(ptsA[i]!.pChop, ptsB[i]!.pChop, `HMM pChop leak at point ${i}`);
    assert.equal(ptsA[i]!.pStress, ptsB[i]!.pStress, `HMM pStress leak at point ${i}`);
    assert.equal(ptsA[i]!.dominantRegime, ptsB[i]!.dominantRegime);
    const sum = ptsA[i]!.pCalm + ptsA[i]!.pChop + ptsA[i]!.pStress;
    assert.ok(Math.abs(sum - 1) < 1e-4, `Regime probs must sum to 1, got ${sum}`);
  }
});

test('Volatility & Vol Targeting: asset annualization, OHLC sanitization, Rogers-Satchell drift fallback, and asymmetric stress override', () => {
  assert.equal(getAnnualizationPeriodsPerYear('EQUITY', 1), 252);
  assert.equal(getAnnualizationPeriodsPerYear('FX', 1), 260);
  assert.equal(getAnnualizationPeriodsPerYear('CRYPTO', 1), 365);

  const dirty: OhlcBarInput[] = [
    { ts_utc: 1, open: 100, high: 95, low: 105, close: 102, volume: 10 }, // inverted high/low
    { ts_utc: 2, open: -5, high: 10, low: 1, close: 5, volume: 10 }, // invalid negative open
    { ts_utc: 3, open: 102, high: 108, low: 100, close: 106, volume: 20 },
  ];
  const clean = sanitizeOhlcBars(dirty);
  assert.equal(clean.length, 2);
  assert.ok(clean[0]!.high >= Math.max(clean[0]!.open, clean[0]!.close));
  assert.ok(clean[0]!.low <= Math.min(clean[0]!.open, clean[0]!.close));

  // Strong directional drift triggers Rogers-Satchell auto-fallback on 24/7 crypto
  const strongDriftBars = makeDeterministicBars(100, { driftPerBar: 0.015, volScale: 0.004 });
  const driftVol = computeCausalVolatilitySeries({
    bars: strongDriftBars,
    assetClass: 'CRYPTO',
    barsPerDay: 96,
    window: 21,
    estimator: 'AUTO',
  });
  assert.ok(
    driftVol.driftFallbackTriggeredCount > 0,
    'Expected Rogers-Satchell drift fallback to trigger on strong directional trend'
  );

  // Deadband holds small weight drift in calm state, but stress override (band = 0.03) executes de-risking immediately
  const calmHold = computeDynamicVolTargetStep({
    signal: 0.92,
    laggedAnnualizedVol: 0.15,
    prevWeight: 1.0,
    sigmaTarget: 0.15,
    noTradeBand: 0.15,
    hmmStressProb: 0.1,
    drawdown: -0.01,
  });
  assert.equal(calmHold.rebalanced, false);
  assert.equal(calmHold.stressOverrideActive, false);
  assert.equal(calmHold.executedWeight, 1.0);

  const stressCut = computeDynamicVolTargetStep({
    signal: 0.92,
    laggedAnnualizedVol: 0.15,
    prevWeight: 1.0,
    sigmaTarget: 0.15,
    noTradeBand: 0.15,
    hmmStressProb: 0.72,
    drawdown: -0.02,
  });
  assert.equal(stressCut.stressOverrideActive, true);
  assert.equal(stressCut.effectiveBand, 0.03);
  assert.equal(stressCut.rebalanced, true);
  assert.ok(stressCut.executedWeight < 1.0);
});

test('Labeling, Calibration & Bet Sizing: conservative SL tie-breaker, uniqueness bounds, Isotonic N>=1000 gate, and discrete bet snapping', () => {
  // Construct synthetic bar where BOTH upper TP and lower SL are breached in the exact same candle
  const bars: OhlcBarInput[] = [
    { ts_utc: 1000, open: 100, high: 101, low: 99, close: 100, volume: 10 },
    { ts_utc: 2000, open: 100, high: 120, low: 80, close: 115, volume: 50 }, // hits both TP (+2%) and SL (-2%)
    { ts_utc: 3000, open: 115, high: 116, low: 114, close: 115, volume: 10 },
  ];
  const tb = computeTripleBarrierLabels({
    bars,
    sigmaCausal: new Float64Array([0.01, 0.01, 0.01]),
    events: [{ t0: 0, side: 1 }],
    ptMult: 2,
    slMult: 2,
    horizonBars: 2,
  });
  assert.equal(tb.length, 1);
  assert.equal(tb[0]!.hitReason, 'TIE_STOP_LOSS');
  assert.equal(tb[0]!.outcome, -1);

  const cusumBars = makeDeterministicBars(150);
  const vol = computeCausalVolatilitySeries({
    bars: cusumBars,
    assetClass: 'CRYPTO',
    barsPerDay: 96,
    window: 21,
  });
  const events = runSymmetricCusumFilter({
    closes: new Float64Array(cusumBars.map((b) => b.close)),
    sigmaCausal: vol.perBarVol,
    timestamps: new Float64Array(cusumBars.map((b) => b.ts_utc)),
    kCusum: 1.2,
  });
  assert.ok(events.length > 5, 'Expected symmetric CUSUM to detect volatility-scaled events');

  const labels = computeTripleBarrierLabels({
    bars: cusumBars,
    sigmaCausal: vol.perBarVol,
    events: events.map((e) => ({ t0: e.barIndex, side: e.direction })),
    ptMult: 2,
    slMult: 1.5,
    horizonBars: 10,
  });
  const uniq = computeSampleUniqueness(labels, cusumBars.length);
  const wSum = uniq.normalizedWeights.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(wSum - 1) < 1e-6, `Sample uniqueness normalized weights must sum to 1, got ${wSum}`);
  assert.ok(uniq.meanUniqueness > 0 && uniq.meanUniqueness <= 1);

  // Isotonic PAV strictly gated to N >= 1000
  const smallScores = Array.from({ length: 120 }, (_, i) => (i - 60) / 20);
  const smallLabels = smallScores.map((s, i) => (s + (i % 3 === 0 ? 0.2 : -0.2) > 0 ? 1 : 0));
  assert.throws(() => fitIsotonicCalibrator(smallScores, smallLabels), /N >= 1000/);

  const platt = fitPlattCalibrator(smallScores, smallLabels);
  const beta = fitBetaCalibrator(
    smallScores.map((s) => 1 / (1 + Math.exp(-s))),
    smallLabels
  );
  const safeFallback = fitSafeCalibrator({
    rawScoresOrProbs: smallScores,
    labels: smallLabels,
    preferredMethod: 'ISOTONIC',
  });
  assert.equal(safeFallback.method, 'PLATT');

  const largeScores = Array.from({ length: 1050 }, (_, i) => (i - 525) / 150);
  const largeLabels = largeScores.map((s, i) => (s + ((i % 7) - 3) * 0.1 > 0 ? 1 : 0));
  const iso = fitIsotonicCalibrator(largeScores, largeLabels);
  assert.equal(iso.method, 'ISOTONIC');
  assert.ok(applyCalibrator(platt, 0) > 0 && applyCalibrator(platt, 0) < 1);
  assert.ok(applyCalibrator(beta, 0.7) > 0 && applyCalibrator(beta, 0.7) < 1);

  const calDiag = computeCalibrationDiagnostics(
    smallScores.map((s) => applyCalibrator(platt, s)),
    smallLabels
  );
  assert.ok(calDiag.brierScore >= 0 && calDiag.brierScore <= 1);
  assert.ok(calDiag.ece10 >= 0 && calDiag.ece10 <= 1);
  assert.equal(calDiag.reliabilityBins.length, 10);

  // Bet sizing & discretization
  const betBelow = computeCalibratedBetSize({
    calibratedProb: 0.48,
    side: 1,
    costAdjustedThreshold: 0.55,
  });
  assert.equal(betBelow.discretizedSize, 0);
  const betAbove = computeCalibratedBetSize({
    calibratedProb: 0.78,
    side: 1,
    costAdjustedThreshold: 0.55,
    stepSize: 0.1,
  });
  assert.ok(betAbove.discretizedSize > 0 && betAbove.discretizedSize <= 1);
  assert.equal(discreteSignal(0.37, 0.1), 0.4);
  const avgSeries = avgActiveSignals({
    totalBars: 5,
    costAdjustedThreshold: 0.55,
    stepSize: 0.05,
    bets: [
      { t0: 0, t1: 2, calibratedProb: 0.82, side: 1 },
      { t0: 1, t1: 3, calibratedProb: 0.70, side: 1 },
    ],
  });
  assert.ok(avgSeries[1]! > 0 && avgSeries[1]! <= 1);
});

test('Validation: CPCV C(6,2)=15 splits & phi=5 zero-leakage purging/embargo, PBO, DSR monotonicity, MinBTL, Lo(2002), and Promotion Gates', () => {
  const events = Array.from({ length: 60 }, (_, i) => ({
    t0: i * 4,
    t1: i * 4 + 6,
  }));
  const plan = buildCpcvPlan({ events, totalBars: 250, numGroupsN: 6, numTestGroupsK: 2 });
  assert.equal(plan.totalSplits, 15);
  assert.equal(plan.totalPathsPhi, 5);

  // Verify ZERO leakage: no training event overlaps any test fold or falls within embargo after a test fold
  for (const split of plan.splits) {
    const testRanges = split.testGroupIndices.map((g) => plan.groupBounds[g]!);
    for (const trainIdx of split.trainEventIndices) {
      const ev = events[trainIdx]!;
      for (const bound of testRanges) {
        const overlaps = ev.t0 <= bound.endBar && ev.t1 >= bound.startBar;
        const inEmbargo = ev.t0 > bound.endBar && ev.t0 <= bound.endBar + plan.embargoBars;
        assert.equal(overlaps, false, `CPCV split ${split.splitIndex} leaked overlapping train event ${trainIdx}`);
        assert.equal(inEmbargo, false, `CPCV split ${split.splitIndex} leaked embargoed train event ${trainIdx}`);
      }
    }
  }

  const cpcv = runCpcvValidation({
    events,
    totalBars: 250,
    periodsPerYear: 252,
    numGroupsN: 6,
    numTestGroupsK: 2,
    evaluateSplitOosReturnsByGroup: (split) => {
      const out: Record<number, number[]> = {};
      for (const g of split.testGroupIndices) {
        out[g] = [0.004, 0.006, -0.002, 0.005, 0.003];
      }
      return out;
    },
  });
  assert.equal(cpcv.pathSharpes.length, 5);
  assert.ok(cpcv.p10OosSr > 0);

  // PBO via CSCV in [0, 1]
  const strategyMatrix = Array.from({ length: 6 }, (_, m) =>
    Array.from({ length: 160 }, (__, t) => Math.sin(t * 0.2 + m) * 0.005 + (m === 0 ? 0.0025 : -0.0002))
  );
  const pbo = computePboCscv(strategyMatrix, 8);
  assert.ok(pbo.pbo >= 0 && pbo.pbo <= 1);
  assert.equal(pbo.combinationsEvaluated, 70);

  // DSR decreases monotonically as trial count N grows, and MinBTL grows with N
  const returns = Array.from({ length: 120 }, (_, i) => 0.0025 + Math.sin(i * 0.5) * 0.004);
  const dsr1 = computeDsrAndMinBtl({ returns, trialCountN: 1, periodsPerYear: 252 });
  const dsr50 = computeDsrAndMinBtl({ returns, trialCountN: 50, periodsPerYear: 252 });
  const dsr500 = computeDsrAndMinBtl({ returns, trialCountN: 500, periodsPerYear: 252 });
  assert.ok(dsr1.dsr >= dsr50.dsr && dsr50.dsr >= dsr500.dsr, 'DSR must decrease monotonically as N increases');
  assert.ok(dsr500.minBtlYears > dsr50.minBtlYears, 'MinBTL must increase with N');

  // Lo (2002) deflates positively autocorrelated returns (persistent AR(1) momentum series)
  let arSeed = 98765;
  const arRand = () => {
    arSeed = (arSeed * 1664525 + 1013904223) >>> 0;
    return arSeed / 4294967296 - 0.5;
  };
  const autocorrReturns: number[] = [0.004];
  for (let i = 1; i < 160; i++) {
    autocorrReturns.push(0.72 * autocorrReturns[i - 1]! + 0.0012 + arRand() * 0.003);
  }
  const lo = computeLoAdjustedSharpe(autocorrReturns, 252);
  assert.ok(lo.lag1Autocorrelation > 0.4, `Expected positive lag-1 autocorr, got ${lo.lag1Autocorrelation}`);
  assert.ok(Math.abs(lo.loAdjustedAnnualizedSr) < Math.abs(lo.standardAnnualizedSr));

  // Fail-closed Promotion Gates
  const rejected = evaluatePromotionGates({
    pbo: 0.45,
    dsr: 0.8,
    cpcvP10Sr: -0.2,
    netSrLo: -0.1,
    observedBacktestYears: 0.5,
    minBtlYears: 2.4,
    oosEce: 0.12,
    nObs: 20,
  });
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.allPassed, false);
  assert.equal(rejected.unmetReasons.length, 7);

  const promoted = evaluatePromotionGates({
    pbo: 0.12,
    dsr: 0.98,
    cpcvP10Sr: 0.85,
    netSrLo: 1.4,
    observedBacktestYears: 3.5,
    minBtlYears: 1.2,
    oosEce: 0.04,
    nObs: 120,
  });
  assert.equal(promoted.status, 'PROMOTED');
  assert.equal(promoted.allPassed, true);
});

test('Portfolio & Execution Cost: Ledoit-Wolf PSD, HRP weights > 0 summing to 1.0, and Square-Root impact scaling', () => {
  const T = 80;
  const s0 = Array.from({ length: T }, (_, t) => Math.sin(t * 0.3) * 0.01);
  const s1 = Array.from({ length: T }, (_, t) => Math.sin(t * 0.3 + 0.05) * 0.011); // highly correlated with s0
  const s2 = Array.from({ length: T }, (_, t) => Math.cos(t * 0.7) * 0.02); // orthogonal
  const s3 = Array.from({ length: T }, (_, t) => -Math.sin(t * 0.3) * 0.008); // negative hedge

  const lw = computeLedoitWolfCovariance([s0, s1, s2, s3], ['A', 'B', 'C', 'D']);
  assert.ok(lw.isPositiveSemiDefinite);
  assert.ok(lw.minEigenvalue >= -1e-9);
  assert.ok(lw.shrinkageIntensityDelta >= 0 && lw.shrinkageIntensityDelta <= 1);

  const hrp = computeHrpAllocation([s0, s1, s2, s3], ['A', 'B', 'C', 'D']);
  assert.equal(hrp.weights.length, 4);
  const sum = hrp.weights.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `HRP weights must sum to 1.0, got ${sum}`);
  for (const w of hrp.weights) {
    assert.ok(w > 0 && w < 1, `HRP weight must be strictly positive, got ${w}`);
  }
  assert.deepEqual([...hrp.quasiDiagonalOrder].sort((a, b) => a - b), [0, 1, 2, 3]);

  // Square-root market impact scales with sqrt(Q / ADV): 4x notional => 2x impact bps
  const cost1 = computeExecutionCostModel({
    orderNotionalUsd: 100_000,
    advUsd: 100_000_000,
    dailyVolatility: 0.03,
    commissionBps: 4,
    quotedSpreadBps: 2,
  });
  const cost4 = computeExecutionCostModel({
    orderNotionalUsd: 400_000,
    advUsd: 100_000_000,
    dailyVolatility: 0.03,
    commissionBps: 4,
    quotedSpreadBps: 2,
  });
  assert.ok(
    Math.abs(cost4.squareRootImpactBps / cost1.squareRootImpactBps - 2.0) < 1e-3,
    'Square-root market impact must double when order size quadruples'
  );
  assert.ok(cost1.feeMicro > 0n);
  assert.ok(cost1.impactMicro > 0n);
});

test('SQLite WAL QuantDatabase: WAL mode, immutable HMM trigger, append-only trials, BigInt 1e8 ledger conservation, and VACUUM INTO backup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-edge-db-'));
  const dbPath = path.join(tmpDir, 'quant_edge.sqlite');
  const backupPath = path.join(tmpDir, 'quant_edge_backup.sqlite');
  const db = new QuantDatabase({ dbPath, checkpointIntervalMs: 0 });

  try {
    assert.equal(db.getJournalMode().toLowerCase(), 'wal');

    // Immutable HMM regime history: append twice with same PK must preserve original values
    const inserted1 = db.appendImmutableHmmRegimes([
      {
        symbol: 'BTC/USDT',
        timeframe: '15m',
        ts_utc: 1700000000000,
        p_calm: 0.7,
        p_chop: 0.2,
        p_stress: 0.1,
        model_version: 'v1',
      },
    ]);
    assert.equal(inserted1.inserted, 1);
    assert.equal(inserted1.preservedExisting, 0);

    const inserted2 = db.appendImmutableHmmRegimes([
      {
        symbol: 'BTC/USDT',
        timeframe: '15m',
        ts_utc: 1700000000000,
        p_calm: 0.05,
        p_chop: 0.05,
        p_stress: 0.9,
        model_version: 'v2_attempt_overwrite',
      },
    ]);
    assert.equal(inserted2.inserted, 0);
    assert.equal(inserted2.preservedExisting, 1);
    const hist = db.getHmmRegimeHistory('BTC/USDT', '15m', 10);
    assert.equal(hist[0]!.p_calm, 0.7);
    assert.equal(hist[0]!.model_version, 'v1');

    // Direct SQL UPDATE on hmm_regime_history must be blocked by SQLite trigger
    const rawConn = new Database(dbPath);
    try {
      assert.throws(
        () => rawConn.prepare(`UPDATE hmm_regime_history SET p_calm = 0.1`).run(),
        /HMM_REGIME_HISTORY_IMMUTABLE/
      );

      // Append-only research_trials: DELETE blocked by SQLite trigger
      const rec = db.recordResearchTrial({
        trial_id: 'trial_test_001',
        strategy_id: 'strat_alpha',
        params_json: '{"k":1.2}',
        created_at: new Date().toISOString(),
        n_obs: 120,
        per_bar_sr: 0.12,
        ann_sr: 1.9,
        skew: 0.1,
        raw_kurt: 3.2,
        net_sr_lo: 1.6,
        cpcv_p10_sr: 0.5,
        pbo: 0.15,
        dsr: 0.96,
        min_btl_years: 1.1,
        oos_brier: 0.18,
        oos_ece: 0.04,
        promoted_status: 'PROMOTED',
      });
      assert.equal(rec.totalTrialsN, 1);
      assert.throws(
        () => rawConn.prepare(`DELETE FROM research_trials WHERE trial_id = 'trial_test_001'`).run(),
        /RESEARCH_TRIALS_APPEND_ONLY/
      );
      assert.throws(
        () => rawConn.prepare(`UPDATE research_trials SET dsr = 0.99 WHERE trial_id = 'trial_test_001'`).run(),
        /RESEARCH_TRIALS_APPEND_ONLY/
      );
    } finally {
      rawConn.close();
    }

    // Exact string-parsed BigInt 1e8 precision (no IEEE-754 float multiplication drift)
    assert.equal(toMicroUnits('1234567890.12345678'), 123456789012345678n);
    assert.equal(toMicroUnits('-0.00000001'), -1n);

    // 1e8 Micro-unit BigInt ledger conservation (zero IEEE-754 drift)
    const initBal = toMicroUnits(10_000);
    db.appendLedgerEntry({
      entry_id: 'led_1',
      account_id: 'acct_main',
      ts_utc: 1700000001000,
      symbol: 'BTC/USDT',
      side: 'BUY',
      qty_micro: toMicroUnits(0.1),
      price_micro: toMicroUnits(50_000),
      fee_micro: toMicroUnits(2.0),
      impact_micro: toMicroUnits(0.5),
      funding_micro: 0n,
      borrow_micro: 0n,
      realized_pnl_micro: toMicroUnits(15.25),
      balance_after_micro: initBal + toMicroUnits(15.25) - toMicroUnits(2.5),
    });
    const conservation = db.verifyAccountLedgerConservation('acct_main', initBal);
    assert.equal(conservation.conserved, true);
    assert.equal(conservation.rowMismatchCount, 0);
    assert.equal(conservation.driftMicro, 0n);

    // Ledger immutability triggers: UPDATE and DELETE must be blocked
    const rawLedgerConn = new Database(dbPath);
    try {
      assert.throws(
        () => rawLedgerConn.prepare(`UPDATE ledger_entries SET fee_micro = '0' WHERE entry_id = 'led_1'`).run(),
        /LEDGER_ENTRIES_IMMUTABLE/
      );
      assert.throws(
        () => rawLedgerConn.prepare(`DELETE FROM ledger_entries WHERE entry_id = 'led_1'`).run(),
        /LEDGER_ENTRIES_IMMUTABLE/
      );
    } finally {
      rawLedgerConn.close();
    }

    // Unified single SQLite file compatibility with HermesSqliteStore + exact_ledger_entries immutability
    const sharedStore = new HermesSqliteStore({ dbPath, checkpointIntervalMs: 0 });
    try {
      sharedStore.appendExactLedgerEntry({
        refId: 'exact_ref_1',
        asset: 'BTC/USDT',
        scaleDigits: 8,
        notionalMinor: '1000000000',
        grossPnlMinor: '5000000',
        feeMinor: '100000',
        spreadMinor: '50000',
        slippageMinor: '50000',
        netPnlMinor: '4800000',
        balanceAfterMinor: '1004800000',
        timestampUtc: new Date().toISOString(),
      });
      const rawExactConn = new Database(dbPath);
      try {
        assert.throws(
          () => rawExactConn.prepare(`UPDATE exact_ledger_entries SET net_pnl_minor = '0'`).run(),
          /EXACT_LEDGER_IMMUTABLE/
        );
        assert.throws(
          () => rawExactConn.prepare(`DELETE FROM exact_ledger_entries`).run(),
          /EXACT_LEDGER_IMMUTABLE/
        );
      } finally {
        rawExactConn.close();
      }
      const synced = sharedStore.syncTrialCountFloor(7, 'strat_alpha');
      assert.equal(synced, 7);
      assert.equal(sharedStore.syncTrialCountFloor(3, 'strat_alpha'), 7);
    } finally {
      sharedStore.close();
    }

    // Online backup via VACUUM INTO + PRAGMA quick_check
    const backup = db.createOnlineBackup(backupPath);
    assert.equal(backup.quickCheckOk, true);
    assert.ok(fs.existsSync(backupPath));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('QuantWorkerPool: executes full quant edge pipeline & HRP allocation on real Worker Threads with zero NaN/Infinity', async () => {
  const pool = new QuantWorkerPool({ poolSize: 1 });
  try {
    const bars = makeDeterministicBars(180);
    const report = await pool.runEdgePipeline(
      {
        symbol: 'BTC/USDT',
        timeframe: '15m',
        assetClass: 'CRYPTO',
        bars,
        trialCountN: 12,
      },
      { timeoutMs: 20_000 }
    );

    assert.equal(report.symbol, 'BTC/USDT');
    assert.equal(report.barsAnalyzed, 180);
    assert.ok(Number.isFinite(report.volatility.latestAnnualizedVol));
    assert.ok(Number.isFinite(report.validation.dsrAndMinBtl.dsr));
    assert.ok(Number.isFinite(report.validation.pbo.pbo));
    assert.ok(report.hmmRegime.latestPoint !== null);
    assert.equal(typeof report.executionCost.feeMicro, 'string');

    const hrp = await pool.runHrpAllocation(
      {
        assetNames: ['S1', 'S2', 'S3'],
        returnSeriesList: [
          Array.from({ length: 60 }, (_, i) => Math.sin(i * 0.2) * 0.01),
          Array.from({ length: 60 }, (_, i) => Math.cos(i * 0.3) * 0.012),
          Array.from({ length: 60 }, (_, i) => Math.sin(i * 0.5) * 0.009),
        ],
      },
      { timeoutMs: 15_000 }
    );
    const weightSum = hrp.weights.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(weightSum - 1) < 1e-8);
    assert.ok(hrp.isPositiveSemiDefinite);
  } finally {
    await pool.shutdown();
  }
});

test('Zero-Look-Ahead End-to-End Pipeline Invariance & Fail-Closed Cost Verification Gate', () => {
  const baseBars = makeDeterministicBars(240, 100);
  const cutoff = 150;
  // Clone bars[0..150] identically, then inject violent 5x shocks + massive volatility for bars[151..239]
  const perturbedBars: OhlcBarInput[] = baseBars.map((b, idx) => {
    if (idx <= cutoff) return { ...b };
    const shock = idx % 2 === 0 ? 4.5 : 0.25;
    const c = Math.max(1, b.close * shock);
    return {
      ts_utc: b.ts_utc,
      open: c * 0.92,
      high: c * 1.45,
      low: Math.max(0.5, c * 0.65),
      close: c,
      volume: (b.volume ?? 100) * 20,
    };
  });

  const baseReport = runFullQuantEdgePipeline({
    symbol: 'BTC/USDT',
    timeframe: '15m',
    assetClass: 'CRYPTO',
    bars: baseBars,
    trialCountN: 10,
    costScheduleVerified: false,
  });

  const perturbedReport = runFullQuantEdgePipeline({
    symbol: 'BTC/USDT',
    timeframe: '15m',
    assetClass: 'CRYPTO',
    bars: perturbedBars,
    trialCountN: 10,
    costScheduleVerified: false,
  });

  assert.equal(baseReport.causalDiagnostics.strictZeroLookAhead, true);
  assert.equal(baseReport.causalDiagnostics.costScheduleVerified, false);

  // Fail-closed promotion gate: unverified cost schedule MUST NEVER be PROMOTED
  assert.equal(baseReport.validation.promotionVerdict.gates.costScheduleVerifiedPass, false);
  assert.notEqual(baseReport.validation.promotionVerdict.status, 'PROMOTED');

  // 1. Causal per-bar round-trip execution cost bps at t <= cutoff must be BIT-FOR-BIT IDENTICAL
  for (let t = 0; t <= cutoff; t++) {
    assert.equal(
      perturbedReport.causalDiagnostics.barRoundTripCostBps[t],
      baseReport.causalDiagnostics.barRoundTripCostBps[t],
      `Look-ahead detected in barRoundTripCostBps at t=${t}`
    );
  }

  // 2. Causal per-bar net returns for bars t <= cutoff (barNetReturns[k] = bar k+1) must be BIT-FOR-BIT IDENTICAL
  for (let k = 0; k < cutoff; k++) {
    assert.equal(
      perturbedReport.causalDiagnostics.barNetReturns[k],
      baseReport.causalDiagnostics.barNetReturns[k],
      `Look-ahead detected in barNetReturns at index k=${k} (bar t=${k + 1})`
    );
  }

  // 3. Causal expanding-window calibrated probabilities for events starting at t0 <= cutoff must be BIT-FOR-BIT IDENTICAL
  const baseEarly = baseReport.causalDiagnostics.causalCalibratedProbs.filter((e) => e.t0 <= cutoff);
  const pertEarly = perturbedReport.causalDiagnostics.causalCalibratedProbs.filter((e) => e.t0 <= cutoff);
  assert.ok(baseEarly.length > 0, 'Expected at least 1 CUSUM event at t0 <= cutoff for non-vacuous causality proof');
  assert.equal(pertEarly.length, baseEarly.length, 'CUSUM event count up to cutoff must be invariant to future bars');
  for (let i = 0; i < baseEarly.length; i++) {
    assert.equal(pertEarly[i]!.t0, baseEarly[i]!.t0);
    assert.equal(
      pertEarly[i]!.pCalibrated,
      baseEarly[i]!.pCalibrated,
      `Look-ahead detected in causal calibrated probability at event t0=${baseEarly[i]!.t0}`
    );
  }

  // 4. Unified Signal Engine & Real M=8 PBO Variant Matrix metadata
  assert.equal(baseReport.strategyParity.engine, 'UNIFIED_CAUSAL_SIGNAL_ENGINE_V2');
  assert.equal(baseReport.strategyParity.pboVariantCount, 8);
});

test('Tier 2: Unified Causal Signal Parity, Real PBO Variants, Verified Cost Schedules & Immutable Slippage Forensics', () => {
  const bars = makeDeterministicBars(180, 200);
  const customParams = {
    rsi_period: 12,
    rsi_oversold: 32,
    rsi_overbought: 68,
    bb_period: 18,
    bb_std: 2.1,
    ema_fast: 7,
    ema_slow: 24,
  };

  // 1. Exact mathematical parity between server/quant/signalEngine.ts and src/engine/signalEvaluator.ts
  const unified = computeCausalSignalSeries(bars, customParams);
  const closedBars = bars.map((b) => ({
    openTimeMs: b.ts_utc,
    closeTimeMs: b.ts_utc + 15 * 60_000,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume ?? 100,
  }));
  const parityFeatures = computeOhlcvParityFeatureSeries(closedBars, customParams);
  assert.equal(parityFeatures.length, bars.length);
  for (let i = 0; i < bars.length; i++) {
    assert.ok(Math.abs(unified.rsi[i]! - parityFeatures[i]!.rsi) < 1e-9, `RSI parity mismatch at bar ${i}`);
    assert.ok(Math.abs(unified.emaFast[i]! - parityFeatures[i]!.emaFast) < 1e-9, `EMA fast parity mismatch at bar ${i}`);
    assert.ok(Math.abs(unified.emaSlow[i]! - parityFeatures[i]!.emaSlow) < 1e-9, `EMA slow parity mismatch at bar ${i}`);
    assert.ok(Math.abs(unified.bbMid[i]! - parityFeatures[i]!.bbMid) < 1e-9, `BB mid parity mismatch at bar ${i}`);
    assert.ok(Math.abs(unified.bbUpper[i]! - parityFeatures[i]!.bbUpper) < 1e-9, `BB upper parity mismatch at bar ${i}`);
    assert.ok(Math.abs(unified.bbLower[i]! - parityFeatures[i]!.bbLower) < 1e-9, `BB lower parity mismatch at bar ${i}`);
  }

  // 2. Pipeline respects custom strategyParams & funding drag
  const reportDefault = runFullQuantEdgePipeline({
    symbol: 'ETH/USDT',
    timeframe: '15m',
    assetClass: 'CRYPTO',
    bars,
    trialCountN: 5,
    fundingRateBps8h: 0,
  });
  const reportCustom = runFullQuantEdgePipeline({
    symbol: 'ETH/USDT',
    timeframe: '15m',
    assetClass: 'CRYPTO',
    bars,
    trialCountN: 5,
    strategyParams: customParams,
    fundingRateBps8h: 3.0,
    holdingHours: 8,
  });
  assert.equal(reportCustom.strategyParity.paramsUsed.rsi_period, 12);
  assert.equal(reportCustom.strategyParity.paramsUsed.ema_slow, 24);
  assert.ok(
    reportCustom.executionCost.totalRoundTripCostBps > reportDefault.executionCost.totalRoundTripCostBps,
    'Perpetual funding drag must increase total round-trip execution cost'
  );

  // 3. Verified Exchange Cost Schedules + Immutable Slippage Forensics in SQLite
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-tier2-'));
  const dbPath = path.join(tmpDir, 'tier2.sqlite');
  const db = new QuantDatabase({ dbPath, checkpointIntervalMs: 0 });
  try {
    const sched = db.upsertVerifiedCostSchedule({
      exchange: 'BINANCE',
      market_type: 'SPOT',
      symbol: 'BTC/USDT',
      maker_fee_bps: 2.0,
      taker_fee_bps: 4.0,
      quoted_spread_bps: 0.45,
      adv_usd: 1_850_000_000,
      funding_rate_bps_8h: 0,
      calibrated_from_live_book: true,
      verified_by: 'qa_operator',
    });
    assert.equal(sched.schedule_hash.length, 64);
    const loaded = db.getVerifiedCostSchedule('BTC/USDT', 'BINANCE', 'SPOT');
    assert.ok(loaded !== null);
    assert.equal(loaded!.schedule_hash, sched.schedule_hash);
    assert.equal(loaded!.calibrated_from_live_book, 1);

    db.recordExecutionCostForensic({
      forensic_id: 'fcf_test_1',
      signal_id: 101,
      symbol: 'BTC/USDT',
      side: 'BUY',
      expected_entry_price: 65000,
      actual_exit_price: 65250,
      modeled_round_trip_bps: 8.45,
      observed_spread_bps: 1.2,
      estimated_slippage_bps: 14.5,
      realized_return_bps: 38.46,
      cost_drift_bps: 7.25,
      drift_alert: true,
    });
    const summary = db.getExecutionCostForensicsSummary('BTC/USDT', 20);
    assert.equal(summary.totalRecords, 1);
    assert.equal(summary.driftAlertCount, 1);
    assert.equal(summary.hasActiveDriftAlert, true);
    assert.equal(summary.meanDriftBps, 7.25);

    // Immutability triggers on execution_cost_forensics must block UPDATE and DELETE
    const rawConn = new Database(dbPath);
    try {
      assert.throws(
        () => rawConn.prepare(`UPDATE execution_cost_forensics SET cost_drift_bps = 0 WHERE forensic_id = 'fcf_test_1'`).run(),
        /EXECUTION_COST_FORENSICS_IMMUTABLE/
      );
      assert.throws(
        () => rawConn.prepare(`DELETE FROM execution_cost_forensics WHERE forensic_id = 'fcf_test_1'`).run(),
        /EXECUTION_COST_FORENSICS_IMMUTABLE/
      );
    } finally {
      rawConn.close();
    }
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


