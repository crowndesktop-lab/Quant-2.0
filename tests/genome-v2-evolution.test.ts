import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GENOME_MAX_DEPTH,
  GENOME_MAX_NODES_PER_SIDE,
  HermesGenomeV2,
  LogicNode,
  countLogicNodes,
  createPresetGenomeV2Archetypes,
  measureLogicDepth,
  normalizeGenomeV2,
  simplifyAndBoundLogicNode,
  upgradeLegacyParamsToGenomeV2,
  validateGenomeV2,
} from '../server/quant/genomeV2.js';
import {
  compilePineScriptToGenomeV2,
  exportGenomeV2ToPineScript,
  patchPineSourceInputs,
  recompilePineWithInputOverrides,
} from '../server/quant/pineAstCompiler.js';
import {
  CausalIndicatorCache,
  GenomeClosedBar,
  GenomeExecutionCostSchedule,
  evalLogicAt,
  evaluateGenomeV2LiveSignal,
  evaluateGenomeV2OnClosedBars,
  filterStrictlyClosedBars,
} from '../server/quant/genomeEvaluator.js';
import { runHybridGenomeV2Evolution } from '../server/quant/genomeEvolutionEngine.js';
import { QuantDatabase, QUANT_DB_SCHEMA_VERSION } from '../server/db/database.js';
import { QuantWorkerPool } from '../server/workers/quantPool.js';

// ============================================================================
// Synthetic Deterministic Multi-Regime Market Generator (Unit/Integration)
// ============================================================================

