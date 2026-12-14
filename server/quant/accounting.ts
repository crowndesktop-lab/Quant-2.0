/**
 * Tier 3B.3.1 Authoritative Execution Cost & Settlement Accounting Module
 * - Implements P0-006 (explicit spread/slippage provenance enums; zero silent zero-spread fallback)
 * - Implements P1-003 (Executed-Fill common benchmark basis normalized to entry arrival mid-price P_mid_in)
 * - Exact BigInt micro-unit conservation (1 USD = 100_000_000n micro-units, 0n discrepancy)
 */

export type AccountingModel = 'CLOSED_BAR_CLOSE' | 'MID_QUOTE' | 'EXECUTED_FILL';

export type SpreadSource =
  | 'LIVE_BOOK_MEASURED'
  | 'FROZEN_SCHEDULE_ESTIMATE'
  | 'EMBEDDED_IN_EXECUTED_FILL';

export type SlippageSource =
  | 'PAPER_SYNTHETIC_HEURISTIC'
  | 'EXCHANGE_FILL_SHORTFALL'
  | 'NONE_HISTORICAL_BACKTEST';

export interface EntryCostSnapshot {
  scheduleId: string;
  scheduleHash: string;
  exchange: string;
  marketType: 'SPOT' | 'PERP';
  symbol: string;
  makerFeeBps: number;
  takerFeeBps: number;
  quotedSpreadBps: number;
  advUsd: number;
  fundingRateBps8h: number;
  verifiedAtUtc: string;
  capturedAtUtc: string;
}

export interface BookTickerObservation {
  bid: number;
  ask: number;
  observedAtUtcMs: number;
}

export interface ClosedBarSettlementInput {
  accountingModel: 'CLOSED_BAR_CLOSE' | 'MID_QUOTE';
  mode: 'LIVE_PAPER' | 'BACKTEST';
  side: 'BUY' | 'SELL';
  notionalUsd: number;
  entryPrice: number;
  exitPrice: number;
  entryBarCloseTsMs: number;
  exitBarCloseTsMs: number;
  entryCostSnapshot: EntryCostSnapshot;
  entryBook?: BookTickerObservation | null;
  exitBook?: BookTickerObservation | null;
  /** Optional explicit synthetic slippage override (otherwise computed causally from latency + 0.5*spread) */
  syntheticImpactBpsOverride?: number;
  /** Latency in ms for live paper heuristic */
  settlementLagMs?: number;
  /** Signed funding rates in decimal fraction (e.g. +0.0001 = +1 bps) for each 8h settlement crossed */
  fundingIntervalRates?: readonly number[];
}

export interface ExecutedFillSettlementInput {
  side: 'BUY' | 'SELL';
  marketType: 'SPOT' | 'PERP';
  notionalUsd: number;
  entryArrivalMidPrice: number;
  entryFillPrice: number;
  exitArrivalMidPrice: number;
  exitFillPrice: number;
  totalFeeBps: number;
  fundingIntervalRates?: readonly number[];
}

export interface AuthoritativeSettlementAccounting {
  accountingModel: AccountingModel;
  spreadSource: SpreadSource;
  slippageSource: SlippageSource;
  entryBookTsUtc: string | null;
  exitBookTsUtc: string | null;
  qtyBase: number;
  qtyMicro: bigint;
  entryPriceMicro: bigint;
  exitPriceMicro: bigint;
  notionalMicro: bigint;
  /** Basis points on common benchmark denominator (entry price / entry arrival mid) */
  arrivalMidReturnBps: number;
  entryShortfallBps: number;
  exitShortfallBps: number;
  totalShortfallBps: number;
  realizedGrossReturnBps: number;
  modeledRoundTripBps: number;
  feeBps: number;
  appliedSpreadBps: number;
  appliedImpactBps: number;
  appliedFundingBps: number;
  costDriftBps: number;
  driftAlert: boolean;
  /** Exact 1e8 BigInt micro-USD components (0n conservation error) */
  grossPnlMicro: bigint;
  feeMicro: bigint;
  spreadMicro: bigint;
  impactMicro: bigint;
  fundingMicro: bigint;
  borrowMicro: bigint;
  netPnlMicro: bigint;
}

export const MICRO_USD_SCALE = 100_000_000n;
export const MAX_LIVE_BOOK_AGE_MS = 5_000;

/**
 * Symmetric round-half-away-from-zero conversion to 1e8 integer micro-units.
 */
