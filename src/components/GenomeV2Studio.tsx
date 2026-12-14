import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  GitBranch,
  KeyRound,
  Layers,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sliders,
} from 'lucide-react';
import { getApiAuthToken, safeFetchJson, setApiAuthToken } from '../utils/api';
import type { TradingStrategy } from '../types';

type EvolutionMode = 'PRO_ADAPTIVE' | 'PINE_FIDELITY' | 'STRUCTURAL_AST';
type GenomeTimeframe = '15m' | '30m' | '1h' | '2h' | '4h';
type InspectorTab = 'ast' | 'risk' | 'validation' | 'pine';
type SortField =
  | 'pareto_rank'
  | 'lo_adjusted_sharpe'
  | 'holdout_sharpe'
  | 'dsr_probability'
  | 'pbo_value'
  | 'plateau_stability'
  | 'max_drawdown'
  | 'oos_trades'
  | 'ast_node_count';

interface PlateauNeighbor {
  label: string;
  direction: '-10%' | '+10%';
  oosTrades: number;
  loSharpe: number;
  meanNetReturnBps: number;
  retainedEdge: boolean;
}

interface PlateauReport {
  testedNeighbors: number;
  retainedNeighbors: number;
  stabilityScore: number;
  passedPlateauGate: boolean;
  neighbors: PlateauNeighbor[];
}

interface SealedHoldoutReport {
  evaluated: boolean;
  barsTested: number;
  trades: number;
  winRate: number;
  profitFactor: number;
  meanNetReturnBps: number;
  loAdjustedSharpe: number;
  maxDrawdown: number;
  passedHoldoutGate: boolean;
  reason?: string;
}

interface GenomeV2CandidateRow {
  candidate_id: string;
  run_id: string;
  genome_id: string;
  ast_hash: string;
  name: string;
  archetype: string;
  origin_mode: string;
  mode_applied: string;
  timeframe: string;
  generation: number;
  oos_trades: number;
  oos_win_rate: number;
  profit_factor: number;
  mean_net_return_bps: number;
  lo_adjusted_sharpe: number;
  dsr_probability: number;
  pbo_value: number | null;
  pbo_status: string;
  max_drawdown: number;
  cvar95_bps: number;
  avg_hold_bars: number;
  fold_consistency: number;
  plateau_stability: number;
  holdout_sharpe?: number | null;
  holdout_trades?: number | null;
  holdout_win_rate?: number | null;
  holdout?: SealedHoldoutReport | null;
  pareto_rank: number;
  crowding_distance: number;
  regime_niche: string;
  horizon_niche: string;
  ast_node_count: number;
  exported_pine_v5: string;
  exported_pine_v6: string;
  productionEligible: boolean;
  unmetGates: string[];
  plateau: PlateauReport | null;
  genome: any;
  created_at_utc: string;
}

interface MapElitesCellRow {
  timeframe: string;
  regime_niche: string;
  horizon_niche: string;
  candidate_id: string;
  genome_id: string;
  ast_hash: string;
  name: string;
  archetype: string;
  fitness_score: number;
  lo_adjusted_sharpe: number;
  dsr_probability: number;
  pbo_value: number | null;
  max_drawdown: number;
  oos_trades: number;
  plateau_stability: number;
  productionEligible: boolean;
}

interface GenomeV2RunRow {
  run_id: string;
  mode: string;
  timeframe: string;
  generations: number;
  population_size: number;
  unique_evaluated: number;
  duplicate_ast_skips: number;
  trial_count_before: number;
  trial_count_after: number;
  pbo_value: number | null;
  pbo_status: string;
  adaptive_escalations: number;
  best_candidate_id: string | null;
  created_at_utc: string;
}

interface ActiveChampionRow {
  champion_id: string;
  strategy_id: string;
  timeframe: string;
  pbo: number;
  dsr: number;
  holdout_sharpe: number;
  approval_status: string;
  approved_by: string | null;
  approved_at_utc: string | null;
  plateau_stability?: number | null;
}

interface VerifiedCostScheduleItem {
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

interface PineCompilePreview {
  compiledOk: boolean;
  pineVersion: 5 | 6;
  strategyTitle: string;
  detectedTimeframe: string;
  inputs: Array<{
    name: string;
    kind: string;
    defval: number | boolean | string;
    minval?: number;
    maxval?: number;
    step?: number;
    title?: string;
  }>;
  parsedVariables: string[];
  supportedConstructs: string[];
  warnings: string[];
  errors: string[];
  usedFallbackLogic?: boolean;
  activeInputValues?: Record<string, number | boolean | string>;
  genome: any;
  exportedPineV5: string;
  exportedPineV6: string;
}

interface GenomeV2StudioProps {
  strategies?: TradingStrategy[];
}

const SAMPLE_PINE_V5 = `//@version=5
strategy("Hermes Adaptive Trend + Mean Reversion", overlay=true)
fastLen = input.int(12, title="Fast EMA", minval=5, maxval=45, step=1)
slowLen = input.int(34, title="Slow EMA", minval=18, maxval=120, step=1)
rsiLen = input.int(14, title="RSI Length", minval=5, maxval=30, step=1)
adxFloor = input.float(20.0, title="ADX Floor", minval=10.0, maxval=40.0, step=1.0)

fastEma = ta.ema(close, fastLen)
slowEma = ta.ema(close, slowLen)
rsiVal = ta.rsi(close, rsiLen)
[diPlus, diMinus, adxVal] = ta.dmi(14, 14)
[bbMid, bbUpper, bbLower] = ta.bb(close, 20, 2.0)

longCond = ta.crossover(fastEma, slowEma) and adxVal > adxFloor and close > bbMid[1]
shortCond = ta.crossunder(fastEma, slowEma) and rsiVal > 62

if longCond
    strategy.entry("Long", strategy.long)
if shortCond
    strategy.entry("Short", strategy.short)
`;

const REGIME_ROWS = [
  { key: 'LOW_VOL_RANGE', label: 'Low-Vol Range' },
  { key: 'TREND_EXPANSION', label: 'Trend Expansion' },
  { key: 'HIGH_VOL_STRESS', label: 'High-Vol Stress' },
] as const;

const HORIZON_COLS = [
  { key: 'SCALP_SHORT', label: 'Scalp (<= 4 bars)' },
  { key: 'SWING_MID', label: 'Swing (5-14 bars)' },
  { key: 'POSITION_LONG', label: 'Position (15+ bars)' },
] as const;

function formatValueExpr(expr: any): string {
  if (!expr || typeof expr !== 'object') return '—';
  if (expr.type === 'CONST') return String(expr.value);
  if (expr.type === 'PRICE') {
    const off = expr.offset ? `[${expr.offset}]` : '';
    return `${expr.field}${off}`;
  }
  if (expr.type === 'INDICATOR') {
    const args: string[] = [];
    if (expr.period !== undefined) args.push(String(expr.period));
    if (expr.fastPeriod !== undefined) args.push(`${expr.fastPeriod}/${expr.slowPeriod}`);
    if (expr.mult !== undefined) args.push(`×${expr.mult}`);
    const off = expr.offset ? `[${expr.offset}]` : '';
    return `${expr.kind}(${args.join(', ')})${off}`;
  }
  if (expr.type === 'MATH') {
    return `(${formatValueExpr(expr.left)} ${expr.op} ${formatValueExpr(expr.right)})`;
  }
  if (expr.type === 'UNARY') {
    return `${expr.op}(${formatValueExpr(expr.operand)})`;
  }
  return JSON.stringify(expr);
}

function renderLogicTreeLines(node: any, depth = 0): Array<{ depth: number; text: string; kind: string }> {
  if (!node || typeof node !== 'object') return [];
  switch (node.type) {
    case 'COMPARE':
      return [
        {
          depth,
          kind: 'leaf',
          text: `${formatValueExpr(node.left)}  ${node.op}  ${formatValueExpr(node.right)}`,
        },
      ];
    case 'CROSSOVER':
      return [
        {
          depth,
          kind: 'leaf',
          text: `CROSSOVER(${formatValueExpr(node.left ?? node.fast)}, ${formatValueExpr(node.right ?? node.slow)})`,
        },
      ];
    case 'CROSSUNDER':
      return [
        {
          depth,
          kind: 'leaf',
          text: `CROSSUNDER(${formatValueExpr(node.left ?? node.fast)}, ${formatValueExpr(node.right ?? node.slow)})`,
        },
      ];
    case 'PERSISTED':
      return [
        { depth, kind: 'op', text: `PERSISTED(${node.bars} bars)` },
        ...renderLogicTreeLines(node.child, depth + 1),
      ];
    case 'NOT':
      return [{ depth, kind: 'op', text: 'NOT' }, ...renderLogicTreeLines(node.child, depth + 1)];
    case 'AND':
    case 'OR':
      return [
        { depth, kind: 'op', text: node.type },
        ...(Array.isArray(node.children)
          ? node.children.flatMap((c: any) => renderLogicTreeLines(c, depth + 1))
          : []),
      ];
    case 'AT_LEAST_K_OF_N':
      return [
        { depth, kind: 'op', text: `AT LEAST ${node.k} OF ${node.children?.length ?? 0}` },
        ...(Array.isArray(node.children)
          ? node.children.flatMap((c: any) => renderLogicTreeLines(c, depth + 1))
          : []),
      ];
    case 'WEIGHTED_SCORE':
      return [
        { depth, kind: 'op', text: `WEIGHTED SCORE >= ${node.threshold}` },
        ...(Array.isArray(node.terms)
          ? node.terms.flatMap((t: any) => [
              { depth: depth + 1, kind: 'weight', text: `weight ${Number(t.weight).toFixed(2)}:` },
              ...renderLogicTreeLines(t.condition, depth + 2),
            ])
          : []),
      ];
    default:
      return [{ depth, kind: 'leaf', text: JSON.stringify(node) }];
  }
}

export const GenomeV2Studio: React.FC<GenomeV2StudioProps> = ({ strategies = [] }) => {
  const [timeframe, setTimeframe] = useState<GenomeTimeframe>('1h');
  const [mode, setMode] = useState<EvolutionMode>('PRO_ADAPTIVE');
  const [generations, setGenerations] = useState<number>(3);
  const [populationSize, setPopulationSize] = useState<number>(8);
  const [costMode, setCostMode] = useState<'verified' | 'test_fixture'>('verified');
  const [parentStrategyId, setParentStrategyId] = useState<string>('');
  const [paretoOnly, setParetoOnly] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortField, setSortField] = useState<SortField>('pareto_rank');
  const [sortAsc, setSortAsc] = useState<boolean>(true);

