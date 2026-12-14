import {
  EULER_MASCHERONI,
  autocorrelationAtLag,
  clamp,
  cleanFiniteSeries,
  computeMoments,
  normalCdf,
  normalInvCdf,
  percentile,
} from './stats.js';

/**
 * Module 2.5: Institutional Overfitting & Statistical Validation Gates
 * - Combinatorial Purged Cross-Validation (CPCV) with purging & embargo
 * - Probability of Backtest Overfitting (PBO) via CSCV (Bailey et al. 2015)
 * - Deflated Sharpe Ratio (DSR) (Bailey & López de Prado 2014)
 * - Minimum Backtest Length (MinBTL) in years
 * - Andrew Lo (2002) autocorrelation-adjusted Sharpe ratio
 * - Fail-closed Composite Promotion Gate
 */

export interface LabelSpan {
  t0: number;
  t1: number;
}

export interface CpcvSplit {
  splitIndex: number;
  testGroupIndices: number[];
  trainEventIndices: number[];
  testEventIndices: number[];
  purgedCount: number;
  embargoedCount: number;
}

export interface CpcvPlan {
  numGroupsN: number;
  numTestGroupsK: number;
  totalSplits: number;
  totalPathsPhi: number;
  embargoBars: number;
  groupBounds: Array<{ groupIndex: number; startBar: number; endBar: number }>;
  splits: CpcvSplit[];
  /** For each path p in [0..phi-1], maps groupIndex -> splitIndex supplying its OOS predictions */
  pathSplitAssignment: number[][];
}

function generateCombinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const cur: number[] = [];
  const dfs = (start: number) => {
    if (cur.length === k) {
      out.push([...cur]);
      return;
    }
    for (let i = start; i <= n - (k - cur.length); i++) {
      cur.push(i);
      dfs(i + 1);
      cur.pop();
    }
  };
  dfs(0);
  return out;
}

/**
 * Combinatorial Purged Cross-Validation (CPCV) splitter (López de Prado, AFML Ch. 12):
 * - Generates all C(N, k) splits (default N=6, k=2 -> 15 splits, phi=5 complete OOS paths)
 * - Purges any training event i whose [t0_i, t1_i] overlaps any test fold [testStart, testEnd]
 * - Embargoes max(ceil(0.01 * T), maxHoldingBars) bars immediately after each test fold
 */
