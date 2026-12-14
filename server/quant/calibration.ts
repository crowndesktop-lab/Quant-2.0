import { clamp } from './stats.js';

/**
 * Module 2.3b: Strictly Out-of-Fold Probability Calibration & Diagnostics
 * - Target-Smoothed Platt Scaling (default for N < 500, damped Newton, logits clipped to [-30, 30])
 * - Beta Calibration (logistic on ln(p) and -ln(1-p))
 * - Isotonic Regression (Pool Adjacent Violators, strictly gated to N >= 1000)
 * - Diagnostics: Brier score, ECE-10, MCE-10, Calibration Intercept & Slope, 10-bin reliability curve
 */

export type CalibrationMethod = 'PLATT' | 'BETA' | 'ISOTONIC';

export interface PlattCalibratorModel {
  method: 'PLATT';
  a: number;
  b: number;
  tPos: number;
  tNeg: number;
  sampleCount: number;
}

export interface BetaCalibratorModel {
  method: 'BETA';
  a: number;
  b: number;
  c: number;
  sampleCount: number;
}

export interface IsotonicCalibratorModel {
  method: 'ISOTONIC';
  xThresholds: number[];
  yValues: number[];
  sampleCount: number;
}

export type CalibratorModel =
  | PlattCalibratorModel
  | BetaCalibratorModel
  | IsotonicCalibratorModel;

export interface ReliabilityBin {
  binIndex: number;
  lowerBound: number;
  upperBound: number;
  count: number;
  meanPredictedProb: number;
  observedFrequency: number;
  absCalibrationGap: number;
}

export interface CalibrationDiagnostics {
  sampleCount: number;
  brierScore: number;
  ece10: number;
  mce10: number;
  calibrationIntercept: number;
  calibrationSlope: number;
  reliabilityBins: ReliabilityBin[];
}

function sigmoidClipped(z: number): number {
  const cz = clamp(z, -30, 30);
  return 1 / (1 + Math.exp(-cz));
}

function logitSafe(p: number): number {
  const cp = clamp(p, 1e-6, 1 - 1e-6);
  return clamp(Math.log(cp / (1 - cp)), -30, 30);
}

/**
 * Target-Smoothed Platt Scaling (Lin, Lin & Weng 2007):
 * Minimizes NLL using damped Newton-Raphson with smoothed targets:
 *   t_pos = (N_pos + 1) / (N_pos + 2)
 *   t_neg = 1 / (N_neg + 2)
 * Logits clipped strictly to [-30, 30].
 */
export function fitPlattCalibrator(
  rawScores: ArrayLike<number>,
  labels: ArrayLike<0 | 1>,
  sampleWeights?: ArrayLike<number>
): PlattCalibratorModel {
  const n = Math.min(rawScores.length, labels.length);
  if (n === 0) {
    return { method: 'PLATT', a: -1, b: 0, tPos: 0.5, tNeg: 0.5, sampleCount: 0 };
  }

  let nPos = 0;
  let nNeg = 0;
  for (let i = 0; i < n; i++) {
    if (labels[i] === 1) nPos++;
    else nNeg++;
  }

  const tPos = (nPos + 1) / (nPos + 2);
  const tNeg = 1 / (nNeg + 2);
  let a = 0;
  let b = Math.log((nNeg + 1) / (nPos + 1));

  const maxIter = 100;
  const sigmaReg = 1e-6;
  let stepSize = 1.0;

  const evalLoss = (A: number, B: number): number => {
    let loss = 0;
    for (let i = 0; i < n; i++) {
      const f = clamp(rawScores[i] ?? 0, -30, 30);
      const t = labels[i] === 1 ? tPos : tNeg;
      const w = sampleWeights ? Math.max(0, sampleWeights[i] ?? 1) : 1;
      const fApB = clamp(f * A + B, -30, 30);
      if (fApB >= 0) {
        loss += w * (t * fApB + Math.log(1 + Math.exp(-fApB)));
      } else {
        loss += w * ((t - 1) * fApB + Math.log(1 + Math.exp(fApB)));
      }
    }
    return loss;
  };

  let curLoss = evalLoss(a, b);

  for (let iter = 0; iter < maxIter; iter++) {
    let h11 = sigmaReg;
    let h22 = sigmaReg;
    let h21 = 0;
    let g1 = 0;
    let g2 = 0;

    for (let i = 0; i < n; i++) {
      const f = clamp(rawScores[i] ?? 0, -30, 30);
      const t = labels[i] === 1 ? tPos : tNeg;
      const w = sampleWeights ? Math.max(0, sampleWeights[i] ?? 1) : 1;
      const fApB = clamp(f * a + b, -30, 30);
      const p = sigmoidClipped(-fApB);
      const d1 = t - p;
      const d2 = p * (1 - p);
      h11 += w * f * f * d2;
      h22 += w * d2;
      h21 += w * f * d2;
      g1 += w * f * d1;
      g2 += w * d1;
    }

    if (Math.abs(g1) < 1e-6 && Math.abs(g2) < 1e-6) break;

    const det = h11 * h22 - h21 * h21;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;

    const dA = -(h22 * g1 - h21 * g2) / det;
    const dB = -(-h21 * g1 + h11 * g2) / det;
    const gd = g1 * dA + g2 * dB;

    stepSize = 1.0;
    let improved = false;
    while (stepSize >= 1e-7) {
      const newA = a + stepSize * dA;
      const newB = b + stepSize * dB;
      const newLoss = evalLoss(newA, newB);
      if (newLoss <= curLoss + 1e-4 * stepSize * gd) {
        a = newA;
        b = newB;
        curLoss = newLoss;
        improved = true;
        break;
      }
      stepSize *= 0.5;
    }
    if (!improved) break;
  }

  return {
    method: 'PLATT',
    a: Number.isFinite(a) ? a : -1,
    b: Number.isFinite(b) ? b : 0,
    tPos,
    tNeg,
    sampleCount: n,
  };
}

