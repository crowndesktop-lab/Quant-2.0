import crypto from 'node:crypto';
import { StrategySignalParams, normalizeStrategySignalParams } from './signalEngine.js';

// ============================================================================
// HERMES GENOME v2 — 5-Chromosome Strictly Causal Intermediate Representation
// ============================================================================

export type IndicatorKind =
  | 'CLOSE'
  | 'OPEN'
  | 'HIGH'
  | 'LOW'
  | 'HLC3'
  | 'OHLC4'
  | 'VOLUME'
  | 'RSI'
  | 'STOCH_RSI'
  | 'STOCH_K'
  | 'EMA'
  | 'SMA'
  | 'HMA'
  | 'KAMA'
  | 'BB_UPPER'
  | 'BB_LOWER'
  | 'BB_MID'
  | 'BB_PCT_B'
  | 'BB_WIDTH'
  | 'KC_UPPER'
  | 'KC_LOWER'
  | 'SUPERTREND'
  | 'SUPERTREND_DIR'
  | 'DONCHIAN_HIGH'
  | 'DONCHIAN_LOW'
  | 'MACD_LINE'
  | 'MACD_SIGNAL'
  | 'MACD_HIST'
  | 'MACD_HIST_SLOPE'
  | 'ADX'
  | 'DI_PLUS'
  | 'DI_MINUS'
  | 'ATR'
  | 'ATR_RATIO'
  | 'ROC'
  | 'CCI'
  | 'WILLR'
  | 'MFI'
  | 'VWAP'
  | 'VWAP_ZSCORE'
  | 'VOL_RATIO'
  | 'RETURN_ZSCORE'
  | 'BB_SQUEEZE'
  | 'OBV_SLOPE';

export interface IndicatorExpr {
  readonly type: 'INDICATOR';
  readonly kind: IndicatorKind;
  readonly period?: number;
  readonly fastPeriod?: number;
  readonly slowPeriod?: number;
  readonly signalPeriod?: number;
  readonly mult?: number;
  /** Strictly causal lookback bar offset >= 0 (0 = current closed bar t, 1 = t - 1) */
  readonly offset?: number;
}

export interface ConstExpr {
  readonly type: 'CONST';
  readonly value: number;
}

export interface BinaryMathExpr {
  readonly type: 'MATH';
  readonly op: '+' | '-' | '*' | '/';
  readonly left: ValueExpr;
  readonly right: ValueExpr;
}

export interface UnaryMathExpr {
  readonly type: 'UNARY';
  readonly op: 'ABS';
  readonly operand: ValueExpr;
}

export type ValueExpr = IndicatorExpr | ConstExpr | BinaryMathExpr | UnaryMathExpr;

export type ComparisonOp = '<' | '<=' | '>' | '>=' | '==' | '!=';

export interface CompareNode {
  readonly type: 'COMPARE';
  readonly left: ValueExpr;
  readonly op: ComparisonOp;
  readonly right: ValueExpr;
}

export interface CrossoverNode {
  readonly type: 'CROSSOVER' | 'CROSSUNDER';
  readonly left: ValueExpr;
  readonly right: ValueExpr;
}

export interface PersistedNode {
  readonly type: 'PERSISTED';
  readonly child: LogicNode;
  /** Number of consecutive closed bars the child condition must hold (1..6) */
  readonly bars: number;
}

export interface LogicalGroupNode {
  readonly type: 'AND' | 'OR';
  readonly children: readonly LogicNode[];
}

export interface NotNode {
  readonly type: 'NOT';
  readonly child: LogicNode;
}

export interface AtLeastKOfNNode {
  readonly type: 'AT_LEAST_K_OF_N';
  readonly k: number;
  readonly children: readonly LogicNode[];
}

export interface WeightedTerm {
  readonly weight: number;
  readonly condition: LogicNode;
}

export interface WeightedScoreNode {
  readonly type: 'WEIGHTED_SCORE';
  readonly threshold: number;
  readonly terms: readonly WeightedTerm[];
}

export type LogicNode =
  | CompareNode
  | CrossoverNode
  | PersistedNode
  | LogicalGroupNode
  | NotNode
  | AtLeastKOfNNode
  | WeightedScoreNode;

export type RegimeLabel = 'LOW_VOL_RANGE' | 'TREND_EXPANSION' | 'HIGH_VOL_STRESS';

export interface RegimeRouterChromosome {
  readonly enabled: boolean;
  readonly allowLowVolRange: boolean;
  readonly allowTrendExpansion: boolean;
  readonly allowHighVolStress: boolean;
  readonly minVolatilityBps: number;
  readonly maxVolatilityBps: number;
  readonly trendEfficiencyThreshold: number;
}

export interface ExitRiskChromosome {
  readonly ptAtrMult: number;
  readonly slAtrMult: number;
  readonly verticalHorizonBars: number;
  readonly trailingActivateR: number;
  readonly trailingAtrMult: number;
  readonly breakevenR: number;
  readonly cooldownBars: number;
}

