import { monitorEventLoopDelay } from "perf_hooks";

export interface EventLoopLagMetrics {
  enabled: boolean;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

export interface RuntimeHealthMetrics {
  event_loop_lag_ms: EventLoopLagMetrics;
  housekeeping_sweeps: number;
  last_sweep_at: string | null;
  last_sweep_pruned: number;
}

type SweepHook = () => number | void;
type LoopDelayHistogram = ReturnType<typeof monitorEventLoopDelay>;

const sweepHooks: SweepHook[] = [];
let loopHistogram: LoopDelayHistogram | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
let housekeepingSweeps = 0;
let lastSweepAt: string | null = null;
let lastSweepPruned = 0;
let lastLagWarnMs = 0;
let lastRssWarnMs = 0;

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Number((ns / 1e6).toFixed(2));
}

export function registerHousekeepingHook(hook: SweepHook): void {
  if (!sweepHooks.includes(hook)) {
    sweepHooks.push(hook);
  }
}

export function runHousekeepingSweep(): { pruned: number; sweptAt: string } {
  let pruned = 0;
  for (const hook of sweepHooks) {
    try {
      const n = hook();
      if (typeof n === "number" && Number.isFinite(n) && n > 0) {
        pruned += Math.trunc(n);
      }
    } catch {
      // Never let a housekeeping hook crash the runtime
    }
  }
  housekeepingSweeps++;
  lastSweepPruned = pruned;
  lastSweepAt = new Date().toISOString();
  return { pruned, sweptAt: lastSweepAt };
}

export function getEventLoopLagMetrics(): EventLoopLagMetrics {
  if (!loopHistogram) {
    return { enabled: false, mean_ms: 0, p50_ms: 0, p95_ms: 0, max_ms: 0 };
  }
  return {
    enabled: true,
    mean_ms: nsToMs(loopHistogram.mean),
    p50_ms: nsToMs(loopHistogram.percentile(50)),
    p95_ms: nsToMs(loopHistogram.percentile(95)),
    max_ms: nsToMs(loopHistogram.max),
  };
}

export function getRuntimeHealthMetrics(): RuntimeHealthMetrics {
  return {
    event_loop_lag_ms: getEventLoopLagMetrics(),
    housekeeping_sweeps: housekeepingSweeps,
    last_sweep_at: lastSweepAt,
    last_sweep_pruned: lastSweepPruned,
  };
}

export function startRuntimeMonitor(options?: {
  sweepIntervalMs?: number;
  rssWarnThresholdMb?: number;
  lagWarnP95Ms?: number;
  forceInTest?: boolean;
}): void {
  const isTest = process.env.NODE_ENV === "test";
  if (isTest && !options?.forceInTest) return;

  if (!loopHistogram && typeof monitorEventLoopDelay === "function") {
    try {
      loopHistogram = monitorEventLoopDelay({ resolution: 20 });
      loopHistogram.enable();
    } catch {
      loopHistogram = null;
    }
  }

  if (sweepTimer) return;
  const intervalMs = Math.max(10_000, Math.trunc(options?.sweepIntervalMs ?? 5 * 60_000));
  const rssWarnMb = Math.max(128, Number(options?.rssWarnThresholdMb ?? 400));
  const lagWarnMs = Math.max(50, Number(options?.lagWarnP95Ms ?? 250));

  sweepTimer = setInterval(() => {
    runHousekeepingSweep();
    const now = Date.now();
    const lag = getEventLoopLagMetrics();
    if (lag.enabled && lag.p95_ms > lagWarnMs && now - lastLagWarnMs > 5 * 60_000) {
      lastLagWarnMs = now;
      console.warn(
        `[Runtime Warning] High event-loop lag p95=${lag.p95_ms}ms mean=${lag.mean_ms}ms max=${lag.max_ms}ms`
      );
    }
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
    if (rssMb > rssWarnMb && now - lastRssWarnMs > 5 * 60_000) {
      lastRssWarnMs = now;
      console.warn(`[Runtime Warning] High process RSS=${rssMb}MB (threshold ${rssWarnMb}MB)`);
    }
    // Reset rolling histogram window every sweep so p95 reflects recent behavior, not boot-time spikes
    try {
      loopHistogram?.reset();
    } catch {}
  }, intervalMs);

  if (typeof sweepTimer.unref === "function") {
    sweepTimer.unref();
  }
}

export function stopRuntimeMonitor(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  if (loopHistogram) {
    try {
      loopHistogram.disable();
    } catch {}
    loopHistogram = null;
  }
}

export function resetRuntimeMonitorForTest(): void {
  stopRuntimeMonitor();
  sweepHooks.length = 0;
  housekeepingSweeps = 0;
  lastSweepAt = null;
  lastSweepPruned = 0;
  lastLagWarnMs = 0;
  lastRssWarnMs = 0;
}