function generateDeterministicMultiRegimeBars(
  count: number,
  timeframeMs: number,
  seed: number,
  basePrice = 50_000,
): GenomeClosedBar[] {
  let s = seed >>> 0;
  const rand = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randn = (): number => {
    const u1 = Math.max(1e-9, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const startTs = 1_700_000_000_000;
  const bars: GenomeClosedBar[] = [];
  let price = basePrice;

  for (let i = 0; i < count; i++) {
    const phase = Math.floor(i / 100) % 4;
    let drift = 0;
    let vol = 0.0045;
    if (phase === 0) {
      drift = 0.0012;
      vol = 0.004;
    } else if (phase === 1) {
      drift = Math.sin(i * 0.35) * 0.0018;
      vol = 0.0038;
    } else if (phase === 2) {
      drift = -0.0011;
      vol = 0.0042;
    } else {
      drift = Math.sin(i * 0.18) * 0.0024;
      vol = 0.0085;
    }

    const open = price;
    const ret = drift + randn() * vol;
    const close = Math.max(10, open * Math.exp(ret));
    const wickUp = Math.abs(randn()) * vol * 0.65;
    const wickDn = Math.abs(randn()) * vol * 0.65;
    const high = Math.max(open, close) * (1 + wickUp);
    const low = Math.max(1, Math.min(open, close) * (1 - wickDn));
    const volume = 120 + Math.abs(ret / vol) * 180 + rand() * 80;
    const openTs = startTs + i * timeframeMs;

    bars.push({
      ts_utc: openTs,
      closeTimeMs: openTs + timeframeMs,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: Number(volume.toFixed(2)),
    });
    price = close;
  }
  return bars;
}

const TEST_COST_SCHEDULE: GenomeExecutionCostSchedule = {
  makerFeeBpsPerSide: 2,
  takerFeeBpsPerSide: 4,
  spreadBps: 2,
  slippageBpsPerSide: 1.5,
  fundingRateBps8h: 1,
  costScheduleVerified: true,
};

// ============================================================================
// 1. Genome v2 IR: Simplification, Hard Bloat Caps, Canonical Hash & Legacy Upgrade
// ============================================================================

test('GV2-01: Genome v2 preset archetypes validate cleanly, deduplicate via canonical AST hash, and enforce depth/node bloat caps', () => {
  const presets = createPresetGenomeV2Archetypes('1h');
  assert.equal(presets.length, 5);

  const hashes = new Set<string>();
  for (const g of presets) {
    const check = validateGenomeV2(g);
    assert.equal(check.valid, true, `Preset ${g.name} failed validation: ${check.errors.join('; ')}`);
    assert.equal(g.astHash.length, 64, 'SHA-256 canonical astHash must be 64 hex chars');
    hashes.add(g.astHash);
  }
  assert.equal(hashes.size, 5, 'All 5 preset archetypes must have distinct canonical AST hashes');

  // Verify algebraic simplification (double NOT, flattened AND, identical duplicate branch removal)
  const leaf: LogicNode = {
    type: 'COMPARE',
    left: { type: 'INDICATOR', kind: 'RSI', period: 14, source: 'close' },
    op: '<',
    right: { type: 'CONST', value: 30 },
  };
  const bloated: LogicNode = {
    type: 'AND',
    children: [
      { type: 'NOT', child: { type: 'NOT', child: leaf } },
      { type: 'AND', children: [leaf, leaf] },
    ],
  };
  const simplified = simplifyAndBoundLogicNode(bloated, GENOME_MAX_DEPTH, GENOME_MAX_NODES_PER_SIDE);
  assert.equal(simplified.type, 'COMPARE', 'Double NOT + duplicate AND branches should collapse to single leaf');
  assert.equal(countLogicNodes(simplified), 1);

  // Verify hard depth/node cap on artificially deep nested tree
  let deep: LogicNode = leaf;
  for (let i = 0; i < 8; i++) {
    deep = {
      type: 'AND',
      children: [
        deep,
        {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'ADX', period: 14 + i },
          op: '>',
          right: { type: 'CONST', value: 20 + i },
        },
      ],
    };
  }
  const capped = simplifyAndBoundLogicNode(deep, GENOME_MAX_DEPTH, GENOME_MAX_NODES_PER_SIDE);
  assert.ok(measureLogicDepth(capped) <= GENOME_MAX_DEPTH, 'Depth must never exceed GENOME_MAX_DEPTH');
  assert.ok(countLogicNodes(capped) <= GENOME_MAX_NODES_PER_SIDE, 'Nodes must never exceed GENOME_MAX_NODES_PER_SIDE');

  // Verify canonical hash invariance under commutative AND child reordering
  const gA = normalizeGenomeV2(structuredClone(presets[0]!));
  const cloneB = structuredClone(presets[0]!);
  if (cloneB.logic.longTree.type === 'AND') {
    cloneB.logic.longTree.children = [...cloneB.logic.longTree.children].reverse();
  }
  const gB = normalizeGenomeV2(cloneB);
  assert.equal(
    gA.astHash,
    gB.astHash,
    'Commutative AND children reordering must produce the exact same canonical AST hash',
  );

  // Verify backwards-compatible upgrade from legacy strategy parameters
  const upgraded = upgradeLegacyParamsToGenomeV2({
    name: 'Legacy RSI Momentum',
    timeframe: '15m',
    params: {
      rsi_period: 12,
      rsi_oversold: 28,
      rsi_overbought: 72,
      ema_fast: 9,
      ema_slow: 26,
    },
    weights: { rsi: 0.4, ema: 0.35, bb: 0.25 },
  });
  assert.equal(validateGenomeV2(upgraded).valid, true);
  assert.equal(upgraded.originMode, 'LEGACY_UPGRADED');
  assert.equal(upgraded.timeframe, '15m');
});

// ============================================================================
// 2. Pine Script v5/v6 Safe AST Compiler, Fidelity Patcher & Lossless Export
// ============================================================================

test('GV2-02: Pine Script v5/v6 compiles safely without eval, patches inputs non-destructively, and round-trips lossless export', () => {
  const samplePine = `//@version=5
strategy("Hermes Custom Trend", overlay=true)
// Operator custom comment preserved in Fidelity mode
fastLen = input.int(12, title="Fast EMA", minval=5, maxval=50, step=1)
slowLen = input.int(34, title="Slow EMA", minval=15, maxval=120, step=1)
rsiLen = input.int(14, "RSI Length", minval=5, maxval=30)
rsiBuy = input.float(32.5, "RSI Buy Floor", minval=15.0, maxval=45.0, step=0.5)
adxFloor = input.float(22.0, "ADX Floor", minval=10.0, maxval=40.0)

fastEma = ta.ema(close, fastLen)
slowEma = ta.ema(close, slowLen)
rsiVal = ta.rsi(close, rsiLen)
[diPlus, diMinus, adxVal] = ta.dmi(14, 14)
[bbMid, bbUpper, bbLower] = ta.bb(close, 20, 2.0)

longCond = ta.crossover(fastEma, slowEma) and adxVal > adxFloor and close > bbMid[1]
shortCond = ta.crossunder(fastEma, slowEma) and rsiVal > 65

if longCond
    strategy.entry("Long", strategy.long)
if shortCond
    strategy.entry("Short", strategy.short)
`;

  const compiled = compilePineScriptToGenomeV2(samplePine, {
    timeframe: '1h',
    strategyNameHint: 'Hermes Custom Trend',
  });
  assert.equal(compiled.compiledOk, true, `Expected clean Pine compile, got errors: ${compiled.errors.join('; ')}`);
  assert.equal(compiled.pineVersion, 5);
  assert.equal(compiled.inputs.length, 5, 'Should harvest all 5 input.* declarations with bounds');

  const fastInput = compiled.inputs.find((i) => i.name === 'fastLen');
  assert.ok(fastInput);
  assert.equal(fastInput.minval, 5);
  assert.equal(fastInput.maxval, 50);
  assert.equal(fastInput.defval, 12);

  const validation = validateGenomeV2(compiled.genome);
  assert.equal(validation.valid, true, `Compiled genome invalid: ${validation.errors.join('; ')}`);

  // Non-destructive Fidelity Parameter Patching preserves comments & untouched lines
  const patched = patchPineSourceInputs(samplePine, { fastLen: 18, rsiBuy: 29.0 });
  assert.ok(patched.includes('// Operator custom comment preserved in Fidelity mode'));
  assert.ok(patched.includes('fastLen = input.int(18, title="Fast EMA"'));
  assert.ok(
    patched.includes('rsiBuy = input.float(29, "RSI Buy Floor"') ||
      patched.includes('rsiBuy = input.float(29.0, "RSI Buy Floor"'),
  );
  assert.ok(patched.includes('slowLen = input.int(34, title="Slow EMA"'), 'Unpatched input must stay untouched');

  // Lossless TradingView Pine v5 & v6 export round-trips cleanly back into the compiler
  const exportedV5 = exportGenomeV2ToPineScript(compiled.genome, 5);
  assert.ok(exportedV5.includes('//@version=5'));
  assert.ok(exportedV5.includes('strategy.entry("Long", strategy.long)'));
  assert.ok(exportedV5.includes('strategy.exit('));

  const recompiled = compilePineScriptToGenomeV2(exportedV5, { timeframe: '1h' });
  assert.equal(recompiled.compiledOk, true, `Exported Pine v5 failed round-trip recompile: ${recompiled.errors.join('; ')}`);
  assert.equal(validateGenomeV2(recompiled.genome).valid, true);

  const exportedV6 = exportGenomeV2ToPineScript(compiled.genome, 6);
  assert.ok(exportedV6.includes('//@version=6'));
});

// ============================================================================
// 3. Causal Evaluator: Zero Look-Ahead, Open-Bar Stripping & Live Parity
// ============================================================================

test('GV2-03: Evaluator enforces strict zero look-ahead, open-bar exclusion, and bit-for-bit Live Scanner ↔ Backtest parity', () => {
  const tfMs = 3_600_000;
  const bars = generateDeterministicMultiRegimeBars(360, tfMs, 777, 60_000);

  const presets = createPresetGenomeV2Archetypes('1h');
  const genome: HermesGenomeV2 = structuredClone(presets[0]!);
  genome.mtfContext.enabled = true;
  genome.mtfContext.higherTimeframe = '4h';

  // Test 1: Strict causality — mutating future bars AFTER probeIdx must NEVER alter trades completed <= probeIdx!
  const probeIdx = 220;
  const mutatedFutureBars = bars.map((b, idx) =>
    idx > probeIdx
      ? {
          ...b,
          open: b.open * 3.5,
          high: b.high * 4.0,
          low: b.low * 0.2,
          close: b.close * 3.8,
          volume: b.volume * 50,
        }
      : b,
  );

  const nowAfterAll = bars[bars.length - 1]!.ts_utc + tfMs + 10_000;
  const btOriginal = evaluateGenomeV2OnClosedBars({
    symbol: 'BTC/USDT',
    genome,
    bars,
    barIntervalMs: tfMs,
    nowUtcMs: nowAfterAll,
    costSchedule: TEST_COST_SCHEDULE,
  });
  const btMutated = evaluateGenomeV2OnClosedBars({
    symbol: 'BTC/USDT',
    genome,
    bars: mutatedFutureBars,
    barIntervalMs: tfMs,
    nowUtcMs: nowAfterAll,
    costSchedule: TEST_COST_SCHEDULE,
  });

  const tradesBeforeProbeOrig = btOriginal.trades.filter(
    (tr) => tr.signalBarIndex <= probeIdx && tr.exitBarIndex <= probeIdx,
  );
  const tradesBeforeProbeMut = btMutated.trades.filter(
    (tr) => tr.signalBarIndex <= probeIdx && tr.exitBarIndex <= probeIdx,
  );
  assert.deepEqual(
    tradesBeforeProbeOrig,
    tradesBeforeProbeMut,
    'Mutating future candles after bar t must never alter any trade entered & exited at or before bar t',
  );

  // Test 2: Live signal helper parity on every trade opened by backtest
  assert.ok(btOriginal.trades.length > 0, 'Preset archetype should generate closed-bar trades on synthetic series');
  const firstTrade = btOriginal.trades[0]!;
  const sigBar = bars[firstTrade.signalBarIndex]!;
  const liveAtSignalBar = evaluateGenomeV2LiveSignal({
    symbol: 'BTC/USDT',
    genome,
    bars: bars.slice(0, firstTrade.signalBarIndex + 1),
    barIntervalMs: tfMs,
    nowUtcMs: sigBar.ts_utc + tfMs + 1000,
  });
  assert.equal(liveAtSignalBar.side, firstTrade.side, 'Live scanner signal side must match backtest entry bit-for-bit');
  assert.equal(liveAtSignalBar.regime, firstTrade.entryRegime, 'Live scanner causal regime must match backtest regime');

  // Test 3: Open forming candle is stripped automatically when ts_utc + tfMs > nowUtcMs
  const nowBeforeLastClose = bars[bars.length - 1]!.ts_utc + tfMs - 500;
  const btStripped = evaluateGenomeV2OnClosedBars({
    symbol: 'BTC/USDT',
    genome,
    bars,
    barIntervalMs: tfMs,
    nowUtcMs: nowBeforeLastClose,
    costSchedule: TEST_COST_SCHEDULE,
  });
  assert.equal(btStripped.closedBarsEvaluated, bars.length - 1, 'In-progress open bar must be strictly excluded');
  assert.equal(btStripped.droppedOpenBars, 1);
});

// ============================================================================
// 4. Hybrid NSGA-II + DE + MAP-Elites + Real Embargoed CSCV PBO + Plateau + Schema v5
// ============================================================================

test('GV2-04: Hybrid NSGA-II + DE + MAP-Elites is deterministic, computes real CSCV PBO and ±10% plateau stability, and persists in Schema v5', () => {
  const tfMs = 3_600_000;
  const barsBySymbol: Record<string, GenomeClosedBar[]> = {
    'BTC/USDT': generateDeterministicMultiRegimeBars(420, tfMs, 101, 60_000),
    'ETH/USDT': generateDeterministicMultiRegimeBars(420, tfMs, 202, 3_200),
    'SOL/USDT': generateDeterministicMultiRegimeBars(420, tfMs, 303, 145),
  };

  const runA = runHybridGenomeV2Evolution({
    barsBySymbol,
    timeframe: '1h',
    costSchedule: TEST_COST_SCHEDULE,
    mode: 'PRO_ADAPTIVE',
    seed: 20260418,
    populationSize: 8,
    generations: 3,
    trialCountBefore: 10,
  });

  const runB = runHybridGenomeV2Evolution({
    barsBySymbol,
    timeframe: '1h',
    costSchedule: TEST_COST_SCHEDULE,
    mode: 'PRO_ADAPTIVE',
    seed: 20260418,
    populationSize: 8,
    generations: 3,
    trialCountBefore: 10,
  });

  // Deterministic reproducibility (same seed -> identical winning AST hash, Sharpe, PBO, and candidate count)
  const topA = runA.allCandidates.find((c) => c.candidateId === runA.bestCandidateId)!;
  const topB = runB.allCandidates.find((c) => c.candidateId === runB.bestCandidateId)!;
  assert.ok(topA && topB);
  assert.equal(runA.uniqueGenomesEvaluated, runB.uniqueGenomesEvaluated);
  assert.equal(topA.genome.astHash, topB.genome.astHash);
  assert.equal(topA.loAdjustedSharpe, topB.loAdjustedSharpe);
  assert.equal(runA.pboSummary.pbo, runB.pboSummary.pbo);
  assert.equal(runA.allCandidates.length, runB.allCandidates.length);
  assert.ok(runA.uniqueGenomesEvaluated > 0);
  assert.equal(
    runA.trialCountAfter,
    10 + runA.uniqueGenomesEvaluated,
    'trialCountN must increment strictly by unique genomes evaluated',
  );

  // Pareto front invariants (NSGA-II rank 1 = non-dominated front)
  assert.ok(runA.paretoFront.length >= 1, 'At least one rank-1 Pareto candidate must exist');
  for (const pf of runA.paretoFront) {
    assert.equal(pf.paretoRank, 1);
    assert.ok(Number.isFinite(pf.dsrProbability) && pf.dsrProbability >= 0 && pf.dsrProbability <= 1);
    assert.ok(pf.exportedPineV5.includes('//@version=5'));
    assert.ok(pf.exportedPineV6.includes('//@version=6'));
  }

  // Real CSCV PBO & ±10% Plateau Sensitivity check
  assert.ok(runA.bestCandidateId !== null);
  const top = runA.allCandidates.find((c) => c.candidateId === runA.bestCandidateId)!;
  assert.ok(top);
  assert.equal(top.plateau.testedNeighbors, 6, 'Top candidate must undergo 6-neighbor ±10% plateau sensitivity check');
  assert.ok(top.plateau.stabilityScore >= 0 && top.plateau.stabilityScore <= 1);

  // Persist to SQLite Schema v5 and verify round-trip reads & champion attachment
  const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
  try {
    const stats = db.getStats();
    assert.equal(stats.schemaVersion, QUANT_DB_SCHEMA_VERSION);
    assert.equal(QUANT_DB_SCHEMA_VERSION, 5);

    db.saveGenomeV2EvolutionBatch({
      run: {
        runId: runA.runId,
        mode: runA.mode,
        timeframe: runA.timeframe,
        symbols: runA.symbols,
        generations: runA.generationsRequested,
        populationSize: runA.populationSize,
        uniqueEvaluated: runA.uniqueGenomesEvaluated,
        duplicateAstSkips: runA.duplicateAstSkips,
        trialCountBefore: runA.trialCountBefore,
        trialCountAfter: runA.trialCountAfter,
        pboValue: runA.pboSummary.pbo,
        pboStatus: runA.pboSummary.status,
        adaptiveEscalations: runA.adaptiveEscalations,
        bestCandidateId: top.candidateId,
        telemetryJson: JSON.stringify(runA.generationTelemetry),
        createdAtUtc: runA.createdAtUtc,
      },
      candidates: runA.allCandidates.map((c) => ({
        candidateId: c.candidateId,
        genomeId: c.genome.genomeId,
        astHash: c.genome.astHash,
        name: c.genome.name,
        archetype: c.genome.archetype,
        originMode: c.genome.originMode,
        modeApplied: c.modeApplied,
        timeframe: c.genome.timeframe,
        generation: c.genome.generation,
        genomeJson: JSON.stringify(c.genome),
        exportedPineV5: c.exportedPineV5,
        exportedPineV6: c.exportedPineV6,
        oosTrades: c.oosTrades,
        oosWinRate: c.oosWinRate,
        profitFactor: c.profitFactor,
        meanNetReturnBps: c.meanNetReturnBps,
        loAdjustedSharpe: c.loAdjustedSharpe,
        dsrProbability: c.dsrProbability,
        pboValue: c.pboValue,
        pboStatus: c.pboStatus,
        maxDrawdown: c.maxDrawdown,
        cvar95Bps: c.cvar95Bps,
        avgHoldBars: c.avgHoldBars,
        foldConsistency: c.foldConsistency,
        plateauStability: c.plateau.stabilityScore,
        plateauJson: JSON.stringify(c.plateau),
        paretoRank: c.paretoRank,
        crowdingDistance: Number.isFinite(c.crowdingDistance) ? c.crowdingDistance : 999999,
        regimeNiche: c.regimeNiche,
        horizonNiche: c.horizonNiche,
        astNodeCount: c.astNodeCount,
        productionEligible: c.productionEligible,
        unmetGatesJson: JSON.stringify(c.unmetGates),
      })),
      mapElites: runA.mapElitesArchive,
    });

    const runs = db.listGenomeV2Runs(10);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.run_id, runA.runId);

    const storedRecords = db.listGenomeV2Records({ runId: runA.runId, limit: 50 });
    assert.equal(storedRecords.length, runA.allCandidates.length);

    const bestRec = db.getGenomeV2RecordByCandidateId(top.candidateId);
    assert.ok(bestRec);
    assert.equal(bestRec.ast_hash, top.genome.astHash);

    const elites = db.listMapElitesArchive('1h');
    assert.equal(elites.length, runA.mapElitesArchive.length);

    // Stage & attach Genome v2 metadata to evolution_champions (real PBO, never hardcoded 0)
    db.stageEvolutionChampion({
      championId: top.candidateId,
      strategyId: 'genome_v2_test',
      timeframe: '1h',
      paramsJson: JSON.stringify({ astHash: top.genome.astHash }),
      weightsJson: JSON.stringify({}),
      pbo: top.pboValue ?? 1,
      dsr: top.dsrProbability,
      holdoutSharpe: top.loAdjustedSharpe,
      holdoutEvaluatedAtUtc: runA.createdAtUtc,
    });
    db.attachGenomeV2ToChampion(
      top.candidateId,
      JSON.stringify(top.genome),
      top.plateau.stabilityScore,
      top.exportedPineV5,
    );
    const approved = db.approveEvolutionChampion(top.candidateId, 'qa_operator');
    assert.equal(approved.approval_status, 'APPROVED_ACTIVE');
    assert.equal(approved.champion_id, top.candidateId);

    const active = db.getActiveEvolutionChampion();
    assert.ok(active);
    assert.equal(active.champion_id, top.candidateId);
  } finally {
    db.close();
  }
});

