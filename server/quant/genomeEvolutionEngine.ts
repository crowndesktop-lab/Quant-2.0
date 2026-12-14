import crypto from 'node:crypto';
import {
  CausalIndicatorCache,
  GenomeClosedBar,
  GenomeExecutionCostSchedule,
  evaluateGenomeV2OnClosedBars,
  filterStrictlyClosedBars,
  getTimeframeMs,
} from './genomeEvaluator.js';
import {
  GENOME_MAX_DEPTH,
  GENOME_MAX_NODES_PER_SIDE,
  HermesGenomeV2,
  IndicatorKind,
  LogicNode,
  RegimeLabel,
  ValueExpr,
  countLogicNodes,
  createPresetGenomeV2Archetypes,
  normalizeGenomeV2,
} from './genomeV2.js';
import {
  clampPineInputValue,
  exportGenomeV2ToPineScript,
  patchPineSourceInputs,
  recompilePineWithInputOverrides,
} from './pineAstCompiler.js';
import {
  PboCscvResult,
  computeDsrAndMinBtl,
  computeLoAdjustedSharpe,
  computePboCscv,
} from './validation.js';

// ============================================================================
// HYBRID NSGA-II + DIFFERENTIAL EVOLUTION + MAP-ELITES EVOLUTION ENGINE
// Strictly Causal · Trial-Count Tracked · Real CSCV PBO · ±10% Plateau Check
// ============================================================================

export type EvolutionSearchMode = 'PRO_ADAPTIVE' | 'PINE_FIDELITY' | 'STRUCTURAL_AST';
export type HorizonNicheBucket = 'SCALP_SHORT' | 'SWING_MID' | 'POSITION_LONG';

export interface PlateauNeighborResult {
  readonly label: string;
  readonly direction: '-10%' | '+10%';
  readonly oosTrades: number;
  readonly loSharpe: number;
  readonly meanNetReturnBps: number;
  readonly retainedEdge: boolean;
}

export interface PlateauRobustnessReport {
  readonly testedNeighbors: number;
  readonly retainedNeighbors: number;
  readonly stabilityScore: number; // 0..1
  readonly passedPlateauGate: boolean;
  readonly neighbors: readonly PlateauNeighborResult[];
}

export interface CandidateObjectives {
  readonly netLoSharpe: number;
  readonly antiOverfitScore: number;
  readonly tailSafety: number;
  readonly parsimonyAndDiversity: number;
}

export interface SealedHoldoutReport {
  readonly evaluated: boolean;
  readonly barsTested: number;
  readonly trades: number;
  readonly winRate: number;
  readonly profitFactor: number;
  readonly meanNetReturnBps: number;
  readonly loAdjustedSharpe: number;
  readonly maxDrawdown: number;
  readonly passedHoldoutGate: boolean;
}

export interface EvaluatedGenomeV2Candidate {
  readonly candidateId: string;
  readonly genome: HermesGenomeV2;
  readonly modeApplied: EvolutionSearchMode;
  readonly oosTrades: number;
  readonly oosWinRate: number;
  readonly profitFactor: number;
  readonly meanNetReturnBps: number;
  readonly annualizedSharpe: number;
  readonly loAdjustedSharpe: number;
  readonly maxDrawdown: number;
  readonly cvar95Bps: number;
  readonly avgHoldBars: number;
  readonly foldConsistency: number;
  readonly dsrProbability: number;
  readonly pboValue: number | null;
  readonly pboStatus: string;
  readonly plateau: PlateauRobustnessReport;
  readonly holdout: SealedHoldoutReport;
  readonly objectives: CandidateObjectives;
  readonly paretoRank: number;
  readonly crowdingDistance: number;
  readonly regimeNiche: RegimeLabel;
  readonly horizonNiche: HorizonNicheBucket;
  readonly astNodeCount: number;
  readonly exportedPineV5: string;
  readonly exportedPineV6: string;
  readonly productionEligible: boolean;
  readonly unmetGates: readonly string[];
  readonly barNetReturns: Float64Array;
}

export interface MapElitesCellEntry {
  readonly cellKey: string;
  readonly regimeNiche: RegimeLabel;
  readonly horizonNiche: HorizonNicheBucket;
  readonly candidateId: string;
  readonly genomeId: string;
  readonly astHash: string;
  readonly name: string;
  readonly archetype: string;
  readonly fitnessScore: number;
  readonly loAdjustedSharpe: number;
  readonly dsrProbability: number;
  readonly pboValue: number | null;
  readonly maxDrawdown: number;
  readonly oosTrades: number;
  readonly plateauStability: number;
  readonly productionEligible: boolean;
}

export interface HybridEvolutionRunReport {
  readonly runId: string;
  readonly mode: EvolutionSearchMode;
  readonly adaptiveEscalations: number;
  readonly timeframe: '15m' | '30m' | '1h' | '2h' | '4h';
  readonly symbols: readonly string[];
  readonly barsPerSymbol: Record<string, number>;
  readonly holdoutBarsPerSymbol: Record<string, number>;
  readonly generationsRequested: number;
  readonly populationSize: number;
  readonly uniqueGenomesEvaluated: number;
  readonly duplicateAstSkips: number;
  readonly trialCountBefore: number;
  readonly trialCountAfter: number;
  readonly pboSummary: PboCscvResult;
  readonly paretoFront: readonly EvaluatedGenomeV2Candidate[];
  readonly allCandidates: readonly EvaluatedGenomeV2Candidate[];
  readonly mapElitesArchive: readonly MapElitesCellEntry[];
  readonly bestCandidateId: string | null;
  readonly generationTelemetry: readonly {
    readonly generation: number;
    readonly phase: 'FIDELITY_DE' | 'STRUCTURAL_GP';
    readonly uniqueEvaluated: number;
    readonly bestLoSharpe: number;
    readonly bestDsr: number;
    readonly paretoCount: number;
    readonly occupiedNiches: number;
    readonly shadeF?: number;
    readonly shadeCr?: number;
  }[];
  readonly createdAtUtc: string;
}

// Deterministic Mulberry32 PRNG (zero Math.random())
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function classifyHorizonNiche(avgHoldBars: number): HorizonNicheBucket {
  if (avgHoldBars <= 4) return 'SCALP_SHORT';
  if (avgHoldBars <= 10) return 'SWING_MID';
  return 'POSITION_LONG';
}

// ============================================================================
// AST Mutation, Differential Evolution & Subtree Crossover Operators
// ============================================================================

const FILTER_PREDICATE_LIBRARY: ReadonlyArray<{
  side: 'LONG' | 'SHORT' | 'BOTH';
  make: (rand: () => number) => LogicNode;
}> = [
  {
    side: 'BOTH',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'ADX', period: Math.round(10 + rand() * 10) },
      op: '>',
      right: { type: 'CONST', value: Math.round(16 + rand() * 14) },
    }),
  },
  {
    side: 'BOTH',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'VOL_RATIO', period: 20 },
      op: '>',
      right: { type: 'CONST', value: Number((1.05 + rand() * 0.55).toFixed(2)) },
    }),
  },
  {
    side: 'LONG',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'VWAP_ZSCORE', period: 24 },
      op: '<',
      right: { type: 'CONST', value: Number((-0.4 - rand() * 1.4).toFixed(2)) },
    }),
  },
  {
    side: 'SHORT',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'VWAP_ZSCORE', period: 24 },
      op: '>',
      right: { type: 'CONST', value: Number((0.4 + rand() * 1.4).toFixed(2)) },
    }),
  },
  {
    side: 'LONG',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'RSI', period: Math.round(8 + rand() * 14) },
      op: '<',
      right: { type: 'CONST', value: Math.round(25 + rand() * 18) },
    }),
  },
  {
    side: 'SHORT',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'RSI', period: Math.round(8 + rand() * 14) },
      op: '>',
      right: { type: 'CONST', value: Math.round(57 + rand() * 18) },
    }),
  },
  {
    side: 'LONG',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'SUPERTREND_DIR', period: Math.round(8 + rand() * 8), mult: Number((1.8 + rand() * 1.4).toFixed(2)) },
      op: '>',
      right: { type: 'CONST', value: 0 },
    }),
  },
  {
    side: 'SHORT',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'SUPERTREND_DIR', period: Math.round(8 + rand() * 8), mult: Number((1.8 + rand() * 1.4).toFixed(2)) },
      op: '<',
      right: { type: 'CONST', value: 0 },
    }),
  },
  {
    side: 'LONG',
    make: () => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'MACD_HIST_SLOPE', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 },
      op: '>',
      right: { type: 'CONST', value: 0 },
    }),
  },
  {
    side: 'SHORT',
    make: () => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'MACD_HIST_SLOPE', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 },
      op: '<',
      right: { type: 'CONST', value: 0 },
    }),
  },
  {
    side: 'LONG',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'STOCH_RSI', period: 14 },
      op: '<',
      right: { type: 'CONST', value: Math.round(20 + rand() * 25) },
    }),
  },
  {
    side: 'SHORT',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'STOCH_RSI', period: 14 },
      op: '>',
      right: { type: 'CONST', value: Math.round(55 + rand() * 25) },
    }),
  },
  {
    side: 'BOTH',
    make: (rand) => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'ATR_RATIO', fastPeriod: 7, slowPeriod: 28 },
      op: '>',
      right: { type: 'CONST', value: Number((0.85 + rand() * 0.45).toFixed(2)) },
    }),
  },
  {
    side: 'LONG',
    make: () => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'DI_PLUS', period: 14 },
      op: '>',
      right: { type: 'INDICATOR', kind: 'DI_MINUS', period: 14 },
    }),
  },
  {
    side: 'SHORT',
    make: () => ({
      type: 'COMPARE',
      left: { type: 'INDICATOR', kind: 'DI_MINUS', period: 14 },
      op: '>',
      right: { type: 'INDICATOR', kind: 'DI_PLUS', period: 14 },
    }),
  },
];

