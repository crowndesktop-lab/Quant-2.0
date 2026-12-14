import { applyCalibrator, fitSafeCalibrator } from './calibration.js';
import {
  HermesGenomeV2,
  IndicatorExpr,
  LogicNode,
  RegimeLabel,
  ValueExpr,
} from './genomeV2.js';
import { CausalRegimeFilterPoint, runExpandingWindowCausalHmm } from './hmm.js';
import { runSymmetricCusumFilter } from './labeling.js';
import { clamp } from './stats.js';
import { computeLoAdjustedSharpe } from './validation.js';
import { OhlcBarInput, computeCausalVolatilitySeries } from './volatility.js';

// ============================================================================
// UNIFIED STRICTLY CAUSAL GENOME v2 EVALUATOR (Backtest === Pine === Live)
// Zero intra-bar look-ahead · Closed-Bar Only · Causal HMM · Platt Calibration
// ============================================================================

export interface GenomeClosedBar extends OhlcBarInput {
  closeTimeMs?: number;
}

export interface GenomeExecutionCostSchedule {
  readonly makerFeeBpsPerSide: number;
  readonly takerFeeBpsPerSide: number;
  readonly spreadBps: number;
  readonly slippageBpsPerSide: number;
  readonly fundingRateBps8h?: number;
  readonly costScheduleVerified: boolean;
}

/**
 * Derives conservative per-side execution slippage (bps) from live book spread and 24h ADV.
 * Uses half-spread crossing friction + square-root market-impact scaling (minimum 1.0 bps floor).
 */
export function computeConservativeSlippageBps(
  quotedSpreadBps: number,
  advUsd: number,
  orderNotionalUsd: number = 25_000
): number {
  const safeSpread = Number.isFinite(quotedSpreadBps) && quotedSpreadBps >= 0 ? quotedSpreadBps : 2.0;
  const safeAdv = Number.isFinite(advUsd) && advUsd > 0 ? advUsd : 1_000_000;
  const safeNotional = Number.isFinite(orderNotionalUsd) && orderNotionalUsd > 0 ? orderNotionalUsd : 25_000;
  const halfSpread = Math.max(0.25, 0.5 * safeSpread);
  const participationImpactBps = Math.min(25, 100 * Math.sqrt(safeNotional / safeAdv));
  return Number(Math.max(1.0, halfSpread + participationImpactBps).toFixed(4));
}

export interface GenomeV2Trade {
  readonly symbol: string;
  readonly signalBarIndex: number;
  readonly entryBarIndex: number;
  readonly exitBarIndex: number;
  readonly entryTsUtc: number;
  readonly exitTsUtc: number;
  readonly side: 'BUY' | 'SELL';
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly ptPrice: number;
  readonly slPrice: number;
  readonly exitReason:
    | 'PROFIT_TAKE'
    | 'STOP_LOSS'
    | 'TIE_STOP_LOSS'
    | 'TRAILING_STOP'
    | 'BREAKEVEN_STOP'
    | 'VERTICAL_TIMEOUT';
  readonly holdBars: number;
  readonly grossReturnBps: number;
  readonly totalCostBps: number;
  readonly fundingBps: number;
  readonly netReturnBps: number;
  readonly netWin: boolean;
  readonly entryRegime: RegimeLabel;
  readonly positionScale: number;
  readonly calibratedProb: number;
}

export interface GenomeV2RegimeStats {
  readonly regime: RegimeLabel;
  readonly trades: number;
  readonly winRate: number;
  readonly meanNetReturnBps: number;
}

export interface GenomeV2EvalResult {
  readonly symbol: string;
  readonly closedBarsEvaluated: number;
  readonly droppedOpenBars: number;
  readonly trades: readonly GenomeV2Trade[];
  /** Bar-aligned net return fraction per bar for embargoed CSCV PBO */
  readonly barNetReturns: Float64Array;
  readonly tradeNetReturns: number[];
  readonly totalTrades: number;
  readonly netWins: number;
  readonly winRate: number;
  readonly profitFactor: number;
  readonly meanNetReturnBps: number;
  readonly annualizedSharpe: number;
  readonly loAdjustedSharpe: number;
  readonly maxDrawdown: number;
  readonly cvar95Bps: number;
  readonly avgHoldBars: number;
  readonly dominantRegime: RegimeLabel;
  readonly byRegime: readonly GenomeV2RegimeStats[];
}

export interface GenomeV2LiveSignalResult {
  readonly symbol: string;
  readonly closedBarsEvaluated: number;
  readonly droppedOpenBars: number;
  readonly lastClosedBarTsUtc: number | null;
  readonly lastClosedPrice: number | null;
  readonly side: 'BUY' | 'SELL' | 'NONE';
  readonly confidence: number;
  readonly calibratedProb: number;
  readonly rawConviction: number;
  readonly suggestedPositionScale: number;
  readonly longMatched: boolean;
  readonly shortMatched: boolean;
  readonly regime: RegimeLabel;
  readonly regimeAllowed: boolean;
  readonly mtfAligned: boolean;
  readonly htfAtrRatio: number | null;
  readonly cusumTriggered: boolean;
  readonly atr14: number;
  readonly suggestedPtPrice: number | null;
  readonly suggestedSlPrice: number | null;
  readonly verticalHorizonBars: number;
  readonly hmmRegime: {
    readonly active: boolean;
    readonly pCalm: number;
    readonly pChop: number;
    readonly pStress: number;
    readonly exposureMultiplier: number;
  };
  readonly diagnostics: {
    readonly rsi14: number;
    readonly bbPctB: number;
    readonly adx14: number;
    readonly atrBps: number;
    readonly volRatio: number;
    readonly vwapZ: number;
  };
}

// ============================================================================
// Strictly Causal Indicator Library (40 Primitives, Memoized Per Bar Array)
// ============================================================================

function computeSma(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  const p = Math.max(1, Math.round(period));
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i]!;
    if (i >= p) sum -= values[i - p]!;
    out[i] = sum / Math.min(i + 1, p);
  }
  return out;
}

function computeWma(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  const p = Math.max(1, Math.round(period));
  for (let i = 0; i < n; i++) {
    const len = Math.min(i + 1, p);
    let num = 0;
    let den = 0;
    for (let k = 0; k < len; k++) {
      const w = len - k;
      num += values[i - k]! * w;
      den += w;
    }
    out[i] = den > 0 ? num / den : values[i]!;
  }
  return out;
}

function computeEma(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const k = 2 / (Math.max(1, period) + 1);
  out[0] = values[0]!;
  for (let i = 1; i < n; i++) {
    out[i] = values[i]! * k + out[i - 1]! * (1 - k);
  }
  return out;
}

function computeHma(values: Float64Array, period: number): Float64Array {
  const p = Math.max(2, Math.round(period));
  const half = computeWma(values, Math.max(1, Math.floor(p / 2)));
  const full = computeWma(values, p);
  const diff = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    diff[i] = 2 * half[i]! - full[i]!;
  }
  return computeWma(diff, Math.max(1, Math.round(Math.sqrt(p))));
}

function computeKama(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const p = Math.max(2, Math.round(period));
  const fastSc = 2 / 3;
  const slowSc = 2 / 31;
  out[0] = values[0]!;
  for (let i = 1; i < n; i++) {
    if (i < p) {
      out[i] = values[i]!;
      continue;
    }
    const change = Math.abs(values[i]! - values[i - p]!);
    let volatility = 0;
    for (let j = i - p + 1; j <= i; j++) {
      volatility += Math.abs(values[j]! - values[j - 1]!);
    }
    const er = volatility > 1e-12 ? change / volatility : 0;
    const sc = Math.pow(er * (fastSc - slowSc) + slowSc, 2);
    out[i] = out[i - 1]! + sc * (values[i]! - out[i - 1]!);
  }
  return out;
}

