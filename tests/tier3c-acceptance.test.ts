import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import express from 'express';

import {
  DEFAULT_V4_STARTING_EQUITY_MICRO,
  EntryCostSnapshot,
  QUANT_DB_SCHEMA_VERSION,
  QuantDatabase,
  V4_PAPER_ACCOUNT_ID,
} from '../server/db/database.js';
import {
  QuiescenceError,
  UnifiedBackupService,
  WriteQuiescenceGate,
} from '../server/db/quiescenceBackup.js';
import {
  computeClosedBarSettlement,
  computeExecutedFillSettlement,
} from '../server/quant/accounting.js';
import {
  MAX_CUSUM_LOOKBACK,
  computeCusumCheckpointHash,
  runConvergentCusumFilter,
  validateCusumCheckpoint,
} from '../server/quant/labeling.js';
import { computeHrpPortfolioRisk } from '../server/quant/portfolio.js';
import {
  ClosedBarInput,
  evaluateCanonicalClosedBarSignal,
  evaluateClosedBarTripleBarrierExit,
  synchronizeMultiSymbolClosedBars,
} from '../server/quant/signalEngine.js';
import {
  computePboBruteForceOracle,
  computePboCscv,
} from '../server/quant/validation.js';
import { computeCausalVolatilitySeries } from '../server/quant/volatility.js';
import { parseServerEnv } from '../src/server/env.js';
import { HermesAuthService } from '../src/server/security.js';
import { HermesSqliteStore } from '../src/server/sqliteStore.js';

function makeSnapshot(overrides: Partial<EntryCostSnapshot> = {}): EntryCostSnapshot {
  const nowIso = new Date().toISOString();
  return {
    scheduleId: 'vcs_BINANCE_SPOT_BTCUSDT',
    scheduleHash: 'a'.repeat(64),
    exchange: 'BINANCE',
    marketType: 'SPOT',
    symbol: 'BTC/USDT',
    makerFeeBps: 2.0,
    takerFeeBps: 4.0,
    quotedSpreadBps: 1.5,
    advUsd: 1_500_000_000,
    fundingRateBps8h: 0,
    verifiedAtUtc: nowIso,
    capturedAtUtc: nowIso,
    ...overrides,
  };
}

function makeDeterministicClosedBars(count: number, opts?: {
  startTs?: number;
  intervalMs?: number;
  startPrice?: number;
  seed?: number;
  vol?: number;
}): ClosedBarInput[] {
  const startTs = opts?.startTs ?? 1_700_000_000_000;
  const intervalMs = opts?.intervalMs ?? 3_600_000;
  const vol = opts?.vol ?? 0.01;
  let price = opts?.startPrice ?? 50_000;
  let s = (opts?.seed ?? 1337) >>> 0;
  const rand = () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const bars: ClosedBarInput[] = [];
  for (let i = 0; i < count; i++) {
    const open = price;
    const r = (rand() - 0.5) * 2 * vol + Math.sin(i * 0.27) * (vol * 0.6);
    const close = Math.max(1, open * Math.exp(r));
    const high = Math.max(open, close) * (1 + rand() * vol * 0.5);
    const low = Math.max(0.5, Math.min(open, close) * (1 - rand() * vol * 0.5));
    const openTs = startTs + i * intervalMs;
    bars.push({
      ts_utc: openTs,
      closeTimeMs: openTs + intervalMs,
      open,
      high,
      low,
      close,
      volume: 100 + rand() * 500,
    });
    price = close;
  }
  return bars;
}

// ============================================================================
// AT-01 & AT-02: Atomic Settlement Rollback & Deterministic Idempotency
// ============================================================================

test('AT-01 & AT-02: Atomic signal settlement rolls back cleanly on mid-tx fault and replays idempotently without duplicates', () => {
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const entryTs = 1_700_000_000_000;
    const expiryTs = entryTs + 3_600_000;

    // Create signal atomically
    const c1 = db.createSignalAtomically({
      idempotencyKey: 'at01-create-1',
      symbol: 'BTC/USDT',
      side: 'BUY',
      timeframe: '15m',
      strategyName: 'Hermes-Test-15M',
      entryCandleOpenTsUtc: entryTs,
      verticalExpiryOpenTsUtc: expiryTs,
      entryPrice: 60_000,
      ptPrice: 61_200,
      slPrice: 59_000,
      baseRiskFraction: 0.05,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: makeSnapshot(),
    });
    assert.equal(c1.admitted, true);
    assert.equal(c1.replayed, false);
    assert.ok(c1.signal);
    const sigId = c1.signal!.signal_id;

    // AT-02: Idempotent creation replay returns exact same signal_id and zero duplicate rows
    const c2 = db.createSignalAtomically({
      idempotencyKey: 'at01-create-1',
      symbol: 'BTC/USDT',
      side: 'BUY',
      timeframe: '15m',
      strategyName: 'Hermes-Test-15M',
      entryCandleOpenTsUtc: entryTs,
      verticalExpiryOpenTsUtc: expiryTs,
      entryPrice: 60_000,
      ptPrice: 61_200,
      slPrice: 59_000,
      baseRiskFraction: 0.05,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: makeSnapshot(),
    });
    assert.equal(c2.replayed, true);
    assert.equal(c2.signal!.signal_id, sigId);

    // AT-01: Inject crash fault AFTER ledger_entries insert and BEFORE execution_cost_forensics insert
    assert.throws(() => {
      db.settleSignalAtomically({
        signalId: sigId,
        idempotencyKey: 'at01-settle-1',
        exitReason: 'PROFIT_TAKE',
        exitCandleOpenTsUtc: expiryTs,
        closedBarInput: {
          accountingModel: 'CLOSED_BAR_CLOSE',
          mode: 'LIVE_PAPER',
          exitPrice: 61_200,
          entryBarCloseTsMs: entryTs + 900_000,
          exitBarCloseTsMs: expiryTs + 900_000,
          exitBook: { bid: 61_195, ask: 61_205, observedAtUtcMs: expiryTs + 900_500 },
        },
        onAfterLedgerInsertForTestOnly: () => {
          throw new Error('INJECTED_CRASH_AFTER_LEDGER');
        },
      });
    }, /INJECTED_CRASH_AFTER_LEDGER/);

    // Verify 100% rollback: signal still PENDING, 0 ledger entries, 0 forensics, 0 lifecycle events
    const afterFault = db.getSignalRecordById(sigId)!;
    assert.equal(afterFault.status, 'PENDING');
    assert.equal(afterFault.transition_event_id, null);
    assert.equal(db.listLedgerEntries(V4_PAPER_ACCOUNT_ID, 20).length, 0);
    assert.equal(db.getExecutionCostForensicsSummary(undefined, 20).totalRecords, 0);
    const raw = db.getRawDatabaseForTestOnly();
    assert.equal(
      (raw.prepare('SELECT COUNT(*) AS c FROM signal_lifecycle_events WHERE signal_id = ?').get(sigId) as { c: number }).c,
      0
    );

    // Clean atomic settlement succeeds and writes all 4 tables atomically
    const s1 = db.settleSignalAtomically({
      signalId: sigId,
      idempotencyKey: 'at01-settle-1',
      exitReason: 'PROFIT_TAKE',
      exitCandleOpenTsUtc: expiryTs,
      closedBarInput: {
        accountingModel: 'CLOSED_BAR_CLOSE',
        mode: 'LIVE_PAPER',
        exitPrice: 61_200,
        entryBarCloseTsMs: entryTs + 900_000,
        exitBarCloseTsMs: expiryTs + 900_000,
        exitBook: { bid: 61_195, ask: 61_205, observedAtUtcMs: expiryTs + 900_500 },
      },
    });
    assert.equal(s1.settled, true);
    assert.equal(s1.replayed, false);
    assert.equal(s1.signal.status, 'SETTLED');
    assert.ok(s1.ledgerEntryId);
    assert.ok(s1.forensicId);
    assert.ok(s1.lifecycleEventId);

    // AT-02: Replaying settlement returns idempotent replay with exact 1 ledger + 1 forensic row
    const s2 = db.settleSignalAtomically({
      signalId: sigId,
      idempotencyKey: 'at01-settle-1',
      exitReason: 'PROFIT_TAKE',
      exitCandleOpenTsUtc: expiryTs,
      closedBarInput: {
        accountingModel: 'CLOSED_BAR_CLOSE',
        mode: 'LIVE_PAPER',
        exitPrice: 61_200,
        entryBarCloseTsMs: entryTs + 900_000,
        exitBarCloseTsMs: expiryTs + 900_000,
      },
    });
    assert.equal(s2.replayed, true);
    assert.equal(s2.ledgerEntryId, s1.ledgerEntryId);
    assert.equal(db.listLedgerEntries(V4_PAPER_ACCOUNT_ID, 20).length, 1);
    assert.equal(db.getExecutionCostForensicsSummary(undefined, 20).totalRecords, 1);

    // Ledger conservation exact to 0n micro-USD
    const conservation = db.verifyAccountLedgerConservation(
      V4_PAPER_ACCOUNT_ID,
      DEFAULT_V4_STARTING_EQUITY_MICRO
    );
    assert.equal(conservation.conserved, true);
    assert.equal(conservation.driftMicro, 0n);
  } finally {
    db.close();
  }
});