/**
 * Beta Calibration (Kull et al. 2017):
 * Logistic regression on features [ln(p), -ln(1-p), 1] with L2 regularization.
 */
export function fitBetaCalibrator(
  rawProbs: ArrayLike<number>,
  labels: ArrayLike<0 | 1>,
  sampleWeights?: ArrayLike<number>
): BetaCalibratorModel {
  const n = Math.min(rawProbs.length, labels.length);
  if (n === 0) {
    return { method: 'BETA', a: 1, b: 1, c: 0, sampleCount: 0 };
  }

  // Parameters theta = [a, b, c] where logit = a * ln(p) - b * ln(1-p) + c
  let a = 1.0;
  let b = 1.0;
  let c = 0.0;
  const reg = 1e-4;

  for (let iter = 0; iter < 60; iter++) {
    let g0 = reg * (a - 1);
    let g1 = reg * (b - 1);
    let g2 = reg * c;
    let h00 = reg;
    let h11 = reg;
    let h22 = reg;
    let h01 = 0;
    let h02 = 0;
    let h12 = 0;

    for (let i = 0; i < n; i++) {
      const pRaw = clamp(rawProbs[i] ?? 0.5, 1e-6, 1 - 1e-6);
      const x0 = Math.log(pRaw);
      const x1 = -Math.log(1 - pRaw);
      const y = labels[i] === 1 ? 1 : 0;
      const w = sampleWeights ? Math.max(0, sampleWeights[i] ?? 1) : 1;
      const z = clamp(a * x0 + b * x1 + c, -30, 30);
      const pred = sigmoidClipped(z);
      const diff = pred - y;
      const hess = pred * (1 - pred);

      g0 += w * diff * x0;
      g1 += w * diff * x1;
      g2 += w * diff;
      h00 += w * hess * x0 * x0;
      h11 += w * hess * x1 * x1;
      h22 += w * hess;
      h01 += w * hess * x0 * x1;
      h02 += w * hess * x0;
      h12 += w * hess * x1;
    }

    // Solve 3x3 symmetric linear system H * delta = -g via Gaussian elimination
    const M = [
      [h00, h01, h02, -g0],
      [h01, h11, h12, -g1],
      [h02, h12, h22, -g2],
    ];
    let singular = false;
    for (let col = 0; col < 3; col++) {
      const pivot = M[col]?.[col] ?? 0;
      if (Math.abs(pivot) < 1e-12) {
        singular = true;
        break;
      }
      for (let row = col + 1; row < 3; row++) {
        const factor = (M[row]?.[col] ?? 0) / pivot;
        for (let k = col; k < 4; k++) {
          M[row]![k] = (M[row]?.[k] ?? 0) - factor * (M[col]?.[k] ?? 0);
        }
      }
    }
    if (singular) break;

    const d2 = (M[2]![3] ?? 0) / (M[2]![2] ?? 1);
    const d1 = ((M[1]![3] ?? 0) - (M[1]![2] ?? 0) * d2) / (M[1]![1] ?? 1);
    const d0 = ((M[0]![3] ?? 0) - (M[0]![1] ?? 0) * d1 - (M[0]![2] ?? 0) * d2) / (M[0]![0] ?? 1);

    a = clamp(a + 0.5 * d0, 0, 20);
    b = clamp(b + 0.5 * d1, 0, 20);
    c = clamp(c + 0.5 * d2, -20, 20);

    if (Math.abs(d0) + Math.abs(d1) + Math.abs(d2) < 1e-6) break;
  }

  return { method: 'BETA', a, b, c, sampleCount: n };
}

