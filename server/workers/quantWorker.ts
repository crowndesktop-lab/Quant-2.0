import { parentPort } from 'node:worker_threads';
import {
  EdgePipelineRequest,
  runFullQuantEdgePipeline,
  runHrpAllocationTask,
} from '../quant/edgePipeline.js';
import {
  EvolutionSearchMode,
  HybridEvolutionRunReport,
  runHybridGenomeV2Evolution,
} from '../quant/genomeEvolutionEngine.js';
import { GenomeClosedBar, GenomeExecutionCostSchedule } from '../quant/genomeEvaluator.js';
import { HermesGenomeV2 } from '../quant/genomeV2.js';
import { runExpandingWindowCausalHmm } from '../quant/hmm.js';
import { computePboCscv } from '../quant/validation.js';
import { AssetClass, OhlcBarInput } from '../quant/volatility.js';

export type SerializedHybridEvolutionRunReport = Omit<
  HybridEvolutionRunReport,
  'paretoFront' | 'allCandidates'
> & {
  readonly paretoFront: ReadonlyArray<
    Omit<HybridEvolutionRunReport['paretoFront'][number], 'barNetReturns'>
  >;
  readonly allCandidates: ReadonlyArray<
    Omit<HybridEvolutionRunReport['allCandidates'][number], 'barNetReturns'>
  >;
};

export type QuantWorkerTask =
  | {
      id: number;
      type: 'EDGE_PIPELINE';
      payload: Omit<EdgePipelineRequest, 'bars'> & {
        /** Packed Float64Array of length 6 * T: [ts, open, high, low, close, volume, ...] */
        packedBars: Float64Array;
      };
    }
  | {
      id: number;
      type: 'HRP_ALLOCATION';
      payload: {
        assetNames: string[];
        numAssets: number;
        seriesLength: number;
        /** Packed Float64Array of length numAssets * seriesLength */
        packedReturns: Float64Array;
      };
    }
  | {
      id: number;
      type: 'HMM_EXPANDING';
      payload: {
        closes: Float64Array;
        ohlcPerBarVol: Float64Array;
        timestamps: Float64Array;
        minTrainBars?: number;
        refitBlockBars?: number;
        temperatureTau?: number;
      };
    }
  | {
      id: number;
      type: 'PBO_CSCV';
      payload: {
        numStrategies: number;
        seriesLength: number;
        packedReturns: Float64Array;
        numSubsetsS?: number;
      };
    }
  | {
      id: number;
      type: 'GENOME_V2_EVOLVE';
      payload: {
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
      };
    };

function unpackBars(packed: Float64Array): OhlcBarInput[] {
  const count = Math.floor(packed.length / 6);
  const bars: OhlcBarInput[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * 6;
    bars[i] = {
      ts_utc: packed[base] ?? 0,
      open: packed[base + 1] ?? 0,
      high: packed[base + 2] ?? 0,
      low: packed[base + 3] ?? 0,
      close: packed[base + 4] ?? 0,
      volume: packed[base + 5] ?? 0,
    };
  }
  return bars;
}

function unpackMatrix(packed: Float64Array, rows: number, cols: number): number[][] {
  const out: number[][] = new Array(rows);
  for (let r = 0; r < rows; r++) {
    const row = new Array<number>(cols);
    const offset = r * cols;
    for (let c = 0; c < cols; c++) {
      row[c] = packed[offset + c] ?? 0;
    }
    out[r] = row;
  }
  return out;
}

export function executeQuantWorkerTask(task: QuantWorkerTask): unknown {
  switch (task.type) {
    case 'EDGE_PIPELINE': {
      const bars = unpackBars(task.payload.packedBars);
      const report = runFullQuantEdgePipeline({
        ...task.payload,
        assetClass: task.payload.assetClass as AssetClass,
        bars,
      });
      // Serialize BigInt fields to strings cleanly across structured clone / JSON boundaries
      return {
        ...report,
        executionCost: {
          ...report.executionCost,
          feeMicro: report.executionCost.feeMicro.toString(),
          impactMicro: report.executionCost.impactMicro.toString(),
          fundingMicro: report.executionCost.fundingMicro.toString(),
          borrowMicro: report.executionCost.borrowMicro.toString(),
        },
      };
    }
    case 'HRP_ALLOCATION': {
      const matrix = unpackMatrix(
        task.payload.packedReturns,
        task.payload.numAssets,
        task.payload.seriesLength
      );
      return runHrpAllocationTask({
        returnSeriesList: matrix,
        assetNames: task.payload.assetNames,
      });
    }
    case 'HMM_EXPANDING': {
      return runExpandingWindowCausalHmm({
        closes: task.payload.closes,
        ohlcPerBarVol: task.payload.ohlcPerBarVol,
        timestamps: task.payload.timestamps,
        minTrainBars: task.payload.minTrainBars,
        refitBlockBars: task.payload.refitBlockBars,
        temperatureTau: task.payload.temperatureTau,
      });
    }
    case 'PBO_CSCV': {
      const matrix = unpackMatrix(
        task.payload.packedReturns,
        task.payload.numStrategies,
        task.payload.seriesLength
      );
      return computePboCscv(matrix, task.payload.numSubsetsS ?? 8);
    }
    case 'GENOME_V2_EVOLVE': {
      const report = runHybridGenomeV2Evolution(task.payload);
      const serialized: SerializedHybridEvolutionRunReport = {
        ...report,
        paretoFront: report.paretoFront.map(({ barNetReturns: _b, ...rest }) => rest),
        allCandidates: report.allCandidates.map(({ barNetReturns: _b, ...rest }) => rest),
      };
      return serialized;
    }
  }
}

if (parentPort) {
  parentPort.on('message', (task: QuantWorkerTask) => {
    try {
      const result = executeQuantWorkerTask(task);
      parentPort!.postMessage({ id: task.id, ok: true, result });
    } catch (err: any) {
      parentPort!.postMessage({
        id: task.id,
        ok: false,
        error: err?.message ?? String(err),
      });
    }
  });
}