// ============================================================================
// AT-03, AT-04, AT-05: Canonical Closed-Bar-Only Signals & Triple-Barrier Exits
// ============================================================================

test('AT-03 & AT-04: Canonical evaluator strips open in-progress bars and matches historical/live parity bit-for-bit', () => {
  const intervalMs = 900_000;
  const closedBars = makeDeterministicClosedBars(80, { intervalMs, seed: 404 });
  const lastClosedCloseMs = closedBars[closedBars.length - 1]!.closeTimeMs!;

  // Append an open in-progress bar with an extreme fake spike
  const withOpenSpike: ClosedBarInput[] = [
    ...closedBars,
    {
      ts_utc: lastClosedCloseMs,
      closeTimeMs: lastClosedCloseMs + intervalMs,
      open: 50_000,
      high: 999_999,
      low: 1,
      close: 950_000,
      volume: 100_000,
    },
  ];

  const evalHistorical = evaluateCanonicalClosedBarSignal({
    bars: closedBars,
    barIntervalMs: intervalMs,
    nowUtcMs: lastClosedCloseMs,
  });
  const evalLiveWithOpenBar = evaluateCanonicalClosedBarSignal({
    bars: withOpenSpike,
    barIntervalMs: intervalMs,
    nowUtcMs: lastClosedCloseMs + 120_000, // mid-candle: open bar NOT closed yet
  });

  assert.equal(evalLiveWithOpenBar.droppedOpenBars, 1);
  assert.equal(evalLiveWithOpenBar.closedBarsEvaluated, closedBars.length);
  assert.equal(evalLiveWithOpenBar.score, evalHistorical.score);
  assert.equal(evalLiveWithOpenBar.discreteSide, evalHistorical.discreteSide);
  assert.equal(evalLiveWithOpenBar.lastClosedBarOpenTsUtc, evalHistorical.lastClosedBarOpenTsUtc);
});

test('AT-05: Closed-bar Triple-Barrier exit monitor honors frozen barriers, conservative TIE_STOP_LOSS, and VERTICAL_TIMEOUT', () => {
  const baseTs = 1_700_000_000_000;
  const step = 900_000;

  // Same-bar PT & SL breach -> conservative TIE_STOP_LOSS
  const tie = evaluateClosedBarTripleBarrierExit({
    side: 'BUY',
    entryCandleOpenTsUtc: baseTs,
    verticalExpiryOpenTsUtc: baseTs + 4 * step,
    ptPrice: 105,
    slPrice: 95,
    closedBars: [
      { ts_utc: baseTs + step, open: 100, high: 108, low: 92, close: 106, volume: 10 },
    ],
  });
  assert.equal(tie.triggered, true);
  assert.equal(tie.exitReason, 'TIE_STOP_LOSS');
  assert.equal(tie.exitPrice, 95);

  // Clean PT hit
  const pt = evaluateClosedBarTripleBarrierExit({
    side: 'SELL',
    entryCandleOpenTsUtc: baseTs,
    verticalExpiryOpenTsUtc: baseTs + 4 * step,
    ptPrice: 95,
    slPrice: 105,
    closedBars: [
      { ts_utc: baseTs + step, open: 100, high: 102, low: 94, close: 96, volume: 10 },
    ],
  });
  assert.equal(pt.triggered, true);
  assert.equal(pt.exitReason, 'PROFIT_TAKE');
  assert.equal(pt.exitPrice, 95);

  // Vertical timeout
  const vt = evaluateClosedBarTripleBarrierExit({
    side: 'BUY',
    entryCandleOpenTsUtc: baseTs,
    verticalExpiryOpenTsUtc: baseTs + 2 * step,
    ptPrice: 120,
    slPrice: 80,
    closedBars: [
      { ts_utc: baseTs + step, open: 100, high: 102, low: 99, close: 101, volume: 10 },
      { ts_utc: baseTs + 2 * step, open: 101, high: 103, low: 100, close: 102.5, volume: 10 },
    ],
  });
  assert.equal(vt.triggered, true);
  assert.equal(vt.exitReason, 'VERTICAL_TIMEOUT');
  assert.equal(vt.exitPrice, 102.5);
});

// ============================================================================
// AT-06 & AT-23: Embargoed CSCV PBO + Brute-Force Oracle Equivalence
// ============================================================================

test('AT-06 & AT-23: Embargoed CSCV PBO matches brute-force oracle to 1e-12, enforces T_min=176, rejects NaN, and handles degenerate splits', () => {
  // 1. AT-06: Non-finite return fails closed with INVALID_NON_FINITE_RETURN
  const nanMatrix = Array.from({ length: 4 }, () => new Array(180).fill(0.001));
  nanMatrix[1]![42] = Number.NaN;
  const nanRes = computePboCscv(nanMatrix, 16, 4);
  assert.equal(nanRes.status, 'INVALID_NON_FINITE_RETURN');
  assert.equal(nanRes.pbo, 1);

  // 2. AT-06: Insufficient samples (T < 176 for S=16, E=4) fails closed with INSUFFICIENT_SAMPLES
  const shortMatrix = Array.from({ length: 4 }, (_, m) =>
    Array.from({ length: 120 }, (__, t) => Math.sin(t * 0.2 + m) * 0.01)
  );
  const shortRes = computePboCscv(shortMatrix, 16, 4);
  assert.equal(shortRes.status, 'INSUFFICIENT_SAMPLES');
  assert.equal(shortRes.pbo, 1);

  // 3. AT-06: All-zero identical variants trigger DEGENERATE_SPLITS -> fail-closed PBO = 1.0
  const flatMatrix = Array.from({ length: 4 }, () => new Array(176).fill(0));
  const flatRes = computePboCscv(flatMatrix, 16, 4);
  assert.equal(flatRes.status, 'DEGENERATE_SPLITS');
  assert.equal(flatRes.pbo, 1);

  // 4. AT-06: Full S=16, E=4, T=176 evaluates all C(16,8) = 12,870 splits
  const fullMatrix = Array.from({ length: 8 }, (_, m) =>
    Array.from({ length: 176 }, (__, t) =>
      Math.sin((t + 1) * 0.19 + m * 0.7) * 0.006 + (m === 2 ? 0.0018 : -0.0002)
    )
  );
  const fullPbo = computePboCscv(fullMatrix, 16, 4);
  assert.equal(fullPbo.status, 'OK');
  assert.equal(fullPbo.combinationsEvaluated, 12_870);
  assert.ok(fullPbo.pbo >= 0 && fullPbo.pbo <= 1);

  // 5. AT-23: Exact mathematical equivalence between prefix-sum computePboCscv and independent brute-force oracle
  const oracleMatrix = Array.from({ length: 5 }, (_, m) =>
    Array.from({ length: 112 }, (__, t) => Math.cos(t * 0.31 + m * 1.3) * 0.008 + m * 0.0003)
  );
  const fastRes = computePboCscv(oracleMatrix, 8, 4);
  const oracleRes = computePboBruteForceOracle(oracleMatrix, 8, 4);
  assert.equal(fastRes.status, 'OK');
  assert.equal(oracleRes.status, 'OK');
  assert.equal(fastRes.combinationsEvaluated, oracleRes.combinationsEvaluated);
  assert.ok(
    Math.abs(fastRes.pbo - oracleRes.pbo) < 1e-12,
    `Prefix-sum PBO (${fastRes.pbo}) diverged from brute-force oracle (${oracleRes.pbo})`
  );
  assert.ok(
    Math.abs(fastRes.medianLogit - oracleRes.medianLogit) < 1e-12,
    `Logit mismatch: ${fastRes.medianLogit} vs ${oracleRes.medianLogit}`
  );
  assert.equal(fastRes.logits.length, oracleRes.logits.length);
  for (let i = 0; i < fastRes.logits.length; i++) {
    assert.ok(
      Math.abs(fastRes.logits[i]! - oracleRes.logits[i]!) < 1e-12,
      `Split ${i} logit mismatch: ${fastRes.logits[i]} vs ${oracleRes.logits[i]}`
    );
  }
});

