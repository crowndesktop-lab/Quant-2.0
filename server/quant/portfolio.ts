import { clamp } from './stats.js';

/**
 * Module 2.6: Ledoit-Wolf Shrinkage Covariance, Hierarchical Risk Parity (HRP),
 * and Square-Root Market Impact / Multi-Component Execution Cost Model.
 */

export interface LedoitWolfMatrixResult {
  assetNames: string[];
  sampleCovariance: number[][];
  shrunkCovariance: number[][];
  sampleCorrelation: number[][];
  shrunkCorrelation: number[][];
  shrinkageIntensityDelta: number;
  averageSampleCorrelation: number;
  minEigenvalue: number;
  isPositiveSemiDefinite: boolean;
}

export interface HrpAllocationResult {
  assetNames: string[];
  quasiDiagonalOrder: number[];
  orderedAssetNames: string[];
  /** Weights aligned to original input assetNames order (sum === 1.0, strictly > 0) */
  weights: number[];
  /** Weights mapped by asset name */
  weightsByAsset: Record<string, number>;
  /** Portfolio annualized variance under shrunk covariance */
  portfolioVariance: number;
  shrinkageIntensityDelta: number;
  minEigenvalue: number;
  isPositiveSemiDefinite: boolean;
  ledoitWolf: LedoitWolfMatrixResult;
}

/**
 * Cyclic Jacobi eigenvalue solver for real symmetric matrices to verify PSD (minEigenvalue >= -1e-9).
 */
export function computeSymmetricEigenvalues(matrix: readonly (readonly number[])[]): number[] {
  const n = matrix.length;
  if (n === 0) return [];
  const A: number[][] = matrix.map((row) => row.map((v) => (Number.isFinite(v) ? v : 0)));

  const maxSweeps = Math.min(60, n * 6);
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOffDiag = 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p]![q]!;
        if (Math.abs(apq) > maxOffDiag) maxOffDiag = Math.abs(apq);
        if (Math.abs(apq) <= 1e-12) continue;

        const app = A[p]![p]!;
        const aqq = A[q]![q]!;
        const tau = (aqq - app) / (2 * apq);
        const t =
          tau >= 0
            ? 1 / (tau + Math.sqrt(1 + tau * tau))
            : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p]![p] = app - t * apq;
        A[q]![q] = aqq + t * apq;
        A[p]![q] = 0;
        A[q]![p] = 0;

        for (let r = 0; r < n; r++) {
          if (r === p || r === q) continue;
          const arp = A[r]![p]!;
          const arq = A[r]![q]!;
          const newRp = c * arp - s * arq;
          const newRq = s * arp + c * arq;
          A[r]![p] = newRp;
          A[p]![r] = newRp;
          A[r]![q] = newRq;
          A[q]![r] = newRq;
        }
      }
    }
    if (maxOffDiag < 1e-11) break;
  }

  return Array.from({ length: n }, (_, i) => A[i]![i]!).sort((a, b) => a - b);
}

/**
 * Ledoit-Wolf (2004) constant-correlation shrinkage covariance & correlation matrix:
 * Σ_LW = δF + (1 - δ)S, guaranteeing well-conditioned positive semi-definiteness.
 */