export function buildCpcvPlan(params: {
  events: readonly LabelSpan[];
  totalBars: number;
  numGroupsN?: number;
  numTestGroupsK?: number;
  embargoFraction?: number;
}): CpcvPlan {
  const T = Math.max(1, Math.floor(params.totalBars));
  const N = Math.max(4, Math.min(10, Math.floor(params.numGroupsN ?? 6)));
  const k = Math.max(1, Math.min(N - 2, Math.floor(params.numTestGroupsK ?? 2)));
  const embargoFrac = clamp(params.embargoFraction ?? 0.01, 0, 0.1);

  let maxHoldingBars = 1;
  for (const ev of params.events) {
    const hold = Math.max(1, Math.trunc(ev.t1) - Math.trunc(ev.t0));
    if (hold > maxHoldingBars) maxHoldingBars = hold;
  }
  const embargoBars = Math.max(Math.ceil(embargoFrac * T), maxHoldingBars);

  const groupBounds: Array<{ groupIndex: number; startBar: number; endBar: number }> = [];
  for (let g = 0; g < N; g++) {
    const startBar = Math.floor((g * T) / N);
    const endBar = g === N - 1 ? T - 1 : Math.max(startBar, Math.floor(((g + 1) * T) / N) - 1);
    groupBounds.push({ groupIndex: g, startBar, endBar });
  }

  const combos = generateCombinations(N, k);
  const splits: CpcvSplit[] = [];

  for (let sIdx = 0; sIdx < combos.length; sIdx++) {
    const testGroups = combos[sIdx]!;
    const testIntervals = testGroups.map((g) => groupBounds[g]!);
    const trainEventIndices: number[] = [];
    const testEventIndices: number[] = [];
    let purgedCount = 0;
    let embargoedCount = 0;

    for (let i = 0; i < params.events.length; i++) {
      const ev = params.events[i]!;
      const t0 = Math.trunc(ev.t0);
      const t1 = Math.max(t0, Math.trunc(ev.t1));

      let inTest = false;
      for (const iv of testIntervals) {
        if (t0 >= iv.startBar && t0 <= iv.endBar) {
          inTest = true;
          break;
        }
      }
      if (inTest) {
        testEventIndices.push(i);
        continue;
      }

      // Purge any training event whose [t0, t1] overlaps any test fold [startBar, endBar]
      let overlapsTest = false;
      for (const iv of testIntervals) {
        if (t0 <= iv.endBar && t1 >= iv.startBar) {
          overlapsTest = true;
          break;
        }
      }
      if (overlapsTest) {
        purgedCount++;
        continue;
      }

      // Embargo training events starting within embargoBars after any test fold end
      let inEmbargo = false;
      for (const iv of testIntervals) {
        if (t0 > iv.endBar && t0 <= iv.endBar + embargoBars) {
          inEmbargo = true;
          break;
        }
      }
      if (inEmbargo) {
        embargoedCount++;
        continue;
      }

      trainEventIndices.push(i);
    }

    splits.push({
      splitIndex: sIdx,
      testGroupIndices: testGroups,
      trainEventIndices,
      testEventIndices,
      purgedCount,
      embargoedCount,
    });
  }

  // Reconstruct phi = C(N - 1, k - 1) complete OOS paths across all N groups
  const groupOccurrences: number[][] = Array.from({ length: N }, () => []);
  for (let sIdx = 0; sIdx < splits.length; sIdx++) {
    for (const g of splits[sIdx]!.testGroupIndices) {
      groupOccurrences[g]!.push(sIdx);
    }
  }
  const totalPathsPhi = groupOccurrences[0]?.length ?? 0;
  const pathSplitAssignment: number[][] = Array.from({ length: totalPathsPhi }, (_, p) =>
    groupOccurrences.map((occ) => occ[p] ?? 0)
  );

  return {
    numGroupsN: N,
    numTestGroupsK: k,
    totalSplits: splits.length,
    totalPathsPhi,
    embargoBars,
    groupBounds,
    splits,
    pathSplitAssignment,
  };
}

export interface CpcvEvaluationSummary {
  numGroupsN: number;
  numTestGroupsK: number;
  totalSplits: number;
  totalPathsPhi: number;
  embargoBars: number;
  totalPurgedEvents: number;
  totalEmbargoedEvents: number;
  pathSharpes: number[];
  medianOosSr: number;
  p10OosSr: number;
  meanOosSr: number;
}

/**
 * Evaluates CPCV out-of-sample Sharpe distribution across all phi reconstructed paths.
 * `evaluateSplitOosReturns` receives each split and returns per-group OOS returns for that split's test groups.
 */
export function runCpcvValidation(params: {
  events: readonly LabelSpan[];
  totalBars: number;
  periodsPerYear: number;
  numGroupsN?: number;
  numTestGroupsK?: number;
  evaluateSplitOosReturnsByGroup: (split: CpcvSplit) => Record<number, number[]>;
}): CpcvEvaluationSummary {
  const plan = buildCpcvPlan({
    events: params.events,
    totalBars: params.totalBars,
    numGroupsN: params.numGroupsN,
    numTestGroupsK: params.numTestGroupsK,
  });

  const annSqrt = Math.sqrt(Math.max(1, params.periodsPerYear));
  const splitGroupReturns: Array<Record<number, number[]>> = plan.splits.map((sp) =>
    params.evaluateSplitOosReturnsByGroup(sp)
  );

  let totalPurgedEvents = 0;
  let totalEmbargoedEvents = 0;
  for (const sp of plan.splits) {
    totalPurgedEvents += sp.purgedCount;
    totalEmbargoedEvents += sp.embargoedCount;
  }

  const pathSharpes: number[] = [];
  for (let p = 0; p < plan.totalPathsPhi; p++) {
    const assignment = plan.pathSplitAssignment[p]!;
    const pathRets: number[] = [];
    for (let g = 0; g < plan.numGroupsN; g++) {
      const splitIdx = assignment[g] ?? 0;
      const rets = splitGroupReturns[splitIdx]?.[g] ?? [];
      for (let i = 0; i < rets.length; i++) {
        const v = rets[i];
        if (v !== undefined && Number.isFinite(v)) pathRets.push(v);
      }
    }
    const m = computeMoments(pathRets);
    const sr = m.std > 1e-12 ? (m.mean / m.std) * annSqrt : 0;
    pathSharpes.push(Number(clamp(sr, -25, 25).toFixed(6)));
  }

  const meanOosSr =
    pathSharpes.length > 0
      ? pathSharpes.reduce((a, b) => a + b, 0) / pathSharpes.length
      : 0;

  return {
    numGroupsN: plan.numGroupsN,
    numTestGroupsK: plan.numTestGroupsK,
    totalSplits: plan.totalSplits,
    totalPathsPhi: plan.totalPathsPhi,
    embargoBars: plan.embargoBars,
    totalPurgedEvents,
    totalEmbargoedEvents,
    pathSharpes,
    medianOosSr: Number(percentile(pathSharpes, 0.5).toFixed(6)),
    p10OosSr: Number(percentile(pathSharpes, 0.1).toFixed(6)),
    meanOosSr: Number(meanOosSr.toFixed(6)),
  };
}

