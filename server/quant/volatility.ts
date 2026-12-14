import { clamp, sampleVariance } from './stats.js';

/**
 * Module 2.2: High-Efficiency OHLC Volatility Estimators & Dynamic Volatility Targeting
 * Strictly causal: output at bar t uses only bars <= t, and signal scaling at bar t
 * ALWAYS consumes lagged sigma[t - 1].
 */

export type AssetClass = 'EQUITY' | 'ETF' | 'FUTURES' | 'FX' | 'CRYPTO';

export interface OhlcBarInput {
  ts_utc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface SanitizedOhlcBar {
  ts_utc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export const TRADING_DAYS_PER_YEAR: Readonly<Record<AssetClass, number>> = Object.freeze({
  EQUITY: 252,
  ETF: 252,
  FUTURES: 252,
  FX: 260,
  CRYPTO: 365,
});

/**
 * Asset-class-aware annualization factor (never hardcodes 252).
 */
export function getAnnualizationPeriodsPerYear(
  assetClass: AssetClass,
  barsPerDay: number = 1
): number {
  const days = TRADING_DAYS_PER_YEAR[assetClass] ?? 365;
  const safeBarsPerDay = Number.isFinite(barsPerDay) && barsPerDay > 0 ? barsPerDay : 1;
  return days * safeBarsPerDay;
}

export function inferBarsPerDayFromTimeframe(
  timeframe: string,
  assetClass: AssetClass
): number {
  const tf = timeframe.trim().toLowerCase();
  const tradingMinutesPerDay = assetClass === 'CRYPTO' || assetClass === 'FX' ? 1440 : 390;
  if (tf === '1d' || tf === 'd' || tf === 'daily') return 1;
  const mMatch = /^(\d+)\s*(m|min|mins)$/.exec(tf);
  if (mMatch && mMatch[1]) {
    const mins = Math.max(1, Number(mMatch[1]));
    return tradingMinutesPerDay / mins;
  }
  const hMatch = /^(\d+)\s*(h|hr|hour|hours)$/.exec(tf);
  if (hMatch && hMatch[1]) {
    const hrs = Math.max(1, Number(hMatch[1]));
    return tradingMinutesPerDay / (hrs * 60);
  }
  return 1;
}

/**
 * Sanitizes every OHLC bar before log math:
 * - Rejects bars with non-finite or <= 0 prices
 * - Enforces H = Math.max(H, O, C) and L = Math.min(L, O, C)
 */
export function sanitizeOhlcBars(bars: readonly OhlcBarInput[]): SanitizedOhlcBar[] {
  const out: SanitizedOhlcBar[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!b) continue;
    if (
      !Number.isFinite(b.open) ||
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close) ||
      b.open <= 0 ||
      b.high <= 0 ||
      b.low <= 0 ||
      b.close <= 0
    ) {
      continue;
    }
    const open = b.open;
    const close = b.close;
    const high = Math.max(b.high, open, close);
    const low = Math.min(b.low, open, close);
    const volume = Number.isFinite(b.volume) && (b.volume ?? 0) >= 0 ? (b.volume ?? 0) : 0;
    out.push({
      ts_utc: Number.isFinite(b.ts_utc) ? Math.trunc(b.ts_utc) : i,
      open,
      high,
      low,
      close,
      volume,
    });
  }
  return out;
}

export type VolatilityEstimatorKind =
  | 'YANG_ZHANG'
  | 'GARMAN_KLASS'
  | 'ROGERS_SATCHELL'
  | 'EWMA';

export interface CausalVolatilitySeriesResult {
  assetClass: AssetClass;
  estimatorRequested: VolatilityEstimatorKind | 'AUTO';
  estimatorUsedByBar: VolatilityEstimatorKind[];
  annualizationFactor: number;
  /** Per-bar causal volatility sigma[t] (uses bars <= t only) */
  perBarVol: Float64Array;
  /** Annualized causal volatility sigma_ann[t] (uses bars <= t only) */
  annualizedVol: Float64Array;
  /** Strictly 1-bar lagged annualized volatility for signal scaling at bar t */
  laggedAnnualizedVol: Float64Array;
  /** Strictly 1-bar lagged per-bar volatility for CUSUM/barriers at bar t */
  laggedPerBarVol: Float64Array;
  driftFallbackTriggeredCount: number;
}

/**
 * Computes strictly causal rolling OHLC volatility:
 * 1. Yang-Zhang (2000) — default for Equities/ETFs/Futures/FX (n >= 2, default 21)
 * 2. Garman-Klass (1980) — default for 24/7 continuous Crypto
 * 3. Rogers-Satchell (1991) — drift-invariant crypto auto-fallback when |mean(c_i)| / sqrt(var_gk) > 0.35
 * 4. Causal EWMA (lambda = 0.94)
 */
