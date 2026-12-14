import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BinanceSpotLiveReadOnlyAdapter,
  createBinanceReadOnlyMarketAdapter,
  validateBinanceLiveUrl,
} from '../src/engine/binanceLiveAdapter.js';
import {
  BinanceSpotTestnetReadOnlyAdapter,
  validateBinanceTestnetUrl,
} from '../src/engine/binanceTestnetAdapter.js';
import {
  CANONICAL_TIMEFRAME_MS,
  ClosedOhlcvBar,
  assertTrustedCandleBundleAuthentic,
  computeRawObservationHash,
  createTestFixtureCandleBundle,
  normalizeCanonicalTimeframe,
  splitWalkForwardAndHoldout,
} from '../src/engine/candleCache.js';
import {
  canonicalizeJcs,
  parseStrictJsonNoDuplicateKeys,
  sha256Hex,
} from '../src/engine/canonicalJson.js';
import {
  createDefaultBlockedCostConfig,
  createTestFixtureCostConfig,
  evaluateExecutionCost,
} from '../src/engine/costModel.js';
import {
  finalizeHoldoutInspection,
  initializeHoldoutLedger,
  isValidInterruptedReserveAbandonPair,
  ledgerEntryFilename,
  reconcileHoldoutLedgerOrphans,
  reserveHoldoutInspection,
  verifyHoldoutLedgerReadOnly,
} from '../src/engine/holdoutLedger.js';
import {
  buildDeterministicQuantVerdict,
  generateHybridIntelligenceReport,
} from '../src/engine/hybridIntelligence.js';
import {
  acquireFixedTtlLock,
  commitNextGeneration,
  createRetentionCheckpointAndPrune,
  extractStateCounts,
  initializeImmutableStoreFromBackup,
  quarantineFileAtomic,
  readRegularFileBytesNoFollow,
  reconcileUncertainCommit,
  signGenesisApprovalOffline,
  validateLockRecord,
  verifyAndLoadStore,
} from '../src/engine/persistence.js';
import {
  detectCanonicalTimeframeFromText,
  parsePineSourceReadOnly,
} from '../src/engine/pineParser.js';
import {
  STAGE4A_SUSPENDED_MUTATION_PATHS,
  assertHttpServerStartupAllowed,
  assertMutationAllowed,
  buildSecurityPostureReport,
} from '../src/engine/runtimeGuard.js';
import {
  LATENCY_HEURISTIC_LABEL,
  computeLatencyUncertaintyHeuristic,
  computeLiveMeasuredTimeline,
  computeModeledHistoricalTimeline,
  evaluateStrategyOnSeries,
} from '../src/engine/signalEvaluator.js';
import {
  executeFrozenHoldoutInspection,
  runChronologicalWalkForward,
} from '../src/engine/walkForwardEvaluator.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `hermes-stage4a-${prefix}-`));
}

function generateDeterministicBars(params: {
  count: number;
  startOpenMs: number;
  barDurationMs: number;
  basePrice: number;
  amplitude: number;
  phaseOffset?: number;
}): ClosedOhlcvBar[] {
  const bars: ClosedOhlcvBar[] = [];
  let prevClose = params.basePrice;
  for (let i = 0; i < params.count; i++) {
    const openTimeMs = params.startOpenMs + i * params.barDurationMs;
    const closeTimeMs = openTimeMs + params.barDurationMs;
    const angle = i * 0.55 + (params.phaseOffset ?? 0);
    // Deterministic oscillating series that produces frequent RSI + BB setups without Math.random()
    const targetClose =
      params.basePrice +
      Math.sin(angle) * params.amplitude +
      Math.cos(angle * 0.37) * (params.amplitude * 0.45);
    const open = prevClose;
    const close = Number(targetClose.toFixed(4));
    const spread = Math.max(params.amplitude * 0.12, Math.abs(close - open) * 0.4);
    const high = Number((Math.max(open, close) + spread).toFixed(4));
    const low = Number(Math.max(0.01, Math.min(open, close) - spread).toFixed(4));
    const volume = Number((1000 + (i % 13) * 125).toFixed(2));
    bars.push({ openTimeMs, closeTimeMs, open, high, low, close, volume });
    prevClose = close;
  }
  return bars;
}

const DEFAULT_PINE_PARAMS = {
  rsi_period: 10,
  rsi_oversold: 42,
  rsi_overbought: 58,
  bb_period: 16,
  bb_std: 1.2,
  ema_fast: 5,
  ema_slow: 18,
};

const DEFAULT_LATENCY = {
  modeledEntryLatencyMs: 350,
  modeledExitDispatchDelayMs: 120,
};

// ============================================================================
// 1. Canonical JSON & RFC 8785 JCS Strict Parser/Serializer Tests
// ============================================================================

test('Canonical JSON rejects duplicate keys including Unicode escape aliases and protects __proto__', () => {
  assert.throws(
    () => parseStrictJsonNoDuplicateKeys('{"a":1,"a":2}'),
    (err: any) => err?.code === 'DUPLICATE_JSON_KEY'
  );
  assert.throws(
    () => parseStrictJsonNoDuplicateKeys('{"a":1,"\\u0061":2}'),
    (err: any) => err?.code === 'DUPLICATE_JSON_KEY'
  );
  assert.throws(
    () => parseStrictJsonNoDuplicateKeys('\uFEFF{"a":1}'),
    (err: any) => err?.code === 'JSON_BOM_FORBIDDEN'
  );

  const parsed = parseStrictJsonNoDuplicateKeys('{"__proto__":{"polluted":true},"ok":1}') as Record<
    string,
    unknown
  >;
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(({} as any).polluted, undefined);
  assert.equal(canonicalizeJcs(parsed), '{"__proto__":{"polluted":true},"ok":1}');
});