  const [runs, setRuns] = useState<GenomeV2RunRow[]>([]);
  const [candidates, setCandidates] = useState<GenomeV2CandidateRow[]>([]);
  const [mapElites, setMapElites] = useState<MapElitesCellRow[]>([]);
  const [activeChampion, setActiveChampion] = useState<ActiveChampionRow | null>(null);
  const [trialCountN, setTrialCountN] = useState<number>(0);
  const [barCounts, setBarCounts] = useState<Record<string, number>>({});

  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [hoveredCandidateId, setHoveredCandidateId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('ast');

  const [loading, setLoading] = useState<boolean>(true);
  const [runningEvolution, setRunningEvolution] = useState<boolean>(false);
  const [syncingBars, setSyncingBars] = useState<boolean>(false);
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ kind: 'info' | 'success' | 'error'; text: string; code?: string } | null>(null);

  // Operator session unlock / first-run claim helper for authenticated mutations
  const [needsAuth, setNeedsAuth] = useState<boolean>(false);
  const [authStatus, setAuthStatus] = useState<{
    claimAvailable: boolean;
    adminPasswordClaimed: boolean;
    envTokenConfigured: boolean;
  } | null>(null);
  const [passcode, setPasscode] = useState<string>('');
  const [unlocking, setUnlocking] = useState<boolean>(false);

  // Verified Execution Cost Schedule Drawer state (strict live-book calibration; zero synthetic defaults)
  const [costSchedules, setCostSchedules] = useState<VerifiedCostScheduleItem[]>([]);
  const [showCostDrawer, setShowCostDrawer] = useState<boolean>(false);
  const [calibratingCosts, setCalibratingCosts] = useState<boolean>(false);
  const [fetchingBybitFees, setFetchingBybitFees] = useState<boolean>(false);
  const [costForm, setCostForm] = useState<{
    exchange: 'BINANCE' | 'BYBIT';
    marketType: 'SPOT' | 'PERP';
    makerFeeBps: string;
    takerFeeBps: string;
    fundingRateBps8h: string;
    verifiedBy: string;
  }>({
    exchange: 'BINANCE',
    marketType: 'SPOT',
    makerFeeBps: '',
    takerFeeBps: '',
    fundingRateBps8h: '0',
    verifiedBy: 'operator',
  });

  // Pine Workbench state
  const [pineInput, setPineInput] = useState<string>(SAMPLE_PINE_V5);
  const [compilingPine, setCompilingPine] = useState<boolean>(false);
  const [pinePreview, setPinePreview] = useState<PineCompilePreview | null>(null);
  const [exportTargetVersion, setExportTargetVersion] = useState<5 | 6>(5);
  const [exportMode, setExportMode] = useState<'STRUCTURAL_EXPORT' | 'FIDELITY_PATCH'>('STRUCTURAL_EXPORT');
  const [exportedPineText, setExportedPineText] = useState<string>('');
  const [copiedPine, setCopiedPine] = useState<boolean>(false);