// ============================================================================
// AT-07: Cost Schedule SHA-256 Integrity & 30d TTL / 14d Warning (OD-5 Option B)
// ============================================================================

test('AT-07: Verified cost schedule detects SHA-256 tampering and enforces 30d hard fail-closed TTL + 14d warning', () => {
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const t0 = Date.parse('2026-10-01T00:00:00.000Z');
    db.upsertVerifiedCostSchedule({
      exchange: 'BINANCE',
      market_type: 'SPOT',
      symbol: 'BTC/USDT',
      maker_fee_bps: 2.0,
      taker_fee_bps: 4.0,
      quoted_spread_bps: 0.8,
      adv_usd: 2_000_000_000,
      funding_rate_bps_8h: 0,
      calibrated_from_live_book: true,
      verified_by: 'auditor',
      verified_at_utc: new Date(t0).toISOString(),
    });

    // Fresh (day 5): valid, no warning
    const fresh = db.resolveVerifiedCostSchedule({
      symbol: 'BTC/USDT',
      nowUtcMs: t0 + 5 * 86_400_000,
    });
    assert.equal(fresh.valid, true);
    assert.equal(fresh.reasonCode, 'OK');
    assert.equal(fresh.staleWarning, false);

    // Day 20: valid, staleWarning = true (>= 14d)
    const warn = db.resolveVerifiedCostSchedule({
      symbol: 'BTC/USDT',
      nowUtcMs: t0 + 20 * 86_400_000,
    });
    assert.equal(warn.valid, true);
    assert.equal(warn.staleWarning, true);

    // Day 31: hard fail-closed STALE_COST_SCHEDULE (> 30d)
    const stale = db.resolveVerifiedCostSchedule({
      symbol: 'BTC/USDT',
      nowUtcMs: t0 + 31 * 86_400_000,
    });
    assert.equal(stale.valid, false);
    assert.equal(stale.reasonCode, 'STALE_COST_SCHEDULE');

    // Direct SQL tamper of taker_fee_bps -> COST_HASH_MISMATCH
    db.getRawDatabaseForTestOnly()
      .prepare(`UPDATE verified_cost_schedules SET taker_fee_bps = 0.5 WHERE symbol = 'BTC/USDT'`)
      .run();
    const tampered = db.resolveVerifiedCostSchedule({
      symbol: 'BTC/USDT',
      nowUtcMs: t0 + 1 * 86_400_000,
    });
    assert.equal(tampered.valid, false);
    assert.equal(tampered.reasonCode, 'COST_HASH_MISMATCH');
  } finally {
    db.close();
  }
});

// ============================================================================
// AT-08, AT-09, AT-10, AT-30, AT-32: Cost Accounting & Common-Denominator Identity
// ============================================================================

test('AT-08, AT-09, AT-10, AT-30, AT-32: Explicit spread/slippage provenance, signed PERP funding, and EXECUTED_FILL common-denominator identity', () => {
  const snap = makeSnapshot({ marketType: 'PERP', takerFeeBps: 4.0, quotedSpreadBps: 2.0 });
  const tEntry = 1_700_000_000_000;
  const tExit = tEntry + 8 * 3_600_000;

  // 1. Live books within 5s at both entry & exit -> LIVE_BOOK_MEASURED + PAPER_SYNTHETIC_HEURISTIC + signed PERP funding
  const livePaper = computeClosedBarSettlement({
    accountingModel: 'CLOSED_BAR_CLOSE',
    mode: 'LIVE_PAPER',
    side: 'BUY',
    notionalUsd: 1000,
    entryPrice: 50_000,
    exitPrice: 50_500,
    entryBarCloseTsMs: tEntry,
    exitBarCloseTsMs: tExit,
    entryCostSnapshot: snap,
    entryBook: { bid: 49_995, ask: 50_005, observedAtUtcMs: tEntry + 500 },
    exitBook: { bid: 50_495, ask: 50_505, observedAtUtcMs: tExit + 1_000 },
    fundingIntervalRates: [0.0001], // LONG pays +1 bps -> fundingMicro > 0n
  });
  assert.equal(livePaper.spreadSource, 'LIVE_BOOK_MEASURED');
  assert.equal(livePaper.slippageSource, 'PAPER_SYNTHETIC_HEURISTIC');
  assert.ok(livePaper.appliedSpreadBps > 0);
  assert.ok(livePaper.fundingMicro > 0n);

  // 2. Stale live book (> 5s) -> falls back explicitly to FROZEN_SCHEDULE_ESTIMATE (never silent 0!)
  const staleBookFallback = computeClosedBarSettlement({
    accountingModel: 'CLOSED_BAR_CLOSE',
    mode: 'LIVE_PAPER',
    side: 'SELL',
    notionalUsd: 1000,
    entryPrice: 50_000,
    exitPrice: 49_500,
    entryBarCloseTsMs: tEntry,
    exitBarCloseTsMs: tExit,
    entryCostSnapshot: snap,
    exitBook: { bid: 49_495, ask: 49_505, observedAtUtcMs: tExit + 15_000 }, // > 5000ms stale!
    fundingIntervalRates: [0.0001], // SHORT receives positive funding -> fundingMicro < 0n
  });
  assert.equal(staleBookFallback.spreadSource, 'FROZEN_SCHEDULE_ESTIMATE');
  assert.equal(staleBookFallback.appliedSpreadBps, snap.quotedSpreadBps);
  assert.ok(staleBookFallback.fundingMicro < 0n); // Short receives funding

  // 3. AT-30: EXECUTED_FILL common-denominator P_mid_in algebraic identity: R_fill === R_mid - (IS_in + IS_out)
  for (const side of ['BUY', 'SELL'] as const) {
    const exec = computeExecutedFillSettlement({
      side,
      marketType: 'SPOT',
      notionalUsd: 2500,
      entryArrivalMidPrice: 50_000,
      entryFillPrice: side === 'BUY' ? 50_015 : 49_985,
      exitArrivalMidPrice: 50_800,
      exitFillPrice: side === 'BUY' ? 50_780 : 50_820,
      totalFeeBps: 8.0,
    });
    assert.equal(exec.accountingModel, 'EXECUTED_FILL');
    assert.equal(exec.spreadSource, 'EMBEDDED_IN_EXECUTED_FILL');
    assert.equal(exec.slippageSource, 'EXCHANGE_FILL_SHORTFALL');
    assert.equal(exec.spreadMicro, 0n); // zero double-counting
    assert.equal(exec.impactMicro, 0n); // zero double-counting
    const lhs = exec.realizedGrossReturnBps;
    const rhs = exec.arrivalMidReturnBps - (exec.entryShortfallBps + exec.exitShortfallBps);
    assert.ok(
      Math.abs(lhs - rhs) < 1e-6,
      `Common-denominator shortfall identity failed for ${side}: ${lhs} vs ${rhs}`
    );
  }
});

// ============================================================================
// AT-11 & AT-31: Two-Sided CUSUM Convergence, Widening & Tamper-Checked Checkpoints
// ============================================================================