test('RFC 8785 JCS enforces UTF-16 key ordering, -0 -> 0, and rejects forbidden JS constructs', () => {
  assert.equal(canonicalizeJcs({ b: -0, a: 1, '\u0080': 2, '\u20ac': 3 }), '{"a":1,"b":0,"\u0080":2,"\u20ac":3}');
  assert.throws(() => canonicalizeJcs({ a: Number.NaN }), (e: any) => e?.code === 'NON_FINITE_NUMBER');
  assert.throws(() => canonicalizeJcs({ a: Number.POSITIVE_INFINITY }), (e: any) => e?.code === 'NON_FINITE_NUMBER');
  assert.throws(() => canonicalizeJcs({ a: undefined }), (e: any) => e?.code === 'UNDEFINED_FORBIDDEN');
  assert.throws(() => canonicalizeJcs(new Date()), (e: any) => e?.code === 'NON_PLAIN_OBJECT_FORBIDDEN');
  assert.throws(
    () => canonicalizeJcs({ toJSON: () => 'evil' }),
    (e: any) => e?.code === 'CUSTOM_TOJSON_FORBIDDEN'
  );

  const nonEnum: Record<string, unknown> = { a: 1 };
  Object.defineProperty(nonEnum, 'hidden', { value: 2, enumerable: false });
  assert.throws(() => canonicalizeJcs(nonEnum), (e: any) => e?.code === 'NON_ENUMERABLE_PROPERTY_FORBIDDEN');

  const withAccessor = {};
  Object.defineProperty(withAccessor, 'x', { get: () => 1, enumerable: true });
  assert.throws(() => canonicalizeJcs(withAccessor), (e: any) => e?.code === 'ACCESSOR_PROPERTY_FORBIDDEN');

  const sparse = [1, , 3];
  assert.throws(() => canonicalizeJcs(sparse), (e: any) => e?.code === 'SPARSE_ARRAY_FORBIDDEN');

  const cyclic: any = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeJcs(cyclic), (e: any) => e?.code === 'CIRCULAR_STRUCTURE');

  assert.throws(() => canonicalizeJcs({ bad: '\uD800' }), (e: any) => e?.code === 'LONE_SURROGATE_FORBIDDEN');
});

// ============================================================================
// 2. Runtime Guard, Security Posture & 10 Suspended Mutation Paths
// ============================================================================

test('Runtime guard blocks HTTP startup with SECURITY_PREREQUISITE_UNMET and suspends all 10 mutation paths', () => {
  const posture = buildSecurityPostureReport();
  assert.equal(posture.validationMode, 'OFFLINE_LIBRARY_AND_TEST_ONLY');
  assert.equal(posture.httpListenerStarted, false);
  assert.equal(posture.hostedPreviewAuthorized, false);
  assert.equal(posture.allSecurityPrerequisitesMet, false);
  assert.equal(posture.suspendedMutationPathCount, 10);
  assert.equal(STAGE4A_SUSPENDED_MUTATION_PATHS.length, 10);

  // Must refuse startup even if 127.0.0.1 or X-Forwarded-For hints are passed
  assert.throws(
    () =>
      assertHttpServerStartupAllowed(posture, {
        bindHost: '127.0.0.1',
        headers: { 'x-forwarded-for': '127.0.0.1' },
      }),
    (err: any) => err?.code === 'SECURITY_PREREQUISITE_UNMET'
  );

  for (const mp of STAGE4A_SUSPENDED_MUTATION_PATHS) {
    assert.throws(
      () => assertMutationAllowed(mp.id, { mutationSuspensionActive: true }),
      (err: any) => err?.code === 'STAGE4A_VALIDATION_ONLY'
    );
  }
});

// ============================================================================
// 3. Persistence: Ed25519 Genesis, (S-GEN)/(S-SEQ), Checkpoints, Durability,
//    Gap 2 Inode-Strict Quarantine, Gap 3 O_NOFOLLOW & Fixed-TTL Locks
// ============================================================================

test('Persistence: Ed25519 genesis verifies fresh live counts/SHA-256, commits S/J chain, checkpoints, and prunes', () => {
  const workDir = makeTempDir('persist');
  const storeDir = path.join(workDir, 'store');
  const legacyPath = path.join(workDir, 'db_state.json');
  const backupPath = path.join(workDir, 'db_state.backup.json');

  const initialDb = {
    strategies: Array.from({ length: 14 }, (_, i) => ({ id: i + 1, name: `S${i + 1}` })),
    signals: Array.from({ length: 21 }, (_, i) => ({ id: i + 1 })),
    trade_insights: Array.from({ length: 21 }, (_, i) => ({ id: i + 1 })),
    model_versions: [{ id: 1 }, { id: 2 }, { id: 3 }],
  };
  const rawBytes = Buffer.from(JSON.stringify(initialDb, null, 2), 'utf8');
  fs.writeFileSync(legacyPath, rawBytes);
  fs.writeFileSync(backupPath, rawBytes);

  const digest = sha256Hex(rawBytes);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const trustAnchor = {
    anchorId: 'operator-anchor-01',
    algorithm: 'ed25519' as const,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };

  const payload = {
    schemaVersion: 'stage4a-genesis-v1' as const,
    anchorId: trustAnchor.anchorId,
    approvedAtUtc: '2026-12-10T15:30:00.000Z',
    legacyDbSha256: digest,
    backupSha256: digest,
    expectedCounts: extractStateCounts(initialDb),
  };
  const approval = signGenesisApprovalOffline(
    payload,
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  );

  // Tampered signature must fail before any write
  assert.throws(
    () =>
      initializeImmutableStoreFromBackup({
        storeDir,
        legacyDbPath: legacyPath,
        backupDbPath: backupPath,
        approvalArtifact: { ...approval, signatureBase64: Buffer.alloc(64, 1).toString('base64') },
        trustAnchor,
      }),
    (err: any) => err?.code === 'GENESIS_SIGNATURE_INVALID'
  );

  const g1 = initializeImmutableStoreFromBackup({
    storeDir,
    legacyDbPath: legacyPath,
    backupDbPath: backupPath,
    approvalArtifact: approval,
    trustAnchor,
  });
  assert.equal(g1.generation, 1);
  assert.equal(g1.seqEnd, 0);

  // Gen 2: mutationCount = 0 => seqStart == prevSeqEnd == seqEnd (0)
  const g2 = commitNextGeneration({
    storeDir,
    nextState: initialDb,
    mutations: [],
    reason: 'noop-audit',
  });
  assert.equal(g2.generation, 2);
  assert.equal(g2.seqEnd, 0);

  // Gen 3: mutationCount = 2 => seqStart = 1, seqEnd = 2
  const g3 = commitNextGeneration({
    storeDir,
    nextState: { ...initialDb, rev: 3 },
    mutations: [{ op: 'a' }, { op: 'b' }],
    reason: 'two-mutations',
  });
  assert.equal(g3.generation, 3);
  assert.equal(g3.seqEnd, 2);

  const fullVerify = verifyAndLoadStore(storeDir);
  assert.equal(fullVerify.verificationScope, 'FULL_GENESIS_TO_TIP');
  assert.equal(fullVerify.generation, 3);
  assert.equal(fullVerify.seqEnd, 2);

  // Publish checkpoint at floorGeneration = 2 and prune gen 1
  const cpRes = createRetentionCheckpointAndPrune({
    storeDir,
    floorGeneration: 2,
    pruneBeforeFloor: true,
  });
  assert.equal(cpRes.current.checkpointFloorGeneration, 2);
  assert.equal(cpRes.prunedFiles.length, 2);

  const prunedVerify = verifyAndLoadStore(storeDir);
  assert.equal(prunedVerify.verificationScope, 'CHECKPOINT_ANCHORED_SUFFIX_ONLY');
  assert.equal(prunedVerify.generation, 3);
  assert.equal(prunedVerify.checkpointFloorGeneration, 2);
});

