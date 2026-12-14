import { ClosedOhlcvBar } from './candleCache.js';
import {
  EvaluatedExecutionCost,
  ExchangeCostConfig,
  ExecutionOrderType,
  ExecutionPriceBasis,
  evaluateExecutionCost,
} from './costModel.js';
import { ParsedPineParameters } from './pineParser.js';

export const LATENCY_HEURISTIC_LABEL =
  'VOLATILITY_SCALED_LATENCY_UNCERTAINTY_HEURISTIC_NOT_EMPIRICAL_DISTRIBUTION' as const;

export interface LatencyModelConfig {
  readonly modeledEntryLatencyMs: number;
  readonly modeledExitDispatchDelayMs: number;
}

export interface ModeledHistoricalTimeline {
  readonly signalCalcTs: number;
  readonly entryLatencyMs: number;
  readonly exitLatencyMs: number;
  readonly modeledExecutionEntryTs: number;
  readonly historicalReferenceExitTs: number;
  readonly modeledExecutionExitTs: number;
  readonly holdingDurationMs: number;
}

export interface LiveMeasuredTimeline {
  readonly signalCalcTs: number;
  readonly liveEntryTs: number;
  readonly holdingDurationMs: number;
  readonly liveScheduledExpiryTs: number;
  readonly liveSettlementTs: number;
  readonly measuredEntryLatencyMs: number;
  readonly measuredExitDispatchDelayMs: number;
  readonly entryLatencyModelDeltaMs: number;
  readonly exitDispatchModelDeltaMs: number;
  readonly totalOverheadModelDeltaMs: number;
}

export interface LatencyUncertaintyResult {
  readonly modelLabel: typeof LATENCY_HEURISTIC_LABEL;
  readonly causalReferencePrice: number;
  readonly atr14: number;
  readonly atrBps: number;
  readonly latencyMs: number;
  readonly barDurationMs: number;
  readonly latencyUncertaintyBps: number;
}

export interface OhlcvParityFeatures {
  readonly rsi: number;
  readonly bbMid: number;
  readonly bbUpper: number;
  readonly bbLower: number;
  readonly emaFast: number;
  readonly emaSlow: number;
  readonly atr14: number;
  readonly volumeRatio: number;
}

export interface EvaluatedBarTrade {
  readonly symbol: string;
  readonly barIndex: number;
  readonly direction: 'LONG' | 'SHORT';
  readonly timeline: ModeledHistoricalTimeline;
  readonly features: OhlcvParityFeatures;
  readonly rawEntryPrice: number;
  readonly rawExitPrice: number;
  readonly entryLatencyUncertainty: LatencyUncertaintyResult;
  readonly exitLatencyUncertainty: LatencyUncertaintyResult;
  readonly latencyAdjustedEntryPrice: number;
  readonly latencyAdjustedExitPrice: number;
  readonly cost: EvaluatedExecutionCost;
  readonly grossReturnBps: number;
  readonly netReturnBps: number;
  readonly grossWin: boolean;
  readonly netWin: boolean;
  readonly regime: 'LOW_VOL' | 'NORMAL_VOL' | 'HIGH_VOL';
}

export class SignalEvaluatorError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SignalEvaluatorError';
    this.code = code;
  }
}