function computeWilderRsi(closes: Float64Array, period: number): Float64Array {
  const n = closes.length;
  const out = new Float64Array(n).fill(50);
  const p = Math.max(2, Math.round(period));
  if (n <= p) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= p; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d >= 0) avgGain += d;
    else avgLoss += -d;
  }
  avgGain /= p;
  avgLoss /= p;
  out[p] =
    avgGain === 0 && avgLoss === 0
      ? 50
      : avgLoss === 0
      ? 100
      : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = p + 1; i < n; i++) {
    const d = closes[i]! - closes[i - 1]!;
    avgGain = (avgGain * (p - 1) + (d > 0 ? d : 0)) / p;
    avgLoss = (avgLoss * (p - 1) + (d < 0 ? -d : 0)) / p;
    out[i] =
      avgGain === 0 && avgLoss === 0
        ? 50
        : avgLoss === 0
        ? 100
        : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function computeAtr(bars: readonly GenomeClosedBar[], period: number): Float64Array {
  const n = bars.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const p = Math.max(2, Math.round(period));
  const tr = new Float64Array(n);
  tr[0] = Math.max(0, bars[0]!.high - bars[0]!.low);
  for (let i = 1; i < n; i++) {
    const b = bars[i]!;
    const prevClose = bars[i - 1]!.close;
    tr[i] = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  }
  let atr = 0;
  const initLen = Math.min(n, p);
  for (let i = 0; i < initLen; i++) atr += tr[i]!;
  atr /= initLen;
  for (let i = 0; i < initLen; i++) out[i] = atr;
  for (let i = p; i < n; i++) {
    atr = (atr * (p - 1) + tr[i]!) / p;
    out[i] = atr;
  }
  return out;
}

function computeDmiAdx(
  bars: readonly GenomeClosedBar[],
  period: number
): { diPlus: Float64Array; diMinus: Float64Array; adx: Float64Array } {
  const n = bars.length;
  const p = Math.max(2, Math.round(period));
  const diPlus = new Float64Array(n);
  const diMinus = new Float64Array(n);
  const adx = new Float64Array(n);
  if (n <= p) return { diPlus, diMinus, adx };

  const tr = new Float64Array(n);
  const dmP = new Float64Array(n);
  const dmM = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const c = bars[i]!;
    const prev = bars[i - 1]!;
    tr[i] = Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close));
    const up = c.high - prev.high;
    const dn = prev.low - c.low;
    dmP[i] = up > dn && up > 0 ? up : 0;
    dmM[i] = dn > up && dn > 0 ? dn : 0;
  }

  let sTr = 0;
  let sP = 0;
  let sM = 0;
  for (let i = 1; i <= p; i++) {
    sTr += tr[i]!;
    sP += dmP[i]!;
    sM += dmM[i]!;
  }
  const dx = new Float64Array(n);
  for (let i = p; i < n; i++) {
    if (i > p) {
      sTr = sTr - sTr / p + tr[i]!;
      sP = sP - sP / p + dmP[i]!;
      sM = sM - sM / p + dmM[i]!;
    }
    const plus = sTr > 1e-12 ? (100 * sP) / sTr : 0;
    const minus = sTr > 1e-12 ? (100 * sM) / sTr : 0;
    diPlus[i] = plus;
    diMinus[i] = minus;
    const denom = plus + minus;
    dx[i] = denom > 1e-12 ? (100 * Math.abs(plus - minus)) / denom : 0;
  }

  let adxVal = 0;
  const adxStart = Math.min(n - 1, p * 2 - 1);
  for (let i = p; i <= adxStart; i++) adxVal += dx[i]!;
  adxVal /= Math.max(1, adxStart - p + 1);
  if (adxStart < n) adx[adxStart] = adxVal;
  for (let i = adxStart + 1; i < n; i++) {
    adxVal = (adxVal * (p - 1) + dx[i]!) / p;
    adx[i] = adxVal;
  }
  return { diPlus, diMinus, adx };
}

function computeSupertrend(
  bars: readonly GenomeClosedBar[],
  period: number,
  mult: number
): { value: Float64Array; dir: Float64Array } {
  const n = bars.length;
  const atr = computeAtr(bars, period);
  const value = new Float64Array(n);
  const dir = new Float64Array(n).fill(1);
  if (n === 0) return { value, dir };

  const upperBand = new Float64Array(n);
  const lowerBand = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const hl2 = (bars[i]!.high + bars[i]!.low) / 2;
    const basicUpper = hl2 + mult * atr[i]!;
    const basicLower = hl2 - mult * atr[i]!;
    if (i === 0) {
      upperBand[i] = basicUpper;
      lowerBand[i] = basicLower;
      value[i] = basicLower;
      dir[i] = 1;
      continue;
    }
    const prevClose = bars[i - 1]!.close;
    upperBand[i] = basicUpper < upperBand[i - 1]! || prevClose > upperBand[i - 1]! ? basicUpper : upperBand[i - 1]!;
    lowerBand[i] = basicLower > lowerBand[i - 1]! || prevClose < lowerBand[i - 1]! ? basicLower : lowerBand[i - 1]!;

    const prevDir = dir[i - 1]!;
    const c = bars[i]!.close;
    if (prevDir === 1) {
      if (c < lowerBand[i]!) {
        dir[i] = -1;
        value[i] = upperBand[i]!;
      } else {
        dir[i] = 1;
        value[i] = lowerBand[i]!;
      }
    } else {
      if (c > upperBand[i]!) {
        dir[i] = 1;
        value[i] = lowerBand[i]!;
      } else {
        dir[i] = -1;
        value[i] = upperBand[i]!;
      }
    }
  }
  return { value, dir };
}

export class CausalIndicatorCache {
  private readonly cache = new Map<string, Float64Array>();
  private volPerBarCache: Float64Array | null = null;
  private hmmByBarCache: Map<number, CausalRegimeFilterPoint> | null = null;
  public readonly closes: Float64Array;
  public readonly opens: Float64Array;
  public readonly highs: Float64Array;
  public readonly lows: Float64Array;
  public readonly volumes: Float64Array;
  public readonly typicals: Float64Array;
  public readonly ohlc4s: Float64Array;
  public readonly timestamps: Float64Array;