export function computeLedoitWolfCovariance(
  returnSeriesList: readonly (readonly number[])[],
  assetNames?: readonly string[]
): LedoitWolfMatrixResult {
  const N = returnSeriesList.length;
  const names =
    assetNames && assetNames.length === N
      ? [...assetNames]
      : Array.from({ length: N }, (_, i) => `Asset_${i + 1}`);

  if (N === 0) {
    return {
      assetNames: [],
      sampleCovariance: [],
      shrunkCovariance: [],
      sampleCorrelation: [],
      shrunkCorrelation: [],
      shrinkageIntensityDelta: 0,
      averageSampleCorrelation: 0,
      minEigenvalue: 0,
      isPositiveSemiDefinite: true,
    };
  }
  if (N === 1) {
    const row = returnSeriesList[0] ?? [];
    const mu = row.length > 0 ? row.reduce((a, b) => a + b, 0) / row.length : 0;
    const v =
      row.length > 1
        ? Math.max(1e-8, row.reduce((acc, x) => acc + (x - mu) * (x - mu), 0) / row.length)
        : 1e-6;
    return {
      assetNames: names,
      sampleCovariance: [[v]],
      shrunkCovariance: [[v]],
      sampleCorrelation: [[1]],
      shrunkCorrelation: [[1]],
      shrinkageIntensityDelta: 0,
      averageSampleCorrelation: 1,
      minEigenvalue: v,
      isPositiveSemiDefinite: true,
    };
  }

  let T = Infinity;
  for (let i = 0; i < N; i++) {
    T = Math.min(T, returnSeriesList[i]?.length ?? 0);
  }
  if (!Number.isFinite(T) || T < 2) {
    const id = Array.from({ length: N }, (_, i) =>
      Array.from({ length: N }, (__, j) => (i === j ? 1 : 0))
    );
    return {
      assetNames: names,
      sampleCovariance: id,
      shrunkCovariance: id,
      sampleCorrelation: id,
      shrunkCorrelation: id,
      shrinkageIntensityDelta: 1,
      averageSampleCorrelation: 0,
      minEigenvalue: 1,
      isPositiveSemiDefinite: true,
    };
  }

  // Demean matrix X[i][t]
  const X: number[][] = Array.from({ length: N }, (_, i) => {
    const src = returnSeriesList[i]!;
    let sum = 0;
    for (let t = 0; t < T; t++) sum += Number.isFinite(src[t]) ? (src[t] ?? 0) : 0;
    const mu = sum / T;
    const centered = new Array<number>(T);
    for (let t = 0; t < T; t++) {
      centered[t] = (Number.isFinite(src[t]) ? (src[t] ?? 0) : 0) - mu;
    }
    return centered;
  });

  // Sample covariance S = (1/T) X X^T
  const S: number[][] = Array.from({ length: N }, () => new Array<number>(N).fill(0));
  for (let i = 0; i < N; i++) {
    for (let j = i; j < N; j++) {
      let acc = 0;
      const xi = X[i]!;
      const xj = X[j]!;
      for (let t = 0; t < T; t++) acc += xi[t]! * xj[t]!;
      const cov = acc / T;
      S[i]![j] = cov;
      S[j]![i] = cov;
    }
  }

  const stds = Array.from({ length: N }, (_, i) => Math.sqrt(Math.max(1e-12, S[i]![i]!)));
  const sampleCorr: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (__, j) => {
      if (i === j) return 1;
      return clamp(S[i]![j]! / (stds[i]! * stds[j]!), -1, 1);
    })
  );

  let rBarSum = 0;
  let pairCount = 0;
  for (let i = 0; i < N; i++) {
    for (let j = i + 1; j < N; j++) {
      rBarSum += sampleCorr[i]![j]!;
      pairCount++;
    }
  }
  const rBar = pairCount > 0 ? clamp(rBarSum / pairCount, -0.95, 0.95) : 0;

  // Constant-correlation shrinkage target F
  const F: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (__, j) => (i === j ? Math.max(1e-12, S[i]![i]!) : rBar * stds[i]! * stds[j]!))
  );

  // Ledoit-Wolf (2004) optimal shrinkage intensity delta = clamp((pi - rho) / gamma / T, 0, 1)
  let piHat = 0;
  let rhoHat = 0;
  let gammaHat = 0;

  for (let i = 0; i < N; i++) {
    const xi = X[i]!;
    for (let j = 0; j < N; j++) {
      const xj = X[j]!;
      const sij = S[i]![j]!;
      const fij = F[i]![j]!;
      gammaHat += (fij - sij) * (fij - sij);

      let piIJ = 0;
      for (let t = 0; t < T; t++) {
        const d = xi[t]! * xj[t]! - sij;
        piIJ += d * d;
      }
      piIJ /= T;
      piHat += piIJ;

      if (i === j) {
        rhoHat += piIJ;
      } else {
        let thetaII = 0;
        let thetaJJ = 0;
        const sii = S[i]![i]!;
        const sjj = S[j]![j]!;
        for (let t = 0; t < T; t++) {
          const xit = xi[t]!;
          const xjt = xj[t]!;
          const prod = xit * xjt - sij;
          thetaII += (xit * xit - sii) * prod;
          thetaJJ += (xjt * xjt - sjj) * prod;
        }
        thetaII /= T;
        thetaJJ /= T;
        const rTerm =
          0.5 *
          rBar *
          ((stds[j]! / stds[i]!) * thetaII + (stds[i]! / stds[j]!) * thetaJJ);
        rhoHat += rTerm;
      }
    }
  }

  const kappa = gammaHat > 1e-18 ? (piHat - rhoHat) / gammaHat : T;
  const delta = clamp(kappa / T, 0, 1);

  const shrunkCov: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (__, j) => delta * F[i]![j]! + (1 - delta) * S[i]![j]!)
  );
  const shrunkStds = Array.from({ length: N }, (_, i) => Math.sqrt(Math.max(1e-12, shrunkCov[i]![i]!)));
  const shrunkCorr: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (__, j) => {
      if (i === j) return 1;
      return clamp(shrunkCov[i]![j]! / (shrunkStds[i]! * shrunkStds[j]!), -1, 1);
    })
  );

  const eigs = computeSymmetricEigenvalues(shrunkCov);
  const minEigenvalue = eigs[0] ?? 0;

  return {
    assetNames: names,
    sampleCovariance: S,
    shrunkCovariance: shrunkCov,
    sampleCorrelation: sampleCorr,
    shrunkCorrelation: shrunkCorr,
    shrinkageIntensityDelta: Number(delta.toFixed(6)),
    averageSampleCorrelation: Number(rBar.toFixed(6)),
    minEigenvalue: Number(minEigenvalue.toFixed(10)),
    isPositiveSemiDefinite: minEigenvalue >= -1e-9,
  };
}

