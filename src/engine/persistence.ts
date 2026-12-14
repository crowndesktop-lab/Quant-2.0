import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  canonicalizeJcs,
  canonicalSha256Hex,
  parseStrictJsonNoDuplicateKeys,
  sha256Hex,
} from './canonicalJson.js';

export class PersistenceError extends Error {
  public readonly code: string;
  public readonly powerLossDurable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options?: { powerLossDurable?: boolean; details?: Record<string, unknown> }
  ) {
    super(message);
    this.name = 'PersistenceError';
    this.code = code;
    this.powerLossDurable = options?.powerLossDurable ?? false;
    this.details = options?.details;
  }
}

export interface FsSyncHooks {
  fsyncFile?: (fd: number, targetPath: string) => void;
  fsyncDirectory?: (dirPath: string) => void;
  nowMs?: () => number;
  isPidAlive?: (pid: number) => boolean;
  hostname?: () => string;
}

const DEFAULT_MAX_PID = 4_194_304;
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 3_600_000;
const MAX_QUARANTINE_COLLISIONS = 16;

export function assertPathInsideDir(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new PersistenceError(
      'PATH_CONFINEMENT_VIOLATION',
      `Path '${targetPath}' escapes confined store directory '${resolvedBase}'.`
    );
  }
  return resolvedTarget;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > DEFAULT_MAX_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err?.code === 'ESRCH') return false;
    // EPERM indicates the process exists under another UID
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function fsyncFileStrict(fd: number, targetPath: string, hooks?: FsSyncHooks): void {
  try {
    if (hooks?.fsyncFile) {
      hooks.fsyncFile(fd, targetPath);
    } else {
      fs.fsyncSync(fd);
    }
  } catch (err: any) {
    throw new PersistenceError(
      'DURABILITY_SYNC_FAILED',
      `File fsync failed for '${targetPath}': ${err?.message || String(err)}`,
      { powerLossDurable: false, details: { targetPath } }
    );
  }
}