export function roundToMicroUnits(usd: number): bigint {
  if (!Number.isFinite(usd)) {
    throw new Error(`Non-finite USD amount cannot be converted to micro-units: ${usd}`);
  }
  if (usd === 0) return 0n;
  const sign = usd < 0 ? -1n : 1n;
  const absScaled = Math.abs(usd) * 1e8;
  // Use string decimal parsing when safe to avoid IEEE-754 drift
  const fixed = Math.abs(usd).toFixed(9);
  const [intPart = '0', fracPart = '000000000'] = fixed.split('.');
  const baseFrac = BigInt(fracPart.slice(0, 8));
  const ninthDigit = Number(fracPart[8] ?? '0');
  const roundedFrac = ninthDigit >= 5 ? baseFrac + 1n : baseFrac;
  const micro = BigInt(intPart) * MICRO_USD_SCALE + roundedFrac;
  void absScaled;
  return sign * micro;
}

export function floorToMicroUnits(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  const fixed = usd.toFixed(9);
  const [intPart = '0', fracPart = '000000000'] = fixed.split('.');
  return BigInt(intPart) * MICRO_USD_SCALE + BigInt(fracPart.slice(0, 8));
}

function measureFreshBookSpreadBps(
  obs: BookTickerObservation | null | undefined,
  referenceTsMs: number
): { spreadBps: number; tsUtc: string } | null {
  if (!obs) return null;
  if (
    !Number.isFinite(obs.bid) ||
    !Number.isFinite(obs.ask) ||
    !Number.isFinite(obs.observedAtUtcMs) ||
    obs.bid <= 0 ||
    obs.ask < obs.bid
  ) {
    return null;
  }
  if (Math.abs(obs.observedAtUtcMs - referenceTsMs) > MAX_LIVE_BOOK_AGE_MS) {
    return null;
  }
  const mid = (obs.bid + obs.ask) / 2;
  const spreadBps = mid > 0 ? ((obs.ask - obs.bid) / mid) * 10_000 : 0;
  return {
    spreadBps: Number(Math.max(0, spreadBps).toFixed(6)),
    tsUtc: new Date(obs.observedAtUtcMs).toISOString(),
  };
}

function computeSignedFundingBps(
  marketType: 'SPOT' | 'PERP',
  side: 'BUY' | 'SELL',
  fundingIntervalRates?: readonly number[]
): number {
  if (marketType !== 'PERP' || !fundingIntervalRates || fundingIntervalRates.length === 0) {
    return 0;
  }
  const direction = side === 'BUY' ? 1 : -1;
  let totalBps = 0;
  for (const rate of fundingIntervalRates) {
    if (!Number.isFinite(rate)) continue;
    // Positive funding rate is paid by LONG (+cost) and received by SHORT (-cost)
    totalBps += direction * rate * 10_000;
  }
  return Number(totalBps.toFixed(6));
}

/**
 * CLOSED_BAR_CLOSE / MID_QUOTE Settlement Accounting (HERMES-T3B3.1-P0-006 & §5.3 Example 1):
 * - Uses frozen entryCostSnapshot for fees and fallback spread.
 * - Uses live bookTicker when fresh (<= 5s); NEVER silently substitutes 0 when unavailable.
 * - Labels paper slippage strictly as PAPER_SYNTHETIC_HEURISTIC.
 */