/**
 * Single-linkage hierarchical clustering & quasi-diagonalization leaf order
 * on correlation distance d_ij = sqrt(0.5 * (1 - rho_ij)).
 */
function computeQuasiDiagonalOrder(corrMatrix: readonly (readonly number[])[]): number[] {
  const N = corrMatrix.length;
  if (N <= 2) return Array.from({ length: N }, (_, i) => i);

  // Distance matrix d_ij = sqrt(0.5 * (1 - rho_ij))
  const dist: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (__, j) => {
      if (i === j) return 0;
      const rho = clamp(corrMatrix[i]?.[j] ?? 0, -1, 1);
      return Math.sqrt(Math.max(0, 0.5 * (1 - rho)));
    })
  );

  // Active clusters, each stores its ordered leaf indices
  const clusters: Array<{ id: number; leaves: number[] }> = Array.from({ length: N }, (_, i) => ({
    id: i,
    leaves: [i],
  }));

  while (clusters.length > 1) {
    let bestA = 0;
    let bestB = 1;
    let bestDist = Infinity;

    for (let a = 0; a < clusters.length; a++) {
      for (let b = a + 1; b < clusters.length; b++) {
        // Single-linkage distance = min pairwise leaf distance
        let dMin = Infinity;
        for (const la of clusters[a]!.leaves) {
          for (const lb of clusters[b]!.leaves) {
            const d = dist[la]![lb]!;
            if (d < dMin) dMin = d;
          }
        }
        if (dMin < bestDist) {
          bestDist = dMin;
          bestA = a;
          bestB = b;
        }
      }
    }

    const mergedLeaves = [...clusters[bestA]!.leaves, ...clusters[bestB]!.leaves];
    clusters[bestA] = { id: clusters[bestA]!.id, leaves: mergedLeaves };
    clusters.splice(bestB, 1);
  }

  return clusters[0]?.leaves ?? Array.from({ length: N }, (_, i) => i);
}

/**
 * Computes cluster variance using inverse-variance weights (no matrix inversion required).
 */
function computeClusterInverseVariance(
  cov: readonly (readonly number[])[],
  indices: readonly number[]
): number {
  const k = indices.length;
  if (k === 0) return 1;
  const invDiag = indices.map((idx) => 1 / Math.max(1e-12, cov[idx]?.[idx] ?? 1e-12));
  const sumInv = invDiag.reduce((a, b) => a + b, 0);
  const w = invDiag.map((v) => v / sumInv);

  let quad = 0;
  for (let a = 0; a < k; a++) {
    const ia = indices[a]!;
    for (let b = 0; b < k; b++) {
      const ib = indices[b]!;
      quad += w[a]! * w[b]! * (cov[ia]?.[ib] ?? 0);
    }
  }
  return Math.max(1e-12, quad);
}

/**
 * Hierarchical Risk Parity (HRP) Portfolio Allocation (López de Prado 2016):
 * 1. Ledoit-Wolf shrinkage covariance & correlation
 * 2. Correlation-distance single-linkage clustering & quasi-diagonalization
 * 3. Recursive inverse-variance bisection producing strictly positive weights summing to 1.0
 */