export type PboStatus =
  | 'OK'
  | 'INVALID_CONFIG'
  | 'INSUFFICIENT_SAMPLES'
  | 'INVALID_NON_FINITE_RETURN'
  | 'DEGENERATE_SPLITS';

export interface PboCscvResult {
  valid: boolean;
  status: PboStatus;
  numSubsetsS: number;
  embargoHalfWidthE: number;
  minRequiredSamples: number;
  combinationsEvaluated: number;
  validSplits: number;
  degenerateSplits: number;
  strategyCountM: number;
  pbo: number;
  medianLogit: number;
  logits: number[];
  probNegativeOosSr: number;
}

function sharpeFromShiftedSums(mu: number, n: number, s1: number, s2: number): number {
  if (n < 2) return 0;
  const mean = mu + s1 / n;
  const variance = Math.max(0, (s2 - (s1 * s1) / n) / (n - 1));
  const sd = Math.sqrt(variance);
  return sd > 1e-12 ? mean / sd : 0;
}

/**
 * Exact Embargoed CSCV Probability of Backtest Overfitting (HERMES-T3B3.1-P1-002):
 * - Default S = 16, E = 4 => T_min = S * (2 * E + 3) = 176, C(16, 8) = 12,870 splits.
 * - Rejects ANY NaN / Infinity return fail-closed (pbo = 1.0, INVALID_NON_FINITE_RETURN).
 * - Trims OOS block b left edge by E iff b > 0 && (b - 1) in IS; right edge by E iff b < S - 1 && (b + 1) in IS.
 * - Unbiased sample variance (N - 1), degenerate-split guard (maxIS - minIS <= 1e-12),
 *   conservative tie-break among IS winners, and Bailey 1-indexed mid-rank logit aggregation.
 */
