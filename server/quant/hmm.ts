import { clamp, logSumExp } from './stats.js';

/**
 * Module 2.4: Causal 3-State Diagonal-Covariance Gaussian HMM Regime Detector
 * - Features: [logReturn_t, ln(ohlcVol_t)] standardized strictly on training window mean/std
 * - Log-space Baum-Welch EM (expanding-window training only)
 * - Strictly causal Forward-Only Filtering P(S_t | Y_{1:t}) via logSumExp
 * - NEVER exposes Viterbi or Forward-Backward smoothed probabilities to signals/backtesting
 * - Variance floor minCovar = 1e-4, sticky Dirichlet prior (kappaSticky = 10, alphaFloor = 1e-4)
 * - Deterministic label-switching prevention: sorted ascending by emission log-vol mean
 *   (0 = CALM, 1 = NEUTRAL_CHOP, 2 = HIGH_VOL_STRESS)
 */

export type RegimeLabel = 'CALM' | 'NEUTRAL_CHOP' | 'HIGH_VOL_STRESS';

export const REGIME_LABELS: readonly [RegimeLabel, RegimeLabel, RegimeLabel] = [
  'CALM',
  'NEUTRAL_CHOP',
  'HIGH_VOL_STRESS',
] as const;

export interface HmmScaler {
  mean0: number;
  std0: number;
  mean1: number;
  std1: number;
}

export interface GaussianHmm3Model {
  modelVersion: string;
  /** Initial state probabilities [3] */
  pi: [number, number, number];
  /** Transition matrix [3][3] */
  A: [[number, number, number], [number, number, number], [number, number, number]];
  /** Emission means in standardized space [3][2] */
  mu: [[number, number], [number, number], [number, number]];
  /** Emission diagonal variances in standardized space [3][2], floored at minCovar */
  variance: [[number, number], [number, number], [number, number]];
  scaler: HmmScaler;
  trainLogLikelihood: number;
  trainedBars: number;
}

export interface CausalRegimeFilterPoint {
  barIndex: number;
  ts_utc: number;
  pCalm: number;
  pChop: number;
  pStress: number;
  dominantRegime: RegimeLabel;
  exposureMultiplier: number;
  modelVersion: string;
}

export interface ExpandingHmmRunResult {
  points: CausalRegimeFilterPoint[];
  latestModel: GaussianHmm3Model | null;
  refitsAttempted: number;
  refitsAccepted: number;
  temperatureTau: number;
}

const LOG_2PI = Math.log(2 * Math.PI);
const MIN_COVAR = 1e-4;
const KAPPA_STICKY = 10;
const ALPHA_FLOOR = 1e-4;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Extracts strictly causal 2D feature rows [logReturn_t, ln(max(ohlcVol_t, 1e-6))].
 */
export function buildCausalHmmFeatures(
  closes: ArrayLike<number>,
  ohlcPerBarVol: ArrayLike<number>
): Array<[number, number]> {
  const T = Math.min(closes.length, ohlcPerBarVol.length);
  const features: Array<[number, number]> = new Array(T);
  for (let t = 0; t < T; t++) {
    const c = closes[t] ?? 0;
    const prevC = t > 0 ? (closes[t - 1] ?? c) : c;
    const logRet = c > 0 && prevC > 0 ? Math.log(c / prevC) : 0;
    const rawV = ohlcPerBarVol[t] ?? 0;
    const safeVol = Math.max(Number.isFinite(rawV) ? rawV : 0, 1e-6);
    features[t] = [Number.isFinite(logRet) ? logRet : 0, Math.log(safeVol)];
  }
  return features;
}