export function computeHrpAllocation(
  returnSeriesList: readonly (readonly number[])[],
  assetNames?: readonly string[]
): HrpAllocationResult {
  const lw = computeLedoitWolfCovariance(returnSeriesList, assetNames);
  const N = lw.assetNames.length;

  if (N === 0) {
    return {
      assetNames: [],
      quasiDiagonalOrder: [],
      orderedAssetNames: [],
      weights: [],
      weightsByAsset: {},
      portfolioVariance: 0,
      shrinkageIntensityDelta: 0,
      minEigenvalue: 0,
      isPositiveSemiDefinite: true,
      ledoitWolf: lw,
    };
  }
  if (N === 1) {
    const name = lw.assetNames[0]!;
    return {
      assetNames: lw.assetNames,
      quasiDiagonalOrder: [0],
      orderedAssetNames: [name],
      weights: [1],
      weightsByAsset: { [name]: 1 },
      portfolioVariance: lw.shrunkCovariance[0]?.[0] ?? 0,
      shrinkageIntensityDelta: lw.shrinkageIntensityDelta,
      minEigenvalue: lw.minEigenvalue,
      isPositiveSemiDefinite: lw.isPositiveSemiDefinite,
      ledoitWolf: lw,
    };
  }

  const order = computeQuasiDiagonalOrder(lw.shrunkCorrelation);
  const weights = new Array<number>(N).fill(1);
  const queue: number[][] = [order];

  while (queue.length > 0) {
    const cluster = queue.shift()!;
    if (cluster.length <= 1) continue;
    const mid = Math.floor(cluster.length / 2);
    const left = cluster.slice(0, mid);
    const right = cluster.slice(mid);

    const varLeft = computeClusterInverseVariance(lw.shrunkCovariance, left);
    const varRight = computeClusterInverseVariance(lw.shrunkCovariance, right);
    const alpha = clamp(1 - varLeft / (varLeft + varRight), 0.05, 0.95);

    for (const idx of left) weights[idx] = (weights[idx] ?? 0) * alpha;
    for (const idx of right) weights[idx] = (weights[idx] ?? 0) * (1 - alpha);

    if (left.length > 1) queue.push(left);
    if (right.length > 1) queue.push(right);
  }

  // Exact normalization to sum === 1.0
  const sumW = weights.reduce((a, b) => a + b, 0);
  const normWeights = weights.map((w) => (sumW > 0 ? w / sumW : 1 / N));

  let portVar = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      portVar += normWeights[i]! * normWeights[j]! * (lw.shrunkCovariance[i]?.[j] ?? 0);
    }
  }

  const weightsByAsset: Record<string, number> = {};
  for (let i = 0; i < N; i++) {
    weightsByAsset[lw.assetNames[i]!] = Number(normWeights[i]!.toFixed(6));
  }

  return {
    assetNames: lw.assetNames,
    quasiDiagonalOrder: order,
    orderedAssetNames: order.map((idx) => lw.assetNames[idx]!),
    weights: normWeights,
    weightsByAsset,
    portfolioVariance: Number(Math.max(0, portVar).toFixed(10)),
    shrinkageIntensityDelta: lw.shrinkageIntensityDelta,
    minEigenvalue: lw.minEigenvalue,
    isPositiveSemiDefinite: lw.isPositiveSemiDefinite,
    ledoitWolf: lw,
  };
}

export type HrpPortfolioStatus =
  | 'ACTIVE'
  | 'WARMUP_FALLBACK'
  | 'DEGENERATE_FAIL_CLOSED';

export type HrpFailureReason =
  | 'NONE'
  | 'HRP_INSUFFICIENT_VALID_SYMBOLS'
  | 'HRP_NON_FINITE_RETURN'
  | 'HRP_ZERO_VARIANCE_SYMBOL'
  | 'HRP_INVALID_COVARIANCE'
  | 'HRP_INVALID_WEIGHTS'
  | 'HRP_ZERO_PORTFOLIO_VARIANCE';

export interface HrpSymbolAllocationDecision {
  symbol: string;
  symbolStatus: 'ACTIVE' | 'WARMUP_FALLBACK' | 'STALE_SYMBOL_EXCLUDED' | 'DEGENERATE_FAIL_CLOSED';
  entryAllowed: boolean;
  weight: number;
  effectiveMultiplier: number;
}