export function fsyncDirectoryStrict(dirPath: string, hooks?: FsSyncHooks): void {
  try {
    if (hooks?.fsyncDirectory) {
      hooks.fsyncDirectory(dirPath);
      return;
    }
    const dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch (err: any) {
    throw new PersistenceError(
      'DURABILITY_SYNC_FAILED',
      `Directory fsync failed for '${dirPath}': ${err?.message || String(err)}`,
      { powerLossDurable: false, details: { dirPath } }
    );
  }
}

/**
 * Gap 3: Enforce O_RDONLY | O_NOFOLLOW + regular-file fstat on ALL persistence and ledger reads.
 */
export function readRegularFileBytesNoFollow(
  baseDir: string,
  filePath: string
): { bytes: Buffer; stat: fs.Stats } {
  const confined = assertPathInsideDir(baseDir, filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(confined, flags);
  } catch (err: any) {
    if (err?.code === 'ELOOP') {
      throw new PersistenceError(
        'SYMLINK_FORBIDDEN',
        `Refused to follow symlink at '${confined}'.`
      );
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new PersistenceError(
        'NON_REGULAR_FILE_FORBIDDEN',
        `Refused to read non-regular file at '${confined}'.`
      );
    }
    const bytes = fs.readFileSync(fd);
    return { bytes, stat };
  } finally {
    fs.closeSync(fd);
  }
}

export function readRegularJsonStrictNoFollow<T = Record<string, unknown>>(
  baseDir: string,
  filePath: string
): { data: T; rawUtf8: string; bytes: Buffer; stat: fs.Stats } {
  const { bytes, stat } = readRegularFileBytesNoFollow(baseDir, filePath);
  const rawUtf8 = bytes.toString('utf8');
  const data = parseStrictJsonNoDuplicateKeys(rawUtf8) as T;
  return { data, rawUtf8, bytes, stat };
}

export function writeFileAtomicDurable(
  baseDir: string,
  targetPath: string,
  content: string | Uint8Array,
  options?: {
    hooks?: FsSyncHooks;
    beforeRenameFence?: () => void;
    uncertainCodeOnPostRenameDirSyncFail?: string;
  }
): { bytesWritten: number; sha256: string } {
  const confinedTarget = assertPathInsideDir(baseDir, targetPath);
  const dir = path.dirname(confinedTarget);
  fs.mkdirSync(dir, { recursive: true });

  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  const tmpName = `.${path.basename(confinedTarget)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = assertPathInsideDir(baseDir, path.join(dir, tmpName));

  const fd = fs.openSync(
    tmpPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
    0o600
  );
  try {
    fs.writeSync(fd, buf, 0, buf.length, 0);
    fsyncFileStrict(fd, tmpPath, options?.hooks);
  } catch (err) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  fs.closeSync(fd);

  try {
    if (options?.beforeRenameFence) {
      options.beforeRenameFence();
    }
    fs.renameSync(tmpPath, confinedTarget);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }

  try {
    fsyncDirectoryStrict(dir, options?.hooks);
  } catch (err: any) {
    if (options?.uncertainCodeOnPostRenameDirSyncFail) {
      throw new PersistenceError(
        options.uncertainCodeOnPostRenameDirSyncFail,
        `Post-rename directory fsync failed for '${confinedTarget}': ${err?.message || String(err)}`,
        { powerLossDurable: false, details: { targetPath: confinedTarget } }
      );
    }
    throw err;
  }

  return { bytesWritten: buf.length, sha256: sha256Hex(buf) };
}

/**
 * Gap 2: Inode-strict quarantine (atomic link + dirFsync + fenced unlink + dirFsync).
 * Treats EEXIST as already-linked ONLY when dst is a non-symlink regular file with
 * matching (dev, ino) AND matching H(dstBytes) == srcSha256. Different-inode collisions
 * (even with identical content) increment suffix .1 .. .16 without overwriting.
 */
export function quarantineFileAtomic(
  baseDir: string,
  srcPath: string,
  reasonTag: string,
  options?: {
    quarantineDirName?: string;
    hooks?: FsSyncHooks;
    beforeUnlinkFence?: () => void;
  }
): {
  quarantinedPath: string;
  srcSha256: string;
  resumedExistingHardlink: boolean;
  collisionSuffix: number;
} {
  const confinedSrc = assertPathInsideDir(baseDir, srcPath);
  const { bytes: srcBytes, stat: srcStat } = readRegularFileBytesNoFollow(baseDir, confinedSrc);
  const srcSha256 = sha256Hex(srcBytes);

  const quarantineDir = assertPathInsideDir(
    baseDir,
    path.join(baseDir, options?.quarantineDirName ?? '.quarantine')
  );
  fs.mkdirSync(quarantineDir, { recursive: true });
  fsyncDirectoryStrict(quarantineDir, options?.hooks);

  const safeTag = reasonTag.replace(/[^A-Za-z0-9._-]/g, '_');
  const baseDstName = `${path.basename(confinedSrc)}.${safeTag}`;

  let chosenDst: string | null = null;
  let resumedExistingHardlink = false;
  let collisionSuffix = 0;

  for (let suffix = 0; suffix <= MAX_QUARANTINE_COLLISIONS; suffix++) {
    const candidateName = suffix === 0 ? baseDstName : `${baseDstName}.${suffix}`;
    const candidatePath = assertPathInsideDir(baseDir, path.join(quarantineDir, candidateName));

    try {
      fs.linkSync(confinedSrc, candidatePath);
      chosenDst = candidatePath;
      collisionSuffix = suffix;
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') {
        throw new PersistenceError(
          'QUARANTINE_LINK_FAILED',
          `Failed linking '${confinedSrc}' into quarantine: ${err?.message || String(err)}`
        );
      }
      // Inspect existing destination strictly without following symlinks
      try {
        const { bytes: dstBytes, stat: dstStat } = readRegularFileBytesNoFollow(baseDir, candidatePath);
        const sameInode = dstStat.dev === srcStat.dev && dstStat.ino === srcStat.ino;
        const sameHash = sha256Hex(dstBytes) === srcSha256;
        if (sameInode && sameHash) {
          chosenDst = candidatePath;
          resumedExistingHardlink = true;
          collisionSuffix = suffix;
          break;
        }
        // Different inode (even if same content) -> try next suffix without overwriting
      } catch {
        // Symlink or non-regular file at candidatePath -> refuse reuse and try next suffix
      }
    }
  }

  if (!chosenDst) {
    throw new PersistenceError(
      'QUARANTINE_COLLISION_LIMIT_EXCEEDED',
      `Exceeded max quarantine collision suffixes (.1..${MAX_QUARANTINE_COLLISIONS}) for '${baseDstName}'.`
    );
  }

  fsyncDirectoryStrict(quarantineDir, options?.hooks);
  if (options?.beforeUnlinkFence) {
    options.beforeUnlinkFence();
  }
  fs.unlinkSync(confinedSrc);
  fsyncDirectoryStrict(path.dirname(confinedSrc), options?.hooks);

  return {
    quarantinedPath: chosenDst,
    srcSha256,
    resumedExistingHardlink,
    collisionSuffix,
  };
}

// ============================================================================
// Fixed-TTL Lock with .recovering / depth-1 .supersede (Gap 3: NO Heartbeat)
// ============================================================================

export interface LockRecord {
  lockToken: string;
  pid: number;
  hostname: string;
  acquiredAtUtc: string;
  leaseTtlMs: number;
  purpose: string;
}

export interface LockHandle {
  lockPath: string;
  record: LockRecord;
  assertHeld: () => void;
  release: () => void;
}

export function validateLockRecord(obj: unknown): LockRecord {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Lock payload is not a JSON object.');
  }
  const rec = obj as Record<string, unknown>;
  // Gap 3: Heartbeat fields are omitted in Stage 4A; reject unexpected heartbeat schemas
  if ('lastHeartbeatAtUtc' in rec) {
    throw new PersistenceError(
      'CORRUPT_LOCK_OPERATOR_HALT',
      'Optional heartbeat fields are forbidden in Stage 4A fixed-TTL locks.'
    );
  }
  const { lockToken, pid, hostname, acquiredAtUtc, leaseTtlMs, purpose } = rec;
  if (typeof lockToken !== 'string' || !/^[a-f0-9]{16,128}$/.test(lockToken)) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Invalid lockToken format.');
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > DEFAULT_MAX_PID) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Invalid lock PID.');
  }
  if (typeof hostname !== 'string' || hostname.trim().length === 0 || hostname.length > 255) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Invalid lock hostname.');
  }
  if (typeof acquiredAtUtc !== 'string' || Number.isNaN(Date.parse(acquiredAtUtc))) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Invalid lock acquiredAtUtc.');
  }
  if (
    typeof leaseTtlMs !== 'number' ||
    !Number.isInteger(leaseTtlMs) ||
    leaseTtlMs < MIN_LEASE_TTL_MS ||
    leaseTtlMs > MAX_LEASE_TTL_MS
  ) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Invalid lock leaseTtlMs bounds.');
  }
  if (typeof purpose !== 'string' || purpose.trim().length === 0 || purpose.length > 128) {
    throw new PersistenceError('CORRUPT_LOCK_OPERATOR_HALT', 'Invalid lock purpose.');
  }
  return { lockToken, pid, hostname, acquiredAtUtc, leaseTtlMs, purpose };
}

function isLockStale(record: LockRecord, hooks?: FsSyncHooks): { stale: boolean; reason: string } {
  const localHost = hooks?.hostname ? hooks.hostname() : os.hostname();
  if (record.hostname !== localHost) {
    throw new PersistenceError(
      'REMOTE_HOST_LOCK_OPERATOR_HALT',
      `Lock owned by remote host '${record.hostname}' (local '${localHost}'); operator intervention required.`
    );
  }
  const nowMs = hooks?.nowMs ? hooks.nowMs() : Date.now();
  const acquiredMs = Date.parse(record.acquiredAtUtc);
  const expired = nowMs - acquiredMs > record.leaseTtlMs;
  const alive = hooks?.isPidAlive ? hooks.isPidAlive(record.pid) : defaultIsPidAlive(record.pid);
  if (!alive) {
    return { stale: true, reason: 'OWNER_PID_DEAD_ESRCH' };
  }
  if (expired) {
    return { stale: true, reason: 'FIXED_LEASE_TTL_EXPIRED' };
  }
  return { stale: false, reason: 'LOCK_ACTIVE' };
}

function readLockNoFollow(baseDir: string, filePath: string): LockRecord {
  try {
    const { data } = readRegularJsonStrictNoFollow<unknown>(baseDir, filePath);
    return validateLockRecord(data);
  } catch (err: any) {
    if (err instanceof PersistenceError && err.code === 'SYMLINK_FORBIDDEN') throw err;
    if (err instanceof PersistenceError && err.code === 'CORRUPT_LOCK_OPERATOR_HALT') throw err;
    throw new PersistenceError(
      'CORRUPT_LOCK_OPERATOR_HALT',
      `Failed reading lock '${filePath}': ${err?.message || String(err)}`
    );
  }
}

export function acquireFixedTtlLock(
  baseDir: string,
  lockFileName: string,
  options?: {
    purpose?: string;
    leaseTtlMs?: number;
    hooks?: FsSyncHooks;
  }
): LockHandle {
  const confinedBase = path.resolve(baseDir);
  fs.mkdirSync(confinedBase, { recursive: true });

  const lockPath = assertPathInsideDir(confinedBase, path.join(confinedBase, lockFileName));
  const recoveringPath = assertPathInsideDir(confinedBase, `${lockPath}.recovering`);
  const supersedePath = assertPathInsideDir(confinedBase, `${recoveringPath}.supersede`);

  const leaseTtlMs = options?.leaseTtlMs ?? 30_000;
  if (!Number.isInteger(leaseTtlMs) || leaseTtlMs < MIN_LEASE_TTL_MS || leaseTtlMs > MAX_LEASE_TTL_MS) {
    throw new PersistenceError('INVALID_LOCK_TTL', `leaseTtlMs must be in [${MIN_LEASE_TTL_MS}, ${MAX_LEASE_TTL_MS}].`);
  }

  const nowMs = options?.hooks?.nowMs ? options.hooks.nowMs() : Date.now();
  const hostname = options?.hooks?.hostname ? options.hooks.hostname() : os.hostname();
  const record: LockRecord = {
    lockToken: crypto.randomBytes(16).toString('hex'),
    pid: process.pid,
    hostname,
    acquiredAtUtc: new Date(nowMs).toISOString(),
    leaseTtlMs,
    purpose: options?.purpose ?? 'stage4a-write',
  };

  function tryCreateExclusive(targetPath: string, rec: LockRecord): boolean {
    const payload = Buffer.from(canonicalizeJcs(rec), 'utf8');
    let fd: number;
    try {
      fd = fs.openSync(
        targetPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
    } catch (err: any) {
      if (err?.code === 'EEXIST') return false;
      throw err;
    }
    try {
      fs.writeSync(fd, payload, 0, payload.length, 0);
      fsyncFileStrict(fd, targetPath, options?.hooks);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDirectoryStrict(path.dirname(targetPath), options?.hooks);
    return true;
  }

  // Handle stale .recovering / depth-1 .supersede matrix before lock acquisition
  function resolveRecoveringLockIfPresent(): void {
    const hasPrimary = fs.existsSync(lockPath);
    const hasRecovering = fs.existsSync(recoveringPath);
    const hasSupersede = fs.existsSync(supersedePath);

    if (hasSupersede) {
      // Depth cap = 1: verify 8 invariants on supersede lock before deciding
      const supRec = readLockNoFollow(confinedBase, supersedePath);
      const supCheck = isLockStale(supRec, options?.hooks);
      if (!supCheck.stale) {
        throw new PersistenceError(
          'LOCK_HELD_BY_ACTIVE_RECOVERY',
          'Active depth-1 .supersede recovery lock in progress.'
        );
      }
      // Stale supersede lock -> operator halt when dual recovery files coexist ambiguously
      if (hasRecovering && hasPrimary) {
        throw new PersistenceError(
          'AMBIGUOUS_DUAL_RECOVERY_LOCK',
          'Both primary lock and stale .recovering/.supersede locks coexist; operator inspection required.'
        );
      }
      fs.unlinkSync(supersedePath);
      fsyncDirectoryStrict(confinedBase, options?.hooks);
    }

    if (hasRecovering) {
      const recObj = readLockNoFollow(confinedBase, recoveringPath);
      const recCheck = isLockStale(recObj, options?.hooks);
      if (!recCheck.stale) {
        throw new PersistenceError(
          'LOCK_HELD_BY_ACTIVE_RECOVERY',
          `Recovery lock '${path.basename(recoveringPath)}' is currently active.`
        );
      }
      if (hasPrimary) {
        const primaryObj = readLockNoFollow(confinedBase, lockPath);
        const primaryCheck = isLockStale(primaryObj, options?.hooks);
        if (!primaryCheck.stale) {
          throw new PersistenceError(
            'AMBIGUOUS_DUAL_RECOVERY_LOCK',
            'Active primary lock coexists with stale .recovering lock.'
          );
        }
      }
      // Acquire depth-1 .supersede lock to safely clear stale .recovering
      const supRecord: LockRecord = {
        ...record,
        lockToken: crypto.randomBytes(16).toString('hex'),
        purpose: 'supersede-stale-recovery',
      };
      if (!tryCreateExclusive(supersedePath, supRecord)) {
        throw new PersistenceError(
          'LOCK_CONTENTION',
          'Concurrent supersede recovery contention detected.'
        );
      }
      try {
        if (fs.existsSync(recoveringPath)) {
          fs.unlinkSync(recoveringPath);
          fsyncDirectoryStrict(confinedBase, options?.hooks);
        }
      } finally {
        if (fs.existsSync(supersedePath)) {
          const currentSup = readLockNoFollow(confinedBase, supersedePath);
          if (currentSup.lockToken === supRecord.lockToken) {
            fs.unlinkSync(supersedePath);
            fsyncDirectoryStrict(confinedBase, options?.hooks);
          }
        }
      }
    }
  }

  resolveRecoveringLockIfPresent();

  if (!tryCreateExclusive(lockPath, record)) {
    // Primary lock exists: evaluate staleness
    const existing = readLockNoFollow(confinedBase, lockPath);
    const staleness = isLockStale(existing, options?.hooks);
    if (!staleness.stale) {
      throw new PersistenceError(
        'LOCK_ALREADY_HELD',
        `Lock '${lockFileName}' is actively held by PID ${existing.pid} on '${existing.hostname}'.`
      );
    }

    // Stale primary lock -> 5-step recovery via .recovering
    const recoveryRecord: LockRecord = {
      ...record,
      lockToken: crypto.randomBytes(16).toString('hex'),
      purpose: 'stale-lock-recovery',
    };
    if (!tryCreateExclusive(recoveringPath, recoveryRecord)) {
      throw new PersistenceError(
        'LOCK_CONTENTION',
        `Concurrent recovery detected on '${path.basename(recoveringPath)}'.`
      );
    }

    try {
      // Re-verify primary lock token did not change while acquiring .recovering
      if (fs.existsSync(lockPath)) {
        const rechecked = readLockNoFollow(confinedBase, lockPath);
        if (rechecked.lockToken !== existing.lockToken) {
          throw new PersistenceError(
            'LOCK_CONTENTION',
            'Primary lock changed owner during stale-lock recovery.'
          );
        }
        fs.unlinkSync(lockPath);
        fsyncDirectoryStrict(confinedBase, options?.hooks);
      }
      if (!tryCreateExclusive(lockPath, record)) {
        throw new PersistenceError(
          'LOCK_CONTENTION',
          'Lost lock acquisition race immediately after stale lock cleanup.'
        );
      }
    } finally {
      if (fs.existsSync(recoveringPath)) {
        const curRec = readLockNoFollow(confinedBase, recoveringPath);
        if (curRec.lockToken === recoveryRecord.lockToken) {
          fs.unlinkSync(recoveringPath);
          fsyncDirectoryStrict(confinedBase, options?.hooks);
        }
      }
    }
  }

  let released = false;

  function assertHeld(): void {
    if (released) {
      throw new PersistenceError('LOCK_FENCE_BROKEN', `Lock '${lockFileName}' was already released.`);
    }
    const current = readLockNoFollow(confinedBase, lockPath);
    if (current.lockToken !== record.lockToken) {
      throw new PersistenceError(
        'LOCK_FENCE_BROKEN',
        `Lock token mismatch on '${lockFileName}' (expected ${record.lockToken}, got ${current.lockToken}).`
      );
    }
    const checkNow = options?.hooks?.nowMs ? options.hooks.nowMs() : Date.now();
    if (checkNow - Date.parse(record.acquiredAtUtc) > record.leaseTtlMs) {
      throw new PersistenceError(
        'LOCK_LEASE_EXPIRED',
        `Fixed lease TTL (${record.leaseTtlMs}ms) expired on '${lockFileName}' before fenced operation.`
      );
    }
  }

  function release(): void {
    if (released) return;
    assertHeld();
    fs.unlinkSync(lockPath);
    fsyncDirectoryStrict(confinedBase, options?.hooks);
    released = true;
  }

  return { lockPath, record, assertHeld, release };
}

// ============================================================================
// Immutable Snapshot + Hash-Chained Journal + Ed25519 Genesis + Checkpoints
// ============================================================================

export interface OperatorTrustAnchor {
  anchorId: string;
  algorithm: 'ed25519';
  publicKeyPem: string;
}

export interface GenesisStateCounts {
  strategies: number;
  signals: number;
  trade_insights: number;
  model_versions: number;
}

export interface GenesisApprovalPayload {
  schemaVersion: 'stage4a-genesis-v1';
  anchorId: string;
  approvedAtUtc: string;
  legacyDbSha256: string;
  backupSha256: string;
  expectedCounts: GenesisStateCounts;
}

export interface GenesisApprovalArtifact {
  payload: GenesisApprovalPayload;
  signatureBase64: string;
}

export interface JournalEntryRecord {
  schemaVersion: 'stage4a-journal-v1';
  generation: number;
  parentGeneration: number;
  prevChainHash: string;
  mutationCount: number;
  seqStart: number;
  seqEnd: number;
  committedAtUtc: string;
  snapshotFilename: string;
  payloadSha256: string;
  reason: string;
  mutations: readonly Record<string, unknown>[];
  journalEntrySha256: string;
  chainHash: string;
}

export interface RetentionCheckpointRecord {
  schemaVersion: 'stage4a-checkpoint-v1';
  floorGeneration: number;
  floorSnapshotFilename: string;
  floorJournalFilename: string;
  floorPayloadSha256: string;
  floorJournalEntrySha256: string;
  floorChainHash: string;
  floorSeqEnd: number;
  verifiedTipGeneration: number;
  verifiedTipChainHash: string;
  createdAtUtc: string;
  checkpointSelfSha256: string;
}

export interface CurrentCommitPointer {
  schemaVersion: 'stage4a-commit-v1';
  generation: number;
  seqEnd: number;
  snapshotFilename: string;
  journalFilename: string;
  payloadSha256: string;
  journalEntrySha256: string;
  chainHash: string;
  checkpointFloorGeneration: number;
  checkpointFilename: string | null;
  checkpointSelfSha256: string | null;
  committedAtUtc: string;
  commitSelfSha256: string;
}

export interface StoreVerificationReport<TState = unknown> {
  valid: true;
  generation: number;
  seqEnd: number;
  checkpointFloorGeneration: number;
  verificationScope: 'FULL_GENESIS_TO_TIP' | 'CHECKPOINT_ANCHORED_SUFFIX_ONLY';
  powerLossDurable: true;
  current: CurrentCommitPointer;
  state: TState;
  orphanArtifacts: string[];
}

function snapshotFileForGen(gen: number): string {
  return `S_${String(gen).padStart(6, '0')}.snapshot.json`;
}

function journalFileForGen(gen: number): string {
  return `J_${String(gen).padStart(6, '0')}.journal.json`;
}

function checkpointFileForGen(gen: number): string {
  return `CP_${String(gen).padStart(6, '0')}.checkpoint.json`;
}

export function signGenesisApprovalOffline(
  payload: GenesisApprovalPayload,
  privateKeyPem: string
): GenesisApprovalArtifact {
  const canonicalPayload = Buffer.from(canonicalizeJcs(payload), 'utf8');
  const signature = crypto.sign(null, canonicalPayload, privateKeyPem);
  return {
    payload,
    signatureBase64: signature.toString('base64'),
  };
}

export function verifyGenesisApprovalOffline(
  artifact: GenesisApprovalArtifact,
  trustAnchor: OperatorTrustAnchor
): void {
  if (trustAnchor.algorithm !== 'ed25519') {
    throw new PersistenceError('UNSUPPORTED_TRUST_ANCHOR', 'Only ed25519 OperatorTrustAnchor is supported.');
  }
  if (!artifact?.payload || typeof artifact.signatureBase64 !== 'string') {
    throw new PersistenceError('INVALID_GENESIS_APPROVAL', 'Malformed genesis approval artifact.');
  }
  if (artifact.payload.anchorId !== trustAnchor.anchorId) {
    throw new PersistenceError(
      'GENESIS_ANCHOR_MISMATCH',
      `Approval anchorId '${artifact.payload.anchorId}' does not match trust anchor '${trustAnchor.anchorId}'.`
    );
  }
  const canonicalPayload = Buffer.from(canonicalizeJcs(artifact.payload), 'utf8');
  const sigBuf = Buffer.from(artifact.signatureBase64, 'base64');
  const ok = crypto.verify(null, canonicalPayload, trustAnchor.publicKeyPem, sigBuf);
  if (!ok) {
    throw new PersistenceError(
      'GENESIS_SIGNATURE_INVALID',
      'Ed25519 signature verification failed against OperatorTrustAnchor.'
    );
  }
}

export function extractStateCounts(parsedState: unknown): GenesisStateCounts {
  if (!parsedState || typeof parsedState !== 'object' || Array.isArray(parsedState)) {
    throw new PersistenceError('INVALID_LEGACY_DB', 'Legacy DB root must be a JSON object.');
  }
  const s = parsedState as Record<string, unknown>;
  return {
    strategies: Array.isArray(s.strategies) ? s.strategies.length : 0,
    signals: Array.isArray(s.signals) ? s.signals.length : 0,
    trade_insights: Array.isArray(s.trade_insights) ? s.trade_insights.length : 0,
    model_versions: Array.isArray(s.model_versions) ? s.model_versions.length : 0,
  };
}

function computeJournalHashes(unsigned: Omit<JournalEntryRecord, 'journalEntrySha256' | 'chainHash'>): {
  journalEntrySha256: string;
  chainHash: string;
} {
  const journalEntrySha256 = canonicalSha256Hex(unsigned);
  const chainHash = sha256Hex(`${unsigned.prevChainHash}:${journalEntrySha256}`);
  return { journalEntrySha256, chainHash };
}

function computeCommitSelfHash(unsigned: Omit<CurrentCommitPointer, 'commitSelfSha256'>): string {
  return canonicalSha256Hex(unsigned);
}

function computeCheckpointSelfHash(
  unsigned: Omit<RetentionCheckpointRecord, 'checkpointSelfSha256'>
): string {
  return canonicalSha256Hex(unsigned);
}

function assertJournalSequenceRules(
  entry: JournalEntryRecord,
  prev: { generation: number; seqEnd: number; chainHash: string } | null
): void {
  if (entry.generation === 1) {
    // (S-GEN)
    if (
      entry.parentGeneration !== 0 ||
      entry.prevChainHash !== 'GENESIS' ||
      entry.mutationCount !== 0 ||
      entry.seqStart !== 0 ||
      entry.seqEnd !== 0
    ) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        'Genesis journal entry violates (S-GEN) equations.'
      );
    }
    return;
  }

  if (!prev) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Missing predecessor for generation ${entry.generation}.`
    );
  }
  if (entry.generation !== prev.generation + 1 || entry.parentGeneration !== prev.generation) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Non-monotonic generation chronology at gen ${entry.generation} (prev ${prev.generation}).`
    );
  }
  if (entry.prevChainHash !== prev.chainHash) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Journal chain hash discontinuity at generation ${entry.generation}.`
    );
  }
  if (!Number.isInteger(entry.mutationCount) || entry.mutationCount < 0) {
    throw new PersistenceError('RECOVERY_CONFLICT_HALT', `Invalid mutationCount at gen ${entry.generation}.`);
  }
  // (S-SEQ)
  if (entry.mutationCount === 0) {
    if (entry.seqStart !== prev.seqEnd || entry.seqEnd !== prev.seqEnd) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        `(S-SEQ) violation at gen ${entry.generation} for mutationCount=0.`
      );
    }
  } else {
    if (entry.seqStart !== prev.seqEnd + 1 || entry.seqEnd !== prev.seqEnd + entry.mutationCount) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        `(S-SEQ) violation at gen ${entry.generation} for mutationCount=${entry.mutationCount}.`
      );
    }
  }
}

