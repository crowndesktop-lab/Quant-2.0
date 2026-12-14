/**
 * Production Quantitative & Risk Analytics Engine:
 * 1. Deflated Sharpe Ratio (DSR) — Bailey & López de Prado (2014) with persisted trial count N
 * 2. Autocorrelation-Adjusted Annualized Sharpe — Andrew Lo (2002)
 * 3. Ledoit-Wolf Shrinkage Covariance & Correlation Matrix (2004 constant-correlation target)
 * 4. Symmetric Jacobi Eigenvalue Solver for PSD verification
 */

const EULER_MASCHERONI = 0.5772156649015329;

/**
 * Standard normal CDF Φ(z) using Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7).
 */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const x = z / Math.SQRT2;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

/**
 * Inverse standard normal CDF Φ^-1(p) via Acklam's rational approximation (relative error < 1.15e-9).
 */
export function normalInvCdf(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) {
    if (p <= 0) return Number.NEGATIVE_INFINITY;
    if (p >= 1) return Number.POSITIVE_INFINITY;
    return Number.NaN;
  }

  const a = [
    -3.969683028665376e1,
    2.209460984245205e2,
    -2.759285104469687e2,
    1.383577518672690e2,
    -3.066479806614716e1,
    2.506628277459239e0,
  ] as const;
  const b = [
    -5.447609879822406e1,
    1.615858368580409e2,
    -1.556989798598866e2,
    6.680131188771972e1,
    -1.328068155288572e1,
  ] as const;
  const c = [
    -7.784894002430293e-3,
    -3.223964580411365e-1,
    -2.400758277161838e0,
    -2.549732539343734e0,
    4.374664141464968e0,
    2.938163982698783e0,
  ] as const;
  const d = [
    7.784695709041462e-3,
    3.224671290700398e-1,
    2.445134137142996e0,
    3.754408661907416e0,
  ] as const;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return (
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
    );
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(
    (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
  );
}

export interface DeflatedSharpeResult {
  observedSharpe: number;
  expectedMaxSharpeNull: number;
  deflatedSharpeProbability: number;
  trialCountN: number;
  sampleSizeT: number;
  skewness: number;
  kurtosis: number;
  sharpeStdError: number;
  passesOverfitGate: boolean;
}

/**
 * Computes Bailey & López de Prado (2014) Deflated Sharpe Ratio (DSR).
 * - returns: per-period (or per-trade) return series (length T >= 3)
 * - trialCountN: persisted count of distinct strategy trials N >= 1
 * - crossTrialSharpeVariance: variance of Sharpe ratios across the N trials (default conservative 0.25 if unknown)
 */