export function computeModeledHistoricalTimeline(params: {
  signalBar: ClosedOhlcvBar;
  executionBar: ClosedOhlcvBar;
  latencyConfig: LatencyModelConfig;
}): ModeledHistoricalTimeline {
  const { signalBar, executionBar, latencyConfig } = params;
  const { modeledEntryLatencyMs, modeledExitDispatchDelayMs } = latencyConfig;

  if (!Number.isFinite(modeledEntryLatencyMs) || modeledEntryLatencyMs < 0) {
    throw new SignalEvaluatorError('INVALID_LATENCY_DOMAIN', 'modeledEntryLatencyMs must be finite >= 0.');
  }
  if (!Number.isFinite(modeledExitDispatchDelayMs) || modeledExitDispatchDelayMs < 0) {
    throw new SignalEvaluatorError('INVALID_LATENCY_DOMAIN', 'modeledExitDispatchDelayMs must be finite >= 0.');
  }

  const holdingDurationMs = executionBar.closeTimeMs - executionBar.openTimeMs;
  if (!Number.isFinite(holdingDurationMs) || holdingDurationMs <= 0) {
    throw new SignalEvaluatorError('INVALID_BAR_DURATION', 'Execution bar holdingDurationMs must be > 0.');
  }

  const entryLatencyMs = modeledEntryLatencyMs;
  const exitLatencyMs = modeledEntryLatencyMs + modeledExitDispatchDelayMs;
  if (!Number.isFinite(exitLatencyMs)) {
    throw new SignalEvaluatorError('DERIVED_LATENCY_OVERFLOW', 'exitLatencyMs overflowed.');
  }

  const signalCalcTs = signalBar.closeTimeMs;
  const modeledExecutionEntryTs = executionBar.openTimeMs + entryLatencyMs;
  const historicalReferenceExitTs = executionBar.closeTimeMs;
  const modeledExecutionExitTs = executionBar.closeTimeMs + exitLatencyMs;

  return {
    signalCalcTs,
    entryLatencyMs,
    exitLatencyMs,
    modeledExecutionEntryTs,
    historicalReferenceExitTs,
    modeledExecutionExitTs,
    holdingDurationMs,
  };
}

export function computeLiveMeasuredTimeline(params: {
  signalCalcTs: number;
  liveEntryTs: number;
  liveSettlementTs: number;
  holdingDurationMs: number;
  latencyConfig: LatencyModelConfig;
}): LiveMeasuredTimeline {
  const { signalCalcTs, liveEntryTs, liveSettlementTs, holdingDurationMs, latencyConfig } = params;
  if (
    !Number.isFinite(signalCalcTs) ||
    !Number.isFinite(liveEntryTs) ||
    !Number.isFinite(liveSettlementTs) ||
    !Number.isFinite(holdingDurationMs) ||
    holdingDurationMs <= 0
  ) {
    throw new SignalEvaluatorError('INVALID_LIVE_TIMELINE', 'All live timeline timestamps must be finite.');
  }
  if (liveEntryTs < signalCalcTs) {
    throw new SignalEvaluatorError(
      'INVALID_LIVE_TIMELINE',
      `liveEntryTs (${liveEntryTs}) must be >= signalCalcTs (${signalCalcTs}).`
    );
  }

  const measuredEntryLatencyMs = liveEntryTs - signalCalcTs;
  const liveScheduledExpiryTs = liveEntryTs + holdingDurationMs;
  if (liveSettlementTs < liveScheduledExpiryTs) {
    throw new SignalEvaluatorError(
      'INVALID_LIVE_TIMELINE',
      `liveSettlementTs (${liveSettlementTs}) must be >= liveScheduledExpiryTs (${liveScheduledExpiryTs}).`
    );
  }

  const measuredExitDispatchDelayMs = liveSettlementTs - liveScheduledExpiryTs;
  const entryLatencyModelDeltaMs = measuredEntryLatencyMs - latencyConfig.modeledEntryLatencyMs;
  const exitDispatchModelDeltaMs =
    measuredExitDispatchDelayMs - latencyConfig.modeledExitDispatchDelayMs;
  const totalOverheadModelDeltaMs =
    measuredEntryLatencyMs +
    measuredExitDispatchDelayMs -
    (latencyConfig.modeledEntryLatencyMs + latencyConfig.modeledExitDispatchDelayMs);

  return {
    signalCalcTs,
    liveEntryTs,
    holdingDurationMs,
    liveScheduledExpiryTs,
    liveSettlementTs,
    measuredEntryLatencyMs,
    measuredExitDispatchDelayMs,
    entryLatencyModelDeltaMs,
    exitDispatchModelDeltaMs,
    totalOverheadModelDeltaMs,
  };
}

/**
 * Volatility-scaled latency uncertainty heuristic (strictly causal & fail-closed on domain/underflow/overflow).
 *   ATR_bps = (ATR14 / causalReferencePrice) * 10_000
 *   latencyUncertaintyBps = ATR_bps * sqrt(latencySeconds / barDurationSeconds)
 */