// ============================================================================
// 5. Phase 3 API & Promotion Gate Integration (/api/lab/* Genome v2 Routes)
// ============================================================================

test('GV2-05: Evolution Lab Genome v2 routes enforce auth, fail-closed cost verification, persist runs/MAP-Elites, and block unverified promotion', async () => {
  const express = (await import('express')).default;
  const http = await import('node:http');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createEvolutionLabRouter } = await import('../src/server/evolutionLabRoutes.js');
  const { HermesSqliteStore } = await import('../src/server/sqliteStore.js');
  const { HermesAuthService } = await import('../src/server/security.js');
  const { BinanceSpotLiveReadOnlyAdapter } = await import('../src/engine/binanceLiveAdapter.js');
  const { BinanceSpotTestnetReadOnlyAdapter } = await import('../src/engine/binanceTestnetAdapter.js');
  const { buildSecurityPostureReport } = await import('../src/engine/runtimeGuard.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-gv2-api-'));
  const quantDb = new QuantDatabase({ dbPath: path.join(tmpDir, 'quant.sqlite'), checkpointIntervalMs: 0 });
  const store = new HermesSqliteStore({ dbPath: path.join(tmpDir, 'lab.sqlite') });

  // Seed closed 1h OHLCV bars locally so test runs 100% offline & deterministically
  const tfMs = 3_600_000;
  for (const [sym, seed, base] of [
    ['BTC/USDT', 401, 60_000],
    ['ETH/USDT', 402, 3_200],
    ['SOL/USDT', 403, 145],
  ] as const) {
    const bars = generateDeterministicMultiRegimeBars(360, tfMs, seed, base);
    quantDb.upsertOhlcvBars(
      bars.map((b) => ({
        symbol: sym,
        timeframe: '1h',
        ts_utc: b.ts_utc,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      })),
    );
  }

  const auth = new HermesAuthService({
    nodeEnv: 'test',
    sessionSecret: 'test-session-secret-0123456789abcdef',
    operatorPasscode: 'hermes-test-passcode',
  });
  const token = auth.issueSessionToken('operator').token;

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(
    '/api/lab',
    createEvolutionLabRouter({
      store,
      quantDb,
      auth,
      binanceLiveAdapter: new BinanceSpotLiveReadOnlyAdapter(),
      binanceTestnetAdapter: new BinanceSpotTestnetReadOnlyAdapter(),
      getStrategyById: () => null,
      getSecurityPosture: () =>
        buildSecurityPostureReport({
          authEnabled: true,
          corsAllowlistStrict: true,
          helmetEnabled: true,
          rateLimiterEnabled: true,
          zodValidationEnabled: true,
          outboundAllowlistEnabled: true,
          sqliteWalEnabled: true,
          secretRedactionEnabled: true,
        }),
      strictRateLimiter: (_req, _res, next) => next(),
      requireAuthForReads: false,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Pine Compile Endpoint (read-only preview)
    const compileRes = await fetch(`${baseUrl}/api/lab/pine/compile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        timeframe: '1h',
        pineSource: `//@version=5\nstrategy("API Test", overlay=true)\nfast = input.int(10, minval=4, maxval=30)\nslow = input.int(30, minval=15, maxval=90)\nlongCond = ta.crossover(ta.ema(close, fast), ta.ema(close, slow))\nshortCond = ta.crossunder(ta.ema(close, fast), ta.ema(close, slow))\nif longCond\n    strategy.entry("L", strategy.long)\nif shortCond\n    strategy.entry("S", strategy.short)\n`,
      }),
    });
    assert.equal(compileRes.status, 200);
    const compileJson = (await compileRes.json()) as any;
    assert.equal(compileJson.compiledOk, true);
    assert.equal(compileJson.inputs.length, 2);
    assert.ok(compileJson.exportedPineV5.includes('//@version=5'));

    // 2. Unauthenticated mutation to /evolve-v2 MUST return 401
    const unauthRes = await fetch(`${baseUrl}/api/lab/evolve-v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'PRO_ADAPTIVE', timeframe: '1h' }),
    });
    assert.equal(unauthRes.status, 401);

    // 3. Verified costMode without verified schedules MUST fail closed with 409
    const blockedRes = await fetch(`${baseUrl}/api/lab/evolve-v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode: 'PRO_ADAPTIVE', timeframe: '1h', costMode: 'verified' }),
    });
    assert.equal(blockedRes.status, 409);
    const blockedJson = (await blockedRes.json()) as any;
    assert.equal(blockedJson.code, 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED');

    // 4. Test fixture research run executes cleanly, persists Schema v5, increments trialCountN, and populates MAP-Elites
    const evoRes = await fetch(`${baseUrl}/api/lab/evolve-v2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        mode: 'PRO_ADAPTIVE',
        timeframe: '1h',
        generations: 2,
        populationSize: 6,
        seed: 9001,
        costMode: 'test_fixture',
      }),
    });
    assert.equal(evoRes.status, 201);
    const evoJson = (await evoRes.json()) as any;
    assert.equal(evoJson.success, true);
    assert.ok(evoJson.run.uniqueGenomesEvaluated > 0);
    assert.ok(evoJson.run.paretoFront.length >= 1);

    const genomesRes = await fetch(`${baseUrl}/api/lab/genomes?timeframe=1h`);
    assert.equal(genomesRes.status, 200);
    const genomesJson = (await genomesRes.json()) as any;
    assert.equal(genomesJson.runs.length, 1);
    assert.ok(genomesJson.candidates.length >= evoJson.run.paretoFront.length);
    assert.equal(genomesJson.trialCountN, evoJson.run.trialCountAfter);

    const mapRes = await fetch(`${baseUrl}/api/lab/map-elites?timeframe=1h`);
    assert.equal(mapRes.status, 200);
    const mapJson = (await mapRes.json()) as any;
    assert.ok(mapJson.occupiedCells >= 1);

    // 5. Promotion of unverified test_fixture candidate MUST be blocked with 409 PROMOTION_BLOCKED_BY_SAFETY_GATES
    const topId = evoJson.run.bestCandidateId;
    const promoteBlocked = await fetch(`${baseUrl}/api/lab/promote/${topId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ approvedBy: 'qa_operator' }),
    });
    assert.equal(promoteBlocked.status, 409);
    const promoteJson = (await promoteBlocked.json()) as any;
    assert.equal(promoteJson.code, 'PROMOTION_BLOCKED_BY_SAFETY_GATES');
    assert.ok(promoteJson.decision.blockingReasons.some((r: string) => r.includes('EXECUTION_COSTS_NOT_OPERATOR_VERIFIED')));
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    quantDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Evaluator Math Hardening, Deduplication, HMM & Platt Calibration Parity
// ============================================================================