export interface MtfContextChromosome {
  readonly enabled: boolean;
  readonly higherTimeframe: '1h' | '4h';
  readonly emaFast: number;
  readonly emaSlow: number;
  readonly requireTrendAlignment: boolean;
  readonly maxHtfAtrRatio: number;
}

export interface ExecutionPolicyChromosome {
  readonly kCusum: number;
  readonly betSizingExponent: number;
  readonly preferredOrderType: 'TAKER' | 'MAKER';
  readonly maxEntriesPerDay: number;
}

export interface PineInputBound {
  readonly name: string;
  readonly kind: 'int' | 'float' | 'bool' | 'string';
  readonly defval: number | boolean | string;
  readonly minval?: number;
  readonly maxval?: number;
  readonly step?: number;
  readonly title?: string;
}

export type GenomeOriginMode = 'NATIVE' | 'LEGACY_UPGRADED' | 'PINE_FIDELITY' | 'PINE_STRUCTURAL';

export interface PineLineageMetadata {
  readonly pineVersion: 5 | 6;
  readonly strategyTitle: string;
  readonly originalSource: string;
  readonly originalSourceSha256: string;
  readonly inputs: readonly PineInputBound[];
  readonly activeInputValues?: Readonly<Record<string, number | boolean | string>>;
  readonly fidelityPatchable: boolean;
  readonly usedFallbackLogic?: boolean;
  readonly unsupportedConstructs: readonly string[];
}

export interface HermesGenomeV2 {
  readonly schemaVersion: 2;
  readonly genomeId: string;
  readonly name: string;
  readonly archetype: string;
  readonly generation: number;
  readonly originMode: GenomeOriginMode;
  readonly parentIds: readonly string[];
  readonly timeframe: '15m' | '30m' | '1h' | '2h' | '4h';
  /** Chromosome 1: Asymmetric Long & Short strictly causal expression ASTs */
  readonly logic: {
    readonly longTree: LogicNode;
    readonly shortTree: LogicNode;
    readonly maxDepth: number;
    readonly maxNodes: number;
  };
  /** Chromosome 2: HMM / Volatility Regime Router */
  readonly regime: RegimeRouterChromosome;
  /** Chromosome 3: Closed-Bar Triple-Barrier Exit & Risk Geometry */
  readonly exitRisk: ExitRiskChromosome;
  /** Chromosome 4: Strictly Causal Higher-Timeframe Context Filter */
  readonly mtfContext: MtfContextChromosome;
  /** Chromosome 5: CUSUM Sampling & Execution Policy */
  readonly execution: ExecutionPolicyChromosome;
  /** Optional Pine Script v5/v6 lineage metadata (never erased on evolution) */
  readonly pineMeta?: PineLineageMetadata;
  /** Canonical SHA-256 hash of simplified structural AST + chromosomes */
  readonly astHash: string;
}

export const GENOME_MAX_DEPTH = 4;
export const GENOME_MAX_NODES_PER_SIDE = 18;

// ============================================================================
// AST Complexity Counting, Simplification, Validation & Canonical Hashing
// ============================================================================

export function countLogicNodes(node: LogicNode): number {
  switch (node.type) {
    case 'COMPARE':
    case 'CROSSOVER':
    case 'CROSSUNDER':
      return 1;
    case 'NOT':
    case 'PERSISTED':
      return 1 + countLogicNodes(node.child);
    case 'AND':
    case 'OR':
    case 'AT_LEAST_K_OF_N':
      return 1 + node.children.reduce((acc, c) => acc + countLogicNodes(c), 0);
    case 'WEIGHTED_SCORE':
      return 1 + node.terms.reduce((acc, t) => acc + countLogicNodes(t.condition), 0);
  }
}

export function measureLogicDepth(node: LogicNode): number {
  switch (node.type) {
    case 'COMPARE':
    case 'CROSSOVER':
    case 'CROSSUNDER':
      return 1;
    case 'NOT':
    case 'PERSISTED':
      return 1 + measureLogicDepth(node.child);
    case 'AND':
    case 'OR':
    case 'AT_LEAST_K_OF_N':
      return 1 + (node.children.length > 0 ? Math.max(...node.children.map(measureLogicDepth)) : 0);
    case 'WEIGHTED_SCORE':
      return (
        1 +
        (node.terms.length > 0
          ? Math.max(...node.terms.map((t) => measureLogicDepth(t.condition)))
          : 0)
      );
  }
}

function clampNum(v: number, min: number, max: number, decimals = 2): number {
  if (!Number.isFinite(v)) return min;
  const clamped = Math.max(min, Math.min(max, v));
  return decimals === 0 ? Math.round(clamped) : Number(clamped.toFixed(decimals));
}