function scaleValueExprNumerics(
  expr: ValueExpr,
  factor: number,
  rand?: () => number,
  prob = 1.0
): ValueExpr {
  if (expr.type === 'CONST') {
    if (rand && rand() > prob) return expr;
    if (Math.abs(expr.value) < 1e-6) return expr; // preserve zero sign pivots
    return { type: 'CONST', value: Number((expr.value * factor).toFixed(3)) };
  }
  if (expr.type === 'INDICATOR') {
    const shouldMutate = !rand || rand() <= prob;
    if (!shouldMutate) return expr;
    return {
      ...expr,
      ...(expr.period !== undefined
        ? { period: clamp(Math.round(expr.period * factor), 4, 80) }
        : {}),
      ...(expr.fastPeriod !== undefined
        ? { fastPeriod: clamp(Math.round(expr.fastPeriod * factor), 3, 35) }
        : {}),
      ...(expr.slowPeriod !== undefined
        ? {
            slowPeriod: clamp(
              Math.round(expr.slowPeriod * factor),
              (expr.fastPeriod ?? 9) + 3,
              90
            ),
          }
        : {}),
      ...(expr.mult !== undefined
        ? { mult: Number(clamp(expr.mult * factor, 0.8, 4.0).toFixed(2)) }
        : {}),
    };
  }
  if (expr.type === 'UNARY') {
    return {
      ...expr,
      operand: scaleValueExprNumerics(expr.operand, factor, rand, prob),
    };
  }
  return {
    type: 'MATH',
    op: expr.op,
    left: scaleValueExprNumerics(expr.left, factor, rand, prob),
    right: scaleValueExprNumerics(expr.right, factor, rand, prob),
  };
}

function mutateLogicNumerics(
  node: LogicNode,
  rand: () => number,
  stepScale = 0.22
): LogicNode {
  const jitter = () => 1 + (rand() * 2 - 1) * stepScale;
  switch (node.type) {
    case 'COMPARE':
      return {
        ...node,
        left: scaleValueExprNumerics(node.left, jitter(), rand, 0.45),
        right: scaleValueExprNumerics(node.right, jitter(), rand, 0.65),
      };
    case 'CROSSOVER':
    case 'CROSSUNDER':
      return {
        ...node,
        left: scaleValueExprNumerics(node.left, jitter(), rand, 0.5),
        right: scaleValueExprNumerics(node.right, jitter(), rand, 0.5),
      };
    case 'NOT':
      return { type: 'NOT', child: mutateLogicNumerics(node.child, rand, stepScale) };
    case 'PERSISTED':
      return {
        type: 'PERSISTED',
        child: mutateLogicNumerics(node.child, rand, stepScale),
        bars: clamp(node.bars + (rand() < 0.35 ? (rand() < 0.5 ? -1 : 1) : 0), 1, 5),
      };
    case 'AND':
    case 'OR':
      return {
        type: node.type,
        children: node.children.map((c) => mutateLogicNumerics(c, rand, stepScale)),
      };
    case 'AT_LEAST_K_OF_N':
      return {
        type: 'AT_LEAST_K_OF_N',
        k: clamp(node.k + (rand() < 0.25 ? (rand() < 0.5 ? -1 : 1) : 0), 1, node.children.length),
        children: node.children.map((c) => mutateLogicNumerics(c, rand, stepScale)),
      };
    case 'WEIGHTED_SCORE':
      return {
        type: 'WEIGHTED_SCORE',
        threshold: Number(clamp(node.threshold + (rand() - 0.5) * 0.16, 0.3, 0.88).toFixed(3)),
        terms: node.terms.map((t) => ({
          weight: Number(clamp(t.weight + (rand() - 0.5) * 0.2, 0.08, 0.9).toFixed(3)),
          condition: mutateLogicNumerics(t.condition, rand, stepScale),
        })),
      };
  }
}

function mutateLogicStructure(
  node: LogicNode,
  side: 'LONG' | 'SHORT',
  rand: () => number
): LogicNode {
  const opRoll = rand();
  const eligiblePreds = FILTER_PREDICATE_LIBRARY.filter(
    (p) => p.side === side || p.side === 'BOTH'
  );
  const randomPred = eligiblePreds[Math.floor(rand() * eligiblePreds.length)]!.make(rand);

  // 1. Insert new predicate into group or convert leaf into AT_LEAST_K_OF_N / AND
  if (opRoll < 0.36) {
    if (node.type === 'AND' || node.type === 'OR' || node.type === 'AT_LEAST_K_OF_N') {
      if (node.children.length < 5) {
        const nextChildren = [...node.children, randomPred];
        if (node.type === 'AT_LEAST_K_OF_N') {
          return {
            type: 'AT_LEAST_K_OF_N',
            k: clamp(node.k, 1, nextChildren.length),
            children: nextChildren,
          };
        }
        const useKofN = rand() < 0.55;
        if (useKofN) {
          return {
            type: 'AT_LEAST_K_OF_N',
            k: Math.max(2, nextChildren.length - 1),
            children: nextChildren,
          };
        }
        return {
          type: node.type,
          children: nextChildren,
        };
      }
    }
    return {
      type: 'AT_LEAST_K_OF_N',
      k: 2,
      children: [node, randomPred],
    };
  }

  // 2. Replace one predicate inside a group
  if (opRoll < 0.68 && (node.type === 'AND' || node.type === 'OR' || node.type === 'AT_LEAST_K_OF_N')) {
    const idx = Math.floor(rand() * node.children.length);
    const nextChildren = node.children.map((c, i) => (i === idx ? randomPred : c));
    return { ...node, children: nextChildren };
  }

  // 3. Prune one predicate (anti-bloat simplification!)
  if (opRoll < 0.86 && (node.type === 'AND' || node.type === 'OR' || node.type === 'AT_LEAST_K_OF_N') && node.children.length > 2) {
    const idx = Math.floor(rand() * node.children.length);
    const nextChildren = node.children.filter((_, i) => i !== idx);
    if (node.type === 'AT_LEAST_K_OF_N') {
      return {
        type: 'AT_LEAST_K_OF_N',
        k: clamp(node.k, 1, nextChildren.length),
        children: nextChildren,
      };
    }
    return { ...node, children: nextChildren };
  }

  // 4. Soften AND -> AT_LEAST_K_OF_N or harden AT_LEAST_K_OF_N -> AND
  if (node.type === 'AND' && node.children.length >= 2) {
    return {
      type: 'AT_LEAST_K_OF_N',
      k: Math.max(1, node.children.length - 1),
      children: node.children,
    };
  }
  if (node.type === 'AT_LEAST_K_OF_N') {
    return {
      type: 'AT_LEAST_K_OF_N',
      k: clamp(node.k + (rand() < 0.5 ? 1 : -1), 1, node.children.length),
      children: node.children,
    };
  }

  return mutateLogicNumerics(node, rand, 0.25);
}

function collectSubtrees(node: LogicNode, out: LogicNode[] = []): LogicNode[] {
  out.push(node);
  if (node.type === 'AND' || node.type === 'OR' || node.type === 'AT_LEAST_K_OF_N') {
    for (const c of node.children) collectSubtrees(c, out);
  } else if (node.type === 'NOT' || node.type === 'PERSISTED') {
    collectSubtrees(node.child, out);
  } else if (node.type === 'WEIGHTED_SCORE') {
    for (const t of node.terms) collectSubtrees(t.condition, out);
  }
  return out;
}

/**
 * True internal AST subtree crossover: splices a donor subtree from treeB into an internal slot of treeA.
 */
function crossoverLogicSubtrees(
  treeA: LogicNode,
  treeB: LogicNode,
  rand: () => number
): LogicNode {
  const donorPool = collectSubtrees(treeB);
  if (donorPool.length === 0) return treeA;
  const donor = donorPool[Math.floor(rand() * donorPool.length)]!;

  if (treeA.type === 'AND' || treeA.type === 'OR' || treeA.type === 'AT_LEAST_K_OF_N') {
    if (treeA.children.length === 0) return donor;
    const idx = Math.floor(rand() * treeA.children.length);
    const nextChildren = treeA.children.map((c, i) => (i === idx ? donor : c));
    return { ...treeA, children: nextChildren };
  }
  if (treeA.type === 'WEIGHTED_SCORE' && treeA.terms.length > 0) {
    const idx = Math.floor(rand() * treeA.terms.length);
    return {
      ...treeA,
      terms: treeA.terms.map((t, i) => (i === idx ? { ...t, condition: donor } : t)),
    };
  }
  if (treeA.type === 'PERSISTED') {
    return { ...treeA, child: donor };
  }
  return rand() < 0.5 ? donor : { type: 'AND', children: [treeA, donor] };
}

interface ShadeMemory {
  memoryF: number[];
  memoryCR: number[];
  cursor: number;
}

