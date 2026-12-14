import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CANONICAL_TIMEFRAME_MS,
  ClosedOhlcvBar,
  createTestFixtureCandleBundle,
} from '../src/engine/candleCache.js';
import {
  createDefaultBlockedCostConfig,
  createTestFixtureCostConfig,
} from '../src/engine/costModel.js';
import {
  ExactDecimalLedger,
  computeBpsChargeMinor,
  decimalFromNumber,
  decimalFromString,
  decimalToString,
} from '../src/engine/decimalLedger.js';
import {
  evaluateCandidatePromotionEligibility,
  runIsolatedEvolutionLabBatch,
} from '../src/engine/evolutionLab.js';
import {
  computeDeflatedSharpeRatio,
  computeLedoitWolfShrinkage,
  computeLoAutocorrelationAdjustedSharpe,
} from '../src/engine/quantAnalytics.js';
import {
  buildSecurityPostureReport,
  getActiveStage3SecurityControls,
} from '../src/engine/runtimeGuard.js';
import { parseServerEnv } from '../src/server/env.js';
import { ServerLifecycleManager } from '../src/server/lifecycle.js';
import {
  detectMarketSessionDynamic,
  evaluateGlobalMarketClocks,
} from '../src/server/marketSession.js';
import {
  HermesAuthService,
  isPrivateOrReservedIp,
  isValidElevenLabsVoiceId,
  redactSecrets,
  validateOutboundMarketUrl,
  withNamedLock,
} from '../src/server/security.js';
import { HermesSqliteStore } from '../src/server/sqliteStore.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeDeterministicBars(count: number, basePrice: number, amp: number, phase = 0): ClosedOhlcvBar[] {
  const barMs = CANONICAL_TIMEFRAME_MS['15m'];
  const start = 1_700_000_000_000;
  const bars: ClosedOhlcvBar[] = [];
  let prev = basePrice;
  for (let i = 0; i < count; i++) {
    const openTimeMs = start + i * barMs;
    const closeTimeMs = openTimeMs + barMs;
    const angle = i * 0.52 + phase;
    const close = Number((basePrice + Math.sin(angle) * amp + Math.cos(angle * 0.31) * amp * 0.4).toFixed(4));
    const open = prev;
    const high = Number((Math.max(open, close) + amp * 0.15).toFixed(4));
    const low = Number(Math.max(0.01, Math.min(open, close) - amp * 0.15).toFixed(4));
    bars.push({ openTimeMs, closeTimeMs, open, high, low, close, volume: 1200 + (i % 9) * 110 });
    prev = close;
  }
  return bars;
}

// ============================================================================
// 1. Exact BigInt Decimal Ledger Property Test (Zero IEEE-754 Float Drift)
// ============================================================================

test('ExactDecimalLedger preserves exact BigInt conservation across 1,500 randomized fills and fees', () => {
  assert.equal(decimalToString(decimalFromString('0.10', 8) + decimalFromString('0.20', 8), 8), '0.30000000');
  assert.equal(computeBpsChargeMinor(decimalFromString('10000.00', 8), 2.5), decimalFromString('2.50000000', 8));

  const rand = mulberry32(424242);
  const ledger = new ExactDecimalLedger('100000.00', 8);

  for (let i = 0; i < 1500; i++) {
    const notional = decimalFromNumber(100 + rand() * 5000, 8);
    const gross = decimalFromNumber((rand() - 0.48) * 120, 8);
    ledger.recordFill({
      refId: `fill_${i}`,
      asset: i % 3 === 0 ? 'BTC/USDT' : i % 3 === 1 ? 'ETH/USDT' : 'SOL/USDT',
      notionalMinor: notional,
      grossPnlMinor: gross,
      feeBps: Number((1 + rand() * 5).toFixed(2)),
      spreadBps: Number((0.5 + rand() * 3).toFixed(2)),
      slippageBps: Number((0.2 + rand() * 2).toFixed(2)),
    });
  }

  const report = ledger.verifyConservation();
  assert.equal(report.conserved, true);
  assert.equal(report.entryCount, 1500);
  assert.equal(report.discrepancyMinor, '0');
  assert.equal(report.endingBalance, report.expectedEndingBalance);
});

