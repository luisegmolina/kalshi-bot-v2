import crypto from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import {
  runCoinbasePortfolioBacktest,
  type AssetBacktestInputData,
  type CoinbaseBacktestConfig,
  type CoinbaseBacktestResult,
} from "./coinbaseBacktester.js";

// ============================================================================
// WORKER THREAD EXECUTION ENTRYPOINT
// ============================================================================

if (!isMainThread && parentPort && workerData && workerData.__coinbaseBacktestWorker === true) {
  try {
    const assetsInput = workerData.assetsInput as AssetBacktestInputData[];
    const config = workerData.config as Partial<CoinbaseBacktestConfig> | undefined;
    const simulatedDelayMs = Number(workerData.testArtificialDelayMs || 0);

    const run = async () => {
      if (simulatedDelayMs > 0) {
        await new Promise((r) => setTimeout(r, simulatedDelayMs));
      }
      const result = runCoinbasePortfolioBacktest(assetsInput, config, (pct, stage) => {
        parentPort?.postMessage({
          type: "progress",
          progressPct: Math.min(99, Math.max(0, Math.round(pct))),
          stage,
        });
      });
      parentPort?.postMessage({ type: "done", result });
    };

    run().catch((err: any) => {
      parentPort?.postMessage({
        type: "error",
        error: err?.message || String(err),
      });
    });
  } catch (err: any) {
    parentPort.postMessage({
      type: "error",
      error: err?.message || String(err),
    });
  }
}

// ============================================================================
// MAIN-THREAD ASYNC BACKTEST JOB MANAGER (1-JOB QUEUE, TIMEOUT, CANCEL, P99 LAG)
// ============================================================================

export type BacktestJobStatus =
  | "QUEUED"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "TIMED_OUT";

export interface EventLoopLagSnapshot {
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface BacktestJobRecord {
  jobId: string;
  userId: number;
  status: BacktestJobStatus;
  progressPct: number;
  stage: string;
  createdAtIso: string;
  startedAtIso: string | null;
  finishedAtIso: string | null;
  durationMs: number | null;
  eventLoopLagDuringRun: EventLoopLagSnapshot | null;
  result: CoinbaseBacktestResult | null;
  error: string | null;
}

export interface EnqueueBacktestRequest {
  userId: number;
  assetsInput: AssetBacktestInputData[];
  config?: Partial<CoinbaseBacktestConfig>;
  timeoutMs?: number;
  /** Internal test hook to hold worker open for cancellation/timeout/queue tests. */
  testArtificialDelayMs?: number;
}

export class CoinbaseBacktestJobManager {
  private readonly defaultTimeoutMs: number;
  private readonly maxRetainedHistory: number;
  private jobs = new Map<string, BacktestJobRecord>();
  private activeJob: {
    jobId: string;
    worker: Worker;
    timeoutTimer: NodeJS.Timeout;
    resolveDone: () => void;
  } | null = null;
  private queuedJob: {
    jobId: string;
    req: EnqueueBacktestRequest;
  } | null = null;

  constructor(options?: { defaultTimeoutMs?: number; maxRetainedHistory?: number }) {
    this.defaultTimeoutMs = Math.max(200, options?.defaultTimeoutMs ?? 90_000);
    this.maxRetainedHistory = Math.max(5, options?.maxRetainedHistory ?? 25);
  }

  private pruneOldJobs(): void {
    if (this.jobs.size <= this.maxRetainedHistory) return;
    for (const [id, rec] of this.jobs.entries()) {
      if (rec.status === "RUNNING" || rec.status === "QUEUED") continue;
      this.jobs.delete(id);
      if (this.jobs.size <= this.maxRetainedHistory) break;
    }
  }

