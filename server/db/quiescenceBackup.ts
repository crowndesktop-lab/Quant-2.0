import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type QuiescenceState = 'OPEN' | 'DRAINING' | 'QUIESCED';

export class QuiescenceError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number = 503) {
    super(message);
    this.name = 'QuiescenceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Race-free single-process WriteQuiescenceGate (HERMES-T3B3.1-P0-003):
 * - Synchronous zero-TOCTOU admission check + activeLeases increment (no await between check & increment).
 * - Transitions OPEN -> DRAINING synchronously so all new HTTP, timer, and worker-callback writes
 *   are immediately rejected with QuiescenceError('BACKUP_QUIESCING', 503).
 * - Awaits activeLeases === 0 with drainTimeoutMs; on timeout restores OPEN cleanly and aborts backup.
 */
export class WriteQuiescenceGate {
  private state: QuiescenceState = 'OPEN';
  private activeLeases = 0;
  private nextLeaseId = 0;
  private drainWaiters: Array<() => void> = [];
  private activeCallerTags = new Map<number, string>();

  public getState(): QuiescenceState {
    return this.state;
  }

  public getActiveLeaseCount(): number {
    return this.activeLeases;
  }

  public getActiveCallerTags(): string[] {
    return Array.from(this.activeCallerTags.values());
  }

  /**
   * Synchronously acquires a write lease with zero TOCTOU gap.
   * Caller MUST invoke the returned release function inside a `finally` block.
   */
  public acquireLease(callerTag: string = 'unknown'): () => void {
    if (this.state !== 'OPEN') {
      throw new QuiescenceError(
        'BACKUP_QUIESCING',
        `SQLite write rejected for '${callerTag}': database is currently ${this.state} for verified backup.`,
        503
      );
    }
    this.activeLeases += 1;
    const leaseId = ++this.nextLeaseId;
    this.activeCallerTags.set(leaseId, callerTag);
    let released = false;

    return () => {
      if (released) return;
      released = true;
      this.activeLeases -= 1;
      this.activeCallerTags.delete(leaseId);
      if (this.activeLeases === 0 && this.state === 'DRAINING') {
        this.state = 'QUIESCED';
        const waiters = this.drainWaiters.splice(0);
        for (const resolve of waiters) {
          resolve();
        }
      }
    };
  }

  /**
   * Executes a synchronous DB write callback under a guaranteed write lease.
   */
  public runSyncWrite<T>(callerTag: string, fn: () => T): T {
    const release = this.acquireLease(callerTag);
    try {
      return fn();
    } finally {
      release();
    }
  }

  /**
   * Executes an async DB write workflow under a guaranteed write lease.
   */
  public async runAsyncWrite<T>(callerTag: string, fn: () => Promise<T>): Promise<T> {
    const release = this.acquireLease(callerTag);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Synchronously enters DRAINING state and awaits activeLeases === 0 within drainTimeoutMs.
   * Restores OPEN cleanly on timeout without proceeding to backup.
   */
  public async enterQuiescence(drainTimeoutMs: number = 5000): Promise<void> {
    if (this.state !== 'OPEN') {
      throw new QuiescenceError(
        'BACKUP_ALREADY_IN_PROGRESS',
        `Cannot start backup quiescence while gate is '${this.state}'.`,
        409
      );
    }

    this.state = 'DRAINING';

    if (this.activeLeases === 0) {
      this.state = 'QUIESCED';
      return;
    }

    const safeTimeoutMs = Math.max(10, Math.floor(drainTimeoutMs));
    let timeoutHandle: NodeJS.Timeout | null = null;
    let settled = false;

    await new Promise<void>((resolve, reject) => {
      const onDrained = () => {
        if (settled) return;
        settled = true;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        resolve();
      };

      this.drainWaiters.push(onDrained);

      timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.drainWaiters.indexOf(onDrained);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        this.state = 'OPEN';
        reject(
          new QuiescenceError(
            'BACKUP_DRAIN_TIMEOUT',
            `Backup quiescence timed out after ${safeTimeoutMs}ms with ${this.activeLeases} active write lease(s).`,
            503
          )
        );
      }, safeTimeoutMs);
    });
  }

  public exitQuiescence(): void {
    this.state = 'OPEN';
    this.drainWaiters.splice(0);
  }
}

export interface VerifiedBackupResult {
  backupPath: string;
  sha256Path: string;
  sha256Hex: string;
  integrityCheckOk: boolean;
  foreignKeyCheckOk: boolean;
  secretExclusionVerified: boolean;
  journalMode: string;
  sizeBytes: number;
  createdAtUtc: string;
  canonicalEndpoint: '/api/system/sqlite-backup';
}

export interface UnifiedBackupOptions {
  db: Database.Database;
  gate: WriteQuiescenceGate;
  baseBackupDir: string;
  getForbiddenSecretBuffers?: () => readonly Buffer[];
  drainTimeoutMs?: number;
}

/**
 * Single authoritative SQLite backup service (HERMES-T3B3.1-P0-003 & P1-005):
 * Used by canonical POST /api/system/sqlite-backup and deprecated alias POST /api/quant/backup.
 * Enforces:
 *  1. WriteQuiescenceGate drain to 0 active write leases
 *  2. PRAGMA wal_checkpoint(TRUNCATE) + parameterized VACUUM INTO ?
 *  3. Read-only PRAGMA integrity_check === 'ok' AND PRAGMA foreign_key_check === []
 *  4. SHA-256 sidecar creation and re-read verification
 *  5. Binary scan confirming zero signing secret bytes inside snapshot
 */