function createShadeMemory(size = 5): ShadeMemory {
  return {
    memoryF: Array.from({ length: size }, () => 0.6),
    memoryCR: Array.from({ length: size }, () => 0.72),
    cursor: 0,
  };
}

function sampleShadeParams(memory: ShadeMemory, rand: () => number): { F: number; CR: number } {
  const idx = Math.floor(rand() * memory.memoryF.length);
  const muF = memory.memoryF[idx] ?? 0.6;
  const muCR = memory.memoryCR[idx] ?? 0.72;
  // Box-Muller / Cauchy-like bounded jitter around SHADE historical memory
  const u1 = Math.max(1e-6, rand());
  const u2 = rand();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const F = clamp(muF + 0.14 * Math.tan(Math.PI * (rand() - 0.5)), 0.25, 0.95);
  const CR = clamp(muCR + 0.12 * z, 0.2, 0.98);
  return { F, CR };
}

function updateShadeMemory(
  memory: ShadeMemory,
  successfulF: readonly number[],
  successfulCR: readonly number[],
  improvements: readonly number[]
): void {
  if (successfulF.length === 0) return;
  const totalImp = improvements.reduce((a, b) => a + Math.max(1e-6, b), 0);
  let numF = 0;
  let denF = 0;
  let meanCR = 0;
  for (let i = 0; i < successfulF.length; i++) {
    const w = Math.max(1e-6, improvements[i]!) / totalImp;
    const f = successfulF[i]!;
    numF += w * f * f;
    denF += w * f;
    meanCR += w * (successfulCR[i] ?? 0.7);
  }
  const lehmerF = denF > 1e-9 ? clamp(numF / denF, 0.25, 0.95) : 0.6;
  memory.memoryF[memory.cursor] = Number(lehmerF.toFixed(4));
  memory.memoryCR[memory.cursor] = Number(clamp(meanCR, 0.2, 0.98).toFixed(4));
  memory.cursor = (memory.cursor + 1) % memory.memoryF.length;
}

/**
 * SHADE Differential Evolution (DE/current-to-pbest/1) over chromosomes 2–5,
 * Pine Fidelity `input.*` bounds, and Structural AST GP + subtree crossover.
 */
