import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { WriteQuiescenceGate } from '../../server/db/quiescenceBackup.js';

export const SQLITE_SCHEMA_VERSION = 1;

export interface SqliteStoreOptions {
  dbPath: string;
  checkpointIntervalMs?: number;
  sharedDb?: Database.Database;
  quiescenceGate?: WriteQuiescenceGate;
}

export interface StoredLabCandidate {
  candidateId: string;
  runId: string;
  parentStrategyId: number;
  name: string;
  timeframe: string;
  paramsJson: string;
  weightsJson: string;
  oosTrades: number;
  oosWinRate: number;
  oosSharpe: number;
  loAdjustedSharpe: number;
  deflatedSharpeProb: number;
  trialCountN: number;
  costValidated: boolean;
  isTestFixtureResult: boolean;
  productionEligible: boolean;
  overallStatus: string;
  verdictHash: string;
  reportJson: string;
  createdAtUtc: string;
}

export interface StoredLabRun {
  runId: string;
  parentStrategyId: number;
  timeframe: string;
  dataSource: string;
  costMode: string;
  candidateCount: number;
  bestCandidateId: string | null;
  trialCountAfter: number;
  createdAtUtc: string;
}

export interface StoredAuthCredential {
  scryptSalt: string;
  scryptHash: string;
  claimedAtUtc: string;
}

export interface SqliteHealthSnapshot {
  ok: boolean;
  schemaVersion: number;
  journalMode: string;
  dbPath: string;
  trialCountN: number;
  labRunCount: number;
  labCandidateCount: number;
  ledgerEntryCount: number;
}

/**
 * Schema-versioned SQLite WAL repository using better-sqlite3:
 * - Local NVMe/filesystem WAL mode (PRAGMA journal_mode = WAL)
 * - Single-handle sharing + WriteQuiescenceGate coordination
 * - BEGIN IMMEDIATE transactions for all writes
 * - Scheduled WAL TRUNCATE checkpointing
 */