export function computeDeflatedSharpeRatio(params: {
  returns: readonly number[];
  trialCountN: number;
  crossTrialSharpeVariance?: number;
  gateThreshold?: number;
}): DeflatedSharpeResult {
  const clean = params.returns.filter((r) => typeof r === 'number' && Number.isFinite(r));
  const T = clean.length;
  const N = Math.max(1, Math.floor(params.trialCountN));
  const gateThreshold = params.gateThreshold ?? 0.95;

  if (T < 3) {
    return {
      observedSharpe: 0,
      expectedMaxSharpeNull: 0,
      deflatedSharpeProbability: 0,
      trialCountN: N,
      sampleSizeT: T,
      skewness: 0,
      kurtosis: 3,
      sharpeStdError: 0,
      passesOverfitGate: false,
    };
  }

  const mean = clean.reduce((a, b) => a + b, 0) / T;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const r of clean) {
    const d = r - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  const sampleVar = m2 / (T - 1);
  const std = Math.sqrt(sampleVar);

  if (std <= 1e-12) {
    const obsSr = mean > 0 ? 10 : mean < 0 ? -10 : 0;
    return {
      observedSharpe: Number(obsSr.toFixed(4)),
      expectedMaxSharpeNull: 0,
      deflatedSharpeProbability: mean > 0 ? 1 : 0,
      trialCountN: N,
      sampleSizeT: T,
      skewness: 0,
      kurtosis: 3,
      sharpeStdError: 0,
      passesOverfitGate: mean > 0 && N === 1,
    };
  }

  const popVar = m2 / T;
  const popStd = Math.sqrt(popVar);
  const skewness = popStd > 0 ? (m3 / T) / (popStd ** 3) : 0;
  // Pearson kurtosis (normal distribution = 3)
  const kurtosis = popVar > 0 ? (m4 / T) / (popVar * popVar) : 3;

  const observedSharpe = mean / std;

  // Expected maximum Sharpe ratio under N independent trials (False Strategy Theorem)
  let expectedMaxSharpeNull = 0;
  if (N > 1) {
    const trialVar = Math.max(1e-6, params.crossTrialSharpeVariance ?? 0.25);
    const p1 = Math.min(1 - 1e-12, Math.max(1e-12, 1 - 1 / N));
    const p2 = Math.min(1 - 1e-12, Math.max(1e-12, 1 - 1 / (N * Math.E)));
    const z1 = normalInvCdf(p1);
    const z2 = normalInvCdf(p2);
    expectedMaxSharpeNull = Math.max(0, Math.sqrt(trialVar) * ((1 - EULER_MASCHERONI) * z1 + EULER_MASCHERONI * z2));
  }

  // Non-normality adjusted standard error of Sharpe ratio:
  // Var(SR_hat) = (1 - gamma3 * SR + ((kurtosis - 1) / 4) * SR^2) / (T - 1)
  const varNumerator = Math.max(
    1e-6,
    1 - skewness * observedSharpe + ((kurtosis - 1) / 4) * observedSharpe * observedSharpe
  );
  const sharpeStdError = Math.sqrt(varNumerator / (T - 1));

  const zStat = (observedSharpe - expectedMaxSharpeNull) / Math.max(1e-12, sharpeStdError);
  const dsrProb = normalCdf(zStat);

  return {
    observedSharpe: Number(observedSharpe.toFixed(4)),
    expectedMaxSharpeNull: Number(expectedMaxSharpeNull.toFixed(4)),
    deflatedSharpeProbability: Number(dsrProb.toFixed(6)),
    trialCountN: N,
    sampleSizeT: T,
    skewness: Number(skewness.toFixed(4)),
    kurtosis: Number(kurtosis.toFixed(4)),
    sharpeStdError: Number(sharpeStdError.toFixed(6)),
    passesOverfitGate: dsrProb >= gateThreshold,
  };
}

export interface LoAutocorrelationSharpeResult {
  perPeriodSharpe: number;
  standardAnnualizedSharpe: number;
  loAdjustedAnnualizedSharpe: number;
  etaQ: number;
  lag1Autocorrelation: number;
  autocorrelations: number[];
  annualizationFactorQ: number;
  overstatementRatio: number;
}

/**
 * Andrew Lo (2002) Serial-Correlation-Adjusted Annualized Sharpe Ratio.
 * Computes η(q) = q / sqrt(q + 2 * Σ_{k=1}^{q-1} (q - k) * ρ_k).
 */
