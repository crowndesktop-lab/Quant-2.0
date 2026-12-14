import crypto from 'node:crypto';
import { OhlcBarInput, sanitizeOhlcBars } from './volatility.js';

/**
 * Module 2.3a: Symmetric CUSUM Event Sampling, Triple-Barrier Labeling,
 * and Sample Concurrency / Average Uniqueness (López de Prado, AFML Ch. 2–4).
 */

export const MAX_CUSUM_LOOKBACK = 500;
export const DEFAULT_CUSUM_COLD_START_LOOKBACK = 240;

export interface CusumEvent {
  barIndex: number;
  ts_utc: number;
  direction: 1 | -1;
  threshold: number;
  triggerAccumulator: number;
}

export interface CusumCheckpointState {
  symbol: string;
  timeframe: string;
  k_cusum: number;
  vol_window: number;
  vol_estimator: string;
  checkpoint_version: number;
  s_pos: number;
  s_neg: number;
  last_closed_open_ts_utc: number;
  converged: number;
  state_hash: string;
}

export function computeCusumCheckpointHash(params: {
  symbol: string;
  timeframe: string;
  k_cusum: number;
  vol_window: number;
  vol_estimator: string;
  checkpoint_version: number;
  s_pos: number;
  s_neg: number;
  last_closed_open_ts_utc: number;
  converged: number;
}): string {
  const payload = JSON.stringify({
    checkpoint_version: params.checkpoint_version,
    converged: params.converged ? 1 : 0,
    k_cusum: Number(params.k_cusum.toFixed(6)),
    last_closed_open_ts_utc: Math.trunc(params.last_closed_open_ts_utc),
    s_neg: Number(params.s_neg.toFixed(12)),
    s_pos: Number(params.s_pos.toFixed(12)),
    symbol: params.symbol.trim().toUpperCase(),
    timeframe: params.timeframe,
    vol_estimator: params.vol_estimator,
    vol_window: Math.trunc(params.vol_window),
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export function validateCusumCheckpoint(params: {
  checkpoint: CusumCheckpointState | null | undefined;
  symbol: string;
  timeframe: string;
  kCusum: number;
  volWindow: number;
  volEstimator: string;
  barTimestamps: ArrayLike<number>;
  expectedBarIntervalMs?: number;
}): {
  valid: boolean;
  resumeFromIndex: number;
  reason: string;
} {
  const cp = params.checkpoint;
  if (!cp) return { valid: false, resumeFromIndex: -1, reason: 'NO_CHECKPOINT' };
  if (cp.checkpoint_version !== 1) {
    return { valid: false, resumeFromIndex: -1, reason: 'UNSUPPORTED_CHECKPOINT_VERSION' };
  }
  if (
    cp.symbol.trim().toUpperCase() !== params.symbol.trim().toUpperCase() ||
    cp.timeframe !== params.timeframe ||
    Math.abs(cp.k_cusum - params.kCusum) > 1e-9 ||
    cp.vol_window !== Math.trunc(params.volWindow) ||
    cp.vol_estimator !== params.volEstimator
  ) {
    return { valid: false, resumeFromIndex: -1, reason: 'CHECKPOINT_PARAM_MISMATCH' };
  }
  if (
    !Number.isFinite(cp.s_pos) ||
    !Number.isFinite(cp.s_neg) ||
    cp.s_pos < 0 ||
    cp.s_neg > 0 ||
    cp.converged !== 1
  ) {
    return { valid: false, resumeFromIndex: -1, reason: 'CHECKPOINT_INVALID_BOUNDS' };
  }
  const expectedHash = computeCusumCheckpointHash(cp);
  if (expectedHash !== cp.state_hash) {
    return { valid: false, resumeFromIndex: -1, reason: 'CHECKPOINT_HASH_MISMATCH' };
  }

  // Locate checkpoint bar in contiguous timestamp sequence (no gap allowed)
  let matchIdx = -1;
  for (let i = 0; i < params.barTimestamps.length; i++) {
    if (Math.trunc(params.barTimestamps[i]!) === Math.trunc(cp.last_closed_open_ts_utc)) {
      matchIdx = i;
      break;
    }
  }
  if (matchIdx === -1) {
    return { valid: false, resumeFromIndex: -1, reason: 'CHECKPOINT_TIMESTAMP_GAP' };
  }

  if (params.expectedBarIntervalMs && params.expectedBarIntervalMs > 0) {
    for (let i = matchIdx + 1; i < params.barTimestamps.length; i++) {
      const diff = Math.trunc(params.barTimestamps[i]!) - Math.trunc(params.barTimestamps[i - 1]!);
      if (diff !== Math.trunc(params.expectedBarIntervalMs)) {
        return { valid: false, resumeFromIndex: -1, reason: 'CHECKPOINT_CONTINUITY_GAP' };
      }
    }
  }

  return { valid: true, resumeFromIndex: matchIdx, reason: 'OK' };
}

export interface ConvergentCusumResult {
  converged: boolean;
  usedCheckpoint: boolean;
  checkpointRejectReason: string | null;
  hasPosReset: boolean;
  hasNegReset: boolean;
  convergedAfterIndex: number | null;
  lookbackUsed: number;
  warning: 'CUSUM_CONVERGENCE_EXHAUSTED' | null;
  /** All CUSUM events observed during the run */
  allEvents: CusumEvent[];
  /** Live-eligible events strictly after two-sided convergence (empty if unconverged) */
  liveEvents: CusumEvent[];
  finalSPos: number;
  finalSNeg: number;
  nextCheckpoint: CusumCheckpointState | null;
}

/**
 * Tier 3B.3.1 P1-001 Two-Sided Convergent Symmetric CUSUM Filter:
 * - Resumes in O(delta) from a verified SQLite checkpoint if valid & contiguous.
 * - Otherwise cold-starts from 240 bars and widens up to MAX_CUSUM_LOOKBACK = 500 bars
 *   until BOTH S^+ and S^- have reset at least once (t > max(t_pos, t_neg)).
 * - Fails closed with converged = false, liveEvents = [], warning = 'CUSUM_CONVERGENCE_EXHAUSTED'
 *   if two-sided convergence cannot be reached within MAX_CUSUM_LOOKBACK bars.
 */
export function runConvergentCusumFilter(params: {
  symbol: string;
  timeframe: string;
  closes: ArrayLike<number>;
  timestamps: ArrayLike<number>;
  sigmaCausal: ArrayLike<number>;
  kCusum?: number;
  volWindow?: number;
  volEstimator?: string;
  minThreshold?: number;
  checkpoint?: CusumCheckpointState | null;
  expectedBarIntervalMs?: number;
  maxLookback?: number;
}): ConvergentCusumResult {
  const T = params.closes.length;
  const kCusum = Math.max(0.1, params.kCusum ?? 1.5);
  const volWindow = Math.trunc(params.volWindow ?? 21);
  const volEstimator = params.volEstimator ?? 'AUTO';
  const minH = Math.max(1e-6, params.minThreshold ?? 1e-5);
  const maxLookback = Math.min(MAX_CUSUM_LOOKBACK, Math.max(2, params.maxLookback ?? MAX_CUSUM_LOOKBACK));

  const cpCheck = validateCusumCheckpoint({
    checkpoint: params.checkpoint,
    symbol: params.symbol,
    timeframe: params.timeframe,
    kCusum,
    volWindow,
    volEstimator,
    barTimestamps: params.timestamps,
    expectedBarIntervalMs: params.expectedBarIntervalMs,
  });

  if (cpCheck.valid && params.checkpoint) {
    let sPos = params.checkpoint.s_pos;
    let sNeg = params.checkpoint.s_neg;
    const events: CusumEvent[] = [];
    for (let t = cpCheck.resumeFromIndex + 1; t < T; t++) {
      const prevC = params.closes[t - 1] ?? 0;
      const currC = params.closes[t] ?? 0;
      if (!Number.isFinite(prevC) || !Number.isFinite(currC) || prevC <= 0 || currC <= 0) {
        continue;
      }
      const diff = Math.log(currC / prevC);
      const laggedSigma = params.sigmaCausal[t - 1] ?? 0;
      const h = kCusum * Math.max(Number.isFinite(laggedSigma) ? laggedSigma : 0, minH);
      sPos = Math.max(0, sPos + diff);
      sNeg = Math.min(0, sNeg + diff);
      if (sPos >= h) {
        events.push({
          barIndex: t,
          ts_utc: Number(params.timestamps[t] ?? t),
          direction: 1,
          threshold: h,
          triggerAccumulator: sPos,
        });
        sPos = 0;
      } else if (sNeg <= -h) {
        events.push({
          barIndex: t,
          ts_utc: Number(params.timestamps[t] ?? t),
          direction: -1,
          threshold: h,
          triggerAccumulator: sNeg,
        });
        sNeg = 0;
      }
    }

    const lastTs = T > 0 ? Math.trunc(params.timestamps[T - 1]!) : params.checkpoint.last_closed_open_ts_utc;
    const nextCpBase = {
      symbol: params.symbol.trim().toUpperCase(),
      timeframe: params.timeframe,
      k_cusum: kCusum,
      vol_window: volWindow,
      vol_estimator: volEstimator,
      checkpoint_version: 1,
      s_pos: sPos,
      s_neg: sNeg,
      last_closed_open_ts_utc: lastTs,
      converged: 1,
    };
    return {
      converged: true,
      usedCheckpoint: true,
      checkpointRejectReason: null,
      hasPosReset: true,
      hasNegReset: true,
      convergedAfterIndex: cpCheck.resumeFromIndex,
      lookbackUsed: T - cpCheck.resumeFromIndex,
      warning: null,
      allEvents: events,
      liveEvents: events,
      finalSPos: sPos,
      finalSNeg: sNeg,
      nextCheckpoint: {
        ...nextCpBase,
        state_hash: computeCusumCheckpointHash(nextCpBase),
      },
    };
  }

  // Cold-start with progressive lookback widening: 240 -> 360 -> 500 (capped at min(T, maxLookback))
  const windowPlan = [
    Math.min(T, DEFAULT_CUSUM_COLD_START_LOOKBACK),
    Math.min(T, 360),
    Math.min(T, maxLookback),
  ].filter((v, idx, arr) => v >= 2 && arr.indexOf(v) === idx);

  let lastResult: ConvergentCusumResult = {
    converged: false,
    usedCheckpoint: false,
    checkpointRejectReason: params.checkpoint ? cpCheck.reason : null,
    hasPosReset: false,
    hasNegReset: false,
    convergedAfterIndex: null,
    lookbackUsed: Math.min(T, maxLookback),
    warning: 'CUSUM_CONVERGENCE_EXHAUSTED',
    allEvents: [],
    liveEvents: [],
    finalSPos: 0,
    finalSNeg: 0,
    nextCheckpoint: null,
  };

  for (const winLen of windowPlan) {
    const startIdx = Math.max(0, T - winLen);
    let sPos = 0;
    let sNeg = 0;
    let tPos: number | null = null;
    let tNeg: number | null = null;
    const allEvents: CusumEvent[] = [];

    for (let t = startIdx + 1; t < T; t++) {
      const prevC = params.closes[t - 1] ?? 0;
      const currC = params.closes[t] ?? 0;
      if (!Number.isFinite(prevC) || !Number.isFinite(currC) || prevC <= 0 || currC <= 0) {
        continue;
      }
      const diff = Math.log(currC / prevC);
      const laggedSigma = params.sigmaCausal[t - 1] ?? 0;
      const h = kCusum * Math.max(Number.isFinite(laggedSigma) ? laggedSigma : 0, minH);

      sPos = Math.max(0, sPos + diff);
      sNeg = Math.min(0, sNeg + diff);

      if (sPos >= h) {
        allEvents.push({
          barIndex: t,
          ts_utc: Number(params.timestamps[t] ?? t),
          direction: 1,
          threshold: h,
          triggerAccumulator: sPos,
        });
        sPos = 0;
        if (tPos === null) tPos = t;
      } else if (sNeg <= -h) {
        allEvents.push({
          barIndex: t,
          ts_utc: Number(params.timestamps[t] ?? t),
          direction: -1,
          threshold: h,
          triggerAccumulator: sNeg,
        });
        sNeg = 0;
        if (tNeg === null) tNeg = t;
      }
    }

    const converged = tPos !== null && tNeg !== null;
    const convergedAfterIndex = converged ? Math.max(tPos!, tNeg!) : null;
    const liveEvents = converged
      ? allEvents.filter((ev) => ev.barIndex > convergedAfterIndex!)
      : [];

    const lastTs = T > 0 ? Math.trunc(params.timestamps[T - 1]!) : 0;
    const nextCpBase = {
      symbol: params.symbol.trim().toUpperCase(),
      timeframe: params.timeframe,
      k_cusum: kCusum,
      vol_window: volWindow,
      vol_estimator: volEstimator,
      checkpoint_version: 1,
      s_pos: sPos,
      s_neg: sNeg,
      last_closed_open_ts_utc: lastTs,
      converged: converged ? 1 : 0,
    };

    lastResult = {
      converged,
      usedCheckpoint: false,
      checkpointRejectReason: params.checkpoint ? cpCheck.reason : null,
      hasPosReset: tPos !== null,
      hasNegReset: tNeg !== null,
      convergedAfterIndex,
      lookbackUsed: winLen,
      warning: converged ? null : 'CUSUM_CONVERGENCE_EXHAUSTED',
      allEvents,
      liveEvents,
      finalSPos: sPos,
      finalSNeg: sNeg,
      nextCheckpoint: converged
        ? { ...nextCpBase, state_hash: computeCusumCheckpointHash(nextCpBase) }
        : null,
    };

    if (converged) {
      return lastResult;
    }
  }

  return lastResult;
}

/**
 * Symmetric CUSUM Filter on log closes ln(C_t) with causal threshold
 * h_t = k_cusum * max(sigma_causal[t - 1], 1e-5).
 */
export function runSymmetricCusumFilter(params: {
  closes: ArrayLike<number>;
  timestamps?: ArrayLike<number>;
  /** Strictly causal per-bar volatility series; bar t consumes sigmaCausal[t - 1]. */
  sigmaCausal: ArrayLike<number>;
  kCusum?: number;
  minThreshold?: number;
}): CusumEvent[] {
  const T = params.closes.length;
  const kCusum = Math.max(0.1, params.kCusum ?? 1.5);
  const minH = Math.max(1e-6, params.minThreshold ?? 1e-5);
  const events: CusumEvent[] = [];

  if (T < 2) return events;

  let sPos = 0;
  let sNeg = 0;

  for (let t = 1; t < T; t++) {
    const prevC = params.closes[t - 1] ?? 0;
    const currC = params.closes[t] ?? 0;
    if (!Number.isFinite(prevC) || !Number.isFinite(currC) || prevC <= 0 || currC <= 0) {
      continue;
    }
    const diff = Math.log(currC / prevC);
    const laggedSigma = params.sigmaCausal[t - 1] ?? 0;
    const h = kCusum * Math.max(Number.isFinite(laggedSigma) ? laggedSigma : 0, minH);

    sPos = Math.max(0, sPos + diff);
    sNeg = Math.min(0, sNeg + diff);

    if (sPos > h) {
      events.push({
        barIndex: t,
        ts_utc: Number(params.timestamps?.[t] ?? t),
        direction: 1,
        threshold: h,
        triggerAccumulator: sPos,
      });
      sPos = 0;
    } else if (sNeg < -h) {
      events.push({
        barIndex: t,
        ts_utc: Number(params.timestamps?.[t] ?? t),
        direction: -1,
        threshold: h,
        triggerAccumulator: sNeg,
      });
      sNeg = 0;
    }
  }

  return events;
}

export interface PrimarySignalEvent {
  t0: number;
  side: 1 | -1;
}

export interface TripleBarrierLabel {
  t0: number;
  t1: number;
  ts0: number;
  ts1: number;
  side: 1 | -1;
  /** +1 = profit take, -1 = stop loss (incl. conservative tie-break), 0 = vertical timeout */
  outcome: 1 | -1 | 0;
  hitReason: 'PROFIT_TAKE' | 'STOP_LOSS' | 'TIE_STOP_LOSS' | 'VERTICAL_TIMEOUT';
  tpRet: number;
  slRet: number;
  realizedRet: number;
  /** Causal round-trip execution cost fraction applied at t0 */
  appliedRoundTripCost: number;
  /** Binary meta-label: 1 iff realizedRet > appliedRoundTripCost, else 0 */
  metaY: 0 | 1;
}

/**
 * Triple-Barrier Labeling with mandatory conservative intra-bar tie-breaker:
 * If BOTH profit-take and stop-loss trigger on the same bar t, assigns stop-loss
 * (outcome = -1, t1 = t, realizedRet = slRet).
 */
export function computeTripleBarrierLabels(params: {
  bars: readonly OhlcBarInput[];
  events: readonly PrimarySignalEvent[];
  /** Causal per-bar volatility at index t0 (uses bars <= t0). */
  sigmaCausal: ArrayLike<number>;
  ptMult?: number;
  slMult?: number;
  horizonBars?: number;
  roundTripCost?: number;
  /** Optional strictly causal per-bar round-trip cost fraction (bar t0 uses roundTripCostByBar[t0]). */
  roundTripCostByBar?: ArrayLike<number>;
  minVolFloor?: number;
}): TripleBarrierLabel[] {
  const bars = sanitizeOhlcBars(params.bars);
  const T = bars.length;
  const ptMult = Math.max(0.1, params.ptMult ?? 2.0);
  const slMult = Math.max(0.1, params.slMult ?? 1.5);
  const horizonBars = Math.max(1, Math.floor(params.horizonBars ?? 12));
  const fallbackRoundTripCost = Math.max(0, params.roundTripCost ?? 0.001);
  const minVolFloor = Math.max(1e-6, params.minVolFloor ?? 1e-4);

  const labels: TripleBarrierLabel[] = [];
  if (T < 2) return labels;

  for (const ev of params.events) {
    const t0 = Math.trunc(ev.t0);
    if (t0 < 0 || t0 >= T - 1) continue;
    const entryBar = bars[t0];
    if (!entryBar) continue;

    const rawSigma = params.sigmaCausal[t0] ?? 0;
    const sigma0 = Math.max(Number.isFinite(rawSigma) ? rawSigma : 0, minVolFloor);
    const tpRet = ptMult * sigma0;
    const slRet = -slMult * sigma0;
    const tVert = Math.min(t0 + horizonBars, T - 1);
    const entryPrice = entryBar.close;

    let t1 = tVert;
    let outcome: 1 | -1 | 0 = 0;
    let hitReason: TripleBarrierLabel['hitReason'] = 'VERTICAL_TIMEOUT';
    let realizedRet = ev.side * ((bars[tVert]!.close - entryPrice) / entryPrice);

    for (let t = t0 + 1; t <= tVert; t++) {
      const b = bars[t]!;
      const favorableExcursion =
        ev.side === 1
          ? (b.high - entryPrice) / entryPrice
          : (entryPrice - b.low) / entryPrice;
      const adverseExcursion =
        ev.side === 1
          ? (b.low - entryPrice) / entryPrice
          : (entryPrice - b.high) / entryPrice;

      const hitTp = favorableExcursion >= tpRet;
      const hitSl = adverseExcursion <= slRet;

      if (hitTp && hitSl) {
        // Mandatory conservative tie-breaker
        outcome = -1;
        hitReason = 'TIE_STOP_LOSS';
        t1 = t;
        realizedRet = slRet;
        break;
      }
      if (hitSl) {
        outcome = -1;
        hitReason = 'STOP_LOSS';
        t1 = t;
        realizedRet = slRet;
        break;
      }
      if (hitTp) {
        outcome = 1;
        hitReason = 'PROFIT_TAKE';
        t1 = t;
        realizedRet = tpRet;
        break;
      }
    }

    const barCostRaw = params.roundTripCostByBar?.[t0];
    const appliedRoundTripCost =
      barCostRaw !== undefined && Number.isFinite(barCostRaw) && barCostRaw >= 0
        ? barCostRaw
        : fallbackRoundTripCost;

    const metaY: 0 | 1 = realizedRet > appliedRoundTripCost ? 1 : 0;
    labels.push({
      t0,
      t1,
      ts0: entryBar.ts_utc,
      ts1: bars[t1]!.ts_utc,
      side: ev.side,
      outcome,
      hitReason,
      tpRet,
      slRet,
      realizedRet,
      appliedRoundTripCost,
      metaY,
    });
  }

  return labels;
}

export interface SampleUniquenessResult {
  barConcurrency: Int32Array;
  averageUniqueness: Float64Array;
  normalizedWeights: Float64Array;
  effectiveIndependentSamples: number;
  meanUniqueness: number;
}

/**
 * Computes bar concurrency c[t] over [t0, t1], per-event average uniqueness
 * uBar[i] = mean(1 / c[t0..t1]), effective independent sample size sum(uBar),
 * and normalized sample weights summing to 1.0 for meta-model training.
 */
export function computeSampleUniqueness(
  labels: readonly Pick<TripleBarrierLabel, 't0' | 't1'>[],
  totalBars: number
): SampleUniquenessResult {
  const T = Math.max(0, Math.floor(totalBars));
  const N = labels.length;
  const barConcurrency = new Int32Array(T);
  const averageUniqueness = new Float64Array(N);
  const normalizedWeights = new Float64Array(N);

  if (N === 0 || T === 0) {
    return {
      barConcurrency,
      averageUniqueness,
      normalizedWeights,
      effectiveIndependentSamples: 0,
      meanUniqueness: 0,
    };
  }

  for (let i = 0; i < N; i++) {
    const lbl = labels[i]!;
    const a = Math.max(0, Math.min(T - 1, Math.trunc(lbl.t0)));
    const b = Math.max(a, Math.min(T - 1, Math.trunc(lbl.t1)));
    for (let t = a; t <= b; t++) {
      barConcurrency[t] = (barConcurrency[t] ?? 0) + 1;
    }
  }

  let sumUniq = 0;
  for (let i = 0; i < N; i++) {
    const lbl = labels[i]!;
    const a = Math.max(0, Math.min(T - 1, Math.trunc(lbl.t0)));
    const b = Math.max(a, Math.min(T - 1, Math.trunc(lbl.t1)));
    let invSum = 0;
    let span = 0;
    for (let t = a; t <= b; t++) {
      const c = barConcurrency[t] ?? 1;
      invSum += 1 / Math.max(1, c);
      span++;
    }
    const u = span > 0 ? invSum / span : 0;
    averageUniqueness[i] = u;
    sumUniq += u;
  }

  for (let i = 0; i < N; i++) {
    normalizedWeights[i] = sumUniq > 0 ? (averageUniqueness[i] ?? 0) / sumUniq : 1 / N;
  }

  return {
    barConcurrency,
    averageUniqueness,
    normalizedWeights,
    effectiveIndependentSamples: sumUniq,
    meanUniqueness: sumUniq / N,
  };
}