test('AT-11 & AT-31: CUSUM requires two-sided reset convergence, fails closed on monotone drift, and verifies checkpoint integrity + O(delta) parity', () => {
  const intervalMs = 900_000;

  // 1. Oscillating series converges cleanly on both sides
  const oscBars = makeDeterministicClosedBars(320, { intervalMs, seed: 3131, vol: 0.015 });
  const vol = computeCausalVolatilitySeries({
    bars: oscBars,
    assetClass: 'CRYPTO',
    barsPerDay: 96,
    window: 21,
  });
  const closes = oscBars.map((b) => b.close);
  const timestamps = oscBars.map((b) => b.ts_utc);

  const fullRun = runConvergentCusumFilter({
    symbol: 'BTC/USDT',
    timeframe: '15m',
    closes,
    timestamps,
    sigmaCausal: vol.perBarVol,
    kCusum: 1.0,
    expectedBarIntervalMs: intervalMs,
  });
  assert.equal(fullRun.converged, true);
  assert.equal(fullRun.hasPosReset, true);
  assert.equal(fullRun.hasNegReset, true);
  assert.equal(fullRun.warning, null);
  assert.ok(fullRun.nextCheckpoint !== null);

  // 2. Persist checkpoint in SQLite, then resume O(delta) on tail bars -> exact parity!
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const splitIdx = 280;
    const prefixRun = runConvergentCusumFilter({
      symbol: 'BTC/USDT',
      timeframe: '15m',
      closes: closes.slice(0, splitIdx),
      timestamps: timestamps.slice(0, splitIdx),
      sigmaCausal: vol.perBarVol.slice(0, splitIdx),
      kCusum: 1.0,
      expectedBarIntervalMs: intervalMs,
    });
    assert.equal(prefixRun.converged, true);
    assert.ok(prefixRun.nextCheckpoint);

    db.saveCusumCheckpoint(prefixRun.nextCheckpoint!);
    const loadedCp = db.getCusumCheckpoint({
      symbol: 'BTC/USDT',
      timeframe: '15m',
      kCusum: 1.0,
      volWindow: 21,
      volEstimator: 'AUTO',
    });
    assert.ok(loadedCp);

    const resumed = runConvergentCusumFilter({
      symbol: 'BTC/USDT',
      timeframe: '15m',
      closes,
      timestamps,
      sigmaCausal: vol.perBarVol,
      kCusum: 1.0,
      checkpoint: {
        ...loadedCp!,
        converged: loadedCp!.converged === 1 ? 1 : 0,
      },
      expectedBarIntervalMs: intervalMs,
    });
    assert.equal(resumed.usedCheckpoint, true);
    assert.equal(resumed.converged, true);
    assert.ok(Math.abs(resumed.finalSPos - fullRun.finalSPos) < 1e-12);
    assert.ok(Math.abs(resumed.finalSNeg - fullRun.finalSNeg) < 1e-12);

    // Tampered checkpoint hash -> rejected cleanly
    const tamperCheck = validateCusumCheckpoint({
      checkpoint: {
        ...loadedCp!,
        converged: 1,
        s_pos: loadedCp!.s_pos + 0.5, // mutated without updating SHA-256
      },
      symbol: 'BTC/USDT',
      timeframe: '15m',
      kCusum: 1.0,
      volWindow: 21,
      volEstimator: 'AUTO',
      barTimestamps: timestamps,
      expectedBarIntervalMs: intervalMs,
    });
    assert.equal(tamperCheck.valid, false);
    assert.equal(tamperCheck.reason, 'CHECKPOINT_HASH_MISMATCH');

    // Out-of-bounds s_neg > 0 rejected even if hash recomputed
    const badHash = computeCusumCheckpointHash({
      symbol: 'BTC/USDT',
      timeframe: '15m',
      k_cusum: 1.0,
      vol_window: 21,
      vol_estimator: 'AUTO',
      checkpoint_version: 1,
      s_pos: 0,
      s_neg: 0.2,
      last_closed_open_ts_utc: loadedCp!.last_closed_open_ts_utc,
      converged: 1,
    });
    const boundsCheck = validateCusumCheckpoint({
      checkpoint: {
        ...loadedCp!,
        converged: 1,
        s_pos: 0,
        s_neg: 0.2,
        state_hash: badHash,
      },
      symbol: 'BTC/USDT',
      timeframe: '15m',
      kCusum: 1.0,
      volWindow: 21,
      volEstimator: 'AUTO',
      barTimestamps: timestamps,
      expectedBarIntervalMs: intervalMs,
    });
    assert.equal(boundsCheck.valid, false);
    assert.equal(boundsCheck.reason, 'CHECKPOINT_INVALID_BOUNDS');
  } finally {
    db.close();
  }

  // 3. Monotone upward trend -> S^- never resets -> widens to MAX_CUSUM_LOOKBACK & fails closed
  const monoCloses = Array.from({ length: MAX_CUSUM_LOOKBACK + 20 }, (_, i) => 100 * Math.exp(i * 0.005));
  const monoTs = Array.from({ length: monoCloses.length }, (_, i) => 1_700_000_000_000 + i * intervalMs);
  const monoSigma = new Float64Array(monoCloses.length).fill(0.01);
  const unconverged = runConvergentCusumFilter({
    symbol: 'BTC/USDT',
    timeframe: '15m',
    closes: monoCloses,
    timestamps: monoTs,
    sigmaCausal: monoSigma,
    kCusum: 1.2,
  });
  assert.equal(unconverged.converged, false);
  assert.equal(unconverged.warning, 'CUSUM_CONVERGENCE_EXHAUSTED');
  assert.equal(unconverged.liveEvents.length, 0);
});

// ============================================================================
// AT-12: Single Authoritative Evolution Lab Champion Store (OD-4 Option B)
// ============================================================================

test('AT-12: Evolution Lab stages champions as STAGED_AWAITING_APPROVAL and promotes only on explicit operator approval', () => {
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const staged1 = db.stageEvolutionChampion({
      championId: 'champ_001',
      strategyId: 'Hermes-RSI-15M',
      timeframe: '15m',
      paramsJson: '{"rsi_period":14}',
      weightsJson: '{"rsi_weight":0.5}',
      pbo: 0.12,
      dsr: 0.97,
      holdoutSharpe: 1.45,
      holdoutEvaluatedAtUtc: new Date().toISOString(),
    });
    assert.equal(staged1.approval_status, 'STAGED_AWAITING_APPROVAL');
    // Not yet active!
    assert.equal(db.getActiveEvolutionChampion(), null);

    // Operator explicitly approves champ_001
    const active1 = db.approveEvolutionChampion('champ_001', 'lead_quant');
    assert.equal(active1.approval_status, 'APPROVED_ACTIVE');
    assert.equal(active1.approved_by, 'lead_quant');
    assert.equal(db.getActiveEvolutionChampion()?.champion_id, 'champ_001');

    // Stage and approve champ_002 -> supersedes champ_001 so strictly ONE active champion exists
    db.stageEvolutionChampion({
      championId: 'champ_002',
      strategyId: 'Hermes-RSI-15M',
      timeframe: '15m',
      paramsJson: '{"rsi_period":12}',
      weightsJson: '{"rsi_weight":0.5}',
      pbo: 0.08,
      dsr: 0.98,
      holdoutSharpe: 1.72,
      holdoutEvaluatedAtUtc: new Date().toISOString(),
    });
    db.approveEvolutionChampion('champ_002', 'lead_quant');
    assert.equal(db.getActiveEvolutionChampion()?.champion_id, 'champ_002');

    const activeCount = (
      db
        .getRawDatabaseForTestOnly()
        .prepare(`SELECT COUNT(*) AS c FROM evolution_champions WHERE approval_status = 'APPROVED_ACTIVE'`)
        .get() as { c: number }
    ).c;
    assert.equal(activeCount, 1);
  } finally {
    db.close();
  }
});

// ============================================================================
// AT-13, AT-14, AT-22, AT-24, AT-25: HRP Degeneracy vs Warmup, Stale Exclusion & Vol
// ============================================================================