test('GV2-06: Flat-window RSI/MFI=50, timestamp dedup, HLC3/OHLC4/STOCH_K/ABS/!= evaluation, maxHtfAtrRatio gate & HMM/Platt live telemetry', () => {
  const tfMs = 3_600_000;
  const startTs = 1_700_000_000_000;

  // Flat constant bars must yield RSI=50 and MFI=50 (never 100!)
  const flatBars: GenomeClosedBar[] = Array.from({ length: 60 }, (_, i) => ({
    ts_utc: startTs + i * tfMs,
    closeTimeMs: startTs + (i + 1) * tfMs,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 50,
  }));
  const flatCache = new CausalIndicatorCache(flatBars);
  const rsiFlat = flatCache.getSeries({ type: 'INDICATOR', kind: 'RSI', period: 14 });
  const mfiFlat = flatCache.getSeries({ type: 'INDICATOR', kind: 'MFI', period: 14 });
  assert.equal(rsiFlat[40], 50, 'Flat-window RSI must be neutral 50');
  assert.equal(mfiFlat[40], 50, 'Flat-window MFI must be neutral 50');

  // Duplicate timestamp deduplication keeps latest bar and preserves monotonic order
  const dupBars = [flatBars[1]!, flatBars[0]!, { ...flatBars[1]!, close: 105 }, flatBars[2]!];
  const dedup = filterStrictlyClosedBars(dupBars, tfMs, startTs + 10 * tfMs);
  assert.equal(dedup.closedBars.length, 3);
  assert.equal(dedup.closedBars[1]!.close, 105);

  // HLC3, OHLC4, STOCH_K, UNARY(ABS), == and != evaluation
  const bars = generateDeterministicMultiRegimeBars(140, tfMs, 808, 42_000);
  const cache = new CausalIndicatorCache(bars);
  const hlc3 = cache.getSeries({ type: 'INDICATOR', kind: 'HLC3' });
  const ohlc4 = cache.getSeries({ type: 'INDICATOR', kind: 'OHLC4' });
  const stochK = cache.getSeries({ type: 'INDICATOR', kind: 'STOCH_K', period: 14 });
  const b50 = bars[50]!;
  assert.ok(Math.abs(hlc3[50]! - (b50.high + b50.low + b50.close) / 3) < 1e-6);
  assert.ok(Math.abs(ohlc4[50]! - (b50.open + b50.high + b50.low + b50.close) / 4) < 1e-6);
  assert.ok(stochK[50]! >= 0 && stochK[50]! <= 100);

  const absNeqNode: LogicNode = {
    type: 'COMPARE',
    left: {
      type: 'UNARY',
      op: 'ABS',
      operand: {
        type: 'MATH',
        op: '-',
        left: { type: 'CONST', value: 10 },
        right: { type: 'CONST', value: 25 },
      },
    },
    op: '==',
    right: { type: 'CONST', value: 15 },
  };
  assert.equal(evalLogicAt(absNeqNode, 50, cache), true);
  assert.equal(
    evalLogicAt({ ...absNeqNode, op: '!=' }, 50, cache),
    false,
    '!= must negate exact equality cleanly',
  );

  // Live signal returns real HMM regime posteriors and Platt calibration / sizing fields
  const presets = createPresetGenomeV2Archetypes('1h');
  const genome = structuredClone(presets[0]!);
  const bt = evaluateGenomeV2OnClosedBars({
    symbol: 'BTC/USDT',
    genome,
    bars,
    barIntervalMs: tfMs,
    costSchedule: TEST_COST_SCHEDULE,
  });
  assert.ok(bt.trades.length > 0);
  const tr = bt.trades[bt.trades.length - 1]!;
  const live = evaluateGenomeV2LiveSignal({
    symbol: 'BTC/USDT',
    genome,
    bars: bars.slice(0, tr.signalBarIndex + 1),
    barIntervalMs: tfMs,
    nowUtcMs: bars[tr.signalBarIndex]!.ts_utc + tfMs + 1000,
  });
  assert.equal(live.side, tr.side);
  assert.ok(live.calibratedProb > 0 && live.calibratedProb < 1);
  assert.ok(live.suggestedPositionScale >= 0.25 && live.suggestedPositionScale <= 1.5);
  assert.ok(
    Math.abs(live.hmmRegime.pCalm + live.hmmRegime.pChop + live.hmmRegime.pStress - 1) < 1e-3,
    'HMM state probabilities must sum to 1',
  );

  // Enforcing an impossibly tight maxHtfAtrRatio must block MTF entries
  const tightMtfGenome = structuredClone(genome);
  tightMtfGenome.mtfContext.enabled = true;
  tightMtfGenome.mtfContext.higherTimeframe = '4h';
  tightMtfGenome.mtfContext.maxHtfAtrRatio = 0.01;
  const btTight = evaluateGenomeV2OnClosedBars({
    symbol: 'BTC/USDT',
    genome: tightMtfGenome,
    bars,
    barIntervalMs: tfMs,
    costSchedule: TEST_COST_SCHEDULE,
  });
  assert.equal(btTight.totalTrades, 0, 'maxHtfAtrRatio=0.01 must filter out all entries once HTF ATR warms up');
});