export class HermesSqliteStore {
  public readonly dbPath: string;
  public readonly quiescenceGate: WriteQuiescenceGate;
  private readonly db: Database.Database;
  private readonly ownsDbHandle: boolean;
  private checkpointTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: SqliteStoreOptions) {
    const resolvedPath =
      options.dbPath === ':memory:' ? ':memory:' : path.resolve(options.dbPath);

    if (resolvedPath !== ':memory:' && !options.sharedDb) {
      if (resolvedPath.startsWith('/nfs/') || resolvedPath.startsWith('\\\\')) {
        throw new Error('SQLITE_NETWORK_DISK_FORBIDDEN: SQLite WAL must run on local disk, not network filesystems.');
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

    this.migrate();

    const intervalMs = options.checkpointIntervalMs ?? 5 * 60_000;
    if (resolvedPath !== ':memory:' && intervalMs > 0) {
      this.checkpointTimer = setInterval(() => {
        try {
          if (this.quiescenceGate.getState() === 'OPEN') {
            this.runWalCheckpoint('TRUNCATE');
          }
        } catch {
          // non-fatal background checkpoint error
        }
      }, intervalMs);
      this.checkpointTimer.unref();
    }
  }

  public getDatabaseHandle(): Database.Database {
    return this.db;
  }

  private runGuardedWrite<T>(callerTag: string, fn: () => T): T {
    return this.quiescenceGate.runSyncWrite(callerTag, fn);
  }

  private migrate(): void {
    const runMigration = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          state_json TEXT NOT NULL,
          updated_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS quant_trial_counter (
          scope TEXT PRIMARY KEY,
          trial_count INTEGER NOT NULL,
          last_strategy_name TEXT NOT NULL,
          updated_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS exact_ledger_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ref_id TEXT NOT NULL,
          asset TEXT NOT NULL,
          scale_digits INTEGER NOT NULL,
          notional_minor TEXT NOT NULL,
          gross_pnl_minor TEXT NOT NULL,
          fee_minor TEXT NOT NULL,
          spread_minor TEXT NOT NULL,
          slippage_minor TEXT NOT NULL,
          net_pnl_minor TEXT NOT NULL,
          balance_after_minor TEXT NOT NULL,
          timestamp_utc TEXT NOT NULL
        );

        CREATE TRIGGER IF NOT EXISTS trg_exact_ledger_no_update
        BEFORE UPDATE ON exact_ledger_entries
        BEGIN
          SELECT RAISE(ABORT, 'EXACT_LEDGER_IMMUTABLE: Exact ledger entries cannot be updated.');
        END;

        CREATE TRIGGER IF NOT EXISTS trg_exact_ledger_no_delete
        BEFORE DELETE ON exact_ledger_entries
        BEGIN
          SELECT RAISE(ABORT, 'EXACT_LEDGER_IMMUTABLE: Exact ledger entries cannot be deleted.');
        END;

        CREATE TABLE IF NOT EXISTS lab_runs (
          run_id TEXT PRIMARY KEY,
          parent_strategy_id INTEGER NOT NULL,
          timeframe TEXT NOT NULL,
          data_source TEXT NOT NULL,
          cost_mode TEXT NOT NULL,
          candidate_count INTEGER NOT NULL,
          best_candidate_id TEXT,
          trial_count_after INTEGER NOT NULL,
          created_at_utc TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS lab_candidates (
          candidate_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          parent_strategy_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          params_json TEXT NOT NULL,
          weights_json TEXT NOT NULL,
          oos_trades INTEGER NOT NULL,
          oos_win_rate REAL NOT NULL,
          oos_sharpe REAL NOT NULL,
          lo_adjusted_sharpe REAL NOT NULL,
          deflated_sharpe_prob REAL NOT NULL,
          trial_count_n INTEGER NOT NULL,
          cost_validated INTEGER NOT NULL,
          is_test_fixture_result INTEGER NOT NULL,
          production_eligible INTEGER NOT NULL,
          overall_status TEXT NOT NULL,
          verdict_hash TEXT NOT NULL,
          report_json TEXT NOT NULL,
          created_at_utc TEXT NOT NULL,
          FOREIGN KEY (run_id) REFERENCES lab_runs(run_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS auth_credentials (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          scrypt_salt TEXT NOT NULL,
          scrypt_hash TEXT NOT NULL,
          claimed_at_utc TEXT NOT NULL
        );
      `);

      const existing = this.db
        .prepare('SELECT version FROM schema_migrations WHERE version = ?')
        .get(SQLITE_SCHEMA_VERSION) as { version: number } | undefined;

      if (!existing) {
        this.db
          .prepare('INSERT INTO schema_migrations (version, applied_at_utc) VALUES (?, ?)')
          .run(SQLITE_SCHEMA_VERSION, new Date().toISOString());
      }
    });

    runMigration.immediate();
  }

  public getJournalMode(): string {
    const row = this.db.pragma('journal_mode', { simple: true });
    return String(row ?? 'unknown');
  }

  public loadAppStateJson(): string | null {
    const row = this.db.prepare('SELECT state_json FROM app_state WHERE id = 1').get() as
      | { state_json: string }
      | undefined;
    return row ? row.state_json : null;
  }

  public saveAppStateJson(stateJson: string): void {
    this.runGuardedWrite('sqliteStore.saveAppStateJson', () => {
      const tx = this.db.transaction((payload: string) => {
        this.db
          .prepare(
            `INSERT INTO app_state (id, state_json, updated_at_utc)
             VALUES (1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, updated_at_utc = excluded.updated_at_utc`
          )
          .run(payload, new Date().toISOString());
      });
      tx.immediate(stateJson);
    });
  }

  /**
   * Persists the exact count of distinct strategy trials N used by Deflated Sharpe Ratio (DSR).
   */
  public getTrialCount(scope: string = 'global'): number {
    const row = this.db
      .prepare('SELECT trial_count FROM quant_trial_counter WHERE scope = ?')
      .get(scope) as { trial_count: number } | undefined;
    return row ? row.trial_count : 0;
  }

  public incrementTrialCount(
    delta: number,
    strategyName: string,
    scope: string = 'global'
  ): number {
    if (!Number.isInteger(delta) || delta < 1) {
      throw new Error(`Invalid trial count increment: ${delta}`);
    }
    return this.runGuardedWrite('sqliteStore.incrementTrialCount', () => {
      const tx = this.db.transaction(() => {
        const now = new Date().toISOString();
        const existing = this.db
          .prepare('SELECT trial_count FROM quant_trial_counter WHERE scope = ?')
          .get(scope) as { trial_count: number } | undefined;
        const nextCount = (existing?.trial_count ?? 0) + delta;
        this.db
          .prepare(
            `INSERT INTO quant_trial_counter (scope, trial_count, last_strategy_name, updated_at_utc)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(scope) DO UPDATE SET
               trial_count = excluded.trial_count,
               last_strategy_name = excluded.last_strategy_name,
               updated_at_utc = excluded.updated_at_utc`
          )
          .run(scope, nextCount, strategyName, now);
        return nextCount;
      });
      return tx.immediate();
    });
  }

  /**
   * Monotonically raises the persisted trial counter floor so unified stores
   * (research_trials + quant_trial_counter) never undercount DSR trials N.
   */
  public syncTrialCountFloor(
    minCount: number,
    strategyName: string,
    scope: string = 'global'
  ): number {
    const safeFloor = Math.max(0, Math.floor(minCount));
    return this.runGuardedWrite('sqliteStore.syncTrialCountFloor', () => {
      const tx = this.db.transaction(() => {
        const existing = this.db
          .prepare('SELECT trial_count FROM quant_trial_counter WHERE scope = ?')
          .get(scope) as { trial_count: number } | undefined;
        const current = existing?.trial_count ?? 0;
        if (safeFloor <= current) return current;
        const now = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO quant_trial_counter (scope, trial_count, last_strategy_name, updated_at_utc)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(scope) DO UPDATE SET
               trial_count = excluded.trial_count,
               last_strategy_name = excluded.last_strategy_name,
               updated_at_utc = excluded.updated_at_utc`
          )
          .run(scope, safeFloor, strategyName, now);
        return safeFloor;
      });
      return tx.immediate();
    });
  }

  public appendExactLedgerEntry(entry: {
    refId: string;
    asset: string;
    scaleDigits: number;
    notionalMinor: bigint;
    grossPnlMinor: bigint;
    feeMinor: bigint;
    spreadMinor: bigint;
    slippageMinor: bigint;
    netPnlMinor: bigint;
    balanceAfterMinor: bigint;
    timestampUtc?: string;
  }): number {
    return this.runGuardedWrite('sqliteStore.appendExactLedgerEntry', () => {
      const tx = this.db.transaction(() => {
        const info = this.db
          .prepare(
            `INSERT INTO exact_ledger_entries (
              ref_id, asset, scale_digits, notional_minor, gross_pnl_minor,
              fee_minor, spread_minor, slippage_minor, net_pnl_minor,
              balance_after_minor, timestamp_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            entry.refId,
            entry.asset,
            entry.scaleDigits,
            entry.notionalMinor.toString(),
            entry.grossPnlMinor.toString(),
            entry.feeMinor.toString(),
            entry.spreadMinor.toString(),
            entry.slippageMinor.toString(),
            entry.netPnlMinor.toString(),
            entry.balanceAfterMinor.toString(),
            entry.timestampUtc ?? new Date().toISOString()
          );
        return Number(info.lastInsertRowid);
      });
      return tx.immediate();
    });
  }

  public listExactLedgerEntries(limit: number = 100): Array<{
    id: number;
    refId: string;
    asset: string;
    scaleDigits: number;
    notionalMinor: string;
    grossPnlMinor: string;
    feeMinor: string;
    spreadMinor: string;
    slippageMinor: string;
    netPnlMinor: string;
    balanceAfterMinor: string;
    timestampUtc: string;
  }> {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
    return this.db
      .prepare(
        `SELECT id, ref_id AS refId, asset, scale_digits AS scaleDigits,
                notional_minor AS notionalMinor, gross_pnl_minor AS grossPnlMinor,
                fee_minor AS feeMinor, spread_minor AS spreadMinor,
                slippage_minor AS slippageMinor, net_pnl_minor AS netPnlMinor,
                balance_after_minor AS balanceAfterMinor, timestamp_utc AS timestampUtc
         FROM exact_ledger_entries ORDER BY id DESC LIMIT ?`
      )
      .all(safeLimit) as any[];
  }

  public saveLabRunAndCandidates(run: StoredLabRun, candidates: StoredLabCandidate[]): void {
    this.runGuardedWrite('sqliteStore.saveLabRunAndCandidates', () => {
      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO lab_runs (
              run_id, parent_strategy_id, timeframe, data_source, cost_mode,
              candidate_count, best_candidate_id, trial_count_after, created_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            run.runId,
            run.parentStrategyId,
            run.timeframe,
            run.dataSource,
            run.costMode,
            run.candidateCount,
            run.bestCandidateId,
            run.trialCountAfter,
            run.createdAtUtc
          );

        const insertCand = this.db.prepare(
          `INSERT INTO lab_candidates (
            candidate_id, run_id, parent_strategy_id, name, timeframe,
            params_json, weights_json, oos_trades, oos_win_rate, oos_sharpe,
            lo_adjusted_sharpe, deflated_sharpe_prob, trial_count_n,
            cost_validated, is_test_fixture_result, production_eligible,
            overall_status, verdict_hash, report_json, created_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const c of candidates) {
          insertCand.run(
            c.candidateId,
            c.runId,
            c.parentStrategyId,
            c.name,
            c.timeframe,
            c.paramsJson,
            c.weightsJson,
            c.oosTrades,
            c.oosWinRate,
            c.oosSharpe,
            c.loAdjustedSharpe,
            c.deflatedSharpeProb,
            c.trialCountN,
            c.costValidated ? 1 : 0,
            c.isTestFixtureResult ? 1 : 0,
            c.productionEligible ? 1 : 0,
            c.overallStatus,
            c.verdictHash,
            c.reportJson,
            c.createdAtUtc
          );
        }
      });
      tx.immediate();
    });
  }

  public listLabRuns(limit: number = 20): StoredLabRun[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .prepare(
        `SELECT run_id AS runId, parent_strategy_id AS parentStrategyId, timeframe,
                data_source AS dataSource, cost_mode AS costMode,
                candidate_count AS candidateCount, best_candidate_id AS bestCandidateId,
                trial_count_after AS trialCountAfter, created_at_utc AS createdAtUtc
         FROM lab_runs ORDER BY created_at_utc DESC LIMIT ?`
      )
      .all(safeLimit) as StoredLabRun[];
  }

  public listLabCandidates(limit: number = 50): StoredLabCandidate[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT candidate_id AS candidateId, run_id AS runId, parent_strategy_id AS parentStrategyId,
                name, timeframe, params_json AS paramsJson, weights_json AS weightsJson,
                oos_trades AS oosTrades, oos_win_rate AS oosWinRate, oos_sharpe AS oosSharpe,
                lo_adjusted_sharpe AS loAdjustedSharpe, deflated_sharpe_prob AS deflatedSharpeProb,
                trial_count_n AS trialCountN, cost_validated AS costValidated,
                is_test_fixture_result AS isTestFixtureResult, production_eligible AS productionEligible,
                overall_status AS overallStatus, verdict_hash AS verdictHash,
                report_json AS reportJson, created_at_utc AS createdAtUtc
         FROM lab_candidates
         ORDER BY deflated_sharpe_prob DESC, lo_adjusted_sharpe DESC, created_at_utc DESC
         LIMIT ?`
      )
      .all(safeLimit) as any[];

    return rows.map((r) => ({
      ...r,
      costValidated: Boolean(r.costValidated),
      isTestFixtureResult: Boolean(r.isTestFixtureResult),
      productionEligible: Boolean(r.productionEligible),
    }));
  }

  public getLabCandidateById(candidateId: string): StoredLabCandidate | null {
    const r = this.db
      .prepare(
        `SELECT candidate_id AS candidateId, run_id AS runId, parent_strategy_id AS parentStrategyId,
                name, timeframe, params_json AS paramsJson, weights_json AS weightsJson,
                oos_trades AS oosTrades, oos_win_rate AS oosWinRate, oos_sharpe AS oosSharpe,
                lo_adjusted_sharpe AS loAdjustedSharpe, deflated_sharpe_prob AS deflatedSharpeProb,
                trial_count_n AS trialCountN, cost_validated AS costValidated,
                is_test_fixture_result AS isTestFixtureResult, production_eligible AS productionEligible,
                overall_status AS overallStatus, verdict_hash AS verdictHash,
                report_json AS reportJson, created_at_utc AS createdAtUtc
         FROM lab_candidates WHERE candidate_id = ?`
      )
      .get(candidateId) as any;

    if (!r) return null;
    return {
      ...r,
      costValidated: Boolean(r.costValidated),
      isTestFixtureResult: Boolean(r.isTestFixtureResult),
      productionEligible: Boolean(r.productionEligible),
    };
  }

  public getAuthCredential(): StoredAuthCredential | null {
    const row = this.db
      .prepare(
        'SELECT scrypt_salt AS scryptSalt, scrypt_hash AS scryptHash, claimed_at_utc AS claimedAtUtc FROM auth_credentials WHERE id = 1'
      )
      .get() as StoredAuthCredential | undefined;
    return row ?? null;
  }

  /**
   * Atomically claims the first-run admin credential once. Throws if already claimed.
   */
  public claimAuthCredentialOnce(scryptSalt: string, scryptHash: string): StoredAuthCredential {
    return this.runGuardedWrite('sqliteStore.claimAuthCredentialOnce', () => {
      const tx = this.db.transaction(() => {
        const existing = this.db.prepare('SELECT id FROM auth_credentials WHERE id = 1').get();
        if (existing) {
          const err: any = new Error('Admin credential has already been claimed.');
          err.code = 'ADMIN_ALREADY_CLAIMED';
          throw err;
        }
        const claimedAtUtc = new Date().toISOString();
        this.db
          .prepare(
            'INSERT INTO auth_credentials (id, scrypt_salt, scrypt_hash, claimed_at_utc) VALUES (1, ?, ?, ?)'
          )
          .run(scryptSalt, scryptHash, claimedAtUtc);
        return { scryptSalt, scryptHash, claimedAtUtc };
      });
      return tx.immediate();
    });
  }

  public runWalCheckpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'TRUNCATE'): unknown {
    if (this.closed || this.dbPath === ':memory:') return null;
    return this.db.pragma(`wal_checkpoint(${mode})`);
  }

  /**
   * Safe hot backup using VACUUM INTO + PRAGMA integrity_check on the backup artifact.
   */
  public createHotBackup(destinationPath: string): { backupPath: string; integrityOk: boolean } {
    const resolvedDest = path.resolve(destinationPath);
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
    if (fs.existsSync(resolvedDest)) {
      fs.unlinkSync(resolvedDest);
    }

    // Parameterized path binding is supported in SQLite VACUUM INTO ?
    this.db.prepare('VACUUM INTO ?').run(resolvedDest);

    const verifyDb = new Database(resolvedDest, { readonly: true });
    try {
      const res = verifyDb.pragma('integrity_check', { simple: true });
      const integrityOk = String(res).toLowerCase() === 'ok';
      if (!integrityOk) {
        throw new Error(`SQLITE_BACKUP_INTEGRITY_FAILED: ${String(res)}`);
      }
      return { backupPath: resolvedDest, integrityOk };
    } finally {
      verifyDb.close();
    }
  }

  public getHealthSnapshot(): SqliteHealthSnapshot {
    const trialCountN = this.getTrialCount('global');
    const labRunCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM lab_runs').get() as { cnt: number }
    ).cnt;
    const labCandidateCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM lab_candidates').get() as { cnt: number }
    ).cnt;
    const ledgerEntryCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM exact_ledger_entries').get() as { cnt: number }
    ).cnt;
    const integrity = String(this.db.pragma('quick_check', { simple: true })).toLowerCase() === 'ok';

    return {
      ok: !this.closed && integrity,
      schemaVersion: SQLITE_SCHEMA_VERSION,
      journalMode: this.getJournalMode(),
      dbPath: this.dbPath,
      trialCountN,
      labRunCount,
      labCandidateCount,
      ledgerEntryCount,
    };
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