test('AT-13, AT-14, AT-22, AT-24, AT-25: HRP fails closed on Class A degeneracy, separates Class B warmup (OD-3), excludes stale feeds, and annualizes vol', () => {
  const intervalMs = 3_600_000;
  const nowMs = 1_700_000_000_000 + 200 * intervalMs;

  // AT-22: Synchronizer drops open bars & gaps without forward-filling
  const btcBars = makeDeterministicClosedBars(200, { startTs: 1_700_000_000_000, intervalMs, seed: 101 });
  const ethBars = makeDeterministicClosedBars(200, { startTs: 1_700_000_000_000, intervalMs, seed: 202 });
  // Remove bar #50 from ETH to create a gap
  ethBars.splice(50, 1);
  // Add an open bar to BTC (closeTimeMs > nowMs)
  btcBars.push({
    ts_utc: nowMs,
    closeTimeMs: nowMs + intervalMs,
    open: 50_000,
    high: 50_100,
    low: 49_900,
    close: 50_050,
    volume: 10,
  });
  const synced = synchronizeMultiSymbolClosedBars({
    barsBySymbol: { 'BTC/USDT': btcBars, 'ETH/USDT': ethBars },
    barIntervalMs: intervalMs,
    nowUtcMs: nowMs,
  });
  assert.ok(synced.commonTimestamps.length < 199); // gap caused 2 missing consecutive returns, never forward-filled

  // AT-24: Class A Mathematical Degeneracy ALWAYS fails closed (0.0x) regardless of OD-3 Option A/B
  for (const opt of ['A', 'B'] as const) {
    // 1. Fewer than 2 symbols
    const oneSym = computeHrpPortfolioRisk({
      returnsBySymbol: { 'BTC/USDT': Array.from({ length: 180 }, (_, i) => Math.sin(i) * 0.01) },
      warmupFallbackOption: opt,
    });
    assert.equal(oneSym.status, 'DEGENERATE_FAIL_CLOSED');
    assert.equal(oneSym.allocationAllowed, false);
    assert.equal(oneSym.effectiveMultiplierDefault, 0);

    // 2. NaN return
    const withNan = computeHrpPortfolioRisk({
      returnsBySymbol: {
        'BTC/USDT': [0.01, -0.02, Number.NaN, 0.015],
        'ETH/USDT': [0.02, -0.01, 0.01, -0.005],
      },
      warmupFallbackOption: opt,
    });
    assert.equal(withNan.status, 'DEGENERATE_FAIL_CLOSED');
    assert.equal(withNan.reasonCode, 'HRP_NON_FINITE_RETURN');
    assert.equal(withNan.decisionsBySymbol['BTC/USDT']!.effectiveMultiplier, 0);

    // 3. Zero-variance flat symbol
    const zeroVar = computeHrpPortfolioRisk({
      returnsBySymbol: {
        'BTC/USDT': new Array(40).fill(0.0),
        'ETH/USDT': Array.from({ length: 40 }, (_, i) => Math.sin(i) * 0.01),
      },
      warmupFallbackOption: opt,
    });
    assert.equal(zeroVar.status, 'DEGENERATE_FAIL_CLOSED');
    assert.equal(zeroVar.reasonCode, 'HRP_ZERO_VARIANCE_SYMBOL');
    assert.equal(zeroVar.allocationAllowed, false);

    // 4. Non-PSD covariance override
    const badCov = computeHrpPortfolioRisk({
      returnsBySymbol: {
        'BTC/USDT': Array.from({ length: 180 }, (_, i) => Math.sin(i * 0.3) * 0.01),
        'ETH/USDT': Array.from({ length: 180 }, (_, i) => Math.cos(i * 0.4) * 0.012),
      },
      overrideCovarianceMatrix: [
        [1, 5],
        [5, 1],
      ],
      warmupFallbackOption: opt,
    });
    assert.equal(badCov.status, 'DEGENERATE_FAIL_CLOSED');
    assert.equal(badCov.reasonCode, 'HRP_INVALID_COVARIANCE');
    assert.equal(badCov.allocationAllowed, false);
  }

  // AT-25: Class B Clean Warmup (2 <= T_common < 168) -> 0.50x (OD-3 A) vs 1.00x (OD-3 B)
  const warmupReturns = {
    'BTC/USDT': Array.from({ length: 50 }, (_, i) => Math.sin(i * 0.3) * 0.01),
    'ETH/USDT': Array.from({ length: 50 }, (_, i) => Math.cos(i * 0.5) * 0.012),
  };
  const warmupA = computeHrpPortfolioRisk({
    returnsBySymbol: warmupReturns,
    minActiveObservations: 168,
    warmupFallbackOption: 'A',
  });
  assert.equal(warmupA.status, 'WARMUP_FALLBACK');
  assert.equal(warmupA.allocationAllowed, true);
  assert.equal(warmupA.decisionsBySymbol['BTC/USDT']!.effectiveMultiplier, 0.5);

  const warmupB = computeHrpPortfolioRisk({
    returnsBySymbol: warmupReturns,
    minActiveObservations: 168,
    warmupFallbackOption: 'B',
  });
  assert.equal(warmupB.status, 'WARMUP_FALLBACK');
  assert.equal(warmupB.decisionsBySymbol['BTC/USDT']!.effectiveMultiplier, 1.0);

  // AT-13 & AT-14: Stale symbol exclusion + Active HRP annualized vol sqrt(w^T Σ w * 8760)
  const activeRes = computeHrpPortfolioRisk({
    returnsBySymbol: {
      'BTC/USDT': Array.from({ length: 180 }, (_, i) => Math.sin(i * 0.25) * 0.008),
      'ETH/USDT': Array.from({ length: 180 }, (_, i) => Math.cos(i * 0.33) * 0.011),
      'SOL/USDT': Array.from({ length: 180 }, (_, i) => Math.sin(i * 0.41) * 0.014),
    },
    lastClosedBarCloseTsBySymbol: {
      'BTC/USDT': nowMs - 1_000,
      'ETH/USDT': nowMs - 1_000,
      'SOL/USDT': nowMs - 5 * intervalMs, // > 2 bars stale!
    },
    nowUtcMs: nowMs,
    barIntervalMs: intervalMs,
    minActiveObservations: 168,
    periodsPerYear: 8760,
  });
  assert.equal(activeRes.status, 'ACTIVE');
  assert.deepEqual(activeRes.excludedStaleSymbols, ['SOL/USDT']);
  assert.equal(activeRes.decisionsBySymbol['SOL/USDT']!.symbolStatus, 'STALE_SYMBOL_EXCLUDED');
  assert.equal(activeRes.decisionsBySymbol['SOL/USDT']!.entryAllowed, false);
  assert.equal(activeRes.decisionsBySymbol['SOL/USDT']!.effectiveMultiplier, 0);
  assert.ok(activeRes.annualizedPortfolioVol > 0.1 && Number.isFinite(activeRes.annualizedPortfolioVol));
});

// ============================================================================
// AT-15, AT-16, AT-19, AT-27: Bearer Auth, Read-Auth Toggle & Secret-Free Backups
// ============================================================================