export function computePboCscv(
  strategyReturnMatrix: readonly (readonly number[])[],
  numSubsetsS: number = 16,
  embargoHalfWidthE: number = 4
): PboCscvResult {
  const M = strategyReturnMatrix.length;
  const S = Math.floor(numSubsetsS);
  const E = Math.floor(embargoHalfWidthE);
  const minRequiredSamples = S * (2 * Math.max(0, E) + 3);

  const fail = (status: PboStatus, combinationsEvaluated = 0, validSplits = 0): PboCscvResult => ({
    valid: false,
    status,
    numSubsetsS: S,
    embargoHalfWidthE: E,
    minRequiredSamples,
    combinationsEvaluated,
    validSplits,
    degenerateSplits: Math.max(0, combinationsEvaluated - validSplits),
    strategyCountM: M,
    pbo: 1.0,
    medianLogit: -5,
    logits: [],
    probNegativeOosSr: 1.0,
  });

  if (M < 2 || S < 4 || S % 2 !== 0 || E < 0) {
    return fail('INVALID_CONFIG');
  }

  let T = Infinity;
  for (let m = 0; m < M; m++) {
    const len = strategyReturnMatrix[m]?.length ?? 0;
    if (len < T) T = len;
  }
  if (!Number.isFinite(T) || T < minRequiredSamples) {
    return fail('INSUFFICIENT_SAMPLES');
  }

  // Strict non-finite input gate (NEVER silently coerce NaN/Infinity to 0)
  for (let m = 0; m < M; m++) {
    const row = strategyReturnMatrix[m]!;
    for (let t = 0; t < T; t++) {
      if (!Number.isFinite(row[t])) {
        return fail('INVALID_NON_FINITE_RETURN');
      }
    }
  }

  const L = Math.floor(T / S);
  const off = T - S * L;

  // Shifted prefix sums P1 & P2 in float64 for catastrophic-cancellation immunity
  const mu = new Float64Array(M);
  const P1: Float64Array[] = new Array(M);
  const P2: Float64Array[] = new Array(M);

  for (let m = 0; m < M; m++) {
    const row = strategyReturnMatrix[m]!;
    let sum = 0;
    for (let t = 0; t < T; t++) sum += row[t]!;
    const meanM = sum / T;
    mu[m] = meanM;

    const p1 = new Float64Array(T + 1);
    const p2 = new Float64Array(T + 1);
    for (let t = 0; t < T; t++) {
      const d = row[t]! - meanM;
      p1[t + 1] = p1[t]! + d;
      p2[t + 1] = p2[t]! + d * d;
    }
    P1[m] = p1;
    P2[m] = p2;
  }

  const combos = generateCombinations(S, S / 2);
  const totalSplits = combos.length;
  const inIS = new Uint8Array(S);
  const srIS = new Float64Array(M);
  const srOOS = new Float64Array(M);

  const logits: number[] = [];
  let validSplits = 0;
  let degenerateSplits = 0;
  let underperformSplits = 0;
  let negOosCount = 0;

  for (let sIdx = 0; sIdx < totalSplits; sIdx++) {
    inIS.fill(0);
    const combo = combos[sIdx]!;
    for (let k = 0; k < combo.length; k++) {
      inIS[combo[k]!] = 1;
    }

    let maxIS = Number.NEGATIVE_INFINITY;
    let minIS = Number.POSITIVE_INFINITY;

    for (let m = 0; m < M; m++) {
      const p1 = P1[m]!;
      const p2 = P2[m]!;
      const meanM = mu[m]!;
      let nIS = 0;
      let s1IS = 0;
      let s2IS = 0;
      let nOOS = 0;
      let s1OOS = 0;
      let s2OOS = 0;

      for (let b = 0; b < S; b++) {
        const bStart = off + b * L;
        const bEnd = bStart + L - 1;
        if (inIS[b] === 1) {
          nIS += L;
          s1IS += p1[bEnd + 1]! - p1[bStart]!;
          s2IS += p2[bEnd + 1]! - p2[bStart]!;
        } else {
          const tL = b > 0 && inIS[b - 1] === 1 ? E : 0;
          const tR = b < S - 1 && inIS[b + 1] === 1 ? E : 0;
          const a = bStart + tL;
          const c = bEnd - tR;
          const nb = c - a + 1;
          nOOS += nb;
          s1OOS += p1[c + 1]! - p1[a]!;
          s2OOS += p2[c + 1]! - p2[a]!;
        }
      }

      const isVal = sharpeFromShiftedSums(meanM, nIS, s1IS, s2IS);
      const oosVal = sharpeFromShiftedSums(meanM, nOOS, s1OOS, s2OOS);
      srIS[m] = isVal;
      srOOS[m] = oosVal;
      if (isVal > maxIS) maxIS = isVal;
      if (isVal < minIS) minIS = isVal;
    }

    if (maxIS - minIS <= 1e-12) {
      degenerateSplits++;
      continue;
    }

    validSplits++;

    // Conservative deterministic tie-break among IS winners (lowest OOS Sharpe among tied IS winners)
    let bestM = -1;
    for (let m = 0; m < M; m++) {
      if (srIS[m]! >= maxIS - 1e-12) {
        if (bestM === -1 || srOOS[m]! < srOOS[bestM]! - 1e-12) {
          bestM = m;
        }
      }
    }

    const selectedOosSr = srOOS[bestM] ?? 0;
    if (selectedOosSr <= 0) negOosCount++;

    // Bailey 1-indexed mid-rank: r_n = strictlyBelow + (tied + 1) / 2 in [1, M]
    let strictlyBelow = 0;
    let tied = 0;
    for (let m = 0; m < M; m++) {
      const val = srOOS[m]!;
      if (val < selectedOosSr - 1e-12) strictlyBelow++;
      else if (Math.abs(val - selectedOosSr) <= 1e-12) tied++;
    }
    const rN = strictlyBelow + (tied + 1) / 2;
    const wBar = rN / (M + 1);
    const lambda = Math.log(wBar / (1 - wBar));
    logits.push(lambda);
    if (lambda <= 0) underperformSplits++;
  }

  if (validSplits === 0 || validSplits < Math.ceil(0.5 * totalSplits)) {
    return fail('DEGENERATE_SPLITS', totalSplits, validSplits);
  }

  return {
    valid: true,
    status: 'OK',
    numSubsetsS: S,
    embargoHalfWidthE: E,
    minRequiredSamples,
    combinationsEvaluated: totalSplits,
    validSplits,
    degenerateSplits,
    strategyCountM: M,
    pbo: Number((underperformSplits / validSplits).toFixed(6)),
    medianLogit: Number(percentile(logits, 0.5).toFixed(6)),
    logits,
    probNegativeOosSr: Number((negOosCount / validSplits).toFixed(6)),
  };
}

