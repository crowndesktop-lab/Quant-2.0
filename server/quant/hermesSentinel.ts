import crypto from 'node:crypto';
import { computeConservativeSlippageBps } from './genomeEvaluator.js';

export type SentinelVerdict = 'APPROVE' | 'REJECT' | 'DEFER';

export type SentinelCheckStatus = 'PASS' | 'DEFER' | 'REJECT';

export interface SentinelCheckResult {
  dimension:
    | 'INDEPENDENCE'
    | 'SIGNAL_INTEGRITY'
    | 'DATA_QUALITY'
    | 'COST_PROVENANCE'
    | 'COST_DRIFT'
    | 'EXPECTED_EDGE_AFTER_COSTS'
    | 'REGIME_SUITABILITY'
    | 'PORTFOLIO_RISK'
    | 'STATISTICAL_EVIDENCE';
  status: SentinelCheckStatus;
  code: string;
  detail: string;
  observed?: Record<string, number | string | boolean | null>;
}

export interface SentinelAuditInput {
  symbol: string;
  side: 'BUY' | 'SELL' | 'NONE';
  timeframe: string;
  barIntervalMs: number;
  entryPrice: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  atr14: number;
  /** Strictly calibrated probability in (0, 1); raw AST scores must never be passed as calibrated */
  calibratedWinProb: number;
  probabilityIsCalibrated: boolean;
  closedBarsEvaluated: number;
  lastClosedBarTsUtc: number | null;
  nowUtcMs?: number;
  /** Execution cost provenance */
  costScheduleValid: boolean;
  costScheduleReasonCode: string;
  calibratedFromLiveBook: boolean;
  takerFeeBps: number;
  quotedSpreadBps: number;
  advUsd: number;
  fundingRateBps8h: number;
  expectedHoldingHours?: number;
  orderNotionalUsd?: number;
  /** Realized execution cost drift telemetry */
  hasActiveCostDriftAlert: boolean;
  meanCostDriftBps?: number;
  /** Regime & portfolio context */
  regimeAllowed: boolean;
  hmmPStress: number;
  hrpEntryAllowed: boolean;
  hrpMultiplier: number;
  /** Strategy statistical provenance */
  championApproved: boolean;
  championPbo?: number | null;
  championDsr?: number | null;
  /** Anti-self-approval safeguard: Sentinel must never approve its own research */
  proposedBySentinel?: boolean;
}

export interface SentinelAuditReport {
  auditId: string;
  auditedAtUtc: string;
  verdict: SentinelVerdict;
  symbol: string;
  side: 'BUY' | 'SELL' | 'NONE';
  timeframe: string;
  roundTripCostBps: number;
  estimatedSlippageBpsPerSide: number;
  tpDistanceBps: number;
  slDistanceBps: number;
  netExpectedEdgeBps: number;
  blockingCodes: string[];
  deferCodes: string[];
  checks: SentinelCheckResult[];
  summary: string;
}

/**
 * HERMES SENTINEL — Independent Decision-Auditing Engine (Quant Intelligence 3.0 Phase 7)
 *
 * Strictly stateless, deterministic, and fail-closed.
 * - Cannot approve its own proposals.
 * - Rejects unverified/offline cost schedules, active execution-cost drift alerts,
 *   negative net expected edge after costs, blocked HRP risk, or broken geometry.
 * - Defers under high HMM stress, uncalibrated probability estimates, or razor-thin edge.
 */