test('AT-15, AT-16, AT-19, AT-27: Auth blocks unauthenticated mutations, supports HERMES_REQUIRE_AUTH_FOR_READS, and keeps signing secrets out of SQLite & backups', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-at16-'));
  const dbPath = path.join(tmpDir, 'hermes.sqlite');
  const backupDir = path.join(tmpDir, 'backups');
  const testSecret = 'SuperSecretEphemeralHmacKey_AT16_NeverPersist!';
  const testApiToken = 'HermesAdminBearerToken_AT15_NeverPersist!';

  const gate = new WriteQuiescenceGate();
  const store = new HermesSqliteStore({ dbPath, checkpointIntervalMs: 0, quiescenceGate: gate });
  const qdb = new QuantDatabase({
    dbPath,
    sharedDb: store.getDatabaseHandle(),
    quiescenceGate: gate,
    checkpointIntervalMs: 0,
  });

  try {
    // AT-17: Single SQLite handle shared identically
    assert.equal(store.getDatabaseHandle(), qdb.getRawDatabaseForTestOnly());

    const auth = new HermesAuthService({
      store,
      envToken: testApiToken,
      sessionSecret: testSecret,
      requireAuthForReads: true,
    });
    assert.equal(auth.getAuthStatus().sessionSecretStoredInSqlite, false);
    assert.equal(auth.getAuthStatus().authRequiredForReads, true);

    // Env parser supports HERMES_REQUIRE_AUTH_FOR_READS (default false per OD-6: A)
    assert.equal(parseServerEnv({}).HERMES_REQUIRE_AUTH_FOR_READS, false);
    assert.equal(parseServerEnv({ HERMES_REQUIRE_AUTH_FOR_READS: 'true' }).HERMES_REQUIRE_AUTH_FOR_READS, true);

    // Express middleware test: 401 without Bearer token, 200 with valid Bearer token
    const testApp = express();
    testApp.use('/api', (req, res, next) => {
      if (req.method === 'GET' && !auth.isReadAuthRequired()) return next();
      return auth.requireAuthMiddleware()(req, res, next);
    });
    testApp.get('/api/ping', (_req, res) => res.json({ ok: true }));
    testApp.post('/api/mutate', (_req, res) => res.json({ ok: true }));

    const srv = await new Promise<import('node:http').Server>((resolve) => {
      const s = testApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = srv.address() as import('node:net').AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const rNoAuthPost = await fetch(`${baseUrl}/api/mutate`, { method: 'POST' });
      assert.equal(rNoAuthPost.status, 401);
      const rNoAuthGet = await fetch(`${baseUrl}/api/ping`);
      assert.equal(rNoAuthGet.status, 401);
      const rAuthPost = await fetch(`${baseUrl}/api/mutate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${testApiToken}` },
      });
      assert.equal(rAuthPost.status, 200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // AT-16, AT-19, AT-27: Unified backup verifies integrity_check, foreign_key_check, SHA-256 sidecar & ZERO secret bytes
    const backupSvc = qdb.createUnifiedBackupService({
      baseBackupDir: backupDir,
      getForbiddenSecretBuffers: () => auth.getForbiddenBackupSecretBuffers(),
    });
    const backup = await backupSvc.createVerifiedBackup({ filenamePrefix: 'at19_test' });
    assert.equal(backup.integrityCheckOk, true);
    assert.equal(backup.foreignKeyCheckOk, true);
    assert.equal(backup.secretExclusionVerified, true);
    assert.equal(backup.sha256Hex.length, 64);
    assert.equal(fs.existsSync(backup.backupPath), true);
    assert.equal(fs.existsSync(backup.sha256Path), true);

    // Raw byte scan of SQLite file & backup confirms secret is absent
    const backupBytes = fs.readFileSync(backup.backupPath);
    assert.equal(backupBytes.indexOf(Buffer.from(testSecret, 'utf8')), -1);
    assert.equal(backupBytes.indexOf(Buffer.from(testApiToken, 'utf8')), -1);
    const computedHash = crypto.createHash('sha256').update(backupBytes).digest('hex');
    assert.equal(computedHash, backup.sha256Hex);
  } finally {
    qdb.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AT-18, AT-20, AT-21: WriteQuiescenceGate Zero-TOCTOU, Drain Timeout & Overlap 409
// ============================================================================

test('AT-18, AT-20, AT-21: WriteQuiescenceGate enforces zero-TOCTOU admission, 503 BACKUP_QUIESCING, 503 DRAIN_TIMEOUT restore, and 409 overlap rejection', async () => {
  const gate = new WriteQuiescenceGate();

  // Hold a lease to simulate an in-flight write
  const releaseLease = gate.acquireLease('in-flight-tx');
  assert.equal(gate.getActiveLeaseCount(), 1);

  // Enter quiescence with short timeout -> must fail with BACKUP_DRAIN_TIMEOUT (503) and restore OPEN
  await assert.rejects(
    async () => {
      await gate.enterQuiescence(40);
    },
    (err: unknown) =>
      err instanceof QuiescenceError &&
      err.code === 'BACKUP_DRAIN_TIMEOUT' &&
      err.statusCode === 503
  );
  assert.equal(gate.getState(), 'OPEN');

  // While draining, new writes must immediately receive BACKUP_QUIESCING (503)
  const drainPromise = gate.enterQuiescence(500);
  assert.equal(gate.getState(), 'DRAINING');
  assert.throws(
    () => gate.acquireLease('blocked-writer'),
    (err: unknown) =>
      err instanceof QuiescenceError &&
      err.code === 'BACKUP_QUIESCING' &&
      err.statusCode === 503
  );

  // Overlapping backup entry while draining/quiesced must receive BACKUP_ALREADY_IN_PROGRESS (409)
  await assert.rejects(
    async () => {
      await gate.enterQuiescence(100);
    },
    (err: unknown) =>
      err instanceof QuiescenceError &&
      err.code === 'BACKUP_ALREADY_IN_PROGRESS' &&
      err.statusCode === 409
  );

  // Releasing in-flight lease completes drain -> QUIESCED -> exitQuiescence restores OPEN
  releaseLease();
  await drainPromise;
  assert.equal(gate.getState(), 'QUIESCED');
  gate.exitQuiescence();
  assert.equal(gate.getState(), 'OPEN');
});

// ============================================================================
// AT-26: Atomic Gross Exposure CLAMP_WITH_MIN_THRESHOLD
// ============================================================================

test('AT-26: Atomic exposure cap clamps partial headroom, rejects below $10 MIN_ORDER_NOTIONAL, and blocks HRP_BLOCKED', () => {
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const t0 = 1_700_000_000_000;
    const snap = makeSnapshot();

    // 1. HRP multiplier <= 0 -> HRP_BLOCKED
    const blockedHrp = db.createSignalAtomically({
      idempotencyKey: 'at26-hrp-0',
      symbol: 'BTC/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: t0,
      verticalExpiryOpenTsUtc: t0 + 3_600_000,
      entryPrice: 50_000,
      ptPrice: 51_000,
      slPrice: 49_000,
      baseRiskFraction: 0.1,
      effectiveHrpMultiplier: 0,
      entryCostSnapshot: snap,
    });
    assert.equal(blockedHrp.admitted, false);
    assert.equal(blockedHrp.reasonCode, 'HRP_BLOCKED');

    // 2. Fill 35% per-asset cap on BTC ($3,500), 35% on ETH ($3,500), 25% on SOL ($2,500) -> $9,500 gross
    const s1 = db.createSignalAtomically({
      idempotencyKey: 'at26-btc',
      symbol: 'BTC/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: t0,
      verticalExpiryOpenTsUtc: t0 + 3_600_000,
      entryPrice: 50_000,
      ptPrice: 51_000,
      slPrice: 49_000,
      baseRiskFraction: 0.35,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: snap,
    });
    assert.equal(s1.admitted, true);
    assert.equal(s1.exposureClamped, false);

    const s2 = db.createSignalAtomically({
      idempotencyKey: 'at26-eth',
      symbol: 'ETH/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: t0,
      verticalExpiryOpenTsUtc: t0 + 3_600_000,
      entryPrice: 3_000,
      ptPrice: 3_100,
      slPrice: 2_900,
      baseRiskFraction: 0.35,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: snap,
    });
    assert.equal(s2.admitted, true);

    const s3 = db.createSignalAtomically({
      idempotencyKey: 'at26-sol',
      symbol: 'SOL/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: t0,
      verticalExpiryOpenTsUtc: t0 + 3_600_000,
      entryPrice: 150,
      ptPrice: 160,
      slPrice: 140,
      baseRiskFraction: 0.25,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: snap,
    });
    assert.equal(s3.admitted, true);

    // 3. Remaining gross headroom is $500; requesting $1,000 on LINK clamps to $500 with exposure_clamped = 1
    const s4 = db.createSignalAtomically({
      idempotencyKey: 'at26-link-clamp',
      symbol: 'LINK/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: t0,
      verticalExpiryOpenTsUtc: t0 + 3_600_000,
      entryPrice: 15,
      ptPrice: 16,
      slPrice: 14,
      baseRiskFraction: 0.10,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: snap,
    });
    assert.equal(s4.admitted, true);
    assert.equal(s4.exposureClamped, true);
    assert.equal(s4.reasonCode, 'ADMITTED_CLAMPED');
    assert.equal(s4.signal!.exposure_clamped, 1);
    assert.equal(BigInt(s4.signal!.notional_micro), 50_000_000_000n); // $500.00000000

    // 4. Headroom is now $0 (< $10 MIN_ORDER_NOTIONAL) -> GROSS_EXPOSURE_CAP_REACHED
    const s5 = db.createSignalAtomically({
      idempotencyKey: 'at26-ada-reject',
      symbol: 'ADA/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: t0,
      verticalExpiryOpenTsUtc: t0 + 3_600_000,
      entryPrice: 0.5,
      ptPrice: 0.55,
      slPrice: 0.45,
      baseRiskFraction: 0.05,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: snap,
    });
    assert.equal(s5.admitted, false);
    assert.equal(s5.reasonCode, 'GROSS_EXPOSURE_CAP_REACHED');
  } finally {
    db.close();
  }
});

// ============================================================================
// AT-28, AT-29, AT-33: Real Pre-Cutover DB Migration, Rollback, Locks & View
// ============================================================================

test('AT-28, AT-29, AT-33: Dynamic v4 migration reconciles pre-cutover snapshot, rolls back cleanly on fault, locks archive, enforces audit triggers & 24-col view', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-at28-'));
  try {
    const backupsDir = path.resolve('data', 'backups');
    const backupFiles = fs.existsSync(backupsDir)
      ? fs
          .readdirSync(backupsDir)
          .filter((f) => f.startsWith('pre_tier3c_cutover_') && f.endsWith('.sqlite'))
      : [];

    let sourceSnapshot: string;
    if (backupFiles.length > 0) {
      sourceSnapshot = path.join(backupsDir, backupFiles[0]!);
    } else {
      // Deterministic synthetic pre-v4 snapshot when container resets without data/backups
      sourceSnapshot = path.join(tmpDir, 'synthetic_pre_v4_snapshot.sqlite');
      const seedDb = new Database(sourceSnapshot);
      try {
        seedDb.exec(`
          CREATE TABLE quant_schema_migrations (version INTEGER PRIMARY KEY, applied_at_utc TEXT NOT NULL);
          INSERT INTO quant_schema_migrations (version, applied_at_utc) VALUES (3, '2026-10-01T00:00:00Z');
          CREATE TABLE app_state (id INTEGER PRIMARY KEY, state_json TEXT NOT NULL);
          CREATE TABLE ledger_entries (
            entry_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, ts_utc INTEGER NOT NULL,
            symbol TEXT NOT NULL, side TEXT NOT NULL, qty_micro TEXT NOT NULL, price_micro TEXT NOT NULL,
            fee_micro TEXT NOT NULL, impact_micro TEXT NOT NULL, funding_micro TEXT NOT NULL,
            borrow_micro TEXT NOT NULL, realized_pnl_micro TEXT NOT NULL, balance_after_micro TEXT NOT NULL
          );
          CREATE TABLE execution_cost_forensics (
            forensic_id TEXT PRIMARY KEY, signal_id INTEGER, symbol TEXT NOT NULL, side TEXT NOT NULL,
            expected_entry_price REAL NOT NULL, actual_exit_price REAL NOT NULL,
            modeled_round_trip_bps REAL NOT NULL, observed_spread_bps REAL NOT NULL,
            estimated_slippage_bps REAL NOT NULL, realized_return_bps REAL NOT NULL,
            cost_drift_bps REAL NOT NULL, drift_alert INTEGER NOT NULL, recorded_at_utc TEXT NOT NULL
          );
        `);
        const legacySignals = Array.from({ length: 21 }, (_, idx) => ({
          id: idx + 1,
          symbol: 'BTC/USDT',
          side: idx % 2 === 0 ? 'BUY' : 'SELL',
          expiry: '15m',
          entry_price: 60_000 + idx * 10,
          price_5m: 60_050 + idx * 10,
          outcome: 'WIN',
          actual_payout: 1.5,
          created_at: `2026-10-01T00:${String(idx).padStart(2, '0')}:00Z`,
          expires_at: `2026-10-01T00:${String(idx + 5).padStart(2, '0')}:00Z`,
        }));
        seedDb
          .prepare('INSERT INTO app_state (id, state_json) VALUES (1, ?)')
          .run(JSON.stringify({ signals: legacySignals }));

        const insLed = seedDb.prepare(`
          INSERT INTO ledger_entries
            (entry_id, account_id, ts_utc, symbol, side, qty_micro, price_micro, fee_micro, impact_micro, funding_micro, borrow_micro, realized_pnl_micro, balance_after_micro)
          VALUES (?, 'paper_main', ?, 'BTC/USDT', 'BUY', '100000000', '6000000000000', '1000000', '500000', '0', '0', '50000000', '1000500000000')
        `);
        const insFor = seedDb.prepare(`
          INSERT INTO execution_cost_forensics
            (forensic_id, signal_id, symbol, side, expected_entry_price, actual_exit_price, modeled_round_trip_bps, observed_spread_bps, estimated_slippage_bps, realized_return_bps, cost_drift_bps, drift_alert, recorded_at_utc)
          VALUES (?, ?, 'BTC/USDT', 'BUY', 60000, 60120, 8, 1, 1, 20, 0, 0, ?)
        `);
        for (let sigId = 22; sigId <= 41; sigId++) {
          const ts = 1_760_000_000_000 + sigId * 60_000;
          const iso = new Date(ts).toISOString();
          insLed.run(`sig_led_${sigId}_${ts}`, ts);
          insFor.run(`fcf_legacy_${sigId}`, sigId, iso);
        }
      } finally {
        seedDb.close();
      }
    }

    // 1. AT-28: Interrupted migration rollback on copy of pre-cutover DB
    const rollbackDbPath = path.join(tmpDir, 'rollback_test.sqlite');
    fs.copyFileSync(sourceSnapshot, rollbackDbPath);
    assert.throws(() => {
      new QuantDatabase({
        dbPath: rollbackDbPath,
        checkpointIntervalMs: 0,
        onBeforeV4CommitForTestOnly: () => {
          throw new Error('INJECTED_MIGRATION_CRASH');
        },
      });
    }, /INJECTED_MIGRATION_CRASH/);

    // Verify rolled back cleanly: v4 NOT recorded, legacy_signal_archive NOT committed
    const checkRaw = new Database(rollbackDbPath, { readonly: true });
    try {
      const vRow = checkRaw
        .prepare('SELECT MAX(version) AS v FROM quant_schema_migrations')
        .get() as { v: number };
      assert.ok(vRow.v < QUANT_DB_SCHEMA_VERSION);
      const tbl = checkRaw
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='legacy_signal_archive'`)
        .get();
      assert.equal(tbl, undefined);
    } finally {
      checkRaw.close();
    }

    // 2. Clean v4 migration on the SAME copy after rollback succeeds dynamically (archiveMaxSignalId >= 41)
    const migrated = new QuantDatabase({ dbPath: rollbackDbPath, checkpointIntervalMs: 0 });
    try {
      const archiveMax = migrated.getLegacyArchiveMaxSignalId();
      assert.ok(archiveMax >= 41, `Expected dynamic archiveMaxSignalId >= 41, got ${archiveMax}`);

      // Verify post-migration lock triggers block INSERT/UPDATE/DELETE on legacy_signal_archive
      const raw = migrated.getRawDatabaseForTestOnly();
      assert.throws(
        () =>
          raw
            .prepare(
              `INSERT INTO legacy_signal_archive (signal_id, archive_source, provenance_status, symbol, side, status)
               VALUES (999, 'APP_STATE_PRE_V4', 'ARCHIVED_VERBATIM', 'BTC/USDT', 'BUY', 'ARCHIVED_SETTLED')`
            )
            .run(),
        /LEGACY_ARCHIVE_LOCKED_NO_INSERT/
      );
      assert.throws(
        () => raw.prepare(`DELETE FROM legacy_signal_archive WHERE signal_id = 1`).run(),
        /LEGACY_ARCHIVE_IMMUTABLE/
      );

      // Verify direct INSERT into signal_records with id <= archiveMax is blocked by trigger
      assert.throws(
        () =>
          raw
            .prepare(
              `INSERT INTO signal_records (
                 signal_id, idempotency_key, account_id, symbol, side, timeframe, strategy_name,
                 accounting_model, status, entry_candle_open_ts_utc, vertical_expiry_open_ts_utc,
                 entry_price, pt_price, sl_price, notional_micro, exposure_clamped, hrp_multiplier,
                 entry_cost_snapshot_json, created_at_utc
               ) VALUES (?, 'bad', 'a', 'BTC/USDT', 'BUY', '15m', 'S', 'CLOSED_BAR_CLOSE', 'PENDING', 1, 2, 100, 110, 90, '1000000000', 0, 1, '{}', '2026-01-01')`
            )
            .run(archiveMax),
        /SIGNAL_ID_COLLIDES_WITH_ARCHIVE/
      );

      // Verify next v4 signal gets archiveMax + 1
      const newSig = migrated.createSignalAtomically({
        idempotencyKey: 'at28-first-v4',
        symbol: 'BTC/USDT',
        side: 'BUY',
        timeframe: '15m',
        strategyName: 'V4-Strat',
        entryCandleOpenTsUtc: 1_700_000_000_000,
        verticalExpiryOpenTsUtc: 1_700_003_600_000,
        entryPrice: 60_000,
        ptPrice: 61_000,
        slPrice: 59_000,
        baseRiskFraction: 0.05,
        effectiveHrpMultiplier: 1.0,
        entryCostSnapshot: makeSnapshot(),
      });
      assert.equal(newSig.admitted, true);
      assert.equal(newSig.signal!.signal_id, archiveMax + 1);

      // AT-33: Direct SQL UPDATE to SETTLED without matching signal_lifecycle_events row is blocked!
      assert.throws(
        () =>
          raw
            .prepare(`UPDATE signal_records SET status = 'SETTLED' WHERE signal_id = ?`)
            .run(newSig.signal!.signal_id),
        /MISSING_LIFECYCLE_AUDIT_EVENT/
      );

      // Verify 24-column v_all_signals view merges legacy & v4 signals cleanly
      const unified = migrated.listAllSignalsUnified(500);
      assert.ok(unified.length >= 20);
      assert.equal(Object.keys(unified[0]!).length, 24);
    } finally {
      migrated.close();
    }

    // 3. Idempotent reboot on migrated DB succeeds cleanly with 0 errors
    const rebooted = new QuantDatabase({ dbPath: rollbackDbPath, checkpointIntervalMs: 0 });
    try {
      assert.equal(rebooted.getStats().schemaVersion, QUANT_DB_SCHEMA_VERSION);
    } finally {
      rebooted.close();
    }

    // 4. AT-29: Mismatched orphan forensic without ledger pair fails closed with MIGRATION_ORPHAN_CARDINALITY_VIOLATION
    const mismatchPath = path.join(tmpDir, 'orphan_mismatch.sqlite');
    fs.copyFileSync(sourceSnapshot, mismatchPath);
    const tamper = new Database(mismatchPath);
    try {
      tamper
        .prepare(
          `INSERT INTO execution_cost_forensics
           (forensic_id, signal_id, symbol, side, expected_entry_price, actual_exit_price,
            modeled_round_trip_bps, observed_spread_bps, estimated_slippage_bps,
            realized_return_bps, cost_drift_bps, drift_alert, recorded_at_utc)
           VALUES ('fcf_unmatched_999', 999, 'BTC/USDT', 'BUY', 50000, 50100, 8, 1, 1, 20, 0, 0, '2026-11-01T00:00:00Z')`
        )
        .run();
    } finally {
      tamper.close();
    }
    assert.throws(
      () => new QuantDatabase({ dbPath: mismatchPath, checkpointIntervalMs: 0 }),
      /MIGRATION_ORPHAN_CARDINALITY_VIOLATION/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AT-34: Objective 4-Criterion Dead-Letter Voiding Gate
// ============================================================================

test('AT-34: Dead-letter voiding requires >= 24h past expiry AND >= 3 consecutive 15m-spaced permanent-unavailable attempts across all 3 sources', () => {
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const tfMs = 3_600_000;
    const entryTs = 1_700_000_000_000;
    const expiryOpenTs = entryTs + tfMs;
    const expiryCloseMs = expiryOpenTs + tfMs;
    const past24h = expiryCloseMs + 24 * 3_600_000;

    const sig = db.createSignalAtomically({
      idempotencyKey: 'at34-sig',
      symbol: 'BTC/USDT',
      side: 'BUY',
      timeframe: '1h',
      strategyName: 'Test',
      entryCandleOpenTsUtc: entryTs,
      verticalExpiryOpenTsUtc: expiryOpenTs,
      entryPrice: 50_000,
      ptPrice: 51_000,
      slPrice: 49_000,
      baseRiskFraction: 0.05,
      effectiveHrpMultiplier: 1.0,
      entryCostSnapshot: makeSnapshot(),
    }).signal!;

    const allUnavailable = {
      localOhlcv: 'UNAVAILABLE' as const,
      binanceSpot: 'UNAVAILABLE' as const,
      kucoinSpot: 'UNAVAILABLE' as const,
    };

    // Attempt 1 & 2 before 24h -> stays PENDING
    const a1 = db.recordResolutionAttemptAndMaybeVoid({
      signalId: sig.signal_id,
      attemptedAtUtcMs: past24h - 3_600_000,
      timeframeMs: tfMs,
      failureClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE',
      sourceResults: allUnavailable,
    });
    assert.equal(a1.voided, false);

    // Transient IO error resets consecutive streak!
    const transient = db.recordResolutionAttemptAndMaybeVoid({
      signalId: sig.signal_id,
      attemptedAtUtcMs: past24h,
      timeframeMs: tfMs,
      failureClass: 'TRANSIENT_IO_ERROR',
      sourceResults: { localOhlcv: 'UNAVAILABLE', binanceSpot: 'IO_ERROR', kucoinSpot: 'UNAVAILABLE' },
    });
    assert.equal(transient.voided, false);
    assert.equal(transient.consecutivePermanentCount, 0);

    // 3 consecutive permanent-unavailable attempts spaced >= 15 min apart past 24h -> VOIDED!
    const p1 = db.recordResolutionAttemptAndMaybeVoid({
      signalId: sig.signal_id,
      attemptedAtUtcMs: past24h + 15 * 60_000,
      timeframeMs: tfMs,
      failureClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE',
      sourceResults: allUnavailable,
    });
    assert.equal(p1.voided, false);
    assert.equal(p1.consecutivePermanentCount, 1);

    // Only 5 min later (< 15 min spacing) does NOT increment spacedCount
    const tooClose = db.recordResolutionAttemptAndMaybeVoid({
      signalId: sig.signal_id,
      attemptedAtUtcMs: past24h + 20 * 60_000,
      timeframeMs: tfMs,
      failureClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE',
      sourceResults: allUnavailable,
    });
    assert.equal(tooClose.voided, false);
    assert.equal(tooClose.consecutivePermanentCount, 1);

    const p2 = db.recordResolutionAttemptAndMaybeVoid({
      signalId: sig.signal_id,
      attemptedAtUtcMs: past24h + 35 * 60_000,
      timeframeMs: tfMs,
      failureClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE',
      sourceResults: allUnavailable,
    });
    assert.equal(p2.voided, false);
    assert.equal(p2.consecutivePermanentCount, 2);

    const p3 = db.recordResolutionAttemptAndMaybeVoid({
      signalId: sig.signal_id,
      attemptedAtUtcMs: past24h + 55 * 60_000,
      timeframeMs: tfMs,
      failureClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE',
      sourceResults: allUnavailable,
    });
    assert.equal(p3.voided, true);
    assert.equal(p3.status, 'VOIDED');
    assert.ok(p3.lifecycleEventId);
    assert.equal(db.getSignalRecordById(sig.signal_id)!.status, 'VOIDED');
  } finally {
    db.close();
  }
});