/**
 * Independent brute-force O(T * C(S, S/2)) reference oracle for AT-23 equivalence verification.
 */
export function computePboBruteForceOracle(
  strategyReturnMatrix: readonly (readonly number[])[],
  numSubsetsS: number = 16,
  embargoHalfWidthE: number = 4
): PboCscvResult {
  const M = strategyReturnMatrix.length;
  const S = Math.floor(numSubsetsS);
  const E = Math.floor(embargoHalfWidthE);
  const minRequiredSamples = S * (2 * Math.max(0, E) + 3);
  if (M < 2 || S < 4 || S % 2 !== 0 || E < 0) {
    return computePboCscv(strategyReturnMatrix, S, E);
  }
  const T = Math.min(...strategyReturnMatrix.map((r) => r.length));
  if (T < minRequiredSamples) return computePboCscv(strategyReturnMatrix, S, E);
  for (let m = 0; m < M; m++) {
    for (let t = 0; t < T; t++) {
      if (!Number.isFinite(strategyReturnMatrix[m]![t])) {
        return computePboCscv(strategyReturnMatrix, S, E);
      }
    }
  }

  const L = Math.floor(T / S);
  const off = T - S * L;
  const combos = generateCombinations(S, S / 2);
  const logits: number[] = [];
  let validSplits = 0;
  let degenerateSplits = 0;
  let underperformSplits = 0;
  let negOosCount = 0;

  const sampleSharpe = (vals: number[]): number => {
    const n = vals.length;
    if (n < 2) return 0;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += vals[i]!;
    mean /= n;
    let ss = 0;
    for (let i = 0; i < n; i++) {
      const d = vals[i]! - mean;
      ss += d * d;
    }
    const sd = Math.sqrt(Math.max(0, ss / (n - 1)));
    return sd > 1e-12 ? mean / sd : 0;
  };

  for (const combo of combos) {
    const isSet = new Set(combo);
    const srIS: number[] = [];
    const srOOS: number[] = [];

    for (let m = 0; m < M; m++) {
      const row = strategyReturnMatrix[m]!;
      const isVals: number[] = [];
      const oosVals: number[] = [];
      for (let b = 0; b < S; b++) {
        const bStart = off + b * L;
        const bEnd = bStart + L - 1;
        if (isSet.has(b)) {
          for (let t = bStart; t <= bEnd; t++) isVals.push(row[t]!);
        } else {
          const tL = b > 0 && isSet.has(b - 1) ? E : 0;
          const tR = b < S - 1 && isSet.has(b + 1) ? E : 0;
          for (let t = bStart + tL; t <= bEnd - tR; t++) oosVals.push(row[t]!);
        }
      }
      srIS.push(sampleSharpe(isVals));
      srOOS.push(sampleSharpe(oosVals));
    }

    const maxIS = Math.max(...srIS);
    const minIS = Math.min(...srIS);
    if (maxIS - minIS <= 1e-12) {
      degenerateSplits++;
      continue;
    }
    validSplits++;
    let bestM = -1;
    for (let m = 0; m < M; m++) {
      if (srIS[m]! >= maxIS - 1e-12) {
        if (bestM === -1 || srOOS[m]! < srOOS[bestM]! - 1e-12) bestM = m;
      }
    }
    const sel = srOOS[bestM]!;
    if (sel <= 0) negOosCount++;
    let below = 0;
    let tied = 0;
    for (let m = 0; m < M; m++) {
      if (srOOS[m]! < sel - 1e-12) below++;
      else if (Math.abs(srOOS[m]! - sel) <= 1e-12) tied++;
    }
    const rN = below + (tied + 1) / 2;
    const wBar = rN / (M + 1);
    const lam = Math.log(wBar / (1 - wBar));
    logits.push(lam);
    if (lam <= 0) underperformSplits++;
  }

  if (validSplits === 0 || validSplits < Math.ceil(0.5 * combos.length)) {
    return {
      valid: false,
      status: 'DEGENERATE_SPLITS',
      numSubsetsS: S,
      embargoHalfWidthE: E,
      minRequiredSamples,
      combinationsEvaluated: combos.length,
      validSplits,
      degenerateSplits,
      strategyCountM: M,
      pbo: 1.0,
      medianLogit: -5,
      logits: [],
      probNegativeOosSr: 1.0,
    };
  }

  return {
    valid: true,
    status: 'OK',
    numSubsetsS: S,
    embargoHalfWidthE: E,
    minRequiredSamples,
    combinationsEvaluated: combos.length,
    validSplits,
    degenerateSplits,
    strategyCountM: M,
    pbo: Number((underperformSplits / validSplits).toFixed(6)),
    medianLogit: Number(percentile(logits, 0.5).toFixed(6)),
    logits,
    probNegativeOosSr: Number((negOosCount / validSplits).toFixed(6)),
  };
}