function verifyJournalAndSnapshotPair(
  storeDir: string,
  generation: number
): { journal: JournalEntryRecord; snapshotRawBytes: Buffer; state: unknown } {
  const jFile = journalFileForGen(generation);
  const sFile = snapshotFileForGen(generation);

  const { data: journal } = readRegularJsonStrictNoFollow<JournalEntryRecord>(
    storeDir,
    path.join(storeDir, jFile)
  );
  if (journal.generation !== generation || journal.snapshotFilename !== sFile) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Journal metadata mismatch for generation ${generation}.`
    );
  }

  const { journalEntrySha256, chainHash, ...unsignedJournal } = journal;
  const expectedHashes = computeJournalHashes(unsignedJournal);
  if (
    expectedHashes.journalEntrySha256 !== journalEntrySha256 ||
    expectedHashes.chainHash !== chainHash
  ) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Journal hash verification failed at generation ${generation}.`
    );
  }

  const { bytes: snapshotRawBytes, rawUtf8 } = readRegularJsonStrictNoFollow<unknown>(
    storeDir,
    path.join(storeDir, sFile)
  );
  const actualPayloadSha256 = sha256Hex(snapshotRawBytes);
  if (actualPayloadSha256 !== journal.payloadSha256) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Snapshot payload SHA-256 mismatch at generation ${generation}.`
    );
  }

  const state = parseStrictJsonNoDuplicateKeys(rawUtf8);
  return { journal, snapshotRawBytes, state };
}

function listOrphanArtifactsReadOnly(
  storeDir: string,
  floorGen: number,
  tipGen: number,
  activeCheckpointFilename: string | null
): string[] {
  const entries = fs.readdirSync(storeDir);
  const orphans: string[] = [];
  for (const name of entries) {
    if (
      name === 'CURRENT.commit.json' ||
      name === 'STORE.lock' ||
      name === '.quarantine' ||
      name === 'genesis.approval.sig.json'
    ) {
      continue;
    }
    const snapMatch = /^S_(\d{6})\.snapshot\.json$/.exec(name);
    if (snapMatch) {
      const g = Number(snapMatch[1]);
      if (g > tipGen || (floorGen > 0 && g < floorGen)) orphans.push(name);
      continue;
    }
    const journalMatch = /^J_(\d{6})\.journal\.json$/.exec(name);
    if (journalMatch) {
      const g = Number(journalMatch[1]);
      if (g > tipGen || (floorGen > 0 && g < floorGen)) orphans.push(name);
      continue;
    }
    const cpMatch = /^CP_(\d{6})\.checkpoint\.json$/.exec(name);
    if (cpMatch) {
      if (name !== activeCheckpointFilename) orphans.push(name);
      continue;
    }
    if (name.endsWith('.tmp')) {
      orphans.push(name);
    }
  }
  return orphans.sort();
}

/**
 * Legacy /db_state.json backup genesis procedure:
 * - Verifies offline Ed25519 signature against OperatorTrustAnchor BEFORE any write
 * - Verifies SHA-256(legacyDb) == approval.legacyDbSha256 == SHA-256(backup) == approval.backupSha256
 * - Verifies exact state counts dynamically against approval.expectedCounts
 * - Writes S[1], J[1], and atomic CURRENT.commit.json under STORE.lock
 */
export function initializeImmutableStoreFromBackup(params: {
  storeDir: string;
  legacyDbPath: string;
  backupDbPath: string;
  approvalArtifact: GenesisApprovalArtifact;
  trustAnchor: OperatorTrustAnchor;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
}): CurrentCommitPointer {
  verifyGenesisApprovalOffline(params.approvalArtifact, params.trustAnchor);

  const legacyBase = path.dirname(path.resolve(params.legacyDbPath));
  const backupBase = path.dirname(path.resolve(params.backupDbPath));
  const { bytes: legacyBytes, rawUtf8: legacyUtf8 } = readRegularJsonStrictNoFollow<unknown>(
    legacyBase,
    params.legacyDbPath
  );
  const { bytes: backupBytes } = readRegularFileBytesNoFollow(backupBase, params.backupDbPath);

  const legacySha = sha256Hex(legacyBytes);
  const backupSha = sha256Hex(backupBytes);
  const { legacyDbSha256, backupSha256, expectedCounts } = params.approvalArtifact.payload;

  if (legacySha !== legacyDbSha256 || backupSha !== backupSha256 || legacySha !== backupSha) {
    throw new PersistenceError(
      'GENESIS_HASH_MISMATCH',
      'Legacy DB SHA-256, backup SHA-256, and signed approval digest must match identically.'
    );
  }

  const parsedLegacy = parseStrictJsonNoDuplicateKeys(legacyUtf8);
  const actualCounts = extractStateCounts(parsedLegacy);
  if (
    actualCounts.strategies !== expectedCounts.strategies ||
    actualCounts.signals !== expectedCounts.signals ||
    actualCounts.trade_insights !== expectedCounts.trade_insights ||
    actualCounts.model_versions !== expectedCounts.model_versions
  ) {
    throw new PersistenceError(
      'GENESIS_COUNT_MISMATCH',
      'Live state counts do not match signed genesis approval counts.',
      { details: { actualCounts, expectedCounts } }
    );
  }

  const storeDir = path.resolve(params.storeDir);
  fs.mkdirSync(storeDir, { recursive: true });
  const lock = acquireFixedTtlLock(storeDir, 'STORE.lock', {
    purpose: 'genesis-init',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    const currentPath = path.join(storeDir, 'CURRENT.commit.json');
    if (fs.existsSync(currentPath)) {
      throw new PersistenceError(
        'STORE_ALREADY_INITIALIZED',
        'Immutable store already has CURRENT.commit.json.'
      );
    }

    const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();
    const sFile = snapshotFileForGen(1);
    const jFile = journalFileForGen(1);

    // Preserve pure state bytes verbatim in S[1]
    const sRes = writeFileAtomicDurable(storeDir, path.join(storeDir, sFile), legacyBytes, {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
    });

    const unsignedJournal: Omit<JournalEntryRecord, 'journalEntrySha256' | 'chainHash'> = {
      schemaVersion: 'stage4a-journal-v1',
      generation: 1,
      parentGeneration: 0,
      prevChainHash: 'GENESIS',
      mutationCount: 0,
      seqStart: 0,
      seqEnd: 0,
      committedAtUtc: nowIso,
      snapshotFilename: sFile,
      payloadSha256: sRes.sha256,
      reason: 'VERIFIED_OFFLINE_ED25519_GENESIS',
      mutations: [],
    };
    const jHashes = computeJournalHashes(unsignedJournal);
    const journal: JournalEntryRecord = { ...unsignedJournal, ...jHashes };

    writeFileAtomicDurable(storeDir, path.join(storeDir, jFile), canonicalizeJcs(journal), {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
    });

    writeFileAtomicDurable(
      storeDir,
      path.join(storeDir, 'genesis.approval.sig.json'),
      canonicalizeJcs(params.approvalArtifact),
      { hooks: params.hooks, beforeRenameFence: lock.assertHeld }
    );

    const unsignedCommit: Omit<CurrentCommitPointer, 'commitSelfSha256'> = {
      schemaVersion: 'stage4a-commit-v1',
      generation: 1,
      seqEnd: 0,
      snapshotFilename: sFile,
      journalFilename: jFile,
      payloadSha256: sRes.sha256,
      journalEntrySha256: journal.journalEntrySha256,
      chainHash: journal.chainHash,
      checkpointFloorGeneration: 0,
      checkpointFilename: null,
      checkpointSelfSha256: null,
      committedAtUtc: nowIso,
    };
    const commit: CurrentCommitPointer = {
      ...unsignedCommit,
      commitSelfSha256: computeCommitSelfHash(unsignedCommit),
    };

    writeFileAtomicDurable(storeDir, currentPath, canonicalizeJcs(commit), {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
      uncertainCodeOnPostRenameDirSyncFail: 'COMMIT_OUTCOME_UNCERTAIN',
    });

    return commit;
  } finally {
    lock.release();
  }
}

/**
 * Read-only verification & load implementing (R1)-(R7), R4-UNPRUNED, and R4-PRUNED.
 * Never mutates, deletes, or quarantines files on disk.
 */
export function verifyAndLoadStore<TState = unknown>(storeDirInput: string): StoreVerificationReport<TState> {
  const storeDir = path.resolve(storeDirInput);
  const currentPath = path.join(storeDir, 'CURRENT.commit.json');
  const { data: current } = readRegularJsonStrictNoFollow<CurrentCommitPointer>(storeDir, currentPath);

  const { commitSelfSha256, ...unsignedCommit } = current;
  if (computeCommitSelfHash(unsignedCommit) !== commitSelfSha256) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      'CURRENT.commit.json commitSelfSha256 verification failed.'
    );
  }
  if (!Number.isInteger(current.generation) || current.generation < 1) {
    throw new PersistenceError('RECOVERY_CONFLICT_HALT', 'Invalid CURRENT generation.');
  }

  const floorGen = current.checkpointFloorGeneration;
  let startGen = 1;
  let prevAnchor: { generation: number; seqEnd: number; chainHash: string } | null = null;
  let verificationScope: 'FULL_GENESIS_TO_TIP' | 'CHECKPOINT_ANCHORED_SUFFIX_ONLY' =
    'FULL_GENESIS_TO_TIP';

  if (floorGen === 0) {
    // R4-UNPRUNED
    if (current.checkpointFilename !== null || current.checkpointSelfSha256 !== null) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        'R4-UNPRUNED violated: checkpoint fields must be null when floorGeneration === 0.'
      );
    }
    startGen = 1;
  } else {
    // R4-PRUNED
    if (
      !Number.isInteger(floorGen) ||
      floorGen < 1 ||
      floorGen > current.generation ||
      !current.checkpointFilename ||
      !current.checkpointSelfSha256
    ) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        'R4-PRUNED violated: missing or out-of-range checkpoint pointer.'
      );
    }
    const { data: cp } = readRegularJsonStrictNoFollow<RetentionCheckpointRecord>(
      storeDir,
      path.join(storeDir, current.checkpointFilename)
    );
    const { checkpointSelfSha256, ...unsignedCp } = cp;
    if (
      computeCheckpointSelfHash(unsignedCp) !== checkpointSelfSha256 ||
      checkpointSelfSha256 !== current.checkpointSelfSha256 ||
      cp.floorGeneration !== floorGen
    ) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        'Retention checkpoint hash or floorGeneration verification failed.'
      );
    }

    const floorPair = verifyJournalAndSnapshotPair(storeDir, floorGen);
    if (
      floorPair.journal.payloadSha256 !== cp.floorPayloadSha256 ||
      floorPair.journal.journalEntrySha256 !== cp.floorJournalEntrySha256 ||
      floorPair.journal.chainHash !== cp.floorChainHash ||
      floorPair.journal.seqEnd !== cp.floorSeqEnd
    ) {
      throw new PersistenceError(
        'RECOVERY_CONFLICT_HALT',
        'Checkpoint anchor disagrees with S[F]/J[F] bytes.'
      );
    }
    prevAnchor = {
      generation: floorPair.journal.generation,
      seqEnd: floorPair.journal.seqEnd,
      chainHash: floorPair.journal.chainHash,
    };
    startGen = floorGen + 1;
    verificationScope = 'CHECKPOINT_ANCHORED_SUFFIX_ONLY';
  }

  let tipJournal: JournalEntryRecord | null = null;
  let tipState: unknown = null;

  if (floorGen > 0 && floorGen === current.generation) {
    const floorPair = verifyJournalAndSnapshotPair(storeDir, floorGen);
    tipJournal = floorPair.journal;
    tipState = floorPair.state;
  } else {
    for (let g = startGen; g <= current.generation; g++) {
      const pair = verifyJournalAndSnapshotPair(storeDir, g);
      assertJournalSequenceRules(pair.journal, prevAnchor);
      prevAnchor = {
        generation: pair.journal.generation,
        seqEnd: pair.journal.seqEnd,
        chainHash: pair.journal.chainHash,
      };
      tipJournal = pair.journal;
      tipState = pair.state;
    }
  }

  if (
    !tipJournal ||
    tipJournal.generation !== current.generation ||
    tipJournal.seqEnd !== current.seqEnd ||
    tipJournal.payloadSha256 !== current.payloadSha256 ||
    tipJournal.journalEntrySha256 !== current.journalEntrySha256 ||
    tipJournal.chainHash !== current.chainHash
  ) {
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      'CURRENT.commit.json tip hashes do not match verified journal chain.'
    );
  }

  const orphanArtifacts = listOrphanArtifactsReadOnly(
    storeDir,
    floorGen,
    current.generation,
    current.checkpointFilename
  );

  return {
    valid: true,
    generation: current.generation,
    seqEnd: current.seqEnd,
    checkpointFloorGeneration: floorGen,
    verificationScope,
    powerLossDurable: true,
    current,
    state: tipState as TState,
    orphanArtifacts,
  };
}

/**
 * Zero-gap 7-stage atomic commit for generation N+1.
 */
export function commitNextGeneration(params: {
  storeDir: string;
  nextState: unknown;
  mutations: readonly Record<string, unknown>[];
  reason: string;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
}): CurrentCommitPointer {
  const storeDir = path.resolve(params.storeDir);
  const lock = acquireFixedTtlLock(storeDir, 'STORE.lock', {
    purpose: 'commit-next-gen',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    const verified = verifyAndLoadStore(storeDir);
    const prev = verified.current;
    const nextGen = prev.generation + 1;
    const mutationCount = params.mutations.length;
    const seqStart = mutationCount === 0 ? prev.seqEnd : prev.seqEnd + 1;
    const seqEnd = mutationCount === 0 ? prev.seqEnd : prev.seqEnd + mutationCount;
    const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();

    const sFile = snapshotFileForGen(nextGen);
    const jFile = journalFileForGen(nextGen);

    const stateCanonical = canonicalizeJcs(params.nextState);
    const sRes = writeFileAtomicDurable(storeDir, path.join(storeDir, sFile), stateCanonical, {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
    });

    const unsignedJournal: Omit<JournalEntryRecord, 'journalEntrySha256' | 'chainHash'> = {
      schemaVersion: 'stage4a-journal-v1',
      generation: nextGen,
      parentGeneration: prev.generation,
      prevChainHash: prev.chainHash,
      mutationCount,
      seqStart,
      seqEnd,
      committedAtUtc: nowIso,
      snapshotFilename: sFile,
      payloadSha256: sRes.sha256,
      reason: params.reason,
      mutations: params.mutations,
    };
    const jHashes = computeJournalHashes(unsignedJournal);
    const journal: JournalEntryRecord = { ...unsignedJournal, ...jHashes };

    writeFileAtomicDurable(storeDir, path.join(storeDir, jFile), canonicalizeJcs(journal), {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
    });

    const unsignedCommit: Omit<CurrentCommitPointer, 'commitSelfSha256'> = {
      schemaVersion: 'stage4a-commit-v1',
      generation: nextGen,
      seqEnd,
      snapshotFilename: sFile,
      journalFilename: jFile,
      payloadSha256: sRes.sha256,
      journalEntrySha256: journal.journalEntrySha256,
      chainHash: journal.chainHash,
      checkpointFloorGeneration: prev.checkpointFloorGeneration,
      checkpointFilename: prev.checkpointFilename,
      checkpointSelfSha256: prev.checkpointSelfSha256,
      committedAtUtc: nowIso,
    };
    const commit: CurrentCommitPointer = {
      ...unsignedCommit,
      commitSelfSha256: computeCommitSelfHash(unsignedCommit),
    };

    writeFileAtomicDurable(
      storeDir,
      path.join(storeDir, 'CURRENT.commit.json'),
      canonicalizeJcs(commit),
      {
        hooks: params.hooks,
        beforeRenameFence: lock.assertHeld,
        uncertainCodeOnPostRenameDirSyncFail: 'COMMIT_OUTCOME_UNCERTAIN',
      }
    );

    return commit;
  } finally {
    lock.release();
  }
}

/**
 * Reconciles COMMIT_OUTCOME_UNCERTAIN after a post-rename dirFsync failure:
 * - If N+1 is visible in CURRENT: forbids duplicate N+2 and performs idempotent dirFsync repair only.
 * - If N is still visible: quarantines orphan N+1 artifacts under write lock so caller can retry once.
 */
export function reconcileUncertainCommit(params: {
  storeDir: string;
  expectedPriorGeneration: number;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
}): {
  outcome: 'NEXT_GEN_VISIBLE_REPAIRED_IDEMPOTENTLY' | 'PRIOR_GEN_VISIBLE_ORPHANS_QUARANTINED';
  visibleGeneration: number;
  quarantinedPaths: string[];
} {
  const storeDir = path.resolve(params.storeDir);
  const lock = acquireFixedTtlLock(storeDir, 'STORE.lock', {
    purpose: 'reconcile-uncertain-commit',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });
  try {
    const verified = verifyAndLoadStore(storeDir);
    if (verified.generation === params.expectedPriorGeneration + 1) {
      fsyncDirectoryStrict(storeDir, params.hooks);
      return {
        outcome: 'NEXT_GEN_VISIBLE_REPAIRED_IDEMPOTENTLY',
        visibleGeneration: verified.generation,
        quarantinedPaths: [],
      };
    }
    if (verified.generation === params.expectedPriorGeneration) {
      const quarantinedPaths: string[] = [];
      for (const orphan of verified.orphanArtifacts) {
        const res = quarantineFileAtomic(
          storeDir,
          path.join(storeDir, orphan),
          'uncertain_commit_orphan',
          { hooks: params.hooks, beforeUnlinkFence: lock.assertHeld }
        );
        quarantinedPaths.push(res.quarantinedPath);
      }
      fsyncDirectoryStrict(storeDir, params.hooks);
      return {
        outcome: 'PRIOR_GEN_VISIBLE_ORPHANS_QUARANTINED',
        visibleGeneration: verified.generation,
        quarantinedPaths,
      };
    }
    throw new PersistenceError(
      'RECOVERY_CONFLICT_HALT',
      `Unexpected visible generation ${verified.generation} during uncertain commit reconciliation (expected ${params.expectedPriorGeneration} or ${params.expectedPriorGeneration + 1}).`
    );
  } finally {
    lock.release();
  }
}

/**
 * Publishes RetentionCheckpoint CP[F] after verifying (C1) + (C2 prefix) + (C2-SUFFIX F+1..N) + (C3).
 * Syncs CP[F] before updating CURRENT; unlinks k < F strictly AFTER CURRENT is synced.
 */
export function createRetentionCheckpointAndPrune(params: {
  storeDir: string;
  floorGeneration: number;
  pruneBeforeFloor?: boolean;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
}): {
  checkpoint: RetentionCheckpointRecord;
  current: CurrentCommitPointer;
  prunedFiles: string[];
} {
  const storeDir = path.resolve(params.storeDir);
  const lock = acquireFixedTtlLock(storeDir, 'STORE.lock', {
    purpose: 'retention-checkpoint',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    // Verifies full active chain including prefix startGen..F and C2-SUFFIX F+1..N through CURRENT
    const verified = verifyAndLoadStore(storeDir);
    const F = params.floorGeneration;
    if (!Number.isInteger(F) || F < 1 || F > verified.generation || F < verified.checkpointFloorGeneration) {
      throw new PersistenceError(
        'INVALID_CHECKPOINT_FLOOR',
        `Floor generation ${F} must be within [${Math.max(1, verified.checkpointFloorGeneration)}, ${verified.generation}].`
      );
    }

    const floorPair = verifyJournalAndSnapshotPair(storeDir, F);
    const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();
    const cpFile = checkpointFileForGen(F);

    const unsignedCp: Omit<RetentionCheckpointRecord, 'checkpointSelfSha256'> = {
      schemaVersion: 'stage4a-checkpoint-v1',
      floorGeneration: F,
      floorSnapshotFilename: snapshotFileForGen(F),
      floorJournalFilename: journalFileForGen(F),
      floorPayloadSha256: floorPair.journal.payloadSha256,
      floorJournalEntrySha256: floorPair.journal.journalEntrySha256,
      floorChainHash: floorPair.journal.chainHash,
      floorSeqEnd: floorPair.journal.seqEnd,
      verifiedTipGeneration: verified.generation,
      verifiedTipChainHash: verified.current.chainHash,
      createdAtUtc: nowIso,
    };
    const checkpoint: RetentionCheckpointRecord = {
      ...unsignedCp,
      checkpointSelfSha256: computeCheckpointSelfHash(unsignedCp),
    };

    // Sync CP[F] BEFORE updating CURRENT
    writeFileAtomicDurable(storeDir, path.join(storeDir, cpFile), canonicalizeJcs(checkpoint), {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
    });

    const unsignedCommit: Omit<CurrentCommitPointer, 'commitSelfSha256'> = {
      ...verified.current,
      checkpointFloorGeneration: F,
      checkpointFilename: cpFile,
      checkpointSelfSha256: checkpoint.checkpointSelfSha256,
    };
    // Remove old self hash if present from spread
    delete (unsignedCommit as Record<string, unknown>).commitSelfSha256;
    const nextCurrent: CurrentCommitPointer = {
      ...unsignedCommit,
      commitSelfSha256: computeCommitSelfHash(unsignedCommit),
    };

    // Atomically publish & sync CURRENT before unlinking k < F
    writeFileAtomicDurable(
      storeDir,
      path.join(storeDir, 'CURRENT.commit.json'),
      canonicalizeJcs(nextCurrent),
      {
        hooks: params.hooks,
        beforeRenameFence: lock.assertHeld,
        uncertainCodeOnPostRenameDirSyncFail: 'COMMIT_OUTCOME_UNCERTAIN',
      }
    );

    const prunedFiles: string[] = [];
    if (params.pruneBeforeFloor !== false) {
      for (let k = 1; k < F; k++) {
        for (const fname of [snapshotFileForGen(k), journalFileForGen(k)]) {
          const fpath = path.join(storeDir, fname);
          if (fs.existsSync(fpath)) {
            lock.assertHeld();
            fs.unlinkSync(fpath);
            prunedFiles.push(fname);
          }
        }
      }
      if (prunedFiles.length > 0) {
        fsyncDirectoryStrict(storeDir, params.hooks);
      }
    }

    return { checkpoint, current: nextCurrent, prunedFiles };
  } finally {
    lock.release();
  }
}