export function computeCausalVolatilitySeries(params: {
  bars: readonly OhlcBarInput[];
  assetClass: AssetClass;
  barsPerDay?: number;
  window?: number;
  estimator?: VolatilityEstimatorKind | 'AUTO';
  ewmaLambda?: number;
}): CausalVolatilitySeriesResult {
  const bars = sanitizeOhlcBars(params.bars);
  const T = bars.length;
  const n = Math.max(2, Math.floor(params.window ?? 21));
  const ewmaLambda = clamp(params.ewmaLambda ?? 0.94, 0.5, 0.999);
  const periodsPerYear = getAnnualizationPeriodsPerYear(params.assetClass, params.barsPerDay ?? 1);
  const annSqrt = Math.sqrt(periodsPerYear);

  const perBarVol = new Float64Array(T);
  const annualizedVol = new Float64Array(T);
  const laggedPerBarVol = new Float64Array(T);
  const laggedAnnualizedVol = new Float64Array(T);
  const estimatorUsedByBar: VolatilityEstimatorKind[] = new Array(T);
  const requested = params.estimator ?? 'AUTO';
  let driftFallbackTriggeredCount = 0;

  if (T === 0) {
    return {
      assetClass: params.assetClass,
      estimatorRequested: requested,
      estimatorUsedByBar,
      annualizationFactor: periodsPerYear,
      perBarVol,
      annualizedVol,
      laggedAnnualizedVol,
      laggedPerBarVol,
      driftFallbackTriggeredCount,
    };
  }

  // Precompute per-bar log components strictly causally
  const oArr = new Float64Array(T);
  const cArr = new Float64Array(T);
  const uArr = new Float64Array(T);
  const dArr = new Float64Array(T);
  const hlArr = new Float64Array(T);
  const ccRet = new Float64Array(T);

  for (let i = 0; i < T; i++) {
    const b = bars[i]!;
    const prevClose = i > 0 ? bars[i - 1]!.close : b.open;
    oArr[i] = Math.log(b.open / prevClose);
    cArr[i] = Math.log(b.close / b.open);
    uArr[i] = Math.log(b.high / b.open);
    dArr[i] = Math.log(b.low / b.open);
    hlArr[i] = Math.log(b.high / b.low);
    ccRet[i] = i > 0 ? Math.log(b.close / prevClose) : cArr[i]!;
  }

  const gkConst = 2 * Math.LN2 - 1;
  let ewmaVar = Math.max(1e-8, (cArr[0] ?? 0) * (cArr[0] ?? 0));

  for (let t = 0; t < T; t++) {
    const r = ccRet[t] ?? 0;
    ewmaVar = ewmaLambda * ewmaVar + (1 - ewmaLambda) * r * r;

    const start = Math.max(0, t - n + 1);
    const len = t - start + 1;

    const chosen: VolatilityEstimatorKind =
      requested !== 'AUTO'
        ? requested
        : params.assetClass === 'CRYPTO'
        ? 'GARMAN_KLASS'
        : 'YANG_ZHANG';

    let varEst = 0;
    let activeEstimator: VolatilityEstimatorKind = chosen;

    if (chosen === 'EWMA' || len < 2) {
      varEst = Math.max(0, ewmaVar);
      activeEstimator = len < 2 && chosen !== 'EWMA' ? 'EWMA' : chosen;
    } else if (chosen === 'YANG_ZHANG') {
      const oSlice = oArr.subarray(start, t + 1);
      const cSlice = cArr.subarray(start, t + 1);
      const sigmaO2 = sampleVariance(oSlice, 1);
      const sigmaC2 = sampleVariance(cSlice, 1);
      let rsSum = 0;
      for (let i = start; i <= t; i++) {
        const ui = uArr[i] ?? 0;
        const di = dArr[i] ?? 0;
        const ci = cArr[i] ?? 0;
        rsSum += ui * (ui - ci) + di * (di - ci);
      }
      const sigmaRs2 = rsSum / len;
      const k = 0.34 / (1.34 + (len + 1) / (len - 1));
      varEst = Math.max(0, sigmaO2 + k * sigmaC2 + (1 - k) * sigmaRs2);
    } else if (chosen === 'GARMAN_KLASS') {
      let gkSum = 0;
      let cMeanSum = 0;
      for (let i = start; i <= t; i++) {
        const hl = hlArr[i] ?? 0;
        const ci = cArr[i] ?? 0;
        gkSum += 0.5 * hl * hl - gkConst * ci * ci;
        cMeanSum += ci;
      }
      const varGk = Math.max(0, gkSum / len);
      const meanC = cMeanSum / len;
      const driftRatio = varGk > 1e-16 ? Math.abs(meanC) / Math.sqrt(varGk) : 0;

      // Drift-invariant Rogers-Satchell fallback when |rollingMean(c_i)| / sqrt(var_gk) > 0.35
      if (requested === 'AUTO' && driftRatio > 0.35) {
        let rsSum = 0;
        for (let i = start; i <= t; i++) {
          const ui = uArr[i] ?? 0;
          const di = dArr[i] ?? 0;
          const ci = cArr[i] ?? 0;
          rsSum += ui * (ui - ci) + di * (di - ci);
        }
        varEst = Math.max(0, rsSum / len);
        activeEstimator = 'ROGERS_SATCHELL';
        driftFallbackTriggeredCount++;
      } else {
        varEst = varGk;
      }
    } else {
      // Rogers-Satchell (1991)
      let rsSum = 0;
      for (let i = start; i <= t; i++) {
        const ui = uArr[i] ?? 0;
        const di = dArr[i] ?? 0;
        const ci = cArr[i] ?? 0;
        rsSum += ui * (ui - ci) + di * (di - ci);
      }
      varEst = Math.max(0, rsSum / len);
    }

    const sigmaBar = Math.sqrt(Math.max(0, varEst));
    perBarVol[t] = Number.isFinite(sigmaBar) ? sigmaBar : 0;
    annualizedVol[t] = Number.isFinite(sigmaBar * annSqrt) ? sigmaBar * annSqrt : 0;
    estimatorUsedByBar[t] = activeEstimator;

    // Strictly 1-bar lag for signal scaling & event thresholds at bar t
    laggedPerBarVol[t] = t > 0 ? (perBarVol[t - 1] ?? 0) : 0;
    laggedAnnualizedVol[t] = t > 0 ? (annualizedVol[t - 1] ?? 0) : 0;
  }

  return {
    assetClass: params.assetClass,
    estimatorRequested: requested,
    estimatorUsedByBar,
    annualizationFactor: periodsPerYear,
    perBarVol,
    annualizedVol,
    laggedAnnualizedVol,
    laggedPerBarVol,
    driftFallbackTriggeredCount,
  };
}