  constructor(public readonly bars: readonly GenomeClosedBar[]) {
    const n = bars.length;
    this.closes = new Float64Array(n);
    this.opens = new Float64Array(n);
    this.highs = new Float64Array(n);
    this.lows = new Float64Array(n);
    this.volumes = new Float64Array(n);
    this.typicals = new Float64Array(n);
    this.ohlc4s = new Float64Array(n);
    this.timestamps = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const b = bars[i]!;
      this.closes[i] = b.close;
      this.opens[i] = b.open;
      this.highs[i] = b.high;
      this.lows[i] = b.low;
      this.volumes[i] = b.volume ?? 0;
      this.typicals[i] = (b.high + b.low + b.close) / 3;
      this.ohlc4s[i] = (b.open + b.high + b.low + b.close) / 4;
      this.timestamps[i] = b.ts_utc;
    }
  }

  public getCausalVolatilityPerBar(): Float64Array {
    if (this.volPerBarCache) return this.volPerBarCache;
    if (this.bars.length < 5) {
      this.volPerBarCache = new Float64Array(this.bars.length).fill(0.01);
      return this.volPerBarCache;
    }
    const volRes = computeCausalVolatilitySeries({
      bars: this.bars,
      assetClass: 'CRYPTO',
      barsPerDay: 24,
      window: 21,
      estimator: 'GARMAN_KLASS',
    });
    this.volPerBarCache = volRes.perBarVol;
    return this.volPerBarCache;
  }

  public getCausalHmmByBar(): Map<number, CausalRegimeFilterPoint> {
    if (this.hmmByBarCache) return this.hmmByBarCache;
    const map = new Map<number, CausalRegimeFilterPoint>();
    // Strictly prefix-invariant threshold: matches minTrainBars=48 so bars[0..t] produces
    // bit-for-bit identical HMM posteriors whether evaluated in full history or live prefix.
    if (this.bars.length > 48) {
      const perBarVol = this.getCausalVolatilityPerBar();
      const hmm = runExpandingWindowCausalHmm({
        closes: this.closes,
        ohlcPerBarVol: perBarVol,
        timestamps: this.timestamps,
        minTrainBars: 48,
        refitBlockBars: 24,
        temperatureTau: 1.5,
      });
      for (const pt of hmm.points) {
        map.set(pt.barIndex, pt);
      }
    }
    this.hmmByBarCache = map;
    return map;
  }

  public getSeries(spec: IndicatorExpr): Float64Array {
    const p = Math.max(2, Math.round(spec.period ?? 14));
    const f = Math.max(2, Math.round(spec.fastPeriod ?? 12));
    const s = Math.max(f + 1, Math.round(spec.slowPeriod ?? 26));
    const sig = Math.max(2, Math.round(spec.signalPeriod ?? 9));
    const m = Number((spec.mult ?? 2.0).toFixed(2));
    const key = `${spec.kind}:${p}:${f}:${s}:${sig}:${m}`;
    const existing = this.cache.get(key);
    if (existing) return existing;

    const n = this.bars.length;
    let series: Float64Array;

    switch (spec.kind) {
      case 'CLOSE':
        series = this.closes;
        break;
      case 'OPEN':
        series = this.opens;
        break;
      case 'HIGH':
        series = this.highs;
        break;
      case 'LOW':
        series = this.lows;
        break;
      case 'HLC3':
        series = this.typicals;
        break;
      case 'OHLC4':
        series = this.ohlc4s;
        break;
      case 'VOLUME':
        series = this.volumes;
        break;
      case 'RSI':
        series = computeWilderRsi(this.closes, p);
        break;
      case 'STOCH_RSI': {
        const rsi = computeWilderRsi(this.closes, p);
        series = new Float64Array(n).fill(50);
        for (let i = p; i < n; i++) {
          let lo = Infinity;
          let hi = -Infinity;
          for (let j = Math.max(0, i - p + 1); j <= i; j++) {
            const v = rsi[j]!;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
          series[i] = hi - lo > 1e-9 ? ((rsi[i]! - lo) / (hi - lo)) * 100 : 50;
        }
        break;
      }
      case 'STOCH_K': {
        series = new Float64Array(n).fill(50);
        for (let i = 0; i < n; i++) {
          let lo = Infinity;
          let hi = -Infinity;
          for (let j = Math.max(0, i - p + 1); j <= i; j++) {
            if (this.lows[j]! < lo) lo = this.lows[j]!;
            if (this.highs[j]! > hi) hi = this.highs[j]!;
          }
          series[i] = hi - lo > 1e-12 ? ((this.closes[i]! - lo) / (hi - lo)) * 100 : 50;
        }
        break;
      }
      case 'EMA':
        series = computeEma(this.closes, p);
        break;
      case 'SMA':
        series = computeSma(this.closes, p);
        break;
      case 'HMA':
        series = computeHma(this.closes, p);
        break;
      case 'KAMA':
        series = computeKama(this.closes, p);
        break;
      case 'BB_MID':
      case 'BB_UPPER':
      case 'BB_LOWER':
      case 'BB_PCT_B':
      case 'BB_WIDTH': {
        const mid = computeSma(this.closes, p);
        const upper = new Float64Array(n);
        const lower = new Float64Array(n);
        const pctB = new Float64Array(n).fill(0.5);
        const width = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const st = Math.max(0, i - p + 1);
          const len = i - st + 1;
          let varSum = 0;
          const mu = mid[i]!;
          for (let j = st; j <= i; j++) {
            const d = this.closes[j]! - mu;
            varSum += d * d;
          }
          const sd = Math.sqrt(varSum / len);
          upper[i] = mu + m * sd;
          lower[i] = mu - m * sd;
          const span = upper[i]! - lower[i]!;
          pctB[i] = span > 1e-12 ? (this.closes[i]! - lower[i]!) / span : 0.5;
          width[i] = mu > 1e-12 ? span / mu : 0;
        }
        this.cache.set(`BB_MID:${p}:${f}:${s}:${sig}:${m}`, mid);
        this.cache.set(`BB_UPPER:${p}:${f}:${s}:${sig}:${m}`, upper);
        this.cache.set(`BB_LOWER:${p}:${f}:${s}:${sig}:${m}`, lower);
        this.cache.set(`BB_PCT_B:${p}:${f}:${s}:${sig}:${m}`, pctB);
        this.cache.set(`BB_WIDTH:${p}:${f}:${s}:${sig}:${m}`, width);
        return this.cache.get(key)!;
      }
      case 'KC_UPPER':
      case 'KC_LOWER': {
        const ema = computeEma(this.closes, p);
        const atr = computeAtr(this.bars, p);
        const ku = new Float64Array(n);
        const kl = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          ku[i] = ema[i]! + m * atr[i]!;
          kl[i] = ema[i]! - m * atr[i]!;
        }
        this.cache.set(`KC_UPPER:${p}:${f}:${s}:${sig}:${m}`, ku);
        this.cache.set(`KC_LOWER:${p}:${f}:${s}:${sig}:${m}`, kl);
        return this.cache.get(key)!;
      }
      case 'BB_SQUEEZE': {
        const bbUp = this.getSeries({ type: 'INDICATOR', kind: 'BB_UPPER', period: p, mult: 2.0 });
        const bbLo = this.getSeries({ type: 'INDICATOR', kind: 'BB_LOWER', period: p, mult: 2.0 });
        const kcUp = this.getSeries({ type: 'INDICATOR', kind: 'KC_UPPER', period: p, mult: m });
        const kcLo = this.getSeries({ type: 'INDICATOR', kind: 'KC_LOWER', period: p, mult: m });
        series = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          series[i] = bbUp[i]! < kcUp[i]! && bbLo[i]! > kcLo[i]! ? 1 : 0;
        }
        break;
      }
      case 'SUPERTREND':
      case 'SUPERTREND_DIR': {
        const st = computeSupertrend(this.bars, p, m);
        this.cache.set(`SUPERTREND:${p}:${f}:${s}:${sig}:${m}`, st.value);
        this.cache.set(`SUPERTREND_DIR:${p}:${f}:${s}:${sig}:${m}`, st.dir);
        return this.cache.get(key)!;
      }
      case 'DONCHIAN_HIGH': {
        series = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          let hi = -Infinity;
          for (let j = Math.max(0, i - p + 1); j <= i; j++) {
            if (this.highs[j]! > hi) hi = this.highs[j]!;
          }
          series[i] = hi;
        }
        break;
      }
      case 'DONCHIAN_LOW': {
        series = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          let lo = Infinity;
          for (let j = Math.max(0, i - p + 1); j <= i; j++) {
            if (this.lows[j]! < lo) lo = this.lows[j]!;
          }
          series[i] = lo;
        }
        break;
      }
      case 'MACD_LINE':
      case 'MACD_SIGNAL':
      case 'MACD_HIST':
      case 'MACD_HIST_SLOPE': {
        const ef = computeEma(this.closes, f);
        const es = computeEma(this.closes, s);
        const line = new Float64Array(n);
        for (let i = 0; i < n; i++) line[i] = ef[i]! - es[i]!;
        const signal = computeEma(line, sig);
        const hist = new Float64Array(n);
        const slope = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          hist[i] = line[i]! - signal[i]!;
          slope[i] = i > 0 ? hist[i]! - hist[i - 1]! : 0;
        }
        this.cache.set(`MACD_LINE:${p}:${f}:${s}:${sig}:${m}`, line);
        this.cache.set(`MACD_SIGNAL:${p}:${f}:${s}:${sig}:${m}`, signal);
        this.cache.set(`MACD_HIST:${p}:${f}:${s}:${sig}:${m}`, hist);
        this.cache.set(`MACD_HIST_SLOPE:${p}:${f}:${s}:${sig}:${m}`, slope);
        return this.cache.get(key)!;
      }
      case 'ADX':
      case 'DI_PLUS':
      case 'DI_MINUS': {
        const dmi = computeDmiAdx(this.bars, p);
        this.cache.set(`ADX:${p}:${f}:${s}:${sig}:${m}`, dmi.adx);
        this.cache.set(`DI_PLUS:${p}:${f}:${s}:${sig}:${m}`, dmi.diPlus);
        this.cache.set(`DI_MINUS:${p}:${f}:${s}:${sig}:${m}`, dmi.diMinus);
        return this.cache.get(key)!;
      }
      case 'ATR':
        series = computeAtr(this.bars, p);
        break;
      case 'ATR_RATIO': {
        const af = computeAtr(this.bars, f);
        const as = computeAtr(this.bars, s);
        series = new Float64Array(n).fill(1);
        for (let i = 0; i < n; i++) {
          series[i] = as[i]! > 1e-12 ? af[i]! / as[i]! : 1;
        }
        break;
      }
      case 'ROC': {
        series = new Float64Array(n);
        for (let i = p; i < n; i++) {
          const prev = this.closes[i - p]!;
          series[i] = prev > 1e-12 ? ((this.closes[i]! - prev) / prev) * 100 : 0;
        }
        break;
      }
      case 'CCI': {
        const smaTp = computeSma(this.typicals, p);
        series = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const st = Math.max(0, i - p + 1);
          const len = i - st + 1;
          let md = 0;
          for (let j = st; j <= i; j++) md += Math.abs(this.typicals[j]! - smaTp[i]!);
          md /= len;
          series[i] = md > 1e-12 ? (this.typicals[i]! - smaTp[i]!) / (0.015 * md) : 0;
        }
        break;
      }
      case 'WILLR': {
        series = new Float64Array(n).fill(-50);
        for (let i = 0; i < n; i++) {
          let hi = -Infinity;
          let lo = Infinity;
          for (let j = Math.max(0, i - p + 1); j <= i; j++) {
            if (this.highs[j]! > hi) hi = this.highs[j]!;
            if (this.lows[j]! < lo) lo = this.lows[j]!;
          }
          series[i] = hi - lo > 1e-12 ? ((hi - this.closes[i]!) / (hi - lo)) * -100 : -50;
        }
        break;
      }
      case 'MFI': {
        series = new Float64Array(n).fill(50);
        const pos = new Float64Array(n);
        const neg = new Float64Array(n);
        for (let i = 1; i < n; i++) {
          const raw = this.typicals[i]! * this.volumes[i]!;
          if (this.typicals[i]! > this.typicals[i - 1]!) pos[i] = raw;
          else if (this.typicals[i]! < this.typicals[i - 1]!) neg[i] = raw;
        }
        for (let i = p; i < n; i++) {
          let pSum = 0;
          let nSum = 0;
          for (let j = i - p + 1; j <= i; j++) {
            pSum += pos[j]!;
            nSum += neg[j]!;
          }
          series[i] =
            pSum <= 1e-12 && nSum <= 1e-12
              ? 50
              : nSum <= 1e-12
              ? 100
              : 100 - 100 / (1 + pSum / nSum);
        }
        break;
      }
      case 'VWAP':
      case 'VWAP_ZSCORE': {
        const vwap = new Float64Array(n);
        const z = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          const st = Math.max(0, i - p + 1);
          let pv = 0;
          let vv = 0;
          for (let j = st; j <= i; j++) {
            pv += this.typicals[j]! * this.volumes[j]!;
            vv += this.volumes[j]!;
          }
          vwap[i] = vv > 1e-12 ? pv / vv : this.closes[i]!;
        }
        for (let i = 0; i < n; i++) {
          const st = Math.max(0, i - p + 1);
          const len = i - st + 1;
          let varSum = 0;
          for (let j = st; j <= i; j++) {
            const d = this.closes[j]! - vwap[j]!;
            varSum += d * d;
          }
          const sd = Math.sqrt(varSum / len);
          z[i] = sd > 1e-12 ? (this.closes[i]! - vwap[i]!) / sd : 0;
        }
        this.cache.set(`VWAP:${p}:${f}:${s}:${sig}:${m}`, vwap);
        this.cache.set(`VWAP_ZSCORE:${p}:${f}:${s}:${sig}:${m}`, z);
        return this.cache.get(key)!;
      }
      case 'VOL_RATIO': {
        const avgV = computeSma(this.volumes, p);
        series = new Float64Array(n).fill(1);
        for (let i = 0; i < n; i++) {
          series[i] = avgV[i]! > 1e-12 ? this.volumes[i]! / avgV[i]! : 1;
        }
        break;
      }
      case 'RETURN_ZSCORE': {
        const rets = new Float64Array(n);
        for (let i = 1; i < n; i++) {
          rets[i] = this.closes[i - 1]! > 0 ? Math.log(this.closes[i]! / this.closes[i - 1]!) : 0;
        }
        const mu = computeSma(rets, p);
        series = new Float64Array(n);
        for (let i = p; i < n; i++) {
          let vs = 0;
          for (let j = i - p + 1; j <= i; j++) {
            const d = rets[j]! - mu[i]!;
            vs += d * d;
          }
          const sd = Math.sqrt(vs / p);
          series[i] = sd > 1e-12 ? (rets[i]! - mu[i]!) / sd : 0;
        }
        break;
      }
      case 'OBV_SLOPE': {
        const obv = new Float64Array(n);
        for (let i = 1; i < n; i++) {
          if (this.closes[i]! > this.closes[i - 1]!) obv[i] = obv[i - 1]! + this.volumes[i]!;
          else if (this.closes[i]! < this.closes[i - 1]!) obv[i] = obv[i - 1]! - this.volumes[i]!;
          else obv[i] = obv[i - 1]!;
        }
        series = new Float64Array(n);
        for (let i = p; i < n; i++) {
          series[i] = obv[i]! - obv[i - p]!;
        }
        break;
      }
    }

    this.cache.set(key, series);
    return series;
  }
}