function fitScaler(rows: readonly [number, number][]): HmmScaler {
  const n = rows.length;
  if (n === 0) return { mean0: 0, std0: 1, mean1: 0, std1: 1 };
  let s0 = 0;
  let s1 = 0;
  for (let i = 0; i < n; i++) {
    s0 += rows[i]![0];
    s1 += rows[i]![1];
  }
  const m0 = s0 / n;
  const m1 = s1 / n;
  let v0 = 0;
  let v1 = 0;
  for (let i = 0; i < n; i++) {
    const d0 = rows[i]![0] - m0;
    const d1 = rows[i]![1] - m1;
    v0 += d0 * d0;
    v1 += d1 * d1;
  }
  return {
    mean0: m0,
    std0: Math.max(1e-6, Math.sqrt(v0 / Math.max(1, n - 1))),
    mean1: m1,
    std1: Math.max(1e-6, Math.sqrt(v1 / Math.max(1, n - 1))),
  };
}

function transformFeature(row: readonly [number, number], scaler: HmmScaler): [number, number] {
  return [
    clamp((row[0] - scaler.mean0) / scaler.std0, -12, 12),
    clamp((row[1] - scaler.mean1) / scaler.std1, -12, 12),
  ];
}

function logGaussianDiag2D(
  x: readonly [number, number],
  mu: readonly [number, number],
  variance: readonly [number, number]
): number {
  const v0 = Math.max(MIN_COVAR, variance[0]);
  const v1 = Math.max(MIN_COVAR, variance[1]);
  const d0 = x[0] - mu[0];
  const d1 = x[1] - mu[1];
  return -0.5 * (2 * LOG_2PI + Math.log(v0) + Math.log(v1) + (d0 * d0) / v0 + (d1 * d1) / v1);
}

interface InternalParams {
  pi: [number, number, number];
  A: [[number, number, number], [number, number, number], [number, number, number]];
  mu: [[number, number], [number, number], [number, number]];
  variance: [[number, number], [number, number], [number, number]];
}

/**
 * Deterministically permutes HMM states ascending by emission log-volatility mean (mu[k][1]):
 * 0 = CALM, 1 = NEUTRAL_CHOP, 2 = HIGH_VOL_STRESS.
 */
function canonicalizeStateOrder(p: InternalParams): InternalParams {
  const order: [number, number, number] = [0, 1, 2];
  order.sort((a, b) => {
    const diff = p.mu[a]![1] - p.mu[b]![1];
    return Math.abs(diff) > 1e-12 ? diff : a - b;
  });

  const pi: [number, number, number] = [
    p.pi[order[0]]!,
    p.pi[order[1]]!,
    p.pi[order[2]]!,
  ];
  const mu: [[number, number], [number, number], [number, number]] = [
    [...p.mu[order[0]]!] as [number, number],
    [...p.mu[order[1]]!] as [number, number],
    [...p.mu[order[2]]!] as [number, number],
  ];
  const variance: [[number, number], [number, number], [number, number]] = [
    [...p.variance[order[0]]!] as [number, number],
    [...p.variance[order[1]]!] as [number, number],
    [...p.variance[order[2]]!] as [number, number],
  ];
  const A: [[number, number, number], [number, number, number], [number, number, number]] = [
    [
      p.A[order[0]]![order[0]]!,
      p.A[order[0]]![order[1]]!,
      p.A[order[0]]![order[2]]!,
    ],
    [
      p.A[order[1]]![order[0]]!,
      p.A[order[1]]![order[1]]!,
      p.A[order[1]]![order[2]]!,
    ],
    [
      p.A[order[2]]![order[0]]!,
      p.A[order[2]]![order[1]]!,
      p.A[order[2]]![order[2]]!,
    ],
  ];

  return { pi, A, mu, variance };
}

function initParamsFromSeed(seed: number): InternalParams {
  const rng = mulberry32(seed);
  const jitter = () => (rng() - 0.5) * 0.35;
  return {
    pi: [0.4, 0.4, 0.2],
    A: [
      [0.9, 0.08, 0.02],
      [0.08, 0.84, 0.08],
      [0.02, 0.1, 0.88],
    ],
    mu: [
      [0.1 + jitter(), -0.9 + jitter()],
      [jitter(), jitter()],
      [-0.1 + jitter(), 1.0 + jitter()],
    ],
    variance: [
      [0.6, 0.5],
      [0.9, 0.6],
      [1.5, 0.8],
    ],
  };
}

/**
 * Log-space Baum-Welch EM (strictly confined to training window; never exposed as smoothed signals).
 */