export function simplifyValueExpr(expr: ValueExpr): ValueExpr {
  if (expr.type === 'CONST') {
    return { type: 'CONST', value: Number(Number.isFinite(expr.value) ? expr.value.toFixed(4) : 0) };
  }
  if (expr.type === 'INDICATOR') {
    return {
      type: 'INDICATOR',
      kind: expr.kind,
      ...(expr.period !== undefined ? { period: clampNum(expr.period, 2, 120, 0) } : {}),
      ...(expr.fastPeriod !== undefined ? { fastPeriod: clampNum(expr.fastPeriod, 2, 60, 0) } : {}),
      ...(expr.slowPeriod !== undefined ? { slowPeriod: clampNum(expr.slowPeriod, 4, 120, 0) } : {}),
      ...(expr.signalPeriod !== undefined ? { signalPeriod: clampNum(expr.signalPeriod, 2, 40, 0) } : {}),
      ...(expr.mult !== undefined ? { mult: clampNum(expr.mult, 0.5, 5.0, 2) } : {}),
      ...(expr.offset !== undefined && expr.offset > 0
        ? { offset: clampNum(expr.offset, 0, 10, 0) }
        : {}),
    };
  }
  if (expr.type === 'UNARY') {
    const operand = simplifyValueExpr(expr.operand);
    if (operand.type === 'CONST') {
      return { type: 'CONST', value: Number(Math.abs(operand.value).toFixed(4)) };
    }
    return { type: 'UNARY', op: expr.op, operand };
  }
  const left = simplifyValueExpr(expr.left);
  const right = simplifyValueExpr(expr.right);
  if (left.type === 'CONST' && right.type === 'CONST') {
    let val = left.value;
    if (expr.op === '+') val = left.value + right.value;
    else if (expr.op === '-') val = left.value - right.value;
    else if (expr.op === '*') val = left.value * right.value;
    else if (expr.op === '/') val = Math.abs(right.value) > 1e-9 ? left.value / right.value : 0;
    return { type: 'CONST', value: Number(val.toFixed(4)) };
  }
  return { type: 'MATH', op: expr.op, left, right };
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

/**
 * Algebraically simplifies a LogicNode, enforces max depth & node caps,
 * deduplicates identical siblings, and canonicalizes operand ordering.
 */
export function simplifyAndBoundLogicNode(
  node: LogicNode,
  maxDepth = GENOME_MAX_DEPTH,
  maxNodes = GENOME_MAX_NODES_PER_SIDE,
  currentDepth = 1
): LogicNode {
  if (node.type === 'COMPARE') {
    return {
      type: 'COMPARE',
      left: simplifyValueExpr(node.left),
      op: node.op,
      right: simplifyValueExpr(node.right),
    };
  }
  if (node.type === 'CROSSOVER' || node.type === 'CROSSUNDER') {
    return {
      type: node.type,
      left: simplifyValueExpr(node.left),
      right: simplifyValueExpr(node.right),
    };
  }
  if (node.type === 'NOT') {
    const inner = simplifyAndBoundLogicNode(node.child, maxDepth, maxNodes, currentDepth + 1);
    if (inner.type === 'NOT') return inner.child;
    if (currentDepth >= maxDepth) return inner;
    return { type: 'NOT', child: inner };
  }
  if (node.type === 'PERSISTED') {
    const bars = clampNum(node.bars, 1, 6, 0);
    const inner = simplifyAndBoundLogicNode(node.child, maxDepth, maxNodes, currentDepth + 1);
    if (bars <= 1 || currentDepth >= maxDepth) return inner;
    return { type: 'PERSISTED', child: inner, bars };
  }
  if (node.type === 'AND' || node.type === 'OR') {
    const flattened: LogicNode[] = [];
    for (const ch of node.children) {
      const s = simplifyAndBoundLogicNode(ch, maxDepth, maxNodes, currentDepth + 1);
      if (s.type === node.type) {
        flattened.push(...s.children);
      } else {
        flattened.push(s);
      }
    }
    const seen = new Set<string>();
    const deduped: LogicNode[] = [];
    for (const item of flattened) {
      const key = canonicalStringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(item);
      }
    }
    deduped.sort((a, b) => canonicalStringify(a).localeCompare(canonicalStringify(b)));
    // Enforce node budget by trimming excess predicates from the end
    const bounded: LogicNode[] = [];
    let used = 1;
    for (const item of deduped) {
      const sz = countLogicNodes(item);
      if (bounded.length === 0 || used + sz <= maxNodes) {
        bounded.push(item);
        used += sz;
      }
    }
    if (bounded.length === 1) return bounded[0]!;
    return { type: node.type, children: bounded };
  }
  if (node.type === 'AT_LEAST_K_OF_N') {
    const seen = new Set<string>();
    const deduped: LogicNode[] = [];
    for (const ch of node.children) {
      const s = simplifyAndBoundLogicNode(ch, maxDepth, maxNodes, currentDepth + 1);
      const key = canonicalStringify(s);
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(s);
      }
    }
    deduped.sort((a, b) => canonicalStringify(a).localeCompare(canonicalStringify(b)));
    const bounded: LogicNode[] = [];
    let used = 1;
    for (const item of deduped) {
      const sz = countLogicNodes(item);
      if (bounded.length === 0 || used + sz <= maxNodes) {
        bounded.push(item);
        used += sz;
      }
    }
    const k = clampNum(node.k, 1, Math.max(1, bounded.length), 0);
    if (bounded.length === 1) return bounded[0]!;
    if (k === bounded.length) return { type: 'AND', children: bounded };
    return { type: 'AT_LEAST_K_OF_N', k, children: bounded };
  }
  if (node.type === 'WEIGHTED_SCORE') {
    const terms: WeightedTerm[] = [];
    let used = 1;
    for (const t of node.terms) {
      const cond = simplifyAndBoundLogicNode(t.condition, maxDepth, maxNodes, currentDepth + 1);
      const sz = countLogicNodes(cond);
      if (terms.length === 0 || used + sz <= maxNodes) {
        terms.push({
          weight: clampNum(t.weight, 0.05, 1.0, 3),
          condition: cond,
        });
        used += sz;
      }
    }
    const sumW = terms.reduce((acc, t) => acc + t.weight, 0) || 1;
    const normTerms = terms
      .map((t) => ({ weight: Number((t.weight / sumW).toFixed(3)), condition: t.condition }))
      .sort((a, b) => canonicalStringify(a.condition).localeCompare(canonicalStringify(b.condition)));
    return {
      type: 'WEIGHTED_SCORE',
      threshold: clampNum(node.threshold, 0.2, 0.95, 3),
      terms: normTerms,
    };
  }
  return node;
}

