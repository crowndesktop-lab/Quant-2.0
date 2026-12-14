import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EdgePipelineReport, EdgePipelineRequest } from '../quant/edgePipeline.js';
import { EvolutionSearchMode } from '../quant/genomeEvolutionEngine.js';
import { GenomeClosedBar, GenomeExecutionCostSchedule } from '../quant/genomeEvaluator.js';
import { HermesGenomeV2 } from '../quant/genomeV2.js';
import { ExpandingHmmRunResult } from '../quant/hmm.js';
import { HrpAllocationResult } from '../quant/portfolio.js';
import { PboCscvResult } from '../quant/validation.js';
import { QuantWorkerTask, SerializedHybridEvolutionRunReport } from './quantWorker.js';

export type { SerializedHybridEvolutionRunReport };

export type SerializedEdgePipelineReport = Omit<EdgePipelineReport, 'executionCost'> & {
  executionCost: Omit<
    EdgePipelineReport['executionCost'],
    'feeMicro' | 'impactMicro' | 'fundingMicro' | 'borrowMicro'
  > & {
    feeMicro: string;
    impactMicro: string;
    fundingMicro: string;
    borrowMicro: string;
  };
};

interface QueuedTask {
  task: QuantWorkerTask;
  transferList: ArrayBuffer[];
  timeoutMs: number;
  signal?: AbortSignal;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  activeTaskId: number | null;
  activeTimer: NodeJS.Timeout | null;
  activeResolve: ((v: any) => void) | null;
  activeReject: ((e: Error) => void) | null;
  activeAbortCleanup: (() => void) | null;
}

let cachedWorkerEntryPath: string | null = null;

function resolveWorkerEntry(): string {
  if (cachedWorkerEntryPath && fs.existsSync(cachedWorkerEntryPath)) {
    return cachedWorkerEntryPath;
  }

  const cwd = process.cwd();
  const compiledCjs = path.resolve(cwd, 'dist', 'quantWorker.cjs');
  const tsSource = path.resolve(cwd, 'server', 'workers', 'quantWorker.ts');

  let needsCompile = !fs.existsSync(compiledCjs);
  if (!needsCompile && fs.existsSync(tsSource) && !process.argv[1]?.includes('dist')) {
    const cjsMtime = fs.statSync(compiledCjs).mtimeMs;
    const quantDir = path.resolve(cwd, 'server', 'quant');
    let latestSrcMtime = fs.statSync(tsSource).mtimeMs;
    if (fs.existsSync(quantDir)) {
      for (const file of fs.readdirSync(quantDir)) {
        if (file.endsWith('.ts')) {
          const mt = fs.statSync(path.join(quantDir, file)).mtimeMs;
          if (mt > latestSrcMtime) latestSrcMtime = mt;
        }
      }
    }
    if (latestSrcMtime > cjsMtime) {
      needsCompile = true;
    }
  }

  if (needsCompile && fs.existsSync(tsSource)) {
    fs.mkdirSync(path.dirname(compiledCjs), { recursive: true });
    const req = createRequire(path.resolve(cwd, 'package.json'));
    const esbuild = req('esbuild') as {
      buildSync: (opts: Record<string, unknown>) => void;
    };
    esbuild.buildSync({
      entryPoints: [tsSource],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: compiledCjs,
      logLevel: 'silent',
    });
  }

  cachedWorkerEntryPath = compiledCjs;
  return compiledCjs;
}

/**
 * Bounded node:worker_threads pool sized to Math.max(1, os.cpus().length - 1) (capped at 4).
 * - Zero-copy Float64Array ArrayBuffer transferList
 * - Per-task AbortSignal + default 30s timeout terminating wedged workers cleanly
 * - Ordered drain & termination for graceful SIGTERM shutdown
 */
export class QuantWorkerPool {
  public readonly maxWorkers: number;
  private readonly defaultTimeoutMs: number;
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: QueuedTask[] = [];
  private nextTaskId = 1;
  private shuttingDown = false;

  constructor(options?: { maxWorkers?: number; poolSize?: number; defaultTimeoutMs?: number }) {
    const cpuDefault = Math.max(1, Math.min(4, os.cpus().length - 1));
    const requested = options?.maxWorkers ?? options?.poolSize ?? cpuDefault;
    this.maxWorkers = Math.max(1, Math.min(8, requested));
    this.defaultTimeoutMs = Math.max(1000, options?.defaultTimeoutMs ?? 30_000);
  }