function runBaumWelchLogSpace(
  zData: readonly [number, number][],
  initial: InternalParams,
  maxIter: number = 35
): { params: InternalParams; logLikelihood: number } {
  const T = zData.length;
  const K = 3;
  let cur: InternalParams = {
    pi: [...initial.pi] as [number, number, number],
    A: [
      [...initial.A[0]] as [number, number, number],
      [...initial.A[1]] as [number, number, number],
      [...initial.A[2]] as [number, number, number],
    ],
    mu: [
      [...initial.mu[0]] as [number, number],
      [...initial.mu[1]] as [number, number],
      [...initial.mu[2]] as [number, number],
    ],
    variance: [
      [...initial.variance[0]] as [number, number],
      [...initial.variance[1]] as [number, number],
      [...initial.variance[2]] as [number, number],
    ],
  };

  const logB: Array<[number, number, number]> = Array.from({ length: T }, () => [0, 0, 0]);
  const logAlpha: Array<[number, number, number]> = Array.from({ length: T }, () => [0, 0, 0]);
  const logBeta: Array<[number, number, number]> = Array.from({ length: T }, () => [0, 0, 0]);

  let prevLL = Number.NEGATIVE_INFINITY;
  let finalLL = Number.NEGATIVE_INFINITY;

  for (let iter = 0; iter < maxIter; iter++) {
    const logPi: [number, number, number] = [
      Math.log(Math.max(1e-12, cur.pi[0])),
      Math.log(Math.max(1e-12, cur.pi[1])),
      Math.log(Math.max(1e-12, cur.pi[2])),
    ];
    const logA: [[number, number, number], [number, number, number], [number, number, number]] = [
      [
        Math.log(Math.max(1e-12, cur.A[0][0])),
        Math.log(Math.max(1e-12, cur.A[0][1])),
        Math.log(Math.max(1e-12, cur.A[0][2])),
      ],
      [
        Math.log(Math.max(1e-12, cur.A[1][0])),
        Math.log(Math.max(1e-12, cur.A[1][1])),
        Math.log(Math.max(1e-12, cur.A[1][2])),
      ],
      [
        Math.log(Math.max(1e-12, cur.A[2][0])),
        Math.log(Math.max(1e-12, cur.A[2][1])),
        Math.log(Math.max(1e-12, cur.A[2][2])),
      ],
    ];

    for (let t = 0; t < T; t++) {
      const obs = zData[t]!;
      logB[t]![0] = logGaussianDiag2D(obs, cur.mu[0], cur.variance[0]);
      logB[t]![1] = logGaussianDiag2D(obs, cur.mu[1], cur.variance[1]);
      logB[t]![2] = logGaussianDiag2D(obs, cur.mu[2], cur.variance[2]);
    }

    // Forward pass in log space
    for (let k = 0; k < K; k++) {
      logAlpha[0]![k] = logPi[k]! + logB[0]![k]!;
    }
    const tmp3 = [0, 0, 0];
    for (let t = 1; t < T; t++) {
      const prevAlpha = logAlpha[t - 1]!;
      const curAlpha = logAlpha[t]!;
      const curB = logB[t]!;
      for (let j = 0; j < K; j++) {
        tmp3[0] = prevAlpha[0] + logA[0][j]!;
        tmp3[1] = prevAlpha[1] + logA[1][j]!;
        tmp3[2] = prevAlpha[2] + logA[2][j]!;
        curAlpha[j] = logSumExp(tmp3) + curB[j]!;
      }
    }

    finalLL = logSumExp(logAlpha[T - 1]!);
    if (!Number.isFinite(finalLL)) break;

    // Backward pass in log space (strictly internal to EM M-step on training data only)
    logBeta[T - 1]![0] = 0;
    logBeta[T - 1]![1] = 0;
    logBeta[T - 1]![2] = 0;
    for (let t = T - 2; t >= 0; t--) {
      const nextBeta = logBeta[t + 1]!;
      const nextB = logB[t + 1]!;
      const curBeta = logBeta[t]!;
      for (let i = 0; i < K; i++) {
        tmp3[0] = logA[i]![0] + nextB[0] + nextBeta[0];
        tmp3[1] = logA[i]![1] + nextB[1] + nextBeta[1];
        tmp3[2] = logA[i]![2] + nextB[2] + nextBeta[2];
        curBeta[i] = logSumExp(tmp3);
      }
    }

    // E-step sufficient statistics
    const gammaSum = [0, 0, 0];
    const weightedSum0 = [0, 0, 0];
    const weightedSum1 = [0, 0, 0];
    const weightedSq0 = [0, 0, 0];
    const weightedSq1 = [0, 0, 0];
    const xiSum: [[number, number, number], [number, number, number], [number, number, number]] = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const gamma0: [number, number, number] = [0, 0, 0];

    for (let t = 0; t < T; t++) {
      const a = logAlpha[t]!;
      const b = logBeta[t]!;
      tmp3[0] = a[0] + b[0];
      tmp3[1] = a[1] + b[1];
      tmp3[2] = a[2] + b[2];
      const norm = logSumExp(tmp3);
      const obs = zData[t]!;

      for (let k = 0; k < K; k++) {
        const g = Math.exp(clamp(tmp3[k]! - norm, -50, 0));
        if (t === 0) gamma0[k] = g;
        gammaSum[k] = (gammaSum[k] ?? 0) + g;
        weightedSum0[k] = (weightedSum0[k] ?? 0) + g * obs[0];
        weightedSum1[k] = (weightedSum1[k] ?? 0) + g * obs[1];
      }

      if (t < T - 1) {
        const nextB = logB[t + 1]!;
        const nextBeta = logBeta[t + 1]!;
        for (let i = 0; i < K; i++) {
          for (let j = 0; j < K; j++) {
            const logXi = a[i]! + logA[i]![j]! + nextB[j]! + nextBeta[j]! - finalLL;
            xiSum[i]![j] = (xiSum[i]![j] ?? 0) + Math.exp(clamp(logXi, -50, 0));
          }
        }
      }
    }

    // M-step: initial state probabilities with small floor
    const piDenom = gamma0[0] + gamma0[1] + gamma0[2] + 3 * ALPHA_FLOOR;
    cur.pi = [
      (gamma0[0] + ALPHA_FLOOR) / piDenom,
      (gamma0[1] + ALPHA_FLOOR) / piDenom,
      (gamma0[2] + ALPHA_FLOOR) / piDenom,
    ];

    // M-step: sticky Dirichlet transition prior (kappaSticky = 10, alphaFloor = 1e-4)
    for (let i = 0; i < K; i++) {
      let rowSum = 0;
      const rowCounts: [number, number, number] = [0, 0, 0];
      for (let j = 0; j < K; j++) {
        const stickyBoost = i === j ? KAPPA_STICKY : 0;
        const val = (xiSum[i]![j] ?? 0) + ALPHA_FLOOR + stickyBoost;
        rowCounts[j] = val;
        rowSum += val;
      }
      cur.A[i] = [
        rowCounts[0] / rowSum,
        rowCounts[1] / rowSum,
        rowCounts[2] / rowSum,
      ];
    }

    // M-step: emission means
    for (let k = 0; k < K; k++) {
      const denom = Math.max(1e-8, gammaSum[k] ?? 0);
      cur.mu[k] = [
        (weightedSum0[k] ?? 0) / denom,
        (weightedSum1[k] ?? 0) / denom,
      ];
    }

    // Second pass for variances with strict minCovar = 1e-4 floor
    for (let t = 0; t < T; t++) {
      const a = logAlpha[t]!;
      const b = logBeta[t]!;
      tmp3[0] = a[0] + b[0];
      tmp3[1] = a[1] + b[1];
      tmp3[2] = a[2] + b[2];
      const norm = logSumExp(tmp3);
      const obs = zData[t]!;
      for (let k = 0; k < K; k++) {
        const g = Math.exp(clamp(tmp3[k]! - norm, -50, 0));
        const d0 = obs[0] - cur.mu[k]![0];
        const d1 = obs[1] - cur.mu[k]![1];
        weightedSq0[k] = (weightedSq0[k] ?? 0) + g * d0 * d0;
        weightedSq1[k] = (weightedSq1[k] ?? 0) + g * d1 * d1;
      }
    }

    for (let k = 0; k < K; k++) {
      const denom = Math.max(1e-8, gammaSum[k] ?? 0);
      cur.variance[k] = [
        Math.max(MIN_COVAR, (weightedSq0[k] ?? 0) / denom),
        Math.max(MIN_COVAR, (weightedSq1[k] ?? 0) / denom),
      ];
    }

    if (iter > 2 && Math.abs(finalLL - prevLL) < 1e-4) {
      break;
    }
    prevLL = finalLL;
  }

  return { params: canonicalizeStateOrder(cur), logLikelihood: finalLL };
}