export function computeLoAutocorrelationAdjustedSharpe(params: {
  returns: readonly number[];
  periodsPerYearQ?: number;
  maxLags?: number;
}): LoAutocorrelationSharpeResult {
  const clean = params.returns.filter((r) => typeof r === 'number' && Number.isFinite(r));
  const T = clean.length;
  const q = Math.max(2, Math.floor(params.periodsPerYearQ ?? 12));
  const maxK = Math.min(q - 1, params.maxLags ?? Math.min(q - 1, Math.max(1, Math.floor(T / 3))));

  if (T < 3) {
    return {
      perPeriodSharpe: 0,
      standardAnnualizedSharpe: 0,
      loAdjustedAnnualizedSharpe: 0,
      etaQ: Math.sqrt(q),
      lag1Autocorrelation: 0,
      autocorrelations: [],
      annualizationFactorQ: q,
      overstatementRatio: 1,
    };
  }

  const mean = clean.reduce((a, b) => a + b, 0) / T;
  let denom = 0;
  for (const r of clean) {
    const d = r - mean;
    denom += d * d;
  }
  const sampleStd = Math.sqrt(denom / (T - 1));
  if (sampleStd <= 1e-12 || denom <= 1e-12) {
    return {
      perPeriodSharpe: 0,
      standardAnnualizedSharpe: 0,
      loAdjustedAnnualizedSharpe: 0,
      etaQ: Math.sqrt(q),
      lag1Autocorrelation: 0,
      autocorrelations: [],
      annualizationFactorQ: q,
      overstatementRatio: 1,
    };
  }

  const perPeriodSharpe = mean / sampleStd;
  const standardAnnualizedSharpe = Math.sqrt(q) * perPeriodSharpe;

  const autocorrelations: number[] = [];
  let weightedSum = 0;
  for (let k = 1; k <= maxK; k++) {
    let covK = 0;
    for (let t = k; t < T; t++) {
      covK += ((clean[t] ?? 0) - mean) * ((clean[t - k] ?? 0) - mean);
    }
    const rhoK = covK / denom;
    autocorrelations.push(Number(rhoK.toFixed(6)));
    weightedSum += (q - k) * rhoK;
  }

  // Clamp Lo denominator safely away from 0 in strongly negatively autocorrelated tiny samples
  const loDenomInner = Math.max(0.25 * q, q + 2 * weightedSum);
  const etaQ = q / Math.sqrt(loDenomInner);
  const loAdjustedAnnualizedSharpe = etaQ * perPeriodSharpe;
  const overstatementRatio =
    Math.abs(loAdjustedAnnualizedSharpe) > 1e-9
      ? standardAnnualizedSharpe / loAdjustedAnnualizedSharpe
      : 1;

  return {
    perPeriodSharpe: Number(perPeriodSharpe.toFixed(4)),
    standardAnnualizedSharpe: Number(standardAnnualizedSharpe.toFixed(4)),
    loAdjustedAnnualizedSharpe: Number(loAdjustedAnnualizedSharpe.toFixed(4)),
    etaQ: Number(etaQ.toFixed(4)),
    lag1Autocorrelation: autocorrelations[0] ?? 0,
    autocorrelations,
    annualizationFactorQ: q,
    overstatementRatio: Number(overstatementRatio.toFixed(4)),
  };
}

export interface LedoitWolfResult {
  shrinkageIntensityDelta: number;
  averageSampleCorrelation: number;
  sampleCovariance: number[][];
  targetCovariance: number[][];
  shrunkCovariance: number[][];
  sampleCorrelation: number[][];
  shrunkCorrelation: number[][];
  minEigenvalue: number;
  isPositiveSemiDefinite: boolean;
}

/**
 * Symmetric Jacobi eigenvalue solver to verify positive semi-definiteness of covariance matrices.
 */
export function computeSymmetricEigenvalues(matrix: readonly (readonly number[])[]): number[] {
  const n = matrix.length;
  if (n === 0) return [];
  const a: number[][] = matrix.map((row) => row.slice());

  const maxSweeps = 50 * n * n;
  for (let iter = 0; iter < maxSweeps; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = 0;
    for (let i = 0; i < n; i++) {
      const rowI = a[i]!;
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(rowI[j] ?? 0);
        if (val > maxOff) {
          maxOff = val;
          p = i;
          q = j;
        }
      }
    }
    if (maxOff < 1e-12) break;

    const app = a[p]![p]!;
    const aqq = a[q]![q]!;
    const apq = a[p]![q]!;
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    a[p]![p] = app - t * apq;
    a[q]![q] = aqq + t * apq;
    a[p]![q] = 0;
    a[q]![p] = 0;

    for (let r = 0; r < n; r++) {
      if (r === p || r === q) continue;
      const arp = a[r]![p]!;
      const arq = a[r]![q]!;
      const newRp = c * arp - s * arq;
      const newRq = s * arp + c * arq;
      a[r]![p] = newRp;
      a[p]![r] = newRp;
      a[r]![q] = newRq;
      a[q]![r] = newRq;
    }
  }

  return a.map((row, idx) => row[idx] ?? 0).sort((x, y) => x - y);
}