// ============================================================================
// 2. Quantitative & Risk Analytics (DSR Monotonicity, Lo 2002 Sharpe, Ledoit-Wolf PSD)
// ============================================================================

test('Deflated Sharpe Ratio (DSR) is monotonically non-increasing as distinct trial count N increases', () => {
  const rand = mulberry32(1337);
  const returns = Array.from({ length: 120 }, () => 0.003 + (rand() - 0.5) * 0.02);

  const dsr1 = computeDeflatedSharpeRatio({ returns, trialCountN: 1 });
  const dsr10 = computeDeflatedSharpeRatio({ returns, trialCountN: 10 });
  const dsr100 = computeDeflatedSharpeRatio({ returns, trialCountN: 100 });
  const dsr1000 = computeDeflatedSharpeRatio({ returns, trialCountN: 1000 });

  assert.ok(dsr1.deflatedSharpeProbability >= dsr10.deflatedSharpeProbability);
  assert.ok(dsr10.deflatedSharpeProbability >= dsr100.deflatedSharpeProbability);
  assert.ok(dsr100.deflatedSharpeProbability >= dsr1000.deflatedSharpeProbability);
  assert.ok(dsr1000.expectedMaxSharpeNull > dsr10.expectedMaxSharpeNull);
});

test('Andrew Lo (2002) autocorrelation-adjusted Sharpe deflates positively autocorrelated return streams', () => {
  // Construct strongly AR(1) positively autocorrelated series (rho ~ 0.75)
  const rand = mulberry32(9001);
  const arReturns: number[] = [];
  let prev = 0.005;
  for (let i = 0; i < 120; i++) {
    prev = 0.002 + 0.75 * prev + (rand() - 0.5) * 0.01;
    arReturns.push(prev);
  }

  const loRes = computeLoAutocorrelationAdjustedSharpe({
    returns: arReturns,
    periodsPerYearQ: 12,
  });

  assert.ok(loRes.lag1Autocorrelation > 0.4, `Expected positive lag-1 autocorrelation, got ${loRes.lag1Autocorrelation}`);
  assert.ok(
    loRes.loAdjustedAnnualizedSharpe < loRes.standardAnnualizedSharpe,
    'Lo-adjusted Sharpe must be strictly smaller than naive sqrt(q) Sharpe under positive autocorrelation'
  );
  assert.ok(loRes.overstatementRatio > 1.2);
});

test('Ledoit-Wolf shrinkage guarantees symmetry, delta in [0,1], and positive semi-definiteness across 40 randomized return matrices', () => {
  const rand = mulberry32(77777);

  for (let trial = 0; trial < 40; trial++) {
    const p = 3 + (trial % 6); // 3..8 strategies
    const T = 10 + (trial % 25); // deliberately includes small-T noisy regimes
    const series = Array.from({ length: p }, () =>
      Array.from({ length: T }, () => (rand() - 0.5) * 0.05)
    );

    const lw = computeLedoitWolfShrinkage(series);
    assert.ok(
      lw.shrinkageIntensityDelta >= 0 && lw.shrinkageIntensityDelta <= 1,
      `delta out of bounds: ${lw.shrinkageIntensityDelta}`
    );
    assert.equal(lw.isPositiveSemiDefinite, true, `minEigenvalue=${lw.minEigenvalue}`);
    assert.ok(lw.minEigenvalue >= -1e-9);

    for (let i = 0; i < p; i++) {
      assert.equal(lw.shrunkCorrelation[i]![i], 1);
      for (let j = i + 1; j < p; j++) {
        assert.equal(lw.shrunkCovariance[i]![j], lw.shrunkCovariance[j]![i]);
        assert.ok(Math.abs(lw.shrunkCorrelation[i]![j]!) <= 1);
      }
    }
  }
});

// ============================================================================
// 3. SQLite WAL Store + VACUUM INTO Hot Backup + Integrity Check
// ============================================================================

