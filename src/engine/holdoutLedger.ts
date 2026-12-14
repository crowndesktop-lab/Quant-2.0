import fs from 'fs';
import path from 'path';
import { canonicalizeJcs, canonicalSha256Hex, sha256Hex } from './canonicalJson.js';
import {
  FsSyncHooks,
  acquireFixedTtlLock,
  fsyncDirectoryStrict,
  quarantineFileAtomic,
  readRegularJsonStrictNoFollow,
  writeFileAtomicDurable,
} from './persistence.js';

export type HoldoutLedgerEventType =
  | 'LEDGER_GENESIS'
  | 'INSPECTION_RESERVED'
  | 'INSPECTION_COMPLETED'
  | 'INSPECTION_ABORTED'
  | 'INSPECTION_ABANDONED'
  | 'REUSE_ATTEMPT_REJECTED';

export interface HoldoutLedgerEntry {
  readonly schemaVersion: 'stage4a-holdout-ledger-v1';
  readonly index: number;
  readonly eventType: HoldoutLedgerEventType;
  readonly prevChainHash: string;
  readonly reservationId: string | null;
  readonly holdoutPartitionId: string | null;
  readonly rawHoldoutObservationHash: string | null;
  readonly specFreezeHash: string | null;
  readonly recordedAtUtc: string;
  readonly metadata: Record<string, unknown>;
  readonly entrySha256: string;
  readonly chainHash: string;
}

export interface HoldoutLedgerHead {
  readonly schemaVersion: 'stage4a-holdout-head-v1';
  readonly lastEntryIndex: number;
  readonly entryCount: number; // Always lastEntryIndex + 1 (0-indexed genesis E[0])
  readonly lastEntryFilename: string;
  readonly lastEntrySha256: string;
  readonly headChainHash: string;
  readonly updatedAtUtc: string;
  readonly headSelfSha256: string;
}

export interface LedgerVerificationReport {
  readonly valid: true;
  readonly entryCount: number;
  readonly lastEntryIndex: number;
  readonly head: HoldoutLedgerHead;
  readonly entries: readonly HoldoutLedgerEntry[];
  readonly reservedPartitionIds: ReadonlySet<string>;
  readonly reservedRawObservationHashes: ReadonlySet<string>;
  readonly activeOpenReservationId: string | null;
  readonly orphanEventFiles: readonly string[];
}

export interface OrphanReconciliationReport {
  readonly crashPoint: 'NONE' | 'CP-1' | 'CP-2' | 'CP-3' | 'CP-4a' | 'CP-4b' | 'CP-5';
  readonly actionTaken: string;
  readonly recoveredEntriesCount: number;
  readonly quarantinedPaths: readonly string[];
  readonly headAfter: HoldoutLedgerHead;
}

export class HoldoutLedgerError extends Error {
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HoldoutLedgerError';
    this.code = code;
    this.details = details;
  }
}

export function ledgerEntryFilename(index: number): string {
  return `E_${String(index).padStart(6, '0')}.event.json`;
}

function computeEntryHashes(
  unsigned: Omit<HoldoutLedgerEntry, 'entrySha256' | 'chainHash'>
): { entrySha256: string; chainHash: string } {
  const entrySha256 = canonicalSha256Hex(unsigned);
  const chainHash = sha256Hex(`${unsigned.prevChainHash}:${entrySha256}`);
  return { entrySha256, chainHash };
}

function computeHeadSelfHash(unsigned: Omit<HoldoutLedgerHead, 'headSelfSha256'>): string {
  return canonicalSha256Hex(unsigned);
}

function verifySingleEntryHashes(entry: HoldoutLedgerEntry, expectedIndex: number): void {
  if (entry.index !== expectedIndex) {
    throw new HoldoutLedgerError(
      'LEDGER_CORRUPTION_HALT',
      `Ledger entry index mismatch: expected ${expectedIndex}, got ${entry.index}.`
    );
  }
  const { entrySha256, chainHash, ...unsigned } = entry;
  const expected = computeEntryHashes(unsigned);
  if (expected.entrySha256 !== entrySha256 || expected.chainHash !== chainHash) {
    throw new HoldoutLedgerError(
      'LEDGER_CORRUPTION_HALT',
      `Ledger entry E[${expectedIndex}] hash verification failed.`
    );
  }
}