export function normalizeGenomeV2(
  draft: Omit<HermesGenomeV2, 'astHash' | 'schemaVersion'> & { astHash?: string; schemaVersion?: 2 }
): HermesGenomeV2 {
  const maxDepth = clampNum(draft.logic.maxDepth ?? GENOME_MAX_DEPTH, 2, GENOME_MAX_DEPTH, 0);
  const maxNodes = clampNum(draft.logic.maxNodes ?? GENOME_MAX_NODES_PER_SIDE, 3, GENOME_MAX_NODES_PER_SIDE, 0);

  const longTree = simplifyAndBoundLogicNode(draft.logic.longTree, maxDepth, maxNodes);
  const shortTree = simplifyAndBoundLogicNode(draft.logic.shortTree, maxDepth, maxNodes);

  const regime: RegimeRouterChromosome = {
    enabled: Boolean(draft.regime.enabled),
    allowLowVolRange: Boolean(draft.regime.allowLowVolRange),
    allowTrendExpansion: Boolean(draft.regime.allowTrendExpansion),
    allowHighVolStress: Boolean(draft.regime.allowHighVolStress),
    minVolatilityBps: clampNum(draft.regime.minVolatilityBps, 0, 150, 1),
    maxVolatilityBps: clampNum(
      Math.max(draft.regime.minVolatilityBps + 20, draft.regime.maxVolatilityBps),
      40,
      600,
      1
    ),
    trendEfficiencyThreshold: clampNum(draft.regime.trendEfficiencyThreshold, 0.15, 0.85, 2),
  };

  // Ensure at least one regime is allowed so the genome cannot silently go 100% mute
  const normalizedRegime: RegimeRouterChromosome =
    !regime.allowLowVolRange && !regime.allowTrendExpansion && !regime.allowHighVolStress
      ? { ...regime, allowTrendExpansion: true, allowLowVolRange: true }
      : regime;

  const exitRisk: ExitRiskChromosome = {
    ptAtrMult: clampNum(draft.exitRisk.ptAtrMult, 0.8, 6.0, 2),
    slAtrMult: clampNum(draft.exitRisk.slAtrMult, 0.5, 4.0, 2),
    verticalHorizonBars: clampNum(draft.exitRisk.verticalHorizonBars, 2, 48, 0),
    trailingActivateR: clampNum(draft.exitRisk.trailingActivateR, 0, 4.0, 2),
    trailingAtrMult: clampNum(draft.exitRisk.trailingAtrMult, 0.4, 3.5, 2),
    breakevenR: clampNum(draft.exitRisk.breakevenR, 0, 3.0, 2),
    cooldownBars: clampNum(draft.exitRisk.cooldownBars, 0, 12, 0),
  };

  const emaFast = clampNum(draft.mtfContext.emaFast, 5, 30, 0);
  const mtfContext: MtfContextChromosome = {
    enabled: Boolean(draft.mtfContext.enabled),
    higherTimeframe: draft.mtfContext.higherTimeframe === '4h' ? '4h' : '1h',
    emaFast,
    emaSlow: clampNum(Math.max(emaFast + 4, draft.mtfContext.emaSlow), emaFast + 4, 100, 0),
    requireTrendAlignment: Boolean(draft.mtfContext.requireTrendAlignment),
    maxHtfAtrRatio: clampNum(draft.mtfContext.maxHtfAtrRatio, 1.1, 4.0, 2),
  };

  const execution: ExecutionPolicyChromosome = {
    kCusum: clampNum(draft.execution.kCusum, 0, 3.5, 2),
    betSizingExponent: clampNum(draft.execution.betSizingExponent, 0.5, 2.5, 2),
    preferredOrderType: draft.execution.preferredOrderType === 'MAKER' ? 'MAKER' : 'TAKER',
    maxEntriesPerDay: clampNum(draft.execution.maxEntriesPerDay, 1, 24, 0),
  };

  const canonicalCore = {
    timeframe: draft.timeframe,
    logic: { longTree, shortTree },
    regime: normalizedRegime,
    exitRisk,
    mtfContext,
    execution,
    ...(draft.pineMeta?.activeInputValues
      ? { pineActiveInputs: draft.pineMeta.activeInputValues }
      : {}),
  };
  const astHash = crypto.createHash('sha256').update(canonicalStringify(canonicalCore)).digest('hex');

  return {
    schemaVersion: 2,
    genomeId: draft.genomeId || `gv2_${astHash.slice(0, 12)}`,
    name: draft.name,
    archetype: draft.archetype,
    generation: Math.max(1, Math.floor(draft.generation || 1)),
    originMode: draft.originMode,
    parentIds: [...draft.parentIds],
    timeframe: draft.timeframe,
    logic: { longTree, shortTree, maxDepth, maxNodes },
    regime: normalizedRegime,
    exitRisk,
    mtfContext,
    execution,
    ...(draft.pineMeta ? { pineMeta: draft.pineMeta } : {}),
    astHash,
  };
}