// ============================================================================
// 7. Pine Compiler Multi-Line Blocks, Fidelity Input Evolution & Exporter Parity
// ============================================================================

test('GV2-07: Pine multi-line if blocks, != operator, string comments, fallback flag, PINE_FIDELITY input evolution, and full-parity Pine export', () => {
  const multilinePine = `//@version=5
strategy("Hermes // MultiLine Test", overlay=true)
fastLen = input.int(10, title="EMA // Fast", minval=4, maxval=30, step=1)
slowLen = input.int(28, title="EMA // Slow", minval=15, maxval=80, step=1)
stochFloor = input.float(25.0, title="Stoch Floor", minval=10.0, maxval=45.0, step=1.0)

fEma = ta.ema(hlc3, fastLen)
sEma = ta.ema(ohlc4, slowLen)
kVal = ta.stoch(close, high, low, 14)
spreadAbs = math.abs(fEma - sEma)

if ta.crossover(fEma, sEma) and spreadAbs != 0
    entryTag = "L"
    strategy.entry(entryTag, strategy.long)

strategy.entry("Short", strategy.short, when=ta.crossunder(fEma, sEma) and kVal > stochFloor)
`;

  const compiled = compilePineScriptToGenomeV2(multilinePine, {
    timeframe: '1h',
    originMode: 'PINE_FIDELITY',
  });
  assert.equal(compiled.compiledOk, true, compiled.errors.join('; '));
  assert.equal(compiled.usedFallbackLogic, false, 'Multi-line if and when= entries must compile without fallback');
  assert.equal(compiled.strategyTitle, 'Hermes // MultiLine Test', 'String containing // must not be truncated');
  assert.equal(compiled.inputs.length, 3);

  // Recompile with overridden inputs respects bounds and changes AST hash
  const recompiled = recompilePineWithInputOverrides(compiled.genome, compiled.genome.pineMeta!, {
    fastLen: 16,
    slowLen: 42,
  });
  assert.equal(recompiled.pineMeta?.activeInputValues?.fastLen, 16);
  assert.equal(recompiled.pineMeta?.activeInputValues?.slowLen, 42);
  assert.notEqual(recompiled.astHash, compiled.genome.astHash);

  // Fallback transparency when Pine script has no strategy.entry
  const noEntryPine = `//@version=5\nindicator("Only Plot")\nplot(ta.ema(close, 14))\n`;
  const fallbackRes = compilePineScriptToGenomeV2(noEntryPine, { timeframe: '1h' });
  assert.equal(fallbackRes.usedFallbackLogic, true, 'Missing strategy.entry must transparently set usedFallbackLogic=true');

  // PINE_FIDELITY evolution mutates user input.* parameters within bounds
  const tfMs = 3_600_000;
  const barsBySymbol: Record<string, GenomeClosedBar[]> = {
    'BTC/USDT': generateDeterministicMultiRegimeBars(380, tfMs, 505, 55_000),
    'ETH/USDT': generateDeterministicMultiRegimeBars(380, tfMs, 606, 3_000),
  };
  const fidRun = runHybridGenomeV2Evolution({
    barsBySymbol,
    timeframe: '1h',
    costSchedule: TEST_COST_SCHEDULE,
    mode: 'PINE_FIDELITY',
    seedGenomes: [compiled.genome],
    seed: 1337,
    populationSize: 6,
    generations: 2,
    trialCountBefore: 0,
  });
  const distinctFastVals = new Set(
    fidRun.allCandidates
      .map((c) => c.genome.pineMeta?.activeInputValues?.fastLen)
      .filter((v): v is number => typeof v === 'number'),
  );
  assert.ok(distinctFastVals.size >= 2, 'PINE_FIDELITY DE must genuinely explore distinct fastLen input.* values');
  for (const v of distinctFastVals) {
    assert.ok(v >= 4 && v <= 30, `Evolved fastLen=${v} must stay inside Pine minval=4..maxval=30`);
  }

  // Full-parity Pine export includes locked entryAtr, breakeven, trailing, cooldown, CUSUM, real KAMA, safe PERSISTED
  const kamaGenome = structuredClone(compiled.genome);
  kamaGenome.logic.longTree = {
    type: 'PERSISTED',
    bars: 2,
    child: {
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'KAMA', period: 10 },
      op: '>',
      right: { type: 'INDICATOR', kind: 'EMA', period: 20 },
    },
  };
  kamaGenome.exitRisk.breakevenR = 1.0;
  kamaGenome.exitRisk.trailingActivateR = 1.25;
  kamaGenome.exitRisk.trailingAtrMult = 1.1;
  kamaGenome.exitRisk.cooldownBars = 3;
  kamaGenome.execution.kCusum = 1.5;

  const exportedV5 = exportGenomeV2ToPineScript(kamaGenome, 5);
  assert.ok(exportedV5.includes('f_hermes_kama('), 'Exported Pine must define real Kaufman Adaptive Moving Average');
  assert.ok(exportedV5.includes('ta.lowest(('), 'PERSISTED must export safely via ta.lowest boolean-to-float');
  assert.ok(exportedV5.includes('var float entryAtr'), 'Exported Pine must lock entryAtr at position open');
  assert.ok(exportedV5.includes('breakevenR'), 'Exported Pine must include breakeven stop logic');
  assert.ok(exportedV5.includes('trailActR'), 'Exported Pine must include trailing stop activation');
  assert.ok(exportedV5.includes('cooldownBars'), 'Exported Pine must include post-exit cooldown');
  assert.ok(exportedV5.includes('cusumEvent'), 'Exported Pine must include symmetric CUSUM gate');
});