test('HermesSqliteStore runs in WAL mode, persists trial count N & exact ledger rows, and verifies VACUUM INTO hot backups', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-sqlite-test-'));
  const dbPath = path.join(tmpDir, 'hermes.sqlite');
  const backupPath = path.join(tmpDir, 'backup.sqlite');

  const store = new HermesSqliteStore({ dbPath, checkpointIntervalMs: 0 });
  try {
    assert.equal(store.getJournalMode().toLowerCase(), 'wal');

    store.saveAppStateJson(JSON.stringify({ strategies: [{ id: 1, name: 'Champion' }] }));
    assert.ok(store.loadAppStateJson()?.includes('Champion'));

    assert.equal(store.getTrialCount('global'), 0);
    assert.equal(store.incrementTrialCount(4, 'Strat-A'), 4);
    assert.equal(store.incrementTrialCount(3, 'Strat-B'), 7);
    assert.equal(store.getTrialCount('global'), 7);

    store.appendExactLedgerEntry({
      refId: 'sig_1',
      asset: 'BTC/USDT',
      scaleDigits: 8,
      notionalMinor: 100_000_000_000n,
      grossPnlMinor: 850_000_000n,
      feeMinor: 40_000_000n,
      spreadMinor: 15_000_000n,
      slippageMinor: 10_000_000n,
      netPnlMinor: 785_000_000n,
      balanceAfterMinor: 1_000_785_000_000n,
    });
    assert.equal(store.listExactLedgerEntries(10).length, 1);

    const backup = store.createHotBackup(backupPath);
    assert.equal(backup.integrityOk, true);
    assert.equal(fs.existsSync(backupPath), true);

    const health = store.getHealthSnapshot();
    assert.equal(health.ok, true);
    assert.equal(health.trialCountN, 7);
    assert.equal(health.ledgerEntryCount, 1);
  } finally {
    store.close();
  }
});

// ============================================================================
// 4. Stage 3 OWASP API Security Controls
// ============================================================================

test('Stage 3 security blocks SSRF/private IPs, validates voice IDs, redacts secrets, enforces Bearer auth, and serializes named locks', async () => {
  // SSRF & private IP protection
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
  assert.equal(isPrivateOrReservedIp('localhost'), true);
  assert.equal(isPrivateOrReservedIp('api.binance.com'), false);

  assert.throws(() => validateOutboundMarketUrl('http://169.254.169.254/latest/meta-data/'));
  assert.throws(() => validateOutboundMarketUrl('https://127.0.0.1/api/v3/ping'));
  assert.throws(() => validateOutboundMarketUrl('https://evil.example.com/api'));
  assert.equal(
    validateOutboundMarketUrl('https://api.binance.com/api/v3/ping').hostname,
    'api.binance.com'
  );

  // Voice ID validation
  assert.equal(isValidElevenLabsVoiceId('EXAVITQu4vr4xnSDxMaL'), true);
  assert.equal(isValidElevenLabsVoiceId('../../etc/passwd'), false);
  assert.equal(isValidElevenLabsVoiceId('short'), false);

  // Secret redaction
  const redacted = redactSecrets('Failed with AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234 and sk_live_abcdef1234567890');
  assert.equal(redacted.includes('AIzaSy'), false);
  assert.equal(redacted.includes('sk_live_'), false);

  // First-run scrypt claim & Bearer session auth
  const memStore = new HermesSqliteStore({ dbPath: ':memory:' });
  try {
    const auth = new HermesAuthService({ store: memStore, envToken: '' });
    assert.equal(auth.getAuthStatus().claimAvailable, true);
    assert.equal(auth.verifyBearerToken(undefined), false);

    const session = auth.claimFirstRunAdmin('SuperStrongQuantPasscode2026!');
    assert.equal(auth.verifyBearerToken(`Bearer ${session.token}`), true);
    assert.equal(auth.verifyBearerToken('Bearer invalid.token'), false);
    assert.throws(() => auth.claimFirstRunAdmin('AnotherStrongPasscode2026!'), (e: any) => e?.code === 'ADMIN_ALREADY_CLAIMED');
    assert.ok(auth.loginWithPasscode('SuperStrongQuantPasscode2026!') !== null);
    assert.equal(auth.loginWithPasscode('wrong-passcode'), null);
  } finally {
    memStore.close();
  }

  // Concurrency mutex serialization
  const events: string[] = [];
  await Promise.all([
    withNamedLock('test_mutex', async () => {
      events.push('start1');
      await new Promise((r) => setTimeout(r, 25));
      events.push('end1');
    }),
    withNamedLock('test_mutex', async () => {
      events.push('start2');
      events.push('end2');
    }),
  ]);
  assert.deepEqual(events, ['start1', 'end1', 'start2', 'end2']);

  // Env validation
  const env = parseServerEnv({ PORT: '3000', HERMES_BINANCE_MARKET_MODE: 'live' });
  assert.equal(env.PORT, 3000);
  assert.equal(env.HERMES_BINANCE_MARKET_MODE, 'live');

  // Verify socks-proxy-agent removed from server.ts
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
  assert.equal(serverSrc.includes('SocksProxyAgent'), false);
});