export function validateGenomeV2(genome: HermesGenomeV2): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (genome.schemaVersion !== 2) errors.push('schemaVersion must be 2');
  const longNodes = countLogicNodes(genome.logic.longTree);
  const shortNodes = countLogicNodes(genome.logic.shortTree);
  const longDepth = measureLogicDepth(genome.logic.longTree);
  const shortDepth = measureLogicDepth(genome.logic.shortTree);
  if (longNodes > GENOME_MAX_NODES_PER_SIDE) {
    errors.push(`longTree node count ${longNodes} exceeds cap ${GENOME_MAX_NODES_PER_SIDE}`);
  }
  if (shortNodes > GENOME_MAX_NODES_PER_SIDE) {
    errors.push(`shortTree node count ${shortNodes} exceeds cap ${GENOME_MAX_NODES_PER_SIDE}`);
  }
  if (longDepth > GENOME_MAX_DEPTH) {
    errors.push(`longTree depth ${longDepth} exceeds cap ${GENOME_MAX_DEPTH}`);
  }
  if (shortDepth > GENOME_MAX_DEPTH) {
    errors.push(`shortTree depth ${shortDepth} exceeds cap ${GENOME_MAX_DEPTH}`);
  }
  if (genome.exitRisk.ptAtrMult <= 0 || genome.exitRisk.slAtrMult <= 0) {
    errors.push('Triple-Barrier ptAtrMult and slAtrMult must be > 0');
  }
  if (genome.exitRisk.verticalHorizonBars < 1) {
    errors.push('verticalHorizonBars must be >= 1');
  }
  return { valid: errors.length === 0, errors };
}

// ============================================================================
// Legacy 7-Param Adapter (100% Backwards Compatible Upgrade)
// ============================================================================

