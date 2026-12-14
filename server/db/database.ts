import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AccountingModel,
  AuthoritativeSettlementAccounting,
  ClosedBarSettlementInput,
  EntryCostSnapshot,
  ExecutedFillSettlementInput,
  computeClosedBarSettlement,
  computeExecutedFillSettlement,
  floorToMicroUnits,
  roundToMicroUnits,
} from '../quant/accounting.js';
export type { AccountingModel, AuthoritativeSettlementAccounting, EntryCostSnapshot };
import {
  UnifiedBackupService,
  VerifiedBackupResult,
  WriteQuiescenceGate,
} from './quiescenceBackup.js';

export const QUANT_DB_SCHEMA_VERSION = 5;
export const MICRO_SCALE = 100_000_000n; // 1e8 integer micro-units
export const MAX_GROSS_EXPOSURE = 1.0;
export const DEFAULT_PER_ASSET_CAP_FRACTION = 0.35;
export const MIN_ORDER_NOTIONAL_MICRO = 1_000_000_000n; // $10.00
export const V4_PAPER_ACCOUNT_ID = 'hermes_v4_paper';
export const DEFAULT_V4_STARTING_EQUITY_MICRO = 1_000_000_000_000n; // $10,000.00 (OD-1 Option B)
export const COST_SCHEDULE_MAX_AGE_DAYS = 30; // OD-5 Option B hard fail-closed TTL
export const COST_SCHEDULE_WARN_AGE_DAYS = 14; // OD-5 Option B warning threshold

export interface OhlcvBarRow {
  symbol: string;
  timeframe: string;
  ts_utc: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface HmmRegimeHistoryRow {
  symbol: string;
  timeframe: string;
  ts_utc: number;
  p_calm: number;
  p_chop: number;
  p_stress: number;
  model_version: string;
}

export interface ResearchTrialRow {
  trial_id: string;
  strategy_id: string;
  params_json: string;
  created_at: string;
  n_obs: number;
  per_bar_sr: number;
  ann_sr: number;
  skew: number;
  raw_kurt: number;
  net_sr_lo: number;
  cpcv_p10_sr: number;
  pbo: number;
  dsr: number;
  min_btl_years: number;
  oos_brier: number;
  oos_ece: number;
  promoted_status: 'PROMOTED' | 'REJECTED' | 'CANDIDATE_SHADOW';
}

export interface MicroLedgerEntryInput {
  entry_id: string;
  account_id: string;
  signal_id?: number | null;
  ts_utc: number;
  symbol: string;
  side: 'BUY' | 'SELL' | 'FLAT';
  qty_micro: bigint;
  price_micro: bigint;
  fee_micro: bigint;
  spread_micro?: bigint;
  impact_micro: bigint;
  funding_micro: bigint;
  borrow_micro: bigint;
  realized_pnl_micro: bigint;
  balance_after_micro: bigint;
}

export interface MicroLedgerEntryRow {
  entry_id: string;
  account_id: string;
  signal_id: number | null;
  ts_utc: number;
  symbol: string;
  side: 'BUY' | 'SELL' | 'FLAT';
  qty_micro: string;
  price_micro: string;
  fee_micro: string;
  spread_micro: string;
  impact_micro: string;
  funding_micro: string;
  borrow_micro: string;
  realized_pnl_micro: string;
  balance_after_micro: string;
}

export interface VerifiedCostScheduleInput {
  exchange: string;
  market_type: 'SPOT' | 'PERP';
  symbol: string;
  maker_fee_bps: number;
  taker_fee_bps: number;
  quoted_spread_bps: number;
  adv_usd: number;
  funding_rate_bps_8h?: number;
  calibrated_from_live_book: boolean;
  verified_by: string;
  verified_at_utc?: string;
}

export interface VerifiedCostScheduleRow {
  schedule_id: string;
  exchange: string;
  market_type: 'SPOT' | 'PERP';
  symbol: string;
  maker_fee_bps: number;
  taker_fee_bps: number;
  quoted_spread_bps: number;
  adv_usd: number;
  funding_rate_bps_8h: number;
  calibrated_from_live_book: number;
  verified_by: string;
  schedule_hash: string;
  verified_at_utc: string;
}

export interface ExecutionCostForensicInput {
  forensic_id: string;
  signal_id?: number | null;
  symbol: string;
  side: 'BUY' | 'SELL';
  expected_entry_price: number;
  actual_exit_price: number;
  modeled_round_trip_bps: number;
  observed_spread_bps: number;
  estimated_slippage_bps: number;
  realized_return_bps: number;
  cost_drift_bps: number;
  drift_alert: boolean;
  recorded_at_utc?: string;
  accounting_model?: AccountingModel;
  spread_source?: string;
  slippage_source?: string;
  entry_book_ts_utc?: string | null;
  exit_book_ts_utc?: string | null;
  arrival_mid_return_bps?: number;
  entry_shortfall_bps?: number;
  exit_shortfall_bps?: number;
}

export interface ExecutionCostForensicRow {
  forensic_id: string;
  signal_id: number | null;
  symbol: string;
  side: 'BUY' | 'SELL';
  expected_entry_price: number;
  actual_exit_price: number;
  modeled_round_trip_bps: number;
  observed_spread_bps: number;
  estimated_slippage_bps: number;
  realized_return_bps: number;
  cost_drift_bps: number;
  drift_alert: number;
  recorded_at_utc: string;
  accounting_model?: string | null;
  spread_source?: string | null;
  slippage_source?: string | null;
  entry_book_ts_utc?: string | null;
  exit_book_ts_utc?: string | null;
}

export interface SignalRecordRow {
  signal_id: number;
  idempotency_key: string;
  account_id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  timeframe: string;
  strategy_name: string;
  accounting_model: AccountingModel;
  status: 'PENDING' | 'SETTLED' | 'VOIDED';
  entry_candle_open_ts_utc: number;
  vertical_expiry_open_ts_utc: number;
  entry_price: number;
  pt_price: number;
  sl_price: number;
  realized_exit_price: number | null;
  exit_reason: string | null;
  exit_candle_open_ts_utc: number | null;
  notional_micro: string;
  exposure_clamped: number;
  hrp_multiplier: number;
  entry_cost_snapshot_json: string;
  spread_source: string | null;
  slippage_source: string | null;
  transition_event_id: string | null;
  created_at_utc: string;
  settled_at_utc: string | null;
}

export interface CreateSignalAtomicInput {
  idempotencyKey: string;
  accountId?: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  timeframe: string;
  strategyName: string;
  accountingModel?: AccountingModel;
  entryCandleOpenTsUtc: number;
  verticalExpiryOpenTsUtc: number;
  entryPrice: number;
  ptPrice: number;
  slPrice: number;
  baseRiskFraction: number;
  effectiveHrpMultiplier: number;
  entryCostSnapshot: EntryCostSnapshot;
  perAssetCapFraction?: number;
  maxGrossExposure?: number;
  initialAccountEquityMicro?: bigint;
  createdAtUtc?: string;
}

export interface CreateSignalAtomicResult {
  admitted: boolean;
  replayed: boolean;
  reasonCode: string;
  signal: SignalRecordRow | null;
  exposureClamped: boolean;
  availableHeadroomMicro: bigint;
}

export interface SettleSignalAtomicInput {
  signalId: number;
  idempotencyKey: string;
  exitReason: 'PROFIT_TAKE' | 'STOP_LOSS' | 'TIE_STOP_LOSS' | 'VERTICAL_TIMEOUT' | 'MANUAL_SETTLE';
  exitCandleOpenTsUtc: number;
  settledAtUtc?: string;
  initialAccountEquityMicro?: bigint;
  closedBarInput?: Omit<ClosedBarSettlementInput, 'side' | 'notionalUsd' | 'entryPrice' | 'entryCostSnapshot'>;
  executedFillInput?: Omit<ExecutedFillSettlementInput, 'side' | 'notionalUsd'>;
  /** Optional test-only fault injection hook executed after ledger insert and before forensic insert */
  onAfterLedgerInsertForTestOnly?: () => void;
}

export interface SettleSignalAtomicResult {
  settled: boolean;
  replayed: boolean;
  signal: SignalRecordRow;
  accounting: AuthoritativeSettlementAccounting | null;
  ledgerEntryId: string | null;
  forensicId: string | null;
  lifecycleEventId: string;
}

export interface CusumCheckpointRow {
  symbol: string;
  timeframe: string;
  k_cusum: number;
  vol_window: number;
  vol_estimator: string;
  checkpoint_version: number;
  s_pos: number;
  s_neg: number;
  last_closed_open_ts_utc: number;
  converged: number;
  state_hash: string;
  updated_at_utc: string;
}

export interface EvolutionChampionRow {
  champion_id: string;
  strategy_id: string;
  timeframe: string;
  params_json: string;
  weights_json: string;
  pbo: number;
  dsr: number;
  holdout_sharpe: number;
  holdout_evaluated_at_utc: string;
  approval_status: 'STAGED_AWAITING_APPROVAL' | 'APPROVED_ACTIVE' | 'SUPERSEDED' | 'REJECTED';
  approved_by: string | null;
  approved_at_utc: string | null;
  created_at_utc: string;
  genome_v2_json?: string | null;
  plateau_stability?: number | null;
  exported_pine_v5?: string | null;
}

export interface ResolutionAttemptInput {
  signalId: number;
  attemptedAtUtcMs: number;
  timeframeMs: number;
  failureClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE' | 'TRANSIENT_IO_ERROR';
  sourceResults: {
    localOhlcv: 'UNAVAILABLE' | 'TRANSIENT_ERROR';
    binanceSpot: 'UNAVAILABLE' | 'TRANSIENT_ERROR';
    kucoinSpot: 'UNAVAILABLE' | 'TRANSIENT_ERROR';
  };
}

export function computeVerifiedCostScheduleHash(input: {
  exchange: string;
  market_type: 'SPOT' | 'PERP';
  symbol: string;
  maker_fee_bps: number;
  taker_fee_bps: number;
  quoted_spread_bps: number;
  adv_usd: number;
  funding_rate_bps_8h: number;
  calibrated_from_live_book: number;
  verified_by: string;
}): string {
  const canonicalPayload = JSON.stringify({
    adv_usd: Number(input.adv_usd.toFixed(2)),
    calibrated_from_live_book: input.calibrated_from_live_book,
    exchange: input.exchange.trim().toUpperCase(),
    funding_rate_bps_8h: Number(input.funding_rate_bps_8h.toFixed(4)),
    maker_fee_bps: Number(input.maker_fee_bps.toFixed(4)),
    market_type: input.market_type,
    quoted_spread_bps: Number(input.quoted_spread_bps.toFixed(4)),
    symbol: input.symbol.trim().toUpperCase(),
    taker_fee_bps: Number(input.taker_fee_bps.toFixed(4)),
    verified_by: input.verified_by.trim(),
  });
  return crypto.createHash('sha256').update(canonicalPayload).digest('hex');
}

export function toMicroUnits(value: number | string): bigint {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Non-finite numeric value cannot be converted to micro-units: ${value}`);
    }
    return roundToMicroUnits(value);
  }
  const raw = value.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid numeric value for micro-units: ${value}`);
    }
    return roundToMicroUnits(parsed);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = BigInt(match[2]!);
  const fracRaw = match[3] ?? '';
  const padded = (fracRaw + '000000000').slice(0, 9);
  const baseFrac = BigInt(padded.slice(0, 8));
  const roundDigit = Number(padded[8]);
  const roundedFrac = roundDigit >= 5 ? baseFrac + 1n : baseFrac;
  return sign * (intPart * 100_000_000n + roundedFrac);
}

export function fromMicroUnits(micro: bigint): number {
  return Number(micro) / 1e8;
}

export interface QuantDatabaseOptions {
  dbPath: string;
  checkpointIntervalMs?: number;
  /** Optional shared better-sqlite3 handle for single-handle ownership across stores */
  sharedDb?: Database.Database;
  /** Optional shared WriteQuiescenceGate coordinating all writers */
  quiescenceGate?: WriteQuiescenceGate;
  /** Optional test-only hook invoked inside v4 migration right before COMMIT */
  onBeforeV4CommitForTestOnly?: () => void;
}

const REQUIRED_V4_TRIGGERS: readonly string[] = [
  'trg_legacy_archive_no_insert',
  'trg_legacy_archive_no_update',
  'trg_legacy_archive_no_delete',
  'trg_runtime_metadata_lock_archive_keys_upd',
  'trg_runtime_metadata_lock_archive_keys_del',
  'trg_signal_records_id_above_archive',
  'trg_signal_records_insert_pending',
  'trg_signal_records_terminal_immutable',
  'trg_signal_records_no_delete',
  'trg_signal_records_require_matching_audit_event',
  'trg_signal_lifecycle_events_no_update',
  'trg_signal_lifecycle_events_no_delete',
];