function differentialEvolutionStep(
  target: HermesGenomeV2,
  pbest: HermesGenomeV2,
  r1: HermesGenomeV2,
  r2: HermesGenomeV2,
  rand: () => number,
  structuralAllowed: boolean,
  generation: number,
  shadeParams: { F: number; CR: number }
): HermesGenomeV2 {
  const { F, CR } = shadeParams;

  const deNum = (x: number, pb: number, a: number, b: number, lo: number, hi: number, decimals = 2): number => {
    if (rand() > CR) return x;
    const trial = x + F * (pb - x) + F * (a - b);
    const clamped = clamp(trial, lo, hi);
    return decimals === 0 ? Math.round(clamped) : Number(clamped.toFixed(decimals));
  };

  const exitRisk = {
    ptAtrMult: deNum(target.exitRisk.ptAtrMult, pbest.exitRisk.ptAtrMult, r1.exitRisk.ptAtrMult, r2.exitRisk.ptAtrMult, 0.9, 5.5, 2),
    slAtrMult: deNum(target.exitRisk.slAtrMult, pbest.exitRisk.slAtrMult, r1.exitRisk.slAtrMult, r2.exitRisk.slAtrMult, 0.6, 3.5, 2),
    verticalHorizonBars: deNum(target.exitRisk.verticalHorizonBars, pbest.exitRisk.verticalHorizonBars, r1.exitRisk.verticalHorizonBars, r2.exitRisk.verticalHorizonBars, 3, 36, 0),
    trailingActivateR: deNum(target.exitRisk.trailingActivateR, pbest.exitRisk.trailingActivateR, r1.exitRisk.trailingActivateR, r2.exitRisk.trailingActivateR, 0, 3.2, 2),
    trailingAtrMult: deNum(target.exitRisk.trailingAtrMult, pbest.exitRisk.trailingAtrMult, r1.exitRisk.trailingAtrMult, r2.exitRisk.trailingAtrMult, 0.5, 3.0, 2),
    breakevenR: deNum(target.exitRisk.breakevenR, pbest.exitRisk.breakevenR, r1.exitRisk.breakevenR, r2.exitRisk.breakevenR, 0, 2.5, 2),
    cooldownBars: deNum(target.exitRisk.cooldownBars, pbest.exitRisk.cooldownBars, r1.exitRisk.cooldownBars, r2.exitRisk.cooldownBars, 0, 8, 0),
  };

  const regime = {
    enabled: rand() < 0.15 ? !target.regime.enabled : target.regime.enabled,
    allowLowVolRange: rand() < 0.15 ? pbest.regime.allowLowVolRange : target.regime.allowLowVolRange,
    allowTrendExpansion: rand() < 0.15 ? pbest.regime.allowTrendExpansion : target.regime.allowTrendExpansion,
    allowHighVolStress: rand() < 0.15 ? pbest.regime.allowHighVolStress : target.regime.allowHighVolStress,
    minVolatilityBps: deNum(target.regime.minVolatilityBps, pbest.regime.minVolatilityBps, r1.regime.minVolatilityBps, r2.regime.minVolatilityBps, 0, 80, 1),
    maxVolatilityBps: deNum(target.regime.maxVolatilityBps, pbest.regime.maxVolatilityBps, r1.regime.maxVolatilityBps, r2.regime.maxVolatilityBps, 120, 480, 1),
    trendEfficiencyThreshold: deNum(target.regime.trendEfficiencyThreshold, pbest.regime.trendEfficiencyThreshold, r1.regime.trendEfficiencyThreshold, r2.regime.trendEfficiencyThreshold, 0.2, 0.75, 2),
  };

  const mtfContext = {
    enabled: rand() < 0.18 ? !target.mtfContext.enabled : target.mtfContext.enabled,
    higherTimeframe: target.mtfContext.higherTimeframe,
    emaFast: deNum(target.mtfContext.emaFast, pbest.mtfContext.emaFast, r1.mtfContext.emaFast, r2.mtfContext.emaFast, 5, 24, 0),
    emaSlow: deNum(target.mtfContext.emaSlow, pbest.mtfContext.emaSlow, r1.mtfContext.emaSlow, r2.mtfContext.emaSlow, 16, 72, 0),
    requireTrendAlignment: rand() < 0.18 ? !target.mtfContext.requireTrendAlignment : target.mtfContext.requireTrendAlignment,
    maxHtfAtrRatio: deNum(target.mtfContext.maxHtfAtrRatio, pbest.mtfContext.maxHtfAtrRatio, r1.mtfContext.maxHtfAtrRatio, r2.mtfContext.maxHtfAtrRatio, 1.3, 3.6, 2),
  };

  const execution = {
    kCusum: deNum(target.execution.kCusum, pbest.execution.kCusum, r1.execution.kCusum, r2.execution.kCusum, 0, 2.2, 2),
    betSizingExponent: deNum(target.execution.betSizingExponent, pbest.execution.betSizingExponent, r1.execution.betSizingExponent, r2.execution.betSizingExponent, 0.6, 2.0, 2),
    preferredOrderType: rand() < 0.15 ? (target.execution.preferredOrderType === 'TAKER' ? 'MAKER' : 'TAKER') : target.execution.preferredOrderType,
    maxEntriesPerDay: deNum(target.execution.maxEntriesPerDay, pbest.execution.maxEntriesPerDay, r1.execution.maxEntriesPerDay, r2.execution.maxEntriesPerDay, 2, 16, 0),
  };

  // True PINE_FIDELITY mode: evolve ONLY declared Pine `input.*` variables strictly within [minval, maxval, step]
  // and recompile cleanly so the evaluated AST and patched Pine source stay 1:1 synchronized.
  if (!structuralAllowed && target.pineMeta?.fidelityPatchable && target.pineMeta.inputs.length > 0) {
    const nextInputs: Record<string, number | boolean | string> = {
      ...(target.pineMeta.activeInputValues ?? {}),
    };
    const numericBounds = target.pineMeta.inputs.filter((b) => b.kind === 'int' || b.kind === 'float');
    const forcedIdx = numericBounds.length > 0 ? Math.floor(rand() * numericBounds.length) : -1;
    for (let i = 0; i < numericBounds.length; i++) {
      const bound = numericBounds[i]!;
      const getVal = (g: HermesGenomeV2): number => {
        const v = g.pineMeta?.activeInputValues?.[bound.name];
        return typeof v === 'number' ? v : typeof bound.defval === 'number' ? bound.defval : 0;
      };
      const x = getVal(target);
      if (i !== forcedIdx && rand() > CR) {
        nextInputs[bound.name] = x;
        continue;
      }
      const pb = getVal(pbest);
      const a = getVal(r1);
      const b = getVal(r2);
      const baseSpan = Math.max(1, Math.abs(x) * 0.2);
      const rawTrial = x + F * (pb - x) + F * (a - b) + (rand() - 0.5) * 0.15 * baseSpan;
      nextInputs[bound.name] = clampPineInputValue(bound, rawTrial);
    }

    const baseDraft = normalizeGenomeV2({
      genomeId: '',
      name: `${target.archetype} G${generation}`,
      archetype: target.archetype,
      generation,
      originMode: 'PINE_FIDELITY',
      parentIds: [target.genomeId, pbest.genomeId],
      timeframe: target.timeframe,
      logic: target.logic,
      regime,
      exitRisk,
      mtfContext,
      execution,
      pineMeta: target.pineMeta,
    });
    return recompilePineWithInputOverrides(baseDraft, target.pineMeta, nextInputs);
  }

  // Structural / Pro Adaptive Logic AST evolution: numeric jitter + internal subtree crossover + structural GP
  let longTree = mutateLogicNumerics(target.logic.longTree, rand, 0.2);
  let shortTree = mutateLogicNumerics(target.logic.shortTree, rand, 0.2);

  if (structuralAllowed) {
    if (rand() < 0.5) {
      // Internal AST subtree crossover from pbest or r1
      const donorGenome = rand() < 0.7 ? pbest : r1;
      if (rand() < 0.5) {
        longTree = crossoverLogicSubtrees(longTree, donorGenome.logic.longTree, rand);
      } else {
        shortTree = crossoverLogicSubtrees(shortTree, donorGenome.logic.shortTree, rand);
      }
    }
    if (rand() < 0.55) {
      longTree = mutateLogicStructure(longTree, 'LONG', rand);
    }
    if (rand() < 0.55) {
      shortTree = mutateLogicStructure(shortTree, 'SHORT', rand);
    }
  }

  return normalizeGenomeV2({
    genomeId: '',
    name: `${target.archetype} G${generation}`,
    archetype: target.archetype,
    generation,
    originMode:
      target.pineMeta && !structuralAllowed
        ? 'PINE_FIDELITY'
        : target.pineMeta && structuralAllowed
        ? 'PINE_STRUCTURAL'
        : target.originMode,
    parentIds: [target.genomeId, pbest.genomeId],
    timeframe: target.timeframe,
    logic: {
      longTree,
      shortTree,
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime,
    exitRisk,
    mtfContext,
    execution,
    ...(target.pineMeta ? { pineMeta: target.pineMeta } : {}),
  });
}

// ============================================================================
// ±10% Plateau Sensitivity Verification (Rejects Overfit Needle Peaks)
// ============================================================================

export function runPlateauSensitivityCheck(params: {
  genome: HermesGenomeV2;
  baseLoSharpe: number;
  wfBarsBySymbol: Record<string, GenomeClosedBar[]>;
  cachesBySymbol: Record<string, CausalIndicatorCache>;
  barIntervalMs: number;
  costSchedule: GenomeExecutionCostSchedule;
}): PlateauRobustnessReport {
  const { genome, baseLoSharpe, wfBarsBySymbol, cachesBySymbol, barIntervalMs, costSchedule } = params;
  const perturbations: Array<{ label: string; direction: '-10%' | '+10%'; mutated: HermesGenomeV2 }> = [
    {
      label: 'AST Numerics',
      direction: '-10%',
      mutated: normalizeGenomeV2({
        ...genome,
        logic: {
          ...genome.logic,
          longTree: scaleNodeUniform(genome.logic.longTree, 0.9),
          shortTree: scaleNodeUniform(genome.logic.shortTree, 0.9),
        },
      }),
    },
    {
      label: 'AST Numerics',
      direction: '+10%',
      mutated: normalizeGenomeV2({
        ...genome,
        logic: {
          ...genome.logic,
          longTree: scaleNodeUniform(genome.logic.longTree, 1.1),
          shortTree: scaleNodeUniform(genome.logic.shortTree, 1.1),
        },
      }),
    },
    {
      label: 'PT/SL Barriers',
      direction: '-10%',
      mutated: normalizeGenomeV2({
        ...genome,
        exitRisk: {
          ...genome.exitRisk,
          ptAtrMult: Number((genome.exitRisk.ptAtrMult * 0.9).toFixed(2)),
          slAtrMult: Number((genome.exitRisk.slAtrMult * 0.9).toFixed(2)),
        },
      }),
    },
    {
      label: 'PT/SL Barriers',
      direction: '+10%',
      mutated: normalizeGenomeV2({
        ...genome,
        exitRisk: {
          ...genome.exitRisk,
          ptAtrMult: Number((genome.exitRisk.ptAtrMult * 1.1).toFixed(2)),
          slAtrMult: Number((genome.exitRisk.slAtrMult * 1.1).toFixed(2)),
        },
      }),
    },
    {
      label: 'Vertical Horizon',
      direction: '-10%',
      mutated: normalizeGenomeV2({
        ...genome,
        exitRisk: {
          ...genome.exitRisk,
          verticalHorizonBars: Math.max(2, Math.round(genome.exitRisk.verticalHorizonBars * 0.9)),
        },
      }),
    },
    {
      label: 'Vertical Horizon',
      direction: '+10%',
      mutated: normalizeGenomeV2({
        ...genome,
        exitRisk: {
          ...genome.exitRisk,
          verticalHorizonBars: Math.min(48, Math.max(genome.exitRisk.verticalHorizonBars + 1, Math.round(genome.exitRisk.verticalHorizonBars * 1.1))),
        },
      }),
    },
  ];

  const symbols = Object.keys(wfBarsBySymbol);
  const neighbors: PlateauNeighborResult[] = [];
  let retained = 0;
  const foldsCount = 3;

  for (const p of perturbations) {
    const allTradeReturns: number[] = [];
    let totalTrades = 0;
    let sumBps = 0;
    const purgeGap = Math.max(2, Math.min(12, p.mutated.exitRisk.verticalHorizonBars));
    for (let fold = 0; fold < foldsCount; fold++) {
      for (const sym of symbols) {
        const bars = wfBarsBySymbol[sym]!;
        const warmup = 35;
        const evalLen = Math.max(15, bars.length - warmup - 1);
        const seg = Math.floor(evalLen / (foldsCount + 1));
        const rawStart = warmup + seg * (fold + 1);
        const oosStart = rawStart + (fold === 0 ? 1 : Math.min(purgeGap, Math.max(1, Math.floor(seg * 0.35))));
        const oosEnd = fold === foldsCount - 1 ? bars.length - 1 : Math.min(bars.length - 1, rawStart + seg);
        if (oosEnd <= oosStart + 2) continue;

        const ev = evaluateGenomeV2OnClosedBars({
          symbol: sym,
          genome: p.mutated,
          bars,
          existingCache: cachesBySymbol[sym],
          barIntervalMs,
          costSchedule,
          startIndex: oosStart,
          endIndexExclusive: oosEnd,
        });
        totalTrades += ev.totalTrades;
        sumBps += ev.meanNetReturnBps * ev.totalTrades;
        for (const tr of ev.trades) {
          allTradeReturns.push(tr.netReturnBps / 10_000);
        }
      }
    }
    const refBars = wfBarsBySymbol[symbols[0]!]!;
    const elapsedYears = Math.max(
      1 / 365,
      (refBars[refBars.length - 1]!.ts_utc - refBars[0]!.ts_utc) / (365.25 * 86_400_000)
    );
    const tradesPerYear = totalTrades > 0 ? clamp(totalTrades / elapsedYears, 12, 4000) : 252;
    const neighborLo =
      totalTrades >= 3
        ? computeLoAdjustedSharpe(allTradeReturns, tradesPerYear).loAdjustedAnnualizedSr
        : 0;
    const meanBps = totalTrades > 0 ? sumBps / totalTrades : 0;
    const retainedEdge =
      totalTrades >= 5 &&
      meanBps > 0 &&
      (baseLoSharpe <= 0 ? neighborLo >= baseLoSharpe : neighborLo >= baseLoSharpe * 0.55);
    if (retainedEdge) retained++;

    neighbors.push({
      label: p.label,
      direction: p.direction,
      oosTrades: totalTrades,
      loSharpe: Number(neighborLo.toFixed(4)),
      meanNetReturnBps: Number(meanBps.toFixed(3)),
      retainedEdge,
    });
  }

  const stabilityScore = Number((retained / perturbations.length).toFixed(4));
  return {
    testedNeighbors: perturbations.length,
    retainedNeighbors: retained,
    stabilityScore,
    passedPlateauGate: stabilityScore >= 0.5,
    neighbors,
  };
}

function scaleNodeUniform(node: LogicNode, factor: number): LogicNode {
  switch (node.type) {
    case 'COMPARE':
      return {
        ...node,
        left: scaleValueExprNumerics(node.left, factor),
        right: scaleValueExprNumerics(node.right, factor),
      };
    case 'CROSSOVER':
    case 'CROSSUNDER':
      return {
        ...node,
        left: scaleValueExprNumerics(node.left, factor),
        right: scaleValueExprNumerics(node.right, factor),
      };
    case 'NOT':
      return { type: 'NOT', child: scaleNodeUniform(node.child, factor) };
    case 'PERSISTED':
      return { ...node, child: scaleNodeUniform(node.child, factor) };
    case 'AND':
    case 'OR':
    case 'AT_LEAST_K_OF_N':
      return { ...node, children: node.children.map((c) => scaleNodeUniform(c, factor)) };
    case 'WEIGHTED_SCORE':
      return {
        ...node,
        terms: node.terms.map((t) => ({ ...t, condition: scaleNodeUniform(t.condition, factor) })),
      };
  }
}

// ============================================================================
// NSGA-II Fast Non-Dominated Sorting + Crowding Distance
// ============================================================================

function dominates(a: CandidateObjectives, b: CandidateObjectives): boolean {
  const valsA = [a.netLoSharpe, a.antiOverfitScore, a.tailSafety, a.parsimonyAndDiversity];
  const valsB = [b.netLoSharpe, b.antiOverfitScore, b.tailSafety, b.parsimonyAndDiversity];
  let strictlyBetter = false;
  for (let i = 0; i < 4; i++) {
    if (valsA[i]! < valsB[i]!) return false;
    if (valsA[i]! > valsB[i]!) strictlyBetter = true;
  }
  return strictlyBetter;
}

function assignNsga2RanksAndCrowding(
  items: Array<{ id: string; objectives: CandidateObjectives }>
): Map<string, { rank: number; crowding: number }> {
  const n = items.length;
  const result = new Map<string, { rank: number; crowding: number }>();
  if (n === 0) return result;

  const dominatedBy: number[][] = Array.from({ length: n }, () => []);
  const dominationCount = new Int32Array(n);
  const fronts: number[][] = [[]];

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      if (dominates(items[i]!.objectives, items[j]!.objectives)) {
        dominatedBy[i]!.push(j);
      } else if (dominates(items[j]!.objectives, items[i]!.objectives)) {
        dominationCount[i] = dominationCount[i]! + 1;
      }
    }
    if (dominationCount[i] === 0) {
      fronts[0]!.push(i);
    }
  }

  let fIdx = 0;
  while (fIdx < fronts.length && fronts[fIdx]!.length > 0) {
    const nextFront: number[] = [];
    for (const p of fronts[fIdx]!) {
      for (const q of dominatedBy[p]!) {
        dominationCount[q] = dominationCount[q]! - 1;
        if (dominationCount[q] === 0) nextFront.push(q);
      }
    }
    fIdx++;
    if (nextFront.length > 0) fronts.push(nextFront);
  }

  const objExtractors: Array<(o: CandidateObjectives) => number> = [
    (o) => o.netLoSharpe,
    (o) => o.antiOverfitScore,
    (o) => o.tailSafety,
    (o) => o.parsimonyAndDiversity,
  ];

  for (let r = 0; r < fronts.length; r++) {
    const front = fronts[r]!;
    const dist = new Map<number, number>();
    for (const idx of front) dist.set(idx, 0);

    if (front.length <= 2) {
      for (const idx of front) dist.set(idx, 10);
    } else {
      for (const getObj of objExtractors) {
        const sorted = [...front].sort(
          (i, j) => getObj(items[i]!.objectives) - getObj(items[j]!.objectives)
        );
        dist.set(sorted[0]!, 10);
        dist.set(sorted[sorted.length - 1]!, 10);
        const minV = getObj(items[sorted[0]!]!.objectives);
        const maxV = getObj(items[sorted[sorted.length - 1]!]!.objectives);
        const span = maxV - minV;
        if (span > 1e-12) {
          for (let k = 1; k < sorted.length - 1; k++) {
            const prevV = getObj(items[sorted[k - 1]!]!.objectives);
            const nextV = getObj(items[sorted[k + 1]!]!.objectives);
            dist.set(sorted[k]!, Math.min(10, (dist.get(sorted[k]!) ?? 0) + (nextV - prevV) / span));
          }
        }
      }
    }

    for (const idx of front) {
      result.set(items[idx]!.id, {
        rank: r + 1,
        crowding: Number((dist.get(idx) ?? 0).toFixed(4)),
      });
    }
  }

  return result;
}