export function upgradeLegacyParamsToGenomeV2(input: {
  id?: number | string;
  name?: string;
  timeframe?: '15m' | '30m' | '1h' | '2h' | '4h';
  params?: Partial<StrategySignalParams> | Record<string, unknown> | null;
  weights?: Record<string, unknown> | null;
  generation?: number;
  pineSource?: string;
}): HermesGenomeV2 {
  const p = normalizeStrategySignalParams(input.params, input.weights);
  const tf = input.timeframe ?? '15m';

  const longTree: LogicNode = {
    type: 'WEIGHTED_SCORE',
    threshold: 0.58,
    terms: [
      {
        weight: p.rsi_weight,
        condition: {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'RSI', period: p.rsi_period },
          op: '<',
          right: { type: 'CONST', value: p.rsi_oversold },
        },
      },
      {
        weight: p.bb_weight,
        condition: {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'BB_PCT_B', period: p.bb_period, mult: p.bb_std },
          op: '<=',
          right: { type: 'CONST', value: 0.15 },
        },
      },
      {
        weight: p.ema_weight,
        condition: {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'EMA', period: p.ema_fast },
          op: '>=',
          right: {
            type: 'MATH',
            op: '*',
            left: { type: 'INDICATOR', kind: 'EMA', period: p.ema_slow },
            right: { type: 'CONST', value: 0.994 },
          },
        },
      },
    ],
  };

  const shortTree: LogicNode = {
    type: 'WEIGHTED_SCORE',
    threshold: 0.58,
    terms: [
      {
        weight: p.rsi_weight,
        condition: {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'RSI', period: p.rsi_period },
          op: '>',
          right: { type: 'CONST', value: p.rsi_overbought },
        },
      },
      {
        weight: p.bb_weight,
        condition: {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'BB_PCT_B', period: p.bb_period, mult: p.bb_std },
          op: '>=',
          right: { type: 'CONST', value: 0.85 },
        },
      },
      {
        weight: p.ema_weight,
        condition: {
          type: 'COMPARE',
          left: { type: 'INDICATOR', kind: 'EMA', period: p.ema_fast },
          op: '<=',
          right: {
            type: 'MATH',
            op: '*',
            left: { type: 'INDICATOR', kind: 'EMA', period: p.ema_slow },
            right: { type: 'CONST', value: 1.006 },
          },
        },
      },
    ],
  };

  return normalizeGenomeV2({
    genomeId: `legacy_${input.id ?? 'base'}_${tf}`,
    name: input.name ?? `Hermes Upgraded Legacy (${tf})`,
    archetype: 'Weighted Mean-Reversion',
    generation: input.generation ?? 1,
    originMode: 'LEGACY_UPGRADED',
    parentIds: input.id !== undefined ? [String(input.id)] : [],
    timeframe: tf,
    logic: {
      longTree,
      shortTree,
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: true,
      allowLowVolRange: true,
      allowTrendExpansion: true,
      allowHighVolStress: false,
      minVolatilityBps: 8,
      maxVolatilityBps: 240,
      trendEfficiencyThreshold: 0.45,
    },
    exitRisk: {
      ptAtrMult: 2.2,
      slAtrMult: 1.4,
      verticalHorizonBars: 8,
      trailingActivateR: 1.2,
      trailingAtrMult: 1.1,
      breakevenR: 0.9,
      cooldownBars: 2,
    },
    mtfContext: {
      enabled: false,
      higherTimeframe: tf === '15m' || tf === '30m' ? '1h' : '4h',
      emaFast: 9,
      emaSlow: 26,
      requireTrendAlignment: false,
      maxHtfAtrRatio: 2.2,
    },
    execution: {
      kCusum: 0.5,
      betSizingExponent: 1.0,
      preferredOrderType: 'TAKER',
      maxEntriesPerDay: 8,
    },
  });
}

// ============================================================================
// Institutional Multi-Paradigm Seed Archetypes (5 Diverse Families)
// ============================================================================