test('Gap 2 & Gap 3: Quarantine inode-strict EEXIST, O_NOFOLLOW symlink refusal, fixed-TTL lock & uncertain commit reconciliation', () => {
  const dir = makeTempDir('gap23');

  // Gap 3: Symlink read refusal via O_RDONLY | O_NOFOLLOW
  const realFile = path.join(dir, 'real.json');
  const linkFile = path.join(dir, 'link.json');
  fs.writeFileSync(realFile, '{"ok":true}');
  fs.symlinkSync(realFile, linkFile);
  assert.throws(
    () => readRegularFileBytesNoFollow(dir, linkFile),
    (err: any) => err?.code === 'SYMLINK_FORBIDDEN'
  );

  // Gap 2: Quarantine EEXIST with DIFFERENT inode but SAME content must increment suffix .1 without overwriting
  const srcA = path.join(dir, 'orphan.json');
  fs.writeFileSync(srcA, '{"same":"content"}');
  const qDir = path.join(dir, '.quarantine');
  fs.mkdirSync(qDir, { recursive: true });
  const preExistingDifferentInode = path.join(qDir, 'orphan.json.test_tag');
  fs.writeFileSync(preExistingDifferentInode, '{"same":"content"}'); // different inode, same content!

  const qRes1 = quarantineFileAtomic(dir, srcA, 'test_tag');
  assert.equal(qRes1.resumedExistingHardlink, false);
  assert.equal(qRes1.collisionSuffix, 1);
  assert.ok(qRes1.quarantinedPath.endsWith('orphan.json.test_tag.1'));
  assert.equal(fs.existsSync(srcA), false);

  // Gap 2: Quarantine EEXIST with SAME inode + SAME hash resumes existing hardlink cleanly
  const srcB = path.join(dir, 'resume.json');
  fs.writeFileSync(srcB, '{"resume":1}');
  fs.linkSync(srcB, path.join(qDir, 'resume.json.tag2'));
  const qRes2 = quarantineFileAtomic(dir, srcB, 'tag2');
  assert.equal(qRes2.resumedExistingHardlink, true);
  assert.equal(qRes2.collisionSuffix, 0);
  assert.equal(fs.existsSync(srcB), false);

  // Gap 3: Reject optional heartbeat field in fixed-TTL lock schema
  assert.throws(
    () =>
      validateLockRecord({
        lockToken: '0123456789abcdef',
        pid: process.pid,
        hostname: os.hostname(),
        acquiredAtUtc: new Date().toISOString(),
        leaseTtlMs: 5000,
        purpose: 'test',
        lastHeartbeatAtUtc: new Date().toISOString(),
      }),
    (err: any) => err?.code === 'CORRUPT_LOCK_OPERATOR_HALT'
  );

  // Stale fixed-TTL lock recovery with dead PID
  const staleLockDir = path.join(dir, 'lockbox');
  fs.mkdirSync(staleLockDir, { recursive: true });
  let clock = 1_700_000_000_000;
  const h1 = acquireFixedTtlLock(staleLockDir, 'STORE.lock', {
    leaseTtlMs: 5_000,
    hooks: { nowMs: () => clock, isPidAlive: () => true },
  });
  // Simulate expired TTL without release -> next acquirer recovers stale lock
  clock += 10_000;
  const h2 = acquireFixedTtlLock(staleLockDir, 'STORE.lock', {
    leaseTtlMs: 5_000,
    hooks: { nowMs: () => clock, isPidAlive: () => true },
  });
  assert.notEqual(h1.record.lockToken, h2.record.lockToken);
  assert.throws(() => h1.assertHeld(), (err: any) => err?.code === 'LOCK_FENCE_BROKEN');
  h2.release();

  // Uncertain commit reconciliation on post-rename dirFsync failure
  const storeDir = path.join(dir, 'uncertain-store');
  const legacyPath = path.join(dir, 'legacy.json');
  const backupPath = path.join(dir, 'backup.json');
  const raw = Buffer.from(JSON.stringify({ strategies: [], signals: [], trade_insights: [], model_versions: [] }));
  fs.writeFileSync(legacyPath, raw);
  fs.writeFileSync(backupPath, raw);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const anchor = {
    anchorId: 'a1',
    algorithm: 'ed25519' as const,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  const approval = signGenesisApprovalOffline(
    {
      schemaVersion: 'stage4a-genesis-v1',
      anchorId: 'a1',
      approvedAtUtc: new Date().toISOString(),
      legacyDbSha256: sha256Hex(raw),
      backupSha256: sha256Hex(raw),
      expectedCounts: { strategies: 0, signals: 0, trade_insights: 0, model_versions: 0 },
    },
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  );
  initializeImmutableStoreFromBackup({
    storeDir,
    legacyDbPath: legacyPath,
    backupDbPath: backupPath,
    approvalArtifact: approval,
    trustAnchor: anchor,
  });

  // Trigger post-rename dirFsync failure specifically on the CURRENT.commit.json dirFsync
  let dirSyncCount = 0;
  assert.throws(
    () =>
      commitNextGeneration({
        storeDir,
        nextState: { strategies: [], signals: [], trade_insights: [], model_versions: [], step: 2 },
        mutations: [{ op: 'x' }],
        reason: 'simulate-post-rename-dirsync-fail',
        hooks: {
          fsyncDirectory: () => {
            dirSyncCount++;
            // Lock create (1), S[2] (2), J[2] (3), CURRENT.commit.json (4)
            if (dirSyncCount === 4) throw new Error('EIO simulated dirFsync fail');
          },
        },
      }),
    (err: any) => err?.code === 'COMMIT_OUTCOME_UNCERTAIN' && err?.powerLossDurable === false
  );

  const reconciled = reconcileUncertainCommit({ storeDir, expectedPriorGeneration: 1 });
  assert.equal(reconciled.outcome, 'NEXT_GEN_VISIBLE_REPAIRED_IDEMPOTENTLY');
  assert.equal(reconciled.visibleGeneration, 2);
});

// ============================================================================
// 4. Cost Model, Latency Heuristic, Timelines & PineScript Parser
// ============================================================================

test('Cost model defaults to UNCONFIGURED_BLOCKED, stamps fixtures, and prevents bid-ask spread double counting', () => {
  const blocked = createDefaultBlockedCostConfig(0.4);
  assert.equal(blocked.configSource, 'UNCONFIGURED_BLOCKED');
  assert.equal(blocked.legacyBrokerSlippagePipsUntouched, 0.4);
  assert.throws(
    () =>
      evaluateExecutionCost({
        config: blocked,
        symbol: 'BTC/USDT',
        orderType: 'TAKER',
        priceBasis: 'MID_OR_CLOSE_CANDLE',
      }),
    (err: any) => err?.code === 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED'
  );

  const fixture = createTestFixtureCostConfig({
    makerFeeBps: 2,
    takerFeeBps: 5,
    spreadBpsBySymbol: { 'BTC/USDT': 3 },
    slippageBpsBySymbol: { 'BTC/USDT': 1.5 },
  });

  const midEval = evaluateExecutionCost({
    config: fixture,
    symbol: 'BTC/USDT',
    orderType: 'TAKER',
    priceBasis: 'MID_OR_CLOSE_CANDLE',
  });
  assert.equal(midEval.appliedSpreadBps, 3);
  assert.equal(midEval.totalRoundTripCostBps, 16); // 2*5 + 3 + 2*1.5
  assert.equal(midEval.isTestFixtureResult, true);
  assert.equal(midEval.costValidated, false);
  assert.equal(midEval.productionEligible, false);

  const bidAskEval = evaluateExecutionCost({
    config: fixture,
    symbol: 'BTC/USDT',
    orderType: 'TAKER',
    priceBasis: 'LIVE_EXECUTABLE_BID_ASK',
  });
  assert.equal(bidAskEval.appliedSpreadBps, 0); // Anti-double-counting!
  assert.equal(bidAskEval.totalRoundTripCostBps, 13);
});

test('Timeline equations, volatility-scaled latency heuristic domain guards, and read-only Pine parser', () => {
  const barMs = CANONICAL_TIMEFRAME_MS['15m'];
  const c0: ClosedOhlcvBar = {
    openTimeMs: 1_700_000_000_000,
    closeTimeMs: 1_700_000_000_000 + barMs,
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 500,
  };
  const c1: ClosedOhlcvBar = {
    openTimeMs: c0.closeTimeMs,
    closeTimeMs: c0.closeTimeMs + barMs,
    open: 101,
    high: 103,
    low: 100,
    close: 102,
    volume: 600,
  };

  const modeled = computeModeledHistoricalTimeline({
    signalBar: c0,
    executionBar: c1,
    latencyConfig: DEFAULT_LATENCY,
  });
  assert.equal(modeled.entryLatencyMs, 350);
  assert.equal(modeled.exitLatencyMs, 470);
  assert.equal(modeled.modeledExecutionEntryTs, c1.openTimeMs + 350);
  assert.equal(modeled.modeledExecutionExitTs, c1.closeTimeMs + 470);

  const live = computeLiveMeasuredTimeline({
    signalCalcTs: c0.closeTimeMs,
    liveEntryTs: c0.closeTimeMs + 500,
    liveSettlementTs: c0.closeTimeMs + 500 + barMs + 200,
    holdingDurationMs: barMs,
    latencyConfig: DEFAULT_LATENCY,
  });
  assert.equal(live.measuredEntryLatencyMs, 500);
  assert.equal(live.measuredExitDispatchDelayMs, 200);
  assert.equal(live.entryLatencyModelDeltaMs, 150);
  assert.equal(live.exitDispatchModelDeltaMs, 80);
  assert.equal(live.totalOverheadModelDeltaMs, 230);

  const hZero = computeLatencyUncertaintyHeuristic({
    atr14: 0,
    causalReferencePrice: 100,
    latencyMs: 350,
    barDurationMs: barMs,
  });
  assert.equal(hZero.modelLabel, LATENCY_HEURISTIC_LABEL);
  assert.equal(hZero.latencyUncertaintyBps, 0);

  assert.throws(
    () =>
      computeLatencyUncertaintyHeuristic({
        atr14: Number.MIN_VALUE,
        causalReferencePrice: 1e200,
        latencyMs: 350,
        barDurationMs: barMs,
      }),
    (err: any) => err?.code === 'DERIVED_ATR_BPS_UNDERFLOW_TO_ZERO'
  );

  // PineScript read-only parser + 15m/30m/1h/2h/4h regex fixes
  assert.equal(detectCanonicalTimeframeFromText('Hermes-RSI-BB-Squeeze-1H').canonical, '1h');
  assert.equal(detectCanonicalTimeframeFromText('Hermes-Momentum-2H').canonical, '2h');
  assert.equal(detectCanonicalTimeframeFromText('Hermes-Trend-4 hour').canonical, '4h');
  assert.equal(detectCanonicalTimeframeFromText('Legacy-1M').canonical, null);
  assert.equal(detectCanonicalTimeframeFromText('Legacy-1M').legacyUnsupported, '1m');
  assert.equal(normalizeCanonicalTimeframe('1 hour'), '1h');

  const samplePine = `//@version=5\nstrategy("Hermes RSI BB Squeeze", overlay=true)\nrsi = ta.rsi(close, 10)\n[basis, upper, lower] = ta.bb(close, 18, 2.2)\nemaFast = ta.ema(close, 8)\nemaSlow = ta.ema(close, 21)\nlongCond = rsi < 30 and close < lower\nshortCond = rsi > 70 and close > upper`;
  const pineArtifact = parsePineSourceReadOnly(samplePine, 'Hermes-RSI-BB-Squeeze-1H');
  assert.equal(pineArtifact.params.rsi_period, 10);
  assert.equal(pineArtifact.params.bb_period, 18);
  assert.equal(pineArtifact.params.bb_std, 2.2);
  assert.equal(pineArtifact.detectedCanonicalTimeframe, '1h');
  assert.equal(pineArtifact.pineSourceSha256, sha256Hex(Buffer.from(samplePine, 'utf8')));
});

// ============================================================================
// 5. Candle Cache WeakMap Authenticity, Gap 3 Cross-Symbol Cutoff,
//    Walk-Forward, Holdout Ledger Dual Uniqueness & CP-1..CP-5 Recovery
// ============================================================================

test('CandleCache enforces WeakMap producer authenticity, raw hash symbol-invariance, and Gap 3 cross-symbol cutoff', () => {
  const barMs = CANONICAL_TIMEFRAME_MS['15m'];
  const baseStart = 1_700_000_000_000;
  const btcBars = generateDeterministicBars({ count: 150, startOpenMs: baseStart, barDurationMs: barMs, basePrice: 68000, amplitude: 600 });
  const ethBars = generateDeterministicBars({ count: 150, startOpenMs: baseStart, barDurationMs: barMs, basePrice: 2050, amplitude: 25 });

  const bundleA = createTestFixtureCandleBundle({
    timeframe: '15m',
    series: [
      { symbol: 'BTC/USDT', candles: btcBars },
      { symbol: 'ETH/USDT', candles: ethBars },
    ],
  });
  assertTrustedCandleBundleAuthentic(bundleA);

  // Cloned / deserialized plain object MUST fail WeakMap producer authenticity
  const cloned = JSON.parse(JSON.stringify(bundleA));
  assert.throws(
    () => assertTrustedCandleBundleAuthentic(cloned),
    (err: any) => err?.code === 'HOLDOUT_BLOCKED_UNAUTHENTICATED_BUNDLE_PRODUCER'
  );

  // Relabelled & reordered bundle produces IDENTICAL rawHoldoutObservationHash
  const bundleRelabelled = createTestFixtureCandleBundle({
    timeframe: '15m',
    series: [
      { symbol: 'ALIAS_ETH', candles: ethBars },
      { symbol: 'ALIAS_BTC', candles: btcBars },
    ],
  });
  assert.equal(bundleA.rawObservationHash, bundleRelabelled.rawObservationHash);
  assert.equal(
    computeRawObservationHash(bundleA.seriesBySymbol),
    computeRawObservationHash(bundleRelabelled.seriesBySymbol)
  );

  // Gap 3: Multi-symbol cross-series leakage check (shifted ETH timestamps overlap BTC holdout)
  const shiftedEth = generateDeterministicBars({
    count: 150,
    startOpenMs: baseStart + 25 * barMs,
    barDurationMs: barMs,
    basePrice: 2050,
    amplitude: 25,
  });
  const leakyBundle = createTestFixtureCandleBundle({
    timeframe: '15m',
    series: [
      { symbol: 'BTC/USDT', candles: btcBars },
      { symbol: 'ETH/USDT', candles: shiftedEth },
    ],
  });
  assert.throws(
    () => splitWalkForwardAndHoldout(leakyBundle, 0.2),
    (err: any) => err?.code === 'HOLDOUT_BLOCKED_CROSS_SYMBOL_LEAKAGE'
  );
});

test('Walk-forward >=3 folds & >=30 OOS trades, holdout ledger 0-indexed dual uniqueness, and CP-4a/CP-4b orphan recovery', () => {
  const ledgerDir = makeTempDir('ledger');
  const head0 = initializeHoldoutLedger({ ledgerDir });
  assert.equal(head0.lastEntryIndex, 0);
  assert.equal(head0.entryCount, 1);

  const barMs = CANONICAL_TIMEFRAME_MS['15m'];
  const baseStart = 1_700_000_000_000;
  const btcBars = generateDeterministicBars({ count: 350, startOpenMs: baseStart, barDurationMs: barMs, basePrice: 68000, amplitude: 1200, phaseOffset: 0.2 });
  const ethBars = generateDeterministicBars({ count: 350, startOpenMs: baseStart, barDurationMs: barMs, basePrice: 2050, amplitude: 45, phaseOffset: 1.1 });
  const solBars = generateDeterministicBars({ count: 350, startOpenMs: baseStart, barDurationMs: barMs, basePrice: 85, amplitude: 2.5, phaseOffset: 2.3 });

  const bundle = createTestFixtureCandleBundle({
    timeframe: '15m',
    series: [
      { symbol: 'BTC/USDT', candles: btcBars },
      { symbol: 'ETH/USDT', candles: ethBars },
      { symbol: 'SOL/USDT', candles: solBars },
    ],
  });

  const fixtureCost = createTestFixtureCostConfig({
    makerFeeBps: 2,
    takerFeeBps: 4,
    spreadBpsBySymbol: { 'BTC/USDT': 2, 'ETH/USDT': 2.5, 'SOL/USDT': 3 },
    slippageBpsBySymbol: { 'BTC/USDT': 1, 'ETH/USDT': 1, 'SOL/USDT': 1.5 },
  });

  const wf = runChronologicalWalkForward({
    bundle,
    strategyParams: DEFAULT_PINE_PARAMS,
    latencyConfig: DEFAULT_LATENCY,
    costConfig: fixtureCost,
    foldsCount: 3,
    minOosTrades: 30,
    candidatesEvaluatedCount: 4,
  });
  assert.equal(wf.foldsCount, 3);
  assert.equal(wf.status, 'PASSED_SAMPLE_GATE');
  assert.ok(wf.totalOosTrades >= 30, `Expected >= 30 OOS trades, got ${wf.totalOosTrades}`);
  assert.ok(wf.wilson95Ci !== null);
  assert.ok(wf.bootstrapMeanBps95Ci !== null);
  assert.equal(wf.isTestFixtureResult, true);
  assert.equal(wf.productionEligible, false);

  // Execute first single-use holdout inspection
  const ho = executeFrozenHoldoutInspection({
    ledgerDir,
    bundle,
    strategyId: 1,
    strategyName: 'Hermes-RSI-BB-Squeeze-1H',
    strategyParams: DEFAULT_PINE_PARAMS,
    thresholds: { min_score: 6, min_win_probability: 0.65 },
    latencyConfig: DEFAULT_LATENCY,
    costConfig: fixtureCost,
  });
  assert.equal(ho.isTestFixtureResult, true);
  assert.equal(ho.productionEligible, false);
  assert.equal(ho.ledgerEntryIndex, 2); // E[0]=GENESIS, E[1]=RESERVED, E[2]=COMPLETED

  // Second attempt on relabelled bundle MUST be permanently blocked by L3-UNIQUE-DUAL!
  const relabelledBundle = createTestFixtureCandleBundle({
    timeframe: '15m',
    series: [
      { symbol: 'XBT/USD', candles: btcBars },
      { symbol: 'XET/USD', candles: ethBars },
      { symbol: 'XSO/USD', candles: solBars },
    ],
  });
  const relabelledCost = createTestFixtureCostConfig({
    makerFeeBps: 2,
    takerFeeBps: 4,
    spreadBpsBySymbol: { 'XBT/USD': 2, 'XET/USD': 2.5, 'XSO/USD': 3 },
    slippageBpsBySymbol: { 'XBT/USD': 1, 'XET/USD': 1, 'XSO/USD': 1.5 },
  });
  assert.throws(
    () =>
      executeFrozenHoldoutInspection({
        ledgerDir,
        bundle: relabelledBundle,
        strategyId: 1,
        strategyName: 'Relabelled-Attempt',
        strategyParams: DEFAULT_PINE_PARAMS,
        thresholds: { min_score: 6 },
        latencyConfig: DEFAULT_LATENCY,
        costConfig: relabelledCost,
      }),
    (err: any) => err?.code === 'HOLDOUT_REUSE_BLOCKED'
  );

  const afterReject = verifyHoldoutLedgerReadOnly(ledgerDir);
  assert.equal(afterReject.entryCount, 4); // E[0], E[1], E[2], E[3]=REUSE_ATTEMPT_REJECTED
  assert.equal(afterReject.entries[3].eventType, 'REUSE_ATTEMPT_REJECTED');

  // CP-4a orphan INSPECTION_RESERVED -> sealed cleanly as INSPECTION_ABANDONED
  assert.throws(
    () =>
      reserveHoldoutInspection({
        ledgerDir,
        reservationId: 'res-crash-cp4a',
        holdoutPartitionId: 'part-unique-cp4a',
        rawHoldoutObservationHash: 'raw-unique-cp4a',
        specFreezeHash: 'spec-cp4a',
        simulateCrashBeforeHeadRename: true,
      }),
    (err: any) => err?.code === 'SIMULATED_CRASH_BEFORE_HEAD_RENAME'
  );

  const readOnlyOrphanCheck = verifyHoldoutLedgerReadOnly(ledgerDir);
  assert.equal(readOnlyOrphanCheck.orphanEventFiles.length, 1);

  const rec = reconcileHoldoutLedgerOrphans({ ledgerDir });
  assert.equal(rec.crashPoint, 'CP-4a');
  assert.equal(rec.headAfter.lastEntryIndex, 5); // E[4]=RESERVED + E[5]=ABANDONED
  assert.equal(rec.headAfter.entryCount, 6);

  // Verify 7-condition CP-4b predicate directly
  const verifiedAfterCp4a = verifyHoldoutLedgerReadOnly(ledgerDir);
  const resEntry = verifiedAfterCp4a.entries[4];
  const abEntry = verifiedAfterCp4a.entries[5];
  assert.equal(
    isValidInterruptedReserveAbandonPair(resEntry, abEntry, afterReject.head),
    true
  );

  // Sanity check that finalize rejects non-open reservation
  assert.throws(
    () =>
      finalizeHoldoutInspection({
        ledgerDir,
        reservationId: 'not-open',
        outcome: 'INSPECTION_ABORTED',
        holdoutPartitionId: 'x',
        rawHoldoutObservationHash: 'y',
        specFreezeHash: 'z',
      }),
    (err: any) => err?.code === 'RESERVATION_NOT_ACTIVE'
  );
  // Sanity check ledgerEntryFilename padding
  assert.equal(ledgerEntryFilename(5), 'E_000005.event.json');
});

// ============================================================================
// 6. Gap 4: Read-Only Binance Spot Testnet Connectivity (Offline Transport Seam)
// ============================================================================

test('Gap 4: Read-only Binance Spot Testnet adapter enforces strict HTTPS allowlist, filters unclosed bars, and returns TrustedCandleBundle', async () => {
  // Reject non-allowlisted hosts, http:, and non-public/order endpoints
  assert.throws(
    () => validateBinanceTestnetUrl('http://testnet.binance.vision/api/v3/ping'),
    (e: any) => e?.code === 'TESTNET_HTTPS_REQUIRED'
  );
  assert.throws(
    () => validateBinanceTestnetUrl('https://api.binance.com/api/v3/ping'),
    (e: any) => e?.code === 'TESTNET_HOST_NOT_ALLOWLISTED'
  );
  assert.throws(
    () => validateBinanceTestnetUrl('https://testnet.binance.vision/api/v3/order'),
    (e: any) => e?.code === 'TESTNET_ENDPOINT_NOT_ALLOWLISTED'
  );

  const barMs = CANONICAL_TIMEFRAME_MS['15m'];
  const serverNow = 1_700_000_000_000 + 60 * barMs + 5_000;
  const rawKlines = Array.from({ length: 61 }, (_, i) => {
    const openMs = 1_700_000_000_000 + i * barMs;
    const closeMs = openMs + barMs - 1;
    const price = 68000 + i * 10;
    return [
      openMs,
      String(price),
      String(price + 20),
      String(price - 20),
      String(price + 5),
      '12.5',
      closeMs,
    ];
  });

  const adapter = new BinanceSpotTestnetReadOnlyAdapter({
    nowMs: () => serverNow - 120,
    transport: async (url) => {
      if (url.includes('/api/v3/ping')) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (url.includes('/api/v3/time')) {
        return { ok: true, status: 200, json: async () => ({ serverTime: serverNow }) };
      }
      if (url.includes('/api/v3/ticker/bookTicker')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            symbol: 'BTCUSDT',
            bidPrice: '68499.00',
            bidQty: '1.5',
            askPrice: '68501.00',
            askQty: '2.0',
          }),
        };
      }
      if (url.includes('/api/v3/klines')) {
        return { ok: true, status: 200, json: async () => rawKlines };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });

  const report = await adapter.probeConnectivity(['BTC/USDT']);
  assert.equal(report.readOnlyMode, true);
  assert.equal(report.orderExecutionCapable, false);
  assert.equal(report.reachable, true);
  assert.equal(report.clockSkewMs, 120);
  assert.equal(report.bookTickers.length, 1);
  assert.ok(report.bookTickers[0].spreadBps > 0 && report.bookTickers[0].spreadBps < 1);

  const trustedBundle = await adapter.fetchTrustedCandleBundle({
    symbols: ['BTC/USDT'],
    timeframe: '15m',
    limit: 61,
  });
  // Bar #60 (index 60) is still open relative to serverNow -> filtered out, leaving 60 strictly closed bars!
  assert.equal(trustedBundle.seriesBySymbol['BTC/USDT'].length, 60);
  assert.equal(trustedBundle.isTestFixtureBundle, false);
  assertTrustedCandleBundleAuthentic(trustedBundle);
});

