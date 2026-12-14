import type { Express, Request, Response } from 'express';
import type http from 'node:http';

export interface LifecycleOptions {
  drainDelayMs?: number;
  hardExitTimeoutMs?: number;
  checkReady?: () => { ok: boolean; details?: Record<string, unknown> };
  onShutdown?: () => Promise<void> | void;
}

/**
 * Operational Resilience Manager:
 * - /healthz/live (liveness probe)
 * - /healthz/ready (readiness probe; flips immediately to 503 during drain/shutdown)
 * - Tracked setInterval registry cleared cleanly on shutdown
 * - Idempotent SIGTERM / SIGINT handler with load-balancer drain, server.close(),
 *   server.closeIdleConnections(), SQLite checkpoint/close hook, and bounded hard exit.
 */
export class ServerLifecycleManager {
  private readonly startedAtUtc = new Date().toISOString();
  private readonly drainDelayMs: number;
  private readonly hardExitTimeoutMs: number;
  private readonly checkReady?: () => { ok: boolean; details?: Record<string, unknown> };
  private readonly onShutdown?: () => Promise<void> | void;
  private readonly intervals = new Set<NodeJS.Timeout>();
  private server: http.Server | null = null;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options?: LifecycleOptions) {
    this.drainDelayMs = options?.drainDelayMs ?? 1500;
    this.hardExitTimeoutMs = options?.hardExitTimeoutMs ?? 10_000;
    this.checkReady = options?.checkReady;
    this.onShutdown = options?.onShutdown;
  }

  public isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  public registerInterval(fn: () => void, intervalMs: number): NodeJS.Timeout {
    const handle = setInterval(fn, intervalMs);
    this.intervals.add(handle);
    return handle;
  }

  public attachServer(server: http.Server): void {
    this.server = server;
  }

  public mountHealthRoutes(app: Express): void {
    app.get('/healthz/live', (_req: Request, res: Response) => {
      res.status(200).json({
        status: 'alive',
        startedAtUtc: this.startedAtUtc,
        uptimeSeconds: Math.round(process.uptime()),
      });
    });

    app.get('/healthz/ready', (_req: Request, res: Response) => {
      if (this.shuttingDown) {
        return res.status(503).json({
          status: 'draining',
          ready: false,
          timestampUtc: new Date().toISOString(),
        });
      }
      const readiness = this.checkReady ? this.checkReady() : { ok: true };
      return res.status(readiness.ok ? 200 : 503).json({
        status: readiness.ok ? 'ready' : 'not_ready',
        ready: readiness.ok,
        details: readiness.details ?? {},
        timestampUtc: new Date().toISOString(),
      });
    });
  }

  public installSignalHandlers(): void {
    const handleSignal = (signal: NodeJS.Signals) => {
      void this.shutdown(signal).then(() => {
        process.exit(0);
      });
    };
    process.once('SIGTERM', handleSignal);
    process.once('SIGINT', handleSignal);
  }

  public async shutdown(reason: string = 'SIGTERM'): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      console.log(`[Lifecycle] Initiating graceful shutdown (${reason}). Readiness flipped to 503.`);

      const hardTimer = setTimeout(() => {
        console.error(`[Lifecycle] Hard exit timeout (${this.hardExitTimeoutMs}ms) reached. Forcing exit.`);
        process.exit(1);
      }, this.hardExitTimeoutMs);
      hardTimer.unref();

      try {
        for (const handle of this.intervals) {
          clearInterval(handle);
        }
        this.intervals.clear();

        if (this.drainDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.drainDelayMs));
        }

        if (this.server) {
          const srv = this.server;
          await new Promise<void>((resolve) => {
            srv.close(() => resolve());
            if (typeof srv.closeIdleConnections === 'function') {
              srv.closeIdleConnections();
            }
          });
        }

        if (this.onShutdown) {
          await this.onShutdown();
        }
      } finally {
        clearTimeout(hardTimer);
      }
    })();

    return this.shutdownPromise;
  }
}