export interface HrpPortfolioRiskResult {
  status: HrpPortfolioStatus;
  reasonCode: HrpFailureReason;
  allocationAllowed: boolean;
  commonObservations: number;
  validSymbols: string[];
  excludedStaleSymbols: string[];
  annualizedPortfolioVol: number;
  weightsByAsset: Record<string, number>;
  decisionsBySymbol: Record<string, HrpSymbolAllocationDecision>;
  effectiveMultiplierDefault: number;
  minEigenvalue: number;
}

export interface HrpPortfolioRiskInput {
  /** Synchronized return series per symbol (1h log returns by default) */
  returnsBySymbol: Record<string, readonly number[]>;
  /** Optional last closed bar close timestamp (ms UTC) per symbol for stale-feed exclusion */
  lastClosedBarCloseTsBySymbol?: Record<string, number>;
  /** Reference current timestamp (ms UTC) for staleness check (> 2 * barIntervalMs) */
  nowUtcMs?: number;
  /** Bar interval ms for staleness check (default 1h = 3_600_000) */
  barIntervalMs?: number;
  /** Minimum synchronized observations for active HRP (default 168 = 7d of 1h bars) */
  minActiveObservations?: number;
  /** Annualization periods per year (default 8760 for 24/7 1h crypto) */
  periodsPerYear?: number;
  /** Target annualized portfolio volatility (default 0.15) */
  targetAnnualizedVol?: number;
  /** Operator Decision OD-3 clean warmup fallback option ('A' = 0.50x, 'B' = 1.00x) */
  warmupFallbackOption?: 'A' | 'B';
  /** Optional explicit covariance matrix override (used for diagonal/PSD/zero-var verification) */
  overrideCovarianceMatrix?: readonly (readonly number[])[];
}

function sampleVarianceUnbiased(vals: readonly number[]): number {
  const n = vals.length;
  if (n < 2) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    if (v === undefined || !Number.isFinite(v)) return Number.NaN;
    sum += v;
  }
  const mean = sum / n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const d = vals[i]! - mean;
    ss += d * d;
  }
  return ss / (n - 1);
}

/**
 * Authoritative Tier 3B.3.1 HRP Risk Allocator (P0-001 & T3B3-R-001):
 * - Excludes stale symbols (> 2 closed bars old) with STALE_SYMBOL_EXCLUDED, entryAllowed=false, 0.0x.
 * - Class A Mathematical Degeneracy ALWAYS fails closed (0.0x, allocationAllowed=false) regardless of OD-3.
 * - Class B Clean Warmup (2 <= T_common < 168, all symbols finite positive variance > 1e-12)
 *   applies OD-3 Option A (0.50x) or Option B (1.00x).
 * - Active HRP (T_common >= 168) scales by annualized vol sqrt(w^T Σ_shrunk w * periodsPerYear).
 */