// ============================================================================
// 5. Dynamic IANA Timezone & Holiday Clock (including Post-Nov-2024 TSE 15:30 JST)
// ============================================================================

test('Dynamic market clock handles IANA DST transitions, holidays, and post-Nov-2024 TSE 15:30 JST hours', () => {
  // 2026-06-10 03:00 UTC = 12:00 JST -> TSE midday break (11:30-12:30 JST)
  const tseBreak = evaluateGlobalMarketClocks(new Date('2026-06-10T03:00:00Z'));
  assert.equal(tseBreak.tokyoTse.isOpen, false);
  assert.ok(tseBreak.tokyoTse.subSession.includes('TSE_MIDDAY_BREAK'));

  // 2026-06-10 06:27 UTC = 15:27 JST -> TSE closing auction (15:25-15:30 JST)
  const tseAuction = evaluateGlobalMarketClocks(new Date('2026-06-10T06:27:00Z'));
  assert.equal(tseAuction.tokyoTse.isOpen, true);
  assert.ok(tseAuction.tokyoTse.subSession.includes('TSE_CLOSING_AUCTION'));

  // 2026-06-10 06:35 UTC = 15:35 JST -> TSE closed after 15:30 JST
  const tseClosed = evaluateGlobalMarketClocks(new Date('2026-06-10T06:35:00Z'));
  assert.equal(tseClosed.tokyoTse.isOpen, false);

  // 2026-01-01 -> Global New Year holiday
  const holidaySession = detectMarketSessionDynamic(new Date('2026-01-01T14:00:00Z'));
  assert.equal(holidaySession.session_type, 'Low Liquidity / Holiday Session');
  assert.equal(holidaySession.regional_clocks.tokyoTse.isHoliday, true);
  assert.equal(holidaySession.regional_clocks.londonLse.isHoliday, true);
  assert.equal(holidaySession.regional_clocks.newYorkNyse.isHoliday, true);

  // Summer DST London-NY overlap: 2026-07-15 14:00 UTC = 15:00 BST (open) & 10:00 EDT (open)
  const summerOverlap = detectMarketSessionDynamic(new Date('2026-07-15T14:00:00Z'));
  assert.equal(summerOverlap.session_type, 'London–New York Overlap');
});

// ============================================================================
// 6. Stage 4B Evolution Lab End-to-End (Isolated SQLite WAL + Fail-Closed Promotion)
// ============================================================================