export function evaluateHermesSentinel(input: SentinelAuditInput): SentinelAuditReport {
  const nowMs = input.nowUtcMs ?? Date.now();
  const auditId = `sent_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
  const checks: SentinelCheckResult[] = [];

  // 0. Independence Guard (Sentinel must never approve its own research)
  if (input.proposedBySentinel) {
    checks.push({
      dimension: 'INDEPENDENCE',
      status: 'REJECT',
      code: 'SENTINEL_SELF_APPROVAL_PROHIBITED',
      detail: 'Sentinel cannot audit or approve research or signals proposed by itself.',
    });
  } else {
    checks.push({
      dimension: 'INDEPENDENCE',
      status: 'PASS',
      code: 'INDEPENDENT_AUDIT_VERIFIED',
      detail: 'Signal proposal originated outside Sentinel.',
    });
  }

  // 1. Signal Geometry & Integrity
  const validSide = input.side === 'BUY' || input.side === 'SELL';
  const validPrices =
    Number.isFinite(input.entryPrice) &&
    input.entryPrice > 0 &&
    Number.isFinite(input.takeProfitPrice) &&
    input.takeProfitPrice > 0 &&
    Number.isFinite(input.stopLossPrice) &&
    input.stopLossPrice > 0 &&
    Number.isFinite(input.atr14) &&
    input.atr14 > 0;

  const geometryConsistent =
    validSide &&
    validPrices &&
    (input.side === 'BUY'
      ? input.takeProfitPrice > input.entryPrice && input.stopLossPrice < input.entryPrice
      : input.takeProfitPrice < input.entryPrice && input.stopLossPrice > input.entryPrice);

  const tpDistanceBps =
    validPrices && input.entryPrice > 0
      ? (Math.abs(input.takeProfitPrice - input.entryPrice) / input.entryPrice) * 10_000
      : 0;
  const slDistanceBps =
    validPrices && input.entryPrice > 0
      ? (Math.abs(input.entryPrice - input.stopLossPrice) / input.entryPrice) * 10_000
      : 0;

  if (!geometryConsistent || tpDistanceBps <= 0 || slDistanceBps <= 0) {
    checks.push({
      dimension: 'SIGNAL_INTEGRITY',
      status: 'REJECT',
      code: 'INVALID_SIGNAL_GEOMETRY',
      detail: 'Signal side, entry, take-profit, or stop-loss geometry is invalid or non-finite.',
      observed: {
        side: input.side,
        entryPrice: input.entryPrice,
        tpDistanceBps: Number(tpDistanceBps.toFixed(2)),
        slDistanceBps: Number(slDistanceBps.toFixed(2)),
      },
    });
  } else {
    checks.push({
      dimension: 'SIGNAL_INTEGRITY',
      status: 'PASS',
      code: 'SIGNAL_GEOMETRY_VALID',
      detail: `TP ${tpDistanceBps.toFixed(1)} bps / SL ${slDistanceBps.toFixed(1)} bps (R:R ${(tpDistanceBps / slDistanceBps).toFixed(2)}).`,
      observed: {
        tpDistanceBps: Number(tpDistanceBps.toFixed(2)),
        slDistanceBps: Number(slDistanceBps.toFixed(2)),
      },
    });
  }

  // 2. Data Quality & Freshness
  const barAgeMs =
    input.lastClosedBarTsUtc !== null && Number.isFinite(input.lastClosedBarTsUtc)
      ? Math.max(0, nowMs - input.lastClosedBarTsUtc)
      : Infinity;
  const maxAllowedBarAgeMs = Math.max(input.barIntervalMs * 3, 2 * 60 * 60_000);

  if (input.closedBarsEvaluated < 35) {
    checks.push({
      dimension: 'DATA_QUALITY',
      status: 'REJECT',
      code: 'INSUFFICIENT_CLOSED_BARS',
      detail: `Only ${input.closedBarsEvaluated} closed bars evaluated (minimum 35 required).`,
      observed: { closedBarsEvaluated: input.closedBarsEvaluated },
    });
  } else if (!Number.isFinite(barAgeMs) || barAgeMs > maxAllowedBarAgeMs) {
    checks.push({
      dimension: 'DATA_QUALITY',
      status: 'DEFER',
      code: 'STALE_MARKET_DATA',
      detail: `Latest closed bar age (${Number.isFinite(barAgeMs) ? `${Math.round(barAgeMs / 60_000)}m` : 'unknown'}) exceeds freshness budget.`,
      observed: { barAgeMinutes: Number.isFinite(barAgeMs) ? Math.round(barAgeMs / 60_000) : null },
    });
  } else {
    checks.push({
      dimension: 'DATA_QUALITY',
      status: 'PASS',
      code: 'CLOSED_BARS_FRESH',
      detail: `${input.closedBarsEvaluated} closed bars verified; latest bar age ${Math.round(barAgeMs / 60_000)}m.`,
      observed: { closedBarsEvaluated: input.closedBarsEvaluated, barAgeMinutes: Math.round(barAgeMs / 60_000) },
    });
  }

  // 3. Execution Cost Provenance (Fail-Closed)
  if (!input.costScheduleValid || !input.calibratedFromLiveBook) {
    checks.push({
      dimension: 'COST_PROVENANCE',
      status: 'REJECT',
      code: !input.costScheduleValid ? 'COST_SCHEDULE_UNVERIFIED' : 'COST_NOT_LIVE_BOOK_CALIBRATED',
      detail: `Verified live-book cost schedule required (status=${input.costScheduleReasonCode}, liveBook=${input.calibratedFromLiveBook}).`,
      observed: {
        costScheduleValid: input.costScheduleValid,
        calibratedFromLiveBook: input.calibratedFromLiveBook,
        reasonCode: input.costScheduleReasonCode,
      },
    });
  } else {
    checks.push({
      dimension: 'COST_PROVENANCE',
      status: 'PASS',
      code: 'COST_SCHEDULE_LIVE_VERIFIED',
      detail: `Live-book verified schedule (${input.takerFeeBps.toFixed(2)} bps taker, ${input.quotedSpreadBps.toFixed(2)} bps spread).`,
    });
  }

  // 4. Execution Cost Drift Guard
  if (input.hasActiveCostDriftAlert) {
    checks.push({
      dimension: 'COST_DRIFT',
      status: 'REJECT',
      code: 'EXECUTION_COST_DRIFT_HALT',
      detail: `Active execution cost drift alert detected (mean drift ${Number(input.meanCostDriftBps ?? 0).toFixed(2)} bps). Recalibrate schedule before admitting new signals.`,
      observed: { meanCostDriftBps: Number(input.meanCostDriftBps ?? 0) },
    });
  } else {
    checks.push({
      dimension: 'COST_DRIFT',
      status: 'PASS',
      code: 'COST_DRIFT_WITHIN_BOUNDS',
      detail: 'Realized execution cost forensics show no active drift halt.',
    });
  }

  // 5. Expected Edge After Conservative Costs
  const orderNotionalUsd = input.orderNotionalUsd ?? 10_000;
  const estSlippagePerSide = computeConservativeSlippageBps(
    Math.max(0, input.quotedSpreadBps),
    Math.max(10_000, input.advUsd),
    orderNotionalUsd
  );
  const holdingHours = Math.max(0, input.expectedHoldingHours ?? (input.barIntervalMs * 12) / 3_600_000);
  const fundingBps = Math.abs(input.fundingRateBps8h) * (holdingHours / 8);
  const roundTripCostBps =
    2 * Math.max(0, input.takerFeeBps) +
    Math.max(0, input.quotedSpreadBps) +
    2 * estSlippagePerSide +
    fundingBps;

  const pWin = Number.isFinite(input.calibratedWinProb)
    ? Math.max(0.01, Math.min(0.99, input.calibratedWinProb))
    : 0.5;
  const grossExpectedBps = pWin * tpDistanceBps - (1 - pWin) * slDistanceBps;
  const netExpectedEdgeBps = grossExpectedBps - roundTripCostBps;

  if (!Number.isFinite(netExpectedEdgeBps) || netExpectedEdgeBps <= 0) {
    checks.push({
      dimension: 'EXPECTED_EDGE_AFTER_COSTS',
      status: 'REJECT',
      code: 'NEGATIVE_NET_EXPECTED_EDGE',
      detail: `Net expected edge ${netExpectedEdgeBps.toFixed(2)} bps after ${roundTripCostBps.toFixed(2)} bps round-trip cost is non-positive.`,
      observed: {
        pWin: Number(pWin.toFixed(4)),
        grossExpectedBps: Number(grossExpectedBps.toFixed(2)),
        roundTripCostBps: Number(roundTripCostBps.toFixed(2)),
        netExpectedEdgeBps: Number(netExpectedEdgeBps.toFixed(2)),
      },
    });
  } else if (netExpectedEdgeBps < 3.0) {
    checks.push({
      dimension: 'EXPECTED_EDGE_AFTER_COSTS',
      status: 'DEFER',
      code: 'THIN_NET_EXPECTED_EDGE',
      detail: `Net expected edge ${netExpectedEdgeBps.toFixed(2)} bps is below conservative 3.0 bps safety buffer.`,
      observed: {
        roundTripCostBps: Number(roundTripCostBps.toFixed(2)),
        netExpectedEdgeBps: Number(netExpectedEdgeBps.toFixed(2)),
      },
    });
  } else {
    checks.push({
      dimension: 'EXPECTED_EDGE_AFTER_COSTS',
      status: 'PASS',
      code: 'POSITIVE_NET_EDGE_VERIFIED',
      detail: `Net expected edge +${netExpectedEdgeBps.toFixed(2)} bps after ${roundTripCostBps.toFixed(2)} bps conservative round-trip costs.`,
      observed: {
        roundTripCostBps: Number(roundTripCostBps.toFixed(2)),
        netExpectedEdgeBps: Number(netExpectedEdgeBps.toFixed(2)),
      },
    });
  }

  // 6. Regime Suitability
  if (!input.regimeAllowed) {
    checks.push({
      dimension: 'REGIME_SUITABILITY',
      status: 'REJECT',
      code: 'REGIME_FILTER_DISALLOWED',
      detail: 'Current causal volatility/trend regime is excluded by strategy regime specification.',
    });
  } else if (Number.isFinite(input.hmmPStress) && input.hmmPStress >= 0.72) {
    checks.push({
      dimension: 'REGIME_SUITABILITY',
      status: 'DEFER',
      code: 'HMM_HIGH_STRESS_DEFER',
      detail: `Causal HMM stress probability ${(input.hmmPStress * 100).toFixed(1)}% exceeds 72% stress deferral threshold.`,
      observed: { hmmPStress: Number(input.hmmPStress.toFixed(4)) },
    });
  } else {
    checks.push({
      dimension: 'REGIME_SUITABILITY',
      status: 'PASS',
      code: 'REGIME_COMPATIBLE',
      detail: `Regime permitted (HMM stress ${(Math.max(0, input.hmmPStress) * 100).toFixed(1)}%).`,
    });
  }

  // 7. Portfolio Risk & HRP Allocation Gate
  if (!input.hrpEntryAllowed || !Number.isFinite(input.hrpMultiplier) || input.hrpMultiplier <= 0) {
    checks.push({
      dimension: 'PORTFOLIO_RISK',
      status: 'REJECT',
      code: 'HRP_PORTFOLIO_RISK_BLOCKED',
      detail: `HRP risk gate blocked entry (entryAllowed=${input.hrpEntryAllowed}, mult=${input.hrpMultiplier}).`,
      observed: { hrpEntryAllowed: input.hrpEntryAllowed, hrpMultiplier: input.hrpMultiplier },
    });
  } else {
    checks.push({
      dimension: 'PORTFOLIO_RISK',
      status: 'PASS',
      code: 'HRP_RISK_WITHIN_BUDGET',
      detail: `HRP risk multiplier ${input.hrpMultiplier.toFixed(3)}x approved.`,
    });
  }

  // 8. Statistical Evidence & Calibration Honesty
  if (!input.probabilityIsCalibrated) {
    checks.push({
      dimension: 'STATISTICAL_EVIDENCE',
      status: 'DEFER',
      code: 'UNCALIBRATED_PROBABILITY_ESTIMATE',
      detail: 'Probability estimate is not backed by an out-of-sample Platt/Isotonic calibrator.',
    });
  } else if (
    input.championApproved &&
    ((typeof input.championPbo === 'number' && input.championPbo > 0.5) ||
      (typeof input.championDsr === 'number' && input.championDsr < 0.95))
  ) {
    checks.push({
      dimension: 'STATISTICAL_EVIDENCE',
      status: 'REJECT',
      code: 'CHAMPION_STATISTICAL_GATE_BREACHED',
      detail: `Champion statistical evidence invalid (PBO=${input.championPbo ?? 'n/a'}, DSR=${input.championDsr ?? 'n/a'}).`,
    });
  } else {
    checks.push({
      dimension: 'STATISTICAL_EVIDENCE',
      status: 'PASS',
      code: 'CALIBRATED_STATISTICAL_EVIDENCE',
      detail: `Calibrated probability ${(pWin * 100).toFixed(1)}% verified.`,
    });
  }

  const blockingCodes = checks.filter((c) => c.status === 'REJECT').map((c) => c.code);
  const deferCodes = checks.filter((c) => c.status === 'DEFER').map((c) => c.code);
  const verdict: SentinelVerdict =
    blockingCodes.length > 0 ? 'REJECT' : deferCodes.length > 0 ? 'DEFER' : 'APPROVE';

  const summary =
    verdict === 'APPROVE'
      ? `Sentinel APPROVED ${input.symbol} ${input.side} (+${netExpectedEdgeBps.toFixed(1)} bps net edge after ${roundTripCostBps.toFixed(1)} bps costs).`
      : verdict === 'REJECT'
        ? `Sentinel REJECTED ${input.symbol} ${input.side}: ${blockingCodes.join(', ')}.`
        : `Sentinel DEFERRED ${input.symbol} ${input.side}: ${deferCodes.join(', ')}.`;

  return {
    auditId,
    auditedAtUtc: new Date(nowMs).toISOString(),
    verdict,
    symbol: input.symbol,
    side: input.side,
    timeframe: input.timeframe,
    roundTripCostBps: Number(roundTripCostBps.toFixed(4)),
    estimatedSlippageBpsPerSide: Number(estSlippagePerSide.toFixed(4)),
    tpDistanceBps: Number(tpDistanceBps.toFixed(2)),
    slDistanceBps: Number(slDistanceBps.toFixed(2)),
    netExpectedEdgeBps: Number(netExpectedEdgeBps.toFixed(2)),
    blockingCodes,
    deferCodes,
    checks,
    summary,
  };
}