// ============================================================================
// Recursive AST Evaluator (Zero eval, Strictly Causal Index <= t)
// ============================================================================

function evalValueAt(expr: ValueExpr, t: number, cache: CausalIndicatorCache): number {
  if (expr.type === 'CONST') return expr.value;
  if (expr.type === 'INDICATOR') {
    const idx = t - (expr.offset ?? 0);
    if (idx < 0) return NaN;
    const s = cache.getSeries(expr);
    return s[idx] ?? NaN;
  }
  if (expr.type === 'UNARY') {
    const v = evalValueAt(expr.operand, t, cache);
    if (!Number.isFinite(v)) return NaN;
    return Math.abs(v);
  }
  const l = evalValueAt(expr.left, t, cache);
  const r = evalValueAt(expr.right, t, cache);
  if (!Number.isFinite(l) || !Number.isFinite(r)) return NaN;
  switch (expr.op) {
    case '+':
      return l + r;
    case '-':
      return l - r;
    case '*':
      return l * r;
    case '/':
      return Math.abs(r) > 1e-12 ? l / r : NaN;
  }
}

export function evalLogicAt(node: LogicNode, t: number, cache: CausalIndicatorCache): boolean {
  if (t < 0) return false;
  switch (node.type) {
    case 'COMPARE': {
      const l = evalValueAt(node.left, t, cache);
      const r = evalValueAt(node.right, t, cache);
      if (!Number.isFinite(l) || !Number.isFinite(r)) return false;
      if (node.op === '<') return l < r;
      if (node.op === '<=') return l <= r;
      if (node.op === '>') return l > r;
      if (node.op === '>=') return l >= r;
      if (node.op === '==') return Math.abs(l - r) <= 1e-6;
      return Math.abs(l - r) > 1e-6;
    }
    case 'CROSSOVER': {
      if (t < 1) return false;
      const lNow = evalValueAt(node.left, t, cache);
      const rNow = evalValueAt(node.right, t, cache);
      const lPrev = evalValueAt(node.left, t - 1, cache);
      const rPrev = evalValueAt(node.right, t - 1, cache);
      return Number.isFinite(lNow) && Number.isFinite(rNow) && Number.isFinite(lPrev) && Number.isFinite(rPrev) && lPrev <= rPrev && lNow > rNow;
    }
    case 'CROSSUNDER': {
      if (t < 1) return false;
      const lNow = evalValueAt(node.left, t, cache);
      const rNow = evalValueAt(node.right, t, cache);
      const lPrev = evalValueAt(node.left, t - 1, cache);
      const rPrev = evalValueAt(node.right, t - 1, cache);
      return Number.isFinite(lNow) && Number.isFinite(rNow) && Number.isFinite(lPrev) && Number.isFinite(rPrev) && lPrev >= rPrev && lNow < rNow;
    }
    case 'NOT':
      return !evalLogicAt(node.child, t, cache);
    case 'PERSISTED': {
      const k = Math.max(1, node.bars);
      if (t < k - 1) return false;
      for (let d = 0; d < k; d++) {
        if (!evalLogicAt(node.child, t - d, cache)) return false;
      }
      return true;
    }
    case 'AND':
      for (const ch of node.children) {
        if (!evalLogicAt(ch, t, cache)) return false;
      }
      return node.children.length > 0;
    case 'OR':
      for (const ch of node.children) {
        if (evalLogicAt(ch, t, cache)) return true;
      }
      return false;
    case 'AT_LEAST_K_OF_N': {
      let hits = 0;
      const needed = Number.isFinite(node.k) && node.k > 0 ? node.k : 1;
      for (const ch of node.children) {
        if (evalLogicAt(ch, t, cache)) {
          hits++;
          if (hits >= needed) return true;
        }
      }
      return false;
    }
    case 'WEIGHTED_SCORE': {
      let score = 0;
      for (const term of node.terms) {
        if (evalLogicAt(term.condition, t, cache)) {
          score += term.weight;
        }
      }
      return score >= node.threshold;
    }
  }
}

/**
 * Strictly causal continuous conviction score in [0, 1] for Platt probability calibration
 * and bet sizing (zero hardcoded 0.72 magic numbers).
 */
export function evalLogicConvictionAt(
  node: LogicNode,
  t: number,
  cache: CausalIndicatorCache
): number {
  if (t < 0) return 0;
  switch (node.type) {
    case 'COMPARE': {
      const l = evalValueAt(node.left, t, cache);
      const r = evalValueAt(node.right, t, cache);
      if (!Number.isFinite(l) || !Number.isFinite(r)) return 0;
      const matched = evalLogicAt(node, t, cache);
      if (!matched) return 0;
      const scale = Math.max(1e-6, Math.abs(r), Math.abs(l));
      const relMargin = Math.abs(l - r) / scale;
      return clamp(0.55 + Math.tanh(relMargin * 4) * 0.45, 0.5, 1.0);
    }
    case 'CROSSOVER':
    case 'CROSSUNDER':
      return evalLogicAt(node, t, cache) ? 0.85 : 0;
    case 'NOT':
      return evalLogicAt(node.child, t, cache) ? 0 : 0.75;
    case 'PERSISTED':
      return evalLogicAt(node, t, cache) ? 0.88 : 0;
    case 'AND': {
      if (node.children.length === 0) return 0;
      let sum = 0;
      for (const ch of node.children) {
        const c = evalLogicConvictionAt(ch, t, cache);
        if (c <= 0) return 0;
        sum += c;
      }
      return clamp(sum / node.children.length, 0, 1);
    }
    case 'OR': {
      let best = 0;
      for (const ch of node.children) {
        const c = evalLogicConvictionAt(ch, t, cache);
        if (c > best) best = c;
      }
      return best;
    }
    case 'AT_LEAST_K_OF_N': {
      if (node.children.length === 0) return 0;
      const needed = Number.isFinite(node.k) && node.k > 0 ? node.k : 1;
      let hits = 0;
      let sumC = 0;
      for (const ch of node.children) {
        const c = evalLogicConvictionAt(ch, t, cache);
        if (c > 0) {
          hits++;
          sumC += c;
        }
      }
      if (hits < needed) return 0;
      const voteRatio = hits / node.children.length;
      const meanHitConv = sumC / hits;
      return clamp(0.5 * voteRatio + 0.5 * meanHitConv, 0.5, 1.0);
    }
    case 'WEIGHTED_SCORE': {
      let totalW = 0;
      let matchedW = 0;
      for (const term of node.terms) {
        totalW += term.weight;
        if (evalLogicAt(term.condition, t, cache)) {
          matchedW += term.weight;
        }
      }
      if (matchedW < node.threshold || totalW <= 0) return 0;
      return clamp(matchedW / totalW, 0.5, 1.0);
    }
  }
}