export function computeLatencyUncertaintyHeuristic(params: {
  atr14: number;
  causalReferencePrice: number;
  latencyMs: number;
  barDurationMs: number;
}): LatencyUncertaintyResult {
  const { atr14, causalReferencePrice, latencyMs, barDurationMs } = params;

  if (typeof causalReferencePrice !== 'number' || !Number.isFinite(causalReferencePrice) || causalReferencePrice <= 0) {
    throw new SignalEvaluatorError('INVALID_REFERENCE_PRICE', 'causalReferencePrice must be finite > 0.');
  }
  if (typeof atr14 !== 'number' || !Number.isFinite(atr14) || atr14 < 0) {
    throw new SignalEvaluatorError('INVALID_ATR_DOMAIN', 'atr14 must be finite >= 0.');
  }
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) {
    throw new SignalEvaluatorError('INVALID_LATENCY_DOMAIN', 'latencyMs must be finite >= 0.');
  }
  if (typeof barDurationMs !== 'number' || !Number.isFinite(barDurationMs) || barDurationMs <= 0) {
    throw new SignalEvaluatorError('INVALID_BAR_DURATION', 'barDurationMs must be finite > 0.');
  }

  if (atr14 === 0 || latencyMs === 0) {
    return {
      modelLabel: LATENCY_HEURISTIC_LABEL,
      causalReferencePrice,
      atr14,
      atrBps: atr14 === 0 ? 0 : (atr14 / causalReferencePrice) * 10_000,
      latencyMs,
      barDurationMs,
      latencyUncertaintyBps: 0,
    };
  }

  const atrBps = (atr14 / causalReferencePrice) * 10_000;
  if (!Number.isFinite(atrBps)) {
    throw new SignalEvaluatorError('DERIVED_ATR_BPS_OVERFLOW', 'ATR_bps overflowed to non-finite.');
  }
  if (atrBps === 0) {
    throw new SignalEvaluatorError(
      'DERIVED_ATR_BPS_UNDERFLOW_TO_ZERO',
      'Positive ATR14 / causalReferencePrice underflowed to 0.'
    );
  }

  const timeRatio = latencyMs / barDurationMs;
  if (!Number.isFinite(timeRatio)) {
    throw new SignalEvaluatorError('DERIVED_TIME_RATIO_OVERFLOW', 'latencyMs / barDurationMs overflowed.');
  }
  if (timeRatio === 0) {
    throw new SignalEvaluatorError(
      'DERIVED_TIME_RATIO_UNDERFLOW_TO_ZERO',
      'Positive latencyMs / barDurationMs underflowed to 0.'
    );
  }

  const sqrtRatio = Math.sqrt(timeRatio);
  const latencyUncertaintyBps = atrBps * sqrtRatio;
  if (!Number.isFinite(latencyUncertaintyBps)) {
    throw new SignalEvaluatorError(
      'DERIVED_LATENCY_OVERFLOW',
      'latencyUncertaintyBps overflowed to non-finite.'
    );
  }
  if (latencyUncertaintyBps === 0) {
    throw new SignalEvaluatorError(
      'DERIVED_LATENCY_UNDERFLOW_TO_ZERO',
      'Positive latencyUncertaintyBps underflowed to 0.'
    );
  }

  return {
    modelLabel: LATENCY_HEURISTIC_LABEL,
    causalReferencePrice,
    atr14,
    atrBps,
    latencyMs,
    barDurationMs,
    latencyUncertaintyBps,
  };
}

