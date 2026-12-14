/**
 * Module 2.1: Pure-TypeScript Mathematical & Statistical Primitives
 * Strictly side-effect-free, guarded against NaN/Infinity/division-by-zero.
 */

export const EULER_MASCHERONI = 0.5772156649015329;

export function isFiniteNumber(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

export function clamp(x: number, min: number, max: number): number {
  if (!Number.isFinite(x)) return min;
  return x < min ? min : x > max ? max : x;
}

/**
 * Abramowitz & Stegun 7.1.26 high-precision erf approximation (max error < 1.5e-7).
 */
export function erfApprox(x: number): number {
  if (!Number.isFinite(x)) {
    return x > 0 ? 1 : x < 0 ? -1 : 0;
  }
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

/**
 * Standard normal cumulative distribution function Φ(z).
 */
export function normalCdf(z: number): number {
  if (!Number.isFinite(z)) {
    return z > 0 ? 1 : z < 0 ? 0 : 0.5;
  }
  return clamp(0.5 * (1 + erfApprox(z / Math.SQRT2)), 0, 1);
}

/**
 * Peter J. Acklam's rational approximation for inverse standard normal CDF Φ^-1(p),
 * clamped strictly to p ∈ [1e-15, 1 - 1e-15] to guarantee finite output.
 */
export function normalInvCdf(rawP: number): number {
  if (!Number.isFinite(rawP)) return 0;
  const p = clamp(rawP, 1e-15, 1 - 1e-15);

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

/**
 * Numerically stable log-sum-exp preventing overflow/underflow in HMM forward/EM loops.
 */
export function logSumExp(arr: ArrayLike<number>): number {
  const n = arr.length;
  if (n === 0) return Number.NEGATIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    if (v !== undefined && v > maxVal) maxVal = v;
  }
  if (!Number.isFinite(maxVal)) return maxVal;
  let sumExp = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    if (v !== undefined && Number.isFinite(v)) {
      sumExp += Math.exp(v - maxVal);
    }
  }
  return sumExp > 0 ? maxVal + Math.log(sumExp) : Number.NEGATIVE_INFINITY;
}

export function cleanFiniteSeries(values: ArrayLike<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v !== undefined && Number.isFinite(v)) {
      out.push(v);
    }
  }
  return out;
}

export function mean(values: ArrayLike<number>): number {
  const clean = cleanFiniteSeries(values);
  if (clean.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < clean.length; i++) s += clean[i] ?? 0;
  return s / clean.length;
}

/**
 * Sample variance with Bessel's correction (ddof = 1 by default).
 */
export function sampleVariance(values: ArrayLike<number>, ddof: number = 1): number {
  const clean = cleanFiniteSeries(values);
  const n = clean.length;
  if (n <= ddof || n === 0) return 0;
  const mu = mean(clean);
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const diff = (clean[i] ?? 0) - mu;
    sumSq += diff * diff;
  }
  return Math.max(0, sumSq / (n - ddof));
}

export function sampleStd(values: ArrayLike<number>, ddof: number = 1): number {
  return Math.sqrt(sampleVariance(values, ddof));
}

export interface HigherMoments {
  n: number;
  mean: number;
  variance: number;
  std: number;
  /** Sample skewness gamma_3 (0 for normal). */
  gamma3: number;
  /** Raw (non-excess) kurtosis gamma_4 (3.0 for normal). */
  gamma4: number;
}

/**
 * Computes mean, sample variance/std, skewness (gamma3), and raw kurtosis (gamma4, normal = 3).
 */
export function computeMoments(values: ArrayLike<number>): HigherMoments {
  const clean = cleanFiniteSeries(values);
  const n = clean.length;
  if (n === 0) {
    return { n: 0, mean: 0, variance: 0, std: 0, gamma3: 0, gamma4: 3 };
  }
  const mu = mean(clean);
  if (n < 2) {
    return { n, mean: mu, variance: 0, std: 0, gamma3: 0, gamma4: 3 };
  }
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (let i = 0; i < n; i++) {
    const d = (clean[i] ?? 0) - mu;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  const variance = m2 / (n - 1);
  const std = Math.sqrt(Math.max(0, variance));
  const popVar = m2 / n;
  const popStd = Math.sqrt(Math.max(0, popVar));
  if (popStd <= 1e-15) {
    return { n, mean: mu, variance, std, gamma3: 0, gamma4: 3 };
  }
  const gamma3 = (m3 / n) / Math.pow(popStd, 3);
  const gamma4 = Math.max(1, (m4 / n) / Math.pow(popVar, 2));
  return {
    n,
    mean: mu,
    variance,
    std,
    gamma3: Number.isFinite(gamma3) ? gamma3 : 0,
    gamma4: Number.isFinite(gamma4) ? gamma4 : 3,
  };
}

/**
 * Sample autocorrelation at lag k >= 1.
 */
export function autocorrelationAtLag(values: ArrayLike<number>, lag: number): number {
  const clean = cleanFiniteSeries(values);
  const n = clean.length;
  if (lag < 1 || n <= lag + 1) return 0;
  const mu = mean(clean);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const d = (clean[i] ?? 0) - mu;
    den += d * d;
    if (i >= lag) {
      num += d * ((clean[i - lag] ?? 0) - mu);
    }
  }
  if (den <= 1e-18) return 0;
  return clamp(num / den, -0.9999, 0.9999);
}

/**
 * Deterministic percentile on a sorted or unsorted numeric array (linear interpolation).
 */
export function percentile(values: ArrayLike<number>, q: number): number {
  const clean = cleanFiniteSeries(values).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const p = clamp(q, 0, 1);
  const idx = p * (clean.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = clean[lo] ?? 0;
  const hiVal = clean[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (idx - lo);
}
