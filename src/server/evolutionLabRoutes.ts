import express, { Request, Response, Router } from 'express';
import { z } from 'zod';
import { BinanceSpotLiveReadOnlyAdapter } from '../engine/binanceLiveAdapter.js';
import { BinanceSpotTestnetReadOnlyAdapter } from '../engine/binanceTestnetAdapter.js';
import {
  CanonicalTimeframe,
  TrustedCandleBundle,
  normalizeCanonicalTimeframe,
} from '../engine/candleCache.js';
import {
  createDefaultBlockedCostConfig,
  createTestFixtureCostConfig,
} from '../engine/costModel.js';
import {
  EvolutionLabParentStrategy,
  evaluateCandidatePromotionEligibility,
  runIsolatedEvolutionLabBatch,
} from '../engine/evolutionLab.js';
import type { OhlcvBarRow, QuantDatabase } from '../../server/db/database.js';
import {
  HermesGenomeV2,
  createPresetGenomeV2Archetypes,
  upgradeLegacyParamsToGenomeV2,
  validateGenomeV2,
} from '../../server/quant/genomeV2.js';
import {
  compilePineScriptToGenomeV2,
  exportGenomeV2ToPineScript,
  patchPineSourceInputs,
} from '../../server/quant/pineAstCompiler.js';
import {
  GenomeClosedBar,
  GenomeExecutionCostSchedule,
  computeConservativeSlippageBps,
  getTimeframeMs,
} from '../../server/quant/genomeEvaluator.js';
import {
  EvolutionSearchMode,
  runHybridGenomeV2Evolution,
} from '../../server/quant/genomeEvolutionEngine.js';
import type { QuantWorkerPool, SerializedHybridEvolutionRunReport } from '../../server/workers/quantPool.js';
import { SecurityPostureReport } from '../engine/runtimeGuard.js';
import { HermesAuthService, validateBody, withNamedLock } from './security.js';
import { HermesSqliteStore } from './sqliteStore.js';

const GENOME_V2_TIMEFRAMES = ['15m', '30m', '1h', '2h', '4h'] as const;
type GenomeV2Timeframe = (typeof GENOME_V2_TIMEFRAMES)[number];

function toGenomeV2Timeframe(tf: string): GenomeV2Timeframe {
  const lower = tf.trim().toLowerCase();
  if (lower === '15m' || lower === '15 min' || lower === '15m') return '15m';
  if (lower === '30m' || lower === '30 min') return '30m';
  if (lower === '1h' || lower === '60 min' || lower === '1 hour') return '1h';
  if (lower === '2h' || lower === '2 hour') return '2h';
  if (lower === '4h' || lower === '4 hour') return '4h';
  return '1h';
}

const runLabBodySchema = z
  .object({
    parentStrategyId: z.number().int().positive().default(1),
    timeframe: z.string().trim().default('15m'),
    dataFeed: z.enum(['binance_live', 'binance_testnet']).default('binance_live'),
    costMode: z.enum(['blocked', 'test_fixture']).default('blocked'),
    candidateCount: z.number().int().min(1).max(8).default(4),
    seed: z.number().int().min(1).max(2_147_483_647).optional(),
    enableRemoteAdvisory: z.boolean().default(false),
  })
  .strict();

const pineCompileBodySchema = z
  .object({
    pineSource: z.string().min(10).max(50_000),
    timeframe: z.enum(GENOME_V2_TIMEFRAMES).default('1h'),
    strategyNameHint: z.string().trim().min(1).max(120).optional(),
    originMode: z.enum(['PINE_FIDELITY', 'PINE_STRUCTURAL']).default('PINE_FIDELITY'),
  })
  .strict();

const pineExportBodySchema = z
  .object({
    candidateId: z.string().trim().min(4).max(120).optional(),
    genome: z.record(z.string(), z.unknown()).optional(),
    targetVersion: z.union([z.literal(5), z.literal(6)]).default(5),
    mode: z.enum(['FIDELITY_PATCH', 'STRUCTURAL_EXPORT']).default('STRUCTURAL_EXPORT'),
    inputOverrides: z.record(z.string(), z.union([z.number(), z.boolean(), z.string()])).optional(),
  })
  .strict();

const syncOhlcvBodySchema = z
  .object({
    symbols: z.array(z.string().trim().min(4).max(20)).min(1).max(8).default(['BTC/USDT', 'ETH/USDT', 'SOL/USDT']),
    timeframe: z.enum(GENOME_V2_TIMEFRAMES).default('1h'),
    limit: z.number().int().min(200).max(1000).default(750),
    dataFeed: z.enum(['binance_live', 'binance_testnet']).default('binance_live'),
  })
  .strict();

const evolveV2BodySchema = z
  .object({
    mode: z.enum(['PRO_ADAPTIVE', 'PINE_FIDELITY', 'STRUCTURAL_AST']).default('PRO_ADAPTIVE'),
    timeframe: z.enum(GENOME_V2_TIMEFRAMES).default('1h'),
    symbols: z.array(z.string().trim().min(4).max(20)).min(1).max(6).default(['BTC/USDT', 'ETH/USDT', 'SOL/USDT']),
    generations: z.number().int().min(1).max(8).default(4),
    populationSize: z.number().int().min(4).max(14).default(8),
    minOosTrades: z.number().int().min(5).max(100).default(25),
    seed: z.number().int().min(1).max(2_147_483_647).optional(),
    costMode: z.enum(['verified', 'test_fixture']).default('verified'),
    exchange: z.enum(['BINANCE', 'BYBIT']).default('BINANCE'),
    marketType: z.enum(['SPOT', 'PERP']).default('SPOT'),
    parentStrategyId: z.number().int().positive().optional(),
    pineSource: z.string().max(50_000).optional(),
    syncOhlcvFirst: z.boolean().default(false),
    dataFeed: z.enum(['binance_live', 'binance_testnet']).default('binance_live'),
  })
  .strict();