  const fetchStudioData = useCallback(async () => {
    setLoading(true);
    try {
      const [genomesRes, mapRes, costRes] = await Promise.all([
        safeFetchJson(`/api/lab/genomes?timeframe=${encodeURIComponent(timeframe)}&limit=80`),
        safeFetchJson(`/api/lab/map-elites?timeframe=${encodeURIComponent(timeframe)}`),
        safeFetchJson('/api/quant/cost-schedules').catch(() => null),
      ]);
      setRuns(Array.isArray(genomesRes.runs) ? genomesRes.runs : []);
      const fetchedCandidates: GenomeV2CandidateRow[] = Array.isArray(genomesRes.candidates)
        ? genomesRes.candidates
        : [];
      setCandidates(fetchedCandidates);
      setActiveChampion(genomesRes.activeChampion ?? null);
      setTrialCountN(Number(genomesRes.trialCountN ?? 0));
      setBarCounts(genomesRes.barCountsBySymbol ?? {});
      setMapElites(Array.isArray(mapRes.cells) ? mapRes.cells : []);
      if (costRes && Array.isArray(costRes.schedules)) {
        setCostSchedules(costRes.schedules);
      }

      setSelectedCandidateId((prev) => {
        if (prev && fetchedCandidates.some((c) => c.candidate_id === prev)) return prev;
        return fetchedCandidates[0]?.candidate_id ?? null;
      });
    } catch (err: any) {
      if (err?.status === 401) {
        setNeedsAuth(true);
      }
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Unable to load Genome v2 archive.',
        code: err?.payload?.code,
      });
    } finally {
      setLoading(false);
    }
  }, [timeframe]);

  useEffect(() => {
    fetchStudioData();
  }, [fetchStudioData]);

  useEffect(() => {
    let mounted = true;
    safeFetchJson('/api/auth/status')
      .then((res) => {
        if (mounted && res) {
          setAuthStatus({
            claimAvailable: Boolean(res.claimAvailable),
            adminPasswordClaimed: Boolean(res.adminPasswordClaimed),
            envTokenConfigured: Boolean(res.envTokenConfigured),
          });
        }
      })
      .catch(() => {
        // Non-blocking auth status probe
      });
    return () => {
      mounted = false;
    };
  }, []);

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.candidate_id === selectedCandidateId) ?? candidates[0] ?? null,
    [candidates, selectedCandidateId]
  );

  // Refresh exported Pine text whenever selected candidate or export version changes
  useEffect(() => {
    if (!selectedCandidate) {
      setExportedPineText(pinePreview ? (exportTargetVersion === 6 ? pinePreview.exportedPineV6 : pinePreview.exportedPineV5) : '');
      return;
    }
    if (exportMode === 'STRUCTURAL_EXPORT') {
      setExportedPineText(
        exportTargetVersion === 6 ? selectedCandidate.exported_pine_v6 : selectedCandidate.exported_pine_v5
      );
      return;
    }
    // Request fidelity patch from backend when Fidelity mode is chosen
    let active = true;
    safeFetchJson('/api/lab/pine/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        candidateId: selectedCandidate.candidate_id,
        targetVersion: exportTargetVersion,
        mode: exportMode,
      }),
    })
      .then((res) => {
        if (active && res?.pineScript) setExportedPineText(res.pineScript);
      })
      .catch(() => {
        if (active) {
          setExportedPineText(
            exportTargetVersion === 6 ? selectedCandidate.exported_pine_v6 : selectedCandidate.exported_pine_v5
          );
        }
      });
    return () => {
      active = false;
    };
  }, [selectedCandidate, exportTargetVersion, exportMode, pinePreview]);

  const handleOperatorUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = passcode.trim();
    if (!trimmed) return;
    if (trimmed.length < 8) {
      setStatusMessage({ kind: 'error', text: 'Operator passcode must be at least 8 characters.' });
      return;
    }
    setUnlocking(true);
    try {
      const isFirstRunClaim = Boolean(authStatus?.claimAvailable);
      const endpoint = isFirstRunClaim ? '/api/auth/claim' : '/api/auth/login';
      const res = await safeFetchJson(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: trimmed }),
      });
      if (res?.token) {
        setApiAuthToken(res.token);
        setNeedsAuth(false);
        setPasscode('');
        if (isFirstRunClaim) {
          setAuthStatus((prev) =>
            prev ? { ...prev, claimAvailable: false, adminPasswordClaimed: true } : prev
          );
        }
        setStatusMessage({
          kind: 'success',
          text: isFirstRunClaim
            ? 'First-run admin passcode saved and operator session unlocked.'
            : 'Operator session unlocked for evolution and champion promotion.',
        });
        fetchStudioData();
      }
    } catch (err: any) {
      setStatusMessage({ kind: 'error', text: err?.message || 'Passcode rejected.' });
    } finally {
      setUnlocking(false);
    }
  };

  const handleFetchBybitFeeTier = async () => {
    setFetchingBybitFees(true);
    setStatusMessage(null);
    try {
      const cat = costForm.marketType === 'PERP' ? 'linear' : 'spot';
      const res = await safeFetchJson(
        `/api/quant/bybit/fee-rate?symbol=${encodeURIComponent('BTC/USDT')}&category=${encodeURIComponent(cat)}`,
        { timeoutMs: 15000 }
      );
      if (res?.feeRate) {
        setCostForm((f) => ({
          ...f,
          makerFeeBps: String(res.feeRate.makerFeeBps),
          takerFeeBps: String(res.feeRate.takerFeeBps),
        }));
        setStatusMessage({
          kind: 'success',
          text: `Loaded verified Bybit ${cat.toUpperCase()} account fee tier (${res.feeRate.makerFeeBps} / ${res.feeRate.takerFeeBps} bps) via server read-only lookup.`,
        });
      }
    } catch (err: any) {
      if (err?.status === 401) setNeedsAuth(true);
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Unable to query Bybit read-only account fee tier.',
        code: err?.payload?.code,
      });
    } finally {
      setFetchingBybitFees(false);
    }
  };

  const handleCalibrateCostSchedules = async (e: React.FormEvent) => {
    e.preventDefault();
    if (costForm.makerFeeBps.trim() === '' || costForm.takerFeeBps.trim() === '') {
      setStatusMessage({
        kind: 'error',
        text: 'Enter your independently verified Maker and Taker fee rates (bps) — Hermes will not invent missing fee data.',
      });
      return;
    }
    const makerFeeBps = Number(costForm.makerFeeBps);
    const takerFeeBps = Number(costForm.takerFeeBps);
    const fundingRateBps8h = Number(costForm.fundingRateBps8h);

    if (!Number.isFinite(makerFeeBps) || makerFeeBps < 0 || !Number.isFinite(takerFeeBps) || takerFeeBps < 0) {
      setStatusMessage({ kind: 'error', text: 'Maker and Taker fees (bps) must be valid non-negative numbers.' });
      return;
    }

    setCalibratingCosts(true);
    setStatusMessage(null);
    const targetSymbols = ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'] as const;
    const savedSources: string[] = [];

    try {
      for (const symbol of targetSymbols) {
        const body: Record<string, unknown> = {
          symbol,
          exchange: costForm.exchange,
          marketType: costForm.marketType,
          makerFeeBps,
          takerFeeBps,
          fundingRateBps8h: Number.isFinite(fundingRateBps8h) ? fundingRateBps8h : 0,
          verifiedBy: costForm.verifiedBy.trim() || 'operator',
          allowOfflineManual: false,
        };

        const res = await safeFetchJson('/api/quant/cost-schedules/calibrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          timeoutMs: 25000,
        });
        savedSources.push(`${symbol.split('/')[0]} (${res?.telemetrySource || 'live-book verified'})`);
      }

      setStatusMessage({
        kind: 'success',
        text: `Signed and persisted live-book verified ${costForm.exchange} ${costForm.marketType} cost schedules for ${savedSources.join(' · ')}. Verified Evolution & Champion Promotion are now unlocked.`,
      });
      await fetchStudioData();
    } catch (err: any) {
      if (err?.status === 401) setNeedsAuth(true);
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Failed to calibrate live-book verified execution cost schedules.',
        code: err?.payload?.code,
      });
    } finally {
      setCalibratingCosts(false);
    }
  };

  const handleSyncBars = async () => {
    setSyncingBars(true);
    setStatusMessage(null);
    try {
      const res = await safeFetchJson('/api/lab/sync-ohlcv', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
          timeframe,
          limit: 750,
          dataFeed: 'binance_live',
        }),
        timeoutMs: 45000,
      });
      if (res?.barCounts) {
        setBarCounts(res.barCounts);
      }
      setStatusMessage({
        kind: 'success',
        text: `Synchronized closed ${timeframe} historical bars into SQLite (${Object.entries(res?.barCounts ?? {})
          .map(([s, n]) => `${s.split('/')[0]}: ${n}`)
          .join(' · ')}).`,
      });
    } catch (err: any) {
      if (err?.status === 401) setNeedsAuth(true);
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Failed to sync closed OHLCV bars.',
        code: err?.payload?.code,
      });
    } finally {
      setSyncingBars(false);
    }
  };

  const handleRunEvolution = async (overridePineSource?: string) => {
    setRunningEvolution(true);
    setStatusMessage(null);
    try {
      const payload: Record<string, unknown> = {
        mode,
        timeframe,
        symbols: ['BTC/USDT', 'ETH/USDT', 'SOL/USDT'],
        generations,
        populationSize,
        minOosTrades: 20,
        costMode,
        exchange: costForm.exchange,
        marketType: costForm.marketType,
        syncOhlcvFirst: false,
      };
      if (parentStrategyId) {
        payload.parentStrategyId = Number(parentStrategyId);
      }
      if (overridePineSource && overridePineSource.trim().length > 10) {
        payload.pineSource = overridePineSource.trim();
      }

      const res = await safeFetchJson('/api/lab/evolve-v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: 90000,
      });
      const r = res?.run;
      setStatusMessage({
        kind: 'success',
        text: `Run ${r?.runId ?? ''} completed: ${r?.uniqueGenomesEvaluated ?? 0} unique genomes evaluated (${r?.duplicateAstSkips ?? 0} AST duplicates skipped), ${r?.paretoFront?.length ?? 0} Pareto Rank-1 strategies, Real CSCV PBO ${r?.pboSummary?.status === 'OK' ? `${(r.pboSummary.pbo * 100).toFixed(1)}%` : r?.pboSummary?.status ?? 'N/A'}.`,
      });
      await fetchStudioData();
      if (r?.bestCandidateId) {
        setSelectedCandidateId(r.bestCandidateId);
      }
    } catch (err: any) {
      if (err?.status === 401) setNeedsAuth(true);
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Genome v2 evolution run failed.',
        code: err?.payload?.code,
      });
    } finally {
      setRunningEvolution(false);
    }
  };

  const handleCompilePine = async () => {
    setCompilingPine(true);
    setStatusMessage(null);
    try {
      const res = await safeFetchJson('/api/lab/pine/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pineSource: pineInput,
          timeframe,
          originMode: mode === 'PINE_FIDELITY' ? 'PINE_FIDELITY' : 'PINE_STRUCTURAL',
        }),
      });
      setPinePreview(res);
      setExportedPineText(exportTargetVersion === 6 ? res.exportedPineV6 : res.exportedPineV5);
      setStatusMessage({
        kind: res.compiledOk ? 'success' : 'error',
        text: res.compiledOk
          ? `Compiled Pine v${res.pineVersion} "${res.strategyTitle}" safely into Genome v2 AST (${res.inputs?.length ?? 0} bounded inputs, ${res.warnings?.length ?? 0} warnings).`
          : `Pine compile error: ${(res.errors ?? []).join('; ')}`,
      });
    } catch (err: any) {
      setStatusMessage({ kind: 'error', text: err?.message || 'Pine compile failed.' });
    } finally {
      setCompilingPine(false);
    }
  };

  const handleApproveChampion = async (candidateId: string) => {
    setPromotingId(candidateId);
    setStatusMessage(null);
    try {
      const res = await safeFetchJson(`/api/lab/promote/${encodeURIComponent(candidateId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvedBy: 'operator' }),
      });
      setStatusMessage({
        kind: 'success',
        text: res?.message || 'Genome v2 champion approved and activated.',
      });
      await fetchStudioData();
    } catch (err: any) {
      if (err?.status === 401) setNeedsAuth(true);
      const reasons: string[] = err?.payload?.decision?.blockingReasons ?? [];
      setStatusMessage({
        kind: 'error',
        text:
          reasons.length > 0
            ? `Promotion blocked by safety gates: ${reasons.join(' · ')}`
            : err?.message || 'Champion promotion failed.',
        code: err?.payload?.code,
      });
    } finally {
      setPromotingId(null);
    }
  };

  const handleCopyPine = () => {
    if (!exportedPineText) return;
    navigator.clipboard?.writeText(exportedPineText).then(() => {
      setCopiedPine(true);
      setTimeout(() => setCopiedPine(false), 1800);
    });
  };

  const handleDownloadPine = () => {
    if (!exportedPineText) return;
    const blob = new Blob([exportedPineText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (selectedCandidate?.name || 'hermes_genome_v2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_');
    a.href = url;
    a.download = `${slug}_v${exportTargetVersion}.pine`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = candidates.filter((c) => {
      if (paretoOnly && c.pareto_rank !== 1) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.archetype.toLowerCase().includes(q) ||
        c.ast_hash.toLowerCase().includes(q) ||
        c.regime_niche.toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      const av = (a[sortField] ?? (sortAsc ? 999999 : -999999)) as number;
      const bv = (b[sortField] ?? (sortAsc ? 999999 : -999999)) as number;
      return sortAsc ? av - bv : bv - av;
    });
  }, [candidates, paretoOnly, searchQuery, sortField, sortAsc]);

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      setSortAsc(!sortAsc);
    } else {
      setSortField(field);
      setSortAsc(field === 'pareto_rank' || field === 'max_drawdown' || field === 'pbo_value');
    }
  };

  // Pareto SVG Scatter computation
  const scatterBounds = useMemo(() => {
    if (candidates.length === 0) {
      return { minX: -1, maxX: 3, minY: 0, maxY: 1 };
    }
    const xs = candidates.map((c) => c.lo_adjusted_sharpe);
    const ys = candidates.map((c) => Math.max(0, 1 - c.max_drawdown));
    const minX = Math.min(-0.5, ...xs) - 0.25;
    const maxX = Math.max(2.0, ...xs) + 0.25;
    const minY = Math.max(0, Math.min(...ys) - 0.08);
    const maxY = Math.min(1, Math.max(0.95, ...ys) + 0.02);
    return { minX, maxX, minY, maxY };
  }, [candidates]);

  const mapCellLookup = useMemo(() => {
    const lookup = new Map<string, MapElitesCellRow>();
    for (const cell of mapElites) {
      lookup.set(`${cell.regime_niche}__${cell.horizon_niche}`, cell);
    }
    return lookup;
  }, [mapElites]);

  const latestRun = runs[0] ?? null;
  const totalBarsDisplay = Object.values(barCounts).reduce((a, b) => a + b, 0);
  const verifiedSpotCount = useMemo(() => {
    const required = new Set(['BTC/USDT', 'ETH/USDT', 'SOL/USDT']);
    const nowMs = Date.now();
    const maxAgeMs = 30 * 86_400_000;
    const covered = new Set(
      costSchedules
        .filter((s) => {
          const verifiedMs = Date.parse(s.verified_at_utc);
          const fresh = Number.isFinite(verifiedMs) && nowMs - verifiedMs <= maxAgeMs;
          return (
            s.exchange === costForm.exchange &&
            s.market_type === costForm.marketType &&
            Number(s.calibrated_from_live_book) === 1 &&
            fresh &&
            required.has(s.symbol)
          );
        })
        .map((s) => s.symbol)
    );
    return covered.size;
  }, [costSchedules, costForm.exchange, costForm.marketType]);
  const pineStrategies = useMemo(
    () => strategies.filter((s) => typeof s.pine_source === 'string' && s.pine_source.trim().length > 20),
    [strategies]
  );

  return (
    <div className="flex flex-col gap-5 text-slate-200">
      {/* TOP WORKSPACE HEADER & HYBRID RUNNER CONTROLS */}
      <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4 flex flex-col gap-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-800">
          <div>
            <h2 className="text-base font-display font-semibold text-white tracking-tight">
              Genome v2 Evolution Studio
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 font-mono tabular-nums">
              Hybrid NSGA-II + DE + MAP-Elites · Trial Count N: <span className="text-slate-200">{trialCountN}</span> ·
              Closed {timeframe} Bars: <span className="text-slate-200">{totalBarsDisplay}</span> ·
              Verified Costs:{' '}
              <span className={verifiedSpotCount === 3 ? 'text-emerald-400' : 'text-amber-400'}>
                {verifiedSpotCount}/3
              </span>{' '}
              · Active Champion:{' '}
              <span className="text-emerald-400">
                {activeChampion ? `${activeChampion.strategy_id} (${activeChampion.timeframe})` : 'None approved'}
              </span>
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => setShowCostDrawer((v) => !v)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg border flex items-center gap-1.5 cursor-pointer ${
                verifiedSpotCount === 3
                  ? 'border-emerald-800/70 bg-emerald-950/20 text-emerald-300 hover:border-emerald-600'
                  : 'border-amber-700/70 bg-amber-950/25 text-amber-200 hover:border-amber-500'
              }`}
            >
              <Sliders size={13} />
              <span>{verifiedSpotCount === 3 ? 'Verified Costs (3/3)' : 'Configure Verified Costs'}</span>
            </button>
            <button
              onClick={handleSyncBars}
              disabled={syncingBars}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700 bg-[#0f172a] text-slate-200 hover:border-slate-500 disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw size={13} className={syncingBars ? 'animate-spin' : ''} />
              <span>{syncingBars ? 'Syncing Bars...' : 'Sync Historical Bars'}</span>
            </button>
            <button
              onClick={() => handleRunEvolution()}
              disabled={runningEvolution}
              className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50 flex items-center gap-1.5 cursor-pointer"
            >
              <Play size={13} />
              <span>{runningEvolution ? 'Evolving...' : 'Run Evolution'}</span>
            </button>
          </div>
        </div>

        {/* Runner Configuration Controls */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <label className="flex flex-col gap-1 text-[11px] text-slate-400">
            <span>Search Mode</span>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as EvolutionMode)}
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              <option value="PRO_ADAPTIVE">Pro Adaptive</option>
              <option value="PINE_FIDELITY">Pine Fidelity</option>
              <option value="STRUCTURAL_AST">Structural AST</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-slate-400">
            <span>Timeframe</span>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as GenomeTimeframe)}
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
            >
              <option value="15m">15m</option>
              <option value="30m">30m</option>
              <option value="1h">1h</option>
              <option value="2h">2h</option>
              <option value="4h">4h</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-slate-400">
            <span>Generations</span>
            <select
              value={generations}
              onChange={(e) => setGenerations(Number(e.target.value))}
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
            >
              <option value={2}>2 gens</option>
              <option value={3}>3 gens</option>
              <option value={4}>4 gens</option>
              <option value={6}>6 gens</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-slate-400">
            <span>Population</span>
            <select
              value={populationSize}
              onChange={(e) => setPopulationSize(Number(e.target.value))}
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 font-mono focus:outline-none focus:border-indigo-500"
            >
              <option value={6}>6 genomes</option>
              <option value={8}>8 genomes</option>
              <option value={10}>10 genomes</option>
              <option value={12}>12 genomes</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-slate-400">
            <span>Execution Costs</span>
            <select
              value={costMode}
              onChange={(e) => setCostMode(e.target.value as 'verified' | 'test_fixture')}
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              <option value="verified">Verified Schedule</option>
              <option value="test_fixture">Test Fixture (Research)</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] text-slate-400">
            <span>Seed Strategy</span>
            <select
              value={parentStrategyId}
              onChange={(e) => setParentStrategyId(e.target.value)}
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
            >
              <option value="">All 5 Multi-Paradigm Seeds</option>
              {strategies.map((s) => (
                <option key={s.id} value={String(s.id)}>
                  #{s.id} {s.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Inline Operator Session Unlock / First-Run Admin Setup */}
        {(needsAuth || !getApiAuthToken()) && (
          <form
            onSubmit={handleOperatorUnlock}
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-3 border-t border-slate-800 text-xs"
          >
            <div className="flex items-center gap-2 text-slate-400">
              <KeyRound size={14} className="text-amber-400 shrink-0" />
              <span>
                {authStatus?.claimAvailable
                  ? 'First-run setup: set an operator passcode (min 12 chars) to enable evolution, bar sync, and champion approval.'
                  : 'Operator session required to run evolution, sync bars, or approve champions.'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="password"
                minLength={authStatus?.claimAvailable ? 12 : 8}
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                placeholder={authStatus?.claimAvailable ? 'Create passcode (12+ chars)...' : 'Operator passcode...'}
                className="bg-[#0f172a] border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                disabled={unlocking || passcode.trim().length < (authStatus?.claimAvailable ? 12 : 8)}
                className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-medium disabled:opacity-50 cursor-pointer"
              >
                {unlocking
                  ? authStatus?.claimAvailable
                    ? 'Setting Passcode...'
                    : 'Unlocking...'
                  : authStatus?.claimAvailable
                  ? 'Set Admin Passcode'
                  : 'Unlock Session'}
              </button>
            </div>
          </form>
        )}

        {/* Verified Execution Cost Schedule Drawer (Live Binance / Bybit Order Book + SHA-256 Sign-off) */}
        {showCostDrawer && (
          <form
            onSubmit={handleCalibrateCostSchedules}
            className="bg-[#0f172a] border border-slate-800 rounded-lg p-3.5 flex flex-col gap-3 text-xs"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-white">
                  Operator-Verified Live-Book Execution Cost Schedules (BTC/USDT · ETH/USDT · SOL/USDT)
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Calibrates live {costForm.exchange} {costForm.marketType} order-book spread &amp; 24h ADV (plus funding for Bybit PERP) and signs immutable SHA-256 schedules (30-day TTL). Offline manual fallbacks are blocked in production.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCostDrawer(false)}
                className="text-[11px] text-slate-400 hover:text-white self-start sm:self-center cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                <span>Exchange / Market</span>
                <div className="flex gap-1.5">
                  <select
                    value={costForm.exchange}
                    onChange={(e) => setCostForm((f) => ({ ...f, exchange: e.target.value as 'BINANCE' | 'BYBIT' }))}
                    className="w-full bg-[#060911] border border-slate-800 rounded px-2 py-1 text-xs font-mono text-white"
                  >
                    <option value="BINANCE">BINANCE</option>
                    <option value="BYBIT">BYBIT</option>
                  </select>
                  <select
                    value={costForm.marketType}
                    onChange={(e) =>
                      setCostForm((f) => ({ ...f, marketType: e.target.value as 'SPOT' | 'PERP' }))
                    }
                    className="bg-[#060911] border border-slate-800 rounded px-1.5 py-1 text-xs font-mono text-white"
                  >
                    <option value="SPOT">SPOT</option>
                    <option value="PERP">PERP</option>
                  </select>
                </div>
              </label>

              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                <span>Maker Fee (bps)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  max="500"
                  required
                  placeholder="e.g. 10.0"
                  value={costForm.makerFeeBps}
                  onChange={(e) => setCostForm((f) => ({ ...f, makerFeeBps: e.target.value }))}
                  className="bg-[#060911] border border-slate-800 rounded px-2 py-1 text-xs font-mono text-white placeholder-slate-600"
                />
              </label>

              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                <span>Taker Fee (bps)</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  max="500"
                  required
                  placeholder="e.g. 10.0"
                  value={costForm.takerFeeBps}
                  onChange={(e) => setCostForm((f) => ({ ...f, takerFeeBps: e.target.value }))}
                  className="bg-[#060911] border border-slate-800 rounded px-2 py-1 text-xs font-mono text-white placeholder-slate-600"
                />
              </label>

              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                <span>8h Funding (bps)</span>
                <input
                  type="number"
                  step="0.1"
                  min="-100"
                  max="100"
                  value={costForm.fundingRateBps8h}
                  onChange={(e) => setCostForm((f) => ({ ...f, fundingRateBps8h: e.target.value }))}
                  className="bg-[#060911] border border-slate-800 rounded px-2 py-1 text-xs font-mono text-white"
                />
              </label>

              <label className="flex flex-col gap-1 text-[11px] text-slate-400">
                <span>Verified By</span>
                <input
                  type="text"
                  value={costForm.verifiedBy}
                  onChange={(e) => setCostForm((f) => ({ ...f, verifiedBy: e.target.value }))}
                  className="bg-[#060911] border border-slate-800 rounded px-2 py-1 text-xs font-mono text-white"
                />
              </label>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-2 text-[11px] text-slate-400">
                <span>Live exchange order-book verification required (strict fail-closed).</span>
                {costForm.exchange === 'BYBIT' && (
                  <button
                    type="button"
                    onClick={handleFetchBybitFeeTier}
                    disabled={fetchingBybitFees}
                    className="px-2.5 py-1 rounded border border-slate-700 bg-[#060911] text-slate-200 hover:border-indigo-500 disabled:opacity-50 cursor-pointer"
                  >
                    {fetchingBybitFees ? 'Checking Bybit Tier...' : 'Fetch Bybit Tier Fees'}
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={calibratingCosts}
                className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-50 cursor-pointer shrink-0"
              >
                {calibratingCosts
                  ? `Calibrating ${costForm.exchange}...`
                  : `Calibrate & Sign ${costForm.exchange} BTC · ETH · SOL`}
              </button>
            </div>

            {costSchedules.length > 0 && (
              <div className="overflow-x-auto border-t border-slate-800 pt-2">
                <table className="w-full text-left border-collapse text-[11px] font-mono tabular-nums">
                  <thead>
                    <tr className="text-slate-400 border-b border-slate-800">
                      <th className="py-1 pr-2 font-medium">Symbol</th>
                      <th className="py-1 px-2 font-medium">Maker / Taker</th>
                      <th className="py-1 px-2 font-medium">Live Spread</th>
                      <th className="py-1 px-2 font-medium">24h ADV</th>
                      <th className="py-1 px-2 font-medium">Source</th>
                      <th className="py-1 pl-2 font-medium text-right">Hash</th>
                    </tr>
                  </thead>
                  <tbody>
                    {costSchedules.map((s) => (
                      <tr key={s.schedule_id} className="border-b border-slate-800/50 last:border-b-0 text-slate-300">
                        <td className="py-1 pr-2 text-white">
                          {s.symbol} ({s.market_type})
                        </td>
                        <td className="py-1 px-2">
                          {s.maker_fee_bps.toFixed(1)} / {s.taker_fee_bps.toFixed(1)} bps
                        </td>
                        <td className="py-1 px-2">{s.quoted_spread_bps.toFixed(2)} bps</td>
                        <td className="py-1 px-2">${Math.round(s.adv_usd / 1_000_000)}M</td>
                        <td className="py-1 px-2">
                          {s.calibrated_from_live_book ? 'Live Book' : 'Manual'}
                        </td>
                        <td className="py-1 pl-2 text-right text-emerald-400">
                          {s.schedule_hash.slice(0, 10)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </form>
        )}

        {/* Honest Status / Gate / Error Feedback */}
        {statusMessage && (
          <div
            className={`px-3 py-2 rounded-lg border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
              statusMessage.kind === 'error'
                ? 'bg-rose-950/30 border-rose-800/70 text-rose-200'
                : statusMessage.kind === 'success'
                ? 'bg-emerald-950/30 border-emerald-800/70 text-emerald-200'
                : 'bg-slate-900 border-slate-800 text-slate-300'
            }`}
          >
            <span>{statusMessage.text}</span>
            {statusMessage.code === 'EXECUTION_COSTS_UNCONFIGURED_BLOCKED' && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={() => setShowCostDrawer(true)}
                  className="px-2.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold cursor-pointer"
                >
                  Configure Verified Costs
                </button>
                <button
                  onClick={() => {
                    setCostMode('test_fixture');
                    setStatusMessage({
                      kind: 'info',
                      text: 'Switched to Test Fixture (Research) mode. Promotion remains blocked until operator-verified cost schedules are saved.',
                    });
                  }}
                  className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 text-[11px] font-medium cursor-pointer"
                >
                  Use Test Fixture Mode
                </button>
              </div>
            )}
            {statusMessage.code === 'INSUFFICIENT_CLOSED_OHLCV_BARS' && (
              <button
                onClick={handleSyncBars}
                className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 text-[11px] font-medium shrink-0 cursor-pointer"
              >
                Sync Closed Bars Now
              </button>
            )}
          </div>
        )}
      </div>

      {/* KPI STRIP (FLAT SINGLE-ELEVATION, ZERO PILLS, TABULAR NUMERALS) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4">
          <div className="text-xs text-slate-400">Latest Run PBO (CSCV S=16, E=4)</div>
          <div className="text-xl font-mono tabular-nums font-semibold text-white mt-1">
            {latestRun && latestRun.pbo_status === 'OK' && latestRun.pbo_value !== null
              ? `${(latestRun.pbo_value * 100).toFixed(1)}%`
              : latestRun?.pbo_status ?? '—'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
            Gate &lt;= 50.0% · {latestRun ? `${latestRun.unique_evaluated} evaluated` : 'No run yet'}
          </div>
        </div>

        <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4">
          <div className="text-xs text-slate-400">Pareto Rank-1 Frontier</div>
          <div className="text-xl font-mono tabular-nums font-semibold text-white mt-1">
            {candidates.filter((c) => c.pareto_rank === 1).length}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
            of {candidates.length} stored · {candidates.filter((c) => c.productionEligible).length} eligible
          </div>
        </div>

        <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4">
          <div className="text-xs text-slate-400">MAP-Elites Coverage ({timeframe})</div>
          <div className="text-xl font-mono tabular-nums font-semibold text-white mt-1">
            {mapElites.length} / 9
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            Regime × Horizon specialist niches
          </div>
        </div>

        <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4">
          <div className="text-xs text-slate-400">Best Lo-Adjusted Sharpe</div>
          <div className="text-xl font-mono tabular-nums font-semibold text-emerald-400 mt-1">
            {candidates.length > 0
              ? Math.max(...candidates.map((c) => c.lo_adjusted_sharpe)).toFixed(2)
              : '—'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
            Persistent Trial N = {trialCountN}
          </div>
        </div>
      </div>

      {/* ANALYTICAL ROW: PARETO FRONTIER SCATTER + MAP-ELITES 3x3 GRID */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* NSGA-II Pareto Front Scatter */}
        <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-display font-semibold text-white">
                NSGA-II Pareto Frontier
              </h3>
              <p className="text-xs text-slate-400">
                Net Lo-Adjusted Sharpe vs Capital Preservation (1 − Max Drawdown)
              </p>
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              <span className="text-emerald-400">●</span> Eligible ·{' '}
              <span className="text-indigo-400">●</span> Rank-1 ·{' '}
              <span className="text-slate-500">●</span> Dominated
            </div>
          </div>

          {candidates.length === 0 ? (
            <div className="h-56 flex items-center justify-center border border-dashed border-slate-800 rounded-lg text-xs text-slate-500">
              Run Genome v2 evolution to plot the multi-objective Pareto front.
            </div>
          ) : (
            <div className="relative">
              <svg viewBox="0 0 520 220" className="w-full h-56 select-none">
                {/* Grid lines */}
                {[0.25, 0.5, 0.75, 1.0].map((frac) => {
                  const y = 185 - frac * 160;
                  const val = scatterBounds.minY + frac * (scatterBounds.maxY - scatterBounds.minY);
                  return (
                    <g key={frac}>
                      <line x1={46} y1={y} x2={504} y2={y} stroke="#1e293b" strokeWidth={1} />
                      <text x={40} y={y + 3} textAnchor="end" fill="#64748b" fontSize={9} fontFamily="monospace">
                        {(val * 100).toFixed(0)}%
                      </text>
                    </g>
                  );
                })}
                {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                  const x = 46 + frac * 458;
                  const val = scatterBounds.minX + frac * (scatterBounds.maxX - scatterBounds.minX);
                  return (
                    <g key={frac}>
                      <line x1={x} y1={20} x2={x} y2={185} stroke="#1e293b" strokeWidth={1} />
                      <text x={x} y={200} textAnchor="middle" fill="#64748b" fontSize={9} fontFamily="monospace">
                        {val.toFixed(1)}
                      </text>
                    </g>
                  );
                })}

                {/* Axis Labels */}
                <text x={275} y={215} textAnchor="middle" fill="#94a3b8" fontSize={10}>
                  Lo-Adjusted Sharpe
                </text>

                {/* Rank-1 Frontier Polyline */}
                {(() => {
                  const rank1 = candidates
                    .filter((c) => c.pareto_rank === 1)
                    .sort((a, b) => a.lo_adjusted_sharpe - b.lo_adjusted_sharpe);
                  if (rank1.length < 2) return null;
                  const pts = rank1
                    .map((c) => {
                      const cx =
                        46 +
                        ((c.lo_adjusted_sharpe - scatterBounds.minX) /
                          Math.max(0.01, scatterBounds.maxX - scatterBounds.minX)) *
                          458;
                      const cy =
                        185 -
                        ((Math.max(0, 1 - c.max_drawdown) - scatterBounds.minY) /
                          Math.max(0.01, scatterBounds.maxY - scatterBounds.minY)) *
                          160;
                      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
                    })
                    .join(' ');
                  return (
                    <polyline
                      points={pts}
                      fill="none"
                      stroke="#6366f1"
                      strokeWidth={1.5}
                      strokeDasharray="4 3"
                      opacity={0.75}
                    />
                  );
                })()}

                {/* Candidate Points */}
                {candidates.map((c) => {
                  const cx =
                    46 +
                    ((c.lo_adjusted_sharpe - scatterBounds.minX) /
                      Math.max(0.01, scatterBounds.maxX - scatterBounds.minX)) *
                      458;
                  const cy =
                    185 -
                    ((Math.max(0, 1 - c.max_drawdown) - scatterBounds.minY) /
                      Math.max(0.01, scatterBounds.maxY - scatterBounds.minY)) *
                      160;
                  const isSelected = c.candidate_id === selectedCandidate?.candidate_id;
                  const fill = c.productionEligible
                    ? '#10b981'
                    : c.pareto_rank === 1
                    ? '#6366f1'
                    : '#475569';
                  return (
                    <circle
                      key={c.candidate_id}
                      cx={cx}
                      cy={cy}
                      r={isSelected ? 6.5 : c.pareto_rank === 1 ? 5 : 3.5}
                      fill={fill}
                      stroke={isSelected ? '#ffffff' : '#0b1120'}
                      strokeWidth={isSelected ? 2 : 1}
                      className="cursor-pointer transition-all"
                      onMouseEnter={() => setHoveredCandidateId(c.candidate_id)}
                      onMouseLeave={() => setHoveredCandidateId(null)}
                      onClick={() => setSelectedCandidateId(c.candidate_id)}
                    />
                  );
                })}
              </svg>

              {/* Clean Footer Tooltip Strip */}
              {(() => {
                const focus =
                  candidates.find((c) => c.candidate_id === hoveredCandidateId) ?? selectedCandidate;
                if (!focus) return null;
                return (
                  <div className="text-[11px] font-mono tabular-nums text-slate-300 border-t border-slate-800 pt-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="truncate font-sans font-medium text-white">{focus.name}</span>
                    <span>
                      Rank #{focus.pareto_rank} · LoSR {focus.lo_adjusted_sharpe.toFixed(2)} · DSR{' '}
                      {(focus.dsr_probability * 100).toFixed(0)}% · MaxDD {(focus.max_drawdown * 100).toFixed(1)}%
                    </span>
                  </div>
                );
              })()}
            </div>
          )}
        </div>

        {/* MAP-Elites Regime × Horizon Specialist Grid */}
        <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-display font-semibold text-white">
                MAP-Elites Regime × Horizon Specialists
              </h3>
              <p className="text-xs text-slate-400">
                Best non-dominated genome discovered in each behavioral niche ({timeframe})
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {mapElites.length}/9 occupied
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                  <th className="py-2 pr-2 font-medium">Causal Regime</th>
                  {HORIZON_COLS.map((h) => (
                    <th key={h.key} className="py-2 px-2 font-medium">
                      {h.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {REGIME_ROWS.map((r) => (
                  <tr key={r.key} className="border-b border-slate-800/70 last:border-b-0">
                    <td className="py-2.5 pr-2 text-xs font-medium text-slate-300 whitespace-nowrap">
                      {r.label}
                    </td>
                    {HORIZON_COLS.map((h) => {
                      const cell = mapCellLookup.get(`${r.key}__${h.key}`);
                      const isSelected = cell && cell.candidate_id === selectedCandidate?.candidate_id;
                      return (
                        <td key={h.key} className="p-1.5 align-top">
                          {cell ? (
                            <button
                              onClick={() => setSelectedCandidateId(cell.candidate_id)}
                              className={`w-full text-left p-2 rounded-lg border transition-colors cursor-pointer ${
                                isSelected
                                  ? 'bg-indigo-950/60 border-indigo-500'
                                  : cell.productionEligible
                                  ? 'bg-emerald-950/25 border-emerald-800/60 hover:border-emerald-500/70'
                                  : 'bg-[#0f172a] border-slate-800 hover:border-slate-600'
                              }`}
                            >
                              <div className="text-[11px] font-medium text-white truncate">
                                {cell.archetype.replace(/_/g, ' ')}
                              </div>
                              <div className="text-xs font-mono tabular-nums text-emerald-400 mt-0.5">
                                SR {cell.lo_adjusted_sharpe.toFixed(2)}
                              </div>
                              <div className="text-[10px] font-mono tabular-nums text-slate-400 mt-0.5">
                                {cell.oos_trades} tr · {(cell.plateau_stability * 100).toFixed(0)}% plat
                              </div>
                            </button>
                          ) : (
                            <div className="w-full h-[64px] rounded-lg border border-dashed border-slate-800/80 flex items-center justify-center text-[10px] text-slate-600">
                              Unoccupied
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* HIGH-DENSITY CANDIDATE TABLE */}
      <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4 flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-display font-semibold text-white">
              Evaluated Genome v2 Candidates
            </h3>
            <p className="text-xs text-slate-400">
              Click any candidate to inspect its 5 chromosomes, ±10% plateau stability, and Pine v5/v6 export
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter name, archetype, hash..."
              className="bg-[#0f172a] border border-slate-800 rounded-lg px-2.5 py-1 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
            />
            <label className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={paretoOnly}
                onChange={(e) => setParetoOnly(e.target.checked)}
                className="accent-indigo-500"
              />
              <span>Pareto Rank-1 only</span>
            </label>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                <th className="py-2 pr-3 font-medium">Strategy / Archetype</th>
                <th className="py-2 px-2 font-medium cursor-pointer hover:text-white" onClick={() => toggleSort('pareto_rank')}>
                  Rank
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('lo_adjusted_sharpe')}>
                  OOS Lo SR
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('holdout_sharpe')}>
                  Holdout SR
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('dsr_probability')}>
                  DSR
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('pbo_value')}>
                  Real PBO
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('plateau_stability')}>
                  ±10% Plateau
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('max_drawdown')}>
                  MaxDD
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('oos_trades')}>
                  OOS Trades
                </th>
                <th className="py-2 px-2 font-medium text-right cursor-pointer hover:text-white" onClick={() => toggleSort('ast_node_count')}>
                  Nodes
                </th>
                <th className="py-2 pl-2 font-medium text-right">Gate Status</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                Array.from({ length: 4 }).map((_, idx) => (
                  <tr key={idx} className="border-b border-slate-800/60 h-10">
                    <td colSpan={11} className="py-2">
                      <div className="h-4 bg-slate-800/60 rounded animate-pulse w-full" />
                    </td>
                  </tr>
                ))
              ) : filteredCandidates.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-8 text-center text-slate-500">
                    No Genome v2 candidates persisted for {timeframe}. Click{' '}
                    <span className="text-slate-300 font-medium">Sync Historical Bars</span> then{' '}
                    <span className="text-slate-300 font-medium">Run Evolution</span> to begin.
                  </td>
                </tr>
              ) : (
                filteredCandidates.map((c) => {
                  const isSel = c.candidate_id === selectedCandidate?.candidate_id;
                  const isActiveChamp = activeChampion?.champion_id === c.candidate_id;
                  const hoSharpe = c.holdout?.evaluated ? c.holdout.loAdjustedSharpe : c.holdout_sharpe;
                  const hoPass = c.holdout?.passedHoldoutGate;
                  return (
                    <tr
                      key={c.candidate_id}
                      onClick={() => setSelectedCandidateId(c.candidate_id)}
                      className={`border-b border-slate-800/60 h-10 cursor-pointer transition-colors ${
                        isSel ? 'bg-indigo-950/40' : 'hover:bg-slate-900/70'
                      }`}
                    >
                      <td className="py-2 pr-3">
                        <div className="font-medium text-white truncate max-w-[230px]">
                          {c.name}
                          {isActiveChamp && <span className="text-emerald-400 ml-1.5 text-[11px]">(Active)</span>}
                        </div>
                        <div className="text-[10px] text-slate-500 font-mono">
                          {c.archetype} · {c.ast_hash.slice(0, 8)} · Gen {c.generation}
                        </div>
                      </td>
                      <td className="py-2 px-2 font-mono tabular-nums text-slate-300">#{c.pareto_rank}</td>
                      <td
                        className={`py-2 px-2 text-right font-mono tabular-nums font-medium ${
                          c.lo_adjusted_sharpe > 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {c.lo_adjusted_sharpe.toFixed(2)}
                      </td>
                      <td
                        className={`py-2 px-2 text-right font-mono tabular-nums font-medium ${
                          hoSharpe === null || hoSharpe === undefined
                            ? 'text-slate-500'
                            : hoPass
                            ? 'text-emerald-400'
                            : hoSharpe > 0
                            ? 'text-amber-300'
                            : 'text-rose-400'
                        }`}
                      >
                        {hoSharpe !== null && hoSharpe !== undefined ? hoSharpe.toFixed(2) : '—'}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-200">
                        {(c.dsr_probability * 100).toFixed(1)}%
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-200">
                        {c.pbo_status === 'OK' && c.pbo_value !== null
                          ? `${(c.pbo_value * 100).toFixed(1)}%`
                          : c.pbo_status}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-200">
                        {(c.plateau_stability * 100).toFixed(0)}%
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-300">
                        {(c.max_drawdown * 100).toFixed(1)}%
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-200">
                        {c.oos_trades}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-400">
                        {c.ast_node_count}
                      </td>
                      <td className="py-2 pl-2 text-right font-mono text-[11px]">
                        {c.productionEligible ? (
                          <span className="text-emerald-400">Eligible</span>
                        ) : (
                          <span className="text-amber-400">{c.unmetGates.length} unmet</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 5-CHROMOSOME INSPECTOR & PINE v5/v6 WORKBENCH */}
      <div className="bg-[#0b1120] border border-slate-800 rounded-xl p-4 flex flex-col gap-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-4 overflow-x-auto">
            {(
              [
                { id: 'ast', label: 'Logic AST', icon: GitBranch },
                { id: 'risk', label: 'Risk & Regime', icon: Sliders },
                { id: 'validation', label: 'Validation & Plateau', icon: ShieldCheck },
                { id: 'pine', label: 'Pine v5/v6 Workbench', icon: Code2 },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              const active = inspectorTab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => setInspectorTab(t.id)}
                  className={`pb-2 -mb-[13px] text-xs font-medium flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                    active
                      ? 'border-indigo-500 text-white'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon size={14} />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>

          {selectedCandidate && (
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono text-slate-400 hidden md:inline">
                {selectedCandidate.name} · {selectedCandidate.ast_hash.slice(0, 10)}
              </span>
              <button
                onClick={() => handleApproveChampion(selectedCandidate.candidate_id)}
                disabled={
                  !selectedCandidate.productionEligible ||
                  promotingId === selectedCandidate.candidate_id
                }
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed ${
                  selectedCandidate.productionEligible
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer'
                    : 'bg-[#0f172a] border border-slate-800 text-slate-500'
                }`}
                title={
                  selectedCandidate.productionEligible
                    ? 'Enforces OD-4 Option B operator approval, live-book cost re-verification, CSCV PBO, DSR, ±10% plateau, and 20% sealed holdout gates'
                    : `Blocked — candidate has unmet safety gates: ${(selectedCandidate.unmetGates ?? []).join(', ') || 'not production eligible'}`
                }
              >
                <ShieldCheck size={13} />
                <span>
                  {promotingId === selectedCandidate.candidate_id
                    ? 'Checking Gates...'
                    : selectedCandidate.productionEligible
                      ? 'Approve Paper Champion'
                      : 'Gates Unmet'}
                </span>
              </button>
            </div>
          )}
        </div>

        {/* TAB 1: LOGIC AST */}
        {inspectorTab === 'ast' && (
          selectedCandidate?.genome ? (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3">
                <div className="text-xs font-semibold text-emerald-400 mb-2">
                  Long Entry Expression Tree
                </div>
                <div className="font-mono text-xs space-y-1">
                  {renderLogicTreeLines(selectedCandidate.genome.logic?.longTree).map((line, idx) => (
                    <div
                      key={idx}
                      style={{ paddingLeft: `${line.depth * 16}px` }}
                      className={
                        line.kind === 'op'
                          ? 'text-indigo-300 font-semibold'
                          : line.kind === 'weight'
                          ? 'text-amber-300'
                          : 'text-slate-200'
                      }
                    >
                      {line.text}
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3">
                <div className="text-xs font-semibold text-rose-400 mb-2">
                  Short Entry Expression Tree
                </div>
                <div className="font-mono text-xs space-y-1">
                  {renderLogicTreeLines(selectedCandidate.genome.logic?.shortTree).map((line, idx) => (
                    <div
                      key={idx}
                      style={{ paddingLeft: `${line.depth * 16}px` }}
                      className={
                        line.kind === 'op'
                          ? 'text-indigo-300 font-semibold'
                          : line.kind === 'weight'
                          ? 'text-amber-300'
                          : 'text-slate-200'
                      }
                    >
                      {line.text}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="text-xs text-slate-500 py-6 text-center">
              Select a candidate above to inspect its canonical Entry Logic AST.
            </div>
          )
        )}

        {/* TAB 2: RISK, REGIME, MTF & EXECUTION CHROMOSOMES */}
        {inspectorTab === 'risk' && (
          selectedCandidate?.genome ? (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 space-y-1.5">
                  <div className="font-semibold text-white">Triple-Barrier Exit Risk</div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Profit Take</span>
                    <span>{Number(selectedCandidate.genome.exitRisk?.ptAtrMult ?? 0).toFixed(2)}× ATR</span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Stop Loss</span>
                    <span>{Number(selectedCandidate.genome.exitRisk?.slAtrMult ?? 0).toFixed(2)}× ATR</span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Vertical Horizon</span>
                    <span>{selectedCandidate.genome.exitRisk?.verticalHorizonBars ?? 0} bars</span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Trailing</span>
                    <span>
                      {selectedCandidate.genome.exitRisk?.trailingActivateR > 0
                        ? `Act ${Number(selectedCandidate.genome.exitRisk.trailingActivateR).toFixed(2)}R / ${Number(selectedCandidate.genome.exitRisk.trailingAtrMult ?? 0).toFixed(2)}×ATR`
                        : 'Off'}
                    </span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Breakeven / Cooldown</span>
                    <span>
                      {selectedCandidate.genome.exitRisk?.breakevenR > 0
                        ? `${Number(selectedCandidate.genome.exitRisk.breakevenR).toFixed(2)}R`
                        : 'Off'}{' '}
                      / {selectedCandidate.genome.exitRisk?.cooldownBars ?? 0}b
                    </span>
                  </div>
                </div>

                <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 space-y-1.5">
                  <div className="font-semibold text-white">Causal Regime Router (HMM)</div>
                  <div className="flex justify-between font-mono tabular-nums gap-2">
                    <span className="text-slate-400 shrink-0">Allowed</span>
                    <span className="text-right">
                      {[
                        selectedCandidate.genome.regime?.allowLowVolRange && 'LOW_VOL',
                        selectedCandidate.genome.regime?.allowTrendExpansion && 'TREND',
                        selectedCandidate.genome.regime?.allowHighVolStress && 'HIGH_VOL',
                      ]
                        .filter(Boolean)
                        .join(', ') || 'None'}
                    </span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Volatility Band</span>
                    <span>
                      {Math.round(Number(selectedCandidate.genome.regime?.minVolatilityBps ?? 0))}–
                      {Math.round(Number(selectedCandidate.genome.regime?.maxVolatilityBps ?? 0))} bps
                    </span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Trend Efficiency</span>
                    <span>&gt;= {Number(selectedCandidate.genome.regime?.trendEfficiencyThreshold ?? 0).toFixed(2)}</span>
                  </div>
                </div>

                <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 space-y-1.5">
                  <div className="font-semibold text-white">Multi-Timeframe Context</div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">HTF Filter</span>
                    <span>
                      {selectedCandidate.genome.mtfContext?.enabled
                        ? `Enabled (${selectedCandidate.genome.mtfContext.higherTimeframe})`
                        : 'Off'}
                    </span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">HTF EMA Pair</span>
                    <span>
                      {selectedCandidate.genome.mtfContext?.emaFast ?? 21} /{' '}
                      {selectedCandidate.genome.mtfContext?.emaSlow ?? 55}
                    </span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Trend Alignment</span>
                    <span>{selectedCandidate.genome.mtfContext?.requireTrendAlignment ? 'Required' : 'Optional'}</span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Max HTF ATR Ratio</span>
                    <span>{Number(selectedCandidate.genome.mtfContext?.maxHtfAtrRatio ?? 0).toFixed(2)}×</span>
                  </div>
                </div>

                <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 space-y-1.5">
                  <div className="font-semibold text-white">Execution &amp; Sizing</div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Order Mode</span>
                    <span>{selectedCandidate.genome.execution?.preferredOrderType ?? 'TAKER'}</span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">CUSUM Gate</span>
                    <span>
                      {Number(selectedCandidate.genome.execution?.kCusum ?? 0) > 0
                        ? `k=${Number(selectedCandidate.genome.execution.kCusum).toFixed(2)}σ`
                        : 'Off'}
                    </span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Bet Sizing Exp</span>
                    <span>{Number(selectedCandidate.genome.execution?.betSizingExponent ?? 1).toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between font-mono tabular-nums">
                    <span className="text-slate-400">Max Entries / Day</span>
                    <span>{selectedCandidate.genome.execution?.maxEntriesPerDay ?? 0}</span>
                  </div>
                </div>
              </div>

              {selectedCandidate.genome.pineMeta?.activeInputValues &&
                Object.keys(selectedCandidate.genome.pineMeta.activeInputValues).length > 0 && (
                  <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 text-xs">
                    <div className="font-semibold text-indigo-300 mb-1.5">
                      Evolved Pine Script Input Parameters (Fidelity Lineage)
                    </div>
                    <div className="flex flex-wrap gap-3 font-mono text-[11px] text-slate-300">
                      {Object.entries(selectedCandidate.genome.pineMeta.activeInputValues).map(([k, v]) => (
                        <span key={k}>
                          <span className="text-slate-400">{k}</span>={String(v)}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
            </div>
          ) : (
            <div className="text-xs text-slate-500 py-6 text-center">
              Select a candidate to inspect chromosomes 2-5.
            </div>
          )
        )}

        {/* TAB 3: VALIDATION, SEALED HOLDOUT, REAL PBO & ±10% PLATEAU SENSITIVITY */}
        {inspectorTab === 'validation' && (
          selectedCandidate ? (
            <div className="flex flex-col gap-4">
              {selectedCandidate.unmetGates.length > 0 ? (
                <div className="bg-amber-950/25 border border-amber-800/60 rounded-lg p-3 text-xs text-amber-200 flex items-start gap-2">
                  <ShieldAlert size={15} className="shrink-0 mt-0.5 text-amber-400" />
                  <div>
                    <div className="font-semibold text-amber-100">
                      Promotion Blocked — {selectedCandidate.unmetGates.length} Unmet Gate(s)
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-amber-200/90">
                      {selectedCandidate.unmetGates.join(' · ')}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="bg-emerald-950/25 border border-emerald-800/60 rounded-lg p-3 text-xs text-emerald-200 flex items-center gap-2">
                  <ShieldCheck size={15} className="text-emerald-400" />
                  <span>
                    Passed all institutional gates (Verified Costs, Real CSCV PBO &lt;= 0.50, DSR &gt;= 0.95, OOS ±10% Plateau &gt;= 50%, and 20% Sealed Holdout). Ready for operator approval.
                  </span>
                </div>
              )}

              {/* 20% Sealed Out-of-Sample Holdout Panel */}
              <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white">
                    20% Sealed Chronological Holdout (Untouched During Evolution)
                  </span>
                  {selectedCandidate.holdout?.evaluated ? (
                    <span
                      className={`text-[11px] font-mono font-semibold ${
                        selectedCandidate.holdout.passedHoldoutGate ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {selectedCandidate.holdout.passedHoldoutGate ? 'HOLDOUT PASS' : 'HOLDOUT FAIL'}
                    </span>
                  ) : (
                    <span className="text-[11px] font-mono text-slate-500">NOT FINALIST</span>
                  )}
                </div>

                {selectedCandidate.holdout?.evaluated ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs font-mono tabular-nums">
                    <div>
                      <div className="text-[10px] text-slate-400">Holdout Lo SR</div>
                      <div
                        className={
                          selectedCandidate.holdout.loAdjustedSharpe > 0 ? 'text-emerald-400' : 'text-rose-400'
                        }
                      >
                        {selectedCandidate.holdout.loAdjustedSharpe.toFixed(2)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Holdout Trades</div>
                      <div className="text-slate-200">{selectedCandidate.holdout.trades}</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Win Rate</div>
                      <div className="text-slate-200">
                        {(selectedCandidate.holdout.winRate * 100).toFixed(1)}%
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Mean Net (bps)</div>
                      <div className="text-slate-200">
                        {selectedCandidate.holdout.meanNetReturnBps.toFixed(1)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Holdout MaxDD</div>
                      <div className="text-slate-200">
                        {(selectedCandidate.holdout.maxDrawdown * 100).toFixed(1)}%
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Holdout Bars</div>
                      <div className="text-slate-300">{selectedCandidate.holdout.barsTested}</div>
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-400">
                    {selectedCandidate.holdout?.reason ||
                      'Sealed 20% chronological holdout runs strictly once on top Pareto Rank-1 and MAP-Elites finalists at the end of evolution.'}
                  </div>
                )}
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-[11px] text-slate-400">
                      <th className="py-2 pr-3 font-medium">±10% Perturbation Neighbor</th>
                      <th className="py-2 px-2 font-medium">Shift</th>
                      <th className="py-2 px-2 font-medium text-right">Lo Sharpe</th>
                      <th className="py-2 px-2 font-medium text-right">Mean Net (bps)</th>
                      <th className="py-2 px-2 font-medium text-right">OOS Trades</th>
                      <th className="py-2 pl-2 font-medium text-right">Edge Retained</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedCandidate.plateau?.neighbors?.length ? (
                      selectedCandidate.plateau.neighbors.map((n, i) => (
                        <tr key={i} className="border-b border-slate-800/60 h-9">
                          <td className="py-1.5 pr-3 text-slate-200">{n.label}</td>
                          <td className="py-1.5 px-2 font-mono text-slate-400">{n.direction}</td>
                          <td className="py-1.5 px-2 text-right font-mono tabular-nums text-slate-200">
                            {n.loSharpe.toFixed(2)}
                          </td>
                          <td className="py-1.5 px-2 text-right font-mono tabular-nums text-slate-300">
                            {n.meanNetReturnBps.toFixed(1)}
                          </td>
                          <td className="py-1.5 px-2 text-right font-mono tabular-nums text-slate-300">
                            {n.oosTrades}
                          </td>
                          <td className="py-1.5 pl-2 text-right font-mono text-[11px]">
                            {n.retainedEdge ? (
                              <span className="text-emerald-400">Pass</span>
                            ) : (
                              <span className="text-rose-400">Cliff</span>
                            )}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={6} className="py-4 text-center text-slate-500">
                          Plateau neighborhood check runs on the top 6 Pareto candidates per evolution batch.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="text-xs text-slate-500 py-6 text-center">
              Select a candidate to inspect validation gates and ±10% plateau stability.
            </div>
          )
        )}

        {/* TAB 4: PINE SCRIPT v5/v6 IMPORT, COMPILE & LOSSLESS EXPORT WORKBENCH */}
        {inspectorTab === 'pine' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Left Pane: Import & Compile Pine v5/v6 */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-white">
                  Import Pine Script v5/v6 (Safe AST Compiler)
                </span>
                <div className="flex items-center gap-2">
                  {pineStrategies.length > 0 && (
                    <select
                      onChange={(e) => {
                        const s = pineStrategies.find((x) => String(x.id) === e.target.value);
                        if (s?.pine_source) setPineInput(s.pine_source);
                      }}
                      defaultValue=""
                      className="bg-[#0f172a] border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-300"
                    >
                      <option value="" disabled>
                        Load from Strategy Pool...
                      </option>
                      {pineStrategies.map((s) => (
                        <option key={s.id} value={String(s.id)}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    onClick={() => setPineInput(SAMPLE_PINE_V5)}
                    className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
                  >
                    Reset Sample
                  </button>
                </div>
              </div>

              <textarea
                value={pineInput}
                onChange={(e) => setPineInput(e.target.value)}
                rows={13}
                spellCheck={false}
                className="w-full bg-[#060911] border border-slate-800 rounded-lg p-3 font-mono text-[11px] text-slate-200 focus:outline-none focus:border-indigo-500 resize-y"
              />

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  onClick={handleCompilePine}
                  disabled={compilingPine}
                  className="px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f172a] hover:border-slate-500 text-xs font-medium text-slate-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Layers size={13} />
                  <span>{compilingPine ? 'Compiling...' : 'Compile & Inspect AST'}</span>
                </button>
                <button
                  onClick={() => handleRunEvolution(pineInput)}
                  disabled={runningEvolution}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Play size={13} />
                  <span>{runningEvolution ? 'Evolving...' : 'Evolve This Pine Strategy'}</span>
                </button>
              </div>

              {pinePreview && (
                <div className="bg-[#0f172a] border border-slate-800 rounded-lg p-3 text-[11px] space-y-1.5">
                  {pinePreview.usedFallbackLogic && (
                    <div className="bg-amber-950/40 border border-amber-700/70 rounded px-2.5 py-1.5 text-amber-200 flex items-start gap-2">
                      <ShieldAlert size={14} className="shrink-0 mt-0.5 text-amber-400" />
                      <span>
                        Fallback AST used: no supported <code>strategy.entry</code> condition was parsed directly from this Pine Script, so a default EMA crossover AST was substituted.
                      </span>
                    </div>
                  )}
                  <div className="font-medium text-slate-200">
                    Compiled: {pinePreview.strategyTitle} (v{pinePreview.pineVersion}) ·{' '}
                    {pinePreview.inputs.length} bounded inputs · {pinePreview.parsedVariables.length} vars
                  </div>
                  {pinePreview.inputs.length > 0 && (
                    <div className="font-mono text-slate-400">
                      Inputs:{' '}
                      {pinePreview.inputs
                        .map((i) => `${i.name}=${i.defval}${i.minval !== undefined ? ` [${i.minval}..${i.maxval}]` : ''}`)
                        .join(' · ')}
                    </div>
                  )}
                  {pinePreview.warnings.length > 0 && (
                    <div className="text-amber-300">
                      Warnings: {pinePreview.warnings.join(' · ')}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right Pane: Lossless TradingView Pine v5/v6 Exporter */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-white">
                  TradingView Pine Export
                </span>
                <div className="flex items-center gap-2">
                  <select
                    value={exportMode}
                    onChange={(e) => setExportMode(e.target.value as 'STRUCTURAL_EXPORT' | 'FIDELITY_PATCH')}
                    className="bg-[#0f172a] border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-200"
                  >
                    <option value="STRUCTURAL_EXPORT">Full AST Export</option>
                    <option value="FIDELITY_PATCH">Fidelity Input Patch</option>
                  </select>
                  <select
                    value={exportTargetVersion}
                    onChange={(e) => setExportTargetVersion(Number(e.target.value) as 5 | 6)}
                    className="bg-[#0f172a] border border-slate-800 rounded px-2 py-1 text-[11px] font-mono text-slate-200"
                  >
                    <option value={5}>Pine v5</option>
                    <option value={6}>Pine v6</option>
                  </select>
                </div>
              </div>

              <textarea
                readOnly
                value={exportedPineText || '// Select an evolved candidate or compile Pine Script to preview export.'}
                rows={13}
                spellCheck={false}
                className="w-full bg-[#060911] border border-slate-800 rounded-lg p-3 font-mono text-[11px] text-emerald-200/90 focus:outline-none resize-y"
              />

              <div className="flex items-center gap-2">
                <button
                  onClick={handleCopyPine}
                  disabled={!exportedPineText}
                  className="px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f172a] hover:border-slate-500 text-xs font-medium text-slate-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {copiedPine ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
                  <span>{copiedPine ? 'Copied' : 'Copy Pine Script'}</span>
                </button>
                <button
                  onClick={handleDownloadPine}
                  disabled={!exportedPineText}
                  className="px-3 py-1.5 rounded-lg border border-slate-700 bg-[#0f172a] hover:border-slate-500 text-xs font-medium text-slate-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Download size={13} />
                  <span>Download .pine</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