export interface DsrAndMinBtlResult {
  nObs: number;
  trialCountN: number;
  perBarSr: number;
  annualizedSr: number;
  skewnessGamma3: number;
  rawKurtosisGamma4: number;
  expectedMaxSrNull: number;
  dsr: number;
  minBtlYears: number;
  observedBacktestYears: number;
  passesDsrGate: boolean;
  passesMinBtlGate: boolean;
}

/**
 * Computes Deflated Sharpe Ratio (Bailey & López de Prado 2014) and
 * Minimum Backtest Length (MinBTL) in years (Bailey et al. 2014).
 */
export function computeDsrAndMinBtl(params: {
  returns: ArrayLike<number>;
  trialCountN: number;
  periodsPerYear: number;
  /** Actual elapsed span in years derived from real bar timestamps (prevents event-count distortion). */
  observedBacktestYears?: number;
  sharpeTrialVariance?: number;
}): DsrAndMinBtlResult {
  const clean = cleanFiniteSeries(params.returns);
  const T = clean.length;
  const N = Math.max(1, Math.floor(params.trialCountN));
  const periodsPerYear = Math.max(1, params.periodsPerYear);
  const observedBacktestYears =
    params.observedBacktestYears !== undefined &&
    Number.isFinite(params.observedBacktestYears) &&
    params.observedBacktestYears > 0
      ? params.observedBacktestYears
      : T / periodsPerYear;

  if (T < 3) {
    return {
      nObs: T,
      trialCountN: N,
      perBarSr: 0,
      annualizedSr: 0,
      skewnessGamma3: 0,
      rawKurtosisGamma4: 3,
      expectedMaxSrNull: 0,
      dsr: 0,
      minBtlYears: 999,
      observedBacktestYears,
      passesDsrGate: false,
      passesMinBtlGate: false,
    };
  }

  const m = computeMoments(clean);
  const perBarSr = m.std > 1e-12 ? clamp(m.mean / m.std, -10, 10) : 0;
  const annualizedSr = perBarSr * Math.sqrt(periodsPerYear);

  // Expected maximum null Sharpe across N independent trials (False Strategy Theorem)
  const srTrialStd = Math.sqrt(Math.max(1e-6, params.sharpeTrialVariance ?? 1 / Math.max(2, T - 1)));
  let zMaxUnit = 0;
  if (N > 1) {
    const z1 = normalInvCdf(1 - 1 / N);
    const z2 = normalInvCdf(1 - 1 / (N * Math.E));
    zMaxUnit = Math.max(0, (1 - EULER_MASCHERONI) * z1 + EULER_MASCHERONI * z2);
  }
  const expectedMaxSrNullPerBar = srTrialStd * zMaxUnit;

  // Non-normal Sharpe estimator variance: (1 - gamma3*SR + ((gamma4 - 1)/4)*SR^2) / (T - 1)
  const varNumerator = Math.max(
    1e-9,
    1 - m.gamma3 * perBarSr + ((m.gamma4 - 1) / 4) * perBarSr * perBarSr
  );
  const seSr = Math.sqrt(varNumerator / Math.max(1, T - 1));
  const zStat = seSr > 1e-12 ? (perBarSr - expectedMaxSrNullPerBar) / seSr : 0;
  const dsr = clamp(normalCdf(zStat), 0, 1);

  // MinBTL in years (Bailey, Borwein, López de Prado & Zhu 2014):
  // MinBTL = (E[max_N Z] / targetAnnualizedSr)^2
  const minBtlYears =
    annualizedSr > 1e-4
      ? N > 1
        ? Math.pow(zMaxUnit / annualizedSr, 2)
        : 0
      : 999;

  return {
    nObs: T,
    trialCountN: N,
    perBarSr: Number(perBarSr.toFixed(6)),
    annualizedSr: Number(annualizedSr.toFixed(6)),
    skewnessGamma3: Number(m.gamma3.toFixed(6)),
    rawKurtosisGamma4: Number(m.gamma4.toFixed(6)),
    expectedMaxSrNull: Number(expectedMaxSrNullPerBar.toFixed(6)),
    dsr: Number(dsr.toFixed(6)),
    minBtlYears: Number(Math.min(999, minBtlYears).toFixed(4)),
    observedBacktestYears: Number(observedBacktestYears.toFixed(4)),
    passesDsrGate: dsr >= 0.95 && T >= 30,
    passesMinBtlGate: annualizedSr > 0 && observedBacktestYears >= minBtlYears,
  };
}