/**
 * Evaluates training log-likelihood of an existing model on a new training window
 * (used to gate refit acceptance: accept only if deltaLL > 2.0).
 */
export function evaluateHmmLogLikelihood(
  model: GaussianHmm3Model,
  rawFeatures: readonly [number, number][]
): number {
  const T = rawFeatures.length;
  if (T === 0) return Number.NEGATIVE_INFINITY;
  const logPi: [number, number, number] = [
    Math.log(Math.max(1e-12, model.pi[0])),
    Math.log(Math.max(1e-12, model.pi[1])),
    Math.log(Math.max(1e-12, model.pi[2])),
  ];
  const logA = model.A.map((row) => row.map((v) => Math.log(Math.max(1e-12, v))));
  let alpha: [number, number, number] = [0, 0, 0];
  const z0 = transformFeature(rawFeatures[0]!, model.scaler);
  for (let k = 0; k < 3; k++) {
    alpha[k] = logPi[k]! + logGaussianDiag2D(z0, model.mu[k]!, model.variance[k]!);
  }
  const tmp3 = [0, 0, 0];
  for (let t = 1; t < T; t++) {
    const zt = transformFeature(rawFeatures[t]!, model.scaler);
    const nextAlpha: [number, number, number] = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      tmp3[0] = alpha[0] + logA[0]![j]!;
      tmp3[1] = alpha[1] + logA[1]![j]!;
      tmp3[2] = alpha[2] + logA[2]![j]!;
      nextAlpha[j] = logSumExp(tmp3) + logGaussianDiag2D(zt, model.mu[j]!, model.variance[j]!);
    }
    alpha = nextAlpha;
  }
  return logSumExp(alpha);
}

