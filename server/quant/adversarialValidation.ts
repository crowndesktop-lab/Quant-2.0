import { HermesGenomeV2 } from './genomeV2.js';
import {
  GenomeClosedBar,
  GenomeExecutionCostSchedule,
  evaluateGenomeV2OnClosedBars,
  getTimeframeMs,
} from './genomeEvaluator.js';
import { computeLoAdjustedSharpe } from './validation.js';

export interface AdversarialScenarioResult {
  scenarioId:
    | 'BASELINE'
    | 'COST_SHOCK_2X'
    | 'COST_SHOCK_3X'
    | 'LATENCY_SLIPPAGE_SHOCK'
    | 'MISSING_DATA_5PCT'
    | 'PARAM_PERTURB_PLUS_15PCT'
    | 'PARAM_PERTURB_MINUS_15PCT';
  label: string;
  trades: number;
  winRate: number;
  meanNetReturnBps: number;
  loAdjustedSharpe: number;
  maxDrawdown: number;
  survived: boolean;
  failureReason: string | null;
}

export interface AdversarialStressReport {
  genomeId: string;
  genomeName: string;
  timeframe: string;
  symbolsTested: string[];
  evaluatedAtUtc: string;
  baselineLoSharpe: number;
  scenarios: AdversarialScenarioResult[];
  scenariosPassed: number;
  scenariosTotal: number;
  resilienceScore: number;
  passedAdversarialGate: boolean;
  notes: string[];
}

function aggregateAcrossSymbols(params: {
  genome: HermesGenomeV2;
  barsBySymbol: Record<string, GenomeClosedBar[]>;
  costSchedule: GenomeExecutionCostSchedule;
  barIntervalMs: number;
}): {
  trades: number;
  winRate: number;
  meanNetReturnBps: number;
  loAdjustedSharpe: number;
  maxDrawdown: number;
} {
  const returns: number[] = [];
  let totalTrades = 0;
  let totalWins = 0;
  let weightedBps = 0;
  let maxDd = 0;
  let maxElapsedYears = 1 / 365;

  for (const [symbol, bars] of Object.entries(params.barsBySymbol)) {
    if (bars.length < 40) continue;
    const elapsedYears = Math.max(
      1 / 365,
      (bars[bars.length - 1]!.ts_utc - bars[0]!.ts_utc) / (365.25 * 86_400_000)
    );
    if (elapsedYears > maxElapsedYears) maxElapsedYears = elapsedYears;

    const ev = evaluateGenomeV2OnClosedBars({
      symbol,
      genome: params.genome,
      bars,
      barIntervalMs: params.barIntervalMs,
      costSchedule: params.costSchedule,
    });
    totalTrades += ev.totalTrades;
    totalWins += ev.netWins;
    weightedBps += ev.meanNetReturnBps * ev.totalTrades;
    if (ev.maxDrawdown > maxDd) maxDd = ev.maxDrawdown;
    for (const tr of ev.trades) {
      returns.push(tr.netReturnBps / 10_000);
    }
  }

  const winRate = totalTrades > 0 ? totalWins / totalTrades : 0;
  const meanNetReturnBps = totalTrades > 0 ? weightedBps / totalTrades : 0;
  const tradesPerYear = totalTrades > 0 ? Math.max(12, Math.min(4000, totalTrades / maxElapsedYears)) : 252;
  const loAdjustedSharpe =
    totalTrades >= 3
      ? computeLoAdjustedSharpe(returns, tradesPerYear).loAdjustedAnnualizedSr
      : 0;

  return {
    trades: totalTrades,
    winRate: Number(winRate.toFixed(4)),
    meanNetReturnBps: Number(meanNetReturnBps.toFixed(4)),
    loAdjustedSharpe: Number(loAdjustedSharpe.toFixed(4)),
    maxDrawdown: Number(maxDd.toFixed(4)),
  };
}

function perturbGenomeContinuous(genome: HermesGenomeV2, factor: number): HermesGenomeV2 {
  const g = JSON.parse(JSON.stringify(genome)) as HermesGenomeV2;
  (g.exitRisk as { ptAtrMult: number }).ptAtrMult = Number(
    Math.max(0.6, Math.min(6.0, g.exitRisk.ptAtrMult * factor)).toFixed(3)
  );
  (g.exitRisk as { slAtrMult: number }).slAtrMult = Number(
    Math.max(0.5, Math.min(5.0, g.exitRisk.slAtrMult * factor)).toFixed(3)
  );
  (g.exitRisk as { verticalHorizonBars: number }).verticalHorizonBars = Math.max(
    4,
    Math.min(96, Math.round(g.exitRisk.verticalHorizonBars * factor))
  );
  (g.execution as { kCusum: number }).kCusum = Number(
    Math.max(0.2, Math.min(4.0, g.execution.kCusum * factor)).toFixed(3)
  );
  return g;
}

