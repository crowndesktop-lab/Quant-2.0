import { clamp } from './stats.js';
import { OhlcBarInput } from './volatility.js';

export interface StrategySignalParams {
  rsi_period: number;
  rsi_oversold: number;
  rsi_overbought: number;
  bb_period: number;
  bb_std: number;
  ema_fast: number;
  ema_slow: number;
  rsi_weight: number;
  bb_weight: number;
  ema_weight: number;
}

export const DEFAULT_STRATEGY_SIGNAL_PARAMS: Readonly<StrategySignalParams> = Object.freeze({
  rsi_period: 14,
  rsi_oversold: 35,
  rsi_overbought: 65,
  bb_period: 20,
  bb_std: 2.0,
  ema_fast: 9,
  ema_slow: 21,
  rsi_weight: 0.35,
  bb_weight: 0.25,
  ema_weight: 0.4,
});

export interface CausalSignalSeriesResult {
  params: StrategySignalParams;
  scores: Float64Array;
  discreteSides: Int8Array;
  rsi: Float64Array;
  emaFast: Float64Array;
  emaSlow: Float64Array;
  bbMid: Float64Array;
  bbUpper: Float64Array;
  bbLower: Float64Array;
}

export interface StrategyVariantConfig {
  label: string;
  params: StrategySignalParams;
}