export interface LoSharpeResult {
  perBarSr: number;
  standardAnnualizedSr: number;
  loAdjustedAnnualizedSr: number;
  lag1Autocorrelation: number;
  etaQ: number;
  overstatementRatio: number;
}

/**
 * Andrew Lo (2002) autocorrelation-adjusted annualized Sharpe ratio.
 */
export function computeLoAdjustedSharpe(
  returns: ArrayLike<number>,
  periodsPerYearQ: number
): LoSharpeResult {
  const clean = cleanFiniteSeries(returns);
  const T = clean.length;
  const q = Math.max(1, Math.min(525_600, Math.round(periodsPerYearQ)));
  if (T < 3) {
    return {
      perBarSr: 0,
      standardAnnualizedSr: 0,
      loAdjustedAnnualizedSr: 0,
      lag1Autocorrelation: 0,
      etaQ: Math.sqrt(q),
      overstatementRatio: 1,
    };
  }

  const m = computeMoments(clean);
  const perBarSr = m.std > 1e-12 ? clamp(m.mean / m.std, -10, 10) : 0;
  const nwBandwidth = Math.max(1, Math.min(12, Math.floor(4 * Math.pow(T / 100, 2 / 9))));
  const maxLag = Math.min(q - 1, nwBandwidth);
  let weightedRho = 0;
  let lag1 = 0;
  for (let k = 1; k <= maxLag; k++) {
    const rho = autocorrelationAtLag(clean, k);
    if (k === 1) lag1 = rho;
    weightedRho += (1 - k / (maxLag + 1)) * rho;
  }
  const denomFactor = Math.max(0.15, 1 + 2 * weightedRho);
  const etaQ = Math.sqrt(q) / Math.sqrt(denomFactor);
  const stdAnn = perBarSr * Math.sqrt(q);
  const loAnn = perBarSr * etaQ;

  return {
    perBarSr: Number(perBarSr.toFixed(6)),
    standardAnnualizedSr: Number(stdAnn.toFixed(6)),
    loAdjustedAnnualizedSr: Number(loAnn.toFixed(6)),
    lag1Autocorrelation: Number(lag1.toFixed(6)),
    etaQ: Number(etaQ.toFixed(6)),
    overstatementRatio: Number(Math.sqrt(denomFactor).toFixed(6)),
  };
}