function applyDeterministicBarDropout(
  barsBySymbol: Record<string, GenomeClosedBar[]>,
  everyN: number = 20
): Record<string, GenomeClosedBar[]> {
  const out: Record<string, GenomeClosedBar[]> = {};
  for (const [sym, bars] of Object.entries(barsBySymbol)) {
    const mutated: GenomeClosedBar[] = [];
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i]!;
      if (i > 0 && i % everyN === 0) {
        // Simulate a 1-bar exchange feed stall / stale flat bar
        const prev = bars[i - 1]!;
        mutated.push({
          ...b,
          open: prev.close,
          high: prev.close,
          low: prev.close,
          close: prev.close,
          volume: 0,
        });
      } else {
        mutated.push(b);
      }
    }
    out[sym] = mutated;
  }
  return out;
}

/**
 * Independent Adversarial Evaluation Suite (Quant Intelligence 3.0 Phase 4)
 *
 * Tests cost shocks (2x/3x), execution latency/slippage deterioration,
 * 5% feed-stall dropout, and ±15% parameter perturbations.
 * Operates strictly on supplied evaluation bars (never leaks sealed holdout).
 */
export function runAdversarialStressSuite(params: {
  genome: HermesGenomeV2;
  barsBySymbol: Record<string, GenomeClosedBar[]>;
  costSchedule: GenomeExecutionCostSchedule;
}): AdversarialStressReport {
  const barIntervalMs = getTimeframeMs(params.genome.timeframe);
  const symbolsTested = Object.keys(params.barsBySymbol).filter(
    (s) => (params.barsBySymbol[s]?.length ?? 0) >= 40
  );

  // Exclude trailing 20% sealed holdout automatically so adversarial stress NEVER peeks holdout bars
  const evaluationBarsOnly: Record<string, GenomeClosedBar[]> = {};
  for (const sym of symbolsTested) {
    const full = params.barsBySymbol[sym]!;
    const wfEnd = Math.max(40, Math.floor(full.length * 0.8));
    evaluationBarsOnly[sym] = full.slice(0, wfEnd);
  }

  const baseMetrics = aggregateAcrossSymbols({
    genome: params.genome,
    barsBySymbol: evaluationBarsOnly,
    costSchedule: params.costSchedule,
    barIntervalMs,
  });

  const scenarios: AdversarialScenarioResult[] = [];
  const pushScenario = (
    scenarioId: AdversarialScenarioResult['scenarioId'],
    label: string,
    m: ReturnType<typeof aggregateAcrossSymbols>,
    minSharpe: number = 0,
    maxDdLimit: number = 0.35
  ) => {
    const survived = m.trades >= 5 && m.loAdjustedSharpe > minSharpe && m.meanNetReturnBps > 0 && m.maxDrawdown <= maxDdLimit;
    let failureReason: string | null = null;
    if (!survived) {
      if (m.trades < 5) failureReason = `INSUFFICIENT_TRADES (${m.trades})`;
      else if (m.loAdjustedSharpe <= minSharpe) failureReason = `NON_POSITIVE_SHARPE (${m.loAdjustedSharpe.toFixed(3)})`;
      else if (m.meanNetReturnBps <= 0) failureReason = `NEGATIVE_MEAN_NET_BPS (${m.meanNetReturnBps.toFixed(2)})`;
      else if (m.maxDrawdown > maxDdLimit) failureReason = `DRAWDOWN_BREACH (${(m.maxDrawdown * 100).toFixed(1)}%)`;
    }
    scenarios.push({
      scenarioId,
      label,
      ...m,
      survived,
      failureReason,
    });
  };

  pushScenario('BASELINE', 'Baseline Verified Cost Evaluation (80% WF Window)', baseMetrics, 0);

  // 1. Cost Shock 2x
  const baseFunding = params.costSchedule.fundingRateBps8h ?? 0;
  const cost2x: GenomeExecutionCostSchedule = {
    ...params.costSchedule,
    makerFeeBpsPerSide: params.costSchedule.makerFeeBpsPerSide * 2,
    takerFeeBpsPerSide: params.costSchedule.takerFeeBpsPerSide * 2,
    spreadBps: params.costSchedule.spreadBps * 2,
    slippageBpsPerSide: params.costSchedule.slippageBpsPerSide * 2,
    fundingRateBps8h: baseFunding * 2,
  };
  pushScenario(
    'COST_SHOCK_2X',
    '2x Transaction Cost & Spread Shock',
    aggregateAcrossSymbols({
      genome: params.genome,
      barsBySymbol: evaluationBarsOnly,
      costSchedule: cost2x,
      barIntervalMs,
    })
  );

  // 2. Cost Shock 3x
  const cost3x: GenomeExecutionCostSchedule = {
    ...params.costSchedule,
    makerFeeBpsPerSide: params.costSchedule.makerFeeBpsPerSide * 3,
    takerFeeBpsPerSide: params.costSchedule.takerFeeBpsPerSide * 3,
    spreadBps: params.costSchedule.spreadBps * 3,
    slippageBpsPerSide: params.costSchedule.slippageBpsPerSide * 3,
    fundingRateBps8h: baseFunding * 3,
  };
  pushScenario(
    'COST_SHOCK_3X',
    '3x Extreme Liquidity & Fee Shock',
    aggregateAcrossSymbols({
      genome: params.genome,
      barsBySymbol: evaluationBarsOnly,
      costSchedule: cost3x,
      barIntervalMs,
    })
  );

  // 3. Latency & Adverse Fill Slippage Shock (+8 bps/side execution lag penalty)
  const latencyShock: GenomeExecutionCostSchedule = {
    ...params.costSchedule,
    slippageBpsPerSide: params.costSchedule.slippageBpsPerSide + 8.0,
    spreadBps: params.costSchedule.spreadBps + 4.0,
  };
  pushScenario(
    'LATENCY_SLIPPAGE_SHOCK',
    'Execution Latency & Adverse Fill Shock (+8 bps/side)',
    aggregateAcrossSymbols({
      genome: params.genome,
      barsBySymbol: evaluationBarsOnly,
      costSchedule: latencyShock,
      barIntervalMs,
    })
  );

  // 4. Missing Data / Exchange Feed Stall (5% bar freeze dropout)
  const dropoutBars = applyDeterministicBarDropout(evaluationBarsOnly, 20);
  pushScenario(
    'MISSING_DATA_5PCT',
    '5% Deterministic Feed Stall / Missing Bar Dropout',
    aggregateAcrossSymbols({
      genome: params.genome,
      barsBySymbol: dropoutBars,
      costSchedule: params.costSchedule,
      barIntervalMs,
    })
  );

  // 5. Parameter Perturbation +15%
  pushScenario(
    'PARAM_PERTURB_PLUS_15PCT',
    'Parameter Perturbation (+15% Exit/CUSUM Genes)',
    aggregateAcrossSymbols({
      genome: perturbGenomeContinuous(params.genome, 1.15),
      barsBySymbol: evaluationBarsOnly,
      costSchedule: params.costSchedule,
      barIntervalMs,
    })
  );

  // 6. Parameter Perturbation -15%
  pushScenario(
    'PARAM_PERTURB_MINUS_15PCT',
    'Parameter Perturbation (-15% Exit/CUSUM Genes)',
    aggregateAcrossSymbols({
      genome: perturbGenomeContinuous(params.genome, 0.85),
      barsBySymbol: evaluationBarsOnly,
      costSchedule: params.costSchedule,
      barIntervalMs,
    })
  );

  const stressOnly = scenarios.filter((s) => s.scenarioId !== 'BASELINE');
  const scenariosPassed = stressOnly.filter((s) => s.survived).length;
  const scenariosTotal = stressOnly.length;
  const resilienceScore = scenariosTotal > 0 ? Number((scenariosPassed / scenariosTotal).toFixed(4)) : 0;

  // Require baseline positive + 2x cost shock survival + at least 4/6 stress scenarios surviving
  const cost2xPassed = scenarios.find((s) => s.scenarioId === 'COST_SHOCK_2X')?.survived ?? false;
  const passedAdversarialGate =
    (scenarios[0]?.survived ?? false) && cost2xPassed && scenariosPassed >= 4;

  const notes: string[] = [
    'Evaluated strictly on the 80% non-holdout window; the trailing 20% sealed holdout remains untouched.',
  ];
  if (!cost2xPassed) {
    notes.push('Strategy edge did not survive 2x transaction-cost shock.');
  }

  return {
    genomeId: params.genome.genomeId,
    genomeName: params.genome.name,
    timeframe: params.genome.timeframe,
    symbolsTested,
    evaluatedAtUtc: new Date().toISOString(),
    baselineLoSharpe: baseMetrics.loAdjustedSharpe,
    scenarios,
    scenariosPassed,
    scenariosTotal,
    resilienceScore,
    passedAdversarialGate,
    notes,
  };
}