export class UnifiedBackupService {
  private readonly db: Database.Database;
  private readonly gate: WriteQuiescenceGate;
  private readonly baseBackupDir: string;
  private readonly getForbiddenSecretBuffers: () => readonly Buffer[];
  private readonly defaultDrainTimeoutMs: number;

  constructor(options: UnifiedBackupOptions) {
    this.db = options.db;
    this.gate = options.gate;
    this.baseBackupDir = path.resolve(options.baseBackupDir);
    this.getForbiddenSecretBuffers = options.getForbiddenSecretBuffers ?? (() => []);
    this.defaultDrainTimeoutMs = options.drainTimeoutMs ?? 5000;
  }

  public async createVerifiedBackup(params?: {
    filenamePrefix?: string;
    drainTimeoutMs?: number;
  }): Promise<VerifiedBackupResult> {
    const prefix = (params?.filenamePrefix ?? 'hermes').replace(/[^A-Za-z0-9._-]/g, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `${prefix}.${stamp}.sqlite`;
    fs.mkdirSync(this.baseBackupDir, { recursive: true });
    const resolvedDest = path.resolve(this.baseBackupDir, fileName);

    // Path traversal confinement check
    if (!resolvedDest.startsWith(this.baseBackupDir + path.sep)) {
      throw new Error('BACKUP_PATH_CONFINEMENT_VIOLATION');
    }

    const drainMs = params?.drainTimeoutMs ?? this.defaultDrainTimeoutMs;
    await this.gate.enterQuiescence(drainMs);

    try {
      if (fs.existsSync(resolvedDest)) {
        fs.unlinkSync(resolvedDest);
      }

      // Checkpoint WAL cleanly while quiesced, then snapshot via parameterized VACUUM INTO ?
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)');
      } catch {
        // Safe for :memory: databases where wal_checkpoint is a no-op
      }

      this.db.prepare('VACUUM INTO ?').run(resolvedDest);
      const journalMode = String(this.db.pragma('journal_mode', { simple: true }) ?? 'unknown');

      // Verify snapshot via fresh read-only connection
      const verifyDb = new Database(resolvedDest, { readonly: true });
      let integrityCheckOk = false;
      let foreignKeyCheckOk = false;
      try {
        const integrityRes = String(verifyDb.pragma('integrity_check', { simple: true })).toLowerCase();
        integrityCheckOk = integrityRes === 'ok';
        if (!integrityCheckOk) {
          throw new Error(`SQLITE_BACKUP_INTEGRITY_FAILED: ${integrityRes}`);
        }
        const fkViolations = verifyDb.pragma('foreign_key_check') as unknown[];
        foreignKeyCheckOk = Array.isArray(fkViolations) && fkViolations.length === 0;
        if (!foreignKeyCheckOk) {
          throw new Error(
            `SQLITE_BACKUP_FOREIGN_KEY_CHECK_FAILED: ${fkViolations.length} violation(s) detected.`
          );
        }
      } finally {
        verifyDb.close();
      }

      // Compute SHA-256, write sidecar, re-read and verify digest equality
      const snapshotBytes = fs.readFileSync(resolvedDest);
      const sha256Hex = crypto.createHash('sha256').update(snapshotBytes).digest('hex');
      const sha256Path = `${resolvedDest}.sha256`;
      fs.writeFileSync(sha256Path, `${sha256Hex}  ${path.basename(resolvedDest)}\n`, 'utf8');

      const rereadHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(resolvedDest))
        .digest('hex');
      const sidecarText = fs.readFileSync(sha256Path, 'utf8').trim();
      if (rereadHash !== sha256Hex || !sidecarText.startsWith(sha256Hex)) {
        throw new Error('SQLITE_BACKUP_SHA256_VERIFICATION_FAILED');
      }

      // Secret-exclusion verification on raw snapshot bytes
      const forbiddenBuffers = this.getForbiddenSecretBuffers().filter((buf) => buf.length >= 8);
      for (const secretBuf of forbiddenBuffers) {
        if (snapshotBytes.includes(secretBuf)) {
          fs.rmSync(resolvedDest, { force: true });
          fs.rmSync(sha256Path, { force: true });
          throw new Error('SQLITE_BACKUP_SECRET_LEAK_DETECTED: Active signing secret bytes found in snapshot.');
        }
      }

      return {
        backupPath: resolvedDest,
        sha256Path,
        sha256Hex,
        integrityCheckOk,
        foreignKeyCheckOk,
        secretExclusionVerified: true,
        journalMode,
        sizeBytes: snapshotBytes.length,
        createdAtUtc: new Date().toISOString(),
        canonicalEndpoint: '/api/system/sqlite-backup',
      };
    } catch (err) {
      // Remove any partial unverified artifact
      if (fs.existsSync(resolvedDest)) {
        try {
          fs.unlinkSync(resolvedDest);
        } catch {
          // best-effort cleanup
        }
      }
      throw err;
    } finally {
      this.gate.exitQuiescence();
    }
  }
}