/**
 * Fits a 3-state Gaussian HMM using warm-start (if priorModel provided) + 3 deterministic seeds.
 */
export function fitGaussianHmm3(params: {
  trainFeatures: readonly [number, number][];
  priorModel?: GaussianHmm3Model | null;
  modelVersion?: string;
  baseSeed?: number;
}): { model: GaussianHmm3Model; acceptedRefit: boolean } {
  const scaler = fitScaler(params.trainFeatures);
  const zData = params.trainFeatures.map((r) => transformFeature(r, scaler));
  const baseSeed = params.baseSeed ?? 20261210;

  const starts: InternalParams[] = [
    initParamsFromSeed(baseSeed),
    initParamsFromSeed(baseSeed + 101),
    initParamsFromSeed(baseSeed + 202),
  ];
  if (params.priorModel) {
    starts.unshift({
      pi: [...params.priorModel.pi] as [number, number, number],
      A: [
        [...params.priorModel.A[0]] as [number, number, number],
        [...params.priorModel.A[1]] as [number, number, number],
        [...params.priorModel.A[2]] as [number, number, number],
      ],
      mu: [
        [...params.priorModel.mu[0]] as [number, number],
        [...params.priorModel.mu[1]] as [number, number],
        [...params.priorModel.mu[2]] as [number, number],
      ],
      variance: [
        [...params.priorModel.variance[0]] as [number, number],
        [...params.priorModel.variance[1]] as [number, number],
        [...params.priorModel.variance[2]] as [number, number],
      ],
    });
  }

  let bestFit = runBaumWelchLogSpace(zData, starts[0]!);
  for (let s = 1; s < starts.length; s++) {
    const candidate = runBaumWelchLogSpace(zData, starts[s]!);
    if (candidate.logLikelihood > bestFit.logLikelihood) {
      bestFit = candidate;
    }
  }

  if (params.priorModel) {
    const priorLL = evaluateHmmLogLikelihood(params.priorModel, params.trainFeatures);
    if (bestFit.logLikelihood - priorLL <= 2.0) {
      return { model: params.priorModel, acceptedRefit: false };
    }
  }

  return {
    acceptedRefit: true,
    model: {
      modelVersion: params.modelVersion ?? `hmm3-v${params.trainFeatures.length}`,
      pi: bestFit.params.pi,
      A: bestFit.params.A,
      mu: bestFit.params.mu,
      variance: bestFit.params.variance,
      scaler,
      trainLogLikelihood: bestFit.logLikelihood,
      trainedBars: params.trainFeatures.length,
    },
  };
}

