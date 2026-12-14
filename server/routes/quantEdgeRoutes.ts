import crypto from 'node:crypto';
import express, { Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { z } from 'zod';
import { BinanceSpotLiveReadOnlyAdapter, BinanceLiveKlineInterval } from '../../src/engine/binanceLiveAdapter.js';
import { BybitCategory, BybitV5ReadOnlyAdapter } from '../../src/engine/bybitLiveAdapter.js';
import { redactSecrets, validateBody } from '../../src/server/security.js';
import { QuantDatabase, OhlcvBarRow } from '../db/database.js';
import { QuiescenceError, UnifiedBackupService } from '../db/quiescenceBackup.js';
import { computeConservativeSlippageBps, getTimeframeMs } from '../quant/genomeEvaluator.js';
import { HermesGenomeV2, validateGenomeV2 } from '../quant/genomeV2.js';
import { evaluateHermesSentinel } from '../quant/hermesSentinel.js';
import { runAdversarialStressSuite } from '../quant/adversarialValidation.js';
import { computeHrpPortfolioRisk } from '../quant/portfolio.js';
import { synchronizeMultiSymbolClosedBars } from '../quant/signalEngine.js';
import { AssetClass, OhlcBarInput } from '../quant/volatility.js';
import { QuantWorkerPool } from '../workers/quantPool.js';

const ohlcBarSchema = z
  .object({
    ts_utc: z.number().finite().int().positive(),
    open: z.number().finite().positive(),
    high: z.number().finite().positive(),
    low: z.number().finite().positive(),
    close: z.number().finite().positive(),
    volume: z.number().finite().min(0).default(0),
  })
  .refine((b) => b.high >= b.low, {
    message: 'OHLC bar invalid: high must be >= low.',
  });

const validateStrategyBodySchema = z
  .object({
    strategyId: z.string().trim().min(1).max(120),
    symbol: z.string().trim().min(3).max(24).default('BTC/USDT'),
    timeframe: z.enum(['15m', '30m', '1h', '4h', '1d']).default('15m'),
    assetClass: z.enum(['EQUITY', 'ETF', 'FUTURES', 'FX', 'CRYPTO']).default('CRYPTO'),
    params: z.record(z.string(), z.unknown()).default({}),
    bars: z.array(ohlcBarSchema).min(60).max(2000).optional(),
    volWindow: z.number().int().min(5).max(120).default(21),
    volEstimator: z
      .enum(['AUTO', 'YANG_ZHANG', 'GARMAN_KLASS', 'ROGERS_SATCHELL', 'EWMA'])
      .default('AUTO'),
    sigmaTarget: z.number().finite().min(0.02).max(1.0).default(0.15),
    maxLeverage: z.number().finite().min(0.1).max(5.0).default(2.0),
    noTradeBand: z.number().finite().min(0.01).max(0.5).default(0.15),
    kCusum: z.number().finite().min(0.25).max(5.0).default(1.25),
    ptMult: z.number().finite().min(0.5).max(6.0).default(2.0),
    slMult: z.number().finite().min(0.5).max(6.0).default(1.5),
    horizonBars: z.number().int().min(2).max(100).default(12),
    commissionBps: z.number().finite().min(0).max(100).default(4),
    quotedSpreadBps: z.number().finite().min(0).max(100).default(2),
    advUsd: z.number().finite().min(1000).max(1e12).default(250_000_000),
    orderNotionalUsd: z.number().finite().min(10).max(1e9).default(25_000),
    hmmTemperatureTau: z.number().finite().min(0.5).max(5.0).default(1.5),
    cpcvGroupsN: z.number().int().min(4).max(8).default(6),
    cpcvTestGroupsK: z.number().int().min(1).max(3).default(2),
    marketType: z.enum(['SPOT', 'PERP']).default('SPOT'),
    exchange: z.string().trim().min(2).max(32).default('BINANCE'),
    fundingRateBps8h: z.number().finite().min(-100).max(100).default(0),
    costScheduleVerified: z.boolean().default(false),
  })
  .strict();

const calibrateCostScheduleSchema = z
  .object({
    symbol: z.string().trim().min(3).max(24),
    exchange: z.enum(['BINANCE', 'BYBIT']).default('BINANCE'),
    marketType: z.enum(['SPOT', 'PERP']).default('SPOT'),
    makerFeeBps: z.number().finite().min(0).max(500),
    takerFeeBps: z.number().finite().min(0).max(500),
    fundingRateBps8h: z.number().finite().min(-100).max(100).default(0),
    verifiedBy: z.string().trim().min(2).max(80).default('operator'),
    allowOfflineManual: z.boolean().default(false),
    quotedSpreadBps: z.number().finite().min(0).max(500).optional(),
    advUsd: z.number().finite().min(1000).max(1e12).optional(),
  })
  .strict();

const sentinelAuditBodySchema = z
  .object({
    symbol: z.string().trim().min(3).max(24),
    side: z.enum(['BUY', 'SELL']),
    timeframe: z.enum(['15m', '30m', '1h', '2h', '4h', '1d']).default('1h'),
    exchange: z.enum(['BINANCE', 'BYBIT']).default('BINANCE'),
    marketType: z.enum(['SPOT', 'PERP']).default('SPOT'),
    entryPrice: z.number().finite().positive(),
    takeProfitPrice: z.number().finite().positive(),
    stopLossPrice: z.number().finite().positive(),
    atr14: z.number().finite().positive(),
    calibratedWinProb: z.number().finite().min(0.01).max(0.99),
    probabilityIsCalibrated: z.boolean().default(true),
    regimeAllowed: z.boolean().default(true),
    hmmPStress: z.number().finite().min(0).max(1).default(0.15),
    hrpEntryAllowed: z.boolean().default(true),
    hrpMultiplier: z.number().finite().min(0).max(2).default(1.0),
    orderNotionalUsd: z.number().finite().min(10).max(1e8).default(10_000),
  })
  .strict();

const adversarialStressBodySchema = z
  .object({
    candidateId: z.string().trim().min(6).max(120),
    exchange: z.enum(['BINANCE', 'BYBIT']).default('BINANCE'),
    marketType: z.enum(['SPOT', 'PERP']).default('SPOT'),
    symbols: z.array(z.string().trim().min(3).max(24)).min(1).max(6).default(['BTC/USDT', 'ETH/USDT', 'SOL/USDT']),
  })
  .strict();

const syncOhlcvBodySchema = z
  .object({
    timeframe: z.enum(['15m', '30m', '1h', '4h', '1d']).default('15m'),
    limit: z.number().int().min(60).max(300).default(160),
    symbols: z.array(z.string().trim().min(3).max(24)).min(1).max(12).optional(),
  })
  .strict();

const hrpAllocationBodySchema = z
  .object({
    assetNames: z.array(z.string().trim().min(1).max(80)).min(2).max(30),
    returnSeriesList: z
      .array(z.array(z.number().finite()).min(10).max(2000))
      .min(2)
      .max(30),
  })
  .strict()
  .refine((d) => d.assetNames.length === d.returnSeriesList.length, {
    message: 'assetNames length must match returnSeriesList length.',
  });

const ALLOWED_TIMEFRAMES: Readonly<Record<string, BinanceLiveKlineInterval>> = {
  '15m': '15m',
  '15 min': '15m',
  '30m': '30m',
  '30 min': '30m',
  '1h': '1h',
  '60 min': '1h',
  '4h': '4h',
  '1d': '1d',
};

export const TRACKED_QUANT_SYMBOLS: readonly string[] = Object.freeze([
  'BTC/USDT',
  'ETH/USDT',
  'SOL/USDT',
  'BNB/USDT',
  'XRP/USDT',
  'ADA/USDT',
  'AVAX/USDT',
  'DOGE/USDT',
  'LINK/USDT',
]);

const ALLOWED_SYMBOLS = new Set<string>(TRACKED_QUANT_SYMBOLS);

export interface QuantEdgeRouterDeps {
  quantDb: QuantDatabase;
  quantPool: QuantWorkerPool;
  binanceLiveAdapter: BinanceSpotLiveReadOnlyAdapter;
  bybitLiveAdapter?: BybitV5ReadOnlyAdapter;
  strictRateLimiter: express.RequestHandler;
  requireAuth?: express.RequestHandler;
  requireAuthForReads?: boolean;
  unifiedBackupService?: UnifiedBackupService;
  getStrategyCount: () => number;
  getUnifiedTrialCount?: () => number;
  syncTrialCountFloor?: (minCount: number, strategyName: string) => void;
}

export async function syncTrackedSymbolsOhlcv(params: {
  quantDb: QuantDatabase;
  binanceLiveAdapter: BinanceSpotLiveReadOnlyAdapter;
  timeframe?: BinanceLiveKlineInterval;
  limit?: number;
  symbols?: readonly string[];
}): Promise<{
  timeframe: BinanceLiveKlineInterval;
  syncedSymbols: string[];
  failedSymbols: Array<{ symbol: string; error: string }>;
  totalBarsUpserted: number;
}> {
  const tf: BinanceLiveKlineInterval = params.timeframe ?? '15m';
  const limit = Math.max(60, Math.min(300, Math.floor(params.limit ?? 160)));
  const targets = (params.symbols ?? TRACKED_QUANT_SYMBOLS)
    .map((s) => s.trim().toUpperCase())
    .filter((s) => ALLOWED_SYMBOLS.has(s));

  const syncedSymbols: string[] = [];
  const failedSymbols: Array<{ symbol: string; error: string }> = [];
  let totalBarsUpserted = 0;

  for (const symbol of targets) {
    try {
      const { bars: rawKlines } = await params.binanceLiveAdapter.getLiveKlines(symbol, tf, limit);
      const closedKlines = rawKlines.filter((k) => k.isClosed);
      const rows: OhlcvBarRow[] = closedKlines.map((k) => ({
        symbol,
        timeframe: tf,
        ts_utc: k.openTimeMs,
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.volume,
      }));
      const validated = z.array(ohlcBarSchema).parse(rows);
      if (validated.length > 0) {
        totalBarsUpserted += params.quantDb.upsertOhlcvBars(
          validated.map((b) => ({ ...b, symbol, timeframe: tf }))
        );
        syncedSymbols.push(symbol);
      }
    } catch (err: any) {
      failedSymbols.push({
        symbol,
        error: redactSecrets(err?.message || 'Failed to sync klines'),
      });
    }
  }

  return { timeframe: tf, syncedSymbols, failedSymbols, totalBarsUpserted };
}

export function createQuantEdgeRouter(deps: QuantEdgeRouterDeps): Router {
  const router = express.Router();
  const authGuard: express.RequestHandler =
    deps.requireAuth ?? ((_req, _res, next) => next());
  const readAuthGuard: express.RequestHandler =
    deps.requireAuthForReads && deps.requireAuth
      ? deps.requireAuth
      : ((_req, _res, next) => next());

  const quantComputeLimiter = rateLimit({
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'QUANT_RATE_LIMIT_EXCEEDED',
      error: 'Too many quantitative compute requests. Please retry shortly.',
    },
  });

  async function fetchLiveOhlcOrDbCache(
    symbol: string,
    tf: BinanceLiveKlineInterval,
    limit: number = 240
  ): Promise<{ bars: OhlcBarInput[]; source: string }> {
    try {
      const { bars: rawKlines, endpointHost } = await deps.binanceLiveAdapter.getLiveKlines(
        symbol,
        tf,
        limit
      );
      const closedKlines = rawKlines.filter((k) => k.isClosed);
      const bars: OhlcvBarRow[] = closedKlines.map((k) => ({
        symbol,
        timeframe: tf,
        ts_utc: k.openTimeMs,
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.volume,
      }));
      // Validate external exchange response via Zod before persisting
      const validated = z.array(ohlcBarSchema).parse(bars);
      deps.quantDb.upsertOhlcvBars(
        validated.map((b) => ({ ...b, symbol, timeframe: tf }))
      );
      return { bars: validated, source: `Binance Spot Live (${endpointHost})` };
    } catch {
      const cached = deps.quantDb.getOhlcvBars(symbol, tf, limit);
      if (cached.length >= 60) {
        return { bars: cached, source: 'SQLite WAL Historical OHLCV Cache' };
      }
      const err: any = new Error(
        `Live market OHLCV feed unavailable for ${symbol} (${tf}) and no cached history exists.`
      );
      err.code = 'DATA_UNAVAILABLE';
      throw err;
    }
  }

  /**
   * GET /api/quant/edge-diagnostics?symbol=BTC/USDT&timeframe=15m&assetClass=CRYPTO
   * Runs all 6 institutional quant engines off the event loop in the Worker Thread Pool.
   */
  router.get('/edge-diagnostics', readAuthGuard, quantComputeLimiter, async (req: Request, res: Response) => {
    const rawSymbol = String(req.query.symbol || 'BTC/USDT').trim().toUpperCase();
    const rawTf = String(req.query.timeframe || '15m').trim().toLowerCase();
    const rawAssetClass = String(req.query.assetClass || 'CRYPTO').trim().toUpperCase();

    if (!ALLOWED_SYMBOLS.has(rawSymbol)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_SYMBOL',
        error: `Unsupported symbol '${rawSymbol}'.`,
      });
    }
    const tf = ALLOWED_TIMEFRAMES[rawTf];
    if (!tf) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TIMEFRAME',
        error: `Unsupported timeframe '${rawTf}'. Allowed: 15m, 30m, 1h, 4h, 1d.`,
      });
    }
    const assetClass: AssetClass = (['EQUITY', 'ETF', 'FUTURES', 'FX', 'CRYPTO'].includes(rawAssetClass)
      ? rawAssetClass
      : 'CRYPTO') as AssetClass;

    try {
      const { bars, source } = await fetchLiveOhlcOrDbCache(rawSymbol, tf, 220);
      const trialCountN = Math.max(
        1,
        deps.getUnifiedTrialCount ? deps.getUnifiedTrialCount() : deps.quantDb.getResearchTrialCount(),
        deps.quantDb.getResearchTrialCount(),
        deps.getStrategyCount()
      );

      const costCheck = deps.quantDb.resolveVerifiedCostSchedule({
        symbol: rawSymbol,
        exchange: 'BINANCE',
        marketType: 'SPOT',
      });
      const verifiedSchedule = costCheck.valid ? costCheck.row : null;
      const report = await deps.quantPool.runEdgePipeline(
        {
          symbol: rawSymbol,
          timeframe: tf,
          assetClass,
          bars,
          trialCountN,
          commissionBps: verifiedSchedule?.taker_fee_bps,
          quotedSpreadBps: verifiedSchedule?.quoted_spread_bps,
          advUsd: verifiedSchedule?.adv_usd,
          fundingRateBps8h: verifiedSchedule?.funding_rate_bps_8h ?? 0,
          costScheduleVerified: costCheck.valid,
        },
        { timeoutMs: 25_000 }
      );

      // Persist causal HMM probabilities immutably (INSERT OR IGNORE; old rows NEVER overwritten)
      if (report.hmmRegime.recentHistory.length > 0) {
        deps.quantDb.appendImmutableHmmRegimes(
          report.hmmRegime.recentHistory.map((pt) => ({
            symbol: rawSymbol,
            timeframe: tf,
            ts_utc: pt.ts_utc,
            p_calm: pt.pCalm,
            p_chop: pt.pChop,
            p_stress: pt.pStress,
            model_version: pt.modelVersion,
          }))
        );
      }

      return res.json({
        success: true,
        dataSource: source,
        verifiedCostSchedule: verifiedSchedule,
        costScheduleValidation: {
          valid: costCheck.valid,
          reasonCode: costCheck.reasonCode,
          staleWarning: costCheck.staleWarning,
          ageDays: costCheck.ageDays,
        },
        report,
        workerPool: deps.quantPool.getPoolMetrics(),
        dbStats: deps.quantDb.getStats(),
      });
    } catch (err: any) {
      const status = err?.code === 'DATA_UNAVAILABLE' ? 503 : 500;
      return res.status(status).json({
        success: false,
        code: err?.code ?? 'EDGE_DIAGNOSTICS_FAILED',
        error: redactSecrets(err?.message || 'Failed to compute quant edge diagnostics.'),
      });
    }
  });

  /**
   * POST /api/quant/validate-strategy
   * Executes worker-thread CPCV + PBO + DSR + MinBTL + Lo(2002) + Calibration validation
   * and tamper-proof logs EVERY trial (promoted or rejected) into `research_trials`.
   */
  router.post(
    '/validate-strategy',
    deps.strictRateLimiter,
    authGuard,
    validateBody(validateStrategyBodySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof validateStrategyBodySchema>;
      try {
        let bars: OhlcBarInput[];
        let dataSource: string;

        if (body.bars && body.bars.length >= 60) {
          bars = body.bars;
          dataSource = 'Caller-Supplied Validated OHLCV';
        } else {
          const tf = ALLOWED_TIMEFRAMES[body.timeframe] ?? '15m';
          const fetched = await fetchLiveOhlcOrDbCache(body.symbol, tf, 240);
          bars = fetched.bars;
          dataSource = fetched.source;
        }

        // Exact monotonic N including this new trial across all unified stores
        const currentUnifiedN = Math.max(
          deps.quantDb.getResearchTrialCount(),
          deps.getUnifiedTrialCount ? deps.getUnifiedTrialCount() : 0
        );
        const trialCountN = Math.max(1, currentUnifiedN + 1);

        // Cryptographic SHA-256 + 30-day TTL verified exchange cost schedule lookup (AT-07, OD-5 B)
        const costCheck = deps.quantDb.resolveVerifiedCostSchedule({
          symbol: body.symbol,
          exchange: body.exchange,
          marketType: body.marketType,
        });
        const verifiedSchedule = costCheck.valid ? costCheck.row : null;
        const effectiveCostVerified = costCheck.valid;

        const report = await deps.quantPool.runEdgePipeline(
          {
            symbol: body.symbol,
            timeframe: body.timeframe,
            assetClass: body.assetClass,
            bars,
            trialCountN,
            strategyParams: body.params,
            volWindow: body.volWindow,
            volEstimator: body.volEstimator,
            sigmaTarget: body.sigmaTarget,
            maxLeverage: body.maxLeverage,
            noTradeBand: body.noTradeBand,
            kCusum: body.kCusum,
            ptMult: body.ptMult,
            slMult: body.slMult,
            horizonBars: body.horizonBars,
            commissionBps: verifiedSchedule ? verifiedSchedule.taker_fee_bps : body.commissionBps,
            quotedSpreadBps: verifiedSchedule ? verifiedSchedule.quoted_spread_bps : body.quotedSpreadBps,
            advUsd: verifiedSchedule ? verifiedSchedule.adv_usd : body.advUsd,
            fundingRateBps8h: verifiedSchedule
              ? verifiedSchedule.funding_rate_bps_8h
              : body.fundingRateBps8h,
            orderNotionalUsd: body.orderNotionalUsd,
            hmmTemperatureTau: body.hmmTemperatureTau,
            cpcvGroupsN: body.cpcvGroupsN,
            cpcvTestGroupsK: body.cpcvTestGroupsK,
            costScheduleVerified: effectiveCostVerified,
          },
          { timeoutMs: 30_000 }
        );

        const trialId = `trial_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const { totalTrialsN: researchTrialsCount } = deps.quantDb.recordResearchTrial({
          trial_id: trialId,
          strategy_id: body.strategyId,
          params_json: JSON.stringify(body.params),
          created_at: report.generatedAtUtc,
          n_obs: report.validation.dsrAndMinBtl.nObs,
          per_bar_sr: report.validation.dsrAndMinBtl.perBarSr,
          ann_sr: report.validation.dsrAndMinBtl.annualizedSr,
          skew: report.validation.dsrAndMinBtl.skewnessGamma3,
          raw_kurt: report.validation.dsrAndMinBtl.rawKurtosisGamma4,
          net_sr_lo: report.validation.loSharpe.loAdjustedAnnualizedSr,
          cpcv_p10_sr: report.validation.cpcv.p10OosSr,
          pbo: report.validation.pbo.pbo,
          dsr: report.validation.dsrAndMinBtl.dsr,
          min_btl_years: report.validation.dsrAndMinBtl.minBtlYears,
          oos_brier: report.labelingAndCalibration.calibrationDiagnostics.brierScore,
          oos_ece: report.labelingAndCalibration.calibrationDiagnostics.ece10,
          promoted_status: report.validation.promotionVerdict.status,
        });

        if (report.hmmRegime.recentHistory.length > 0) {
          deps.quantDb.appendImmutableHmmRegimes(
            report.hmmRegime.recentHistory.map((pt) => ({
              symbol: body.symbol,
              timeframe: body.timeframe,
              ts_utc: pt.ts_utc,
              p_calm: pt.pCalm,
              p_chop: pt.pChop,
              p_stress: pt.pStress,
              model_version: pt.modelVersion,
            }))
          );
        }

        const totalTrialsN = Math.max(researchTrialsCount, trialCountN);
        deps.syncTrialCountFloor?.(totalTrialsN, body.strategyId);

        return res.status(201).json({
          success: true,
          trialId,
          totalTrialsN,
          dataSource,
          verifiedCostSchedule: verifiedSchedule,
          report,
        });
      } catch (err: any) {
        const status = err?.code === 'DATA_UNAVAILABLE' ? 503 : 500;
        return res.status(status).json({
          success: false,
          code: err?.code ?? 'STRATEGY_VALIDATION_FAILED',
          error: redactSecrets(err?.message || 'Strategy validation failed.'),
        });
      }
    }
  );

  /**
   * POST /api/quant/hrp-allocation
   * Runs Ledoit-Wolf + Hierarchical Risk Parity allocation off the event loop.
   */
  router.post(
    '/hrp-allocation',
    quantComputeLimiter,
    validateBody(hrpAllocationBodySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof hrpAllocationBodySchema>;
      try {
        const allocation = await deps.quantPool.runHrpAllocation(
          {
            assetNames: body.assetNames,
            returnSeriesList: body.returnSeriesList,
          },
          { timeoutMs: 20_000 }
        );
        return res.json({
          success: true,
          allocation,
          workerPool: deps.quantPool.getPoolMetrics(),
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          code: 'HRP_ALLOCATION_FAILED',
          error: redactSecrets(err?.message || 'HRP allocation failed.'),
        });
      }
    }
  );

  /**
   * GET /api/quant/trials?strategyId=...&limit=50
   */
  router.get('/trials', readAuthGuard, (req: Request, res: Response) => {
    const strategyId =
      typeof req.query.strategyId === 'string' && req.query.strategyId.trim().length > 0
        ? req.query.strategyId.trim()
        : undefined;
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const trials = deps.quantDb.listResearchTrials(limit, strategyId);
    const unifiedTrialsN = Math.max(
      deps.quantDb.getResearchTrialCount(),
      deps.getUnifiedTrialCount ? deps.getUnifiedTrialCount() : 0
    );
    return res.json({
      success: true,
      totalTrialsN: unifiedTrialsN,
      filteredCount: trials.length,
      trials,
    });
  });

  /**
   * GET /api/quant/hmm-history?symbol=BTC/USDT&timeframe=15m&limit=120
   */
  router.get('/hmm-history', readAuthGuard, (req: Request, res: Response) => {
    const symbol = String(req.query.symbol || 'BTC/USDT').trim().toUpperCase();
    const timeframe = String(req.query.timeframe || '15m').trim().toLowerCase();
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 120));
    const history = deps.quantDb.getHmmRegimeHistory(symbol, timeframe, limit);
    return res.json({
      success: true,
      symbol,
      timeframe,
      immutableGuaranteed: true,
      count: history.length,
      history,
    });
  });

  /**
   * GET /api/quant/cost-schedules
   * Lists audited operator-verified exchange cost schedules & live forensics drift summary.
   */
  router.get('/cost-schedules', readAuthGuard, (_req: Request, res: Response) => {
    const schedules = deps.quantDb.listVerifiedCostSchedules();
    const forensicsSummary = deps.quantDb.getExecutionCostForensicsSummary(undefined, 100);
    return res.json({
      success: true,
      count: schedules.length,
      schedules,
      forensicsDrift: {
        totalRecords: forensicsSummary.totalRecords,
        driftAlertCount: forensicsSummary.driftAlertCount,
        hasActiveDriftAlert: forensicsSummary.hasActiveDriftAlert,
        meanDriftBps: forensicsSummary.meanDriftBps,
        p95DriftBps: forensicsSummary.p95DriftBps,
      },
    });
  });

  /**
   * POST /api/quant/cost-schedules/calibrate
   * Calibrates and persists an operator-verified exchange cost schedule using live bookTicker spread
   * and 24hr quoteVolume (ADV) from Binance Spot public endpoints (strictly read-only).
   */

  router.post(
    '/cost-schedules/calibrate',
    deps.strictRateLimiter,
    authGuard,
    validateBody(calibrateCostScheduleSchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof calibrateCostScheduleSchema>;
      const symbol = body.symbol.trim().toUpperCase();
      if (!ALLOWED_SYMBOLS.has(symbol)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_SYMBOL',
          error: `Unsupported symbol '${symbol}'.`,
        });
      }

      try {
        let quotedSpreadBps: number;
        let advUsd: number;
        let effectiveFundingBps8h = body.fundingRateBps8h;
        let calibratedFromLiveBook = false;
        let telemetrySource = 'OPERATOR_MANUAL';

        try {
          if (body.exchange === 'BYBIT') {
            const bybitAdapter = deps.bybitLiveAdapter ?? new BybitV5ReadOnlyAdapter();
            const category: BybitCategory = body.marketType === 'PERP' ? 'linear' : 'spot';
            const ticker = await bybitAdapter.getTicker(symbol, category);
            quotedSpreadBps = Number(Math.max(0.05, ticker.spreadBps).toFixed(4));
            advUsd = Number(Math.max(10_000, ticker.turnover24hUsd).toFixed(2));
            if (body.marketType === 'PERP' && ticker.fundingRateBps8h !== null && body.fundingRateBps8h === 0) {
              effectiveFundingBps8h = ticker.fundingRateBps8h;
            }
            calibratedFromLiveBook = true;
            telemetrySource = `Bybit V5 Live ${category.toUpperCase()} Ticker (${ticker.endpointHost})`;
          } else {
            const [book, ticker24] = await Promise.all([
              deps.binanceLiveAdapter.getBookTicker(symbol),
              deps.binanceLiveAdapter.getTicker24hr(symbol),
            ]);
            quotedSpreadBps = Number(Math.max(0.05, book.spreadBps).toFixed(4));
            advUsd = Number(Math.max(10_000, ticker24.quoteVolume).toFixed(2));
            calibratedFromLiveBook = true;
            telemetrySource = `Binance Live Book/24hr (${ticker24.endpointHost})`;
          }
        } catch (liveErr: any) {
          if (
            process.env.NODE_ENV === 'test' &&
            body.allowOfflineManual &&
            typeof body.quotedSpreadBps === 'number' &&
            typeof body.advUsd === 'number'
          ) {
            quotedSpreadBps = body.quotedSpreadBps;
            advUsd = body.advUsd;
            calibratedFromLiveBook = false;
            telemetrySource = 'OPERATOR_MANUAL_OFFLINE';
          } else {
            return res.status(503).json({
              success: false,
              code: 'LIVE_COST_CALIBRATION_UNAVAILABLE',
              error: redactSecrets(
                liveErr?.message ||
                  `Live ${body.exchange} book/ticker telemetry unavailable. Real-money cost calibration requires live exchange book data.`
              ),
            });
          }
        }

        const schedule = deps.quantDb.upsertVerifiedCostSchedule({
          exchange: body.exchange,
          market_type: body.marketType,
          symbol,
          maker_fee_bps: body.makerFeeBps,
          taker_fee_bps: body.takerFeeBps,
          quoted_spread_bps: quotedSpreadBps,
          adv_usd: advUsd,
          funding_rate_bps_8h: effectiveFundingBps8h,
          calibrated_from_live_book: calibratedFromLiveBook,
          verified_by: body.verifiedBy,
        });

        return res.status(201).json({
          success: true,
          telemetrySource,
          schedule,
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          code: 'COST_SCHEDULE_CALIBRATION_FAILED',
          error: redactSecrets(err?.message || 'Failed to calibrate verified cost schedule.'),
        });
      }
    }
  );

  /**
   * POST /api/quant/sync-ohlcv
   * Fetches and persists closed klines for tracked pairs into unified SQLite WAL.
   */
  router.post(
    '/sync-ohlcv',
    deps.strictRateLimiter,
    authGuard,
    validateBody(syncOhlcvBodySchema),
    async (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof syncOhlcvBodySchema>;
      try {
        const result = await syncTrackedSymbolsOhlcv({
          quantDb: deps.quantDb,
          binanceLiveAdapter: deps.binanceLiveAdapter,
          timeframe: body.timeframe,
          limit: body.limit,
          symbols: body.symbols,
        });
        return res.json({
          success: true,
          ...result,
          syncedAtUtc: new Date().toISOString(),
        });
      } catch (err: any) {
        if (err instanceof QuiescenceError) {
          return res.status(err.statusCode).json({
            success: false,
            code: err.code,
            error: err.message,
          });
        }
        return res.status(500).json({
          success: false,
          code: 'OHLCV_SYNC_FAILED',
          error: redactSecrets(err?.message || 'Multi-symbol OHLCV sync failed.'),
        });
      }
    }
  );

  /**
   * GET /api/quant/hrp-live?timeframe=1h
   * Computes Ledoit-Wolf + HRP weights & risk multipliers from real synchronized closed SQLite OHLCV bars
   * with strict Class A fail-closed degeneracy vs Class B clean warmup separation (HERMES-T3B3.1 P0-001).
   */
  router.get('/hrp-live', readAuthGuard, quantComputeLimiter, async (req: Request, res: Response) => {
    const rawTf = String(req.query.timeframe || '1h').trim().toLowerCase();
    const tf = ALLOWED_TIMEFRAMES[rawTf];
    if (!tf) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_TIMEFRAME',
        error: `Unsupported timeframe '${rawTf}'.`,
      });
    }

    const tfMsMap: Record<BinanceLiveKlineInterval, number> = {
      '1m': 60_000,
      '3m': 180_000,
      '5m': 300_000,
      '15m': 900_000,
      '30m': 1_800_000,
      '1h': 3_600_000,
      '2h': 7_200_000,
      '4h': 14_400_000,
      '6h': 21_600_000,
      '12h': 43_200_000,
      '1d': 86_400_000,
    };
    const barDurationMs = tfMsMap[tf] ?? 3_600_000;
    const periodsPerYear = Math.max(1, Math.round((365 * 24 * 3_600_000) / barDurationMs));

    try {
      const nowUtcMs = Date.now();
      const barsBySymbol: Record<string, OhlcBarInput[]> = {};
      for (const sym of TRACKED_QUANT_SYMBOLS) {
        const bars = deps.quantDb.getOhlcvBars(sym, tf, 240);
        if (bars.length > 0) {
          barsBySymbol[sym] = bars;
        }
      }

      const sync = synchronizeMultiSymbolClosedBars({
        barsBySymbol,
        barIntervalMs: barDurationMs,
        nowUtcMs,
      });

      const risk = computeHrpPortfolioRisk({
        returnsBySymbol: sync.returnsBySymbol,
        lastClosedBarCloseTsBySymbol: sync.lastClosedBarCloseTsBySymbol,
        nowUtcMs,
        barIntervalMs: barDurationMs,
        minActiveObservations: tf === '1h' ? 168 : 60,
        periodsPerYear,
        warmupFallbackOption: 'A',
      });

      const riskMultipliersBySymbol: Record<string, number> = {};
      for (const [sym, dec] of Object.entries(risk.decisionsBySymbol)) {
        riskMultipliersBySymbol[sym] = dec.effectiveMultiplier;
      }

      return res.json({
        success: true,
        available: risk.allocationAllowed,
        status: risk.status,
        reasonCode: risk.reasonCode,
        source: 'REAL_SQLITE_SYNCHRONIZED_CLOSED_OHLCV',
        timeframe: tf,
        commonObservations: risk.commonObservations,
        annualizedPortfolioVol: risk.annualizedPortfolioVol,
        weightsByAsset: risk.weightsByAsset,
        riskMultipliersBySymbol,
        decisionsBySymbol: risk.decisionsBySymbol,
        excludedStaleSymbols: risk.excludedStaleSymbols,
        generatedAtUtc: new Date().toISOString(),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        code: 'LIVE_HRP_FAILED',
        error: redactSecrets(err?.message || 'Live HRP portfolio calculation failed.'),
      });
    }
  });

  /**
   * GET /api/quant/forensics?symbol=BTC/USDT&limit=50
   * Returns immutable realized fill & slippage drift forensic records.
   */
  router.get('/forensics', readAuthGuard, (req: Request, res: Response) => {
    const symbol =
      typeof req.query.symbol === 'string' && req.query.symbol.trim().length > 0
        ? req.query.symbol.trim().toUpperCase()
        : undefined;
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const summary = deps.quantDb.getExecutionCostForensicsSummary(symbol, limit);
    return res.json({
      success: true,
      immutableGuaranteed: true,
      symbol: symbol ?? 'ALL',
      ...summary,
    });
  });

  /**
   * POST /api/quant/backup (DEPRECATED alias -> canonical /api/system/sqlite-backup)
   * Routes through UnifiedBackupService with WriteQuiescenceGate + integrity_check + foreign_key_check + SHA-256 + secret scan.
   */
  router.post('/backup', deps.strictRateLimiter, authGuard, async (_req: Request, res: Response) => {
    res.setHeader('Deprecation', 'true');
    res.setHeader('Link', '</api/system/sqlite-backup>; rel="successor-version"');
    try {
      const backup = deps.unifiedBackupService
        ? await deps.unifiedBackupService.createVerifiedBackup({ filenamePrefix: 'quant_edge' })
        : await deps.quantDb.createVerifiedOnlineBackup({ filenamePrefix: 'quant_edge' });
      return res.status(201).json({
        success: true,
        deprecated: true,
        canonicalEndpoint: '/api/system/sqlite-backup',
        backupFile: path.basename(backup.backupPath),
        sha256SidecarFile: path.basename(backup.sha256Path),
        sha256Hex: backup.sha256Hex,
        quickCheckOk: backup.integrityCheckOk,
        integrityCheckOk: backup.integrityCheckOk,
        foreignKeyCheckOk: backup.foreignKeyCheckOk,
        secretExclusionVerified: backup.secretExclusionVerified,
        journalMode: backup.journalMode,
        createdAtUtc: backup.createdAtUtc,
      });
    } catch (err: any) {
      if (err instanceof QuiescenceError) {
        return res.status(err.statusCode).json({
          success: false,
          code: err.code,
          error: err.message,
        });
      }
      return res.status(500).json({
        success: false,
        code: 'QUANT_BACKUP_FAILED',
        error: redactSecrets(err?.message || 'SQLite backup failed.'),
      });
    }
  });

  /**
   * GET /api/quant/bybit/status?category=spot
   * Probes strictly read-only Bybit V5 public market endpoints (zero API key required, zero order capability).
   */
  router.get('/bybit/status', readAuthGuard, quantComputeLimiter, async (req: Request, res: Response) => {
    const rawCat = String(req.query.category || 'spot').trim().toLowerCase();
    const category: BybitCategory = rawCat === 'linear' || rawCat === 'perp' ? 'linear' : 'spot';
    const adapter = deps.bybitLiveAdapter ?? new BybitV5ReadOnlyAdapter();
    const report = await adapter.probeConnectivity(['BTC/USDT', 'ETH/USDT', 'SOL/USDT'], category);
    return res.json({
      success: true,
      category,
      report,
    });
  });

  /**
   * GET /api/quant/bybit/fee-rate?symbol=BTC/USDT&category=spot
   * Authenticated read-only lookup of Bybit account fee tier via server environment variables ONLY.
   */
  router.get('/bybit/fee-rate', authGuard, quantComputeLimiter, async (req: Request, res: Response) => {
    const symbol = String(req.query.symbol || 'BTC/USDT').trim().toUpperCase();
    if (!ALLOWED_SYMBOLS.has(symbol)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_SYMBOL',
        error: `Unsupported symbol '${symbol}'.`,
      });
    }
    const rawCat = String(req.query.category || 'spot').trim().toLowerCase();
    const category: BybitCategory = rawCat === 'linear' || rawCat === 'perp' ? 'linear' : 'spot';
    const adapter = deps.bybitLiveAdapter ?? new BybitV5ReadOnlyAdapter();
    if (!adapter.hasFeeRateCredentials()) {
      return res.status(412).json({
        success: false,
        code: 'BYBIT_CREDENTIALS_UNCONFIGURED',
        error: 'Configure BYBIT_API_KEY and BYBIT_API_SECRET in server environment secrets for read-only fee-tier verification, or enter verified maker/taker fees manually.',
      });
    }
    try {
      const feeRate = await adapter.getAccountFeeRate(symbol, category);
      return res.json({ success: true, feeRate });
    } catch (err: any) {
      return res.status(502).json({
        success: false,
        code: err?.code ?? 'BYBIT_FEE_RATE_FAILED',
        error: redactSecrets(err?.message || 'Unable to query Bybit read-only fee rate.'),
      });
    }
  });

  /**
   * GET /api/quant/sentinel/status
   * Reports independent Hermes Sentinel readiness, verified cost coverage, and drift status.
   */
  router.get('/sentinel/status', readAuthGuard, (_req: Request, res: Response) => {
    const coreSymbols = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'] as const;
    const nowMs = Date.now();
    const coverage = coreSymbols.map((sym) => {
      const binance = deps.quantDb.resolveVerifiedCostSchedule({
        symbol: sym,
        exchange: 'BINANCE',
        marketType: 'SPOT',
        nowUtcMs: nowMs,
      });
      const bybit = deps.quantDb.resolveVerifiedCostSchedule({
        symbol: sym,
        exchange: 'BYBIT',
        marketType: 'SPOT',
        nowUtcMs: nowMs,
      });
      return {
        symbol: sym,
        binanceValid: binance.valid,
        binanceReason: binance.reasonCode,
        bybitValid: bybit.valid,
        bybitReason: bybit.reasonCode,
      };
    });
    const forensics = deps.quantDb.getExecutionCostForensicsSummary(undefined, 100);
    const activeChampion = deps.quantDb.getActiveEvolutionChampion();
    return res.json({
      success: true,
      sentinelActive: true,
      failClosedEnforced: true,
      liveExecutionAuthorized: false,
      activeChampionId: activeChampion?.champion_id ?? null,
      costDriftHaltActive: forensics.hasActiveDriftAlert,
      forensicsDrift: {
        totalRecords: forensics.totalRecords,
        driftAlertCount: forensics.driftAlertCount,
        meanDriftBps: forensics.meanDriftBps,
        p95DriftBps: forensics.p95DriftBps,
      },
      verifiedCostCoverage: coverage,
      checkedAtUtc: new Date(nowMs).toISOString(),
    });
  });

  /**
   * POST /api/quant/sentinel/audit
   * Runs an independent Hermes Sentinel audit on a proposed trade setup (APPROVE / REJECT / DEFER).
   */
  router.post(
    '/sentinel/audit',
    deps.strictRateLimiter,
    authGuard,
    validateBody(sentinelAuditBodySchema),
    (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof sentinelAuditBodySchema>;
      const symbol = body.symbol.trim().toUpperCase();
      if (!ALLOWED_SYMBOLS.has(symbol)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_SYMBOL',
          error: `Unsupported symbol '${symbol}'.`,
        });
      }
      const nowMs = Date.now();
      const costCheck = deps.quantDb.resolveVerifiedCostSchedule({
        symbol,
        exchange: body.exchange,
        marketType: body.marketType,
        nowUtcMs: nowMs,
      });
      const forensics = deps.quantDb.getExecutionCostForensicsSummary(symbol, 100);
      const bars = deps.quantDb.getOhlcvBars(symbol, body.timeframe, 120);
      const latestBar = bars.length > 0 ? bars[bars.length - 1] : null;
      const activeChamp = deps.quantDb.getActiveEvolutionChampion();

      const report = evaluateHermesSentinel({
        symbol,
        side: body.side,
        timeframe: body.timeframe,
        barIntervalMs: getTimeframeMs(body.timeframe),
        entryPrice: body.entryPrice,
        takeProfitPrice: body.takeProfitPrice,
        stopLossPrice: body.stopLossPrice,
        atr14: body.atr14,
        calibratedWinProb: body.calibratedWinProb,
        probabilityIsCalibrated: body.probabilityIsCalibrated,
        closedBarsEvaluated: bars.length,
        lastClosedBarTsUtc: latestBar ? latestBar.ts_utc : null,
        nowUtcMs: nowMs,
        costScheduleValid: costCheck.valid,
        costScheduleReasonCode: costCheck.reasonCode,
        calibratedFromLiveBook: Number(costCheck.row?.calibrated_from_live_book ?? 0) === 1,
        takerFeeBps: costCheck.snapshot?.takerFeeBps ?? 0,
        quotedSpreadBps: costCheck.snapshot?.quotedSpreadBps ?? 0,
        advUsd: costCheck.snapshot?.advUsd ?? 10_000,
        fundingRateBps8h: costCheck.snapshot?.fundingRateBps8h ?? 0,
        orderNotionalUsd: body.orderNotionalUsd,
        hasActiveCostDriftAlert: forensics.hasActiveDriftAlert,
        meanCostDriftBps: forensics.meanDriftBps,
        regimeAllowed: body.regimeAllowed,
        hmmPStress: body.hmmPStress,
        hrpEntryAllowed: body.hrpEntryAllowed,
        hrpMultiplier: body.hrpMultiplier,
        championApproved: Boolean(activeChamp),
        championPbo: activeChamp ? Number(activeChamp.pbo) : null,
        championDsr: activeChamp ? Number(activeChamp.dsr) : null,
        proposedBySentinel: false,
      });

      return res.json({ success: true, audit: report });
    }
  );

  /**
   * POST /api/quant/adversarial-stress
   * Executes independent adversarial stress scenarios (2x/3x cost shock, latency shock, 5% dropout, ±15% param shock)
   * strictly on the 80% non-holdout evaluation window so sealed holdout stays untouched.
   */
  router.post(
    '/adversarial-stress',
    deps.strictRateLimiter,
    authGuard,
    validateBody(adversarialStressBodySchema),
    (req: Request, res: Response) => {
      const body = req.body as z.infer<typeof adversarialStressBodySchema>;
      const record = deps.quantDb.getGenomeV2RecordByCandidateId(body.candidateId);
      if (!record) {
        return res.status(404).json({
          success: false,
          code: 'CANDIDATE_NOT_FOUND',
          error: `Genome v2 candidate '${body.candidateId}' not found.`,
        });
      }

      let genome: HermesGenomeV2;
      try {
        const parsed = JSON.parse(String(record.genome_json)) as HermesGenomeV2;
        const v = validateGenomeV2(parsed);
        if (!v.valid) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_STORED_GENOME',
            error: `Stored genome failed validation: ${v.errors.join('; ')}`,
          });
        }
        genome = parsed;
      } catch {
        return res.status(400).json({
          success: false,
          code: 'CORRUPT_GENOME_JSON',
          error: 'Stored candidate genome JSON could not be parsed.',
        });
      }

      const nowMs = Date.now();
      const resolved = body.symbols.map((sym) =>
        deps.quantDb.resolveVerifiedCostSchedule({
          symbol: sym.toUpperCase(),
          exchange: body.exchange,
          marketType: body.marketType,
          nowUtcMs: nowMs,
        })
      );
      const blocked = resolved.find((r) => !r.valid || !r.snapshot);
      if (blocked) {
        return res.status(409).json({
          success: false,
          code: 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED',
          error: `Adversarial stress requires live-book verified ${body.exchange} ${body.marketType} cost schedules (${blocked.reasonCode}).`,
        });
      }

      const snaps = resolved.map((r) => r.snapshot!);
      const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
      const avgSpread = avg(snaps.map((s) => s.quotedSpreadBps));
      const avgAdv = avg(snaps.map((s) => s.advUsd));
      const costSchedule = {
        makerFeeBpsPerSide: avg(snaps.map((s) => s.makerFeeBps)),
        takerFeeBpsPerSide: avg(snaps.map((s) => s.takerFeeBps)),
        spreadBps: avgSpread,
        slippageBpsPerSide: computeConservativeSlippageBps(avgSpread, avgAdv, 10_000),
        fundingRateBps8h: avg(snaps.map((s) => s.fundingRateBps8h)),
        costScheduleVerified: true,
      };

      const intervalMs = getTimeframeMs(genome.timeframe);
      const barsBySymbol: Record<string, Array<{ ts_utc: number; closeTimeMs: number; open: number; high: number; low: number; close: number; volume: number }>> = {};
      for (const sym of body.symbols) {
        const rows = deps.quantDb.getOhlcvBars(sym.toUpperCase(), genome.timeframe, 1500);
        if (rows.length >= 40) {
          barsBySymbol[sym.toUpperCase()] = rows.map((b) => ({
            ts_utc: b.ts_utc,
            closeTimeMs: b.ts_utc + intervalMs,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
          }));
        }
      }

      if (Object.keys(barsBySymbol).length === 0) {
        return res.status(409).json({
          success: false,
          code: 'INSUFFICIENT_CLOSED_OHLCV_BARS',
          error: `Insufficient closed ${genome.timeframe} OHLCV bars for adversarial stress testing.`,
        });
      }

      const report = runAdversarialStressSuite({
        genome,
        barsBySymbol,
        costSchedule,
      });

      return res.json({
        success: true,
        candidateId: body.candidateId,
        costScheduleUsed: costSchedule,
        report,
      });
    }
  );

  return router;
}