// ============================================================================
// Main Entrypoint: Run Hybrid NSGA-II + DE + MAP-Elites Evolution Batch
// ============================================================================

export function runHybridGenomeV2Evolution(params: {
  barsBySymbol: Record<string, readonly GenomeClosedBar[]>;
  timeframe: '15m' | '30m' | '1h' | '2h' | '4h';
  costSchedule: GenomeExecutionCostSchedule;
  seedGenomes?: readonly HermesGenomeV2[];
  mode?: EvolutionSearchMode;
  generations?: number;
  populationSize?: number;
  minOosTrades?: number;
  seed?: number;
  trialCountBefore?: number;
  nowUtcMs?: number;
}): HybridEvolutionRunReport {
  const mode: EvolutionSearchMode = params.mode ?? 'PRO_ADAPTIVE';
  const generations = clamp(Math.floor(params.generations ?? 4), 1, 10);
  const populationSize = clamp(Math.floor(params.populationSize ?? 8), 4, 16);
  const minOosTrades = Math.max(5, Math.floor(params.minOosTrades ?? 30));
  const seed = params.seed ?? 20261212;
  const rand = mulberry32(seed);
  const barIntervalMs = getTimeframeMs(params.timeframe);
  const nowUtcMs = params.nowUtcMs ?? Date.now();
  const runId = `gv2run_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const createdAtUtc = new Date(nowUtcMs).toISOString();

  // Prepare strictly closed bars & strictly enforce 80% Walk-Forward / 20% Sealed Holdout split
  const symbols = Object.keys(params.barsBySymbol).sort();
  const wfBarsBySymbol: Record<string, GenomeClosedBar[]> = {};
  const cachesBySymbol: Record<string, CausalIndicatorCache> = {};
  const fullClosedBarsBySymbol: Record<string, GenomeClosedBar[]> = {};
  const fullCachesBySymbol: Record<string, CausalIndicatorCache> = {};
  const wfSplitIdxBySymbol: Record<string, number> = {};
  const barsPerSymbol: Record<string, number> = {};
  const holdoutBarsPerSymbol: Record<string, number> = {};

  for (const sym of symbols) {
    const { closedBars } = filterStrictlyClosedBars(params.barsBySymbol[sym] ?? [], barIntervalMs, nowUtcMs);
    const wfLen = Math.floor(closedBars.length * 0.8);
    if (wfLen >= 60) {
      const wfSlice = closedBars.slice(0, wfLen);
      wfBarsBySymbol[sym] = wfSlice;
      cachesBySymbol[sym] = new CausalIndicatorCache(wfSlice);
      fullClosedBarsBySymbol[sym] = closedBars;
      wfSplitIdxBySymbol[sym] = wfLen;
      barsPerSymbol[sym] = wfSlice.length;
      holdoutBarsPerSymbol[sym] = Math.max(0, closedBars.length - wfLen);
    }
  }

  const activeSymbols = Object.keys(wfBarsBySymbol);
  if (activeSymbols.length === 0) {
    throw new Error(
      'INSUFFICIENT_CLOSED_BARS: At least 75 closed historical bars (60 walk-forward bars) per symbol are required for Genome v2 evolution.'
    );
  }

  // Build initial population from seeds + diverse multi-paradigm archetypes
  const presets = createPresetGenomeV2Archetypes(params.timeframe);
  let population: HermesGenomeV2[] = [];
  if (params.seedGenomes && params.seedGenomes.length > 0) {
    population.push(...params.seedGenomes.map((g) => normalizeGenomeV2({ ...g, timeframe: params.timeframe })));
  }
  if (mode !== 'PINE_FIDELITY') {
    for (const preset of presets) {
      if (population.length < populationSize) population.push(preset);
    }
  }
  // Fill remaining initial slots with bounded Pine Fidelity input perturbations OR DE/numeric mutations
  let fillGuard = 0;
  while (population.length < populationSize && fillGuard++ < populationSize * 4) {
    const base = population[fillGuard % population.length] ?? presets[0]!;
    if (mode === 'PINE_FIDELITY' && base.pineMeta?.fidelityPatchable && base.pineMeta.inputs.length > 0) {
      const perturbedInputs: Record<string, number | boolean | string> = {
        ...(base.pineMeta.activeInputValues ?? {}),
      };
      for (const bound of base.pineMeta.inputs) {
        if ((bound.kind === 'int' || bound.kind === 'float') && typeof bound.defval === 'number') {
          const factor = 0.78 + rand() * 0.44;
          perturbedInputs[bound.name] = clampPineInputValue(bound, bound.defval * factor);
        }
      }
      const draft = normalizeGenomeV2({
        ...base,
        genomeId: '',
        generation: 1,
        exitRisk: {
          ...base.exitRisk,
          ptAtrMult: Number(clamp(base.exitRisk.ptAtrMult * (0.85 + rand() * 0.35), 0.9, 5.5).toFixed(2)),
          slAtrMult: Number(clamp(base.exitRisk.slAtrMult * (0.85 + rand() * 0.35), 0.6, 3.5).toFixed(2)),
          verticalHorizonBars: clamp(Math.round(base.exitRisk.verticalHorizonBars * (0.75 + rand() * 0.5)), 3, 36),
        },
      });
      population.push(recompilePineWithInputOverrides(draft, base.pineMeta, perturbedInputs));
    } else {
      const mutated = normalizeGenomeV2({
        ...base,
        genomeId: '',
        generation: 1,
        logic: {
          ...base.logic,
          longTree: mutateLogicNumerics(base.logic.longTree, rand, 0.25),
          shortTree: mutateLogicNumerics(base.logic.shortTree, rand, 0.25),
        },
        exitRisk: {
          ...base.exitRisk,
          ptAtrMult: Number(clamp(base.exitRisk.ptAtrMult * (0.85 + rand() * 0.35), 0.9, 5.5).toFixed(2)),
          slAtrMult: Number(clamp(base.exitRisk.slAtrMult * (0.85 + rand() * 0.35), 0.6, 3.5).toFixed(2)),
          verticalHorizonBars: clamp(Math.round(base.exitRisk.verticalHorizonBars * (0.75 + rand() * 0.5)), 3, 36),
        },
      });
      population.push(mutated);
    }
  }

  const trialCountBefore = Math.max(0, Math.floor(params.trialCountBefore ?? 0));
  const evaluatedByAst = new Map<string, EvaluatedGenomeV2Candidate>();
  const mapElites = new Map<string, MapElitesCellEntry>();
  const shadeMemory = createShadeMemory(5);
  let duplicateAstSkips = 0;
  let candidateCounter = 0;
  let adaptiveEscalations = 0;
  let prevBestSharpe = -Infinity;
  let stagnantGens = 0;

  const generationTelemetry: Array<{
    generation: number;
    phase: 'FIDELITY_DE' | 'STRUCTURAL_GP';
    uniqueEvaluated: number;
    bestLoSharpe: number;
    bestDsr: number;
    paretoCount: number;
    occupiedNiches: number;
    shadeF?: number;
    shadeCr?: number;
  }> = [];

  const minWfLen = Math.min(...activeSymbols.map((s) => wfBarsBySymbol[s]!.length));
  const warmupBars = 35;
  const minEvalLen = Math.max(15, minWfLen - warmupBars - 1);
  const firstOosTrimIdx = Math.min(
    Math.max(0, minWfLen - 32),
    warmupBars + Math.floor(minEvalLen / 4) + 1
  );

  const emptyHoldout: SealedHoldoutReport = {
    evaluated: false,
    barsTested: 0,
    trades: 0,
    winRate: 0,
    profitFactor: 0,
    meanNetReturnBps: 0,
    loAdjustedSharpe: 0,
    maxDrawdown: 0,
    passedHoldoutGate: false,
  };

  const evaluateCandidate = (genome: HermesGenomeV2, appliedMode: EvolutionSearchMode): EvaluatedGenomeV2Candidate => {
    const existing = evaluatedByAst.get(genome.astHash);
    if (existing) {
      duplicateAstSkips++;
      return existing;
    }

    candidateCounter++;
    const candidateId = `${runId}_c${candidateCounter}`;
    const trialCountNow = trialCountBefore + candidateCounter;

    // Evaluate across 3 chronological purged walk-forward folds on the 80% slice
    const foldsCount = 3;
    const purgeGap = Math.max(2, Math.min(12, genome.exitRisk.verticalHorizonBars));
    const allTradeReturns: number[] = [];
    const combinedBarReturns = new Float64Array(minWfLen);
    const foldSharpes: number[] = [];
    let totalTrades = 0;
    let totalWins = 0;
    let weightedBpsSum = 0;
    let holdSum = 0;
    let maxDdWorst = 0;
    let cvarWorst = 0;
    const regimeCounts: Record<RegimeLabel, number> = {
      LOW_VOL_RANGE: 0,
      TREND_EXPANSION: 0,
      HIGH_VOL_STRESS: 0,
    };

    for (let fold = 0; fold < foldsCount; fold++) {
      const foldTradeRets: number[] = [];
      for (const sym of activeSymbols) {
        const bars = wfBarsBySymbol[sym]!;
        const evalLen = Math.max(15, bars.length - warmupBars - 1);
        const seg = Math.floor(evalLen / (foldsCount + 1));
        const rawStart = warmupBars + seg * (fold + 1);
        const oosStart = rawStart + (fold === 0 ? 1 : Math.min(purgeGap, Math.max(1, Math.floor(seg * 0.35))));
        const oosEnd = fold === foldsCount - 1 ? bars.length - 1 : Math.min(bars.length - 1, rawStart + seg);
        if (oosEnd <= oosStart + 2) continue;

        const ev = evaluateGenomeV2OnClosedBars({
          symbol: sym,
          genome,
          bars,
          existingCache: cachesBySymbol[sym],
          barIntervalMs,
          costSchedule: params.costSchedule,
          startIndex: oosStart,
          endIndexExclusive: oosEnd,
        });

        totalTrades += ev.totalTrades;
        totalWins += ev.netWins;
        weightedBpsSum += ev.meanNetReturnBps * ev.totalTrades;
        holdSum += ev.avgHoldBars * ev.totalTrades;
        if (ev.maxDrawdown > maxDdWorst) maxDdWorst = ev.maxDrawdown;
        if (ev.cvar95Bps > cvarWorst) cvarWorst = ev.cvar95Bps;
        for (const tr of ev.trades) {
          allTradeReturns.push(tr.netReturnBps / 10_000);
          foldTradeRets.push(tr.netReturnBps / 10_000);
          regimeCounts[tr.entryRegime] += 1;
        }
        // Align trailing minWfLen bar returns across symbols
        const offset = bars.length - minWfLen;
        for (let idx = 0; idx < minWfLen; idx++) {
          combinedBarReturns[idx] =
            (combinedBarReturns[idx] ?? 0) + (ev.barNetReturns[idx + offset] ?? 0) / activeSymbols.length;
        }
      }
      if (foldTradeRets.length >= 2) {
        const mu = foldTradeRets.reduce((a, b) => a + b, 0) / foldTradeRets.length;
        foldSharpes.push(mu > 0 ? 1 : 0);
      } else {
        foldSharpes.push(0);
      }
    }

    const oosWinRate = totalTrades > 0 ? totalWins / totalTrades : 0;
    const meanNetReturnBps = totalTrades > 0 ? weightedBpsSum / totalTrades : 0;
    const avgHoldBars = totalTrades > 0 ? holdSum / totalTrades : genome.exitRisk.verticalHorizonBars;
    const foldConsistency =
      foldSharpes.length > 0 ? foldSharpes.reduce((a, b) => a + b, 0) / foldSharpes.length : 0;

    let gp = 0;
    let gl = 0;
    for (const r of allTradeReturns) {
      if (r > 0) gp += r;
      else if (r < 0) gl += -r;
    }
    const profitFactor = totalTrades === 0 ? 0 : gl <= 1e-12 ? (gp > 0 ? 10 : 0) : Math.min(10, gp / gl);

    // Real Andrew Lo (2002) autocorrelation-adjusted Sharpe + Deflated Sharpe Ratio (DSR)
    const refBars = wfBarsBySymbol[activeSymbols[0]!]!;
    const elapsedYears = Math.max(
      1 / 365,
      (refBars[refBars.length - 1]!.ts_utc - refBars[0]!.ts_utc) / (365.25 * 86_400_000)
    );
    const tradesPerYear =
      totalTrades > 0 ? clamp(totalTrades / elapsedYears, 12, 4000) : 252;
    const dsr = computeDsrAndMinBtl({
      returns: allTradeReturns,
      trialCountN: trialCountNow,
      periodsPerYear: tradesPerYear,
      observedBacktestYears: elapsedYears,
    });
    const annualizedSharpe = Number.isFinite(dsr.annualizedSr) ? dsr.annualizedSr : 0;
    const dsrProb = Number.isFinite(dsr.dsr) ? clamp(dsr.dsr, 0, 1) : 0;

    const realLoRes = computeLoAdjustedSharpe(allTradeReturns, tradesPerYear);
    const loAdjustedSharpe = Number(
      (
        totalTrades >= 3 && Number.isFinite(realLoRes.loAdjustedAnnualizedSr)
          ? realLoRes.loAdjustedAnnualizedSr
          : 0
      ).toFixed(4)
    );

    const astNodeCount =
      countLogicNodes(genome.logic.longTree) + countLogicNodes(genome.logic.shortTree);

    // Determine behavioral niche for MAP-Elites
    let regimeNiche: RegimeLabel = 'LOW_VOL_RANGE';
    let maxRc = -1;
    for (const rk of ['LOW_VOL_RANGE', 'TREND_EXPANSION', 'HIGH_VOL_STRESS'] as RegimeLabel[]) {
      if (regimeCounts[rk] > maxRc) {
        maxRc = regimeCounts[rk];
        regimeNiche = rk;
      }
    }
    const horizonNiche = classifyHorizonNiche(avgHoldBars);

    // 4-Objective NSGA-II vector
    const objectives: CandidateObjectives = {
      netLoSharpe: Number(clamp(loAdjustedSharpe, -5, 8).toFixed(4)),
      antiOverfitScore: Number(
        (dsrProb * 0.65 + foldConsistency * 0.35).toFixed(4)
      ),
      tailSafety: Number(
        clamp(1 - maxDdWorst * 2.2 - cvarWorst / 600, 0, 1).toFixed(4)
      ),
      parsimonyAndDiversity: Number(
        clamp(1 / (1 + astNodeCount / 18), 0.1, 1).toFixed(4)
      ),
    };

    // Export Pine Script (Fidelity Patch patches ALL evolved user inputs + risk inputs)
    const exportedPineV5 =
      appliedMode === 'PINE_FIDELITY' && genome.pineMeta?.fidelityPatchable
        ? patchPineSourceInputs(genome.pineMeta.originalSource, {
            ...(genome.pineMeta.activeInputValues ?? {}),
            ptAtrMult: genome.exitRisk.ptAtrMult,
            slAtrMult: genome.exitRisk.slAtrMult,
            maxHoldBars: genome.exitRisk.verticalHorizonBars,
          })
        : exportGenomeV2ToPineScript(genome, 5);
    const exportedPineV6 = exportGenomeV2ToPineScript(genome, 6);

    const cand: EvaluatedGenomeV2Candidate = {
      candidateId,
      genome,
      modeApplied: appliedMode,
      oosTrades: totalTrades,
      oosWinRate: Number(oosWinRate.toFixed(4)),
      profitFactor: Number(profitFactor.toFixed(4)),
      meanNetReturnBps: Number(meanNetReturnBps.toFixed(4)),
      annualizedSharpe: Number(annualizedSharpe.toFixed(4)),
      loAdjustedSharpe,
      maxDrawdown: Number(maxDdWorst.toFixed(4)),
      cvar95Bps: Number(cvarWorst.toFixed(2)),
      avgHoldBars: Number(avgHoldBars.toFixed(2)),
      foldConsistency: Number(foldConsistency.toFixed(4)),
      dsrProbability: Number(dsrProb.toFixed(4)),
      pboValue: null,
      pboStatus: 'PENDING',
      plateau: {
        testedNeighbors: 0,
        retainedNeighbors: 0,
        stabilityScore: 0,
        passedPlateauGate: false,
        neighbors: [],
      },
      holdout: emptyHoldout,
      objectives,
      paretoRank: 1,
      crowdingDistance: 0,
      regimeNiche,
      horizonNiche,
      astNodeCount,
      exportedPineV5,
      exportedPineV6,
      productionEligible: false,
      unmetGates: [],
      barNetReturns: combinedBarReturns,
    };

    evaluatedByAst.set(genome.astHash, cand);
    return cand;
  };

  // Generation Loop with SHADE Self-Adaptive Parameter Memory
  let currentPopEvaluated: EvaluatedGenomeV2Candidate[] = [];
  let pendingTrialShadeMeta: Array<{ parentSharpe: number; F: number; CR: number }> = [];

  for (let gen = 1; gen <= generations; gen++) {
    const useStructuralThisGen =
      mode === 'STRUCTURAL_AST' ||
      (mode === 'PRO_ADAPTIVE' && (gen >= 2 || stagnantGens >= 1));
    const genPhase: 'FIDELITY_DE' | 'STRUCTURAL_GP' = useStructuralThisGen
      ? 'STRUCTURAL_GP'
      : 'FIDELITY_DE';

    const genEvaluated: EvaluatedGenomeV2Candidate[] = [];
    const succF: number[] = [];
    const succCR: number[] = [];
    const succImp: number[] = [];

    for (let idx = 0; idx < population.length; idx++) {
      const g = population[idx]!;
      const ev = evaluateCandidate(g, useStructuralThisGen ? 'STRUCTURAL_AST' : 'PINE_FIDELITY');
      genEvaluated.push(ev);
      const meta = pendingTrialShadeMeta[idx];
      if (meta && ev.loAdjustedSharpe > meta.parentSharpe) {
        succF.push(meta.F);
        succCR.push(meta.CR);
        succImp.push(ev.loAdjustedSharpe - meta.parentSharpe);
      }
    }
    updateShadeMemory(shadeMemory, succF, succCR, succImp);

    // Merge parent + offspring and perform NSGA-II survival selection
    const combinedPool = Array.from(
      new Map([...currentPopEvaluated, ...genEvaluated].map((c) => [c.genome.astHash, c])).values()
    );
    const nsgaMap = assignNsga2RanksAndCrowding(
      combinedPool.map((c) => ({ id: c.candidateId, objectives: c.objectives }))
    );

    const rankedPool = combinedPool
      .map((c) => {
        const r = nsgaMap.get(c.candidateId) ?? { rank: 99, crowding: 0 };
        return { ...c, paretoRank: r.rank, crowdingDistance: r.crowding };
      })
      .sort((a, b) => {
        if (a.paretoRank !== b.paretoRank) return a.paretoRank - b.paretoRank;
        if (b.crowdingDistance !== a.crowdingDistance) return b.crowdingDistance - a.crowdingDistance;
        return b.loAdjustedSharpe - a.loAdjustedSharpe;
      });

    // Update MAP-Elites archive
    for (const c of rankedPool) {
      const cellKey = `${c.regimeNiche}__${c.horizonNiche}`;
      const scalarFitness = Number(
        (
          c.objectives.netLoSharpe * 0.45 +
          c.objectives.antiOverfitScore * 2.5 +
          c.objectives.tailSafety * 1.5 +
          c.objectives.parsimonyAndDiversity * 0.5
        ).toFixed(4)
      );
      const prevCell = mapElites.get(cellKey);
      if (!prevCell || scalarFitness > prevCell.fitnessScore) {
        mapElites.set(cellKey, {
          cellKey,
          regimeNiche: c.regimeNiche,
          horizonNiche: c.horizonNiche,
          candidateId: c.candidateId,
          genomeId: c.genome.genomeId,
          astHash: c.genome.astHash,
          name: c.genome.name,
          archetype: c.genome.archetype,
          fitnessScore: scalarFitness,
          loAdjustedSharpe: c.loAdjustedSharpe,
          dsrProbability: c.dsrProbability,
          pboValue: c.pboValue,
          maxDrawdown: c.maxDrawdown,
          oosTrades: c.oosTrades,
          plateauStability: c.plateau.stabilityScore,
          productionEligible: c.productionEligible,
        });
      }
    }

    currentPopEvaluated = rankedPool.slice(0, populationSize);
    const bestSharpe = currentPopEvaluated[0]?.loAdjustedSharpe ?? 0;
    const bestDsr = Math.max(...currentPopEvaluated.map((c) => c.dsrProbability), 0);
    const paretoCount = currentPopEvaluated.filter((c) => c.paretoRank === 1).length;

    if (bestSharpe <= prevBestSharpe + 0.02) {
      stagnantGens++;
      if (mode === 'PRO_ADAPTIVE' && !useStructuralThisGen) {
        adaptiveEscalations++;
      }
    } else {
      stagnantGens = 0;
      prevBestSharpe = bestSharpe;
    }

    const avgShadeF =
      shadeMemory.memoryF.reduce((a, b) => a + b, 0) / Math.max(1, shadeMemory.memoryF.length);
    const avgShadeCr =
      shadeMemory.memoryCR.reduce((a, b) => a + b, 0) / Math.max(1, shadeMemory.memoryCR.length);

    generationTelemetry.push({
      generation: gen,
      phase: genPhase,
      uniqueEvaluated: evaluatedByAst.size,
      bestLoSharpe: bestSharpe,
      bestDsr,
      paretoCount,
      occupiedNiches: mapElites.size,
      shadeF: Number(avgShadeF.toFixed(3)),
      shadeCr: Number(avgShadeCr.toFixed(3)),
    });

    // Breed next generation via SHADE DE/current-to-pbest/1 + Internal Subtree Crossover + Structural GP
    if (gen < generations) {
      const nextGenPop: HermesGenomeV2[] = [];
      const nextMeta: Array<{ parentSharpe: number; F: number; CR: number }> = [];
      const topPCount = Math.max(2, Math.ceil(currentPopEvaluated.length * 0.35));
      for (let i = 0; i < currentPopEvaluated.length; i++) {
        const parentCand = currentPopEvaluated[i]!;
        const target = parentCand.genome;
        const pbest = currentPopEvaluated[Math.floor(rand() * topPCount)]!.genome;
        const r1 = currentPopEvaluated[Math.floor(rand() * currentPopEvaluated.length)]!.genome;
        const r2 = currentPopEvaluated[Math.floor(rand() * currentPopEvaluated.length)]!.genome;
        const allowStructNext =
          mode === 'STRUCTURAL_AST' || (mode === 'PRO_ADAPTIVE' && (gen >= 1 || stagnantGens >= 1));
        const shadeParams = sampleShadeParams(shadeMemory, rand);
        nextGenPop.push(
          differentialEvolutionStep(target, pbest, r1, r2, rand, allowStructNext, gen + 1, shadeParams)
        );
        nextMeta.push({ parentSharpe: parentCand.loAdjustedSharpe, ...shadeParams });
      }
      population = nextGenPop;
      pendingTrialShadeMeta = nextMeta;
    }
  }

  // Final NSGA-II ranking across ALL unique evaluated candidates
  const allUniqueRaw = Array.from(evaluatedByAst.values());
  const finalNsga = assignNsga2RanksAndCrowding(
    allUniqueRaw.map((c) => ({ id: c.candidateId, objectives: c.objectives }))
  );

  // Unbiased Embargoed CSCV PBO (S=16, E=4) across the FULL evaluated strategy population (NO top-N pre-sorting!)
  // Trim leading warmup/in-sample zero segment so CSCV never splits on dead-zero warmup bars.
  const maxPboStrategies = 32;
  const pboStride = allUniqueRaw.length > maxPboStrategies ? allUniqueRaw.length / maxPboStrategies : 1;
  const pboCandidates: EvaluatedGenomeV2Candidate[] = [];
  for (let i = 0; i < Math.min(maxPboStrategies, allUniqueRaw.length); i++) {
    pboCandidates.push(allUniqueRaw[Math.min(allUniqueRaw.length - 1, Math.floor(i * pboStride))]!);
  }
  const pboMatrix: number[][] = pboCandidates.map((c) =>
    Array.from(c.barNetReturns.subarray(firstOosTrimIdx))
  );
  const pboSummary = computePboCscv(pboMatrix, 16, 4);
  const pboNumeric = pboSummary.status === 'OK' ? pboSummary.pbo : null;

  // Sort by NSGA-II rank then Lo Sharpe for finalist verification
  const sortedForPlateau = allUniqueRaw
    .map((c) => {
      const r = finalNsga.get(c.candidateId) ?? { rank: 99, crowding: 0 };
      return { ...c, paretoRank: r.rank, crowdingDistance: r.crowding };
    })
    .sort((a, b) => {
      if (a.paretoRank !== b.paretoRank) return a.paretoRank - b.paretoRank;
      return b.loAdjustedSharpe - a.loAdjustedSharpe;
    });

  // 1. OOS-only ±10% Plateau Sensitivity Verification on top Pareto candidates (up to 6)
  const plateauCache = new Map<string, PlateauRobustnessReport>();
  for (const cand of sortedForPlateau.slice(0, 6)) {
    plateauCache.set(
      cand.candidateId,
      runPlateauSensitivityCheck({
        genome: cand.genome,
        baseLoSharpe: cand.loAdjustedSharpe,
        wfBarsBySymbol,
        cachesBySymbol,
        barIntervalMs,
        costSchedule: params.costSchedule,
      })
    );
  }

  // 2. True One-Shot 20% Sealed Holdout Evaluation on Finalists (Top Pareto + MAP-Elites, up to 12)
  // Built strictly after evolution completes so holdout data NEVER leaks into selection or mutation!
  for (const sym of activeSymbols) {
    fullCachesBySymbol[sym] = new CausalIndicatorCache(fullClosedBarsBySymbol[sym]!);
  }
  const finalistIds = new Set<string>(sortedForPlateau.slice(0, 8).map((c) => c.candidateId));
  for (const cell of mapElites.values()) {
    if (finalistIds.size < 12) finalistIds.add(cell.candidateId);
  }

  const minHoldoutTrades = Math.max(3, Math.floor(minOosTrades * 0.2));
  const holdoutCache = new Map<string, SealedHoldoutReport>();

  for (const cand of sortedForPlateau) {
    if (!finalistIds.has(cand.candidateId)) continue;
    const purgeGap = Math.max(2, Math.min(12, cand.genome.exitRisk.verticalHorizonBars));
    const holdoutReturns: number[] = [];
    let hTrades = 0;
    let hWins = 0;
    let hBpsWeighted = 0;
    let hMaxDd = 0;
    let hBarsTested = 0;
    let holdoutElapsedYears = 1 / 365;

    for (const sym of activeSymbols) {
      const fullBars = fullClosedBarsBySymbol[sym]!;
      const wfLen = wfSplitIdxBySymbol[sym]!;
      const hStart = Math.min(fullBars.length - 1, wfLen + purgeGap);
      const hEnd = fullBars.length - 1;
      if (hEnd <= hStart + 2) continue;

      hBarsTested += hEnd - hStart;
      const elapsed = Math.max(
        1 / 365,
        (fullBars[hEnd]!.ts_utc - fullBars[hStart]!.ts_utc) / (365.25 * 86_400_000)
      );
      if (elapsed > holdoutElapsedYears) holdoutElapsedYears = elapsed;

      const ev = evaluateGenomeV2OnClosedBars({
        symbol: sym,
        genome: cand.genome,
        bars: fullBars,
        existingCache: fullCachesBySymbol[sym],
        barIntervalMs,
        costSchedule: params.costSchedule,
        startIndex: hStart,
        endIndexExclusive: hEnd,
      });

      hTrades += ev.totalTrades;
      hWins += ev.netWins;
      hBpsWeighted += ev.meanNetReturnBps * ev.totalTrades;
      if (ev.maxDrawdown > hMaxDd) hMaxDd = ev.maxDrawdown;
      for (const tr of ev.trades) {
        holdoutReturns.push(tr.netReturnBps / 10_000);
      }
    }

    const hWinRate = hTrades > 0 ? hWins / hTrades : 0;
    const hMeanBps = hTrades > 0 ? hBpsWeighted / hTrades : 0;
    let hGp = 0;
    let hGl = 0;
    for (const r of holdoutReturns) {
      if (r > 0) hGp += r;
      else if (r < 0) hGl += -r;
    }
    const hPf = hTrades === 0 ? 0 : hGl <= 1e-12 ? (hGp > 0 ? 10 : 0) : Math.min(10, hGp / hGl);
    const hTradesPerYear = hTrades > 0 ? clamp(hTrades / holdoutElapsedYears, 12, 4000) : 252;
    const hLo =
      hTrades >= 3
        ? computeLoAdjustedSharpe(holdoutReturns, hTradesPerYear).loAdjustedAnnualizedSr
        : 0;
    const passedHoldoutGate =
      hBarsTested >= 10 &&
      hTrades >= minHoldoutTrades &&
      hLo > 0 &&
      hMeanBps > 0 &&
      hMaxDd <= 0.35;

    holdoutCache.set(cand.candidateId, {
      evaluated: hBarsTested >= 10,
      barsTested: hBarsTested,
      trades: hTrades,
      winRate: Number(hWinRate.toFixed(4)),
      profitFactor: Number(hPf.toFixed(4)),
      meanNetReturnBps: Number(hMeanBps.toFixed(4)),
      loAdjustedSharpe: Number(hLo.toFixed(4)),
      maxDrawdown: Number(hMaxDd.toFixed(4)),
      passedHoldoutGate,
    });
  }

  // Stamp real PBO, Plateau Robustness, Sealed Holdout, and strict Production Promotion Gates
  const finalCandidates: EvaluatedGenomeV2Candidate[] = sortedForPlateau.map((cand) => {
    const plateau = plateauCache.get(cand.candidateId) ?? cand.plateau;
    const holdout = holdoutCache.get(cand.candidateId) ?? cand.holdout;
    const unmetGates: string[] = [];

    if (!params.costSchedule.costScheduleVerified) {
      unmetGates.push('EXECUTION_COSTS_NOT_OPERATOR_VERIFIED');
    }
    if (cand.oosTrades < minOosTrades) {
      unmetGates.push(`INSUFFICIENT_OOS_TRADES (${cand.oosTrades} < ${minOosTrades})`);
    }
    if (cand.dsrProbability < 0.95) {
      unmetGates.push(`DSR_BELOW_0_95 (${cand.dsrProbability.toFixed(4)})`);
    }
    if (pboSummary.status !== 'OK' || (pboNumeric !== null && pboNumeric > 0.5)) {
      unmetGates.push(
        pboSummary.status !== 'OK'
          ? `PBO_${pboSummary.status}`
          : `PBO_OVERFIT_RISK (${pboNumeric!.toFixed(4)} > 0.50)`
      );
    }
    if (!plateau.passedPlateauGate) {
      unmetGates.push(`PLATEAU_SENSITIVITY_FAILED (${(plateau.stabilityScore * 100).toFixed(0)}% < 50%)`);
    }
    if (cand.loAdjustedSharpe <= 0) {
      unmetGates.push(`NON_POSITIVE_LO_SHARPE (${cand.loAdjustedSharpe.toFixed(3)})`);
    }
    if (cand.maxDrawdown > 0.35) {
      unmetGates.push(`MAX_DRAWDOWN_EXCEEDED (${(cand.maxDrawdown * 100).toFixed(1)}% > 35%)`);
    }
    if (!holdout.evaluated) {
      unmetGates.push('SEALED_HOLDOUT_NOT_EVALUATED');
    } else if (!holdout.passedHoldoutGate) {
      unmetGates.push(
        `SEALED_HOLDOUT_FAILED (trades=${holdout.trades}/${minHoldoutTrades}, sharpe=${holdout.loAdjustedSharpe.toFixed(2)}, bps=${holdout.meanNetReturnBps.toFixed(1)})`
      );
    }

    return {
      ...cand,
      pboValue: pboNumeric,
      pboStatus: pboSummary.status,
      plateau,
      holdout,
      productionEligible: unmetGates.length === 0,
      unmetGates,
    };
  });

  // Refresh MAP-Elites cells with final PBO, plateau & eligibility values
  const finalById = new Map(finalCandidates.map((c) => [c.candidateId, c]));
  const finalArchive: MapElitesCellEntry[] = Array.from(mapElites.values())
    .map((entry) => {
      const updated = finalById.get(entry.candidateId);
      if (!updated) return entry;
      return {
        ...entry,
        pboValue: updated.pboValue,
        plateauStability: updated.plateau.stabilityScore,
        productionEligible: updated.productionEligible,
      };
    })
    .sort((a, b) => b.fitnessScore - a.fitnessScore);

  const paretoFront = finalCandidates.filter((c) => c.paretoRank === 1);
  const trialCountAfter = trialCountBefore + evaluatedByAst.size;

  return {
    runId,
    mode,
    adaptiveEscalations,
    timeframe: params.timeframe,
    symbols: activeSymbols,
    barsPerSymbol,
    holdoutBarsPerSymbol,
    generationsRequested: generations,
    populationSize,
    uniqueGenomesEvaluated: evaluatedByAst.size,
    duplicateAstSkips,
    trialCountBefore,
    trialCountAfter,
    pboSummary,
    paretoFront,
    allCandidates: finalCandidates,
    mapElitesArchive: finalArchive,
    bestCandidateId: finalCandidates[0]?.candidateId ?? null,
    generationTelemetry,
    createdAtUtc,
  };
}