/**
 * Temperature-softened regime exposure multiplier (default tau = 1.5):
 * Softens probabilities p_k^(1/tau) / sum_j p_j^(1/tau) and maps:
 *   CALM -> 1.00, NEUTRAL_CHOP -> 0.70, HIGH_VOL_STRESS -> 0.25.
 */
export function computeRegimeExposureMultiplier(
  probs: readonly [number, number, number],
  temperatureTau: number = 1.5
): number {
  const tau = Math.max(0.25, temperatureTau);
  const invTau = 1 / tau;
  const w0 = Math.pow(Math.max(1e-9, probs[0]), invTau);
  const w1 = Math.pow(Math.max(1e-9, probs[1]), invTau);
  const w2 = Math.pow(Math.max(1e-9, probs[2]), invTau);
  const s = w0 + w1 + w2;
  const q0 = w0 / s;
  const q1 = w1 / s;
  const q2 = w2 / s;
  return Number(clamp(q0 * 1.0 + q1 * 0.7 + q2 * 0.25, 0.15, 1.0).toFixed(6));
}

/**
 * Strictly causal single-step Forward-Only Filter update P(S_t | Y_{1:t}) in log space.
 */
export function forwardFilterStep(
  model: GaussianHmm3Model,
  prevFilteredLogProb: readonly [number, number, number] | null,
  rawFeature: readonly [number, number]
): {
  nextFilteredLogProb: [number, number, number];
  probs: [number, number, number];
  dominantRegime: RegimeLabel;
} {
  const z = transformFeature(rawFeature, model.scaler);
  const logEmit: [number, number, number] = [
    logGaussianDiag2D(z, model.mu[0], model.variance[0]),
    logGaussianDiag2D(z, model.mu[1], model.variance[1]),
    logGaussianDiag2D(z, model.mu[2], model.variance[2]),
  ];

  const unnorm: [number, number, number] = [0, 0, 0];
  if (!prevFilteredLogProb) {
    for (let j = 0; j < 3; j++) {
      unnorm[j] = Math.log(Math.max(1e-12, model.pi[j]!)) + logEmit[j]!;
    }
  } else {
    const tmp3 = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      tmp3[0] = prevFilteredLogProb[0] + Math.log(Math.max(1e-12, model.A[0][j]!));
      tmp3[1] = prevFilteredLogProb[1] + Math.log(Math.max(1e-12, model.A[1][j]!));
      tmp3[2] = prevFilteredLogProb[2] + Math.log(Math.max(1e-12, model.A[2][j]!));
      unnorm[j] = logSumExp(tmp3) + logEmit[j]!;
    }
  }

  const logZ = logSumExp(unnorm);
  const nextFilteredLogProb: [number, number, number] = [
    unnorm[0] - logZ,
    unnorm[1] - logZ,
    unnorm[2] - logZ,
  ];
  const p0 = Math.exp(clamp(nextFilteredLogProb[0], -50, 0));
  const p1 = Math.exp(clamp(nextFilteredLogProb[1], -50, 0));
  const p2 = Math.exp(clamp(nextFilteredLogProb[2], -50, 0));
  const pSum = Math.max(1e-12, p0 + p1 + p2);
  const probs: [number, number, number] = [p0 / pSum, p1 / pSum, p2 / pSum];

  const dominantIdx = probs[2] >= probs[1] && probs[2] >= probs[0] ? 2 : probs[1] >= probs[0] ? 1 : 0;
  return {
    nextFilteredLogProb,
    probs,
    dominantRegime: REGIME_LABELS[dominantIdx]!,
  };
}