function covarianceToCorrelation(cov: readonly (readonly number[])[]): number[][] {
  const p = cov.length;
  const corr: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let i = 0; i < p; i++) {
    const varI = Math.max(0, cov[i]?.[i] ?? 0);
    for (let j = 0; j < p; j++) {
      if (i === j) {
        corr[i]![j] = 1;
      } else {
        const varJ = Math.max(0, cov[j]?.[j] ?? 0);
        const denom = Math.sqrt(varI * varJ);
        const raw = denom > 1e-12 ? (cov[i]?.[j] ?? 0) / denom : 0;
        corr[i]![j] = Math.max(-1, Math.min(1, Number(raw.toFixed(6))));
      }
    }
  }
  return corr;
}

/**
 * Ledoit-Wolf (2004) Shrinkage Covariance & Correlation Estimator:
 *   Σ_LW = δ F + (1 - δ) S
 * where S is the sample covariance and F is the constant-correlation target matrix
 * (guaranteed PSD when r_bar >= -1/(p-1); clipped to PSD-safe range automatically).
 * Input: `seriesByStrategy` is an array of p equal-length return series (each length T >= 3).
 */
export function computeLedoitWolfShrinkage(
  seriesByStrategy: readonly (readonly number[])[]
): LedoitWolfResult {
  const p = seriesByStrategy.length;
  if (p === 0) {
    return {
      shrinkageIntensityDelta: 0,
      averageSampleCorrelation: 0,
      sampleCovariance: [],
      targetCovariance: [],
      shrunkCovariance: [],
      sampleCorrelation: [],
      shrunkCorrelation: [],
      minEigenvalue: 0,
      isPositiveSemiDefinite: true,
    };
  }

  const T = Math.min(...seriesByStrategy.map((s) => s.length));
  if (T < 3) {
    const ident = Array.from({ length: p }, (_, i) =>
      Array.from({ length: p }, (_, j) => (i === j ? 1 : 0))
    );
    return {
      shrinkageIntensityDelta: 1,
      averageSampleCorrelation: 0,
      sampleCovariance: ident,
      targetCovariance: ident,
      shrunkCovariance: ident,
      sampleCorrelation: ident,
      shrunkCorrelation: ident,
      minEigenvalue: 1,
      isPositiveSemiDefinite: true,
    };
  }

  // Demean X (T x p)
  const means = new Array<number>(p).fill(0);
  for (let i = 0; i < p; i++) {
    let sum = 0;
    const s = seriesByStrategy[i]!;
    for (let t = 0; t < T; t++) sum += s[t] ?? 0;
    means[i] = sum / T;
  }

  const X: number[][] = Array.from({ length: T }, (_, t) =>
    Array.from({ length: p }, (_, i) => (seriesByStrategy[i]![t] ?? 0) - (means[i] ?? 0))
  );

  // Sample covariance S = (1/T) X'X (Ledoit-Wolf 2004 convention)
  const S: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let i = 0; i < p; i++) {
    for (let j = i; j < p; j++) {
      let acc = 0;
      for (let t = 0; t < T; t++) {
        acc += X[t]![i]! * X[t]![j]!;
      }
      const val = acc / T;
      S[i]![j] = val;
      S[j]![i] = val;
    }
  }

  // Average off-diagonal sample correlation r_bar
  let sumCorr = 0;
  let pairCount = 0;
  for (let i = 0; i < p; i++) {
    const vi = Math.max(0, S[i]![i]!);
    for (let j = i + 1; j < p; j++) {
      const vj = Math.max(0, S[j]![j]!);
      const denom = Math.sqrt(vi * vj);
      if (denom > 1e-12) {
        sumCorr += S[i]![j]! / denom;
      }
      pairCount++;
    }
  }
  const rawRBar = pairCount > 0 ? sumCorr / pairCount : 0;
  // Constant-correlation matrix is PSD iff r_bar >= -1 / (p - 1)
  const psdFloor = p > 1 ? -1 / (p - 1) + 1e-6 : 0;
  const rBar = Math.max(psdFloor, Math.min(0.999999, rawRBar));

  // Constant-correlation target F
  const F: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let i = 0; i < p; i++) {
    const si = Math.sqrt(Math.max(0, S[i]![i]!));
    for (let j = 0; j < p; j++) {
      if (i === j) {
        F[i]![j] = S[i]![i]!;
      } else {
        const sj = Math.sqrt(Math.max(0, S[j]![j]!));
        F[i]![j] = rBar * si * sj;
      }
    }
  }

  // Compute pi_hat (sum of asymptotic variances of entries of S)
  let piHat = 0;
  const piMat: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) {
      const sij = S[i]![j]!;
      let acc = 0;
      for (let t = 0; t < T; t++) {
        const diff = X[t]![i]! * X[t]![j]! - sij;
        acc += diff * diff;
      }
      const pij = acc / T;
      piMat[i]![j] = pij;
      piHat += pij;
    }
  }

  // Compute rho_hat (sum of asymptotic covariances of entries of F with S)
  let rhoHat = 0;
  for (let i = 0; i < p; i++) {
    rhoHat += piMat[i]![i]!;
    const sii = Math.max(1e-12, S[i]![i]!);
    for (let j = 0; j < p; j++) {
      if (i === j) continue;
      const sjj = Math.max(1e-12, S[j]![j]!);
      const sij = S[i]![j]!;
      let covII_IJ = 0;
      let covJJ_IJ = 0;
      for (let t = 0; t < T; t++) {
        const xi = X[t]![i]!;
        const xj = X[t]![j]!;
        const xijMinusS = xi * xj - sij;
        covII_IJ += (xi * xi - sii) * xijMinusS;
        covJJ_IJ += (xj * xj - sjj) * xijMinusS;
      }
      const thetaII_IJ = covII_IJ / T;
      const thetaJJ_IJ = covJJ_IJ / T;
      rhoHat +=
        (rBar / 2) *
        (Math.sqrt(sjj / sii) * thetaII_IJ + Math.sqrt(sii / sjj) * thetaJJ_IJ);
    }
  }

  // Compute gamma_hat = ||F - S||_F^2
  let gammaHat = 0;
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < p; j++) {
      const diff = F[i]![j]! - S[i]![j]!;
      gammaHat += diff * diff;
    }
  }

  // Optimal shrinkage intensity δ = clamp((piHat - rhoHat) / (T * gammaHat), 0, 1)
  let delta = 0;
  if (gammaHat > 1e-14) {
    const kappa = (piHat - rhoHat) / gammaHat;
    delta = Math.max(0, Math.min(1, kappa / T));
  } else {
    delta = 1;
  }

  const shrunkCov: number[][] = Array.from({ length: p }, (_, i) =>
    Array.from({ length: p }, (_, j) => delta * F[i]![j]! + (1 - delta) * S[i]![j]!)
  );

  // Enforce exact numerical symmetry
  for (let i = 0; i < p; i++) {
    for (let j = i + 1; j < p; j++) {
      const sym = 0.5 * (shrunkCov[i]![j]! + shrunkCov[j]![i]!);
      shrunkCov[i]![j] = sym;
      shrunkCov[j]![i] = sym;
    }
  }

  const eigs = computeSymmetricEigenvalues(shrunkCov);
  const minEigenvalue = eigs[0] ?? 0;

  return {
    shrinkageIntensityDelta: Number(delta.toFixed(4)),
    averageSampleCorrelation: Number(rBar.toFixed(4)),
    sampleCovariance: S,
    targetCovariance: F,
    shrunkCovariance: shrunkCov,
    sampleCorrelation: covarianceToCorrelation(S),
    shrunkCorrelation: covarianceToCorrelation(shrunkCov),
    minEigenvalue: Number(minEigenvalue.toFixed(8)),
    isPositiveSemiDefinite: minEigenvalue >= -1e-9,
  };
}