test('Read-only Binance Spot Live production adapter (api.binance.com) enforces strict allowlist, mirror failover, and returns TrustedCandleBundle', async () => {
  assert.throws(
    () => validateBinanceLiveUrl('http://api.binance.com/api/v3/ping'),
    (e: any) => e?.code === 'BINANCE_LIVE_HTTPS_REQUIRED'
  );
  assert.throws(
    () => validateBinanceLiveUrl('https://testnet.binance.vision/api/v3/ping'),
    (e: any) => e?.code === 'BINANCE_LIVE_HOST_NOT_ALLOWLISTED'
  );
  assert.throws(
    () => validateBinanceLiveUrl('https://api.binance.com/api/v3/order'),
    (e: any) => e?.code === 'BINANCE_LIVE_ENDPOINT_NOT_ALLOWLISTED'
  );
  assert.throws(
    () => validateBinanceLiveUrl('https://api.binance.com/api/v3/account'),
    (e: any) => e?.code === 'BINANCE_LIVE_ENDPOINT_NOT_ALLOWLISTED'
  );

  const barMs = CANONICAL_TIMEFRAME_MS['15m'];
  const serverNow = 1_700_000_000_000 + 60 * barMs + 5_000;
  const rawKlines = Array.from({ length: 61 }, (_, i) => {
    const openMs = 1_700_000_000_000 + i * barMs;
    const closeMs = openMs + barMs - 1;
    const price = 71000 + i * 15;
    return [
      openMs,
      String(price),
      String(price + 25),
      String(price - 25),
      String(price + 8),
      '22.5',
      closeMs,
      '1600000',
    ];
  });

  // Simulate primary api.binance.com returning HTTP 451 -> transparent failover to official public mirror data-api.binance.vision
  const liveAdapter = new BinanceSpotLiveReadOnlyAdapter({
    nowMs: () => serverNow - 80,
    transport: async (url) => {
      if (url.startsWith('https://api.binance.com/')) {
        return { ok: false, status: 451, json: async () => ({ code: 0, msg: 'Service unavailable from restricted location' }) };
      }
      if (url.includes('/api/v3/ping')) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (url.includes('/api/v3/time')) {
        return { ok: true, status: 200, json: async () => ({ serverTime: serverNow }) };
      }
      if (url.includes('/api/v3/ticker/bookTicker')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            symbol: 'BTCUSDT',
            bidPrice: '71499.50',
            bidQty: '3.2',
            askPrice: '71500.50',
            askQty: '2.8',
          }),
        };
      }
      if (url.includes('/api/v3/ticker/24hr')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            symbol: 'BTCUSDT',
            lastPrice: '71500.00',
            bidPrice: '71499.50',
            askPrice: '71500.50',
            highPrice: '72100.00',
            lowPrice: '70200.00',
            quoteVolume: '1450000000',
            priceChangePercent: '1.85',
            closeTime: serverNow,
          }),
        };
      }
      if (url.includes('/api/v3/klines')) {
        return { ok: true, status: 200, json: async () => rawKlines };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });

  const ticker24 = await liveAdapter.getTicker24hr('BTC/USDT');
  assert.equal(ticker24.lastPrice, 71500);
  assert.equal(ticker24.endpointHost, 'data-api.binance.vision');

  const liveReport = await liveAdapter.probeConnectivity(['BTC/USDT']);
  assert.equal(liveReport.adapter, 'BINANCE_SPOT_LIVE_READ_ONLY');
  assert.equal(liveReport.readOnlyMode, true);
  assert.equal(liveReport.orderExecutionCapable, false);
  assert.equal(liveReport.reachable, true);
  assert.equal(liveReport.endpointHost, 'data-api.binance.vision');

  const liveKlines = await liveAdapter.getLiveKlines('BTC/USDT', '15m', 61);
  assert.equal(liveKlines.bars.length, 61);

  const liveBundle = await liveAdapter.fetchTrustedCandleBundle({
    symbols: ['BTC/USDT'],
    timeframe: '15m',
    limit: 61,
  });
  assert.equal(liveBundle.exchange, 'binance_spot_live');
  assert.equal(liveBundle.seriesBySymbol['BTC/USDT'].length, 60);
  assert.equal(liveBundle.isTestFixtureBundle, false);
  assertTrustedCandleBundleAuthentic(liveBundle);

  // Unified mode selector creates the matching adapter
  assert.ok(createBinanceReadOnlyMarketAdapter({ mode: 'live' }) instanceof BinanceSpotLiveReadOnlyAdapter);
  assert.ok(createBinanceReadOnlyMarketAdapter({ mode: 'testnet' }) instanceof BinanceSpotTestnetReadOnlyAdapter);
});