/**
 * Expanding-window causal HMM protocol:
 * - Trains on bars [0 .. t - 1]
 * - Refits every `refitBlockBars` (default 21) using warm-start + 3 deterministic seeds
 * - Accepts new fit ONLY if log-likelihood improves by > 2.0
 * - Filters strictly forward out-of-sample on [t .. min(t + refitBlockBars - 1, T - 1)]
 * - Zero look-ahead guarantee: modifying bars > k NEVER changes any filtered probability at <= k.
 */
export function runExpandingWindowCausalHmm(params: {
  closes: ArrayLike<number>;
  ohlcPerBarVol: ArrayLike<number>;
  timestamps?: ArrayLike<number>;
  minTrainBars?: number;
  refitBlockBars?: number;
  temperatureTau?: number;
  baseSeed?: number;
}): ExpandingHmmRunResult {
  const features = buildCausalHmmFeatures(params.closes, params.ohlcPerBarVol);
  const T = features.length;
  const minTrainBars = Math.max(24, Math.floor(params.minTrainBars ?? 60));
  const refitBlockBars = Math.max(5, Math.floor(params.refitBlockBars ?? 21));
  const temperatureTau = params.temperatureTau ?? 1.5;

  const points: CausalRegimeFilterPoint[] = [];
  if (T <= minTrainBars) {
    return {
      points,
      latestModel: null,
      refitsAttempted: 0,
      refitsAccepted: 0,
      temperatureTau,
    };
  }

  let activeModel: GaussianHmm3Model | null = null;
  let refitsAttempted = 0;
  let refitsAccepted = 0;
  let filteredLogProb: [number, number, number] | null = null;

  for (let blockStart = minTrainBars; blockStart < T; blockStart += refitBlockBars) {
    const trainSlice = features.slice(0, blockStart);
    refitsAttempted++;
    const fitRes = fitGaussianHmm3({
      trainFeatures: trainSlice,
      priorModel: activeModel,
      modelVersion: `hmm3-exp-${blockStart}`,
      baseSeed: (params.baseSeed ?? 20261210) + refitsAttempted * 17,
    });

    if (fitRes.acceptedRefit) {
      refitsAccepted++;
      activeModel = fitRes.model;
      // Re-run causal forward pass strictly up to blockStart - 1 under the new model to obtain
      // the exact prior belief state P(S_{blockStart-1} | Y_{1..blockStart-1}) with zero look-ahead.
      let lp: [number, number, number] | null = null;
      for (let i = 0; i < blockStart; i++) {
        lp = forwardFilterStep(activeModel, lp, features[i]!).nextFilteredLogProb;
      }
      filteredLogProb = lp;
    }

    if (!activeModel) continue;

    const blockEnd = Math.min(T, blockStart + refitBlockBars);
    for (let t = blockStart; t < blockEnd; t++) {
      const step = forwardFilterStep(activeModel, filteredLogProb, features[t]!);
      filteredLogProb = step.nextFilteredLogProb;
      const exposureMultiplier = computeRegimeExposureMultiplier(step.probs, temperatureTau);
      points.push({
        barIndex: t,
        ts_utc: Number(params.timestamps?.[t] ?? t),
        pCalm: Number(step.probs[0].toFixed(6)),
        pChop: Number(step.probs[1].toFixed(6)),
        pStress: Number(step.probs[2].toFixed(6)),
        dominantRegime: step.dominantRegime,
        exposureMultiplier,
        modelVersion: activeModel.modelVersion,
      });
    }
  }

  return {
    points,
    latestModel: activeModel,
    refitsAttempted,
    refitsAccepted,
    temperatureTau,
  };
}