test('Stage 4B Evolution Lab evaluates isolated candidates, increments persisted trial N, and blocks promotion on unverified fixture costs', async () => {
  const memStore = new HermesSqliteStore({ dbPath: ':memory:' });
  try {
    const bundle = createTestFixtureCandleBundle({
      timeframe: '15m',
      series: [
        { symbol: 'BTC/USDT', candles: makeDeterministicBars(300, 68000, 900, 0) },
        { symbol: 'ETH/USDT', candles: makeDeterministicBars(300, 2600, 75, 1.1) },
        { symbol: 'SOL/USDT', candles: makeDeterministicBars(300, 145, 7, 2.2) },
      ],
    });
    const fixtureCost = createTestFixtureCostConfig({
      makerFeeBps: 2,
      takerFeeBps: 4,
      spreadBpsBySymbol: { 'BTC/USDT': 1.5, 'ETH/USDT': 2, 'SOL/USDT': 2.5 },
      slippageBpsBySymbol: { 'BTC/USDT': 1, 'ETH/USDT': 1, 'SOL/USDT': 1.5 },
    });
    const posture = buildSecurityPostureReport(getActiveStage3SecurityControls());

    // Blocked cost config must still refuse evaluation
    await assert.rejects(
      () =>
        runIsolatedEvolutionLabBatch({
          store: memStore,
          parent: { id: 1, name: 'Hermes-RSI-BB-Squeeze-1H', timeframe: '15m', params: {} },
          bundle,
          costConfig: createDefaultBlockedCostConfig(),
          securityPosture: posture,
          candidateCount: 2,
        }),
      (err: any) => err?.code === 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED'
    );

    const run = await runIsolatedEvolutionLabBatch({
      store: memStore,
      parent: {
        id: 1,
        name: 'Hermes-RSI-BB-Squeeze-1H',
        timeframe: '15m',
        params: { rsi_period: 10, rsi_oversold: 42, rsi_overbought: 58, bb_period: 16, bb_std: 1.2 },
      },
      bundle,
      costConfig: fixtureCost,
      securityPosture: posture,
      candidateCount: 3,
      seed: 20261210,
      enableRemoteAdvisory: false,
    });

    assert.equal(run.trialCountBefore, 0);
    assert.equal(run.trialCountAfter, 3);
    assert.equal(run.candidates.length, 3);
    assert.equal(memStore.getTrialCount('global'), 3);
    assert.equal(memStore.listLabCandidates(10).length, 3);

    for (const c of run.candidates) {
      assert.equal(c.ledgerConserved, true);
      assert.equal(c.productionEligible, false);
    }

    // Fail-closed promotion check must block fixture candidates
    const storedBest = memStore.getLabCandidateById(run.bestCandidateId!);
    assert.ok(storedBest);
    const decision = evaluateCandidatePromotionEligibility({
      candidate: storedBest,
      securityPosture: posture,
    });
    assert.equal(decision.allowed, false);
    assert.ok(decision.unmetGates.includes('EXECUTION_COSTS_NOT_PRODUCTION_VERIFIED'));
  } finally {
    memStore.close();
  }
});

// ============================================================================
// 7. Hygiene, PWA Hardening & Lifecycle Resilience Verification
// ============================================================================

test('Hygiene cleanups, PWA sw.js/preloadError hardening, and ServerLifecycleManager drain work cleanly', async () => {
  assert.equal(
    fs.existsSync(path.resolve('public/assets/aistudio/Paste_November_22__2026_-_10_43PM_6968962c')),
    false,
    'Leaked scratch file inside public/assets/aistudio must be deleted'
  );
  assert.equal(
    fs.existsSync(path.resolve('db_state.manual-pre-stage3.2026-11-25T19-27-15-889Z.backup.json')),
    false,
    'Obsolete manual pre-stage3 backup must be deleted'
  );

  const swSrc = fs.readFileSync(path.resolve('public/sw.js'), 'utf8');
  assert.ok(swSrc.includes("startsWith('/api/')"));
  assert.ok(swSrc.includes("cache: 'no-store'"));

  const mainSrc = fs.readFileSync(path.resolve('src/main.tsx'), 'utf8');
  assert.ok(mainSrc.includes('vite:preloadError'));

  let shutdownHookRan = false;
  const lifecycle = new ServerLifecycleManager({
    drainDelayMs: 0,
    hardExitTimeoutMs: 2000,
    onShutdown: () => {
      shutdownHookRan = true;
    },
  });
  lifecycle.registerInterval(() => {}, 60_000);
  assert.equal(lifecycle.isShuttingDown(), false);
  await lifecycle.shutdown('TEST_SIGTERM');
  assert.equal(lifecycle.isShuttingDown(), true);
  assert.equal(shutdownHookRan, true);
});