export function computeClosedBarSettlement(
  input: ClosedBarSettlementInput
): AuthoritativeSettlementAccounting {
  if (!Number.isFinite(input.entryPrice) || input.entryPrice <= 0) {
    throw new Error('INVALID_ENTRY_PRICE');
  }
  if (!Number.isFinite(input.exitPrice) || input.exitPrice <= 0) {
    throw new Error('INVALID_EXIT_PRICE');
  }
  if (!Number.isFinite(input.notionalUsd) || input.notionalUsd <= 0) {
    throw new Error('INVALID_NOTIONAL_USD');
  }

  const d = input.side === 'BUY' ? 1 : -1;
  const snap = input.entryCostSnapshot;
  const qtyBase = input.notionalUsd / input.entryPrice;

  const entryMeasured =
    input.mode === 'LIVE_PAPER'
      ? measureFreshBookSpreadBps(input.entryBook, input.entryBarCloseTsMs)
      : null;
  const exitMeasured =
    input.mode === 'LIVE_PAPER'
      ? measureFreshBookSpreadBps(input.exitBook, input.exitBarCloseTsMs)
      : null;

  const entrySpreadBps = entryMeasured ? entryMeasured.spreadBps : snap.quotedSpreadBps;
  const exitSpreadBps = exitMeasured ? exitMeasured.spreadBps : snap.quotedSpreadBps;
  const spreadSource: SpreadSource =
    input.mode === 'LIVE_PAPER' && entryMeasured && exitMeasured
      ? 'LIVE_BOOK_MEASURED'
      : 'FROZEN_SCHEDULE_ESTIMATE';

  // Half-spread on entry + half-spread on exit
  const appliedSpreadBps = Number((0.5 * entrySpreadBps + 0.5 * exitSpreadBps).toFixed(6));

  const lagMs = Math.max(0, input.settlementLagMs ?? 0);
  const latencyPenaltyBps = lagMs > 5_000 ? Math.min(25, (lagMs / 60_000) * 1.5) : 0;
  const appliedImpactBps =
    input.syntheticImpactBpsOverride !== undefined && Number.isFinite(input.syntheticImpactBpsOverride)
      ? Math.max(0, input.syntheticImpactBpsOverride)
      : Number((latencyPenaltyBps + 0.5 * appliedSpreadBps).toFixed(6));

  const slippageSource: SlippageSource = 'PAPER_SYNTHETIC_HEURISTIC';

  // Round-trip taker fees from frozen entry snapshot
  const feeBps = Number((2 * snap.takerFeeBps).toFixed(6));
  const appliedFundingBps = computeSignedFundingBps(
    snap.marketType,
    input.side,
    input.fundingIntervalRates
  );

  const grossReturnBps = d * ((input.exitPrice - input.entryPrice) / input.entryPrice) * 10_000;
  const grossPnlUsd = qtyBase * d * (input.exitPrice - input.entryPrice);

  const feeUsd = (input.notionalUsd * feeBps) / 10_000;
  const spreadUsd = (input.notionalUsd * appliedSpreadBps) / 10_000;
  const impactUsd = (input.notionalUsd * appliedImpactBps) / 10_000;
  const fundingUsd = (input.notionalUsd * appliedFundingBps) / 10_000;

  const grossPnlMicro = roundToMicroUnits(grossPnlUsd);
  const feeMicro = roundToMicroUnits(feeUsd);
  const spreadMicro = roundToMicroUnits(spreadUsd);
  const impactMicro = roundToMicroUnits(impactUsd);
  const fundingMicro = roundToMicroUnits(fundingUsd);
  const borrowMicro = 0n;
  const netPnlMicro =
    grossPnlMicro - feeMicro - spreadMicro - impactMicro - fundingMicro - borrowMicro;

  const modeledRoundTripBps = Number((2 * snap.takerFeeBps + snap.quotedSpreadBps).toFixed(6));
  const realizedTotalCostBps = feeBps + appliedSpreadBps + appliedImpactBps + appliedFundingBps;
  const costDriftBps = Number((realizedTotalCostBps - modeledRoundTripBps).toFixed(4));
  const driftAlert = costDriftBps > 5.0;

  return {
    accountingModel: input.accountingModel,
    spreadSource,
    slippageSource,
    entryBookTsUtc: entryMeasured?.tsUtc ?? null,
    exitBookTsUtc: exitMeasured?.tsUtc ?? null,
    qtyBase,
    qtyMicro: roundToMicroUnits(qtyBase),
    entryPriceMicro: roundToMicroUnits(input.entryPrice),
    exitPriceMicro: roundToMicroUnits(input.exitPrice),
    notionalMicro: roundToMicroUnits(input.notionalUsd),
    arrivalMidReturnBps: Number(grossReturnBps.toFixed(6)),
    entryShortfallBps: 0,
    exitShortfallBps: 0,
    totalShortfallBps: 0,
    realizedGrossReturnBps: Number(grossReturnBps.toFixed(6)),
    modeledRoundTripBps,
    feeBps,
    appliedSpreadBps,
    appliedImpactBps,
    appliedFundingBps,
    costDriftBps,
    driftAlert,
    grossPnlMicro,
    feeMicro,
    spreadMicro,
    impactMicro,
    fundingMicro,
    borrowMicro,
    netPnlMicro,
  };
}