// ============================================================================
// Causal Regime Classification, Higher-Timeframe Alignment & CUSUM Gating
// ============================================================================

export function classifyCausalRegimes(
  bars: readonly GenomeClosedBar[],
  cache: CausalIndicatorCache,
  trendEfficiencyThreshold = 0.42
): {
  regimes: RegimeLabel[];
  atrBps: Float64Array;
  hmmExposureMult: Float64Array;
  hmmPCalm: Float64Array;
  hmmPChop: Float64Array;
  hmmPStress: Float64Array;
  hmmActive: boolean;
} {
  const n = bars.length;
  const atr14 = cache.getSeries({ type: 'INDICATOR', kind: 'ATR', period: 14 });
  const hmmByBar = cache.getCausalHmmByBar();
  const hmmActive = hmmByBar.size > 0;
  const atrBps = new Float64Array(n);
  const hmmExposureMult = new Float64Array(n).fill(1.0);
  const hmmPCalm = new Float64Array(n).fill(0.4);
  const hmmPChop = new Float64Array(n).fill(0.45);
  const hmmPStress = new Float64Array(n).fill(0.15);
  const regimes: RegimeLabel[] = new Array(n).fill('LOW_VOL_RANGE');

  for (let i = 0; i < n; i++) {
    const close = bars[i]!.close;
    const bps = close > 0 ? (atr14[i]! / close) * 10_000 : 0;
    atrBps[i] = bps;

    const wStart = Math.max(0, i - 59);
    let atrSum = 0;
    for (let j = wStart; j <= i; j++) atrSum += atrBps[j]!;
    const meanBps = atrSum / (i - wStart + 1);

    const effLen = Math.min(i, 14);
    let er = 0;
    if (effLen >= 4) {
      const netMove = Math.abs(bars[i]!.close - bars[i - effLen]!.close);
      let path = 0;
      for (let j = i - effLen + 1; j <= i; j++) {
        path += Math.abs(bars[j]!.close - bars[j - 1]!.close);
      }
      er = path > 1e-12 ? netMove / path : 0;
    }

    const hmmPt = hmmByBar.get(i);
    if (hmmPt) {
      hmmExposureMult[i] = hmmPt.exposureMultiplier;
      hmmPCalm[i] = hmmPt.pCalm;
      hmmPChop[i] = hmmPt.pChop;
      hmmPStress[i] = hmmPt.pStress;
    }

    const isHmmStress = hmmPt ? hmmPt.pStress >= 0.55 || hmmPt.dominantRegime === 'HIGH_VOL_STRESS' : false;
    const isAtrStress = bps > Math.max(120, meanBps * 1.65);

    if (isHmmStress || isAtrStress) {
      regimes[i] = 'HIGH_VOL_STRESS';
    } else if (er >= trendEfficiencyThreshold) {
      regimes[i] = 'TREND_EXPANSION';
    } else {
      regimes[i] = 'LOW_VOL_RANGE';
    }
  }
  return { regimes, atrBps, hmmExposureMult, hmmPCalm, hmmPChop, hmmPStress, hmmActive };
}

/**
 * Strictly causal higher-timeframe alignment + HTF ATR expansion ratio:
 * Aggregates closed LTF bars into closed HTF buckets and ONLY exposes HTF bar B
 * at LTF index t once B.closeTimeMs <= LTF[t].closeTimeMs (ZERO look-ahead!).
 */
function computeCausalHtfContext(
  bars: readonly GenomeClosedBar[],
  barIntervalMs: number,
  htf: '1h' | '4h',
  emaFast: number,
  emaSlow: number
): { dir: Int8Array; atrRatio: Float64Array } {
  const n = bars.length;
  const dir = new Int8Array(n); // +1 bullish, -1 bearish, 0 neutral/warmup
  const atrRatio = new Float64Array(n).fill(1.0);
  const htfMs = htf === '4h' ? 14_400_000 : 3_600_000;
  if (n === 0 || htfMs <= barIntervalMs) return { dir, atrRatio };

  interface HtfBar {
    ts_utc: number;
    bucketStart: number;
    closeTimeMs: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }
  const htfBars: HtfBar[] = [];
  for (let i = 0; i < n; i++) {
    const b = bars[i]!;
    const bucket = Math.floor(b.ts_utc / htfMs) * htfMs;
    const bCloseTs = b.closeTimeMs ?? b.ts_utc + barIntervalMs;
    const last = htfBars[htfBars.length - 1];
    if (!last || last.bucketStart !== bucket) {
      htfBars.push({
        ts_utc: bucket,
        bucketStart: bucket,
        closeTimeMs: bucket + htfMs,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume ?? 0,
      });
    } else if (bCloseTs <= last.closeTimeMs) {
      if (b.high > last.high) last.high = b.high;
      if (b.low < last.low) last.low = b.low;
      last.close = b.close;
      last.volume += b.volume ?? 0;
    }
  }

  const htfCloses = new Float64Array(htfBars.map((b) => b.close));
  const ef = computeEma(htfCloses, emaFast);
  const es = computeEma(htfCloses, emaSlow);
  const htfAtrFast = computeAtr(htfBars, 7);
  const htfAtrSlow = computeAtr(htfBars, 28);

  let hIdx = -1;
  for (let i = 0; i < n; i++) {
    const ltfCloseTs = bars[i]!.closeTimeMs ?? bars[i]!.ts_utc + barIntervalMs;
    while (hIdx + 1 < htfBars.length && htfBars[hIdx + 1]!.closeTimeMs <= ltfCloseTs) {
      hIdx++;
    }
    if (hIdx >= 2) {
      dir[i] = ef[hIdx]! >= es[hIdx]! ? 1 : -1;
      const slowA = htfAtrSlow[hIdx] ?? 0;
      const fastA = htfAtrFast[hIdx] ?? 0;
      atrRatio[i] = slowA > 1e-12 ? fastA / slowA : 1.0;
    }
  }
  return { dir, atrRatio };
}

/**
 * Canonical Symmetric CUSUM filter delegating to labeling.ts so Genome v2 enforces
 * the exact same two-sided reset convergence invariant as the Tier 3B/3C pipeline.
 */
function computeCausalCusumTriggers(
  cache: CausalIndicatorCache,
  kCusum: number
): Uint8Array {
  const n = cache.bars.length;
  const flags = new Uint8Array(n);
  if (kCusum <= 0) {
    flags.fill(1);
    return flags;
  }
  const sigmaCausal = cache.getCausalVolatilityPerBar();
  const events = runSymmetricCusumFilter({
    closes: cache.closes,
    timestamps: cache.timestamps,
    sigmaCausal,
    kCusum,
  });
  for (const ev of events) {
    if (ev.barIndex >= 0 && ev.barIndex < n) {
      flags[ev.barIndex] = 1;
    }
  }
  return flags;
}

export function getTimeframeMs(timeframe: string): number {
  const tf = timeframe.toLowerCase().trim();
  if (tf === '4h' || tf.includes('4 hour') || tf === '240m') return 14_400_000;
  if (tf === '2h' || tf.includes('2 hour') || tf === '120m') return 7_200_000;
  if (tf === '1h' || tf.includes('1 hour') || tf === '60m') return 3_600_000;
  if (tf === '30m' || tf.includes('30 min')) return 1_800_000;
  return 900_000;
}

export function filterStrictlyClosedBars(
  bars: readonly GenomeClosedBar[],
  barIntervalMs: number,
  nowUtcMs: number
): { closedBars: GenomeClosedBar[]; droppedOpenBars: number } {
  const byTs = new Map<number, GenomeClosedBar>();
  let droppedOpenBars = 0;
  for (const b of bars) {
    const closeTs = b.closeTimeMs ?? b.ts_utc + barIntervalMs;
    if (closeTs <= nowUtcMs) {
      byTs.set(b.ts_utc, b);
    } else {
      droppedOpenBars++;
    }
  }
  const closedBars = Array.from(byTs.values()).sort((a, b) => a.ts_utc - b.ts_utc);
  return { closedBars, droppedOpenBars };
}

// ============================================================================
// Canonical Closed-Bar Triple-Barrier Backtest Evaluator
// ============================================================================