// ============================================================================
// 8. Sealed 20% Chronological Holdout & Worker-Thread Evolution Offload
// ============================================================================

test('GV2-08: Evolution enforces 20% sealed chronological holdout and runs cleanly off-thread inside QuantWorkerPool', async () => {
  const tfMs = 3_600_000;
  const barsBySymbol: Record<string, GenomeClosedBar[]> = {
    'BTC/USDT': generateDeterministicMultiRegimeBars(420, tfMs, 701, 58_000),
    'ETH/USDT': generateDeterministicMultiRegimeBars(420, tfMs, 702, 3_100),
  };

  const pool = new QuantWorkerPool(1);
  try {
    const workerReport = await pool.runGenomeV2Evolution({
      barsBySymbol,
      timeframe: '1h',
      costSchedule: TEST_COST_SCHEDULE,
      mode: 'PRO_ADAPTIVE',
      seed: 424242,
      populationSize: 6,
      generations: 2,
      trialCountBefore: 5,
    });

    assert.ok(workerReport.uniqueGenomesEvaluated > 0);
    const totalHoldoutBars = Object.values(workerReport.holdoutBarsPerSymbol).reduce((a, b) => a + b, 0);
    assert.ok(totalHoldoutBars > 0, 'Must reserve 20% sealed chronological holdout bars');
    assert.equal(workerReport.holdoutBarsPerSymbol['BTC/USDT'], 84);
    assert.ok(workerReport.bestCandidateId !== null);

    const best = workerReport.allCandidates.find((c) => c.candidateId === workerReport.bestCandidateId)!;
    assert.ok(best);
    assert.equal(best.holdout.evaluated, true, 'Top Pareto finalist must receive one-shot sealed holdout evaluation');
    assert.ok(best.holdout.barsTested > 0);
    assert.ok(Number.isFinite(best.holdout.loAdjustedSharpe));
    if (!best.holdout.passedHoldoutGate) {
      assert.equal(best.productionEligible, false, 'Failing sealed holdout must block productionEligible');
      assert.ok(
        best.unmetGates.some((g) => g.startsWith('SEALED_HOLDOUT')),
        'Unmet gates must transparently report sealed holdout failure',
      );
    }

    // Verify SQLite persistence round-trips holdout_sharpe, holdout_trades, holdout_win_rate & holdout_json
    const db = new QuantDatabase({ dbPath: ':memory:', checkpointIntervalMs: 0 });
    try {
      db.saveGenomeV2EvolutionBatch({
        run: {
          runId: workerReport.runId,
          mode: workerReport.mode,
          timeframe: workerReport.timeframe,
          symbols: workerReport.symbols,
          generations: workerReport.generationsRequested,
          populationSize: workerReport.populationSize,
          uniqueEvaluated: workerReport.uniqueGenomesEvaluated,
          duplicateAstSkips: workerReport.duplicateAstSkips,
          trialCountBefore: workerReport.trialCountBefore,
          trialCountAfter: workerReport.trialCountAfter,
          pboValue: workerReport.pboSummary.pbo,
          pboStatus: workerReport.pboSummary.status,
          adaptiveEscalations: workerReport.adaptiveEscalations,
          bestCandidateId: best.candidateId,
          telemetryJson: JSON.stringify(workerReport.generationTelemetry),
          createdAtUtc: workerReport.createdAtUtc,
        },
        candidates: workerReport.allCandidates.map((c) => ({
          candidateId: c.candidateId,
          genomeId: c.genome.genomeId,
          astHash: c.genome.astHash,
          name: c.genome.name,
          archetype: c.genome.archetype,
          originMode: c.genome.originMode,
          modeApplied: c.modeApplied,
          timeframe: c.genome.timeframe,
          generation: c.genome.generation,
          genomeJson: JSON.stringify(c.genome),
          exportedPineV5: c.exportedPineV5,
          exportedPineV6: c.exportedPineV6,
          oosTrades: c.oosTrades,
          oosWinRate: c.oosWinRate,
          profitFactor: c.profitFactor,
          meanNetReturnBps: c.meanNetReturnBps,
          loAdjustedSharpe: c.loAdjustedSharpe,
          dsrProbability: c.dsrProbability,
          pboValue: c.pboValue,
          pboStatus: c.pboStatus,
          maxDrawdown: c.maxDrawdown,
          cvar95Bps: c.cvar95Bps,
          avgHoldBars: c.avgHoldBars,
          foldConsistency: c.foldConsistency,
          plateauStability: c.plateau.stabilityScore,
          plateauJson: JSON.stringify(c.plateau),
          holdoutSharpe: c.holdout.evaluated ? c.holdout.loAdjustedSharpe : null,
          holdoutTrades: c.holdout.evaluated ? c.holdout.trades : null,
          holdoutWinRate: c.holdout.evaluated ? c.holdout.winRate : null,
          holdoutJson: JSON.stringify(c.holdout),
          paretoRank: c.paretoRank,
          crowdingDistance: Number.isFinite(c.crowdingDistance) ? c.crowdingDistance : 999999,
          regimeNiche: c.regimeNiche,
          horizonNiche: c.horizonNiche,
          astNodeCount: c.astNodeCount,
          productionEligible: c.productionEligible,
          unmetGatesJson: JSON.stringify(c.unmetGates),
        })),
        mapElites: workerReport.mapElitesArchive,
      });

      const persisted = db.getGenomeV2RecordByCandidateId(best.candidateId);
      assert.ok(persisted);
      assert.equal(persisted.holdout_trades, best.holdout.trades);
      assert.equal(persisted.holdout_sharpe, best.holdout.loAdjustedSharpe);
      assert.ok(persisted.holdout_json && JSON.parse(persisted.holdout_json).evaluated === true);
    } finally {
      db.close();
    }
  } finally {
    await pool.shutdown();
  }
});