export function computeHrpPortfolioRisk(input: HrpPortfolioRiskInput): HrpPortfolioRiskResult {
  const allSymbols = Object.keys(input.returnsBySymbol).sort();
  const barIntervalMs = Math.max(60_000, input.barIntervalMs ?? 3_600_000);
  const maxStaleAgeMs = 2 * barIntervalMs;
  const minActiveObs = Math.max(2, Math.floor(input.minActiveObservations ?? 168));
  const periodsPerYear = Math.max(1, input.periodsPerYear ?? 8760);
  const targetVol = Math.max(0.01, input.targetAnnualizedVol ?? 0.15);
  const warmupMult = input.warmupFallbackOption === 'B' ? 1.0 : 0.5;

  const validSymbols: string[] = [];
  const excludedStaleSymbols: string[] = [];
  const decisionsBySymbol: Record<string, HrpSymbolAllocationDecision> = {};

  for (const sym of allSymbols) {
    const lastClose = input.lastClosedBarCloseTsBySymbol?.[sym];
    if (
      input.nowUtcMs !== undefined &&
      lastClose !== undefined &&
      input.nowUtcMs - lastClose > maxStaleAgeMs
    ) {
      excludedStaleSymbols.push(sym);
      decisionsBySymbol[sym] = {
        symbol: sym,
        symbolStatus: 'STALE_SYMBOL_EXCLUDED',
        entryAllowed: false,
        weight: 0,
        effectiveMultiplier: 0,
      };
    } else {
      validSymbols.push(sym);
    }
  }

  const failClosed = (
    reasonCode: HrpFailureReason,
    commonObservations = 0,
    minEigenvalue = Number.NaN
  ): HrpPortfolioRiskResult => {
    for (const sym of validSymbols) {
      decisionsBySymbol[sym] = {
        symbol: sym,
        symbolStatus: 'DEGENERATE_FAIL_CLOSED',
        entryAllowed: false,
        weight: 0,
        effectiveMultiplier: 0,
      };
    }
    return {
      status: 'DEGENERATE_FAIL_CLOSED',
      reasonCode,
      allocationAllowed: false,
      commonObservations,
      validSymbols,
      excludedStaleSymbols,
      annualizedPortfolioVol: 0,
      weightsByAsset: {},
      decisionsBySymbol,
      effectiveMultiplierDefault: 0,
      minEigenvalue: Number.isFinite(minEigenvalue) ? minEigenvalue : 0,
    };
  };

  if (validSymbols.length < 2) {
    return failClosed('HRP_INSUFFICIENT_VALID_SYMBOLS');
  }

  // Class A check on input return series
  let commonObs = Infinity;
  for (const sym of validSymbols) {
    const s = input.returnsBySymbol[sym] ?? [];
    if (s.length < commonObs) commonObs = s.length;
    for (let t = 0; t < s.length; t++) {
      if (!Number.isFinite(s[t])) {
        return failClosed('HRP_NON_FINITE_RETURN', 0);
      }
    }
  }
  if (!Number.isFinite(commonObs) || commonObs < 2) {
    return failClosed('HRP_INSUFFICIENT_VALID_SYMBOLS', Number.isFinite(commonObs) ? commonObs : 0);
  }

  const alignedSeries: number[][] = validSymbols.map((sym) => {
    const s = input.returnsBySymbol[sym]!;
    return s.slice(s.length - commonObs);
  });

  // Strict positive sample variance check on EVERY symbol in U_valid
  for (let i = 0; i < alignedSeries.length; i++) {
    const v = sampleVarianceUnbiased(alignedSeries[i]!);
    if (!Number.isFinite(v) || v <= 1e-12) {
      return failClosed('HRP_ZERO_VARIANCE_SYMBOL', commonObs);
    }
  }

  // Class B: Clean Data Warmup (2 <= T_common < minActiveObs, zero Class A violations)
  if (commonObs < minActiveObs && !input.overrideCovarianceMatrix) {
    const equalW = 1 / validSymbols.length;
    const weightsByAsset: Record<string, number> = {};
    for (const sym of validSymbols) {
      weightsByAsset[sym] = Number(equalW.toFixed(6));
      decisionsBySymbol[sym] = {
        symbol: sym,
        symbolStatus: 'WARMUP_FALLBACK',
        entryAllowed: true,
        weight: equalW,
        effectiveMultiplier: warmupMult,
      };
    }
    return {
      status: 'WARMUP_FALLBACK',
      reasonCode: 'NONE',
      allocationAllowed: true,
      commonObservations: commonObs,
      validSymbols,
      excludedStaleSymbols,
      annualizedPortfolioVol: 0,
      weightsByAsset,
      decisionsBySymbol,
      effectiveMultiplierDefault: warmupMult,
      minEigenvalue: 0,
    };
  }

  // Compute or validate covariance matrix
  const N = validSymbols.length;
  let shrunkCov: number[][];
  let shrunkCorr: number[][];
  let minEig: number;

  if (input.overrideCovarianceMatrix) {
    const M = input.overrideCovarianceMatrix;
    if (M.length !== N || M.some((row) => row.length !== N)) {
      return failClosed('HRP_INVALID_COVARIANCE', commonObs);
    }
    shrunkCov = M.map((row) => [...row]);
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const a = shrunkCov[i]![j]!;
        const b = shrunkCov[j]![i]!;
        if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 1e-12) {
          return failClosed('HRP_INVALID_COVARIANCE', commonObs);
        }
      }
      if (shrunkCov[i]![i]! <= 1e-12) {
        return failClosed('HRP_ZERO_VARIANCE_SYMBOL', commonObs);
      }
    }
    const eigs = computeSymmetricEigenvalues(shrunkCov);
    minEig = eigs[0] ?? Number.NaN;
    if (!Number.isFinite(minEig) || minEig < -1e-9) {
      return failClosed('HRP_INVALID_COVARIANCE', commonObs, minEig);
    }
    shrunkCorr = Array.from({ length: N }, (_, i) =>
      Array.from({ length: N }, (__, j) => {
        if (i === j) return 1;
        return clamp(
          shrunkCov[i]![j]! / Math.sqrt(shrunkCov[i]![i]! * shrunkCov[j]![j]!),
          -1,
          1
        );
      })
    );
  } else {
    const lw = computeLedoitWolfCovariance(alignedSeries, validSymbols);
    shrunkCov = lw.shrunkCovariance;
    shrunkCorr = lw.shrunkCorrelation;
    minEig = lw.minEigenvalue;
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < N; j++) {
        const a = shrunkCov[i]![j]!;
        const b = shrunkCov[j]![i]!;
        if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 1e-12) {
          return failClosed('HRP_INVALID_COVARIANCE', commonObs, minEig);
        }
      }
    }
    if (!Number.isFinite(minEig) || minEig < -1e-9) {
      return failClosed('HRP_INVALID_COVARIANCE', commonObs, minEig);
    }
  }

  // Recursive HRP bisection using exact inverse-variance cluster risk
  const order = computeQuasiDiagonalOrder(shrunkCorr);
  const weights = new Array<number>(N).fill(1);
  const queue: number[][] = [order];
  while (queue.length > 0) {
    const cluster = queue.shift()!;
    if (cluster.length <= 1) continue;
    const mid = Math.floor(cluster.length / 2);
    const left = cluster.slice(0, mid);
    const right = cluster.slice(mid);
    const varLeft = computeClusterInverseVariance(shrunkCov, left);
    const varRight = computeClusterInverseVariance(shrunkCov, right);
    const alpha = varLeft + varRight > 0 ? 1 - varLeft / (varLeft + varRight) : 0.5;
    for (const idx of left) weights[idx] = (weights[idx] ?? 0) * alpha;
    for (const idx of right) weights[idx] = (weights[idx] ?? 0) * (1 - alpha);
    if (left.length > 1) queue.push(left);
    if (right.length > 1) queue.push(right);
  }

  const sumW = weights.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sumW) || sumW <= 0) {
    return failClosed('HRP_INVALID_WEIGHTS', commonObs, minEig);
  }
  const normWeights = weights.map((w) => w / sumW);
  const normSum = normWeights.reduce((a, b) => a + b, 0);
  if (
    Math.abs(normSum - 1) > 1e-6 ||
    normWeights.some((w) => !Number.isFinite(w) || w <= 0)
  ) {
    return failClosed('HRP_INVALID_WEIGHTS', commonObs, minEig);
  }

  let portVar = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      portVar += normWeights[i]! * normWeights[j]! * shrunkCov[i]![j]!;
    }
  }
  const annualizedPortfolioVol =
    Number.isFinite(portVar) && portVar > 0 ? Math.sqrt(portVar * periodsPerYear) : 0;

  if (!Number.isFinite(annualizedPortfolioVol) || annualizedPortfolioVol < 1e-6) {
    return failClosed('HRP_ZERO_PORTFOLIO_VARIANCE', commonObs, minEig);
  }

  const weightsByAsset: Record<string, number> = {};
  for (let i = 0; i < N; i++) {
    const sym = validSymbols[i]!;
    const w = normWeights[i]!;
    weightsByAsset[sym] = Number(w.toFixed(8));
    const rawMult = (targetVol / annualizedPortfolioVol) * N * w;
    const effectiveMultiplier = Number(clamp(rawMult, 0.1, 1.5).toFixed(4));
    decisionsBySymbol[sym] = {
      symbol: sym,
      symbolStatus: 'ACTIVE',
      entryAllowed: true,
      weight: w,
      effectiveMultiplier,
    };
  }

  return {
    status: 'ACTIVE',
    reasonCode: 'NONE',
    allocationAllowed: true,
    commonObservations: commonObs,
    validSymbols,
    excludedStaleSymbols,
    annualizedPortfolioVol: Number(annualizedPortfolioVol.toFixed(8)),
    weightsByAsset,
    decisionsBySymbol,
    effectiveMultiplierDefault: 1.0,
    minEigenvalue: Number(minEig.toFixed(10)),
  };
}