// ============================================================================
// 7. Hybrid Intelligence: Deterministic Authority + Optional Gemini Advisory
// ============================================================================

test('Hybrid Intelligence computes immutable deterministic verdict first and keeps AI strictly advisory', async () => {
  const posture = buildSecurityPostureReport();

  // Case A: Offline mode -> explicit AI_ADVISORY_DISABLED_OFFLINE, never fake LLM prose
  const offlineReport = await generateHybridIntelligenceReport({
    securityPosture: posture,
    costConfigSource: 'UNCONFIGURED_BLOCKED',
    enableRemoteAdvisory: false,
  });
  assert.equal(offlineReport.deterministicVerdict.overallStatus, 'BLOCKED_FOR_PRODUCTION');
  assert.equal(offlineReport.deterministicVerdict.productionEligible, false);
  assert.ok(
    offlineReport.deterministicVerdict.deterministicRiskFlags.includes(
      'EXECUTION_COSTS_UNCONFIGURED_BLOCKED'
    )
  );
  assert.equal(offlineReport.advisoryStatus, 'AI_ADVISORY_DISABLED_OFFLINE');
  assert.equal(offlineReport.advisory, null);

  // Case B: Attached advisory transport cannot alter immutable deterministicVerdict or productionEligible
  const attachedReport = await generateHybridIntelligenceReport({
    securityPosture: posture,
    costConfigSource: 'TEST_FIXTURE_ONLY',
    enableRemoteAdvisory: true,
    advisoryTransport: {
      generateStructuredAdvisory: async () => ({
        modelUsed: 'gemini-4-hydrogen',
        parsed: {
          executiveSummary: 'Fixture validation complete; production remains blocked pending verified costs and security.',
          regimeRiskObservations: ['Volatility spread telemetry healthy on Testnet probe.'],
          recommendedOperatorChecks: ['Verify real exchange fee schedule before unlocking production.'],
        },
      }),
    },
  });
  assert.equal(attachedReport.advisoryStatus, 'AI_ADVISORY_ATTACHED');
  assert.equal(attachedReport.advisory?.modelUsed, 'gemini-4-hydrogen');
  assert.equal(
    attachedReport.advisory?.advisoryOnlyDisclaimer,
    'ADVISORY_ONLY_CANNOT_OVERRIDE_DETERMINISTIC_GATES'
  );
  assert.equal(attachedReport.deterministicVerdict.productionEligible, false);
  assert.equal(
    attachedReport.deterministicVerdict.verdictHash,
    buildDeterministicQuantVerdict({
      securityPosture: posture,
      costConfigSource: 'TEST_FIXTURE_ONLY',
    }).verdictHash
  );
});