export interface VolTargetStepParams {
  signal: number;
  /** MUST be strictly lagged sigma_ann[t - 1] */
  laggedAnnualizedVol: number;
  prevWeight: number;
  sigmaTarget?: number;
  maxLeverage?: number;
  volFloor?: number;
  noTradeBand?: number;
  stressBand?: number;
  hmmStressProb?: number;
  drawdown?: number;
}

export interface VolTargetStepResult {
  idealWeight: number;
  executedWeight: number;
  rebalanced: boolean;
  effectiveBand: number;
  stressOverrideActive: boolean;
  turnover: number;
}

/**
 * Dynamic Volatility Targeting with No-Trade Buffer Band & Asymmetric Stress Override:
 * - w_ideal = clamp(signal * (sigma_target / max(sigma_ann[t-1], 0.02)), -L_max, L_max)
 * - Rebalance only if |w_ideal - w_prev| > band * max(|w_prev|, 0.10)
 * - Asymmetric Stress Override: tighten band to 0.03 when de-risking (|w_ideal| < |w_prev|)
 *   AND (hmmStressProb > 0.60 OR drawdown < -0.05).
 */
export function computeDynamicVolTargetStep(params: VolTargetStepParams): VolTargetStepResult {
  const sigmaTarget = params.sigmaTarget ?? 0.15;
  const maxLeverage = Math.max(0.1, params.maxLeverage ?? 2.0);
  const volFloor = Math.max(1e-4, params.volFloor ?? 0.02);
  const baseBand = clamp(params.noTradeBand ?? 0.15, 0.0, 1.0);
  const stressBand = clamp(params.stressBand ?? 0.03, 0.0, baseBand);

  const safeSignal = Number.isFinite(params.signal) ? params.signal : 0;
  const safePrev = Number.isFinite(params.prevWeight) ? params.prevWeight : 0;
  const safeVol =
    Number.isFinite(params.laggedAnnualizedVol) && params.laggedAnnualizedVol > 0
      ? params.laggedAnnualizedVol
      : volFloor;

  const idealWeight = clamp(
    safeSignal * (sigmaTarget / Math.max(safeVol, volFloor)),
    -maxLeverage,
    maxLeverage
  );

  const isReducingExposure = Math.abs(idealWeight) < Math.abs(safePrev);
  const isStressed =
    (Number.isFinite(params.hmmStressProb) && (params.hmmStressProb ?? 0) > 0.6) ||
    (Number.isFinite(params.drawdown) && (params.drawdown ?? 0) < -0.05);

  const stressOverrideActive = isReducingExposure && isStressed;
  const effectiveBand = stressOverrideActive ? stressBand : baseBand;
  const threshold = effectiveBand * Math.max(Math.abs(safePrev), 0.1);
  const delta = Math.abs(idealWeight - safePrev);
  const rebalanced = delta > threshold;
  const executedWeight = rebalanced ? idealWeight : safePrev;

  return {
    idealWeight,
    executedWeight,
    rebalanced,
    effectiveBand,
    stressOverrideActive,
    turnover: Math.abs(executedWeight - safePrev),
  };
}