export interface ExecutionCostBreakdown {
  notionalUsd: number;
  commissionBps: number;
  halfSpreadBps: number;
  squareRootImpactBps: number;
  fundingBps: number;
  borrowBps: number;
  totalOneWayCostBps: number;
  totalRoundTripCostBps: number;
  totalOneWayCostUsd: number;
  feeMicro: bigint;
  impactMicro: bigint;
  fundingMicro: bigint;
  borrowMicro: bigint;
}

/**
 * Multi-component execution cost model with Square-Root Market Impact law:
 *   Impact(bps) = Y * dailySigma * sqrt(orderNotional / advUsd) * 10_000
 * Plus commission, half-spread, holding funding, and short borrow cost,
 * converted cleanly to 1e8 integer micro-units for BigInt ledger accounting.
 */
export function computeExecutionCostModel(params: {
  orderNotionalUsd: number;
  advUsd: number;
  dailyVolatility: number;
  commissionBps: number;
  quotedSpreadBps: number;
  impactCoeffY?: number;
  holdingHours?: number;
  fundingRate8hBps?: number;
  annualBorrowBps?: number;
  isShort?: boolean;
}): ExecutionCostBreakdown {
  const notional = Math.max(0, Number.isFinite(params.orderNotionalUsd) ? params.orderNotionalUsd : 0);
  const adv = Math.max(1, Number.isFinite(params.advUsd) ? params.advUsd : 1_000_000);
  const sigma = Math.max(0, Number.isFinite(params.dailyVolatility) ? params.dailyVolatility : 0.02);
  const Y = clamp(params.impactCoeffY ?? 0.7, 0.1, 2.5);
  const commissionBps = Math.max(0, Number.isFinite(params.commissionBps) ? params.commissionBps : 4);
  const halfSpreadBps = Math.max(0, Number.isFinite(params.quotedSpreadBps) ? params.quotedSpreadBps / 2 : 1);
  const participation = clamp(notional / adv, 0, 1);
  const squareRootImpactBps = Y * sigma * Math.sqrt(participation) * 10_000;

  const holdingHours = Math.max(0, Number.isFinite(params.holdingHours) ? (params.holdingHours ?? 0) : 0);
  const fundingBps =
    holdingHours > 0 && Number.isFinite(params.fundingRate8hBps)
      ? Math.max(0, (params.fundingRate8hBps ?? 0) * (holdingHours / 8))
      : 0;
  const borrowBps =
    params.isShort && holdingHours > 0 && Number.isFinite(params.annualBorrowBps)
      ? Math.max(0, (params.annualBorrowBps ?? 0) * (holdingHours / (365 * 24)))
      : 0;

  const totalOneWayCostBps =
    commissionBps + halfSpreadBps + squareRootImpactBps + fundingBps + borrowBps;
  const totalRoundTripCostBps =
    2 * (commissionBps + halfSpreadBps + squareRootImpactBps) + fundingBps + borrowBps;

  const toMicroUsd = (bps: number): bigint => {
    const usd = (notional * bps) / 10_000;
    if (!Number.isFinite(usd) || usd === 0) return 0n;
    const neg = usd < 0;
    const fixed = Math.abs(usd).toFixed(8);
    const [intPart = '0', fracPart = '00000000'] = fixed.split('.');
    const micro = BigInt(intPart) * 100_000_000n + BigInt(fracPart.padEnd(8, '0').slice(0, 8));
    return neg ? -micro : micro;
  };

  return {
    notionalUsd: Number(notional.toFixed(2)),
    commissionBps: Number(commissionBps.toFixed(4)),
    halfSpreadBps: Number(halfSpreadBps.toFixed(4)),
    squareRootImpactBps: Number(squareRootImpactBps.toFixed(4)),
    fundingBps: Number(fundingBps.toFixed(4)),
    borrowBps: Number(borrowBps.toFixed(4)),
    totalOneWayCostBps: Number(totalOneWayCostBps.toFixed(4)),
    totalRoundTripCostBps: Number(totalRoundTripCostBps.toFixed(4)),
    totalOneWayCostUsd: Number(((notional * totalOneWayCostBps) / 10_000).toFixed(6)),
    feeMicro: toMicroUsd(commissionBps + halfSpreadBps),
    impactMicro: toMicroUsd(squareRootImpactBps),
    fundingMicro: toMicroUsd(fundingBps),
    borrowMicro: toMicroUsd(borrowBps),
  };
}