  /**
   * Enqueues a backtest job in `worker_threads` with a strict maximum queue of 1 waiting job
   * (`1 active + at most 1 queued`). Any further concurrent submissions fail fast with `QUEUE_FULL`.
   */
  enqueueJob(req: EnqueueBacktestRequest): { accepted: boolean; jobId?: string; reason?: string; job?: BacktestJobRecord } {
    if (this.activeJob && this.queuedJob) {
      return {
        accepted: false,
        reason: "QUEUE_FULL: Ya hay 1 backtest ejecutándose y 1 en cola. Espera a que finalice o cancélalo.",
      };
    }

    this.pruneOldJobs();
    const jobId = `cb-bt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const record: BacktestJobRecord = {
      jobId,
      userId: Math.trunc(req.userId),
      status: "QUEUED",
      progressPct: 0,
      stage: "En cola...",
      createdAtIso: new Date().toISOString(),
      startedAtIso: null,
      finishedAtIso: null,
      durationMs: null,
      eventLoopLagDuringRun: null,
      result: null,
      error: null,
    };
    this.jobs.set(jobId, record);

    if (!this.activeJob) {
      this.startWorkerForJob(jobId, req);
    } else {
      this.queuedJob = { jobId, req };
    }

    return { accepted: true, jobId, job: this.getJob(jobId)! };
  }

  getJob(jobId: string, userId?: number): BacktestJobRecord | null {
    const rec = this.jobs.get(jobId);
    if (!rec) return null;
    if (userId !== undefined && rec.userId !== Math.trunc(userId)) return null;
    return { ...rec };
  }

  listUserJobs(userId: number): BacktestJobRecord[] {
    const uid = Math.trunc(userId);
    return Array.from(this.jobs.values())
      .filter((j) => j.userId === uid)
      .sort((a, b) => Date.parse(b.createdAtIso) - Date.parse(a.createdAtIso))
      .map((j) => ({ ...j, result: j.result ? { ...j.result } : null }));
  }

  async cancelJob(jobId: string, userId?: number): Promise<{ cancelled: boolean; status?: BacktestJobStatus }> {
    const rec = this.jobs.get(jobId);
    if (!rec) return { cancelled: false };
    if (userId !== undefined && rec.userId !== Math.trunc(userId)) return { cancelled: false };

    if (this.queuedJob && this.queuedJob.jobId === jobId) {
      this.queuedJob = null;
      rec.status = "CANCELLED";
      rec.stage = "Cancelado en cola por el usuario.";
      rec.finishedAtIso = new Date().toISOString();
      return { cancelled: true, status: "CANCELLED" };
    }

    if (this.activeJob && this.activeJob.jobId === jobId) {
      const current = this.activeJob;
      clearTimeout(current.timeoutTimer);
      rec.status = "CANCELLED";
      rec.stage = "Cancelado por el usuario.";
      rec.finishedAtIso = new Date().toISOString();
      rec.durationMs = rec.startedAtIso ? Date.now() - Date.parse(rec.startedAtIso) : 0;
      this.activeJob = null;
      try {
        await current.worker.terminate();
      } catch {
        // ignore termination race
      }
      current.resolveDone();
      this.drainQueue();
      return { cancelled: true, status: "CANCELLED" };
    }

    return { cancelled: false, status: rec.status };
  }

  async waitForJobCompletion(jobId: string, pollMs = 25): Promise<BacktestJobRecord> {
    while (true) {
      const rec = this.jobs.get(jobId);
      if (!rec) throw new Error(`Job ${jobId} no encontrado.`);
      if (rec.status !== "QUEUED" && rec.status !== "RUNNING") {
        return { ...rec };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  private drainQueue(): void {
    if (this.activeJob || !this.queuedJob) return;
    const next = this.queuedJob;
    this.queuedJob = null;
    this.startWorkerForJob(next.jobId, next.req);
  }

  private startWorkerForJob(jobId: string, req: EnqueueBacktestRequest): void {
    const rec = this.jobs.get(jobId);
    if (!rec || rec.status === "CANCELLED") {
      this.drainQueue();
      return;
    }

    const startMs = Date.now();
    rec.status = "RUNNING";
    rec.startedAtIso = new Date(startMs).toISOString();
    rec.progressPct = 1;
    rec.stage = "Iniciando worker aislado...";

    const selfPath = fileURLToPath(import.meta.url);
    const isTsSource = selfPath.endsWith(".ts");
    const tsxApiUrl = isTsSource ? import.meta.resolve("tsx/esm/api") : "";
    const workerTarget: string | URL = isTsSource
      ? new URL(
          `data:text/javascript,import{register}from${JSON.stringify(tsxApiUrl)};register();await import(${JSON.stringify(pathToFileURL(selfPath).href)});`
        )
      : selfPath;

    // Measure main-thread event loop delay (`p50`, `p95`, `p99`, `max`) throughout the entire worker execution!
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();

    const captureLagSnapshot = (): EventLoopLagSnapshot => {
      histogram.disable();
      const nsToMs = (ns: number) =>
        Number.isFinite(ns) && ns > 0 ? Number(Math.max(0, ns / 1e6 - 10).toFixed(3)) : 0;
      return {
        p50Ms: nsToMs(histogram.percentile(50)),
        p95Ms: nsToMs(histogram.percentile(95)),
        p99Ms: nsToMs(histogram.percentile(99)),
        maxMs: nsToMs(histogram.max),
      };
    };

    let settled = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });
    void donePromise;

    const worker = new Worker(workerTarget, {
      execArgv: [],
      workerData: {
        __coinbaseBacktestWorker: true,
        assetsInput: req.assetsInput,
        config: req.config,
        testArtificialDelayMs: req.testArtificialDelayMs || 0,
      },
    });

    const timeoutBudget = Math.max(100, req.timeoutMs ?? this.defaultTimeoutMs);
    const timeoutTimer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      rec.status = "TIMED_OUT";
      rec.error = `Backtest excedió el tiempo máximo permitido (${timeoutBudget}ms).`;
      rec.stage = "Abortado por timeout.";
      rec.finishedAtIso = new Date().toISOString();
      rec.durationMs = Date.now() - startMs;
      rec.eventLoopLagDuringRun = captureLagSnapshot();
      this.activeJob = null;
      try {
        await worker.terminate();
      } catch {
        // ignore
      }
      resolveDone();
      this.drainQueue();
    }, timeoutBudget);

    this.activeJob = { jobId, worker, timeoutTimer, resolveDone };

    worker.on("message", (msg: any) => {
      if (settled || rec.status !== "RUNNING") return;
      if (msg?.type === "progress") {
        rec.progressPct = Number(msg.progressPct || rec.progressPct);
        rec.stage = String(msg.stage || rec.stage);
      } else if (msg?.type === "done") {
        settled = true;
        clearTimeout(timeoutTimer);
        rec.status = "COMPLETED";
        rec.progressPct = 100;
        rec.stage = "Completado";
        rec.result = msg.result as CoinbaseBacktestResult;
        rec.finishedAtIso = new Date().toISOString();
        rec.durationMs = Date.now() - startMs;
        rec.eventLoopLagDuringRun = captureLagSnapshot();
        this.activeJob = null;
        resolveDone();
        this.drainQueue();
      } else if (msg?.type === "error") {
        settled = true;
        clearTimeout(timeoutTimer);
        rec.status = "FAILED";
        rec.error = String(msg.error || "worker_backtest_failed");
        rec.stage = "Error";
        rec.finishedAtIso = new Date().toISOString();
        rec.durationMs = Date.now() - startMs;
        rec.eventLoopLagDuringRun = captureLagSnapshot();
        this.activeJob = null;
        resolveDone();
        this.drainQueue();
      }
    });

    worker.on("error", (err: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      rec.status = "FAILED";
      rec.error = err?.message || "worker_exception";
      rec.stage = "Error";
      rec.finishedAtIso = new Date().toISOString();
      rec.durationMs = Date.now() - startMs;
      rec.eventLoopLagDuringRun = captureLagSnapshot();
      this.activeJob = null;
      resolveDone();
      this.drainQueue();
    });

    worker.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (rec.status === "RUNNING") {
        rec.status = "FAILED";
        rec.error = `Worker finalizó inesperadamente con código ${code}.`;
        rec.finishedAtIso = new Date().toISOString();
        rec.durationMs = Date.now() - startMs;
      }
      rec.eventLoopLagDuringRun = captureLagSnapshot();
      this.activeJob = null;
      resolveDone();
      this.drainQueue();
    });
  }

  async shutdown(): Promise<void> {
    if (this.queuedJob) {
      await this.cancelJob(this.queuedJob.jobId);
    }
    if (this.activeJob) {
      await this.cancelJob(this.activeJob.jobId);
    }
  }
}

export const coinbaseBacktestJobManager = new CoinbaseBacktestJobManager();