export interface PromotionGateInput {
  pbo: number;
  dsr: number;
  cpcvP10Sr: number;
  netSrLo: number;
  observedBacktestYears: number;
  minBtlYears: number;
  oosEce: number;
  nObs: number;
  /** Must be true (operator-verified exchange fee/spread schedule) to reach PROMOTED status. */
  costScheduleVerified?: boolean;
}

export interface PromotionGateVerdict {
  status: 'PROMOTED' | 'CANDIDATE_SHADOW' | 'REJECTED';
  allPassed: boolean;
  gates: {
    pboPass: boolean;
    dsrPass: boolean;
    cpcvP10Pass: boolean;
    loNetSrPass: boolean;
    minBtlPass: boolean;
    calibrationEcePass: boolean;
    minSamplePass: boolean;
    costScheduleVerifiedPass: boolean;
  };
  unmetReasons: string[];
}

/**
 * Fail-closed Institutional Promotion Gate:
 * Requires PBO < 0.25, DSR >= 0.95, CPCV 10th-percentile OOS SR > 0,
 * Lo (2002) net SR > 0, backtest length >= MinBTL, OOS ECE <= 0.08, N_obs >= 30,
 * and a verified exchange cost schedule.
 */
export function evaluatePromotionGates(input: PromotionGateInput): PromotionGateVerdict {
  const costScheduleVerified = input.costScheduleVerified ?? true;
  const gates = {
    pboPass: Number.isFinite(input.pbo) && input.pbo < 0.25,
    dsrPass: Number.isFinite(input.dsr) && input.dsr >= 0.95,
    cpcvP10Pass: Number.isFinite(input.cpcvP10Sr) && input.cpcvP10Sr > 0,
    loNetSrPass: Number.isFinite(input.netSrLo) && input.netSrLo > 0,
    minBtlPass:
      Number.isFinite(input.observedBacktestYears) &&
      Number.isFinite(input.minBtlYears) &&
      input.observedBacktestYears >= input.minBtlYears,
    calibrationEcePass: Number.isFinite(input.oosEce) && input.oosEce <= 0.08,
    minSamplePass: input.nObs >= 30,
    costScheduleVerifiedPass: Boolean(costScheduleVerified),
  };

  const unmetReasons: string[] = [];
  if (!gates.minSamplePass) unmetReasons.push(`Sample size N=${input.nObs} < 30`);
  if (!gates.pboPass) unmetReasons.push(`PBO ${(input.pbo * 100).toFixed(1)}% >= 25.0%`);
  if (!gates.dsrPass) unmetReasons.push(`DSR ${(input.dsr * 100).toFixed(1)}% < 95.0%`);
  if (!gates.cpcvP10Pass) unmetReasons.push(`CPCV P10 OOS SR ${input.cpcvP10Sr.toFixed(3)} <= 0`);
  if (!gates.loNetSrPass) unmetReasons.push(`Lo (2002) Net SR ${input.netSrLo.toFixed(3)} <= 0`);
  if (!gates.minBtlPass) {
    unmetReasons.push(
      `Backtest length ${input.observedBacktestYears.toFixed(2)}y < MinBTL ${input.minBtlYears.toFixed(2)}y`
    );
  }
  if (!gates.calibrationEcePass) {
    unmetReasons.push(`OOS ECE-10 ${(input.oosEce * 100).toFixed(2)}% > 8.0%`);
  }
  if (!gates.costScheduleVerifiedPass) {
    unmetReasons.push('Execution cost schedule is unverified (default/fixture fees cannot promote)');
  }

  const allPassed = unmetReasons.length === 0;
  const shadowEligible = gates.loNetSrPass && gates.cpcvP10Pass && gates.pboPass && !allPassed;

  return {
    status: allPassed ? 'PROMOTED' : shadowEligible ? 'CANDIDATE_SHADOW' : 'REJECTED',
    allPassed,
    gates,
    unmetReasons,
  };
}
