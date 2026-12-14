import { clamp, normalCdf } from './stats.js';

/**
 * Module 2.3c: Probability-Calibrated Bet Sizing (López de Prado, AFML Ch. 10)
 * - z = (p - 0.5) / sqrt(p * (1 - p))
 * - m = side * max(0, 2 * normalCdf(z) - 1) (zero size if p <= costAdjustedThreshold)
 * - avgActiveSignals across overlapping [t0, t1] bets
 * - discreteSignal(m, stepSize = 0.05 | 0.10)
 */

export interface ActiveBetInterval {
  t0: number;
  t1: number;
  side: 1 | -1;
  calibratedProb: number;
  /** Optional strictly causal bet-level cost threshold evaluated at t0 */
  costAdjustedThreshold?: number;
}

export interface BetSizeComputation {
  clampedProb: number;
  zScore: number;
  rawSize: number;
  discretizedSize: number;
  passedThreshold: boolean;
}

export function discreteSignal(m: number, stepSize: 0.05 | 0.1 = 0.1): number {
  if (!Number.isFinite(m)) return 0;
  const step = stepSize > 0 ? stepSize : 0.1;
  const rounded = Math.round(m / step) * step;
  return Number(clamp(rounded, -1, 1).toFixed(6));
}

export function computeCalibratedBetSize(params: {
  calibratedProb: number;
  side: 1 | -1;
  costAdjustedThreshold?: number;
  stepSize?: 0.05 | 0.1;
}): BetSizeComputation {
  const threshold = clamp(params.costAdjustedThreshold ?? 0.5, 0.5, 0.99);
  const p = clamp(params.calibratedProb, 1e-6, 1 - 1e-6);

  if (p <= threshold) {
    return {
      clampedProb: p,
      zScore: (p - 0.5) / Math.sqrt(p * (1 - p)),
      rawSize: 0,
      discretizedSize: 0,
      passedThreshold: false,
    };
  }

  const z = (p - 0.5) / Math.sqrt(p * (1 - p));
  const rawMag = Math.max(0, 2 * normalCdf(z) - 1);
  const rawSize = clamp(params.side * rawMag, -1, 1);
  const discretizedSize = discreteSignal(rawSize, params.stepSize ?? 0.1);

  return {
    clampedProb: p,
    zScore: Number(z.toFixed(6)),
    rawSize: Number(rawSize.toFixed(6)),
    discretizedSize,
    passedThreshold: true,
  };
}

/**
 * Averages all concurrent active bets overlapping each bar t in [0, totalBars - 1],
 * then optionally discretizes by stepSize (0.05 or 0.10) to curb turnover.
 */
export function avgActiveSignals(params: {
  bets: readonly ActiveBetInterval[];
  totalBars: number;
  costAdjustedThreshold?: number;
  stepSize?: 0.05 | 0.1;
}): Float64Array {
  const T = Math.max(0, Math.floor(params.totalBars));
  const out = new Float64Array(T);
  if (T === 0 || params.bets.length === 0) return out;

  const sumSignal = new Float64Array(T);
  const activeCount = new Int32Array(T);

  for (const bet of params.bets) {
    const sized = computeCalibratedBetSize({
      calibratedProb: bet.calibratedProb,
      side: bet.side,
      costAdjustedThreshold: bet.costAdjustedThreshold ?? params.costAdjustedThreshold,
      stepSize: params.stepSize,
    });
    if (sized.rawSize === 0) continue;

    const start = Math.max(0, Math.min(T - 1, Math.trunc(bet.t0)));
    const end = Math.max(start, Math.min(T - 1, Math.trunc(bet.t1)));
    for (let t = start; t <= end; t++) {
      sumSignal[t] = (sumSignal[t] ?? 0) + sized.rawSize;
      activeCount[t] = (activeCount[t] ?? 0) + 1;
    }
  }

  const step = params.stepSize ?? 0.1;
  for (let t = 0; t < T; t++) {
    const cnt = activeCount[t] ?? 0;
    if (cnt > 0) {
      out[t] = discreteSignal((sumSignal[t] ?? 0) / cnt, step);
    }
  }
  return out;
}