export function createPresetGenomeV2Archetypes(
  timeframe: '15m' | '30m' | '1h' | '2h' | '4h' = '15m'
): HermesGenomeV2[] {
  const htf: '1h' | '4h' = timeframe === '15m' || timeframe === '30m' ? '1h' : '4h';

  // 1. Trend Breakout (Supertrend + ADX + Donchian / Volume Confirmation)
  const trendBreakout = normalizeGenomeV2({
    genomeId: `seed_trend_breakout_${timeframe}`,
    name: `Trend Breakout (${timeframe.toUpperCase()})`,
    archetype: 'Trend Breakout',
    generation: 1,
    originMode: 'NATIVE',
    parentIds: [],
    timeframe,
    logic: {
      longTree: {
        type: 'AT_LEAST_K_OF_N',
        k: 2,
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'SUPERTREND_DIR', period: 10, mult: 2.5 },
            op: '>',
            right: { type: 'CONST', value: 0 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'EMA', period: 12 },
            op: '>',
            right: { type: 'INDICATOR', kind: 'EMA', period: 34 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'ADX', period: 14 },
            op: '>',
            right: { type: 'CONST', value: 20 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'VOL_RATIO', period: 20 },
            op: '>',
            right: { type: 'CONST', value: 1.15 },
          },
        ],
      },
      shortTree: {
        type: 'AT_LEAST_K_OF_N',
        k: 2,
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'SUPERTREND_DIR', period: 10, mult: 2.5 },
            op: '<',
            right: { type: 'CONST', value: 0 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'EMA', period: 10 },
            op: '<',
            right: { type: 'INDICATOR', kind: 'EMA', period: 28 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'ADX', period: 14 },
            op: '>',
            right: { type: 'CONST', value: 22 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'MACD_HIST_SLOPE', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 },
            op: '<',
            right: { type: 'CONST', value: 0 },
          },
        ],
      },
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: true,
      allowLowVolRange: false,
      allowTrendExpansion: true,
      allowHighVolStress: true,
      minVolatilityBps: 15,
      maxVolatilityBps: 350,
      trendEfficiencyThreshold: 0.38,
    },
    exitRisk: {
      ptAtrMult: 3.0,
      slAtrMult: 1.5,
      verticalHorizonBars: 14,
      trailingActivateR: 1.3,
      trailingAtrMult: 1.2,
      breakevenR: 1.0,
      cooldownBars: 2,
    },
    mtfContext: {
      enabled: true,
      higherTimeframe: htf,
      emaFast: 9,
      emaSlow: 26,
      requireTrendAlignment: true,
      maxHtfAtrRatio: 2.6,
    },
    execution: {
      kCusum: 0.7,
      betSizingExponent: 1.1,
      preferredOrderType: 'TAKER',
      maxEntriesPerDay: 6,
    },
  });

  // 2. Volatility Squeeze Breakout (BB inside KC + MACD Momentum + ROC)
  const volSqueeze = normalizeGenomeV2({
    genomeId: `seed_vol_squeeze_${timeframe}`,
    name: `Volatility Squeeze (${timeframe.toUpperCase()})`,
    archetype: 'Volatility Squeeze',
    generation: 1,
    originMode: 'NATIVE',
    parentIds: [],
    timeframe,
    logic: {
      longTree: {
        type: 'AND',
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'BB_SQUEEZE', period: 20, mult: 1.5, offset: 1 },
            op: '>',
            right: { type: 'CONST', value: 0.5 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'MACD_HIST', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 },
            op: '>',
            right: { type: 'CONST', value: 0 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'ROC', period: 6 },
            op: '>',
            right: { type: 'CONST', value: 0.2 },
          },
        ],
      },
      shortTree: {
        type: 'AND',
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'BB_SQUEEZE', period: 20, mult: 1.5, offset: 1 },
            op: '>',
            right: { type: 'CONST', value: 0.5 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'MACD_HIST', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 },
            op: '<',
            right: { type: 'CONST', value: 0 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'ROC', period: 6 },
            op: '<',
            right: { type: 'CONST', value: -0.2 },
          },
        ],
      },
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: true,
      allowLowVolRange: true,
      allowTrendExpansion: true,
      allowHighVolStress: false,
      minVolatilityBps: 10,
      maxVolatilityBps: 260,
      trendEfficiencyThreshold: 0.42,
    },
    exitRisk: {
      ptAtrMult: 2.8,
      slAtrMult: 1.3,
      verticalHorizonBars: 12,
      trailingActivateR: 1.1,
      trailingAtrMult: 1.0,
      breakevenR: 0.8,
      cooldownBars: 3,
    },
    mtfContext: {
      enabled: false,
      higherTimeframe: htf,
      emaFast: 8,
      emaSlow: 24,
      requireTrendAlignment: false,
      maxHtfAtrRatio: 2.4,
    },
    execution: {
      kCusum: 0.6,
      betSizingExponent: 1.0,
      preferredOrderType: 'TAKER',
      maxEntriesPerDay: 6,
    },
  });

  // 3. Mean Reversion VWAP + RSI + Bollinger %B (Range Specialist)
  const vwapMeanRev = normalizeGenomeV2({
    genomeId: `seed_vwap_reversion_${timeframe}`,
    name: `VWAP Mean Reversion (${timeframe.toUpperCase()})`,
    archetype: 'Mean Reversion',
    generation: 1,
    originMode: 'NATIVE',
    parentIds: [],
    timeframe,
    logic: {
      longTree: {
        type: 'AT_LEAST_K_OF_N',
        k: 2,
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'RSI', period: 14 },
            op: '<',
            right: { type: 'CONST', value: 34 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'VWAP_ZSCORE', period: 24 },
            op: '<',
            right: { type: 'CONST', value: -1.35 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'BB_PCT_B', period: 20, mult: 2.0 },
            op: '<',
            right: { type: 'CONST', value: 0.14 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'MFI', period: 14 },
            op: '<',
            right: { type: 'CONST', value: 30 },
          },
        ],
      },
      shortTree: {
        type: 'AT_LEAST_K_OF_N',
        k: 2,
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'RSI', period: 14 },
            op: '>',
            right: { type: 'CONST', value: 66 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'VWAP_ZSCORE', period: 24 },
            op: '>',
            right: { type: 'CONST', value: 1.35 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'BB_PCT_B', period: 20, mult: 2.0 },
            op: '>',
            right: { type: 'CONST', value: 0.86 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'MFI', period: 14 },
            op: '>',
            right: { type: 'CONST', value: 70 },
          },
        ],
      },
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: true,
      allowLowVolRange: true,
      allowTrendExpansion: false,
      allowHighVolStress: false,
      minVolatilityBps: 8,
      maxVolatilityBps: 190,
      trendEfficiencyThreshold: 0.45,
    },
    exitRisk: {
      ptAtrMult: 1.8,
      slAtrMult: 1.2,
      verticalHorizonBars: 6,
      trailingActivateR: 0.0,
      trailingAtrMult: 1.0,
      breakevenR: 0.8,
      cooldownBars: 2,
    },
    mtfContext: {
      enabled: false,
      higherTimeframe: htf,
      emaFast: 9,
      emaSlow: 21,
      requireTrendAlignment: false,
      maxHtfAtrRatio: 2.0,
    },
    execution: {
      kCusum: 0.4,
      betSizingExponent: 0.9,
      preferredOrderType: 'MAKER',
      maxEntriesPerDay: 10,
    },
  });

  // 4. Asymmetric Momentum Pullback (HMA + StochRSI + Volume Slope)
  const asymMomentum = normalizeGenomeV2({
    genomeId: `seed_asym_momentum_${timeframe}`,
    name: `Asymmetric Pullback (${timeframe.toUpperCase()})`,
    archetype: 'Asymmetric Momentum',
    generation: 1,
    originMode: 'NATIVE',
    parentIds: [],
    timeframe,
    logic: {
      longTree: {
        type: 'AND',
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'HMA', period: 16 },
            op: '>',
            right: { type: 'INDICATOR', kind: 'EMA', period: 36 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'STOCH_RSI', period: 14 },
            op: '<',
            right: { type: 'CONST', value: 32 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'MACD_HIST_SLOPE', fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 },
            op: '>',
            right: { type: 'CONST', value: 0 },
          },
        ],
      },
      shortTree: {
        type: 'AND',
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'HMA', period: 12 },
            op: '<',
            right: { type: 'INDICATOR', kind: 'EMA', period: 28 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'RETURN_ZSCORE', period: 20 },
            op: '<',
            right: { type: 'CONST', value: -0.9 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'ATR_RATIO', fastPeriod: 7, slowPeriod: 28 },
            op: '>',
            right: { type: 'CONST', value: 1.05 },
          },
        ],
      },
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: true,
      allowLowVolRange: true,
      allowTrendExpansion: true,
      allowHighVolStress: true,
      minVolatilityBps: 12,
      maxVolatilityBps: 380,
      trendEfficiencyThreshold: 0.4,
    },
    exitRisk: {
      ptAtrMult: 2.6,
      slAtrMult: 1.35,
      verticalHorizonBars: 10,
      trailingActivateR: 1.2,
      trailingAtrMult: 1.05,
      breakevenR: 0.85,
      cooldownBars: 2,
    },
    mtfContext: {
      enabled: true,
      higherTimeframe: htf,
      emaFast: 9,
      emaSlow: 24,
      requireTrendAlignment: true,
      maxHtfAtrRatio: 2.8,
    },
    execution: {
      kCusum: 0.5,
      betSizingExponent: 1.05,
      preferredOrderType: 'TAKER',
      maxEntriesPerDay: 8,
    },
  });

  // 5. KAMA Adaptive Soft-Vote (Multi-Regime K-of-N)
  const kamaAdaptive = normalizeGenomeV2({
    genomeId: `seed_kama_softvote_${timeframe}`,
    name: `KAMA Adaptive Soft-Vote (${timeframe.toUpperCase()})`,
    archetype: 'Adaptive Hybrid',
    generation: 1,
    originMode: 'NATIVE',
    parentIds: [],
    timeframe,
    logic: {
      longTree: {
        type: 'AT_LEAST_K_OF_N',
        k: 3,
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'CLOSE' },
            op: '>',
            right: { type: 'INDICATOR', kind: 'KAMA', period: 14 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'DI_PLUS', period: 14 },
            op: '>',
            right: { type: 'INDICATOR', kind: 'DI_MINUS', period: 14 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'CCI', period: 20 },
            op: '>',
            right: { type: 'CONST', value: -50 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'OBV_SLOPE', period: 10 },
            op: '>',
            right: { type: 'CONST', value: 0 },
          },
        ],
      },
      shortTree: {
        type: 'AT_LEAST_K_OF_N',
        k: 3,
        children: [
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'CLOSE' },
            op: '<',
            right: { type: 'INDICATOR', kind: 'KAMA', period: 14 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'DI_MINUS', period: 14 },
            op: '>',
            right: { type: 'INDICATOR', kind: 'DI_PLUS', period: 14 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'CCI', period: 20 },
            op: '<',
            right: { type: 'CONST', value: 50 },
          },
          {
            type: 'COMPARE',
            left: { type: 'INDICATOR', kind: 'OBV_SLOPE', period: 10 },
            op: '<',
            right: { type: 'CONST', value: 0 },
          },
        ],
      },
      maxDepth: GENOME_MAX_DEPTH,
      maxNodes: GENOME_MAX_NODES_PER_SIDE,
    },
    regime: {
      enabled: true,
      allowLowVolRange: true,
      allowTrendExpansion: true,
      allowHighVolStress: false,
      minVolatilityBps: 10,
      maxVolatilityBps: 280,
      trendEfficiencyThreshold: 0.42,
    },
    exitRisk: {
      ptAtrMult: 2.4,
      slAtrMult: 1.3,
      verticalHorizonBars: 12,
      trailingActivateR: 1.0,
      trailingAtrMult: 1.1,
      breakevenR: 0.75,
      cooldownBars: 2,
    },
    mtfContext: {
      enabled: false,
      higherTimeframe: htf,
      emaFast: 10,
      emaSlow: 30,
      requireTrendAlignment: false,
      maxHtfAtrRatio: 2.5,
    },
    execution: {
      kCusum: 0.45,
      betSizingExponent: 1.0,
      preferredOrderType: 'TAKER',
      maxEntriesPerDay: 8,
    },
  });

  return [trendBreakout, volSqueeze, vwapMeanRev, asymMomentum, kamaAdaptive];
}