/**
 * Pool Adjacent Violators (PAV) Isotonic Regression, strictly gated to N >= 1000.
 */
export function fitIsotonicCalibrator(
  rawScores: ArrayLike<number>,
  labels: ArrayLike<0 | 1>,
  sampleWeights?: ArrayLike<number>
): IsotonicCalibratorModel {
  const n = Math.min(rawScores.length, labels.length);
  if (n < 1000) {
    throw new Error(
      `ISOTONIC_SAMPLE_GATE_FAILED: Isotonic regression requires N >= 1000 samples (received ${n}). Use PLATT or BETA calibration.`
    );
  }

  const items: Array<{ x: number; y: number; w: number }> = [];
  for (let i = 0; i < n; i++) {
    items.push({
      x: rawScores[i] ?? 0,
      y: labels[i] === 1 ? 1 : 0,
      w: sampleWeights ? Math.max(1e-9, sampleWeights[i] ?? 1) : 1,
    });
  }
  items.sort((a, b) => a.x - b.x);

  const blocks: Array<{ sumY: number; sumW: number; maxX: number }> = [];
  for (const item of items) {
    blocks.push({ sumY: item.y * item.w, sumW: item.w, maxX: item.x });
    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1]!;
      const prev = blocks[blocks.length - 2]!;
      if (prev.sumY / prev.sumW > last.sumY / last.sumW) {
        prev.sumY += last.sumY;
        prev.sumW += last.sumW;
        prev.maxX = last.maxX;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  return {
    method: 'ISOTONIC',
    xThresholds: blocks.map((b) => b.maxX),
    yValues: blocks.map((b) => clamp(b.sumY / b.sumW, 1e-6, 1 - 1e-6)),
    sampleCount: n,
  };
}

export function applyCalibrator(model: CalibratorModel, rawScoreOrProb: number): number {
  if (!Number.isFinite(rawScoreOrProb)) return 0.5;
  if (model.method === 'PLATT') {
    const f = clamp(rawScoreOrProb, -30, 30);
    return clamp(sigmoidClipped(-(model.a * f + model.b)), 1e-6, 1 - 1e-6);
  }
  if (model.method === 'BETA') {
    const p = clamp(rawScoreOrProb, 1e-6, 1 - 1e-6);
    const z = model.a * Math.log(p) - model.b * Math.log(1 - p) + model.c;
    return clamp(sigmoidClipped(z), 1e-6, 1 - 1e-6);
  }
  const xs = model.xThresholds;
  const ys = model.yValues;
  if (xs.length === 0) return 0.5;
  for (let i = 0; i < xs.length; i++) {
    if (rawScoreOrProb <= (xs[i] ?? 0)) {
      return ys[i] ?? 0.5;
    }
  }
  return ys[ys.length - 1] ?? 0.5;
}

/**
 * Automatically selects the statistically safe calibrator based on sample count N:
 * - N < 500 -> Target-Smoothed Platt Scaling
 * - 500 <= N < 1000 -> Beta Calibration (if input is probability) or Platt
 * - N >= 1000 -> requested method (PLATT / BETA / ISOTONIC)
 */
export function fitSafeCalibrator(params: {
  rawScoresOrProbs: ArrayLike<number>;
  labels: ArrayLike<0 | 1>;
  sampleWeights?: ArrayLike<number>;
  preferredMethod?: CalibrationMethod;
  inputsAreProbabilities?: boolean;
}): CalibratorModel {
  const n = Math.min(params.rawScoresOrProbs.length, params.labels.length);
  const preferred = params.preferredMethod;

  if (preferred === 'ISOTONIC' && n >= 1000) {
    return fitIsotonicCalibrator(params.rawScoresOrProbs, params.labels, params.sampleWeights);
  }
  if (preferred === 'BETA' && params.inputsAreProbabilities !== false) {
    return fitBetaCalibrator(params.rawScoresOrProbs, params.labels, params.sampleWeights);
  }
  if (!preferred && n >= 500 && params.inputsAreProbabilities) {
    return fitBetaCalibrator(params.rawScoresOrProbs, params.labels, params.sampleWeights);
  }
  return fitPlattCalibrator(params.rawScoresOrProbs, params.labels, params.sampleWeights);
}

/**
 * Computes comprehensive out-of-fold calibration diagnostics:
 * Brier score, 10-bin ECE, 10-bin MCE, calibration intercept & slope (Cox logistic recalibration),
 * and 10-bin reliability curve points.
 */
export function computeCalibrationDiagnostics(
  predictedProbs: ArrayLike<number>,
  labels: ArrayLike<0 | 1>,
  numBins: number = 10
): CalibrationDiagnostics {
  const n = Math.min(predictedProbs.length, labels.length);
  const binsCount = Math.max(2, Math.min(20, Math.floor(numBins)));
  const reliabilityBins: ReliabilityBin[] = [];

  if (n === 0) {
    for (let b = 0; b < binsCount; b++) {
      reliabilityBins.push({
        binIndex: b,
        lowerBound: b / binsCount,
        upperBound: (b + 1) / binsCount,
        count: 0,
        meanPredictedProb: (b + 0.5) / binsCount,
        observedFrequency: 0,
        absCalibrationGap: 0,
      });
    }
    return {
      sampleCount: 0,
      brierScore: 0.25,
      ece10: 0,
      mce10: 0,
      calibrationIntercept: 0,
      calibrationSlope: 1,
      reliabilityBins,
    };
  }

  let brierSum = 0;
  const binSumsP = new Float64Array(binsCount);
  const binSumsY = new Float64Array(binsCount);
  const binCounts = new Int32Array(binsCount);
  const logits = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const p = clamp(predictedProbs[i] ?? 0.5, 1e-6, 1 - 1e-6);
    const y = labels[i] === 1 ? 1 : 0;
    const diff = p - y;
    brierSum += diff * diff;
    logits[i] = logitSafe(p);

    const bIdx = Math.min(binsCount - 1, Math.floor(p * binsCount));
    binSumsP[bIdx] = (binSumsP[bIdx] ?? 0) + p;
    binSumsY[bIdx] = (binSumsY[bIdx] ?? 0) + y;
    binCounts[bIdx] = (binCounts[bIdx] ?? 0) + 1;
  }

  let ece = 0;
  let mce = 0;
  for (let b = 0; b < binsCount; b++) {
    const cnt = binCounts[b] ?? 0;
    const meanP = cnt > 0 ? (binSumsP[b] ?? 0) / cnt : (b + 0.5) / binsCount;
    const obsFreq = cnt > 0 ? (binSumsY[b] ?? 0) / cnt : 0;
    const gap = cnt > 0 ? Math.abs(meanP - obsFreq) : 0;
    if (cnt > 0) {
      ece += (cnt / n) * gap;
      if (gap > mce) mce = gap;
    }
    reliabilityBins.push({
      binIndex: b,
      lowerBound: Number((b / binsCount).toFixed(2)),
      upperBound: Number(((b + 1) / binsCount).toFixed(2)),
      count: cnt,
      meanPredictedProb: Number(meanP.toFixed(6)),
      observedFrequency: Number(obsFreq.toFixed(6)),
      absCalibrationGap: Number(gap.toFixed(6)),
    });
  }

  // Cox calibration intercept & slope via Platt fit on logits:
  // Platt predicts sigmoid(-(a * logit + b)) = sigmoid((-a) * logit + (-b))
  const coxFit = fitPlattCalibrator(logits, labels);
  const calibrationSlope = Number((-coxFit.a).toFixed(6));
  const calibrationIntercept = Number((-coxFit.b).toFixed(6));

  return {
    sampleCount: n,
    brierScore: Number((brierSum / n).toFixed(6)),
    ece10: Number(ece.toFixed(6)),
    mce10: Number(mce.toFixed(6)),
    calibrationIntercept,
    calibrationSlope,
    reliabilityBins,
  };
}