// 8 OHLCV-only causal technical indicators
export function computeWilderRsiCausal(closes: readonly number[], period: number): number[] {
  const out = new Array<number>(closes.length).fill(50);
  if (closes.length <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (d >= 0) avgGain += d;
    else avgLoss += -d;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const d = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function computeEmaCausal(closes: readonly number[], period: number): number[] {
  const firstClose = closes[0] ?? 0;
  const out = new Array<number>(closes.length).fill(firstClose);
  if (closes.length === 0) return out;
  const k = 2 / (period + 1);
  out[0] = firstClose;
  for (let i = 1; i < closes.length; i++) {
    out[i] = (closes[i] ?? 0) * k + (out[i - 1] ?? firstClose) * (1 - k);
  }
  return out;
}

export function computeAtr14Causal(bars: readonly ClosedOhlcvBar[], period: number = 14): number[] {
  const out = new Array<number>(bars.length).fill(0);
  const firstBar = bars[0];
  if (!firstBar) return out;
  const tr = new Array<number>(bars.length).fill(0);
  tr[0] = firstBar.high - firstBar.low;
  for (let i = 1; i < bars.length; i++) {
    const curr = bars[i];
    const prev = bars[i - 1];
    if (!curr || !prev) continue;
    const hl = curr.high - curr.low;
    const hc = Math.abs(curr.high - prev.close);
    const lc = Math.abs(curr.low - prev.close);
    tr[i] = Math.max(hl, hc, lc);
  }
  if (bars.length < period) {
    let sum = 0;
    for (let i = 0; i < bars.length; i++) {
      sum += tr[i] ?? 0;
      out[i] = sum / (i + 1);
    }
    return out;
  }
  let atr = 0;
  for (let i = 0; i < period; i++) atr += tr[i] ?? 0;
  atr /= period;
  for (let i = 0; i < period; i++) out[i] = atr;
  for (let i = period; i < bars.length; i++) {
    atr = (atr * (period - 1) + (tr[i] ?? 0)) / period;
    out[i] = atr;
  }
  return out;
}

export function computeOhlcvParityFeatureSeries(
  bars: readonly ClosedOhlcvBar[],
  params: ParsedPineParameters
): OhlcvParityFeatures[] {
  const closes = bars.map((b) => b.close);
  const rsiSeries = computeWilderRsiCausal(closes, params.rsi_period);
  const emaFastSeries = computeEmaCausal(closes, params.ema_fast);
  const emaSlowSeries = computeEmaCausal(closes, params.ema_slow);
  const atrSeries = computeAtr14Causal(bars, 14);

  const features: OhlcvParityFeatures[] = [];
  for (let i = 0; i < bars.length; i++) {
    const currBar = bars[i];
    if (!currBar) continue;
    const bbStart = Math.max(0, i - params.bb_period + 1);
    const bbSlice = closes.slice(bbStart, i + 1);
    const bbMid = bbSlice.reduce((a, b) => a + b, 0) / bbSlice.length;
    const variance =
      bbSlice.reduce((acc, v) => acc + (v - bbMid) * (v - bbMid), 0) / bbSlice.length;
    const std = Math.sqrt(variance);
    const bbUpper = bbMid + params.bb_std * std;
    const bbLower = bbMid - params.bb_std * std;

    const volStart = Math.max(0, i - 19);
    let volSum = 0;
    for (let j = volStart; j <= i; j++) volSum += bars[j]?.volume ?? 0;
    const avgVol = volSum / (i - volStart + 1);
    const volumeRatio = avgVol > 0 ? currBar.volume / avgVol : 1;

    features.push({
      rsi: rsiSeries[i] ?? 50,
      bbMid,
      bbUpper,
      bbLower,
      emaFast: emaFastSeries[i] ?? currBar.close,
      emaSlow: emaSlowSeries[i] ?? currBar.close,
      atr14: atrSeries[i] ?? 0,
      volumeRatio,
    });
  }
  return features;
}

/**
 * Evaluates a strategy deterministically over a strictly chronological closed-bar slice.
 * - Signal on bar C[i] close -> executes on next bar C[i+1] open -> exits on C[i+1] close (1x TF hold).
 * - Entry causal latency ref: C[i].close & ATR14(C[0..i]); adjusted on C[i+1].open (+ LONG, - SHORT).
 * - Exit causal latency ref: C[i+1].close & ATR14(C[0..i+1]); adjusted on C[i+1].close (- LONG, + SHORT).
 */
export function evaluateStrategyOnSeries(params: {
  symbol: string;
  bars: readonly ClosedOhlcvBar[];
  strategyParams: ParsedPineParameters;
  latencyConfig: LatencyModelConfig;
  costConfig: ExchangeCostConfig;
  orderType?: ExecutionOrderType;
  priceBasis?: ExecutionPriceBasis;
  startIndex?: number;
  endIndexExclusive?: number;
}): EvaluatedBarTrade[] {
  const {
    symbol,
    bars,
    strategyParams,
    latencyConfig,
    costConfig,
    orderType = 'TAKER',
    priceBasis = 'MID_OR_CLOSE_CANDLE',
  } = params;

  // Validate cost config up front (UNCONFIGURED_BLOCKED throws immediately!)
  const cost = evaluateExecutionCost({
    config: costConfig,
    symbol,
    orderType,
    priceBasis,
  });

  const features = computeOhlcvParityFeatureSeries(bars, strategyParams);
  const warmup = Math.max(strategyParams.rsi_period + 2, strategyParams.bb_period, strategyParams.ema_slow, 15);
  const start = Math.max(warmup, params.startIndex ?? warmup);
  const end = Math.min(bars.length - 1, params.endIndexExclusive ?? bars.length - 1);

  const trades: EvaluatedBarTrade[] = [];
  for (let i = start; i < end; i++) {
    const f = features[i];
    const bar = bars[i];
    const nextBar = bars[i + 1];
    const nextFeatures = features[i + 1];
    if (!f || !bar || !nextBar || !nextFeatures) continue;

    const longCond =
      f.rsi < strategyParams.rsi_oversold &&
      bar.close <= f.bbLower * 1.003 &&
      f.emaFast >= f.emaSlow * 0.992;
    const shortCond =
      f.rsi > strategyParams.rsi_overbought &&
      bar.close >= f.bbUpper * 0.997 &&
      f.emaFast <= f.emaSlow * 1.008;

    if (!longCond && !shortCond) continue;
    const direction: 'LONG' | 'SHORT' = longCond ? 'LONG' : 'SHORT';

    const timeline = computeModeledHistoricalTimeline({
      signalBar: bar,
      executionBar: nextBar,
      latencyConfig,
    });

    // Entry causal ref: C[i].close & ATR14(C[0..i])
    const entryUncertainty = computeLatencyUncertaintyHeuristic({
      atr14: f.atr14,
      causalReferencePrice: bar.close,
      latencyMs: timeline.entryLatencyMs,
      barDurationMs: timeline.holdingDurationMs,
    });

    // Exit causal ref: C[i+1].close & ATR14(C[0..i+1])
    const exitUncertainty = computeLatencyUncertaintyHeuristic({
      atr14: nextFeatures.atr14,
      causalReferencePrice: nextBar.close,
      latencyMs: timeline.exitLatencyMs,
      barDurationMs: timeline.holdingDurationMs,
    });

    const rawEntryPrice = nextBar.open;
    const rawExitPrice = nextBar.close;

    // Adverse latency adjustment: Entry (+ LONG, - SHORT); Exit (- LONG, + SHORT)
    const entryAdjFrac = entryUncertainty.latencyUncertaintyBps / 10_000;
    const exitAdjFrac = exitUncertainty.latencyUncertaintyBps / 10_000;
    const latencyAdjustedEntryPrice =
      direction === 'LONG' ? rawEntryPrice * (1 + entryAdjFrac) : rawEntryPrice * (1 - entryAdjFrac);
    const latencyAdjustedExitPrice =
      direction === 'LONG' ? rawExitPrice * (1 - exitAdjFrac) : rawExitPrice * (1 + exitAdjFrac);

    const grossReturnBps =
      direction === 'LONG'
        ? ((rawExitPrice - rawEntryPrice) / rawEntryPrice) * 10_000
        : ((rawEntryPrice - rawExitPrice) / rawEntryPrice) * 10_000;

    const latencyNetBpsBeforeCost =
      direction === 'LONG'
        ? ((latencyAdjustedExitPrice - latencyAdjustedEntryPrice) / latencyAdjustedEntryPrice) * 10_000
        : ((latencyAdjustedEntryPrice - latencyAdjustedExitPrice) / latencyAdjustedEntryPrice) * 10_000;

    const netReturnBps = latencyNetBpsBeforeCost - cost.totalRoundTripCostBps;

    const regime: 'LOW_VOL' | 'NORMAL_VOL' | 'HIGH_VOL' =
      entryUncertainty.atrBps < 35
        ? 'LOW_VOL'
        : entryUncertainty.atrBps <= 110
        ? 'NORMAL_VOL'
        : 'HIGH_VOL';

    trades.push({
      symbol,
      barIndex: i,
      direction,
      timeline,
      features: f,
      rawEntryPrice,
      rawExitPrice,
      entryLatencyUncertainty: entryUncertainty,
      exitLatencyUncertainty: exitUncertainty,
      latencyAdjustedEntryPrice,
      latencyAdjustedExitPrice,
      cost,
      grossReturnBps,
      netReturnBps,
      grossWin: grossReturnBps > 0,
      netWin: netReturnBps > 0,
      regime,
    });
  }

  return trades;
}