/**
 * 7-condition predicate verifying an interrupted CP-4b (INSPECTION_RESERVED -> INSPECTION_ABANDONED)
 * orphan recovery pair against HEAD[M].
 */
export function isValidInterruptedReserveAbandonPair(
  reserveEntry: HoldoutLedgerEntry,
  abandonEntry: HoldoutLedgerEntry,
  head: HoldoutLedgerHead
): boolean {
  try {
    // 1. Exact consecutive indices M+1 and M+2
    if (reserveEntry.index !== head.lastEntryIndex + 1) return false;
    if (abandonEntry.index !== head.lastEntryIndex + 2) return false;
    // 2. Exact event types
    if (reserveEntry.eventType !== 'INSPECTION_RESERVED') return false;
    if (abandonEntry.eventType !== 'INSPECTION_ABANDONED') return false;
    // 3. Cryptographic hash validity on both entries (L1/L2)
    verifySingleEntryHashes(reserveEntry, head.lastEntryIndex + 1);
    verifySingleEntryHashes(abandonEntry, head.lastEntryIndex + 2);
    // 4. Chain continuity HEAD -> reserve -> abandon
    if (reserveEntry.prevChainHash !== head.headChainHash) return false;
    if (abandonEntry.prevChainHash !== reserveEntry.chainHash) return false;
    // 5. Identical non-null reservationId
    if (!reserveEntry.reservationId || reserveEntry.reservationId !== abandonEntry.reservationId) {
      return false;
    }
    // 6. Identical non-null partition & raw observation hashes
    if (
      !reserveEntry.holdoutPartitionId ||
      reserveEntry.holdoutPartitionId !== abandonEntry.holdoutPartitionId ||
      !reserveEntry.rawHoldoutObservationHash ||
      reserveEntry.rawHoldoutObservationHash !== abandonEntry.rawHoldoutObservationHash
    ) {
      return false;
    }
    // 7. Monotonic timestamps (abandon >= reserve)
    if (Date.parse(abandonEntry.recordedAtUtc) < Date.parse(reserveEntry.recordedAtUtc)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function listOrphanEventFilesReadOnly(ledgerDir: string, lastIndex: number): string[] {
  if (!fs.existsSync(ledgerDir)) return [];
  const orphans: string[] = [];
  for (const name of fs.readdirSync(ledgerDir)) {
    const m = /^E_(\d{6})\.event\.json$/.exec(name);
    if (m) {
      const idx = Number(m[1]);
      if (idx > lastIndex) orphans.push(name);
    } else if (name.endsWith('.tmp')) {
      orphans.push(name);
    }
  }
  return orphans.sort();
}

export function initializeHoldoutLedger(params: {
  ledgerDir: string;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
}): HoldoutLedgerHead {
  const ledgerDir = path.resolve(params.ledgerDir);
  fs.mkdirSync(ledgerDir, { recursive: true });
  const lock = acquireFixedTtlLock(ledgerDir, 'LEDGER.lock', {
    purpose: 'ledger-genesis',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    const headPath = path.join(ledgerDir, 'HEAD.json');
    if (fs.existsSync(headPath)) {
      throw new HoldoutLedgerError('LEDGER_ALREADY_INITIALIZED', 'Holdout ledger HEAD.json already exists.');
    }

    const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();
    const unsignedGenesis: Omit<HoldoutLedgerEntry, 'entrySha256' | 'chainHash'> = {
      schemaVersion: 'stage4a-holdout-ledger-v1',
      index: 0,
      eventType: 'LEDGER_GENESIS',
      prevChainHash: 'LEDGER_GENESIS_ANCHOR',
      reservationId: null,
      holdoutPartitionId: null,
      rawHoldoutObservationHash: null,
      specFreezeHash: null,
      recordedAtUtc: nowIso,
      metadata: { indexedFrom: 0, dualUniquenessEnforced: true },
    };
    const hashes = computeEntryHashes(unsignedGenesis);
    const genesisEntry: HoldoutLedgerEntry = { ...unsignedGenesis, ...hashes };
    const e0Name = ledgerEntryFilename(0);

    writeFileAtomicDurable(ledgerDir, path.join(ledgerDir, e0Name), canonicalizeJcs(genesisEntry), {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
    });

    const unsignedHead: Omit<HoldoutLedgerHead, 'headSelfSha256'> = {
      schemaVersion: 'stage4a-holdout-head-v1',
      lastEntryIndex: 0,
      entryCount: 1, // 0-indexed: E[0] -> entryCount = lastEntryIndex + 1 = 1
      lastEntryFilename: e0Name,
      lastEntrySha256: genesisEntry.entrySha256,
      headChainHash: genesisEntry.chainHash,
      updatedAtUtc: nowIso,
    };
    const head: HoldoutLedgerHead = {
      ...unsignedHead,
      headSelfSha256: computeHeadSelfHash(unsignedHead),
    };

    writeFileAtomicDurable(ledgerDir, headPath, canonicalizeJcs(head), {
      hooks: params.hooks,
      beforeRenameFence: lock.assertHeld,
      uncertainCodeOnPostRenameDirSyncFail: 'HOLDOUT_RESERVATION_OUTCOME_UNCERTAIN',
    });

    return head;
  } finally {
    lock.release();
  }
}

/**
 * Read-only full verification of (L1)-(L5) including 0-indexed genesis, entryCount == lastEntryIndex + 1,
 * and dual permanent uniqueness (L3-UNIQUE-DUAL). Never mutates disk.
 */
export function verifyHoldoutLedgerReadOnly(ledgerDirInput: string): LedgerVerificationReport {
  const ledgerDir = path.resolve(ledgerDirInput);
  const headPath = path.join(ledgerDir, 'HEAD.json');
  if (!fs.existsSync(headPath)) {
    throw new HoldoutLedgerError(
      'HOLDOUT_LEDGER_MISSING',
      `Holdout ledger HEAD.json missing at '${ledgerDir}'.`
    );
  }

  const { data: head } = readRegularJsonStrictNoFollow<HoldoutLedgerHead>(ledgerDir, headPath);
  const { headSelfSha256, ...unsignedHead } = head;
  if (computeHeadSelfHash(unsignedHead) !== headSelfSha256) {
    throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', 'HEAD.json headSelfSha256 mismatch.');
  }
  if (!Number.isInteger(head.lastEntryIndex) || head.lastEntryIndex < 0) {
    throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', 'Invalid HEAD lastEntryIndex.');
  }
  if (head.entryCount !== head.lastEntryIndex + 1) {
    throw new HoldoutLedgerError(
      'LEDGER_CORRUPTION_HALT',
      `HEAD entryCount (${head.entryCount}) must equal lastEntryIndex + 1 (${head.lastEntryIndex + 1}).`
    );
  }

  const entries: HoldoutLedgerEntry[] = [];
  const reservedPartitionIds = new Set<string>();
  const reservedRawObservationHashes = new Set<string>();
  const openReservations = new Set<string>();
  let prevChainHash = 'LEDGER_GENESIS_ANCHOR';

  for (let i = 0; i <= head.lastEntryIndex; i++) {
    const filePath = path.join(ledgerDir, ledgerEntryFilename(i));
    const { data: entry } = readRegularJsonStrictNoFollow<HoldoutLedgerEntry>(ledgerDir, filePath);
    verifySingleEntryHashes(entry, i);

    if (i === 0) {
      if (entry.eventType !== 'LEDGER_GENESIS' || entry.prevChainHash !== 'LEDGER_GENESIS_ANCHOR') {
        throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', 'E[0] must be LEDGER_GENESIS.');
      }
    } else {
      if (entry.eventType === 'LEDGER_GENESIS') {
        throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', `Duplicate LEDGER_GENESIS at E[${i}].`);
      }
      if (entry.prevChainHash !== prevChainHash) {
        throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', `Chain hash break at E[${i}].`);
      }
    }

    // (L3-UNIQUE-DUAL) At most ONE INSPECTION_RESERVED per partition AND per raw observation hash
    if (entry.eventType === 'INSPECTION_RESERVED') {
      if (!entry.reservationId || !entry.holdoutPartitionId || !entry.rawHoldoutObservationHash) {
        throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', `Incomplete INSPECTION_RESERVED at E[${i}].`);
      }
      if (openReservations.size > 0) {
        throw new HoldoutLedgerError(
          'LEDGER_CORRUPTION_HALT',
          `Overlapping open reservation detected at E[${i}].`
        );
      }
      if (reservedPartitionIds.has(entry.holdoutPartitionId)) {
        throw new HoldoutLedgerError(
          'LEDGER_CORRUPTION_HALT',
          `Duplicate INSPECTION_RESERVED for holdoutPartitionId at E[${i}].`
        );
      }
      if (reservedRawObservationHashes.has(entry.rawHoldoutObservationHash)) {
        throw new HoldoutLedgerError(
          'LEDGER_CORRUPTION_HALT',
          `Duplicate INSPECTION_RESERVED for rawHoldoutObservationHash at E[${i}].`
        );
      }
      reservedPartitionIds.add(entry.holdoutPartitionId);
      reservedRawObservationHashes.add(entry.rawHoldoutObservationHash);
      openReservations.add(entry.reservationId);
    } else if (
      entry.eventType === 'INSPECTION_COMPLETED' ||
      entry.eventType === 'INSPECTION_ABORTED' ||
      entry.eventType === 'INSPECTION_ABANDONED'
    ) {
      if (!entry.reservationId || !openReservations.has(entry.reservationId)) {
        throw new HoldoutLedgerError(
          'LEDGER_CORRUPTION_HALT',
          `${entry.eventType} at E[${i}] does not match an active open reservation.`
        );
      }
      openReservations.delete(entry.reservationId);
    }

    prevChainHash = entry.chainHash;
    entries.push(entry);
  }

  const tip = entries[entries.length - 1];
  if (
    !tip ||
    tip.entrySha256 !== head.lastEntrySha256 ||
    tip.chainHash !== head.headChainHash ||
    ledgerEntryFilename(tip.index) !== head.lastEntryFilename
  ) {
    throw new HoldoutLedgerError('LEDGER_CORRUPTION_HALT', 'HEAD.json disagrees with verified tip entry.');
  }

  const orphanEventFiles = listOrphanEventFilesReadOnly(ledgerDir, head.lastEntryIndex);

  return {
    valid: true,
    entryCount: head.entryCount,
    lastEntryIndex: head.lastEntryIndex,
    head,
    entries,
    reservedPartitionIds,
    reservedRawObservationHashes,
    activeOpenReservationId: openReservations.size === 1 ? ([...openReservations][0] ?? null) : null,
    orphanEventFiles,
  };
}

function appendEntryUnderLock(params: {
  ledgerDir: string;
  lockAssertHeld: () => void;
  head: HoldoutLedgerHead;
  eventType: Exclude<HoldoutLedgerEventType, 'LEDGER_GENESIS'>;
  reservationId: string | null;
  holdoutPartitionId: string | null;
  rawHoldoutObservationHash: string | null;
  specFreezeHash: string | null;
  metadata: Record<string, unknown>;
  hooks?: FsSyncHooks;
  simulateCrashBeforeHeadRename?: boolean;
}): { entry: HoldoutLedgerEntry; head: HoldoutLedgerHead } {
  const nextIndex = params.head.lastEntryIndex + 1;
  const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();

  const unsignedEntry: Omit<HoldoutLedgerEntry, 'entrySha256' | 'chainHash'> = {
    schemaVersion: 'stage4a-holdout-ledger-v1',
    index: nextIndex,
    eventType: params.eventType,
    prevChainHash: params.head.headChainHash,
    reservationId: params.reservationId,
    holdoutPartitionId: params.holdoutPartitionId,
    rawHoldoutObservationHash: params.rawHoldoutObservationHash,
    specFreezeHash: params.specFreezeHash,
    recordedAtUtc: nowIso,
    metadata: params.metadata,
  };
  const hashes = computeEntryHashes(unsignedEntry);
  const entry: HoldoutLedgerEntry = { ...unsignedEntry, ...hashes };
  const fileName = ledgerEntryFilename(nextIndex);

  writeFileAtomicDurable(
    params.ledgerDir,
    path.join(params.ledgerDir, fileName),
    canonicalizeJcs(entry),
    {
      hooks: params.hooks,
      beforeRenameFence: params.lockAssertHeld,
    }
  );

  if (params.simulateCrashBeforeHeadRename) {
    throw new HoldoutLedgerError(
      'SIMULATED_CRASH_BEFORE_HEAD_RENAME',
      `Simulated crash after writing ${fileName} before HEAD.json rename.`
    );
  }

  const unsignedHead: Omit<HoldoutLedgerHead, 'headSelfSha256'> = {
    schemaVersion: 'stage4a-holdout-head-v1',
    lastEntryIndex: nextIndex,
    entryCount: nextIndex + 1,
    lastEntryFilename: fileName,
    lastEntrySha256: entry.entrySha256,
    headChainHash: entry.chainHash,
    updatedAtUtc: nowIso,
  };
  const nextHead: HoldoutLedgerHead = {
    ...unsignedHead,
    headSelfSha256: computeHeadSelfHash(unsignedHead),
  };

  writeFileAtomicDurable(
    params.ledgerDir,
    path.join(params.ledgerDir, 'HEAD.json'),
    canonicalizeJcs(nextHead),
    {
      hooks: params.hooks,
      beforeRenameFence: params.lockAssertHeld,
      uncertainCodeOnPostRenameDirSyncFail: 'HOLDOUT_RESERVATION_OUTCOME_UNCERTAIN',
    }
  );

  return { entry, head: nextHead };
}

/**
 * Deterministic CP-1..CP-5 orphan reconciliation under exclusive LEDGER.lock.
 * Handles all 5 single-orphan event types plus CP-4b interrupted reserve+abandon pairs.
 */
export function reconcileHoldoutLedgerOrphans(params: {
  ledgerDir: string;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
}): OrphanReconciliationReport {
  const ledgerDir = path.resolve(params.ledgerDir);
  const lock = acquireFixedTtlLock(ledgerDir, 'LEDGER.lock', {
    purpose: 'ledger-orphan-reconciliation',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    const state = verifyHoldoutLedgerReadOnly(ledgerDir);
    const quarantinedPaths: string[] = [];

    // Quarantine any leftover .tmp files first (CP-1 / CP-5)
    const tmpFiles = state.orphanEventFiles.filter((f) => f.endsWith('.tmp'));
    for (const tmp of tmpFiles) {
      const q = quarantineFileAtomic(ledgerDir, path.join(ledgerDir, tmp), 'ledger_orphan_tmp', {
        hooks: params.hooks,
        beforeUnlinkFence: lock.assertHeld,
      });
      quarantinedPaths.push(q.quarantinedPath);
    }

    const eventOrphans = state.orphanEventFiles.filter((f) => /^E_\d{6}\.event\.json$/.test(f));
    if (eventOrphans.length === 0) {
      return {
        crashPoint: tmpFiles.length > 0 ? 'CP-1' : 'NONE',
        actionTaken: tmpFiles.length > 0 ? 'QUARANTINED_TEMP_FILES' : 'LEDGER_CLEAN',
        recoveredEntriesCount: 0,
        quarantinedPaths,
        headAfter: state.head,
      };
    }

    const m = state.head.lastEntryIndex;
    const expectedNext = ledgerEntryFilename(m + 1);
    const expectedNext2 = ledgerEntryFilename(m + 2);

    // CP-4b: 2-file orphan pair (E[M+1]=INSPECTION_RESERVED, E[M+2]=INSPECTION_ABANDONED)
    if (eventOrphans.length === 2 && eventOrphans[0] === expectedNext && eventOrphans[1] === expectedNext2) {
      const { data: e1 } = readRegularJsonStrictNoFollow<HoldoutLedgerEntry>(
        ledgerDir,
        path.join(ledgerDir, expectedNext)
      );
      const { data: e2 } = readRegularJsonStrictNoFollow<HoldoutLedgerEntry>(
        ledgerDir,
        path.join(ledgerDir, expectedNext2)
      );
      if (
        isValidInterruptedReserveAbandonPair(e1, e2, state.head) &&
        !state.reservedPartitionIds.has(e1.holdoutPartitionId!) &&
        !state.reservedRawObservationHashes.has(e1.rawHoldoutObservationHash!)
      ) {
        const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();
        const unsignedHead: Omit<HoldoutLedgerHead, 'headSelfSha256'> = {
          schemaVersion: 'stage4a-holdout-head-v1',
          lastEntryIndex: e2.index,
          entryCount: e2.index + 1,
          lastEntryFilename: expectedNext2,
          lastEntrySha256: e2.entrySha256,
          headChainHash: e2.chainHash,
          updatedAtUtc: nowIso,
        };
        const nextHead: HoldoutLedgerHead = {
          ...unsignedHead,
          headSelfSha256: computeHeadSelfHash(unsignedHead),
        };
        writeFileAtomicDurable(ledgerDir, path.join(ledgerDir, 'HEAD.json'), canonicalizeJcs(nextHead), {
          hooks: params.hooks,
          beforeRenameFence: lock.assertHeld,
        });
        return {
          crashPoint: 'CP-4b',
          actionTaken: 'RECOVERED_INTERRUPTED_RESERVE_ABANDON_PAIR',
          recoveredEntriesCount: 2,
          quarantinedPaths,
          headAfter: nextHead,
        };
      }
    }

    // Single orphan event E[M+1] across all 5 single-orphan event types
    if (eventOrphans.length === 1 && eventOrphans[0] === expectedNext) {
      let orphanEntry: HoldoutLedgerEntry | null = null;
      try {
        const { data } = readRegularJsonStrictNoFollow<HoldoutLedgerEntry>(
          ledgerDir,
          path.join(ledgerDir, expectedNext)
        );
        verifySingleEntryHashes(data, m + 1);
        if (data.prevChainHash === state.head.headChainHash) {
          orphanEntry = data;
        }
      } catch {
        orphanEntry = null;
      }

      if (orphanEntry) {
        // Case 1: Orphan INSPECTION_RESERVED -> never silently discard; seal with INSPECTION_ABANDONED
        if (
          orphanEntry.eventType === 'INSPECTION_RESERVED' &&
          !state.activeOpenReservationId &&
          orphanEntry.holdoutPartitionId &&
          orphanEntry.rawHoldoutObservationHash &&
          !state.reservedPartitionIds.has(orphanEntry.holdoutPartitionId) &&
          !state.reservedRawObservationHashes.has(orphanEntry.rawHoldoutObservationHash)
        ) {
          const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();
          const unsignedAbandon: Omit<HoldoutLedgerEntry, 'entrySha256' | 'chainHash'> = {
            schemaVersion: 'stage4a-holdout-ledger-v1',
            index: m + 2,
            eventType: 'INSPECTION_ABANDONED',
            prevChainHash: orphanEntry.chainHash,
            reservationId: orphanEntry.reservationId,
            holdoutPartitionId: orphanEntry.holdoutPartitionId,
            rawHoldoutObservationHash: orphanEntry.rawHoldoutObservationHash,
            specFreezeHash: orphanEntry.specFreezeHash,
            recordedAtUtc: nowIso,
            metadata: { recoveredFromCrashPoint: 'CP-4a', reason: 'ORPHAN_RESERVED_SEALED_ABANDONED' },
          };
          const abandonHashes = computeEntryHashes(unsignedAbandon);
          const abandonEntry: HoldoutLedgerEntry = { ...unsignedAbandon, ...abandonHashes };
          const abandonFile = ledgerEntryFilename(m + 2);
          writeFileAtomicDurable(
            ledgerDir,
            path.join(ledgerDir, abandonFile),
            canonicalizeJcs(abandonEntry),
            { hooks: params.hooks, beforeRenameFence: lock.assertHeld }
          );

          const unsignedHead: Omit<HoldoutLedgerHead, 'headSelfSha256'> = {
            schemaVersion: 'stage4a-holdout-head-v1',
            lastEntryIndex: m + 2,
            entryCount: m + 3,
            lastEntryFilename: abandonFile,
            lastEntrySha256: abandonEntry.entrySha256,
            headChainHash: abandonEntry.chainHash,
            updatedAtUtc: nowIso,
          };
          const nextHead: HoldoutLedgerHead = {
            ...unsignedHead,
            headSelfSha256: computeHeadSelfHash(unsignedHead),
          };
          writeFileAtomicDurable(
            ledgerDir,
            path.join(ledgerDir, 'HEAD.json'),
            canonicalizeJcs(nextHead),
            { hooks: params.hooks, beforeRenameFence: lock.assertHeld }
          );

          return {
            crashPoint: 'CP-4a',
            actionTaken: 'SEALED_ORPHAN_RESERVATION_AS_ABANDONED',
            recoveredEntriesCount: 2,
            quarantinedPaths,
            headAfter: nextHead,
          };
        }

        // Cases 2-4: Orphan COMPLETED / ABORTED / ABANDONED matching open reservation,
        // or Case 5: Orphan REUSE_ATTEMPT_REJECTED -> advance HEAD cleanly (CP-2/CP-3)
        const matchesTerminal =
          (orphanEntry.eventType === 'INSPECTION_COMPLETED' ||
            orphanEntry.eventType === 'INSPECTION_ABORTED' ||
            orphanEntry.eventType === 'INSPECTION_ABANDONED') &&
          state.activeOpenReservationId === orphanEntry.reservationId;
        const isReuseRejected = orphanEntry.eventType === 'REUSE_ATTEMPT_REJECTED';

        if (matchesTerminal || isReuseRejected) {
          const nowIso = new Date(params.hooks?.nowMs ? params.hooks.nowMs() : Date.now()).toISOString();
          const unsignedHead: Omit<HoldoutLedgerHead, 'headSelfSha256'> = {
            schemaVersion: 'stage4a-holdout-head-v1',
            lastEntryIndex: orphanEntry.index,
            entryCount: orphanEntry.index + 1,
            lastEntryFilename: expectedNext,
            lastEntrySha256: orphanEntry.entrySha256,
            headChainHash: orphanEntry.chainHash,
            updatedAtUtc: nowIso,
          };
          const nextHead: HoldoutLedgerHead = {
            ...unsignedHead,
            headSelfSha256: computeHeadSelfHash(unsignedHead),
          };
          writeFileAtomicDurable(
            ledgerDir,
            path.join(ledgerDir, 'HEAD.json'),
            canonicalizeJcs(nextHead),
            { hooks: params.hooks, beforeRenameFence: lock.assertHeld }
          );
          return {
            crashPoint: isReuseRejected ? 'CP-3' : 'CP-2',
            actionTaken: `ADVANCED_HEAD_TO_VALID_ORPHAN_${orphanEntry.eventType}`,
            recoveredEntriesCount: 1,
            quarantinedPaths,
            headAfter: nextHead,
          };
        }
      }
    }

    // Any invalid / unchained / corrupted orphan event files -> quarantine safely under write lock
    for (const bad of eventOrphans) {
      const q = quarantineFileAtomic(ledgerDir, path.join(ledgerDir, bad), 'invalid_ledger_orphan', {
        hooks: params.hooks,
        beforeUnlinkFence: lock.assertHeld,
      });
      quarantinedPaths.push(q.quarantinedPath);
    }
    fsyncDirectoryStrict(ledgerDir, params.hooks);

    return {
      crashPoint: 'CP-5',
      actionTaken: 'QUARANTINED_INVALID_ORPHAN_EVENTS',
      recoveredEntriesCount: 0,
      quarantinedPaths,
      headAfter: state.head,
    };
  } finally {
    lock.release();
  }
}

export function reserveHoldoutInspection(params: {
  ledgerDir: string;
  reservationId: string;
  holdoutPartitionId: string;
  rawHoldoutObservationHash: string;
  specFreezeHash: string;
  metadata?: Record<string, unknown>;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
  simulateCrashBeforeHeadRename?: boolean;
}): { entry: HoldoutLedgerEntry; head: HoldoutLedgerHead } {
  const ledgerDir = path.resolve(params.ledgerDir);
  const lock = acquireFixedTtlLock(ledgerDir, 'LEDGER.lock', {
    purpose: 'reserve-holdout',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    const verified = verifyHoldoutLedgerReadOnly(ledgerDir);
    if (verified.orphanEventFiles.length > 0) {
      throw new HoldoutLedgerError(
        'LEDGER_ORPHAN_RECONCILIATION_REQUIRED',
        `Unreconciled orphan files present in holdout ledger: [${verified.orphanEventFiles.join(', ')}].`
      );
    }
    if (verified.activeOpenReservationId) {
      throw new HoldoutLedgerError(
        'HOLDOUT_RESERVATION_ALREADY_OPEN',
        `Active open reservation '${verified.activeOpenReservationId}' must complete or abort first.`
      );
    }

    const partitionReused = verified.reservedPartitionIds.has(params.holdoutPartitionId);
    const observationReused = verified.reservedRawObservationHashes.has(params.rawHoldoutObservationHash);

    if (partitionReused || observationReused) {
      const reason = partitionReused && observationReused
        ? 'DUPLICATE_PARTITION_AND_RAW_OBSERVATION_HASH'
        : partitionReused
        ? 'DUPLICATE_HOLDOUT_PARTITION_ID'
        : 'DUPLICATE_RAW_HOLDOUT_OBSERVATION_HASH_RELABELLED';

      appendEntryUnderLock({
        ledgerDir,
        lockAssertHeld: lock.assertHeld,
        head: verified.head,
        eventType: 'REUSE_ATTEMPT_REJECTED',
        reservationId: params.reservationId,
        holdoutPartitionId: params.holdoutPartitionId,
        rawHoldoutObservationHash: params.rawHoldoutObservationHash,
        specFreezeHash: params.specFreezeHash,
        metadata: { reason, ...(params.metadata ?? {}) },
        hooks: params.hooks,
      });

      throw new HoldoutLedgerError(
        'HOLDOUT_REUSE_BLOCKED',
        `Permanent single-use holdout violation (${reason}).`,
        { reason, holdoutPartitionId: params.holdoutPartitionId }
      );
    }

    return appendEntryUnderLock({
      ledgerDir,
      lockAssertHeld: lock.assertHeld,
      head: verified.head,
      eventType: 'INSPECTION_RESERVED',
      reservationId: params.reservationId,
      holdoutPartitionId: params.holdoutPartitionId,
      rawHoldoutObservationHash: params.rawHoldoutObservationHash,
      specFreezeHash: params.specFreezeHash,
      metadata: params.metadata ?? {},
      hooks: params.hooks,
      simulateCrashBeforeHeadRename: params.simulateCrashBeforeHeadRename,
    });
  } finally {
    lock.release();
  }
}

export function finalizeHoldoutInspection(params: {
  ledgerDir: string;
  reservationId: string;
  outcome: 'INSPECTION_COMPLETED' | 'INSPECTION_ABORTED' | 'INSPECTION_ABANDONED';
  holdoutPartitionId: string;
  rawHoldoutObservationHash: string;
  specFreezeHash: string;
  metadata?: Record<string, unknown>;
  hooks?: FsSyncHooks;
  leaseTtlMs?: number;
  simulateCrashBeforeHeadRename?: boolean;
}): { entry: HoldoutLedgerEntry; head: HoldoutLedgerHead } {
  const ledgerDir = path.resolve(params.ledgerDir);
  const lock = acquireFixedTtlLock(ledgerDir, 'LEDGER.lock', {
    purpose: 'finalize-holdout',
    leaseTtlMs: params.leaseTtlMs,
    hooks: params.hooks,
  });

  try {
    const verified = verifyHoldoutLedgerReadOnly(ledgerDir);
    if (verified.activeOpenReservationId !== params.reservationId) {
      throw new HoldoutLedgerError(
        'RESERVATION_NOT_ACTIVE',
        `Reservation '${params.reservationId}' is not the currently open reservation.`
      );
    }

    return appendEntryUnderLock({
      ledgerDir,
      lockAssertHeld: lock.assertHeld,
      head: verified.head,
      eventType: params.outcome,
      reservationId: params.reservationId,
      holdoutPartitionId: params.holdoutPartitionId,
      rawHoldoutObservationHash: params.rawHoldoutObservationHash,
      specFreezeHash: params.specFreezeHash,
      metadata: params.metadata ?? {},
      hooks: params.hooks,
      simulateCrashBeforeHeadRename: params.simulateCrashBeforeHeadRename,
    });
  } finally {
    lock.release();
  }
}