/**
 * EXECUTED_FILL Settlement Accounting (HERMES-T3B3.1-P1-003 & §5.3 Example 2):
 * Common denominator = entryArrivalMidPrice (P_mid_in) for ALL return & shortfall bps terms:
 *   R_mid  = d * (P_mid_out - P_mid_in) / P_mid_in * 10_000
 *   IS_in  = d * (P_fill_in - P_mid_in) / P_mid_in * 10_000
 *   IS_out = d * (P_mid_out - P_fill_out) / P_mid_in * 10_000
 *   R_fill = d * (P_fill_out - P_fill_in) / P_mid_in * 10_000 === R_mid - (IS_in + IS_out)
 * Ledger spread_micro = 0n and impact_micro = 0n (zero double-counting).
 */
export function computeExecutedFillSettlement(
  input: ExecutedFillSettlementInput
): AuthoritativeSettlementAccounting {
  if (
    !Number.isFinite(input.entryArrivalMidPrice) ||
    input.entryArrivalMidPrice <= 0 ||
    !Number.isFinite(input.entryFillPrice) ||
    input.entryFillPrice <= 0 ||
    !Number.isFinite(input.exitArrivalMidPrice) ||
    input.exitArrivalMidPrice <= 0 ||
    !Number.isFinite(input.exitFillPrice) ||
    input.exitFillPrice <= 0 ||
    !Number.isFinite(input.notionalUsd) ||
    input.notionalUsd <= 0
  ) {
    throw new Error('INVALID_EXECUTED_FILL_INPUTS');
  }

  const d = input.side === 'BUY' ? 1 : -1;
  const pMidIn = input.entryArrivalMidPrice;
  const qtyBase = input.notionalUsd / pMidIn;

  const arrivalMidReturnBps = (d * (input.exitArrivalMidPrice - pMidIn) / pMidIn) * 10_000;
  const entryShortfallBps = (d * (input.entryFillPrice - pMidIn) / pMidIn) * 10_000;
  const exitShortfallBps = (d * (input.exitArrivalMidPrice - input.exitFillPrice) / pMidIn) * 10_000;
  const totalShortfallBps = entryShortfallBps + exitShortfallBps;
  const realizedGrossReturnBps = (d * (input.exitFillPrice - input.entryFillPrice) / pMidIn) * 10_000;

  const feeBps = Math.max(0, input.totalFeeBps);
  const appliedFundingBps = computeSignedFundingBps(
    input.marketType,
    input.side,
    input.fundingIntervalRates
  );

  // Fill-to-fill gross P&L already embeds spread and slippage
  const grossPnlUsd = qtyBase * d * (input.exitFillPrice - input.entryFillPrice);
  const feeUsd = (input.notionalUsd * feeBps) / 10_000;
  const fundingUsd = (input.notionalUsd * appliedFundingBps) / 10_000;

  const grossPnlMicro = roundToMicroUnits(grossPnlUsd);
  const feeMicro = roundToMicroUnits(feeUsd);
  const spreadMicro = 0n;
  const impactMicro = 0n;
  const fundingMicro = roundToMicroUnits(fundingUsd);
  const borrowMicro = 0n;
  const netPnlMicro = grossPnlMicro - feeMicro - fundingMicro - borrowMicro;

  const modeledRoundTripBps = Number(feeBps.toFixed(6));
  const costDriftBps = Number((totalShortfallBps + appliedFundingBps).toFixed(4));
  const driftAlert = costDriftBps > 5.0;

  return {
    accountingModel: 'EXECUTED_FILL',
    spreadSource: 'EMBEDDED_IN_EXECUTED_FILL',
    slippageSource: 'EXCHANGE_FILL_SHORTFALL',
    entryBookTsUtc: null,
    exitBookTsUtc: null,
    qtyBase,
    qtyMicro: roundToMicroUnits(qtyBase),
    entryPriceMicro: roundToMicroUnits(input.entryFillPrice),
    exitPriceMicro: roundToMicroUnits(input.exitFillPrice),
    notionalMicro: roundToMicroUnits(input.notionalUsd),
    arrivalMidReturnBps,
    entryShortfallBps,
    exitShortfallBps,
    totalShortfallBps,
    realizedGrossReturnBps,
    modeledRoundTripBps,
    feeBps,
    appliedSpreadBps: 0,
    appliedImpactBps: 0,
    appliedFundingBps,
    costDriftBps,
    driftAlert,
    grossPnlMicro,
    feeMicro,
    spreadMicro,
    impactMicro,
    fundingMicro,
    borrowMicro,
    netPnlMicro,
  };
}