export function evaluateGenomeV2OnClosedBars(params: {
  symbol: string;
  genome: HermesGenomeV2;
  bars: readonly GenomeClosedBar[];
  barIntervalMs?: number;
  nowUtcMs?: number;
  costSchedule: GenomeExecutionCostSchedule;
  startIndex?: number;
  endIndexExclusive?: number;
  existingCache?: CausalIndicatorCache;
}): GenomeV2EvalResult {
  const intervalMs = params.barIntervalMs ?? getTimeframeMs(params.genome.timeframe);
  const nowUtcMs = params.nowUtcMs ?? Number.MAX_SAFE_INTEGER;
  const { closedBars, droppedOpenBars } =
    params.existingCache && params.nowUtcMs === undefined
      ? { closedBars: params.existingCache.bars as GenomeClosedBar[], droppedOpenBars: 0 }
      : filterStrictlyClosedBars(params.bars, intervalMs, nowUtcMs);

  const n = closedBars.length;
  const barNetReturns = new Float64Array(n);
  if (n < 40) {
    return {
      symbol: params.symbol,
      closedBarsEvaluated: n,
      droppedOpenBars,
      trades: [],
      barNetReturns,
      tradeNetReturns: [],
      totalTrades: 0,
      netWins: 0,
      winRate: 0,
      profitFactor: 0,
      meanNetReturnBps: 0,
      annualizedSharpe: 0,
      loAdjustedSharpe: 0,
      maxDrawdown: 0,
      cvar95Bps: 0,
      avgHoldBars: 0,
      dominantRegime: 'LOW_VOL_RANGE',
      byRegime: [],
    };
  }

  const cache =
    params.existingCache && params.existingCache.bars.length === n
      ? params.existingCache
      : new CausalIndicatorCache(closedBars);

  const atr14 = cache.getSeries({ type: 'INDICATOR', kind: 'ATR', period: 14 });
  const { regimes, atrBps, hmmExposureMult } = classifyCausalRegimes(
    closedBars,
    cache,
    params.genome.regime.trendEfficiencyThreshold
  );
  const htfCtx = params.genome.mtfContext.enabled
    ? computeCausalHtfContext(
        closedBars,
        intervalMs,
        params.genome.mtfContext.higherTimeframe,
        params.genome.mtfContext.emaFast,
        params.genome.mtfContext.emaSlow
      )
    : null;
  const cusumFlags = computeCausalCusumTriggers(cache, params.genome.execution.kCusum);

  const feePerSide =
    params.genome.execution.preferredOrderType === 'MAKER'
      ? params.costSchedule.makerFeeBpsPerSide
      : params.costSchedule.takerFeeBpsPerSide;
  const baseRoundTripCostBps =
    feePerSide * 2 +
    params.costSchedule.spreadBps +
    params.costSchedule.slippageBpsPerSide * 2;
  const fundingRateBps8h = params.costSchedule.fundingRateBps8h ?? 0;

  const warmup = 35;
  const start = Math.max(warmup, params.startIndex ?? warmup);
  const end = Math.min(n - 2, params.endIndexExclusive ?? n - 1);
  const { exitRisk, regime: regimeGene, mtfContext, execution } = params.genome;

  const trades: GenomeV2Trade[] = [];
  const settledConvictions: number[] = [];
  const settledLabels: Array<0 | 1> = [];
  const entriesByDay = new Map<number, number>();
  let nextAllowedBarIdx = start;

  for (let t = start; t < end; t++) {
    if (t < nextAllowedBarIdx) continue;
    if (cusumFlags[t] === 0) continue;

    // Regime Router check
    const curRegime = regimes[t]!;
    if (regimeGene.enabled) {
      if (curRegime === 'LOW_VOL_RANGE' && !regimeGene.allowLowVolRange) continue;
      if (curRegime === 'TREND_EXPANSION' && !regimeGene.allowTrendExpansion) continue;
      if (curRegime === 'HIGH_VOL_STRESS' && !regimeGene.allowHighVolStress) continue;
      const curAtrBps = atrBps[t]!;
      if (curAtrBps < regimeGene.minVolatilityBps || curAtrBps > regimeGene.maxVolatilityBps) {
        continue;
      }
    }

    const longMatch = evalLogicAt(params.genome.logic.longTree, t, cache);
    const shortMatch = evalLogicAt(params.genome.logic.shortTree, t, cache);
    if (longMatch === shortMatch) continue; // Ambiguous or neither matched

    const side: 'BUY' | 'SELL' = longMatch ? 'BUY' : 'SELL';

    // Strictly causal MTF trend alignment & maxHtfAtrRatio gate
    if (mtfContext.enabled && htfCtx) {
      if (mtfContext.requireTrendAlignment) {
        const dir = htfCtx.dir[t]!;
        if (side === 'BUY' && dir < 0) continue;
        if (side === 'SELL' && dir > 0) continue;
      }
      if (htfCtx.atrRatio[t]! > mtfContext.maxHtfAtrRatio) {
        continue;
      }
    }

    // Daily entry cap
    const dayBucket = Math.floor(closedBars[t]!.ts_utc / 86_400_000);
    const dayCount = entriesByDay.get(dayBucket) ?? 0;
    if (dayCount >= execution.maxEntriesPerDay) continue;

    // Strictly causal conviction & out-of-fold Platt probability calibration
    const rawConviction = evalLogicConvictionAt(
      side === 'BUY' ? params.genome.logic.longTree : params.genome.logic.shortTree,
      t,
      cache
    );
    let calibratedProb = clamp(0.5 + (rawConviction - 0.5) * 0.45, 0.5, 0.8);
    if (settledConvictions.length >= 8) {
      const calModel = fitSafeCalibrator({
        rawScoresOrProbs: settledConvictions,
        labels: settledLabels,
        preferredMethod: 'PLATT',
        inputsAreProbabilities: false,
      });
      calibratedProb = applyCalibrator(calModel, rawConviction);
    }

    // Bet sizing driven by execution.betSizingExponent + HMM exposure multiplier
    const edgeSignal = clamp(0.35 + Math.max(0, calibratedProb - 0.45) * 1.4, 0.25, 1.2);
    const hmmMult = hmmExposureMult[t] ?? 1.0;
    const positionScale = Number(
      clamp(Math.pow(edgeSignal, execution.betSizingExponent) * hmmMult, 0.25, 1.5).toFixed(4)
    );

    // Strictly causal entry on NEXT closed bar open (bars[t + 1].open)
    const entryIdx = t + 1;
    const entryBar = closedBars[entryIdx]!;
    const entryPrice = entryBar.open;
    const entryAtr = Math.max(entryPrice * 0.0005, atr14[t]!);
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

    const ptDist = entryAtr * exitRisk.ptAtrMult;
    const slDist = entryAtr * exitRisk.slAtrMult;
    const ptPrice = side === 'BUY' ? entryPrice + ptDist : entryPrice - ptDist;
    let activeSlPrice = side === 'BUY' ? entryPrice - slDist : entryPrice + slDist;
    const initialSlPrice = activeSlPrice;
    let trailEngaged = false;
    let breakevenEngaged = false;

    const maxExitIdx = Math.min(n - 1, entryIdx + exitRisk.verticalHorizonBars - 1);
    let exitIdx = maxExitIdx;
    let exitPrice = closedBars[maxExitIdx]!.close;
    let exitReason: GenomeV2Trade['exitReason'] = 'VERTICAL_TIMEOUT';

    for (let j = entryIdx; j <= maxExitIdx; j++) {
      const b = closedBars[j]!;
      const hitPt = side === 'BUY' ? b.high >= ptPrice : b.low <= ptPrice;
      const hitSl = side === 'BUY' ? b.low <= activeSlPrice : b.high >= activeSlPrice;

      if (hitPt && hitSl) {
        exitIdx = j;
        exitPrice = activeSlPrice;
        exitReason = 'TIE_STOP_LOSS';
        break;
      }
      if (hitSl) {
        exitIdx = j;
        exitPrice = activeSlPrice;
        exitReason = trailEngaged
          ? 'TRAILING_STOP'
          : breakevenEngaged
          ? 'BREAKEVEN_STOP'
          : 'STOP_LOSS';
        break;
      }
      if (hitPt) {
        exitIdx = j;
        exitPrice = ptPrice;
        exitReason = 'PROFIT_TAKE';
        break;
      }

      // Strictly causal post-bar stop ratchets (applied ONLY to subsequent bars j + 1)
      if (slDist > 0) {
        const favExcursion = side === 'BUY' ? b.high - entryPrice : entryPrice - b.low;
        const rMultiple = favExcursion / slDist;
        if (exitRisk.breakevenR > 0 && rMultiple >= exitRisk.breakevenR) {
          const bePrice = entryPrice;
          if (side === 'BUY' && bePrice > activeSlPrice) {
            activeSlPrice = bePrice;
            breakevenEngaged = true;
          } else if (side === 'SELL' && bePrice < activeSlPrice) {
            activeSlPrice = bePrice;
            breakevenEngaged = true;
          }
        }
        if (exitRisk.trailingActivateR > 0 && rMultiple >= exitRisk.trailingActivateR) {
          const trailDist = Math.max(entryPrice * 0.0005, atr14[j]!) * exitRisk.trailingAtrMult;
          const candidateTrail = side === 'BUY' ? b.high - trailDist : b.low + trailDist;
          if (side === 'BUY' && candidateTrail > activeSlPrice) {
            activeSlPrice = candidateTrail;
            trailEngaged = true;
          } else if (side === 'SELL' && candidateTrail < activeSlPrice) {
            activeSlPrice = candidateTrail;
            trailEngaged = true;
          }
        }
      }
    }

    const holdBars = Math.max(1, exitIdx - entryIdx + 1);
    const holdingHours = (holdBars * intervalMs) / 3_600_000;
    const signedFundingBps =
      (side === 'BUY' ? 1 : -1) * fundingRateBps8h * (holdingHours / 8);

    const grossReturnBps =
      side === 'BUY'
        ? ((exitPrice - entryPrice) / entryPrice) * 10_000
        : ((entryPrice - exitPrice) / entryPrice) * 10_000;

    const totalCostBps = baseRoundTripCostBps + signedFundingBps;
    const rawNetReturnBps = grossReturnBps - totalCostBps;
    const netReturnBps = rawNetReturnBps * positionScale;

    // Strictly causal bar-by-bar Mark-to-Market returns (zero retroactive exit smearing!)
    const dirSign = side === 'BUY' ? 1 : -1;
    const halfBaseCostFrac = (baseRoundTripCostBps * 0.5) / 10_000;
    const fundingFrac = signedFundingBps / 10_000;
    for (let j = entryIdx; j <= exitIdx; j++) {
      const startP = j === entryIdx ? entryPrice : closedBars[j - 1]!.close;
      const endP = j === exitIdx ? exitPrice : closedBars[j]!.close;
      const barGross = startP > 0 ? dirSign * ((endP - startP) / startP) : 0;
      let barCost = 0;
      if (j === entryIdx) barCost += halfBaseCostFrac;
      if (j === exitIdx) barCost += halfBaseCostFrac + fundingFrac;
      barNetReturns[j] = (barNetReturns[j] ?? 0) + (barGross - barCost) * positionScale;
    }

    trades.push({
      symbol: params.symbol,
      signalBarIndex: t,
      entryBarIndex: entryIdx,
      exitBarIndex: exitIdx,
      entryTsUtc: entryBar.ts_utc,
      exitTsUtc: closedBars[exitIdx]!.ts_utc,
      side,
      entryPrice,
      exitPrice,
      ptPrice,
      slPrice: initialSlPrice,
      exitReason,
      holdBars,
      grossReturnBps: Number(grossReturnBps.toFixed(4)),
      totalCostBps: Number(totalCostBps.toFixed(4)),
      fundingBps: Number(signedFundingBps.toFixed(4)),
      netReturnBps: Number(netReturnBps.toFixed(4)),
      netWin: netReturnBps > 0,
      entryRegime: curRegime,
      positionScale,
      calibratedProb: Number(calibratedProb.toFixed(4)),
    });

    // Trade is strictly settled before nextAllowedBarIdx = exitIdx + 1 + cooldownBars
    settledConvictions.push(rawConviction);
    settledLabels.push(rawNetReturnBps > 0 ? 1 : 0);

    entriesByDay.set(dayBucket, dayCount + 1);
    nextAllowedBarIdx = exitIdx + 1 + exitRisk.cooldownBars;
  }

  // Summary metrics
  const totalTrades = trades.length;
  const tradeNetReturns = trades.map((tr) => tr.netReturnBps / 10_000);
  const netWins = trades.filter((tr) => tr.netWin).length;
  const winRate = totalTrades > 0 ? netWins / totalTrades : 0;

  let grossProf = 0;
  let grossLoss = 0;
  let equity = 1.0;
  let peak = 1.0;
  let maxDrawdown = 0;
  let holdSum = 0;

  for (const tr of trades) {
    if (tr.netReturnBps > 0) grossProf += tr.netReturnBps;
    else if (tr.netReturnBps < 0) grossLoss += -tr.netReturnBps;
    equity *= 1 + tr.netReturnBps / 10_000;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? (peak - equity) / peak : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    holdSum += tr.holdBars;
  }

  const profitFactor =
    totalTrades === 0 ? 0 : grossLoss <= 1e-9 ? (grossProf > 0 ? 10 : 0) : Math.min(10, grossProf / grossLoss);
  const meanNetReturnBps =
    totalTrades > 0 ? trades.reduce((acc, tr) => acc + tr.netReturnBps, 0) / totalTrades : 0;

  // 95% Tail CVaR (mean of worst 5% trade returns in bps, reported as positive loss magnitude)
  let cvar95Bps = 0;
  if (totalTrades >= 2) {
    const sortedBps = trades.map((tr) => tr.netReturnBps).sort((a, b) => a - b);
    const tailCount = Math.max(1, Math.ceil(sortedBps.length * 0.05));
    const tailAvg = sortedBps.slice(0, tailCount).reduce((a, b) => a + b, 0) / tailCount;
    cvar95Bps = Math.max(0, -tailAvg);
  }

  const elapsedMs = Math.max(intervalMs, closedBars[n - 1]!.ts_utc - closedBars[0]!.ts_utc);
  const elapsedYears = elapsedMs / (365.25 * 86_400_000);
  const tradesPerYear = elapsedYears > 0 && totalTrades > 0 ? Math.max(12, Math.min(4000, totalTrades / elapsedYears)) : 252;

  const loRes = computeLoAdjustedSharpe(tradeNetReturns, tradesPerYear);
  const annualizedSharpe = Number.isFinite(loRes.standardAnnualizedSr) ? loRes.standardAnnualizedSr : 0;
  const loAdjustedSharpe = Number.isFinite(loRes.loAdjustedAnnualizedSr) ? loRes.loAdjustedAnnualizedSr : 0;

  // Regime breakdown
  const regimeMap = new Map<RegimeLabel, GenomeV2Trade[]>();
  for (const tr of trades) {
    const list = regimeMap.get(tr.entryRegime);
    if (list) list.push(tr);
    else regimeMap.set(tr.entryRegime, [tr]);
  }
  const byRegime: GenomeV2RegimeStats[] = (['LOW_VOL_RANGE', 'TREND_EXPANSION', 'HIGH_VOL_STRESS'] as RegimeLabel[])
    .map((r) => {
      const list = regimeMap.get(r) ?? [];
      if (list.length === 0) return { regime: r, trades: 0, winRate: 0, meanNetReturnBps: 0 };
      const wins = list.filter((x) => x.netWin).length;
      const mean = list.reduce((a, x) => a + x.netReturnBps, 0) / list.length;
      return {
        regime: r,
        trades: list.length,
        winRate: Number((wins / list.length).toFixed(4)),
        meanNetReturnBps: Number(mean.toFixed(4)),
      };
    });

  let dominantRegime: RegimeLabel = 'LOW_VOL_RANGE';
  let maxRegCount = -1;
  for (const rs of byRegime) {
    if (rs.trades > maxRegCount) {
      maxRegCount = rs.trades;
      dominantRegime = rs.regime;
    }
  }

  return {
    symbol: params.symbol,
    closedBarsEvaluated: n,
    droppedOpenBars,
    trades,
    barNetReturns,
    tradeNetReturns,
    totalTrades,
    netWins,
    winRate: Number(winRate.toFixed(4)),
    profitFactor: Number(profitFactor.toFixed(4)),
    meanNetReturnBps: Number(meanNetReturnBps.toFixed(4)),
    annualizedSharpe: Number(annualizedSharpe.toFixed(4)),
    loAdjustedSharpe: Number(loAdjustedSharpe.toFixed(4)),
    maxDrawdown: Number(maxDrawdown.toFixed(4)),
    cvar95Bps: Number(cvar95Bps.toFixed(2)),
    avgHoldBars: totalTrades > 0 ? Number((holdSum / totalTrades).toFixed(2)) : 0,
    dominantRegime,
    byRegime,
  };
}