function parseLedgerSignalId(entryId: string): number | null {
  const m = /^sig_led_(\d+)_(\d+)$/.exec(entryId);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Institutional SQLite WAL Persistence Layer (Schema v4 — Tier 3B.3.1 Remediated):
 * - Single-handle ownership with shared WriteQuiescenceGate (zero TOCTOU backup race)
 * - Atomic v4 migration with dynamic archive_max_signal_id reconciliation, 1:1 orphan cardinality check,
 *   post-migration INSERT/UPDATE/DELETE archive locks, and WAL crash recovery
 * - SQLite-enforced signal lifecycle state machine & audit-event linkage
 * - Atomic signal creation (CLAMP_WITH_MIN_THRESHOLD gross exposure) & settlement (0n BigInt conservation)
 */
export class QuantDatabase {
  public readonly dbPath: string;
  public readonly quiescenceGate: WriteQuiescenceGate;
  private readonly db: Database.Database;
  private readonly ownsDbHandle: boolean;
  private checkpointTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: QuantDatabaseOptions) {
    const resolvedPath =
      options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath);

    if (resolvedPath !== ':memory:' && !options.sharedDb) {
      if (resolvedPath.startsWith('/nfs/') || resolvedPath.startsWith('\\\\')) {
        throw new Error('SQLITE_NETWORK_DISK_FORBIDDEN: SQLite WAL must run on local disk.');
      }
      fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    }

    this.dbPath = resolvedPath;
    this.quiescenceGate = options.quiescenceGate ?? new WriteQuiescenceGate();
    if (options.sharedDb) {
      this.db = options.sharedDb;
      this.ownsDbHandle = false;
    } else {
      this.db = new Database(resolvedPath);
      this.ownsDbHandle = true;
    }

    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('temp_store = MEMORY');

    this.migrate(options.onBeforeV4CommitForTestOnly);

    const intervalMs = options.checkpointIntervalMs ?? 5 * 60_000;
    if (resolvedPath !== ':memory:' && intervalMs > 0) {
      this.checkpointTimer = setInterval(() => {
        try {
          if (this.quiescenceGate.getState() === 'OPEN') {
            this.checkpointWal('TRUNCATE');
          }
        } catch {
          // non-fatal background checkpoint failure
        }
      }, intervalMs);
      this.checkpointTimer.unref();
    }
  }

  public runSerializedWrite<T>(callerTag: string, fn: (db: Database.Database) => T): T {
    return this.quiescenceGate.runSyncWrite(callerTag, () => fn(this.db));
  }

  private hasColumn(tableName: string, columnName: string): boolean {
    const cols = this.db.pragma(`table_info(${tableName})`) as Array<{ name: string }>;
    return cols.some((c) => c.name === columnName);
  }

  private hasTable(tableName: string): boolean {
    const row = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName) as { name: string } | undefined;
    return Boolean(row);
  }

  private verifyV4TriggerIntegrity(): void {
    const rows = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
      .all() as Array<{ name: string }>;
    const existing = new Set(rows.map((r) => r.name));
    const missing = REQUIRED_V4_TRIGGERS.filter((t) => !existing.has(t));
    if (missing.length > 0) {
      throw new Error(
        `SCHEMA_INTEGRITY_VIOLATION: Missing required v4 immutability/lifecycle triggers: ${missing.join(', ')}`
      );
    }
    const fkOn = Number(this.db.pragma('foreign_keys', { simple: true }));
    if (fkOn !== 1) {
      throw new Error('SCHEMA_INTEGRITY_VIOLATION: PRAGMA foreign_keys must be ON.');
    }
  }

  private migrate(onBeforeV4CommitForTestOnly?: () => void): void {
    const nowIso = new Date().toISOString();
    // Check if v4 already applied (idempotent boot path: 0 mutations + structural verification)
    if (this.hasTable('quant_schema_migrations')) {
      const v4Row = this.db
        .prepare('SELECT version FROM quant_schema_migrations WHERE version = 4')
        .get() as { version: number } | undefined;
      if (v4Row) {
        this.verifyV4TriggerIntegrity();
        this.migrateToV5(nowIso);
        return;
      }
    }

    const tx = this.db.transaction(() => {
      // 1. Base v1-v3 tables (idempotent CREATE IF NOT EXISTS)
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS quant_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_state_kv (
          state_key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ohlcv_bars (
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          ts_utc INTEGER NOT NULL,
          open REAL NOT NULL CHECK (open > 0),
          high REAL NOT NULL CHECK (high > 0 AND high >= low),
          low REAL NOT NULL CHECK (low > 0),
          close REAL NOT NULL CHECK (close > 0),
          volume REAL NOT NULL CHECK (volume >= 0),
          PRIMARY KEY (symbol, timeframe, ts_utc)
        );

        CREATE INDEX IF NOT EXISTS idx_ohlcv_symbol_tf_ts
          ON ohlcv_bars (symbol, timeframe, ts_utc DESC);

        CREATE TABLE IF NOT EXISTS hmm_regime_history (
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          ts_utc INTEGER NOT NULL,
          p_calm REAL NOT NULL CHECK (p_calm >= 0 AND p_calm <= 1),
          p_chop REAL NOT NULL CHECK (p_chop >= 0 AND p_chop <= 1),
          p_stress REAL NOT NULL CHECK (p_stress >= 0 AND p_stress <= 1),
          model_version TEXT NOT NULL,
          PRIMARY KEY (symbol, timeframe, ts_utc)
        );

        CREATE TRIGGER IF NOT EXISTS trg_hmm_regime_immutable_update
        BEFORE UPDATE ON hmm_regime_history
        BEGIN
          SELECT RAISE(ABORT, 'HMM_REGIME_HISTORY_IMMUTABLE: Previously published causal regime rows cannot be overwritten.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_hmm_regime_immutable_delete
        BEFORE DELETE ON hmm_regime_history
        BEGIN
          SELECT RAISE(ABORT, 'HMM_REGIME_HISTORY_IMMUTABLE: Previously published causal regime rows cannot be deleted.');
        END;

        CREATE TABLE IF NOT EXISTS research_trials (
          trial_id TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          params_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          n_obs INTEGER NOT NULL CHECK (n_obs >= 0),
          per_bar_sr REAL NOT NULL,
          ann_sr REAL NOT NULL,
          skew REAL NOT NULL,
          raw_kurt REAL NOT NULL,
          net_sr_lo REAL NOT NULL,
          cpcv_p10_sr REAL NOT NULL,
          pbo REAL NOT NULL CHECK (pbo >= 0 AND pbo <= 1),
          dsr REAL NOT NULL CHECK (dsr >= 0 AND dsr <= 1),
          min_btl_years REAL NOT NULL CHECK (min_btl_years >= 0),
          oos_brier REAL NOT NULL CHECK (oos_brier >= 0),
          oos_ece REAL NOT NULL CHECK (oos_ece >= 0),
          promoted_status TEXT NOT NULL CHECK (promoted_status IN ('PROMOTED', 'REJECTED', 'CANDIDATE_SHADOW'))
        );

        CREATE INDEX IF NOT EXISTS idx_research_trials_strategy
          ON research_trials (strategy_id, created_at DESC);

        CREATE TRIGGER IF NOT EXISTS trg_research_trials_no_delete
        BEFORE DELETE ON research_trials
        BEGIN
          SELECT RAISE(ABORT, 'RESEARCH_TRIALS_APPEND_ONLY: Research trial records cannot be deleted to preserve DSR trial count N.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_research_trials_no_update
        BEFORE UPDATE ON research_trials
        BEGIN
          SELECT RAISE(ABORT, 'RESEARCH_TRIALS_APPEND_ONLY: Research trial records are immutable and cannot be updated.');
        END;

        CREATE TABLE IF NOT EXISTS ledger_entries (
          entry_id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          ts_utc INTEGER NOT NULL,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL', 'FLAT')),
          qty_micro TEXT NOT NULL,
          price_micro TEXT NOT NULL,
          fee_micro TEXT NOT NULL,
          impact_micro TEXT NOT NULL,
          funding_micro TEXT NOT NULL,
          borrow_micro TEXT NOT NULL,
          realized_pnl_micro TEXT NOT NULL,
          balance_after_micro TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_ledger_account_ts
          ON ledger_entries (account_id, ts_utc DESC);

        CREATE TRIGGER IF NOT EXISTS trg_ledger_entries_no_update
        BEFORE UPDATE ON ledger_entries
        BEGIN
          SELECT RAISE(ABORT, 'LEDGER_ENTRIES_IMMUTABLE: Financial ledger entries cannot be updated.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_ledger_entries_no_delete
        BEFORE DELETE ON ledger_entries
        BEGIN
          SELECT RAISE(ABORT, 'LEDGER_ENTRIES_IMMUTABLE: Financial ledger entries cannot be deleted.');
        END;

        CREATE TABLE IF NOT EXISTS verified_cost_schedules (
          schedule_id TEXT PRIMARY KEY,
          exchange TEXT NOT NULL,
          market_type TEXT NOT NULL CHECK (market_type IN ('SPOT', 'PERP')),
          symbol TEXT NOT NULL,
          maker_fee_bps REAL NOT NULL CHECK (maker_fee_bps >= 0 AND maker_fee_bps <= 500),
          taker_fee_bps REAL NOT NULL CHECK (taker_fee_bps >= 0 AND taker_fee_bps <= 500),
          quoted_spread_bps REAL NOT NULL CHECK (quoted_spread_bps >= 0 AND quoted_spread_bps <= 500),
          adv_usd REAL NOT NULL CHECK (adv_usd > 0),
          funding_rate_bps_8h REAL NOT NULL DEFAULT 0,
          calibrated_from_live_book INTEGER NOT NULL CHECK (calibrated_from_live_book IN (0, 1)),
          verified_by TEXT NOT NULL,
          schedule_hash TEXT NOT NULL,
          verified_at_utc TEXT NOT NULL,
          UNIQUE(exchange, market_type, symbol)
        );

        CREATE TABLE IF NOT EXISTS execution_cost_forensics (
          forensic_id TEXT PRIMARY KEY,
          signal_id INTEGER,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
          expected_entry_price REAL NOT NULL CHECK (expected_entry_price > 0),
          actual_exit_price REAL NOT NULL CHECK (actual_exit_price > 0),
          modeled_round_trip_bps REAL NOT NULL CHECK (modeled_round_trip_bps >= 0),
          observed_spread_bps REAL NOT NULL CHECK (observed_spread_bps >= 0),
          estimated_slippage_bps REAL NOT NULL CHECK (estimated_slippage_bps >= 0),
          realized_return_bps REAL NOT NULL,
          cost_drift_bps REAL NOT NULL,
          drift_alert INTEGER NOT NULL CHECK (drift_alert IN (0, 1)),
          recorded_at_utc TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_cost_forensics_symbol_ts
          ON execution_cost_forensics (symbol, recorded_at_utc DESC);

        CREATE TRIGGER IF NOT EXISTS trg_execution_cost_forensics_no_update
        BEFORE UPDATE ON execution_cost_forensics
        BEGIN
          SELECT RAISE(ABORT, 'EXECUTION_COST_FORENSICS_IMMUTABLE: Execution cost forensic logs cannot be updated.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_execution_cost_forensics_no_delete
        BEFORE DELETE ON execution_cost_forensics
        BEGIN
          SELECT RAISE(ABORT, 'EXECUTION_COST_FORENSICS_IMMUTABLE: Execution cost forensic logs cannot be deleted.');
        END;
      `);

      // 2. Non-destructive v4 column extensions on existing ledger_entries & execution_cost_forensics
      if (!this.hasColumn('ledger_entries', 'signal_id')) {
        this.db.exec(`ALTER TABLE ledger_entries ADD COLUMN signal_id INTEGER`);
      }
      if (!this.hasColumn('ledger_entries', 'spread_micro')) {
        this.db.exec(`ALTER TABLE ledger_entries ADD COLUMN spread_micro TEXT NOT NULL DEFAULT '0'`);
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_entries_v4_signal_id
          ON ledger_entries (signal_id) WHERE signal_id IS NOT NULL;
      `);

      if (!this.hasColumn('execution_cost_forensics', 'accounting_model')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN accounting_model TEXT`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'spread_source')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN spread_source TEXT`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'slippage_source')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN slippage_source TEXT`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'entry_book_ts_utc')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN entry_book_ts_utc TEXT`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'exit_book_ts_utc')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN exit_book_ts_utc TEXT`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'arrival_mid_return_bps')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN arrival_mid_return_bps REAL`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'entry_shortfall_bps')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN entry_shortfall_bps REAL`);
      }
      if (!this.hasColumn('execution_cost_forensics', 'exit_shortfall_bps')) {
        this.db.exec(`ALTER TABLE execution_cost_forensics ADD COLUMN exit_shortfall_bps REAL`);
      }
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cost_forensics_signal_id_unique
          ON execution_cost_forensics (signal_id) WHERE signal_id IS NOT NULL;
      `);

      // 3. Schema v4 Authoritative Tables (without archive INSERT lock yet)
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS runtime_metadata (
          meta_key TEXT PRIMARY KEY,
          meta_value TEXT NOT NULL,
          updated_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS signal_id_sequence (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_signal_id INTEGER NOT NULL CHECK (last_signal_id >= 0)
        );

        CREATE TABLE IF NOT EXISTS legacy_signal_archive (
          signal_id INTEGER PRIMARY KEY,
          archive_source TEXT NOT NULL CHECK (archive_source IN ('APP_STATE_PRE_V4', 'ORPHAN_FORENSICS_LEDGER_PRE_V4')),
          provenance_status TEXT NOT NULL CHECK (provenance_status IN ('ARCHIVED_VERBATIM', 'ARCHIVED_ORPHAN_RECONCILED')),
          symbol TEXT NOT NULL,
          side TEXT NOT NULL,
          timeframe TEXT NULL CHECK (timeframe IS NULL),
          legacy_expiry_label TEXT NULL,
          status TEXT NOT NULL DEFAULT 'ARCHIVED_SETTLED',
          entry_candle_open_ts_utc INTEGER NULL CHECK (entry_candle_open_ts_utc IS NULL),
          vertical_expiry_open_ts_utc INTEGER NULL CHECK (vertical_expiry_open_ts_utc IS NULL),
          created_at_utc TEXT NULL,
          legacy_expires_at_utc TEXT NULL,
          settled_at_utc TEXT NULL,
          legacy_entry_price REAL NULL,
          realized_exit_price REAL NULL,
          legacy_settlement_quote_price_5m REAL NULL,
          notional_micro INTEGER NULL CHECK (notional_micro IS NULL),
          realized_pnl_micro TEXT NULL,
          fee_micro TEXT NULL,
          impact_micro TEXT NULL,
          legacy_outcome TEXT NULL,
          legacy_actual_payout REAL NULL,
          forensic_id TEXT NULL,
          ledger_entry_id TEXT NULL,
          raw_legacy_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS signal_records (
          signal_id INTEGER PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          account_id TEXT NOT NULL,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
          timeframe TEXT NOT NULL,
          strategy_name TEXT NOT NULL,
          accounting_model TEXT NOT NULL CHECK (accounting_model IN ('CLOSED_BAR_CLOSE', 'MID_QUOTE', 'EXECUTED_FILL')),
          status TEXT NOT NULL CHECK (status IN ('PENDING', 'SETTLED', 'VOIDED')),
          entry_candle_open_ts_utc INTEGER NOT NULL,
          vertical_expiry_open_ts_utc INTEGER NOT NULL,
          entry_price REAL NOT NULL CHECK (entry_price > 0),
          pt_price REAL NOT NULL CHECK (pt_price > 0),
          sl_price REAL NOT NULL CHECK (sl_price > 0),
          realized_exit_price REAL NULL,
          exit_reason TEXT NULL,
          exit_candle_open_ts_utc INTEGER NULL,
          notional_micro TEXT NOT NULL,
          exposure_clamped INTEGER NOT NULL DEFAULT 0 CHECK (exposure_clamped IN (0, 1)),
          hrp_multiplier REAL NOT NULL CHECK (hrp_multiplier > 0),
          entry_cost_snapshot_json TEXT NOT NULL,
          spread_source TEXT NULL,
          slippage_source TEXT NULL,
          transition_event_id TEXT NULL REFERENCES signal_lifecycle_events(event_id),
          created_at_utc TEXT NOT NULL,
          settled_at_utc TEXT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_signal_records_status
          ON signal_records (status, symbol);

        CREATE TABLE IF NOT EXISTS signal_lifecycle_events (
          event_id TEXT PRIMARY KEY,
          signal_id INTEGER NOT NULL REFERENCES signal_records(signal_id),
          from_status TEXT NOT NULL CHECK (from_status IN ('PENDING')),
          to_status TEXT NOT NULL CHECK (to_status IN ('SETTLED', 'VOIDED')),
          reason_code TEXT NOT NULL,
          details_json TEXT NOT NULL,
          recorded_at_utc TEXT NOT NULL,
          UNIQUE(signal_id, to_status)
        );

        CREATE TABLE IF NOT EXISTS signal_resolution_attempts (
          attempt_id TEXT PRIMARY KEY,
          signal_id INTEGER NOT NULL REFERENCES signal_records(signal_id),
          attempted_at_utc_ms INTEGER NOT NULL,
          failure_class TEXT NOT NULL CHECK (failure_class IN ('EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE', 'TRANSIENT_IO_ERROR')),
          source_results_json TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_signal_resolution_attempts_sig
          ON signal_resolution_attempts (signal_id, attempted_at_utc_ms ASC);

        CREATE TABLE IF NOT EXISTS cusum_state_checkpoints (
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          k_cusum REAL NOT NULL,
          vol_window INTEGER NOT NULL,
          vol_estimator TEXT NOT NULL,
          checkpoint_version INTEGER NOT NULL DEFAULT 1,
          s_pos REAL NOT NULL CHECK (s_pos >= 0.0),
          s_neg REAL NOT NULL CHECK (s_neg <= 0.0),
          last_closed_open_ts_utc INTEGER NOT NULL,
          converged INTEGER NOT NULL CHECK (converged IN (0, 1)),
          state_hash TEXT NOT NULL,
          updated_at_utc TEXT NOT NULL,
          PRIMARY KEY (symbol, timeframe, k_cusum, vol_window, vol_estimator)
        );

        CREATE TABLE IF NOT EXISTS evolution_champions (
          champion_id TEXT PRIMARY KEY,
          strategy_id TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          params_json TEXT NOT NULL,
          weights_json TEXT NOT NULL,
          pbo REAL NOT NULL CHECK (pbo >= 0 AND pbo <= 1),
          dsr REAL NOT NULL CHECK (dsr >= 0 AND dsr <= 1),
          holdout_sharpe REAL NOT NULL,
          holdout_evaluated_at_utc TEXT NOT NULL,
          approval_status TEXT NOT NULL CHECK (approval_status IN ('STAGED_AWAITING_APPROVAL', 'APPROVED_ACTIVE', 'SUPERSEDED', 'REJECTED')),
          approved_by TEXT NULL,
          approved_at_utc TEXT NULL,
          created_at_utc TEXT NOT NULL
        );
      `);

      // 4. Migration-only population of legacy_signal_archive (T3B3.1-P0-004, T3B3-R-002, T3B3-R-003)
      let maxAppStateSignalId = 0;
      const insertArchive = this.db.prepare(`
        INSERT OR IGNORE INTO legacy_signal_archive (
          signal_id, archive_source, provenance_status, symbol, side, timeframe,
          legacy_expiry_label, status, entry_candle_open_ts_utc, vertical_expiry_open_ts_utc,
          created_at_utc, legacy_expires_at_utc, settled_at_utc, legacy_entry_price,
          realized_exit_price, legacy_settlement_quote_price_5m, notional_micro,
          realized_pnl_micro, fee_micro, impact_micro, legacy_outcome,
          legacy_actual_payout, forensic_id, ledger_entry_id, raw_legacy_json
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'ARCHIVED_SETTLED', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      if (this.hasTable('app_state')) {
        const appRow = this.db
          .prepare('SELECT state_json FROM app_state WHERE id = 1')
          .get() as { state_json: string } | undefined;
        if (appRow?.state_json) {
          let parsedState: { signals?: Array<Record<string, unknown>> } | null = null;
          try {
            parsedState = JSON.parse(appRow.state_json) as { signals?: Array<Record<string, unknown>> };
          } catch {
            parsedState = null;
          }
          const legacySignals = Array.isArray(parsedState?.signals) ? parsedState!.signals : [];
          for (const sig of legacySignals) {
            const id = Number(sig.id);
            if (!Number.isInteger(id) || id <= 0) continue;
            if (id > maxAppStateSignalId) maxAppStateSignalId = id;
            insertArchive.run(
              id,
              'APP_STATE_PRE_V4',
              'ARCHIVED_VERBATIM',
              String(sig.asset ?? 'UNKNOWN'),
              String(sig.direction ?? 'UNKNOWN'),
              typeof sig.expiry === 'string' ? sig.expiry : null,
              typeof sig.timestamp === 'string' ? sig.timestamp : null,
              typeof sig.expires_at === 'string' ? sig.expires_at : null,
              typeof sig.recorded_at === 'string' ? sig.recorded_at : null,
              typeof sig.price === 'number' && Number.isFinite(sig.price) ? sig.price : null,
              null, // realized_exit_price strictly NULL for legacy #1-#21
              typeof sig.price_5m === 'number' && Number.isFinite(sig.price_5m) ? sig.price_5m : null,
              null, // realized_pnl_micro strictly NULL
              null, // fee_micro strictly NULL
              null, // impact_micro strictly NULL
              typeof sig.outcome === 'string' ? sig.outcome : null,
              typeof sig.actual_payout === 'number' && Number.isFinite(sig.actual_payout)
                ? sig.actual_payout
                : null,
              null,
              null,
              JSON.stringify(sig)
            );
          }
        }
      }

      // Reconcile pre-v4 orphan signals (#22..N_archive) with strict fail-closed 1:1 cardinality assertion
      const orphanForensics = this.db
        .prepare(
          `SELECT * FROM execution_cost_forensics WHERE signal_id IS NOT NULL AND signal_id > ? ORDER BY signal_id ASC`
        )
        .all(maxAppStateSignalId) as ExecutionCostForensicRow[];

      const allLedgerRows = this.db
        .prepare(`SELECT * FROM ledger_entries`)
        .all() as MicroLedgerEntryRow[];

      const orphanLedgerRows = allLedgerRows
        .map((l) => ({ row: l, parsedSignalId: parseLedgerSignalId(l.entry_id) }))
        .filter((x) => x.parsedSignalId !== null && x.parsedSignalId > maxAppStateSignalId);

      let maxForensicId = 0;
      let maxLedgerSignalId = 0;
      const matchedLedgerEntryIds = new Set<string>();

      for (const f of orphanForensics) {
        const fId = Number(f.signal_id);
        if (fId > maxForensicId) maxForensicId = fId;
        const matches = orphanLedgerRows.filter(
          (l) =>
            l.parsedSignalId === fId &&
            l.row.symbol.trim().toUpperCase() === f.symbol.trim().toUpperCase() &&
            l.row.side === f.side
        );
        if (matches.length !== 1) {
          throw new Error(
            `MIGRATION_ORPHAN_CARDINALITY_VIOLATION: Forensic signal #${fId} (${f.symbol} ${f.side}) matched ${matches.length} ledger rows (expected exactly 1).`
          );
        }
        const matched = matches[0]!.row;
        matchedLedgerEntryIds.add(matched.entry_id);

        insertArchive.run(
          fId,
          'ORPHAN_FORENSICS_LEDGER_PRE_V4',
          'ARCHIVED_ORPHAN_RECONCILED',
          f.symbol,
          f.side,
          null, // legacy_expiry_label NULL
          null, // created_at_utc NULL
          null, // legacy_expires_at_utc NULL
          f.recorded_at_utc,
          f.expected_entry_price,
          f.actual_exit_price,
          null, // legacy_settlement_quote_price_5m NULL
          matched.realized_pnl_micro,
          matched.fee_micro,
          matched.impact_micro,
          null, // legacy_outcome NULL
          null, // legacy_actual_payout NULL
          f.forensic_id,
          matched.entry_id,
          JSON.stringify({ forensic: f, ledger: matched })
        );
      }

      // Bidirectional check: no unmatched orphan sig_led_* ledger rows allowed
      for (const l of orphanLedgerRows) {
        if ((l.parsedSignalId ?? 0) > maxLedgerSignalId) {
          maxLedgerSignalId = l.parsedSignalId ?? 0;
        }
        if (!matchedLedgerEntryIds.has(l.row.entry_id)) {
          throw new Error(
            `MIGRATION_ORPHAN_CARDINALITY_VIOLATION: Ledger row '${l.row.entry_id}' (signal #${l.parsedSignalId}) has no matching execution_cost_forensics record.`
          );
        }
      }

      // Dynamic cutover boundary (T3B3-R-003): NEVER hardcoded 29/30
      const archiveMaxSignalId = Math.max(0, maxAppStateSignalId, maxForensicId, maxLedgerSignalId);
      const nowIso = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO runtime_metadata (meta_key, meta_value, updated_at_utc)
           VALUES (?, ?, ?)
           ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at_utc = excluded.updated_at_utc`
        )
        .run('legacy_archive_max_signal_id', String(archiveMaxSignalId), nowIso);

      this.db
        .prepare(
          `INSERT INTO runtime_metadata (meta_key, meta_value, updated_at_utc)
           VALUES (?, ?, ?)
           ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value, updated_at_utc = excluded.updated_at_utc`
        )
        .run('legacy_archive_locked', '1', nowIso);

      this.db
        .prepare(
          `INSERT INTO signal_id_sequence (id, last_signal_id)
           VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET last_signal_id = MAX(last_signal_id, excluded.last_signal_id)`
        )
        .run(archiveMaxSignalId);

      // 5. Create ALL lock triggers, archive ID guard, lifecycle triggers, and 24-column v_all_signals view
      //    INSIDE THE EXACT SAME ATOMIC TRANSACTION (T3B3.1-P0-005 & P1-004)
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_legacy_archive_no_insert
        BEFORE INSERT ON legacy_signal_archive
        BEGIN
          SELECT RAISE(ABORT, 'LEGACY_ARCHIVE_LOCKED_NO_INSERT: legacy_signal_archive is permanently locked post-migration.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_legacy_archive_no_update
        BEFORE UPDATE ON legacy_signal_archive
        BEGIN
          SELECT RAISE(ABORT, 'LEGACY_ARCHIVE_IMMUTABLE: legacy_signal_archive rows cannot be updated.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_legacy_archive_no_delete
        BEFORE DELETE ON legacy_signal_archive
        BEGIN
          SELECT RAISE(ABORT, 'LEGACY_ARCHIVE_IMMUTABLE: legacy_signal_archive rows cannot be deleted.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_runtime_metadata_lock_archive_keys_upd
        BEFORE UPDATE ON runtime_metadata
        WHEN OLD.meta_key IN ('legacy_archive_max_signal_id', 'legacy_archive_locked')
        BEGIN
          SELECT RAISE(ABORT, 'ARCHIVE_METADATA_IMMUTABLE: Cutover archive boundary metadata cannot be modified.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_runtime_metadata_lock_archive_keys_del
        BEFORE DELETE ON runtime_metadata
        WHEN OLD.meta_key IN ('legacy_archive_max_signal_id', 'legacy_archive_locked')
        BEGIN
          SELECT RAISE(ABORT, 'ARCHIVE_METADATA_IMMUTABLE: Cutover archive boundary metadata cannot be deleted.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_records_id_above_archive
        BEFORE INSERT ON signal_records
        WHEN NEW.signal_id <= CAST(
          (SELECT meta_value FROM runtime_metadata WHERE meta_key = 'legacy_archive_max_signal_id') AS INTEGER
        )
        BEGIN
          SELECT RAISE(ABORT, 'SIGNAL_ID_COLLIDES_WITH_ARCHIVE: New v4 signal_id must exceed legacy_archive_max_signal_id.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_records_insert_pending
        BEFORE INSERT ON signal_records
        WHEN NEW.status != 'PENDING' OR NEW.transition_event_id IS NOT NULL
        BEGIN
          SELECT RAISE(ABORT, 'SIGNAL_MUST_START_PENDING_WITHOUT_TRANSITION: New signals must be inserted in PENDING state without transition_event_id.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_records_terminal_immutable
        BEFORE UPDATE ON signal_records
        WHEN OLD.status IN ('SETTLED', 'VOIDED')
        BEGIN
          SELECT RAISE(ABORT, 'SIGNAL_TERMINAL_STATE_IMMUTABLE: Terminal signal_records rows cannot be modified.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_records_no_delete
        BEFORE DELETE ON signal_records
        BEGIN
          SELECT RAISE(ABORT, 'SIGNAL_RECORDS_DELETE_PROHIBITED: signal_records rows cannot be deleted.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_records_require_matching_audit_event
        BEFORE UPDATE OF status ON signal_records
        WHEN NEW.status IN ('SETTLED', 'VOIDED')
        BEGIN
          SELECT CASE
            WHEN NEW.transition_event_id IS NULL THEN
              RAISE(ABORT, 'MISSING_LIFECYCLE_AUDIT_EVENT: Terminal transition requires transition_event_id.')
            WHEN NOT EXISTS (
              SELECT 1 FROM signal_lifecycle_events e
              WHERE e.event_id = NEW.transition_event_id
                AND e.signal_id = OLD.signal_id
                AND e.from_status = OLD.status
                AND e.to_status = NEW.status
            ) THEN
              RAISE(ABORT, 'INVALID_OR_MISMATCHED_LIFECYCLE_AUDIT_EVENT: transition_event_id must reference a matching signal_lifecycle_events row.')
          END;
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_lifecycle_events_no_update
        BEFORE UPDATE ON signal_lifecycle_events
        BEGIN
          SELECT RAISE(ABORT, 'SIGNAL_LIFECYCLE_EVENTS_IMMUTABLE: Audit lifecycle events cannot be modified.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_signal_lifecycle_events_no_delete
        BEFORE DELETE ON signal_lifecycle_events
        BEGIN
          SELECT RAISE(ABORT, 'SIGNAL_LIFECYCLE_EVENTS_IMMUTABLE: Audit lifecycle events cannot be deleted.');
        END;

        DROP VIEW IF EXISTS v_all_signals;
        CREATE VIEW v_all_signals AS
        SELECT
          signal_id,
          CASE archive_source
            WHEN 'APP_STATE_PRE_V4' THEN 'LEGACY_APP_STATE_PRE_V4'
            ELSE 'LEGACY_ORPHAN_PRE_V4'
          END AS record_era,
          CASE archive_source
            WHEN 'APP_STATE_PRE_V4' THEN 'LEGACY_BINARY_PAYOUT'
            ELSE 'PRE_V4_MICRO_USD_ORPHAN'
          END AS accounting_model,
          provenance_status,
          symbol,
          side,
          timeframe,
          legacy_expiry_label,
          status,
          entry_candle_open_ts_utc,
          vertical_expiry_open_ts_utc,
          created_at_utc,
          settled_at_utc,
          legacy_entry_price AS entry_price,
          realized_exit_price,
          legacy_settlement_quote_price_5m,
          notional_micro,
          realized_pnl_micro,
          fee_micro,
          impact_micro,
          legacy_outcome,
          legacy_actual_payout,
          forensic_id,
          ledger_entry_id
        FROM legacy_signal_archive
        UNION ALL
        SELECT
          s.signal_id,
          'V4_AUTHORITATIVE' AS record_era,
          s.accounting_model,
          'AUTHORITATIVE_V4' AS provenance_status,
          s.symbol,
          s.side,
          s.timeframe,
          NULL AS legacy_expiry_label,
          s.status,
          s.entry_candle_open_ts_utc,
          s.vertical_expiry_open_ts_utc,
          s.created_at_utc,
          s.settled_at_utc,
          s.entry_price,
          s.realized_exit_price,
          NULL AS legacy_settlement_quote_price_5m,
          s.notional_micro,
          l.realized_pnl_micro AS realized_pnl_micro,
          l.fee_micro,
          l.impact_micro,
          s.exit_reason AS legacy_outcome,
          NULL AS legacy_actual_payout,
          f.forensic_id,
          l.entry_id AS ledger_entry_id
        FROM signal_records s
        LEFT JOIN execution_cost_forensics f ON f.signal_id = s.signal_id
        LEFT JOIN ledger_entries l ON l.signal_id = s.signal_id;
      `);

      // Optional test-only fault hook for AT-28 interrupted-migration rollback verification
      if (onBeforeV4CommitForTestOnly) {
        onBeforeV4CommitForTestOnly();
      }

      this.db
        .prepare('INSERT OR IGNORE INTO quant_schema_migrations (version, applied_at_utc) VALUES (?, ?)')
        .run(4, nowIso);
    });

    tx.immediate();
    this.verifyV4TriggerIntegrity();
    this.migrateToV5(nowIso);
  }

  private migrateToV5(nowIso: string): void {
    const v5Row = this.db
      .prepare('SELECT version FROM quant_schema_migrations WHERE version = 5')
      .get() as { version: number } | undefined;
    if (v5Row) return;

    const txV5 = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS genome_v2_runs (
          run_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          symbols_json TEXT NOT NULL,
          generations INTEGER NOT NULL,
          population_size INTEGER NOT NULL,
          unique_evaluated INTEGER NOT NULL,
          duplicate_ast_skips INTEGER NOT NULL,
          trial_count_before INTEGER NOT NULL,
          trial_count_after INTEGER NOT NULL,
          pbo_value REAL,
          pbo_status TEXT NOT NULL,
          adaptive_escalations INTEGER NOT NULL DEFAULT 0,
          best_candidate_id TEXT,
          telemetry_json TEXT NOT NULL,
          created_at_utc TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_genome_v2_runs_created
          ON genome_v2_runs (created_at_utc DESC);

        CREATE TABLE IF NOT EXISTS genome_v2_records (
          candidate_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          genome_id TEXT NOT NULL,
          ast_hash TEXT NOT NULL,
          name TEXT NOT NULL,
          archetype TEXT NOT NULL,
          origin_mode TEXT NOT NULL,
          mode_applied TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          generation INTEGER NOT NULL,
          genome_json TEXT NOT NULL,
          exported_pine_v5 TEXT NOT NULL,
          exported_pine_v6 TEXT NOT NULL,
          oos_trades INTEGER NOT NULL,
          oos_win_rate REAL NOT NULL,
          profit_factor REAL NOT NULL,
          mean_net_return_bps REAL NOT NULL,
          lo_adjusted_sharpe REAL NOT NULL,
          dsr_probability REAL NOT NULL,
          pbo_value REAL,
          pbo_status TEXT NOT NULL,
          max_drawdown REAL NOT NULL,
          cvar95_bps REAL NOT NULL,
          avg_hold_bars REAL NOT NULL,
          fold_consistency REAL NOT NULL,
          plateau_stability REAL NOT NULL,
          plateau_json TEXT NOT NULL,
          holdout_sharpe REAL,
          holdout_trades INTEGER,
          holdout_win_rate REAL,
          holdout_json TEXT,
          pareto_rank INTEGER NOT NULL,
          crowding_distance REAL NOT NULL,
          regime_niche TEXT NOT NULL,
          horizon_niche TEXT NOT NULL,
          ast_node_count INTEGER NOT NULL,
          production_eligible INTEGER NOT NULL CHECK (production_eligible IN (0, 1)),
          unmet_gates_json TEXT NOT NULL,
          created_at_utc TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_genome_v2_records_run_rank
          ON genome_v2_records (run_id, pareto_rank ASC, lo_adjusted_sharpe DESC);

        CREATE INDEX IF NOT EXISTS idx_genome_v2_records_ast_hash
          ON genome_v2_records (ast_hash);

        CREATE TABLE IF NOT EXISTS map_elites_archive (
          timeframe TEXT NOT NULL,
          regime_niche TEXT NOT NULL,
          horizon_niche TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          genome_id TEXT NOT NULL,
          ast_hash TEXT NOT NULL,
          name TEXT NOT NULL,
          archetype TEXT NOT NULL,
          fitness_score REAL NOT NULL,
          lo_adjusted_sharpe REAL NOT NULL,
          dsr_probability REAL NOT NULL,
          pbo_value REAL,
          max_drawdown REAL NOT NULL,
          oos_trades INTEGER NOT NULL,
          plateau_stability REAL NOT NULL,
          production_eligible INTEGER NOT NULL CHECK (production_eligible IN (0, 1)),
          updated_at_utc TEXT NOT NULL,
          PRIMARY KEY (timeframe, regime_niche, horizon_niche)
        );
      `);

      if (!this.hasColumn('evolution_champions', 'genome_v2_json')) {
        this.db.exec(`ALTER TABLE evolution_champions ADD COLUMN genome_v2_json TEXT`);
      }
      if (!this.hasColumn('evolution_champions', 'plateau_stability')) {
        this.db.exec(`ALTER TABLE evolution_champions ADD COLUMN plateau_stability REAL`);
      }
      if (!this.hasColumn('evolution_champions', 'exported_pine_v5')) {
        this.db.exec(`ALTER TABLE evolution_champions ADD COLUMN exported_pine_v5 TEXT`);
      }

      this.db
        .prepare('INSERT OR IGNORE INTO quant_schema_migrations (version, applied_at_utc) VALUES (?, ?)')
        .run(5, nowIso);
    });
    txV5.immediate();

    // Idempotent additive columns for sealed holdout persistence on existing v5 DBs
    const txHoldoutCols = this.db.transaction(() => {
      if (!this.hasColumn('genome_v2_records', 'holdout_sharpe')) {
        this.db.exec(`ALTER TABLE genome_v2_records ADD COLUMN holdout_sharpe REAL`);
      }
      if (!this.hasColumn('genome_v2_records', 'holdout_trades')) {
        this.db.exec(`ALTER TABLE genome_v2_records ADD COLUMN holdout_trades INTEGER`);
      }
      if (!this.hasColumn('genome_v2_records', 'holdout_win_rate')) {
        this.db.exec(`ALTER TABLE genome_v2_records ADD COLUMN holdout_win_rate REAL`);
      }
      if (!this.hasColumn('genome_v2_records', 'holdout_json')) {
        this.db.exec(`ALTER TABLE genome_v2_records ADD COLUMN holdout_json TEXT`);
      }
    });
    txHoldoutCols.immediate();
  }

  public saveGenomeV2EvolutionBatch(input: {
    run: {
      runId: string;
      mode: string;
      timeframe: string;
      symbols: readonly string[];
      generations: number;
      populationSize: number;
      uniqueEvaluated: number;
      duplicateAstSkips: number;
      trialCountBefore: number;
      trialCountAfter: number;
      pboValue: number | null;
      pboStatus: string;
      adaptiveEscalations: number;
      bestCandidateId: string | null;
      telemetryJson: string;
      createdAtUtc: string;
    };
    candidates: ReadonlyArray<{
      candidateId: string;
      genomeId: string;
      astHash: string;
      name: string;
      archetype: string;
      originMode: string;
      modeApplied: string;
      timeframe: string;
      generation: number;
      genomeJson: string;
      exportedPineV5: string;
      exportedPineV6: string;
      oosTrades: number;
      oosWinRate: number;
      profitFactor: number;
      meanNetReturnBps: number;
      loAdjustedSharpe: number;
      dsrProbability: number;
      pboValue: number | null;
      pboStatus: string;
      maxDrawdown: number;
      cvar95Bps: number;
      avgHoldBars: number;
      foldConsistency: number;
      plateauStability: number;
      plateauJson: string;
      holdoutSharpe?: number | null;
      holdoutTrades?: number | null;
      holdoutWinRate?: number | null;
      holdoutJson?: string | null;
      paretoRank: number;
      crowdingDistance: number;
      regimeNiche: string;
      horizonNiche: string;
      astNodeCount: number;
      productionEligible: boolean;
      unmetGatesJson: string;
    }>;
    mapElites: ReadonlyArray<{
      regimeNiche: string;
      horizonNiche: string;
      candidateId: string;
      genomeId: string;
      astHash: string;
      name: string;
      archetype: string;
      fitnessScore: number;
      loAdjustedSharpe: number;
      dsrProbability: number;
      pboValue: number | null;
      maxDrawdown: number;
      oosTrades: number;
      plateauStability: number;
      productionEligible: boolean;
    }>;
  }): void {
    this.runSerializedWrite('saveGenomeV2EvolutionBatch', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO genome_v2_runs (
              run_id, mode, timeframe, symbols_json, generations, population_size,
              unique_evaluated, duplicate_ast_skips, trial_count_before, trial_count_after,
              pbo_value, pbo_status, adaptive_escalations, best_candidate_id, telemetry_json, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.run.runId,
            input.run.mode,
            input.run.timeframe,
            JSON.stringify(input.run.symbols),
            input.run.generations,
            input.run.populationSize,
            input.run.uniqueEvaluated,
            input.run.duplicateAstSkips,
            input.run.trialCountBefore,
            input.run.trialCountAfter,
            input.run.pboValue,
            input.run.pboStatus,
            input.run.adaptiveEscalations,
            input.run.bestCandidateId,
            input.run.telemetryJson,
            input.run.createdAtUtc
          );

        const insCand = this.db.prepare(
          `INSERT OR REPLACE INTO genome_v2_records (
            candidate_id, run_id, genome_id, ast_hash, name, archetype, origin_mode, mode_applied,
            timeframe, generation, genome_json, exported_pine_v5, exported_pine_v6,
            oos_trades, oos_win_rate, profit_factor, mean_net_return_bps, lo_adjusted_sharpe,
            dsr_probability, pbo_value, pbo_status, max_drawdown, cvar95_bps, avg_hold_bars,
            fold_consistency, plateau_stability, plateau_json, holdout_sharpe, holdout_trades,
            holdout_win_rate, holdout_json, pareto_rank, crowding_distance,
            regime_niche, horizon_niche, ast_node_count, production_eligible, unmet_gates_json, created_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const c of input.candidates) {
          insCand.run(
            c.candidateId,
            input.run.runId,
            c.genomeId,
            c.astHash,
            c.name,
            c.archetype,
            c.originMode,
            c.modeApplied,
            c.timeframe,
            c.generation,
            c.genomeJson,
            c.exportedPineV5,
            c.exportedPineV6,
            c.oosTrades,
            c.oosWinRate,
            c.profitFactor,
            c.meanNetReturnBps,
            c.loAdjustedSharpe,
            c.dsrProbability,
            c.pboValue,
            c.pboStatus,
            c.maxDrawdown,
            c.cvar95Bps,
            c.avgHoldBars,
            c.foldConsistency,
            c.plateauStability,
            c.plateauJson,
            c.holdoutSharpe ?? null,
            c.holdoutTrades ?? null,
            c.holdoutWinRate ?? null,
            c.holdoutJson ?? null,
            c.paretoRank,
            c.crowdingDistance,
            c.regimeNiche,
            c.horizonNiche,
            c.astNodeCount,
            c.productionEligible ? 1 : 0,
            c.unmetGatesJson,
            input.run.createdAtUtc
          );
        }

        const upsertMap = this.db.prepare(
          `INSERT INTO map_elites_archive (
            timeframe, regime_niche, horizon_niche, candidate_id, genome_id, ast_hash,
            name, archetype, fitness_score, lo_adjusted_sharpe, dsr_probability, pbo_value,
            max_drawdown, oos_trades, plateau_stability, production_eligible, updated_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(timeframe, regime_niche, horizon_niche) DO UPDATE SET
            candidate_id = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.candidate_id ELSE map_elites_archive.candidate_id END,
            genome_id = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.genome_id ELSE map_elites_archive.genome_id END,
            ast_hash = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.ast_hash ELSE map_elites_archive.ast_hash END,
            name = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.name ELSE map_elites_archive.name END,
            archetype = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.archetype ELSE map_elites_archive.archetype END,
            fitness_score = MAX(map_elites_archive.fitness_score, excluded.fitness_score),
            lo_adjusted_sharpe = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.lo_adjusted_sharpe ELSE map_elites_archive.lo_adjusted_sharpe END,
            dsr_probability = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.dsr_probability ELSE map_elites_archive.dsr_probability END,
            pbo_value = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.pbo_value ELSE map_elites_archive.pbo_value END,
            max_drawdown = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.max_drawdown ELSE map_elites_archive.max_drawdown END,
            oos_trades = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.oos_trades ELSE map_elites_archive.oos_trades END,
            plateau_stability = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.plateau_stability ELSE map_elites_archive.plateau_stability END,
            production_eligible = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.production_eligible ELSE map_elites_archive.production_eligible END,
            updated_at_utc = CASE WHEN excluded.fitness_score >= map_elites_archive.fitness_score THEN excluded.updated_at_utc ELSE map_elites_archive.updated_at_utc END`
        );

        for (const m of input.mapElites) {
          upsertMap.run(
            input.run.timeframe,
            m.regimeNiche,
            m.horizonNiche,
            m.candidateId,
            m.genomeId,
            m.astHash,
            m.name,
            m.archetype,
            m.fitnessScore,
            m.loAdjustedSharpe,
            m.dsrProbability,
            m.pboValue,
            m.maxDrawdown,
            m.oosTrades,
            m.plateauStability,
            m.productionEligible ? 1 : 0,
            input.run.createdAtUtc
          );
        }
      });
      tx.immediate();
    });
  }

  public listGenomeV2Runs(limit = 15): Array<Record<string, unknown>> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.db
      .prepare(`SELECT * FROM genome_v2_runs ORDER BY created_at_utc DESC LIMIT ?`)
      .all(safeLimit) as Array<Record<string, unknown>>;
  }

  public getGenomeV2RunById(runId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare(`SELECT * FROM genome_v2_runs WHERE run_id = ?`)
      .get(runId) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  public listGenomeV2Records(options?: {
    runId?: string;
    timeframe?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 60)));
    if (options?.runId) {
      return this.db
        .prepare(
          `SELECT * FROM genome_v2_records WHERE run_id = ? ORDER BY pareto_rank ASC, lo_adjusted_sharpe DESC LIMIT ?`
        )
        .all(options.runId, safeLimit) as Array<Record<string, unknown>>;
    }
    if (options?.timeframe) {
      return this.db
        .prepare(
          `SELECT * FROM genome_v2_records WHERE timeframe = ? ORDER BY created_at_utc DESC, pareto_rank ASC LIMIT ?`
        )
        .all(options.timeframe, safeLimit) as Array<Record<string, unknown>>;
    }
    return this.db
      .prepare(
        `SELECT * FROM genome_v2_records ORDER BY created_at_utc DESC, pareto_rank ASC LIMIT ?`
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
  }

  public getGenomeV2RecordByCandidateId(candidateId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare(`SELECT * FROM genome_v2_records WHERE candidate_id = ?`)
      .get(candidateId) as Record<string, unknown> | undefined;
    return row ?? null;
  }

  public listMapElitesArchive(timeframe?: string): Array<Record<string, unknown>> {
    if (timeframe) {
      return this.db
        .prepare(
          `SELECT * FROM map_elites_archive WHERE timeframe = ? ORDER BY fitness_score DESC`
        )
        .all(timeframe) as Array<Record<string, unknown>>;
    }
    return this.db
      .prepare(`SELECT * FROM map_elites_archive ORDER BY timeframe ASC, fitness_score DESC`)
      .all() as Array<Record<string, unknown>>;
  }

  public attachGenomeV2ToChampion(
    championId: string,
    genomeV2Json: string,
    plateauStability: number,
    exportedPineV5: string
  ): void {
    this.runSerializedWrite('attachGenomeV2ToChampion', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE evolution_champions
             SET genome_v2_json = ?, plateau_stability = ?, exported_pine_v5 = ?
             WHERE champion_id = ?`
          )
          .run(genomeV2Json, plateauStability, exportedPineV5, championId);
      });
      tx.immediate();
    });
  }

  public getLegacyArchiveMaxSignalId(): number {
    const row = this.db
      .prepare(`SELECT meta_value FROM runtime_metadata WHERE meta_key = 'legacy_archive_max_signal_id'`)
      .get() as { meta_value: string } | undefined;
    return row ? Number(row.meta_value) : 0;
  }

  public listAllSignalsUnified(limit: number = 200): Array<Record<string, unknown>> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    return this.db
      .prepare(`SELECT * FROM v_all_signals ORDER BY signal_id ASC LIMIT ?`)
      .all(safeLimit) as Array<Record<string, unknown>>;
  }

  /**
   * Atomic v4 Signal Creation (HERMES-T3B3.1-P0-002):
   * - Single unambiguous CLAMP_WITH_MIN_THRESHOLD policy inside BEGIN IMMEDIATE
   * - Rejects HRP_BLOCKED when effectiveHrpMultiplier <= 0
   * - Enforces per-asset cap (default 35%) and MAX_GROSS_EXPOSURE (100%)
   * - Allocates monotonic signal_id strictly > legacy_archive_max_signal_id
   */
  public createSignalAtomically(input: CreateSignalAtomicInput): CreateSignalAtomicResult {
    return this.runSerializedWrite('createSignalAtomically', () => {
      const tx = this.db.transaction((): CreateSignalAtomicResult => {
        // 1. Idempotency replay check
        const existing = this.db
          .prepare(`SELECT * FROM signal_records WHERE idempotency_key = ?`)
          .get(input.idempotencyKey) as SignalRecordRow | undefined;
        if (existing) {
          return {
            admitted: true,
            replayed: true,
            reasonCode: 'IDEMPOTENT_REPLAY',
            signal: existing,
            exposureClamped: existing.exposure_clamped === 1,
            availableHeadroomMicro: 0n,
          };
        }

        // 2. HRP fail-closed check
        if (!Number.isFinite(input.effectiveHrpMultiplier) || input.effectiveHrpMultiplier <= 0) {
          return {
            admitted: false,
            replayed: false,
            reasonCode: 'HRP_BLOCKED',
            signal: null,
            exposureClamped: false,
            availableHeadroomMicro: 0n,
          };
        }

        const accountId = input.accountId ?? V4_PAPER_ACCOUNT_ID;
        const initEquityMicro = input.initialAccountEquityMicro ?? DEFAULT_V4_STARTING_EQUITY_MICRO;
        const accountEquityMicro = this.getLatestAccountBalanceMicro(accountId, initEquityMicro);
        if (accountEquityMicro <= 0n) {
          return {
            admitted: false,
            replayed: false,
            reasonCode: 'INSUFFICIENT_EQUITY',
            signal: null,
            exposureClamped: false,
            availableHeadroomMicro: 0n,
          };
        }

        const accountEquityUsd = fromMicroUnits(accountEquityMicro);
        const maxGrossMult = input.maxGrossExposure ?? MAX_GROSS_EXPOSURE;
        const perAssetFrac = input.perAssetCapFraction ?? DEFAULT_PER_ASSET_CAP_FRACTION;
        const maxGrossExposureMicro = floorToMicroUnits(accountEquityUsd * maxGrossMult);
        const maxPerAssetMicro = floorToMicroUnits(accountEquityUsd * perAssetFrac);

        // Sum committed exposure over PENDING rows (zero double-counting)
        const openRows = this.db
          .prepare(`SELECT symbol, notional_micro FROM signal_records WHERE account_id = ? AND status = 'PENDING'`)
          .all(accountId) as Array<{ symbol: string; notional_micro: string }>;

        let currentOpenExposureMicro = 0n;
        let currentAssetExposureMicro = 0n;
        const normSymbol = input.symbol.trim().toUpperCase();
        for (const r of openRows) {
          const n = BigInt(r.notional_micro);
          currentOpenExposureMicro += n;
          if (r.symbol.trim().toUpperCase() === normSymbol) {
            currentAssetExposureMicro += n;
          }
        }

        const grossHeadroomMicro =
          maxGrossExposureMicro > currentOpenExposureMicro
            ? maxGrossExposureMicro - currentOpenExposureMicro
            : 0n;
        const assetHeadroomMicro =
          maxPerAssetMicro > currentAssetExposureMicro
            ? maxPerAssetMicro - currentAssetExposureMicro
            : 0n;
        const availableHeadroomMicro =
          grossHeadroomMicro < assetHeadroomMicro ? grossHeadroomMicro : assetHeadroomMicro;

        const proposedUsd =
          accountEquityUsd * Math.max(0, input.baseRiskFraction) * input.effectiveHrpMultiplier;
        const proposedNotionalMicro = floorToMicroUnits(proposedUsd);
        const permittedNotionalMicro =
          proposedNotionalMicro < availableHeadroomMicro
            ? proposedNotionalMicro
            : availableHeadroomMicro;

        if (permittedNotionalMicro < MIN_ORDER_NOTIONAL_MICRO) {
          return {
            admitted: false,
            replayed: false,
            reasonCode: 'GROSS_EXPOSURE_CAP_REACHED',
            signal: null,
            exposureClamped: false,
            availableHeadroomMicro,
          };
        }

        const exposureClamped = permittedNotionalMicro < proposedNotionalMicro;

        // Allocate next monotonic signal_id atomically
        const seqRow = this.db
          .prepare(`SELECT last_signal_id FROM signal_id_sequence WHERE id = 1`)
          .get() as { last_signal_id: number };
        const nextSignalId = seqRow.last_signal_id + 1;
        this.db
          .prepare(`UPDATE signal_id_sequence SET last_signal_id = ? WHERE id = 1`)
          .run(nextSignalId);

        const createdAt = input.createdAtUtc ?? new Date().toISOString();
        const accountingModel: AccountingModel = input.accountingModel ?? 'CLOSED_BAR_CLOSE';

        this.db
          .prepare(
            `INSERT INTO signal_records (
              signal_id, idempotency_key, account_id, symbol, side, timeframe, strategy_name,
              accounting_model, status, entry_candle_open_ts_utc, vertical_expiry_open_ts_utc,
              entry_price, pt_price, sl_price, realized_exit_price, exit_reason, exit_candle_open_ts_utc,
              notional_micro, exposure_clamped, hrp_multiplier, entry_cost_snapshot_json,
              spread_source, slippage_source, transition_event_id, created_at_utc, settled_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)`
          )
          .run(
            nextSignalId,
            input.idempotencyKey,
            accountId,
            normSymbol,
            input.side,
            input.timeframe,
            input.strategyName,
            accountingModel,
            Math.trunc(input.entryCandleOpenTsUtc),
            Math.trunc(input.verticalExpiryOpenTsUtc),
            input.entryPrice,
            input.ptPrice,
            input.slPrice,
            permittedNotionalMicro.toString(),
            exposureClamped ? 1 : 0,
            input.effectiveHrpMultiplier,
            JSON.stringify(input.entryCostSnapshot),
            createdAt
          );

        const created = this.db
          .prepare(`SELECT * FROM signal_records WHERE signal_id = ?`)
          .get(nextSignalId) as SignalRecordRow;

        return {
          admitted: true,
          replayed: false,
          reasonCode: exposureClamped ? 'ADMITTED_CLAMPED' : 'ADMITTED_FULL',
          signal: created,
          exposureClamped,
          availableHeadroomMicro,
        };
      });

      return tx.immediate();
    });
  }

  /**
   * Atomic Signal Settlement (HERMES-T3B3.1 P0-001, P0-005, P0-006, P1-003):
   * Atomically writes:
   *  1. signal_lifecycle_events (PENDING -> SETTLED)
   *  2. signal_records update referencing transition_event_id (enforced by SQLite trigger)
   *  3. ledger_entries (monotonic 1e8 BigInt conservation with 0n drift)
   *  4. execution_cost_forensics (with UNIQUE(signal_id) & explicit provenance)
   */
  public settleSignalAtomically(input: SettleSignalAtomicInput): SettleSignalAtomicResult {
    return this.runSerializedWrite('settleSignalAtomically', () => {
      const tx = this.db.transaction((): SettleSignalAtomicResult => {
        const sig = this.db
          .prepare(`SELECT * FROM signal_records WHERE signal_id = ?`)
          .get(input.signalId) as SignalRecordRow | undefined;

        if (!sig) {
          throw new Error(`SIGNAL_NOT_FOUND: signal_id=${input.signalId}`);
        }

        // Deterministic idempotent replay if already settled
        if (sig.status === 'SETTLED') {
          const existingLedger = this.db
            .prepare(`SELECT entry_id FROM ledger_entries WHERE signal_id = ?`)
            .get(sig.signal_id) as { entry_id: string } | undefined;
          const existingForensic = this.db
            .prepare(`SELECT forensic_id FROM execution_cost_forensics WHERE signal_id = ?`)
            .get(sig.signal_id) as { forensic_id: string } | undefined;
          return {
            settled: true,
            replayed: true,
            signal: sig,
            accounting: null,
            ledgerEntryId: existingLedger?.entry_id ?? null,
            forensicId: existingForensic?.forensic_id ?? null,
            lifecycleEventId: sig.transition_event_id ?? '',
          };
        }

        if (sig.status !== 'PENDING') {
          throw new Error(`SIGNAL_NOT_PENDING: signal #${sig.signal_id} is '${sig.status}'.`);
        }

        const entryCostSnapshot = JSON.parse(sig.entry_cost_snapshot_json) as EntryCostSnapshot;
        const notionalUsd = fromMicroUnits(BigInt(sig.notional_micro));

        let accounting: AuthoritativeSettlementAccounting;
        if (input.executedFillInput) {
          accounting = computeExecutedFillSettlement({
            ...input.executedFillInput,
            side: sig.side,
            notionalUsd,
          });
        } else if (input.closedBarInput) {
          accounting = computeClosedBarSettlement({
            ...input.closedBarInput,
            side: sig.side,
            notionalUsd,
            entryPrice: sig.entry_price,
            entryCostSnapshot,
          });
        } else {
          throw new Error('SETTLEMENT_ACCOUNTING_INPUT_REQUIRED');
        }

        const settledAt = input.settledAtUtc ?? new Date().toISOString();
        const lifecycleEventId = `sle_${sig.signal_id}_SETTLED_${crypto
          .createHash('sha256')
          .update(`${sig.signal_id}:${input.idempotencyKey}`)
          .digest('hex')
          .slice(0, 12)}`;

        // 1. Insert immutable lifecycle audit event BEFORE updating signal_records
        this.db
          .prepare(
            `INSERT INTO signal_lifecycle_events (
              event_id, signal_id, from_status, to_status, reason_code, details_json, recorded_at_utc
            ) VALUES (?, ?, 'PENDING', 'SETTLED', ?, ?, ?)`
          )
          .run(
            lifecycleEventId,
            sig.signal_id,
            input.exitReason,
            JSON.stringify({
              idempotencyKey: input.idempotencyKey,
              exitCandleOpenTsUtc: input.exitCandleOpenTsUtc,
              accountingModel: accounting.accountingModel,
              spreadSource: accounting.spreadSource,
              slippageSource: accounting.slippageSource,
            }),
            settledAt
          );

        const realizedExitPrice =
          input.executedFillInput?.exitFillPrice ?? input.closedBarInput!.exitPrice;

        // 2. Transition signal_records PENDING -> SETTLED with linked transition_event_id
        this.db
          .prepare(
            `UPDATE signal_records
             SET status = 'SETTLED',
                 realized_exit_price = ?,
                 exit_reason = ?,
                 exit_candle_open_ts_utc = ?,
                 spread_source = ?,
                 slippage_source = ?,
                 transition_event_id = ?,
                 settled_at_utc = ?
             WHERE signal_id = ?`
          )
          .run(
            realizedExitPrice,
            input.exitReason,
            Math.trunc(input.exitCandleOpenTsUtc),
            accounting.spreadSource,
            accounting.slippageSource,
            lifecycleEventId,
            settledAt,
            sig.signal_id
          );

        // 3. Append immutable ledger entry with exact BigInt conservation
        const initEquityMicro = input.initialAccountEquityMicro ?? DEFAULT_V4_STARTING_EQUITY_MICRO;
        const prevBalMicro = this.getLatestAccountBalanceMicro(sig.account_id, initEquityMicro);
        const nextBalMicro =
          prevBalMicro +
          accounting.grossPnlMicro -
          accounting.feeMicro -
          accounting.spreadMicro -
          accounting.impactMicro -
          accounting.fundingMicro -
          accounting.borrowMicro;

        const ledgerEntryId = `v4_led_${sig.signal_id}`;
        this.db
          .prepare(
            `INSERT INTO ledger_entries (
              entry_id, account_id, signal_id, ts_utc, symbol, side,
              qty_micro, price_micro, fee_micro, spread_micro, impact_micro,
              funding_micro, borrow_micro, realized_pnl_micro, balance_after_micro
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            ledgerEntryId,
            sig.account_id,
            sig.signal_id,
            Date.parse(settledAt) || Date.now(),
            sig.symbol,
            sig.side,
            accounting.qtyMicro.toString(),
            accounting.exitPriceMicro.toString(),
            accounting.feeMicro.toString(),
            accounting.spreadMicro.toString(),
            accounting.impactMicro.toString(),
            accounting.fundingMicro.toString(),
            accounting.borrowMicro.toString(),
            accounting.grossPnlMicro.toString(),
            nextBalMicro.toString()
          );

        // Optional fault injection hook for AT-01 atomic rollback verification
        if (input.onAfterLedgerInsertForTestOnly) {
          input.onAfterLedgerInsertForTestOnly();
        }

        // 4. Record immutable execution cost forensic row with UNIQUE(signal_id)
        const forensicId = `v4_fcf_${sig.signal_id}`;
        this.db
          .prepare(
            `INSERT INTO execution_cost_forensics (
              forensic_id, signal_id, symbol, side, expected_entry_price, actual_exit_price,
              modeled_round_trip_bps, observed_spread_bps, estimated_slippage_bps,
              realized_return_bps, cost_drift_bps, drift_alert, recorded_at_utc,
              accounting_model, spread_source, slippage_source,
              entry_book_ts_utc, exit_book_ts_utc,
              arrival_mid_return_bps, entry_shortfall_bps, exit_shortfall_bps
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            forensicId,
            sig.signal_id,
            sig.symbol,
            sig.side,
            sig.entry_price,
            realizedExitPrice,
            accounting.modeledRoundTripBps,
            accounting.appliedSpreadBps,
            accounting.appliedImpactBps,
            accounting.realizedGrossReturnBps,
            accounting.costDriftBps,
            accounting.driftAlert ? 1 : 0,
            settledAt,
            accounting.accountingModel,
            accounting.spreadSource,
            accounting.slippageSource,
            accounting.entryBookTsUtc,
            accounting.exitBookTsUtc,
            accounting.arrivalMidReturnBps,
            accounting.entryShortfallBps,
            accounting.exitShortfallBps
          );

        const updatedSig = this.db
          .prepare(`SELECT * FROM signal_records WHERE signal_id = ?`)
          .get(sig.signal_id) as SignalRecordRow;

        return {
          settled: true,
          replayed: false,
          signal: updatedSig,
          accounting,
          ledgerEntryId,
          forensicId,
          lifecycleEventId,
        };
      });

      return tx.immediate();
    });
  }

  /**
   * Objective Dead-Letter Voiding Gate (HERMES-T3B3.1 P0-005 & T3B3-R-007):
   * Automated PENDING -> VOIDED occurs ONLY when ALL 4 objective criteria hold:
   *  1. status === 'PENDING'
   *  2. nowUtcMs >= vertical_expiry_open_ts_utc + timeframeMs + 24h
   *  3. >= 3 consecutive EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE attempts spaced >= 15 min apart
   *  4. Every one of those 3 attempts confirmed all 3 sources permanently unavailable
   */
  public recordResolutionAttemptAndMaybeVoid(input: ResolutionAttemptInput): {
    voided: boolean;
    status: 'PENDING' | 'SETTLED' | 'VOIDED';
    consecutivePermanentCount: number;
    lifecycleEventId: string | null;
  } {
    return this.runSerializedWrite('recordResolutionAttemptAndMaybeVoid', () => {
      const tx = this.db.transaction(() => {
        const sig = this.db
          .prepare(`SELECT * FROM signal_records WHERE signal_id = ?`)
          .get(input.signalId) as SignalRecordRow | undefined;

        if (!sig) {
          throw new Error(`SIGNAL_NOT_FOUND: signal_id=${input.signalId}`);
        }
        if (sig.status !== 'PENDING') {
          return {
            voided: false,
            status: sig.status,
            consecutivePermanentCount: 0,
            lifecycleEventId: sig.transition_event_id,
          };
        }

        const allThreePermanent =
          input.failureClass === 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE' &&
          input.sourceResults.localOhlcv === 'UNAVAILABLE' &&
          input.sourceResults.binanceSpot === 'UNAVAILABLE' &&
          input.sourceResults.kucoinSpot === 'UNAVAILABLE';

        const effectiveClass: 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE' | 'TRANSIENT_IO_ERROR' =
          allThreePermanent ? 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE' : 'TRANSIENT_IO_ERROR';

        const attemptId = `sra_${sig.signal_id}_${input.attemptedAtUtcMs}_${crypto
          .randomBytes(3)
          .toString('hex')}`;

        this.db
          .prepare(
            `INSERT INTO signal_resolution_attempts (
              attempt_id, signal_id, attempted_at_utc_ms, failure_class, source_results_json
            ) VALUES (?, ?, ?, ?, ?)`
          )
          .run(
            attemptId,
            sig.signal_id,
            Math.trunc(input.attemptedAtUtcMs),
            effectiveClass,
            JSON.stringify(input.sourceResults)
          );

        const attempts = this.db
          .prepare(
            `SELECT attempted_at_utc_ms, failure_class, source_results_json
             FROM signal_resolution_attempts
             WHERE signal_id = ?
             ORDER BY attempted_at_utc_ms ASC`
          )
          .all(sig.signal_id) as Array<{
          attempted_at_utc_ms: number;
          failure_class: string;
          source_results_json: string;
        }>;

        // Count trailing consecutive permanent-unavailable attempts spaced >= 15 min apart
        const MIN_SPACING_MS = 15 * 60_000;
        const qualifyingTs: number[] = [];
        for (let i = attempts.length - 1; i >= 0; i--) {
          const a = attempts[i]!;
          if (a.failure_class !== 'EXCHANGE_DATA_PERMANENTLY_UNAVAILABLE') break;
          const src = JSON.parse(a.source_results_json) as ResolutionAttemptInput['sourceResults'];
          if (
            src.localOhlcv !== 'UNAVAILABLE' ||
            src.binanceSpot !== 'UNAVAILABLE' ||
            src.kucoinSpot !== 'UNAVAILABLE'
          ) {
            break;
          }
          qualifyingTs.unshift(a.attempted_at_utc_ms);
        }

        // Greedy count of spaced timestamps (>= 15 min apart)
        let spacedCount = 0;
        let lastAcceptedTs = Number.NEGATIVE_INFINITY;
        for (const ts of qualifyingTs) {
          if (ts - lastAcceptedTs >= MIN_SPACING_MS) {
            spacedCount++;
            lastAcceptedTs = ts;
          }
        }

        const expiryCloseMs = sig.vertical_expiry_open_ts_utc + input.timeframeMs;
        const past24Hours = input.attemptedAtUtcMs >= expiryCloseMs + 24 * 3_600_000;

        if (past24Hours && spacedCount >= 3) {
          const voidedAt = new Date(input.attemptedAtUtcMs).toISOString();
          const lifecycleEventId = `sle_${sig.signal_id}_VOIDED_${crypto
            .randomBytes(4)
            .toString('hex')}`;

          this.db
            .prepare(
              `INSERT INTO signal_lifecycle_events (
                event_id, signal_id, from_status, to_status, reason_code, details_json, recorded_at_utc
              ) VALUES (?, ?, 'PENDING', 'VOIDED', 'DEAD_LETTER_EXCHANGE_DATA_UNAVAILABLE', ?, ?)`
            )
            .run(
              lifecycleEventId,
              sig.signal_id,
              JSON.stringify({
                spacedPermanentAttempts: spacedCount,
                expiryCloseMs,
                attemptedAtUtcMs: input.attemptedAtUtcMs,
              }),
              voidedAt
            );

          this.db
            .prepare(
              `UPDATE signal_records
               SET status = 'VOIDED',
                   exit_reason = 'DEAD_LETTER_EXCHANGE_DATA_UNAVAILABLE',
                   transition_event_id = ?,
                   settled_at_utc = ?
               WHERE signal_id = ?`
            )
            .run(lifecycleEventId, voidedAt, sig.signal_id);

          return {
            voided: true,
            status: 'VOIDED' as const,
            consecutivePermanentCount: spacedCount,
            lifecycleEventId,
          };
        }

        return {
          voided: false,
          status: 'PENDING' as const,
          consecutivePermanentCount: spacedCount,
          lifecycleEventId: null,
        };
      });

      return tx.immediate();
    });
  }

  public getSignalRecordById(signalId: number): SignalRecordRow | null {
    const row = this.db
      .prepare(`SELECT * FROM signal_records WHERE signal_id = ?`)
      .get(signalId) as SignalRecordRow | undefined;
    return row ?? null;
  }

  public listPendingSignals(accountId?: string): SignalRecordRow[] {
    if (accountId) {
      return this.db
        .prepare(`SELECT * FROM signal_records WHERE status = 'PENDING' AND account_id = ? ORDER BY signal_id ASC`)
        .all(accountId) as SignalRecordRow[];
    }
    return this.db
      .prepare(`SELECT * FROM signal_records WHERE status = 'PENDING' ORDER BY signal_id ASC`)
      .all() as SignalRecordRow[];
  }

  /**
   * Cryptographic & TTL-Enforced Cost Schedule Resolution (AT-07, OD-5 Option B):
   * - Recomputes SHA-256 hash and fails closed with COST_HASH_MISMATCH on tampering
   * - Fails closed with UNVERIFIED_OFFLINE_MANUAL_SCHEDULE if not calibrated from live exchange book
   * - Fails closed with STALE_COST_SCHEDULE if age > maxAgeDays (default 30d)
   */
  public resolveVerifiedCostSchedule(params: {
    symbol: string;
    exchange?: string;
    marketType?: 'SPOT' | 'PERP';
    nowUtcMs?: number;
    maxAgeDays?: number;
    warnAgeDays?: number;
    requireLiveBookCalibration?: boolean;
  }): {
    valid: boolean;
    reasonCode:
      | 'OK'
      | 'NOT_FOUND'
      | 'COST_HASH_MISMATCH'
      | 'STALE_COST_SCHEDULE'
      | 'UNVERIFIED_OFFLINE_MANUAL_SCHEDULE';
    staleWarning: boolean;
    ageDays: number | null;
    snapshot: EntryCostSnapshot | null;
    row: VerifiedCostScheduleRow | null;
  } {
    const exchange = (params.exchange ?? 'BINANCE').trim().toUpperCase();
    const marketType = params.marketType ?? 'SPOT';
    const symbol = params.symbol.trim().toUpperCase();
    const requireLiveBook = params.requireLiveBookCalibration ?? true;
    const row = this.getVerifiedCostSchedule(symbol, exchange, marketType);

    if (!row) {
      return {
        valid: false,
        reasonCode: 'NOT_FOUND',
        staleWarning: false,
        ageDays: null,
        snapshot: null,
        row: null,
      };
    }

    const expectedHash = computeVerifiedCostScheduleHash(row);
    if (expectedHash !== row.schedule_hash) {
      return {
        valid: false,
        reasonCode: 'COST_HASH_MISMATCH',
        staleWarning: false,
        ageDays: null,
        snapshot: null,
        row,
      };
    }

    if (requireLiveBook && Number(row.calibrated_from_live_book) !== 1) {
      return {
        valid: false,
        reasonCode: 'UNVERIFIED_OFFLINE_MANUAL_SCHEDULE',
        staleWarning: false,
        ageDays: null,
        snapshot: null,
        row,
      };
    }

    const nowMs = params.nowUtcMs ?? Date.now();
    const verifiedMs = Date.parse(row.verified_at_utc);
    const maxAgeDays = params.maxAgeDays ?? COST_SCHEDULE_MAX_AGE_DAYS;
    const warnAgeDays = params.warnAgeDays ?? COST_SCHEDULE_WARN_AGE_DAYS;
    const ageDays = Number.isFinite(verifiedMs) ? (nowMs - verifiedMs) / 86_400_000 : Infinity;

    if (!Number.isFinite(ageDays) || ageDays > maxAgeDays) {
      return {
        valid: false,
        reasonCode: 'STALE_COST_SCHEDULE',
        staleWarning: true,
        ageDays: Number.isFinite(ageDays) ? Number(ageDays.toFixed(4)) : null,
        snapshot: null,
        row,
      };
    }

    const snapshot: EntryCostSnapshot = {
      scheduleId: row.schedule_id,
      scheduleHash: row.schedule_hash,
      exchange: row.exchange,
      marketType: row.market_type,
      symbol: row.symbol,
      makerFeeBps: row.maker_fee_bps,
      takerFeeBps: row.taker_fee_bps,
      quotedSpreadBps: row.quoted_spread_bps,
      advUsd: row.adv_usd,
      fundingRateBps8h: row.funding_rate_bps_8h,
      verifiedAtUtc: row.verified_at_utc,
      capturedAtUtc: new Date(nowMs).toISOString(),
    };

    return {
      valid: true,
      reasonCode: 'OK',
      staleWarning: ageDays >= warnAgeDays,
      ageDays: Number(ageDays.toFixed(4)),
      snapshot,
      row,
    };
  }

  // =========================================================================
  // CUSUM Checkpoint Persistence (T3B3.1-P1-001, AT-31)
  // =========================================================================
  public saveCusumCheckpoint(cp: Omit<CusumCheckpointRow, 'updated_at_utc'>): void {
    this.runSerializedWrite('saveCusumCheckpoint', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO cusum_state_checkpoints (
              symbol, timeframe, k_cusum, vol_window, vol_estimator,
              checkpoint_version, s_pos, s_neg, last_closed_open_ts_utc,
              converged, state_hash, updated_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(symbol, timeframe, k_cusum, vol_window, vol_estimator) DO UPDATE SET
              checkpoint_version = excluded.checkpoint_version,
              s_pos = excluded.s_pos,
              s_neg = excluded.s_neg,
              last_closed_open_ts_utc = excluded.last_closed_open_ts_utc,
              converged = excluded.converged,
              state_hash = excluded.state_hash,
              updated_at_utc = excluded.updated_at_utc`
          )
          .run(
            cp.symbol.trim().toUpperCase(),
            cp.timeframe,
            cp.k_cusum,
            Math.trunc(cp.vol_window),
            cp.vol_estimator,
            cp.checkpoint_version,
            cp.s_pos,
            cp.s_neg,
            Math.trunc(cp.last_closed_open_ts_utc),
            cp.converged ? 1 : 0,
            cp.state_hash,
            new Date().toISOString()
          );
      });
      tx.immediate();
    });
  }

  public getCusumCheckpoint(params: {
    symbol: string;
    timeframe: string;
    kCusum: number;
    volWindow: number;
    volEstimator: string;
  }): CusumCheckpointRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM cusum_state_checkpoints
         WHERE symbol = ? AND timeframe = ? AND k_cusum = ? AND vol_window = ? AND vol_estimator = ?`
      )
      .get(
        params.symbol.trim().toUpperCase(),
        params.timeframe,
        params.kCusum,
        Math.trunc(params.volWindow),
        params.volEstimator
      ) as CusumCheckpointRow | undefined;
    return row ?? null;
  }

  // =========================================================================
  // Single Authoritative Evolution Lab Champion Store (AT-12, OD-4 Option B)
  // =========================================================================
  public stageEvolutionChampion(input: {
    championId: string;
    strategyId: string;
    timeframe: string;
    paramsJson: string;
    weightsJson: string;
    pbo: number;
    dsr: number;
    holdoutSharpe: number;
    holdoutEvaluatedAtUtc: string;
  }): EvolutionChampionRow {
    return this.runSerializedWrite('stageEvolutionChampion', () => {
      const tx = this.db.transaction(() => {
        const now = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO evolution_champions (
              champion_id, strategy_id, timeframe, params_json, weights_json,
              pbo, dsr, holdout_sharpe, holdout_evaluated_at_utc,
              approval_status, approved_by, approved_at_utc, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'STAGED_AWAITING_APPROVAL', NULL, NULL, ?)`
          )
          .run(
            input.championId,
            input.strategyId,
            input.timeframe,
            input.paramsJson,
            input.weightsJson,
            input.pbo,
            input.dsr,
            input.holdoutSharpe,
            input.holdoutEvaluatedAtUtc,
            now
          );
        return this.db
          .prepare(`SELECT * FROM evolution_champions WHERE champion_id = ?`)
          .get(input.championId) as EvolutionChampionRow;
      });
      return tx.immediate();
    });
  }

  public approveEvolutionChampion(championId: string, approvedBy: string): EvolutionChampionRow {
    return this.runSerializedWrite('approveEvolutionChampion', () => {
      const tx = this.db.transaction(() => {
        const target = this.db
          .prepare(`SELECT * FROM evolution_champions WHERE champion_id = ?`)
          .get(championId) as EvolutionChampionRow | undefined;
        if (!target) {
          throw new Error(`CHAMPION_NOT_FOUND: ${championId}`);
        }
        const now = new Date().toISOString();
        // Supersede any previously active champion so there is strictly ONE authoritative active champion
        this.db
          .prepare(
            `UPDATE evolution_champions SET approval_status = 'SUPERSEDED' WHERE approval_status = 'APPROVED_ACTIVE'`
          )
          .run();
        this.db
          .prepare(
            `UPDATE evolution_champions
             SET approval_status = 'APPROVED_ACTIVE', approved_by = ?, approved_at_utc = ?
             WHERE champion_id = ?`
          )
          .run(approvedBy.trim() || 'operator', now, championId);
        return this.db
          .prepare(`SELECT * FROM evolution_champions WHERE champion_id = ?`)
          .get(championId) as EvolutionChampionRow;
      });
      return tx.immediate();
    });
  }

  public getActiveEvolutionChampion(): EvolutionChampionRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM evolution_champions WHERE approval_status = 'APPROVED_ACTIVE' ORDER BY approved_at_utc DESC LIMIT 1`
      )
      .get() as EvolutionChampionRow | undefined;
    return row ?? null;
  }

  // =========================================================================
  // Existing Methods (All Writes Routed Through runSerializedWrite)
  // =========================================================================

  public ensureMinSignalIdSequence(minLastId: number): number {
    const safeMin = Number.isFinite(minLastId) && minLastId > 0 ? Math.floor(minLastId) : 0;
    return this.runSerializedWrite('ensureMinSignalIdSequence', () => {
      const tx = this.db.transaction(() => {
        if (safeMin > 0) {
          this.db
            .prepare(
              `UPDATE signal_id_sequence
               SET last_signal_id = CASE WHEN last_signal_id < ? THEN ? ELSE last_signal_id END
               WHERE id = 1`
            )
            .run(safeMin, safeMin);
        }
        const row = this.db
          .prepare(`SELECT last_signal_id FROM signal_id_sequence WHERE id = 1`)
          .get() as { last_signal_id: number } | undefined;
        return row?.last_signal_id ?? safeMin;
      });
      return tx.immediate();
    });
  }

  public migrateLegacyJsonIfEmpty(legacyJsonPath: string): { migratedKeys: number; skipped: boolean } {
    const existingCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM app_state_kv').get() as { cnt: number }
    ).cnt;
    if (existingCount > 0) {
      return { migratedKeys: 0, skipped: true };
    }
    if (!fs.existsSync(legacyJsonPath)) {
      return { migratedKeys: 0, skipped: true };
    }

    const raw = fs.readFileSync(legacyJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const now = new Date().toISOString();
    const importedSignals = Array.isArray(parsed.signals) ? parsed.signals : [];
    let maxImportedSignalId = 0;
    for (const item of importedSignals) {
      if (item && typeof item === 'object' && 'id' in item) {
        const idNum = Number((item as { id?: unknown }).id);
        if (Number.isFinite(idNum) && idNum > maxImportedSignalId) {
          maxImportedSignalId = Math.floor(idNum);
        }
      }
    }

    return this.runSerializedWrite('migrateLegacyJsonIfEmpty', () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO app_state_kv (state_key, value_json, updated_at_utc) VALUES (?, ?, ?)`
      );
      let count = 0;
      const tx = this.db.transaction(() => {
        for (const [k, v] of Object.entries(parsed)) {
          const res = stmt.run(k, JSON.stringify(v), now);
          if (res.changes > 0) count++;
        }
        if (maxImportedSignalId > 0) {
          this.db
            .prepare(
              `UPDATE signal_id_sequence
               SET last_signal_id = CASE WHEN last_signal_id < ? THEN ? ELSE last_signal_id END
               WHERE id = 1`
            )
            .run(maxImportedSignalId, maxImportedSignalId);
        }
      });
      tx.immediate();
      return { migratedKeys: count, skipped: false };
    });
  }

  public setStateKv(key: string, value: unknown): void {
    this.runSerializedWrite('setStateKv', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO app_state_kv (state_key, value_json, updated_at_utc)
             VALUES (?, ?, ?)
             ON CONFLICT(state_key) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at_utc = excluded.updated_at_utc`
          )
          .run(key, JSON.stringify(value), new Date().toISOString());
      });
      tx.immediate();
    });
  }

  public getStateKv<T = unknown>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM app_state_kv WHERE state_key = ?')
      .get(key) as { value_json: string } | undefined;
    return row ? (JSON.parse(row.value_json) as T) : null;
  }

  public upsertOhlcvBars(bars: readonly OhlcvBarRow[]): number {
    if (bars.length === 0) return 0;
    return this.runSerializedWrite('upsertOhlcvBars', () => {
      const stmt = this.db.prepare(
        `INSERT INTO ohlcv_bars (symbol, timeframe, ts_utc, open, high, low, close, volume)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol, timeframe, ts_utc) DO UPDATE SET
           open = excluded.open,
           high = excluded.high,
           low = excluded.low,
           close = excluded.close,
           volume = excluded.volume`
      );
      let written = 0;
      const tx = this.db.transaction(() => {
        for (const b of bars) {
          if (
            !Number.isFinite(b.open) ||
            !Number.isFinite(b.high) ||
            !Number.isFinite(b.low) ||
            !Number.isFinite(b.close) ||
            !Number.isFinite(b.volume) ||
            b.open <= 0 ||
            b.high <= 0 ||
            b.low <= 0 ||
            b.close <= 0 ||
            b.volume < 0
          ) {
            continue;
          }
          const h = Math.max(b.high, b.open, b.close);
          const l = Math.min(b.low, b.open, b.close);
          stmt.run(b.symbol, b.timeframe, Math.trunc(b.ts_utc), b.open, h, l, b.close, b.volume);
          written++;
        }
      });
      tx.immediate();
      return written;
    });
  }

  public getOhlcvBars(symbol: string, timeframe: string, limit: number = 500): OhlcvBarRow[] {
    const safeLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT symbol, timeframe, ts_utc, open, high, low, close, volume
         FROM ohlcv_bars
         WHERE symbol = ? AND timeframe = ?
         ORDER BY ts_utc DESC
         LIMIT ?`
      )
      .all(symbol, timeframe, safeLimit) as OhlcvBarRow[];
    return rows.reverse();
  }

  public appendImmutableHmmRegimes(rows: readonly HmmRegimeHistoryRow[]): {
    inserted: number;
    preservedExisting: number;
  } {
    if (rows.length === 0) return { inserted: 0, preservedExisting: 0 };
    return this.runSerializedWrite('appendImmutableHmmRegimes', () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO hmm_regime_history (
          symbol, timeframe, ts_utc, p_calm, p_chop, p_stress, model_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      let inserted = 0;
      let preservedExisting = 0;
      const tx = this.db.transaction(() => {
        for (const r of rows) {
          const res = stmt.run(
            r.symbol,
            r.timeframe,
            Math.trunc(r.ts_utc),
            Math.max(0, Math.min(1, r.p_calm)),
            Math.max(0, Math.min(1, r.p_chop)),
            Math.max(0, Math.min(1, r.p_stress)),
            r.model_version
          );
          if (res.changes > 0) inserted++;
          else preservedExisting++;
        }
      });
      tx.immediate();
      return { inserted, preservedExisting };
    });
  }

  public getHmmRegimeHistory(
    symbol: string,
    timeframe: string,
    limit: number = 250
  ): HmmRegimeHistoryRow[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT symbol, timeframe, ts_utc, p_calm, p_chop, p_stress, model_version
         FROM hmm_regime_history
         WHERE symbol = ? AND timeframe = ?
         ORDER BY ts_utc DESC
         LIMIT ?`
      )
      .all(symbol, timeframe, safeLimit) as HmmRegimeHistoryRow[];
    return rows.reverse();
  }

  public recordResearchTrial(trial: ResearchTrialRow): { totalTrialsN: number } {
    return this.runSerializedWrite('recordResearchTrial', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO research_trials (
              trial_id, strategy_id, params_json, created_at, n_obs, per_bar_sr,
              ann_sr, skew, raw_kurt, net_sr_lo, cpcv_p10_sr, pbo, dsr,
              min_btl_years, oos_brier, oos_ece, promoted_status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            trial.trial_id,
            trial.strategy_id,
            trial.params_json,
            trial.created_at,
            Math.max(0, Math.trunc(trial.n_obs)),
            Number.isFinite(trial.per_bar_sr) ? trial.per_bar_sr : 0,
            Number.isFinite(trial.ann_sr) ? trial.ann_sr : 0,
            Number.isFinite(trial.skew) ? trial.skew : 0,
            Number.isFinite(trial.raw_kurt) ? trial.raw_kurt : 3,
            Number.isFinite(trial.net_sr_lo) ? trial.net_sr_lo : 0,
            Number.isFinite(trial.cpcv_p10_sr) ? trial.cpcv_p10_sr : 0,
            Math.max(0, Math.min(1, Number.isFinite(trial.pbo) ? trial.pbo : 1)),
            Math.max(0, Math.min(1, Number.isFinite(trial.dsr) ? trial.dsr : 0)),
            Math.max(0, Number.isFinite(trial.min_btl_years) ? trial.min_btl_years : 0),
            Math.max(0, Number.isFinite(trial.oos_brier) ? trial.oos_brier : 1),
            Math.max(0, Number.isFinite(trial.oos_ece) ? trial.oos_ece : 1),
            trial.promoted_status
          );

        const countRow = this.db
          .prepare('SELECT COUNT(*) AS cnt FROM research_trials')
          .get() as { cnt: number };
        return { totalTrialsN: countRow.cnt };
      });
      return tx.immediate();
    });
  }

  public getResearchTrialCount(strategyId?: string): number {
    if (strategyId) {
      const row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM research_trials WHERE strategy_id = ?')
        .get(strategyId) as { cnt: number };
      return row.cnt;
    }
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM research_trials')
      .get() as { cnt: number };
    return row.cnt;
  }

  public listResearchTrials(limit: number = 50, strategyId?: string): ResearchTrialRow[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    if (strategyId) {
      return this.db
        .prepare(
          `SELECT * FROM research_trials WHERE strategy_id = ? ORDER BY created_at DESC LIMIT ?`
        )
        .all(strategyId, safeLimit) as ResearchTrialRow[];
    }
    return this.db
      .prepare(`SELECT * FROM research_trials ORDER BY created_at DESC LIMIT ?`)
      .all(safeLimit) as ResearchTrialRow[];
  }

  public appendLedgerEntry(entry: MicroLedgerEntryInput): void {
    this.runSerializedWrite('appendLedgerEntry', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO ledger_entries (
              entry_id, account_id, signal_id, ts_utc, symbol, side,
              qty_micro, price_micro, fee_micro, spread_micro, impact_micro,
              funding_micro, borrow_micro, realized_pnl_micro, balance_after_micro
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            entry.entry_id,
            entry.account_id,
            entry.signal_id ?? null,
            Math.trunc(entry.ts_utc),
            entry.symbol,
            entry.side,
            entry.qty_micro.toString(),
            entry.price_micro.toString(),
            entry.fee_micro.toString(),
            (entry.spread_micro ?? 0n).toString(),
            entry.impact_micro.toString(),
            entry.funding_micro.toString(),
            entry.borrow_micro.toString(),
            entry.realized_pnl_micro.toString(),
            entry.balance_after_micro.toString()
          );
      });
      tx.immediate();
    });
  }

  public listLedgerEntries(accountId: string, limit: number = 100): MicroLedgerEntryRow[] {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
    return this.db
      .prepare(`SELECT * FROM ledger_entries WHERE account_id = ? ORDER BY ts_utc DESC LIMIT ?`)
      .all(accountId, safeLimit) as MicroLedgerEntryRow[];
  }

  public verifyAccountLedgerConservation(accountId: string, initialBalanceMicro: bigint): {
    conserved: boolean;
    entryCount: number;
    rowMismatchCount: number;
    expectedEndingMicro: bigint;
    recordedEndingMicro: bigint;
    driftMicro: bigint;
  } {
    const rows = this.db
      .prepare(
        `SELECT realized_pnl_micro, fee_micro, spread_micro, impact_micro, funding_micro, borrow_micro, balance_after_micro
         FROM ledger_entries
         WHERE account_id = ?
         ORDER BY ts_utc ASC, rowid ASC`
      )
      .all(accountId) as Array<{
      realized_pnl_micro: string;
      fee_micro: string;
      spread_micro: string;
      impact_micro: string;
      funding_micro: string;
      borrow_micro: string;
      balance_after_micro: string;
    }>;

    let running = initialBalanceMicro;
    let lastRecorded = initialBalanceMicro;
    let rowMismatchCount = 0;
    for (const r of rows) {
      running =
        running +
        BigInt(r.realized_pnl_micro) -
        BigInt(r.fee_micro) -
        BigInt(r.spread_micro ?? '0') -
        BigInt(r.impact_micro) -
        BigInt(r.funding_micro) -
        BigInt(r.borrow_micro);
      lastRecorded = BigInt(r.balance_after_micro);
      if (running !== lastRecorded) {
        rowMismatchCount++;
      }
    }

    const driftMicro = running - lastRecorded;
    return {
      conserved: driftMicro === 0n && rowMismatchCount === 0,
      entryCount: rows.length,
      rowMismatchCount,
      expectedEndingMicro: running,
      recordedEndingMicro: lastRecorded,
      driftMicro,
    };
  }

  public getLatestAccountBalanceMicro(accountId: string, fallbackInitialMicro: bigint): bigint {
    const row = this.db
      .prepare(
        `SELECT balance_after_micro FROM ledger_entries WHERE account_id = ? ORDER BY ts_utc DESC, rowid DESC LIMIT 1`
      )
      .get(accountId) as { balance_after_micro: string } | undefined;
    return row ? BigInt(row.balance_after_micro) : fallbackInitialMicro;
  }

  public upsertVerifiedCostSchedule(input: VerifiedCostScheduleInput): VerifiedCostScheduleRow {
    const exchange = input.exchange.trim().toUpperCase();
    const marketType = input.market_type;
    const symbol = input.symbol.trim().toUpperCase();
    const fundingRate = Number.isFinite(input.funding_rate_bps_8h) ? Number(input.funding_rate_bps_8h) : 0;
    const calibratedInt = input.calibrated_from_live_book ? 1 : 0;
    const verifiedAt = input.verified_at_utc ?? new Date().toISOString();
    const scheduleId = `vcs_${exchange}_${marketType}_${symbol.replace(/[^A-Z0-9]/g, '')}`;

    const scheduleHash = computeVerifiedCostScheduleHash({
      exchange,
      market_type: marketType,
      symbol,
      maker_fee_bps: input.maker_fee_bps,
      taker_fee_bps: input.taker_fee_bps,
      quoted_spread_bps: input.quoted_spread_bps,
      adv_usd: input.adv_usd,
      funding_rate_bps_8h: fundingRate,
      calibrated_from_live_book: calibratedInt,
      verified_by: input.verified_by.trim(),
    });

    this.runSerializedWrite('upsertVerifiedCostSchedule', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO verified_cost_schedules
             (schedule_id, exchange, market_type, symbol, maker_fee_bps, taker_fee_bps, quoted_spread_bps,
              adv_usd, funding_rate_bps_8h, calibrated_from_live_book, verified_by, schedule_hash, verified_at_utc)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(exchange, market_type, symbol) DO UPDATE SET
               maker_fee_bps = excluded.maker_fee_bps,
               taker_fee_bps = excluded.taker_fee_bps,
               quoted_spread_bps = excluded.quoted_spread_bps,
               adv_usd = excluded.adv_usd,
               funding_rate_bps_8h = excluded.funding_rate_bps_8h,
               calibrated_from_live_book = excluded.calibrated_from_live_book,
               verified_by = excluded.verified_by,
               schedule_hash = excluded.schedule_hash,
               verified_at_utc = excluded.verified_at_utc`
          )
          .run(
            scheduleId,
            exchange,
            marketType,
            symbol,
            input.maker_fee_bps,
            input.taker_fee_bps,
            input.quoted_spread_bps,
            input.adv_usd,
            fundingRate,
            calibratedInt,
            input.verified_by.trim(),
            scheduleHash,
            verifiedAt
          );
      });
      tx.immediate();
    });

    return this.getVerifiedCostSchedule(symbol, exchange, marketType)!;
  }

  public getVerifiedCostSchedule(
    symbol: string,
    exchange: string = 'BINANCE',
    marketType: 'SPOT' | 'PERP' = 'SPOT'
  ): VerifiedCostScheduleRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM verified_cost_schedules WHERE exchange = ? AND market_type = ? AND symbol = ?`
      )
      .get(exchange.trim().toUpperCase(), marketType, symbol.trim().toUpperCase()) as
      | VerifiedCostScheduleRow
      | undefined;
    return row ?? null;
  }

  public listVerifiedCostSchedules(): VerifiedCostScheduleRow[] {
    return this.db
      .prepare(`SELECT * FROM verified_cost_schedules ORDER BY symbol ASC, market_type ASC`)
      .all() as VerifiedCostScheduleRow[];
  }

  public recordExecutionCostForensic(input: ExecutionCostForensicInput): void {
    this.runSerializedWrite('recordExecutionCostForensic', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO execution_cost_forensics
             (forensic_id, signal_id, symbol, side, expected_entry_price, actual_exit_price,
              modeled_round_trip_bps, observed_spread_bps, estimated_slippage_bps,
              realized_return_bps, cost_drift_bps, drift_alert, recorded_at_utc,
              accounting_model, spread_source, slippage_source,
              entry_book_ts_utc, exit_book_ts_utc,
              arrival_mid_return_bps, entry_shortfall_bps, exit_shortfall_bps)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.forensic_id,
            input.signal_id ?? null,
            input.symbol.trim().toUpperCase(),
            input.side,
            input.expected_entry_price,
            input.actual_exit_price,
            input.modeled_round_trip_bps,
            input.observed_spread_bps,
            input.estimated_slippage_bps,
            input.realized_return_bps,
            input.cost_drift_bps,
            input.drift_alert ? 1 : 0,
            input.recorded_at_utc ?? new Date().toISOString(),
            input.accounting_model ?? null,
            input.spread_source ?? null,
            input.slippage_source ?? null,
            input.entry_book_ts_utc ?? null,
            input.exit_book_ts_utc ?? null,
            input.arrival_mid_return_bps ?? null,
            input.entry_shortfall_bps ?? null,
            input.exit_shortfall_bps ?? null
          );
      });
      tx.immediate();
    });
  }

  public getExecutionCostForensicsSummary(
    symbol?: string,
    limit: number = 100
  ): {
    totalRecords: number;
    driftAlertCount: number;
    hasActiveDriftAlert: boolean;
    meanDriftBps: number;
    p95DriftBps: number;
    records: ExecutionCostForensicRow[];
  } {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = symbol
      ? (this.db
          .prepare(
            `SELECT * FROM execution_cost_forensics WHERE symbol = ? ORDER BY recorded_at_utc DESC LIMIT ?`
          )
          .all(symbol.trim().toUpperCase(), safeLimit) as ExecutionCostForensicRow[])
      : (this.db
          .prepare(
            `SELECT * FROM execution_cost_forensics ORDER BY recorded_at_utc DESC LIMIT ?`
          )
          .all(safeLimit) as ExecutionCostForensicRow[]);

    if (rows.length === 0) {
      return {
        totalRecords: 0,
        driftAlertCount: 0,
        hasActiveDriftAlert: false,
        meanDriftBps: 0,
        p95DriftBps: 0,
        records: [],
      };
    }

    const drifts = rows.map((r) => r.cost_drift_bps);
    const meanDrift = drifts.reduce((a, b) => a + b, 0) / drifts.length;
    const sorted = [...drifts].sort((a, b) => a - b);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    const driftAlertCount = rows.filter((r) => r.drift_alert === 1).length;

    return {
      totalRecords: rows.length,
      driftAlertCount,
      hasActiveDriftAlert: driftAlertCount > 0 && meanDrift > 3.0,
      meanDriftBps: Number(meanDrift.toFixed(4)),
      p95DriftBps: Number((sorted[p95Idx] ?? 0).toFixed(4)),
      records: rows,
    };
  }

  public checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'TRUNCATE'): unknown {
    if (this.closed || this.dbPath === ':memory:') return null;
    return this.db.pragma(`wal_checkpoint(${mode})`);
  }

  public createUnifiedBackupService(options?: {
    baseBackupDir?: string;
    getForbiddenSecretBuffers?: () => readonly Buffer[];
    drainTimeoutMs?: number;
  }): UnifiedBackupService {
    return new UnifiedBackupService({
      db: this.db,
      gate: this.quiescenceGate,
      baseBackupDir: options?.baseBackupDir ?? path.resolve('data', 'backups'),
      getForbiddenSecretBuffers: options?.getForbiddenSecretBuffers,
      drainTimeoutMs: options?.drainTimeoutMs,
    });
  }

  public async createVerifiedOnlineBackup(options?: {
    baseBackupDir?: string;
    filenamePrefix?: string;
    getForbiddenSecretBuffers?: () => readonly Buffer[];
    drainTimeoutMs?: number;
  }): Promise<VerifiedBackupResult> {
    const svc = this.createUnifiedBackupService(options);
    return svc.createVerifiedBackup({
      filenamePrefix: options?.filenamePrefix ?? 'hermes',
      drainTimeoutMs: options?.drainTimeoutMs,
    });
  }

  /**
   * Synchronous backup helper preserved for legacy test compatibility (upgrades to integrity_check + foreign_key_check).
   */
  public createOnlineBackup(destinationPath: string): {
    backupPath: string;
    quickCheckOk: boolean;
    integrityCheckOk: boolean;
    foreignKeyCheckOk: boolean;
    journalMode: string;
  } {
    const resolvedDest = path.resolve(destinationPath);
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
    if (fs.existsSync(resolvedDest)) {
      fs.unlinkSync(resolvedDest);
    }
    this.db.prepare('VACUUM INTO ?').run(resolvedDest);

    const verifyDb = new Database(resolvedDest, { readonly: true });
    try {
      const checkRes = String(verifyDb.pragma('integrity_check', { simple: true })).toLowerCase();
      const integrityCheckOk = checkRes === 'ok';
      if (!integrityCheckOk) {
        throw new Error(`SQLITE_BACKUP_INTEGRITY_FAILED: ${checkRes}`);
      }
      const fk = verifyDb.pragma('foreign_key_check') as unknown[];
      const foreignKeyCheckOk = Array.isArray(fk) && fk.length === 0;
      if (!foreignKeyCheckOk) {
        throw new Error(`SQLITE_BACKUP_FOREIGN_KEY_CHECK_FAILED: ${fk.length} violation(s).`);
      }
      return {
        backupPath: resolvedDest,
        quickCheckOk: integrityCheckOk,
        integrityCheckOk,
        foreignKeyCheckOk,
        journalMode: this.getJournalMode(),
      };
    } finally {
      verifyDb.close();
    }
  }

  public getJournalMode(): string {
    return String(this.db.pragma('journal_mode', { simple: true }) ?? 'unknown');
  }

  public getStats(): {
    ok: boolean;
    schemaVersion: number;
    journalMode: string;
    ohlcvBarsCount: number;
    hmmHistoryCount: number;
    researchTrialsCount: number;
    ledgerEntriesCount: number;
    verifiedCostSchedulesCount: number;
    costForensicsCount: number;
    appStateKvCount: number;
    legacyArchiveCount: number;
    v4SignalRecordsCount: number;
    legacyArchiveMaxSignalId: number;
    genomeV2RunsCount: number;
    genomeV2RecordsCount: number;
    mapElitesArchiveCount: number;
  } {
    const quickOk = String(this.db.pragma('quick_check', { simple: true })).toLowerCase() === 'ok';
    const countOf = (table: string): number =>
      (this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }).cnt;
    return {
      ok: !this.closed && quickOk,
      schemaVersion: QUANT_DB_SCHEMA_VERSION,
      journalMode: this.getJournalMode(),
      ohlcvBarsCount: countOf('ohlcv_bars'),
      hmmHistoryCount: countOf('hmm_regime_history'),
      researchTrialsCount: countOf('research_trials'),
      ledgerEntriesCount: countOf('ledger_entries'),
      verifiedCostSchedulesCount: countOf('verified_cost_schedules'),
      costForensicsCount: countOf('execution_cost_forensics'),
      appStateKvCount: countOf('app_state_kv'),
      legacyArchiveCount: countOf('legacy_signal_archive'),
      v4SignalRecordsCount: countOf('signal_records'),
      legacyArchiveMaxSignalId: this.getLegacyArchiveMaxSignalId(),
      genomeV2RunsCount: countOf('genome_v2_runs'),
      genomeV2RecordsCount: countOf('genome_v2_records'),
      mapElitesArchiveCount: countOf('map_elites_archive'),
    };
  }

  public getRawDatabaseForTestOnly(): Database.Database {
    return this.db;
  }

  public close(): void {
    if (this.closed) return;
    if (this.checkpointTimer) {
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    try {
      if (this.ownsDbHandle && this.dbPath !== ':memory:') {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      }
    } finally {
      if (this.ownsDbHandle) {
        this.db.close();
      }
      this.closed = true;
    }
  }
}