// ============================================================================
// 8. Gap 1 Live Server Verification (Zero Synthetic Fallbacks + db_state.json Untouched)
// ============================================================================

test('Gap 1: Live server.ts removes hardcoded fallbackPrice, F&G random walk, random brain-sync winRate, synthetic 5m ticks, and coin-flip/sine-wave fallbacks', () => {
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  assert.equal(serverSrc.includes('fallbackPrice:'), false, 'Hardcoded fallbackPrice must be removed');
  assert.equal(serverSrc.includes("'Reference Fallback'"), false, 'Reference Fallback must be removed');
  assert.equal(serverSrc.includes('Hermes Risk Matrix (Fallback)'), false, 'F&G random-walk fallback must be removed');
  assert.equal(serverSrc.includes('0.68 + (Math.random() * 0.12)'), false, 'Random brain-sync winRate must be removed');
  assert.equal(serverSrc.includes('drift + (Math.random() - 0.5) * 1.1'), false, 'Synthetic 5m ATR walk must be removed');
  assert.equal(serverSrc.includes('Math.sin(idx * 0.45)'), false, 'Synthetic sine-wave candle fallback must be removed');
  assert.equal(serverSrc.includes("source: 'Offline Fallback'"), false, 'Synthetic /api/klines Offline Fallback must be removed');
  assert.equal(serverSrc.includes('win = Math.random() < 0.5'), false, '50/50 coin-flip settlement must be removed');
  assert.equal(serverSrc.includes('assertHttpServerStartupAllowed'), true, 'HTTP startup gate must be wired in server.ts');
  assert.equal(serverSrc.includes('binanceLiveAdapter'), true, 'Read-only live Binance adapter must be wired in server.ts');
  assert.equal(serverSrc.includes('/api/market-feeds/binance'), true, 'Read-only Binance market feeds route must be wired in server.ts');
  assert.equal(serverSrc.includes('SYNTHETIC_FIVE_MINUTE_WALK_QUARANTINED'), true);

  // Verify signalEvaluator refuses unconfigured cost config
  const bars = generateDeterministicBars({
    count: 60,
    startOpenMs: 1_700_000_000_000,
    barDurationMs: CANONICAL_TIMEFRAME_MS['15m'],
    basePrice: 100,
    amplitude: 5,
  });
  assert.throws(
    () =>
      evaluateStrategyOnSeries({
        symbol: 'BTC/USDT',
        bars,
        strategyParams: DEFAULT_PINE_PARAMS,
        latencyConfig: DEFAULT_LATENCY,
        costConfig: createDefaultBlockedCostConfig(),
      }),
    (err: any) => err?.code === 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED'
  );
});