// ============================================================================
// Single Canonical Live Signal Evaluator (100% Bit-for-Bit Parity With Backtest)
// ============================================================================

export function evaluateGenomeV2LiveSignal(params: {
  symbol: string;
  genome: HermesGenomeV2;
  bars: readonly GenomeClosedBar[];
  barIntervalMs?: number;
  nowUtcMs: number;
  costSchedule?: GenomeExecutionCostSchedule;
}): GenomeV2LiveSignalResult {
  const intervalMs = params.barIntervalMs ?? getTimeframeMs(params.genome.timeframe);
  const { closedBars, droppedOpenBars } = filterStrictlyClosedBars(params.bars, intervalMs, params.nowUtcMs);
  const n = closedBars.length;
  if (n < 35) {
    return {
      symbol: params.symbol,
      closedBarsEvaluated: n,
      droppedOpenBars,
      lastClosedBarTsUtc: n > 0 ? closedBars[n - 1]!.ts_utc : null,
      lastClosedPrice: n > 0 ? closedBars[n - 1]!.close : null,
      side: 'NONE',
      confidence: 0,
      calibratedProb: 0.5,
      rawConviction: 0,
      suggestedPositionScale: 0,
      longMatched: false,
      shortMatched: false,
      regime: 'LOW_VOL_RANGE',
      regimeAllowed: false,
      mtfAligned: false,
      htfAtrRatio: null,
      cusumTriggered: false,
      atr14: 0,
      suggestedPtPrice: null,
      suggestedSlPrice: null,
      verticalHorizonBars: params.genome.exitRisk.verticalHorizonBars,
      hmmRegime: { active: false, pCalm: 0.4, pChop: 0.45, pStress: 0.15, exposureMultiplier: 1 },
      diagnostics: { rsi14: 50, bbPctB: 0.5, adx14: 0, atrBps: 0, volRatio: 1, vwapZ: 0 },
    };
  }

  const cache = new CausalIndicatorCache(closedBars);
  const t = n - 1;
  const lastBar = closedBars[t]!;
  const atr14Series = cache.getSeries({ type: 'INDICATOR', kind: 'ATR', period: 14 });
  const rsi14Series = cache.getSeries({ type: 'INDICATOR', kind: 'RSI', period: 14 });
  const bbPctBSeries = cache.getSeries({ type: 'INDICATOR', kind: 'BB_PCT_B', period: 20, mult: 2.0 });
  const adx14Series = cache.getSeries({ type: 'INDICATOR', kind: 'ADX', period: 14 });
  const volRatioSeries = cache.getSeries({ type: 'INDICATOR', kind: 'VOL_RATIO', period: 20 });
  const vwapZSeries = cache.getSeries({ type: 'INDICATOR', kind: 'VWAP_ZSCORE', period: 24 });

  const { regimes, atrBps, hmmExposureMult, hmmPCalm, hmmPChop, hmmPStress, hmmActive } =
    classifyCausalRegimes(closedBars, cache, params.genome.regime.trendEfficiencyThreshold);
  const curRegime = regimes[t]!;
  const curAtrBps = atrBps[t]!;
  const regimeGene = params.genome.regime;

  let regimeAllowed = true;
  if (regimeGene.enabled) {
    if (curRegime === 'LOW_VOL_RANGE' && !regimeGene.allowLowVolRange) regimeAllowed = false;
    if (curRegime === 'TREND_EXPANSION' && !regimeGene.allowTrendExpansion) regimeAllowed = false;
    if (curRegime === 'HIGH_VOL_STRESS' && !regimeGene.allowHighVolStress) regimeAllowed = false;
    if (curAtrBps < regimeGene.minVolatilityBps || curAtrBps > regimeGene.maxVolatilityBps) {
      regimeAllowed = false;
    }
  }

  const cusumFlags = computeCausalCusumTriggers(cache, params.genome.execution.kCusum);
  const cusumTriggered = cusumFlags[t] === 1;

  const longMatched = evalLogicAt(params.genome.logic.longTree, t, cache);
  const shortMatched = evalLogicAt(params.genome.logic.shortTree, t, cache);

  let rawSide: 'BUY' | 'SELL' | 'NONE' = 'NONE';
  if (longMatched && !shortMatched) rawSide = 'BUY';
  else if (shortMatched && !longMatched) rawSide = 'SELL';

  let mtfAligned = true;
  let htfAtrRatioVal: number | null = null;
  if (params.genome.mtfContext.enabled && rawSide !== 'NONE') {
    const htfCtx = computeCausalHtfContext(
      closedBars,
      intervalMs,
      params.genome.mtfContext.higherTimeframe,
      params.genome.mtfContext.emaFast,
      params.genome.mtfContext.emaSlow
    );
    const rawHtfAtrRatio = htfCtx.atrRatio[t] ?? 1.0;
    htfAtrRatioVal = Number(rawHtfAtrRatio.toFixed(4));
    if (params.genome.mtfContext.requireTrendAlignment) {
      const dir = htfCtx.dir[t]!;
      if (rawSide === 'BUY' && dir < 0) mtfAligned = false;
      if (rawSide === 'SELL' && dir > 0) mtfAligned = false;
    }
    if (rawHtfAtrRatio > params.genome.mtfContext.maxHtfAtrRatio) {
      mtfAligned = false;
    }
  }

  const finalSide: 'BUY' | 'SELL' | 'NONE' =
    regimeAllowed && mtfAligned && cusumTriggered ? rawSide : 'NONE';

  // Strictly causal conviction & historical Platt probability calibration over bars < t
  let rawConviction = 0;
  let calibratedProb = 0.5;
  let suggestedPositionScale = 0;
  if (finalSide !== 'NONE') {
    rawConviction = evalLogicConvictionAt(
      finalSide === 'BUY' ? params.genome.logic.longTree : params.genome.logic.shortTree,
      t,
      cache
    );
    calibratedProb = clamp(0.5 + (rawConviction - 0.5) * 0.45, 0.5, 0.8);

    // Calibrate causally on settled historical trades strictly before bar t
    if (n >= 65) {
      const histEval = evaluateGenomeV2OnClosedBars({
        symbol: params.symbol,
        genome: params.genome,
        bars: closedBars,
        existingCache: cache,
        barIntervalMs: intervalMs,
        endIndexExclusive: t - 1,
        costSchedule: params.costSchedule ?? {
          makerFeeBpsPerSide: 2,
          takerFeeBpsPerSide: 4,
          spreadBps: 2,
          slippageBpsPerSide: 1.5,
          fundingRateBps8h: 0,
          costScheduleVerified: false,
        },
      });
      const settled = histEval.trades.filter((tr) => tr.exitBarIndex < t);
      if (settled.length >= 8) {
        const scores = settled.map((tr) =>
          evalLogicConvictionAt(
            tr.side === 'BUY' ? params.genome.logic.longTree : params.genome.logic.shortTree,
            tr.signalBarIndex,
            cache
          )
        );
        const labels = settled.map((tr) => (tr.netWin ? 1 : 0) as 0 | 1);
        const calModel = fitSafeCalibrator({
          rawScoresOrProbs: scores,
          labels,
          preferredMethod: 'PLATT',
          inputsAreProbabilities: false,
        });
        calibratedProb = applyCalibrator(calModel, rawConviction);
      }
    }

    const edgeSignal = clamp(0.35 + Math.max(0, calibratedProb - 0.45) * 1.4, 0.25, 1.2);
    const hmmMult = hmmExposureMult[t] ?? 1.0;
    suggestedPositionScale = Number(
      clamp(Math.pow(edgeSignal, params.genome.execution.betSizingExponent) * hmmMult, 0.25, 1.5).toFixed(4)
    );
  }

  const curAtr = Math.max(lastBar.close * 0.0005, atr14Series[t]!);
  const suggestedPtPrice =
    finalSide === 'BUY'
      ? Number((lastBar.close + curAtr * params.genome.exitRisk.ptAtrMult).toFixed(4))
      : finalSide === 'SELL'
      ? Number((lastBar.close - curAtr * params.genome.exitRisk.ptAtrMult).toFixed(4))
      : null;
  const suggestedSlPrice =
    finalSide === 'BUY'
      ? Number((lastBar.close - curAtr * params.genome.exitRisk.slAtrMult).toFixed(4))
      : finalSide === 'SELL'
      ? Number((lastBar.close + curAtr * params.genome.exitRisk.slAtrMult).toFixed(4))
      : null;

  return {
    symbol: params.symbol,
    closedBarsEvaluated: n,
    droppedOpenBars,
    lastClosedBarTsUtc: lastBar.ts_utc,
    lastClosedPrice: lastBar.close,
    side: finalSide,
    confidence: finalSide === 'NONE' ? 0 : Number(calibratedProb.toFixed(4)),
    calibratedProb: Number(calibratedProb.toFixed(4)),
    rawConviction: Number(rawConviction.toFixed(4)),
    suggestedPositionScale,
    longMatched,
    shortMatched,
    regime: curRegime,
    regimeAllowed,
    mtfAligned,
    htfAtrRatio: htfAtrRatioVal,
    cusumTriggered,
    atr14: Number(curAtr.toFixed(6)),
    suggestedPtPrice,
    suggestedSlPrice,
    verticalHorizonBars: params.genome.exitRisk.verticalHorizonBars,
    hmmRegime: {
      active: hmmActive,
      pCalm: Number((hmmPCalm[t] ?? 0.4).toFixed(4)),
      pChop: Number((hmmPChop[t] ?? 0.45).toFixed(4)),
      pStress: Number((hmmPStress[t] ?? 0.15).toFixed(4)),
      exposureMultiplier: Number((hmmExposureMult[t] ?? 1.0).toFixed(4)),
    },
    diagnostics: {
      rsi14: Number((rsi14Series[t] ?? 50).toFixed(2)),
      bbPctB: Number((bbPctBSeries[t] ?? 0.5).toFixed(4)),
      adx14: Number((adx14Series[t] ?? 0).toFixed(2)),
      atrBps: Number(curAtrBps.toFixed(2)),
      volRatio: Number((volRatioSeries[t] ?? 1).toFixed(3)),
      vwapZ: Number((vwapZSeries[t] ?? 0).toFixed(3)),
    },
  };
}