function clampInt(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function clampFinite(val: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

/**
 * Normalizes and bounds strategy parameters from DB/API/Evolution Lab into a
 * strictly valid StrategySignalParams structure shared across backtest and live execution.
 */
export function normalizeStrategySignalParams(
  raw?: Partial<StrategySignalParams> | Record<string, unknown> | null,
  weights?: Record<string, unknown> | null
): StrategySignalParams {
  const src = raw ?? {};
  const wSrc = weights ?? src;

  const rsiPeriod = clampInt(Number(src.rsi_period ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.rsi_period), 5, 35);
  const rsiOversold = clampInt(Number(src.rsi_oversold ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.rsi_oversold), 15, 48);
  const rsiOverbought = clampInt(
    Number(src.rsi_overbought ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.rsi_overbought),
    Math.max(52, rsiOversold + 8),
    85
  );
  const bbPeriod = clampInt(Number(src.bb_period ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.bb_period), 10, 50);
  const bbStd = Number(
    clampFinite(Number(src.bb_std ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.bb_std), 2.0, 1.0, 3.5).toFixed(2)
  );
  const emaFast = clampInt(Number(src.ema_fast ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.ema_fast), 3, 30);
  const emaSlow = clampInt(
    Number(src.ema_slow ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.ema_slow),
    emaFast + 2,
    80
  );

  const rawRsiW = clampFinite(Number(wSrc.rsi_weight ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.rsi_weight), 0.35, 0, 1);
  const rawBbW = clampFinite(Number(wSrc.bb_weight ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.bb_weight), 0.25, 0, 1);
  const rawEmaW = clampFinite(Number(wSrc.ema_weight ?? DEFAULT_STRATEGY_SIGNAL_PARAMS.ema_weight), 0.4, 0, 1);
  const wSum = rawRsiW + rawBbW + rawEmaW;

  const rsiWeight = wSum > 1e-9 ? rawRsiW / wSum : DEFAULT_STRATEGY_SIGNAL_PARAMS.rsi_weight;
  const bbWeight = wSum > 1e-9 ? rawBbW / wSum : DEFAULT_STRATEGY_SIGNAL_PARAMS.bb_weight;
  const emaWeight = wSum > 1e-9 ? rawEmaW / wSum : DEFAULT_STRATEGY_SIGNAL_PARAMS.ema_weight;

  return {
    rsi_period: rsiPeriod,
    rsi_oversold: rsiOversold,
    rsi_overbought: rsiOverbought,
    bb_period: bbPeriod,
    bb_std: bbStd,
    ema_fast: emaFast,
    ema_slow: emaSlow,
    rsi_weight: Number(rsiWeight.toFixed(4)),
    bb_weight: Number(bbWeight.toFixed(4)),
    ema_weight: Number(emaWeight.toFixed(4)),
  };
}

/**
 * Unified Strictly Causal Signal Engine (Backtest / Live Parity):
 * Computes Wilder RSI, Exponential Moving Averages, and Rolling Bollinger Bands
 * using ONLY bars[0..t] at every index t (zero look-ahead).
 * Matches src/engine/signalEvaluator.ts indicator definitions identically.
 */
export function computeCausalSignalSeries(
  bars: readonly Pick<OhlcBarInput, 'close'>[],
  rawParams?: Partial<StrategySignalParams> | Record<string, unknown> | null,
  rawWeights?: Record<string, unknown> | null
): CausalSignalSeriesResult {
  const params = normalizeStrategySignalParams(rawParams, rawWeights);
  const T = bars.length;

  const scores = new Float64Array(T);
  const discreteSides = new Int8Array(T);
  const rsi = new Float64Array(T).fill(50);
  const emaFast = new Float64Array(T);
  const emaSlow = new Float64Array(T);
  const bbMid = new Float64Array(T);
  const bbUpper = new Float64Array(T);
  const bbLower = new Float64Array(T);

  if (T === 0) {
    return { params, scores, discreteSides, rsi, emaFast, emaSlow, bbMid, bbUpper, bbLower };
  }

  const closes = new Float64Array(T);
  for (let i = 0; i < T; i++) {
    const c = bars[i]?.close ?? 0;
    closes[i] = Number.isFinite(c) && c > 0 ? c : (i > 0 ? closes[i - 1]! : 1);
  }

  // 1. Causal EMAs (identical recurrence to signalEvaluator.computeEmaCausal)
  const kFast = 2 / (params.ema_fast + 1);
  const kSlow = 2 / (params.ema_slow + 1);
  emaFast[0] = closes[0]!;
  emaSlow[0] = closes[0]!;
  for (let i = 1; i < T; i++) {
    emaFast[i] = closes[i]! * kFast + emaFast[i - 1]! * (1 - kFast);
    emaSlow[i] = closes[i]! * kSlow + emaSlow[i - 1]! * (1 - kSlow);
  }

  // 2. Causal Wilder RSI (identical recurrence to signalEvaluator.computeWilderRsiCausal)
  const rp = params.rsi_period;
  if (T > rp) {
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 1; i <= rp; i++) {
      const d = closes[i]! - closes[i - 1]!;
      if (d >= 0) avgGain += d;
      else avgLoss += -d;
    }
    avgGain /= rp;
    avgLoss /= rp;
    rsi[rp] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

    for (let i = rp + 1; i < T; i++) {
      const d = closes[i]! - closes[i - 1]!;
      const g = d > 0 ? d : 0;
      const l = d < 0 ? -d : 0;
      avgGain = (avgGain * (rp - 1) + g) / rp;
      avgLoss = (avgLoss * (rp - 1) + l) / rp;
      rsi[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }

  // 3. Causal Rolling Bollinger Bands + Unified Directional Score
  const bbP = params.bb_period;
  const rsiMid = (params.rsi_oversold + params.rsi_overbought) / 2;
  const rsiHalfBand = Math.max(5, (params.rsi_overbought - params.rsi_oversold) / 2);

  for (let i = 0; i < T; i++) {
    const start = Math.max(0, i - bbP + 1);
    const len = i - start + 1;
    let sum = 0;
    for (let j = start; j <= i; j++) sum += closes[j]!;
    const mid = sum / len;
    let varSum = 0;
    for (let j = start; j <= i; j++) {
      const diff = closes[j]! - mid;
      varSum += diff * diff;
    }
    const std = Math.sqrt(varSum / len);
    const upper = mid + params.bb_std * std;
    const lower = mid - params.bb_std * std;

    bbMid[i] = mid;
    bbUpper[i] = upper;
    bbLower[i] = lower;

    if (i < 2) {
      scores[i] = 0;
      discreteSides[i] = 0;
      continue;
    }

    const c = closes[i]!;
    const ef = emaFast[i]!;
    const es = emaSlow[i]!;
    const rVal = rsi[i]!;

    // Normalized causal components in [-3, +3]
    const emaSpread = es > 0 ? ((ef - es) / es) * 180 : 0;
    const emaTerm = clamp(emaSpread, -3, 3);
    const rsiTerm = clamp((rsiMid - rVal) / rsiHalfBand, -3, 3);
    const bbHalfWidth = Math.max(1e-9, params.bb_std * std);
    const bbTerm = std > 1e-12 ? clamp((mid - c) / bbHalfWidth, -3, 3) : 0;

    const blended =
      params.ema_weight * emaTerm +
      params.rsi_weight * rsiTerm +
      params.bb_weight * bbTerm;

    scores[i] = clamp(blended * 1.6, -4, 4);

    // Discrete parity rule matching src/engine/signalEvaluator.ts
    const longCond =
      rVal < params.rsi_oversold && c <= lower * 1.003 && ef >= es * 0.992;
    const shortCond =
      rVal > params.rsi_overbought && c >= upper * 0.997 && ef <= es * 1.008;

    if (longCond) {
      discreteSides[i] = 1;
    } else if (shortCond) {
      discreteSides[i] = -1;
    } else {
      discreteSides[i] = 0;
    }
  }

  return { params, scores, discreteSides, rsi, emaFast, emaSlow, bbMid, bbUpper, bbLower };
}

/**
 * Generates M = 8 genuine, distinct parameter variants around a base strategy
 * so CSCV Probability of Backtest Overfitting (PBO) measures true parameter-search
 * overfitting instead of synthetic scalar noise multipliers.
 */
export function generateRealStrategyVariantConfigs(
  base: StrategySignalParams
): StrategyVariantConfig[] {
  return [
    {
      label: 'BASE_TARGET',
      params: { ...base },
    },
    {
      label: 'FAST_MOMENTUM',
      params: normalizeStrategySignalParams({
        ...base,
        ema_fast: Math.max(3, Math.round(base.ema_fast * 0.65)),
        ema_slow: Math.max(8, Math.round(base.ema_slow * 0.7)),
        ema_weight: 0.65,
        rsi_weight: 0.2,
        bb_weight: 0.15,
      }),
    },
    {
      label: 'SLOW_TREND',
      params: normalizeStrategySignalParams({
        ...base,
        ema_fast: Math.min(25, Math.round(base.ema_fast * 1.4)),
        ema_slow: Math.min(72, Math.round(base.ema_slow * 1.6)),
        ema_weight: 0.6,
        rsi_weight: 0.2,
        bb_weight: 0.2,
      }),
    },
    {
      label: 'TIGHT_MEAN_REV',
      params: normalizeStrategySignalParams({
        ...base,
        rsi_period: Math.max(6, base.rsi_period - 4),
        rsi_oversold: Math.min(44, base.rsi_oversold + 5),
        rsi_overbought: Math.max(56, base.rsi_overbought - 5),
        bb_std: Math.max(1.2, base.bb_std - 0.4),
        ema_weight: 0.15,
        rsi_weight: 0.45,
        bb_weight: 0.4,
      }),
    },
    {
      label: 'WIDE_MEAN_REV',
      params: normalizeStrategySignalParams({
        ...base,
        rsi_period: Math.min(28, base.rsi_period + 6),
        rsi_oversold: Math.max(20, base.rsi_oversold - 6),
        rsi_overbought: Math.min(80, base.rsi_overbought + 6),
        bb_std: Math.min(3.0, base.bb_std + 0.5),
        ema_weight: 0.2,
        rsi_weight: 0.45,
        bb_weight: 0.35,
      }),
    },
    {
      label: 'BB_DOMINANT',
      params: normalizeStrategySignalParams({
        ...base,
        bb_period: Math.max(12, Math.round(base.bb_period * 0.75)),
        bb_std: Math.max(1.3, base.bb_std - 0.25),
        ema_weight: 0.15,
        rsi_weight: 0.2,
        bb_weight: 0.65,
      }),
    },
    {
      label: 'RSI_DOMINANT',
      params: normalizeStrategySignalParams({
        ...base,
        rsi_period: Math.max(7, Math.round(base.rsi_period * 0.7)),
        ema_weight: 0.15,
        rsi_weight: 0.7,
        bb_weight: 0.15,
      }),
    },
    {
      label: 'BALANCED_SMOOTH',
      params: normalizeStrategySignalParams({
        ...base,
        rsi_period: Math.min(30, base.rsi_period + 4),
        bb_period: Math.min(45, base.bb_period + 10),
        ema_fast: Math.min(22, base.ema_fast + 4),
        ema_slow: Math.min(60, base.ema_slow + 12),
        ema_weight: 0.34,
        rsi_weight: 0.33,
        bb_weight: 0.33,
      }),
    },
  ];
}

export interface ClosedBarInput extends OhlcBarInput {
  closeTimeMs?: number;
}

export interface CanonicalClosedBarSignalResult {
  closedBarsEvaluated: number;
  droppedOpenBars: number;
  lastClosedBarOpenTsUtc: number | null;
  lastClosedBarClose: number | null;
  score: number;
  discreteSide: -1 | 0 | 1;
  series: CausalSignalSeriesResult;
}

/**
 * Single Canonical Closed-Bar-Only Signal Evaluator (HERMES-T3B3.1 AT-03 / AT-04):
 * Strictly strips any in-progress (open) candle where closeTimeMs > nowUtcMs
 * so live ticks cannot cause intra-bar repainting or backtest/live divergence.
 */
export function evaluateCanonicalClosedBarSignal(params: {
  bars: readonly ClosedBarInput[];
  barIntervalMs: number;
  nowUtcMs: number;
  strategyParams?: Partial<StrategySignalParams> | Record<string, unknown> | null;
  strategyWeights?: Record<string, unknown> | null;
}): CanonicalClosedBarSignalResult {
  const intervalMs = Math.max(60_000, Math.trunc(params.barIntervalMs));
  const closedBars: ClosedBarInput[] = [];
  let droppedOpenBars = 0;

  for (const b of params.bars) {
    const closeTs = b.closeTimeMs ?? b.ts_utc + intervalMs;
    if (closeTs <= params.nowUtcMs) {
      closedBars.push(b);
    } else {
      droppedOpenBars++;
    }
  }

  const series = computeCausalSignalSeries(closedBars, params.strategyParams, params.strategyWeights);
  const lastIdx = closedBars.length - 1;
  if (lastIdx < 0) {
    return {
      closedBarsEvaluated: 0,
      droppedOpenBars,
      lastClosedBarOpenTsUtc: null,
      lastClosedBarClose: null,
      score: 0,
      discreteSide: 0,
      series,
    };
  }

  const rawSide = series.discreteSides[lastIdx] ?? 0;
  const discreteSide: -1 | 0 | 1 = rawSide > 0 ? 1 : rawSide < 0 ? -1 : 0;

  return {
    closedBarsEvaluated: closedBars.length,
    droppedOpenBars,
    lastClosedBarOpenTsUtc: closedBars[lastIdx]!.ts_utc,
    lastClosedBarClose: closedBars[lastIdx]!.close,
    score: series.scores[lastIdx] ?? 0,
    discreteSide,
    series,
  };
}

export interface TripleBarrierExitEvaluation {
  triggered: boolean;
  exitReason: 'PROFIT_TAKE' | 'STOP_LOSS' | 'TIE_STOP_LOSS' | 'VERTICAL_TIMEOUT' | null;
  exitPrice: number | null;
  exitCandleOpenTsUtc: number | null;
}

/**
 * Authoritative Closed-Bar Triple-Barrier Exit Monitor (HERMES-T3B3.1 AT-05):
 * Evaluates closed bars strictly after entryCandleOpenTsUtc against frozen ptPrice, slPrice,
 * and verticalExpiryOpenTsUtc. Applies conservative TIE_STOP_LOSS when both barriers breach
 * within the same closed candle.
 */
export function evaluateClosedBarTripleBarrierExit(params: {
  side: 'BUY' | 'SELL';
  entryCandleOpenTsUtc: number;
  verticalExpiryOpenTsUtc: number;
  ptPrice: number;
  slPrice: number;
  closedBars: readonly OhlcBarInput[];
}): TripleBarrierExitEvaluation {
  const ordered = [...params.closedBars]
    .filter((b) => b.ts_utc > params.entryCandleOpenTsUtc)
    .sort((a, b) => a.ts_utc - b.ts_utc);

  for (const bar of ordered) {
    const hitPt =
      params.side === 'BUY' ? bar.high >= params.ptPrice : bar.low <= params.ptPrice;
    const hitSl =
      params.side === 'BUY' ? bar.low <= params.slPrice : bar.high >= params.slPrice;

    if (hitPt && hitSl) {
      return {
        triggered: true,
        exitReason: 'TIE_STOP_LOSS',
        exitPrice: params.slPrice,
        exitCandleOpenTsUtc: bar.ts_utc,
      };
    }
    if (hitSl) {
      return {
        triggered: true,
        exitReason: 'STOP_LOSS',
        exitPrice: params.slPrice,
        exitCandleOpenTsUtc: bar.ts_utc,
      };
    }
    if (hitPt) {
      return {
        triggered: true,
        exitReason: 'PROFIT_TAKE',
        exitPrice: params.ptPrice,
        exitCandleOpenTsUtc: bar.ts_utc,
      };
    }
    if (bar.ts_utc >= params.verticalExpiryOpenTsUtc) {
      return {
        triggered: true,
        exitReason: 'VERTICAL_TIMEOUT',
        exitPrice: bar.close,
        exitCandleOpenTsUtc: bar.ts_utc,
      };
    }
  }

  return {
    triggered: false,
    exitReason: null,
    exitPrice: null,
    exitCandleOpenTsUtc: null,
  };
}

/**
 * Deterministic multi-symbol closed-bar log-return synchronizer (AT-22):
 * Aligns strictly on common closed bar timestamps with zero forward-filling of missing bars.
 */
export function synchronizeMultiSymbolClosedBars(params: {
  barsBySymbol: Record<string, readonly ClosedBarInput[]>;
  barIntervalMs: number;
  nowUtcMs: number;
}): {
  commonTimestamps: number[];
  returnsBySymbol: Record<string, number[]>;
  lastClosedBarCloseTsBySymbol: Record<string, number>;
} {
  const symbols = Object.keys(params.barsBySymbol).sort();
  const intervalMs = Math.max(60_000, Math.trunc(params.barIntervalMs));
  const perSymReturnMap = new Map<string, Map<number, number>>();
  const lastClosedBarCloseTsBySymbol: Record<string, number> = {};

  for (const sym of symbols) {
    const closed = (params.barsBySymbol[sym] ?? [])
      .filter((b) => (b.closeTimeMs ?? b.ts_utc + intervalMs) <= params.nowUtcMs)
      .sort((a, b) => a.ts_utc - b.ts_utc);
    if (closed.length > 0) {
      const lastBar = closed[closed.length - 1]!;
      lastClosedBarCloseTsBySymbol[sym] = lastBar.closeTimeMs ?? lastBar.ts_utc + intervalMs;
    }
    const retMap = new Map<number, number>();
    for (let i = 1; i < closed.length; i++) {
      const prev = closed[i - 1]!;
      const curr = closed[i]!;
      // Only compute contiguous bar log returns (no bridging across missing gaps)
      if (curr.ts_utc - prev.ts_utc === intervalMs && prev.close > 0 && curr.close > 0) {
        retMap.set(curr.ts_utc, Math.log(curr.close / prev.close));
      }
    }
    perSymReturnMap.set(sym, retMap);
  }

  if (symbols.length === 0) {
    return { commonTimestamps: [], returnsBySymbol: {}, lastClosedBarCloseTsBySymbol };
  }

  const firstMap = perSymReturnMap.get(symbols[0]!)!;
  const commonTimestamps = Array.from(firstMap.keys())
    .filter((ts) => symbols.every((s) => perSymReturnMap.get(s)!.has(ts)))
    .sort((a, b) => a - b);

  const returnsBySymbol: Record<string, number[]> = {};
  for (const sym of symbols) {
    const m = perSymReturnMap.get(sym)!;
    returnsBySymbol[sym] = commonTimestamps.map((ts) => m.get(ts)!);
  }

  return {
    commonTimestamps,
    returnsBySymbol,
    lastClosedBarCloseTsBySymbol,
  };
}