const promoteBodySchema = z
  .object({
    approvedBy: z.string().trim().min(2).max(80).default('operator'),
  })
  .strict()
  .optional();

export interface EvolutionLabRouterDeps {
  store: HermesSqliteStore;
  quantDb?: QuantDatabase;
  quantWorkerPool?: QuantWorkerPool;
  auth: HermesAuthService;
  binanceLiveAdapter: BinanceSpotLiveReadOnlyAdapter;
  binanceTestnetAdapter: BinanceSpotTestnetReadOnlyAdapter;
  getStrategyById: (id: number) => (EvolutionLabParentStrategy & { pine_source?: string }) | null;
  getSecurityPosture: () => SecurityPostureReport;
  strictRateLimiter: express.RequestHandler;
  requireAuthForReads?: boolean;
}

function ohlcvRowsToClosedBars(rows: readonly OhlcvBarRow[], intervalMs: number): GenomeClosedBar[] {
  return rows.map((r) => ({
    ts_utc: r.ts_utc,
    closeTimeMs: r.ts_utc + intervalMs,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
  }));
}

export function createEvolutionLabRouter(deps: EvolutionLabRouterDeps): Router {
  const router = express.Router();
  const readGuard: express.RequestHandler = deps.requireAuthForReads
    ? deps.auth.requireAuthMiddleware()
    : (_req, _res, next) => next();

  async function syncClosedOhlcvIntoDb(params: {
    symbols: readonly string[];
    timeframe: GenomeV2Timeframe;
    limit: number;
    dataFeed: 'binance_live' | 'binance_testnet';
  }): Promise<Record<string, number>> {
    const adapter =
      params.dataFeed === 'binance_testnet' ? deps.binanceTestnetAdapter : deps.binanceLiveAdapter;
    const bundle = await adapter.fetchTrustedCandleBundle({
      symbols: [...params.symbols],
      timeframe: params.timeframe,
      limit: params.limit,
    });
    const counts: Record<string, number> = {};
    for (const sym of params.symbols) {
      const candles = bundle.seriesBySymbol[sym] ?? [];
      if (deps.quantDb && candles.length > 0) {
        const rows: OhlcvBarRow[] = candles.map((c) => ({
          symbol: sym,
          timeframe: params.timeframe,
          ts_utc: c.openTimeMs,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: c.volume,
        }));
        deps.quantDb.upsertOhlcvBars(rows);
      }
      counts[sym] = deps.quantDb
        ? deps.quantDb.getOhlcvBars(sym, params.timeframe, 2000).length
        : candles.length;
    }
    return counts;
  }

  // --------------------------------------------------------------------------
  // Status, Active Champion & Legacy Candidates
  // --------------------------------------------------------------------------

  router.get('/status', readGuard, (_req: Request, res: Response) => {
    const health = deps.store.getHealthSnapshot();
    const recentRuns = deps.store.listLabRuns(10);
    const posture = deps.getSecurityPosture();
    const activeChampion = deps.quantDb?.getActiveEvolutionChampion() ?? null;
    const genomeV2Runs = deps.quantDb?.listGenomeV2Runs(10) ?? [];
    const dbStats = deps.quantDb?.getStats() ?? null;

    res.json({
      success: true,
      stage: 'GENOME_V2_UNIFIED_EVOLUTION_LAB',
      isolatedFromProductionState: true,
      approvalPolicy: 'OPERATOR_APPROVAL_REQUIRED_OD4_B',
      activeChampion,
      sqliteWal: health,
      persistedTrialCountN: health.trialCountN,
      recentRuns,
      genomeV2Runs,
      schemaVersion: dbStats?.schemaVersion ?? null,
      genomeV2Counts: dbStats
        ? {
            runs: dbStats.genomeV2RunsCount,
            records: dbStats.genomeV2RecordsCount,
            mapElitesCells: dbStats.mapElitesArchiveCount,
            ohlcvBars: dbStats.ohlcvBarsCount,
          }
        : null,
      securityPosture: posture,
    });
  });

  router.get('/champion', readGuard, (_req: Request, res: Response) => {
    const activeChampion = deps.quantDb?.getActiveEvolutionChampion() ?? null;
    res.json({
      success: true,
      authoritativeStore: 'evolution_champions',
      approvalPolicy: 'OPERATOR_APPROVAL_REQUIRED_OD4_B',
      activeChampion,
    });
  });

  router.get('/candidates', readGuard, (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 25));
    const candidates = deps.store.listLabCandidates(limit);
    res.json({
      success: true,
      trialCountN: deps.store.getTrialCount('global'),
      count: candidates.length,
      candidates,
    });
  });

  // --------------------------------------------------------------------------
  // Genome v2 Endpoints: Pine AST Compiler, Lossless Export, OHLCV Sync,
  // Hybrid NSGA-II + DE + MAP-Elites Runner, Genomes & MAP-Elites Queries
  // --------------------------------------------------------------------------

  router.post(
    '/pine/compile',
    readGuard,
    validateBody(pineCompileBodySchema),
    (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof pineCompileBodySchema>;
      const result = compilePineScriptToGenomeV2(body.pineSource, {
        timeframe: body.timeframe,
        strategyNameHint: body.strategyNameHint,
        originMode: body.originMode,
      });
      const validation = validateGenomeV2(result.genome);
      const exportedPineV5 = exportGenomeV2ToPineScript(result.genome, 5);
      const exportedPineV6 = exportGenomeV2ToPineScript(result.genome, 6);

      return res.json({
        success: result.compiledOk && validation.valid,
        compiledOk: result.compiledOk,
        validation,
        pineVersion: result.pineVersion,
        strategyTitle: result.strategyTitle,
        detectedTimeframe: result.detectedTimeframe,
        inputs: result.inputs,
        activeInputValues: result.activeInputValues,
        parsedVariables: result.parsedVariables,
        supportedConstructs: result.supportedConstructs,
        usedFallbackLogic: result.usedFallbackLogic,
        warnings: result.warnings,
        errors: result.errors,
        genome: result.genome,
        exportedPineV5,
        exportedPineV6,
      });
    }
  );

  router.post(
    '/pine/export',
    readGuard,
    validateBody(pineExportBodySchema),
    (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof pineExportBodySchema>;
      let genome: HermesGenomeV2 | null = null;

      if (body.candidateId && deps.quantDb) {
        const rec = deps.quantDb.getGenomeV2RecordByCandidateId(body.candidateId);
        if (!rec) {
          return res.status(404).json({
            success: false,
            code: 'GENOME_V2_CANDIDATE_NOT_FOUND',
            error: `Genome v2 candidate '${body.candidateId}' not found.`,
          });
        }
        try {
          genome = JSON.parse(String(rec.genome_json)) as HermesGenomeV2;
        } catch {
          return res.status(500).json({
            success: false,
            code: 'CORRUPT_GENOME_JSON',
            error: 'Stored genome_json could not be parsed.',
          });
        }
      } else if (body.genome) {
        genome = body.genome as unknown as HermesGenomeV2;
      }

      if (!genome) {
        return res.status(400).json({
          success: false,
          code: 'MISSING_GENOME_OR_CANDIDATE_ID',
          error: 'Provide either candidateId or genome object to export Pine Script.',
        });
      }

      const check = validateGenomeV2(genome);
      if (!check.valid) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_GENOME_V2',
          error: check.errors.join('; '),
        });
      }

      let pineScript: string;
      let exportModeUsed: 'FIDELITY_PATCH' | 'STRUCTURAL_EXPORT' = body.mode;

      if (body.mode === 'FIDELITY_PATCH' && genome.pineMeta?.originalSource) {
        const overrides: Record<string, number | boolean | string> = {
          ...(genome.pineMeta.activeInputValues ?? {}),
          ptAtrMult: genome.exitRisk.ptAtrMult,
          slAtrMult: genome.exitRisk.slAtrMult,
          maxHoldBars: genome.exitRisk.verticalHorizonBars,
          ...(body.inputOverrides ?? {}),
        };
        pineScript = patchPineSourceInputs(genome.pineMeta.originalSource, overrides);
      } else {
        exportModeUsed = 'STRUCTURAL_EXPORT';
        pineScript = exportGenomeV2ToPineScript(genome, body.targetVersion);
      }

      return res.json({
        success: true,
        targetVersion: body.targetVersion,
        exportModeUsed,
        astHash: genome.astHash,
        pineScript,
      });
    }
  );

  router.post(
    '/sync-ohlcv',
    deps.strictRateLimiter,
    deps.auth.requireAuthMiddleware(),
    validateBody(syncOhlcvBodySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof syncOhlcvBodySchema>;
      try {
        const barCounts = await withNamedLock('genome_v2_ohlcv_sync', () =>
          syncClosedOhlcvIntoDb({
            symbols: body.symbols,
            timeframe: body.timeframe,
            limit: body.limit,
            dataFeed: body.dataFeed,
          })
        );
        return res.json({
          success: true,
          timeframe: body.timeframe,
          dataFeed: body.dataFeed,
          barCounts,
        });
      } catch (err: any) {
        return res.status(502).json({
          success: false,
          code: err?.code ?? 'OHLCV_SYNC_FAILED',
          error: err?.message ?? 'Failed to synchronize closed OHLCV bars.',
        });
      }
    }
  );

  router.get('/genomes', readGuard, (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 40));
    const runId = typeof req.query.runId === 'string' && req.query.runId.trim() ? req.query.runId.trim() : undefined;
    const timeframe =
      typeof req.query.timeframe === 'string' && GENOME_V2_TIMEFRAMES.includes(req.query.timeframe as GenomeV2Timeframe)
        ? (req.query.timeframe as GenomeV2Timeframe)
        : undefined;
    const paretoOnly = req.query.paretoOnly === 'true' || req.query.paretoOnly === '1';

    const runs = deps.quantDb?.listGenomeV2Runs(15) ?? [];
    const rawRecords =
      deps.quantDb?.listGenomeV2Records({
        runId,
        timeframe,
        limit,
      }) ?? [];
    const records = paretoOnly
      ? rawRecords.filter((rec) => Number(rec.pareto_rank) === 1)
      : rawRecords;
    const activeChampion = deps.quantDb?.getActiveEvolutionChampion() ?? null;

    const barCountsBySymbol: Record<string, number> = {};
    const probeTf = timeframe ?? '1h';
    if (deps.quantDb) {
      for (const sym of ['BTC/USDT', 'ETH/USDT', 'SOL/USDT']) {
        barCountsBySymbol[sym] = deps.quantDb.getOhlcvBars(sym, probeTf, 2000).length;
      }
    }

    return res.json({
      success: true,
      trialCountN: deps.store.getTrialCount('global'),
      activeChampion,
      barCountsBySymbol,
      runs: runs.map((r) => ({
        ...r,
        symbols: (() => {
          try {
            return JSON.parse(String(r.symbols_json ?? '[]'));
          } catch {
            return [];
          }
        })(),
        telemetry: (() => {
          try {
            return JSON.parse(String(r.telemetry_json ?? '[]'));
          } catch {
            return [];
          }
        })(),
      })),
      candidates: records.map((rec) => ({
        ...rec,
        productionEligible: Number(rec.production_eligible) === 1,
        unmetGates: (() => {
          try {
            return JSON.parse(String(rec.unmet_gates_json ?? '[]'));
          } catch {
            return [];
          }
        })(),
        plateau: (() => {
          try {
            return JSON.parse(String(rec.plateau_json ?? '{}'));
          } catch {
            return null;
          }
        })(),
        holdout: (() => {
          try {
            return rec.holdout_json ? JSON.parse(String(rec.holdout_json)) : null;
          } catch {
            return null;
          }
        })(),
        genome: (() => {
          try {
            return JSON.parse(String(rec.genome_json ?? '{}'));
          } catch {
            return null;
          }
        })(),
      })),
    });
  });

  router.get('/map-elites', readGuard, (req: Request, res: Response) => {
    const timeframe =
      typeof req.query.timeframe === 'string' && GENOME_V2_TIMEFRAMES.includes(req.query.timeframe as GenomeV2Timeframe)
        ? (req.query.timeframe as GenomeV2Timeframe)
        : undefined;
    const cells = deps.quantDb?.listMapElitesArchive(timeframe) ?? [];
    return res.json({
      success: true,
      timeframe: timeframe ?? 'ALL',
      occupiedCells: cells.length,
      totalCellsPerTimeframe: 9,
      cells: cells.map((c) => ({
        ...c,
        productionEligible: Number(c.production_eligible) === 1,
      })),
    });
  });

  router.post(
    '/evolve-v2',
    deps.strictRateLimiter,
    deps.auth.requireAuthMiddleware(),
    validateBody(evolveV2BodySchema),
    async (req: Request, res: Response) => {
      if (!deps.quantDb) {
        return res.status(503).json({
          success: false,
          code: 'QUANT_DB_UNAVAILABLE',
          error: 'QuantDatabase is required for Genome v2 evolution.',
        });
      }

      const body = req.body as z.infer<typeof evolveV2BodySchema>;
      const intervalMs = getTimeframeMs(body.timeframe);
      const nowMs = Date.now();

      // 1. Resolve Execution Cost Schedule (Fail-closed in verified mode — never fabricate verified status)
      let costSchedule: GenomeExecutionCostSchedule;
      if (body.costMode === 'verified') {
        const resolvedSnapshots = body.symbols.map((sym) =>
          deps.quantDb!.resolveVerifiedCostSchedule({
            symbol: sym,
            exchange: body.exchange,
            marketType: body.marketType,
            nowUtcMs: nowMs,
            requireLiveBookCalibration: true,
          })
        );
        const blocked = resolvedSnapshots.find((s) => !s.valid || !s.snapshot);
        if (blocked) {
          return res.status(409).json({
            success: false,
            code: 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED',
            error: `Operator-verified live-book ${body.exchange} ${body.marketType} cost schedules are missing, tampered, offline-manual, or expired (${blocked.reasonCode}). Calibrate against live exchange order books or run in test_fixture research mode.`,
          });
        }
        const snaps = resolvedSnapshots.map((r) => r.snapshot!);
        const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
        const avgSpread = avg(snaps.map((s) => s.quotedSpreadBps));
        const avgAdv = avg(snaps.map((s) => s.advUsd));
        const conservativeSlippageBps = computeConservativeSlippageBps(avgSpread, avgAdv, 10_000);
        costSchedule = {
          makerFeeBpsPerSide: avg(snaps.map((s) => s.makerFeeBps)),
          takerFeeBpsPerSide: avg(snaps.map((s) => s.takerFeeBps)),
          spreadBps: avgSpread,
          slippageBpsPerSide: conservativeSlippageBps,
          fundingRateBps8h: avg(snaps.map((s) => s.fundingRateBps8h)),
          costScheduleVerified: true,
        };
      } else {
        // Explicit unverified research fixture — honest productionEligible=false gate enforced by engine
        costSchedule = {
          makerFeeBpsPerSide: 2.0,
          takerFeeBpsPerSide: 4.0,
          spreadBps: 2.0,
          slippageBpsPerSide: computeConservativeSlippageBps(2.0, 250_000_000, 10_000),
          fundingRateBps8h: 0,
          costScheduleVerified: false,
        };
      }

      try {
        const result = await withNamedLock('genome_v2_evolution_run', async () => {
          // 2. Load strictly closed OHLCV bars from local SQLite (auto-sync if thin or requested)
          const barsBySymbol: Record<string, GenomeClosedBar[]> = {};
          let needsSync = body.syncOhlcvFirst;
          for (const sym of body.symbols) {
            const existing = deps.quantDb!.getOhlcvBars(sym, body.timeframe, 1500);
            if (existing.length < 260) {
              needsSync = true;
            }
            barsBySymbol[sym] = ohlcvRowsToClosedBars(existing, intervalMs);
          }

          if (needsSync) {
            try {
              await syncClosedOhlcvIntoDb({
                symbols: body.symbols,
                timeframe: body.timeframe,
                limit: 750,
                dataFeed: body.dataFeed,
              });
              for (const sym of body.symbols) {
                const refreshed = deps.quantDb!.getOhlcvBars(sym, body.timeframe, 1500);
                barsBySymbol[sym] = ohlcvRowsToClosedBars(refreshed, intervalMs);
              }
            } catch (syncErr: any) {
              console.warn(
                `[EvolutionLab] Live OHLCV sync failed (${syncErr?.message ?? syncErr}); continuing with locally cached SQLite bars.`
              );
            }
          }

          const totalAvailableBars = Object.values(barsBySymbol).reduce((acc, b) => acc + b.length, 0);
          if (totalAvailableBars < 120) {
            const err: any = new Error(
              `Insufficient closed OHLCV bars in SQLite for ${body.timeframe} (${totalAvailableBars} total across ${body.symbols.join(', ')}). Sync historical bars first.`
            );
            err.code = 'INSUFFICIENT_CLOSED_OHLCV_BARS';
            throw err;
          }

          // 3. Build seed genomes (Pine source, parent strategy, and/or multi-paradigm archetypes)
          const seedGenomes: HermesGenomeV2[] = [];
          let pineCompileWarnings: string[] = [];

          if (body.pineSource && body.pineSource.trim().length > 0) {
            const compiled = compilePineScriptToGenomeV2(body.pineSource, {
              timeframe: body.timeframe,
              originMode: body.mode === 'PINE_FIDELITY' ? 'PINE_FIDELITY' : 'PINE_STRUCTURAL',
            });
            pineCompileWarnings = [...compiled.warnings];
            if (!compiled.compiledOk) {
              const err: any = new Error(`Pine Script compilation failed: ${compiled.errors.join('; ')}`);
              err.code = 'PINE_COMPILE_FAILED';
              throw err;
            }
            seedGenomes.push(compiled.genome);
          }

          if (body.parentStrategyId !== undefined) {
            const parent = deps.getStrategyById(body.parentStrategyId);
            if (parent) {
              if (parent.pine_source && parent.pine_source.trim().length > 20 && !body.pineSource) {
                const compiledParent = compilePineScriptToGenomeV2(parent.pine_source, {
                  timeframe: body.timeframe,
                  strategyNameHint: parent.name,
                  originMode: body.mode === 'PINE_FIDELITY' ? 'PINE_FIDELITY' : 'PINE_STRUCTURAL',
                });
                if (compiledParent.compiledOk) {
                  seedGenomes.push(compiledParent.genome);
                }
              }
              seedGenomes.push(
                upgradeLegacyParamsToGenomeV2({
                  id: parent.id,
                  name: parent.name,
                  timeframe: toGenomeV2Timeframe(body.timeframe),
                  params: parent.params,
                  weights: parent.weights,
                })
              );
            }
          }

          if (body.mode !== 'PINE_FIDELITY' || seedGenomes.length === 0) {
            seedGenomes.push(...createPresetGenomeV2Archetypes(body.timeframe));
          }

          // 4. Execute Hybrid NSGA-II + SHADE DE + MAP-Elites off-thread in QuantWorkerPool (fallback in-process in unit tests)
          const trialCountBefore = deps.store.getTrialCount('global');
          const evoPayload = {
            barsBySymbol,
            timeframe: body.timeframe,
            costSchedule,
            seedGenomes,
            mode: body.mode as EvolutionSearchMode,
            generations: body.generations,
            populationSize: body.populationSize,
            minOosTrades: body.minOosTrades,
            seed: body.seed,
            trialCountBefore,
            nowUtcMs: nowMs,
          };

          const report: SerializedHybridEvolutionRunReport = deps.quantWorkerPool
            ? await deps.quantWorkerPool.runGenomeV2Evolution(evoPayload, { timeoutMs: 90_000 })
            : (() => {
                const raw = runHybridGenomeV2Evolution(evoPayload);
                return {
                  ...raw,
                  paretoFront: raw.paretoFront.map(({ barNetReturns: _b, ...rest }) => rest),
                  allCandidates: raw.allCandidates.map(({ barNetReturns: _b, ...rest }) => rest),
                };
              })();

          // 5. Permanently record unique trial count N (never resets across runs)
          if (report.uniqueGenomesEvaluated > 0) {
            deps.store.incrementTrialCount(
              report.uniqueGenomesEvaluated,
              `genome_v2:${body.mode}:${body.timeframe}`,
              'global'
            );
          }

          // 6. Persist Schema v5 batch atomically in SQLite (including true 20% Sealed Holdout metrics)
          deps.quantDb!.saveGenomeV2EvolutionBatch({
            run: {
              runId: report.runId,
              mode: report.mode,
              timeframe: report.timeframe,
              symbols: report.symbols,
              generations: report.generationsRequested,
              populationSize: report.populationSize,
              uniqueEvaluated: report.uniqueGenomesEvaluated,
              duplicateAstSkips: report.duplicateAstSkips,
              trialCountBefore: report.trialCountBefore,
              trialCountAfter: report.trialCountAfter,
              pboValue: report.pboSummary.pbo,
              pboStatus: report.pboSummary.status,
              adaptiveEscalations: report.adaptiveEscalations,
              bestCandidateId: report.bestCandidateId,
              telemetryJson: JSON.stringify(report.generationTelemetry),
              createdAtUtc: report.createdAtUtc,
            },
            candidates: report.allCandidates.map((c) => ({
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
              holdoutSharpe: c.holdout?.evaluated ? c.holdout.loAdjustedSharpe : null,
              holdoutTrades: c.holdout?.evaluated ? c.holdout.trades : null,
              holdoutWinRate: c.holdout?.evaluated ? c.holdout.winRate : null,
              holdoutJson: c.holdout ? JSON.stringify(c.holdout) : null,
              paretoRank: c.paretoRank,
              crowdingDistance: Number.isFinite(c.crowdingDistance) ? c.crowdingDistance : 999999,
              regimeNiche: c.regimeNiche,
              horizonNiche: c.horizonNiche,
              astNodeCount: c.astNodeCount,
              productionEligible: c.productionEligible,
              unmetGatesJson: JSON.stringify(c.unmetGates),
            })),
            mapElites: report.mapElitesArchive,
          });

          // 7. OD-4 Option B: Stage eligible champions ONLY as STAGED_AWAITING_APPROVAL with TRUE Sealed Holdout Sharpe!
          let stagedCount = 0;
          for (const c of report.allCandidates) {
            if (c.productionEligible && c.pboValue !== null && c.holdout?.passedHoldoutGate) {
              try {
                deps.quantDb!.stageEvolutionChampion({
                  championId: c.candidateId,
                  strategyId: c.genome.archetype,
                  timeframe: c.genome.timeframe,
                  paramsJson: JSON.stringify({
                    genomeId: c.genome.genomeId,
                    astHash: c.genome.astHash,
                    exitRisk: c.genome.exitRisk,
                  }),
                  weightsJson: JSON.stringify({
                    regime: c.genome.regime,
                    mtf: c.genome.mtfContext,
                  }),
                  pbo: c.pboValue,
                  dsr: Math.max(0, Math.min(1, c.dsrProbability)),
                  holdoutSharpe: c.holdout.loAdjustedSharpe,
                  holdoutEvaluatedAtUtc: report.createdAtUtc,
                });
                deps.quantDb!.attachGenomeV2ToChampion(
                  c.candidateId,
                  JSON.stringify(c.genome),
                  c.plateau.stabilityScore,
                  c.exportedPineV5
                );
                stagedCount++;
              } catch (stageErr: any) {
                if (!/UNIQUE constraint|already exists/i.test(String(stageErr?.message ?? ''))) {
                  console.warn(`[EvolutionLab] Failed staging champion ${c.candidateId}: ${stageErr?.message ?? stageErr}`);
                }
              }
            }
          }

          return { report, stagedCount, pineCompileWarnings };
        });

        return res.status(201).json({
          success: true,
          approvalPolicy: 'OPERATOR_APPROVAL_REQUIRED_OD4_B',
          executedInWorkerPool: Boolean(deps.quantWorkerPool),
          stagedCount: result.stagedCount,
          pineCompileWarnings: result.pineCompileWarnings,
          run: result.report,
        });
      } catch (err: any) {
        const statusCode =
          err?.code === 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED'
            ? 409
            : err?.code === 'INSUFFICIENT_CLOSED_OHLCV_BARS' || err?.code === 'PINE_COMPILE_FAILED'
            ? 422
            : 500;
        return res.status(statusCode).json({
          success: false,
          code: err?.code ?? 'GENOME_V2_EVOLUTION_FAILED',
          error: err?.message ?? 'Genome v2 evolution run failed.',
        });
      }
    }
  );

  // --------------------------------------------------------------------------
  // Legacy Stage 4B Run Endpoint (Preserved for Backwards Compatibility)
  // --------------------------------------------------------------------------

  router.post(
    '/run',
    deps.strictRateLimiter,
    deps.auth.requireAuthMiddleware(),
    validateBody(runLabBodySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof runLabBodySchema>;

      let canonicalTf: CanonicalTimeframe;
      try {
        canonicalTf = normalizeCanonicalTimeframe(body.timeframe);
      } catch (err: any) {
        return res.status(400).json({
          success: false,
          code: err?.code ?? 'UNSUPPORTED_TIMEFRAME',
          error: err?.message ?? 'Unsupported timeframe.',
        });
      }

      const parent = deps.getStrategyById(body.parentStrategyId);
      if (!parent) {
        return res.status(404).json({
          success: false,
          code: 'PARENT_STRATEGY_NOT_FOUND',
          error: `Parent strategy #${body.parentStrategyId} was not found.`,
        });
      }

      const costConfig =
        body.costMode === 'test_fixture'
          ? createTestFixtureCostConfig({
              makerFeeBps: 2,
              takerFeeBps: 4,
              spreadBpsBySymbol: { 'BTC/USDT': 1.5, 'ETH/USDT': 2.0, 'SOL/USDT': 3.0 },
              slippageBpsBySymbol: { 'BTC/USDT': 1.0, 'ETH/USDT': 1.5, 'SOL/USDT': 2.0 },
            })
          : createDefaultBlockedCostConfig();

      try {
        const result = await withNamedLock('stage4b_evolution_lab_run', async () => {
          const symbols = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
          const bundle: TrustedCandleBundle =
            body.dataFeed === 'binance_testnet'
              ? await deps.binanceTestnetAdapter.fetchTrustedCandleBundle({
                  symbols,
                  timeframe: canonicalTf,
                  limit: 250,
                })
              : await deps.binanceLiveAdapter.fetchTrustedCandleBundle({
                  symbols,
                  timeframe: canonicalTf,
                  limit: 250,
                });

          return runIsolatedEvolutionLabBatch({
            store: deps.store,
            parent,
            bundle,
            costConfig,
            securityPosture: deps.getSecurityPosture(),
            candidateCount: body.candidateCount,
            seed: body.seed,
            enableRemoteAdvisory: body.enableRemoteAdvisory,
          });
        });

        // OD-4 Option B: Stage eligible legacy candidates conservatively (never fabricate PBO=0)
        if (deps.quantDb) {
          for (const c of result.candidates) {
            if (c.productionEligible) {
              try {
                const upgraded = upgradeLegacyParamsToGenomeV2({
                  name: c.name,
                  timeframe: toGenomeV2Timeframe(result.timeframe),
                  params: c.params ?? {},
                  weights: c.weights ?? {},
                });
                deps.quantDb.stageEvolutionChampion({
                  championId: c.candidateId,
                  strategyId: String(result.parentStrategyId),
                  timeframe: result.timeframe,
                  paramsJson: JSON.stringify(c.params ?? {}),
                  weightsJson: JSON.stringify(c.weights ?? {}),
                  pbo: 0.5, // Legacy batch lacks CSCV matrix; use conservative boundary rather than fake 0
                  dsr: Math.max(0, Math.min(1, c.deflatedSharpe.deflatedSharpeProbability ?? 0)),
                  holdoutSharpe: c.loSharpe.loAdjustedAnnualizedSharpe ?? 0,
                  holdoutEvaluatedAtUtc: result.createdAtUtc,
                });
                deps.quantDb.attachGenomeV2ToChampion(
                  c.candidateId,
                  JSON.stringify(upgraded),
                  0,
                  exportGenomeV2ToPineScript(upgraded, 5)
                );
              } catch {
                // Already staged or non-fatal duplicate
              }
            }
          }
        }

        return res.status(201).json({
          success: true,
          approvalPolicy: 'OPERATOR_APPROVAL_REQUIRED_OD4_B',
          run: {
            runId: result.runId,
            parentStrategyId: result.parentStrategyId,
            timeframe: result.timeframe,
            dataSource: result.dataSource,
            costMode: result.costMode,
            trialCountBefore: result.trialCountBefore,
            trialCountAfter: result.trialCountAfter,
            bestCandidateId: result.bestCandidateId,
            createdAtUtc: result.createdAtUtc,
            candidates: result.candidates.map((c) => ({
              candidateId: c.candidateId,
              name: c.name,
              oosTrades: c.walkForward.totalOosTrades,
              oosWinRate: c.walkForward.netWinRate,
              sampleGateStatus: c.walkForward.status,
              deflatedSharpe: c.deflatedSharpe,
              loSharpe: c.loSharpe,
              ledgerConserved: c.ledgerConserved,
              ledgerEndingBalance: c.ledgerEndingBalance,
              productionEligible: c.productionEligible,
              verdictHash: c.hybridReport.deterministicVerdict.verdictHash,
              advisoryStatus: c.hybridReport.advisoryStatus,
            })),
          },
        });
      } catch (err: any) {
        const statusCode =
          err?.code === 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED' ? 409 : 502;
        return res.status(statusCode).json({
          success: false,
          code: err?.code ?? 'EVOLUTION_LAB_RUN_FAILED',
          error: err?.message ?? 'Evolution Lab run failed.',
        });
      }
    }
  );

  // --------------------------------------------------------------------------
  // Unified Champion Promotion (Genome v2 + Legacy Lab, OD-4 Option B)
  // --------------------------------------------------------------------------

  router.post(
    '/promote/:candidateId',
    deps.strictRateLimiter,
    deps.auth.requireAuthMiddleware(),
    async (req: Request, res: Response) => {
      const candidateId = String(req.params.candidateId || '').trim();
      if (!/^[A-Za-z0-9_-]{6,100}$/.test(candidateId)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CANDIDATE_ID',
          error: 'Malformed candidateId.',
        });
      }

      const bodyCheck = promoteBodySchema.safeParse(req.body ?? {});
      const approvedBy =
        bodyCheck.success && bodyCheck.data?.approvedBy ? bodyCheck.data.approvedBy : 'operator';

      // 1. Check Genome v2 records first (primary unified path)
      const gv2 = deps.quantDb?.getGenomeV2RecordByCandidateId(candidateId) ?? null;
      if (gv2 && deps.quantDb) {
        const posture = deps.getSecurityPosture();
        const reasons: string[] = [];
        if (!posture.allSecurityPrerequisitesMet) {
          reasons.push('SECURITY_POSTURE_BLOCKED: One or more Stage 3 security prerequisites are unmet.');
        }
        const pboVal = gv2.pbo_value !== null && gv2.pbo_value !== undefined ? Number(gv2.pbo_value) : null;
        const pboStatus = String(gv2.pbo_status ?? 'UNKNOWN');
        const dsr = Number(gv2.dsr_probability ?? 0);
        const plateau = Number(gv2.plateau_stability ?? 0);
        const loSharpe = Number(gv2.lo_adjusted_sharpe ?? 0);
        const eligible = Number(gv2.production_eligible) === 1;
        const holdoutSharpeStored =
          gv2.holdout_sharpe !== null && gv2.holdout_sharpe !== undefined
            ? Number(gv2.holdout_sharpe)
            : null;
        let holdoutObj: { evaluated?: boolean; passedHoldoutGate?: boolean; loAdjustedSharpe?: number; trades?: number } | null = null;
        try {
          holdoutObj = gv2.holdout_json ? JSON.parse(String(gv2.holdout_json)) : null;
        } catch {
          holdoutObj = null;
        }

        let unmetStored: string[] = [];
        try {
          unmetStored = JSON.parse(String(gv2.unmet_gates_json ?? '[]'));
        } catch {
          unmetStored = [];
        }

        if (!eligible) {
          reasons.push(...(unmetStored.length > 0 ? unmetStored : ['GENOME_V2_NOT_PRODUCTION_ELIGIBLE']));
        }
        if (pboStatus !== 'OK' || pboVal === null || pboVal > 0.5) {
          reasons.push(`REAL_PBO_GATE_FAILED (status=${pboStatus}, pbo=${pboVal ?? 'null'})`);
        }
        if (dsr < 0.95) {
          reasons.push(`DSR_BELOW_0_95 (${dsr.toFixed(4)})`);
        }
        if (plateau < 0.5) {
          reasons.push(`PLATEAU_STABILITY_BELOW_50PCT (${(plateau * 100).toFixed(0)}%)`);
        }
        if (loSharpe <= 0) {
          reasons.push(`NON_POSITIVE_LO_SHARPE (${loSharpe.toFixed(3)})`);
        }
        if (!holdoutObj || !holdoutObj.evaluated || !holdoutObj.passedHoldoutGate || holdoutSharpeStored === null || holdoutSharpeStored <= 0) {
          reasons.push(
            `SEALED_HOLDOUT_GATE_FAILED (sharpe=${holdoutSharpeStored !== null ? holdoutSharpeStored.toFixed(3) : 'unverified'})`
          );
        }

        // Promotion-time re-verification of active, unexpired, live-book-calibrated cost schedules (P1-01)
        const nowPromoteMs = Date.now();
        let requiredSymbols: string[] = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'];
        try {
          const parentRun = gv2.run_id ? deps.quantDb.getGenomeV2RunById(String(gv2.run_id)) : null;
          if (parentRun?.symbols_json) {
            const parsedSyms = JSON.parse(String(parentRun.symbols_json));
            if (Array.isArray(parsedSyms) && parsedSyms.length > 0) {
              requiredSymbols = parsedSyms.map((s: unknown) => String(s).trim().toUpperCase());
            }
          }
        } catch {
          // Retain default core symbols
        }

        for (const sym of requiredSymbols) {
          const binanceCheck = deps.quantDb.resolveVerifiedCostSchedule({
            symbol: sym,
            exchange: 'BINANCE',
            marketType: 'SPOT',
            nowUtcMs: nowPromoteMs,
            requireLiveBookCalibration: true,
          });
          const bybitCheck = deps.quantDb.resolveVerifiedCostSchedule({
            symbol: sym,
            exchange: 'BYBIT',
            marketType: 'SPOT',
            nowUtcMs: nowPromoteMs,
            requireLiveBookCalibration: true,
          });
          const bybitPerpCheck = deps.quantDb.resolveVerifiedCostSchedule({
            symbol: sym,
            exchange: 'BYBIT',
            marketType: 'PERP',
            nowUtcMs: nowPromoteMs,
            requireLiveBookCalibration: true,
          });
          if (!binanceCheck.valid && !bybitCheck.valid && !bybitPerpCheck.valid) {
            reasons.push(
              `COST_SCHEDULE_REVERIFICATION_FAILED (${sym}: binance=${binanceCheck.reasonCode}, bybit=${bybitCheck.reasonCode})`
            );
          }
        }

        const driftSummary = deps.quantDb.getExecutionCostForensicsSummary(undefined, 100);
        if (driftSummary.hasActiveDriftAlert) {
          reasons.push(
            `EXECUTION_COST_DRIFT_HALT (meanDrift=${driftSummary.meanDriftBps.toFixed(2)}bps, alerts=${driftSummary.driftAlertCount})`
          );
        }

        const uniqueReasons = Array.from(new Set(reasons));
        if (uniqueReasons.length > 0) {
          return res.status(409).json({
            success: false,
            code: 'PROMOTION_BLOCKED_BY_SAFETY_GATES',
            decision: {
              allowed: false,
              candidateId,
              blockingReasons: uniqueReasons,
            },
          });
        }

        try {
          deps.quantDb.stageEvolutionChampion({
            championId: candidateId,
            strategyId: String(gv2.archetype ?? 'GENOME_V2'),
            timeframe: String(gv2.timeframe ?? '1h'),
            paramsJson: JSON.stringify({
              genomeId: gv2.genome_id,
              astHash: gv2.ast_hash,
            }),
            weightsJson: JSON.stringify({
              regimeNiche: gv2.regime_niche,
              horizonNiche: gv2.horizon_niche,
            }),
            pbo: pboVal!,
            dsr: Math.max(0, Math.min(1, dsr)),
            holdoutSharpe: holdoutSharpeStored!,
            holdoutEvaluatedAtUtc: String(gv2.created_at_utc),
          });
        } catch (stageErr: any) {
          if (!/UNIQUE constraint|already exists/i.test(String(stageErr?.message ?? ''))) {
            console.warn(`[EvolutionLab] Pre-approval stage note for ${candidateId}: ${stageErr?.message ?? stageErr}`);
          }
        }
        deps.quantDb.attachGenomeV2ToChampion(
          candidateId,
          String(gv2.genome_json),
          plateau,
          String(gv2.exported_pine_v5 ?? '')
        );
        const approvedChampion = deps.quantDb.approveEvolutionChampion(candidateId, approvedBy);

        return res.json({
          success: true,
          decision: {
            allowed: true,
            candidateId,
            blockingReasons: [],
            verifiedMetrics: {
              pbo: pboVal,
              dsr,
              plateauStability: plateau,
              loAdjustedSharpe: loSharpe,
              sealedHoldoutSharpe: holdoutSharpeStored,
            },
          },
          approvedChampion,
          message:
            'Genome v2 candidate passed all real CSCV PBO, DSR, ±10% plateau, and 20% sealed holdout gates and is now APPROVED_ACTIVE in evolution_champions.',
        });
      }

      // 2. Fallback: Legacy Stage 4B lab candidate
      const candidate = deps.store.getLabCandidateById(candidateId);
      if (!candidate) {
        return res.status(404).json({
          success: false,
          code: 'CANDIDATE_NOT_FOUND',
          error: `Evolution Lab candidate '${candidateId}' not found.`,
        });
      }

      const decision = evaluateCandidatePromotionEligibility({
        candidate,
        securityPosture: deps.getSecurityPosture(),
      });

      if (!decision.allowed) {
        return res.status(409).json({
          success: false,
          code: 'PROMOTION_BLOCKED_BY_SAFETY_GATES',
          decision,
        });
      }

      let approvedChampion = null;
      if (deps.quantDb) {
        try {
          deps.quantDb.stageEvolutionChampion({
            championId: candidate.candidateId,
            strategyId: candidate.name,
            timeframe: candidate.timeframe,
            paramsJson: candidate.paramsJson,
            weightsJson: candidate.weightsJson,
            pbo: 0.5,
            dsr: Math.max(0, Math.min(1, candidate.deflatedSharpeProb ?? 0)),
            holdoutSharpe: candidate.loAdjustedSharpe ?? 0,
            holdoutEvaluatedAtUtc: candidate.createdAtUtc,
          });
        } catch {
          // Already staged; proceed to operator approval
        }
        approvedChampion = deps.quantDb.approveEvolutionChampion(candidate.candidateId, approvedBy);
      }

      return res.json({
        success: true,
        decision,
        approvedChampion,
        message: 'Candidate passed all promotion gates and is now APPROVED_ACTIVE in evolution_champions.',
      });
    }
  );

  return router;
}