  private spawnSlot(): WorkerSlot {
    const filename = resolveWorkerEntry();
    const worker = new Worker(filename, { execArgv: [] });

    const slot: WorkerSlot = {
      worker,
      busy: false,
      activeTaskId: null,
      activeTimer: null,
      activeResolve: null,
      activeReject: null,
      activeAbortCleanup: null,
    };

    worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      if (slot.activeTaskId !== msg.id) return;
      const resolve = slot.activeResolve;
      const reject = slot.activeReject;
      this.clearSlotState(slot);
      if (msg.ok) {
        resolve?.(msg.result);
      } else {
        reject?.(new Error(msg.error || 'Quant worker task failed.'));
      }
      this.pumpQueue();
    });

    worker.on('error', (err) => {
      const reject = slot.activeReject;
      this.clearSlotState(slot);
      this.removeSlot(slot);
      reject?.(err instanceof Error ? err : new Error(String(err)));
      this.pumpQueue();
    });

    worker.on('exit', (code) => {
      if (slot.activeReject) {
        const reject = slot.activeReject;
        this.clearSlotState(slot);
        reject(new Error(`Quant worker exited unexpectedly (code ${code}).`));
      }
      this.removeSlot(slot);
      if (!this.shuttingDown) {
        this.pumpQueue();
      }
    });

    this.slots.push(slot);
    return slot;
  }

  private clearSlotState(slot: WorkerSlot): void {
    if (slot.activeTimer) {
      clearTimeout(slot.activeTimer);
      slot.activeTimer = null;
    }
    if (slot.activeAbortCleanup) {
      slot.activeAbortCleanup();
      slot.activeAbortCleanup = null;
    }
    slot.busy = false;
    slot.activeTaskId = null;
    slot.activeResolve = null;
    slot.activeReject = null;
  }

  private removeSlot(slot: WorkerSlot): void {
    const idx = this.slots.indexOf(slot);
    if (idx !== -1) this.slots.splice(idx, 1);
  }

  private pumpQueue(): void {
    if (this.shuttingDown || this.queue.length === 0) return;

    let idleSlot = this.slots.find((s) => !s.busy);
    if (!idleSlot && this.slots.length < this.maxWorkers) {
      idleSlot = this.spawnSlot();
    }
    if (!idleSlot) return;

    const item = this.queue.shift();
    if (!item) return;

    if (item.signal?.aborted) {
      item.reject(new Error('QUANT_WORKER_TASK_ABORTED'));
      this.pumpQueue();
      return;
    }

    idleSlot.busy = true;
    idleSlot.activeTaskId = item.task.id;
    idleSlot.activeResolve = item.resolve;
    idleSlot.activeReject = item.reject;

    const cancelAndRecycle = (reason: string) => {
      const reject = idleSlot!.activeReject;
      this.clearSlotState(idleSlot!);
      this.removeSlot(idleSlot!);
      void idleSlot!.worker.terminate();
      reject?.(new Error(reason));
      this.pumpQueue();
    };

    idleSlot.activeTimer = setTimeout(() => {
      cancelAndRecycle(`QUANT_WORKER_TIMEOUT_EXCEEDED (${item.timeoutMs}ms)`);
    }, item.timeoutMs);
    idleSlot.activeTimer.unref();

    if (item.signal) {
      const onAbort = () => cancelAndRecycle('QUANT_WORKER_TASK_ABORTED');
      item.signal.addEventListener('abort', onAbort, { once: true });
      idleSlot.activeAbortCleanup = () => item.signal?.removeEventListener('abort', onAbort);
    }

    idleSlot.worker.postMessage(item.task, item.transferList);
  }

  private dispatch<T>(
    task: QuantWorkerTask,
    transferList: ArrayBuffer[],
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (this.shuttingDown) {
      return Promise.reject(new Error('QUANT_WORKER_POOL_SHUTTING_DOWN'));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        task,
        transferList,
        timeoutMs: options?.timeoutMs ?? this.defaultTimeoutMs,
        signal: options?.signal,
        resolve,
        reject,
      });
      this.pumpQueue();
    });
  }

  public runEdgePipeline(
    req: EdgePipelineRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<SerializedEdgePipelineReport> {
    const packedBars = new Float64Array(req.bars.length * 6);
    for (let i = 0; i < req.bars.length; i++) {
      const b = req.bars[i]!;
      const base = i * 6;
      packedBars[base] = b.ts_utc;
      packedBars[base + 1] = b.open;
      packedBars[base + 2] = b.high;
      packedBars[base + 3] = b.low;
      packedBars[base + 4] = b.close;
      packedBars[base + 5] = b.volume ?? 0;
    }

    const { bars: _ignored, ...rest } = req;
    const task: QuantWorkerTask = {
      id: this.nextTaskId++,
      type: 'EDGE_PIPELINE',
      payload: {
        ...rest,
        packedBars,
      },
    };
    return this.dispatch<SerializedEdgePipelineReport>(task, [packedBars.buffer], options);
  }

  public runHrpAllocation(
    params: { returnSeriesList: readonly (readonly number[])[]; assetNames: readonly string[] },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<HrpAllocationResult> {
    const numAssets = params.returnSeriesList.length;
    let seriesLength = Infinity;
    for (let i = 0; i < numAssets; i++) {
      seriesLength = Math.min(seriesLength, params.returnSeriesList[i]?.length ?? 0);
    }
    if (!Number.isFinite(seriesLength)) seriesLength = 0;

    const packedReturns = new Float64Array(numAssets * seriesLength);
    for (let r = 0; r < numAssets; r++) {
      const row = params.returnSeriesList[r]!;
      const offset = r * seriesLength;
      for (let c = 0; c < seriesLength; c++) {
        packedReturns[offset + c] = row[c] ?? 0;
      }
    }

    const task: QuantWorkerTask = {
      id: this.nextTaskId++,
      type: 'HRP_ALLOCATION',
      payload: {
        assetNames: [...params.assetNames],
        numAssets,
        seriesLength,
        packedReturns,
      },
    };
    return this.dispatch<HrpAllocationResult>(task, [packedReturns.buffer], options);
  }

  public runHmmExpanding(
    params: {
      closes: readonly number[];
      ohlcPerBarVol: readonly number[];
      timestamps: readonly number[];
      minTrainBars?: number;
      refitBlockBars?: number;
      temperatureTau?: number;
    },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<ExpandingHmmRunResult> {
    const closes = Float64Array.from(params.closes);
    const ohlcPerBarVol = Float64Array.from(params.ohlcPerBarVol);
    const timestamps = Float64Array.from(params.timestamps);

    const task: QuantWorkerTask = {
      id: this.nextTaskId++,
      type: 'HMM_EXPANDING',
      payload: {
        closes,
        ohlcPerBarVol,
        timestamps,
        minTrainBars: params.minTrainBars,
        refitBlockBars: params.refitBlockBars,
        temperatureTau: params.temperatureTau,
      },
    };
    return this.dispatch<ExpandingHmmRunResult>(
      task,
      [closes.buffer, ohlcPerBarVol.buffer, timestamps.buffer],
      options
    );
  }

  public runPboCscv(
    params: { strategyReturnMatrix: readonly (readonly number[])[]; numSubsetsS?: number },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<PboCscvResult> {
    const numStrategies = params.strategyReturnMatrix.length;
    let seriesLength = Infinity;
    for (let i = 0; i < numStrategies; i++) {
      seriesLength = Math.min(seriesLength, params.strategyReturnMatrix[i]?.length ?? 0);
    }
    if (!Number.isFinite(seriesLength)) seriesLength = 0;

    const packedReturns = new Float64Array(numStrategies * seriesLength);
    for (let r = 0; r < numStrategies; r++) {
      const row = params.strategyReturnMatrix[r]!;
      const offset = r * seriesLength;
      for (let c = 0; c < seriesLength; c++) {
        packedReturns[offset + c] = row[c] ?? 0;
      }
    }

    const task: QuantWorkerTask = {
      id: this.nextTaskId++,
      type: 'PBO_CSCV',
      payload: {
        numStrategies,
        seriesLength,
        packedReturns,
        numSubsetsS: params.numSubsetsS,
      },
    };
    return this.dispatch<PboCscvResult>(task, [packedReturns.buffer], options);
  }

  public runGenomeV2Evolution(
    params: {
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
    },
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<SerializedHybridEvolutionRunReport> {
    const task: QuantWorkerTask = {
      id: this.nextTaskId++,
      type: 'GENOME_V2_EVOLVE',
      payload: params,
    };
    return this.dispatch<SerializedHybridEvolutionRunReport>(task, [], {
      timeoutMs: options?.timeoutMs ?? 90_000,
      signal: options?.signal,
    });
  }

  public getPoolMetrics(): {
    maxWorkers: number;
    activeWorkers: number;
    busyWorkers: number;
    queuedTasks: number;
    shuttingDown: boolean;
  } {
    return {
      maxWorkers: this.maxWorkers,
      activeWorkers: this.slots.length,
      busyWorkers: this.slots.filter((s) => s.busy).length,
      queuedTasks: this.queue.length,
      shuttingDown: this.shuttingDown,
    };
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item?.reject(new Error('QUANT_WORKER_POOL_SHUTDOWN'));
    }
    const terminations = this.slots.map((slot) => {
      this.clearSlotState(slot);
      return slot.worker.terminate();
    });
    this.slots.length = 0;
    await Promise.allSettled(terminations);
  }
}
