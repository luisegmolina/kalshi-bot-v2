import { monitorEventLoopDelay } from "perf_hooks";

export interface EventLoopLagMetrics {
  enabled: boolean;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

export interface RuntimeHealthAlert {
  kind: "high_rss" | "event_loop_lag" | "ws_disconnected";
  ts: string;
  title: string;
  message: string;
  value: number;
  threshold: number;
}

export interface RuntimeHealthProbeResult {
  wsDisconnectedSec?: number;
  detail?: string;
}

export interface RuntimeHealthMetrics {
  event_loop_lag_ms: EventLoopLagMetrics;
  housekeeping_sweeps: number;
  last_sweep_at: string | null;
  last_sweep_pruned: number;
  alerts_emitted: number;
  last_alert: RuntimeHealthAlert | null;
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
let lastWsWarnMs = 0;
let lastStdoutHeartbeatMs = 0;
let alertsEmitted = 0;
let lastAlert: RuntimeHealthAlert | null = null;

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
    alerts_emitted: alertsEmitted,
    last_alert: lastAlert,
  };
}

export function evaluateRuntimeHealthCheck(params: {
  nowMs?: number;
  rssMb?: number;
  rssSoftReliefThresholdMb?: number;
  rssWarnThresholdMb?: number;
  lagMetrics?: EventLoopLagMetrics;
  lagWarnP95Ms?: number;
  wsDisconnectedSec?: number;
  wsDetail?: string;
  wsDisconnectWarnSec?: number;
  alertCooldownMs?: number;
  onMemoryPressure?: (rssBeforeMb: number, mode?: "soft" | "hard") => number | void;
  onAlert?: (alert: RuntimeHealthAlert) => void;
}): RuntimeHealthAlert[] {
  const now = params.nowMs ?? Date.now();
  const cooldownMs = Math.max(1_000, Math.trunc(params.alertCooldownMs ?? 10 * 60_000));
  const rssWarnMb = Math.max(128, Number(params.rssWarnThresholdMb ?? 380));
  const rssSoftMb = Math.max(
    96,
    Math.min(rssWarnMb, Number(params.rssSoftReliefThresholdMb ?? Math.min(270, rssWarnMb - 40)))
  );
  const lagWarnMs = Math.max(50, Number(params.lagWarnP95Ms ?? 250));
  const wsWarnSec = Math.max(15, Number(params.wsDisconnectWarnSec ?? 60));
  let rssMb = params.rssMb ?? Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  const lag = params.lagMetrics ?? getEventLoopLagMetrics();
  const emitted: RuntimeHealthAlert[] = [];

  const dispatch = (alert: RuntimeHealthAlert) => {
    alertsEmitted++;
    lastAlert = alert;
    emitted.push(alert);
    if (params.onAlert) {
      try {
        params.onAlert(alert);
      } catch {}
    }
  };

  if (lag.enabled && lag.p95_ms > lagWarnMs && now - lastLagWarnMs >= cooldownMs) {
    lastLagWarnMs = now;
    const msg = `Event-loop lag elevado: p95=${lag.p95_ms}ms (media=${lag.mean_ms}ms, max=${lag.max_ms}ms · umbral ${lagWarnMs}ms).`;
    console.warn(`[Runtime Warning] ${msg}`);
    dispatch({
      kind: "event_loop_lag",
      ts: new Date(now).toISOString(),
      title: "⚠️ Alerta CPU / Event-Loop Lag",
      message: msg,
      value: lag.p95_ms,
      threshold: lagWarnMs,
    });
  }

  // Proactive soft memory relief: runs on EVERY sweep above soft threshold (never blocked by alert cooldown)
  // so caches & V8 heap are reclaimed BEFORE RSS climbs into the danger zone (380+ MB / 512 MB limit).
  let rssAfterNote = "";
  if (rssMb > rssSoftMb && params.onMemoryPressure) {
    const beforeMb = rssMb;
    const mode: "soft" | "hard" = rssMb > rssWarnMb ? "hard" : "soft";
    try {
      const res = params.onMemoryPressure(beforeMb, mode);
      const remeasuredMb =
        typeof res === "number" && Number.isFinite(res) && res > 0
          ? res
          : Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
      rssMb = remeasuredMb;
      if (beforeMb - remeasuredMb >= 1) {
        rssAfterNote = ` [tras limpieza/GC desde ${beforeMb.toFixed(1)} MB]`;
      }
    } catch {}
  }

  if (rssMb > rssWarnMb && now - lastRssWarnMs >= cooldownMs) {
    lastRssWarnMs = now;
    const mu = process.memoryUsage();
    const toMb = (b: number) => (b / (1024 * 1024)).toFixed(1);
    const breakdown = `heap=${toMb(mu.heapUsed)}/${toMb(mu.heapTotal)} MB, ext=${toMb(mu.external)} MB, ab=${toMb(mu.arrayBuffers)} MB`;
    const msg = `Memoria RSS elevada: ${rssMb.toFixed(1)} MB${rssAfterNote} (${breakdown} · umbral ${rssWarnMb} MB / límite 512 MB).`;
    console.warn(`[Runtime Warning] ${msg}`);
    dispatch({
      kind: "high_rss",
      ts: new Date(now).toISOString(),
      title: "🚨 Alerta Memoria RSS Alta",
      message: msg,
      value: Number(rssMb.toFixed(1)),
      threshold: rssWarnMb,
    });
  }

  const wsSec = Number(params.wsDisconnectedSec ?? 0);
  if (Number.isFinite(wsSec) && wsSec >= wsWarnSec && now - lastWsWarnMs >= cooldownMs) {
    lastWsWarnMs = now;
    const extra = params.wsDetail ? ` (${params.wsDetail})` : "";
    const msg = `WebSocket desconectado hace ${Math.round(wsSec)}s${extra} (umbral ${wsWarnSec}s).`;
    console.warn(`[Runtime Warning] ${msg}`);
    dispatch({
      kind: "ws_disconnected",
      ts: new Date(now).toISOString(),
      title: "📡 Alerta Desconexión WebSocket",
      message: msg,
      value: Math.round(wsSec),
      threshold: wsWarnSec,
    });
  }

  return emitted;
}

export function emitRuntimeHeartbeatIfDue(params: {
  nowMs?: number;
  intervalMs: number;
  lagMetrics?: EventLoopLagMetrics;
  heartbeatSummary?: () => string;
  logger?: (line: string) => void;
}): string | null {
  if (!Number.isFinite(params.intervalMs) || params.intervalMs <= 0) return null;
  const nowMs = params.nowMs ?? Date.now();
  if (lastStdoutHeartbeatMs > 0 && nowMs - lastStdoutHeartbeatMs < params.intervalMs) {
    return null;
  }
  lastStdoutHeartbeatMs = nowMs;
  const mu = process.memoryUsage();
  const rssMb = (mu.rss / (1024 * 1024)).toFixed(1);
  const heapMb = (mu.heapUsed / (1024 * 1024)).toFixed(1);
  const uptimeMin = Math.floor(process.uptime() / 60);
  const lagSnap = params.lagMetrics ?? getEventLoopLagMetrics();
  let extra = "";
  if (params.heartbeatSummary) {
    try {
      const s = String(params.heartbeatSummary() || "").trim();
      if (s) extra = ` | ${s}`;
    } catch {}
  }
  const line = `[Runtime Heartbeat] uptime=${uptimeMin}m rss=${rssMb}MB heap=${heapMb}MB lag_p95=${lagSnap.p95_ms}ms${extra}`;
  const write = params.logger ?? ((l: string) => console.log(l));
  write(line);
  return line;
}

export function startRuntimeMonitor(options?: {
  sweepIntervalMs?: number;
  rssSoftReliefThresholdMb?: number;
  rssWarnThresholdMb?: number;
  lagWarnP95Ms?: number;
  wsDisconnectWarnSec?: number;
  alertCooldownMs?: number;
  stdoutHeartbeatIntervalMs?: number;
  heartbeatSummary?: () => string;
  healthProbe?: () => RuntimeHealthProbeResult | null;
  onMemoryPressure?: (rssBeforeMb: number, mode?: "soft" | "hard") => number | void;
  onAlert?: (alert: RuntimeHealthAlert) => void;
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
  const intervalMs = Math.max(10_000, Math.trunc(options?.sweepIntervalMs ?? 2 * 60_000));
  const heartbeatIntervalMs =
    options?.stdoutHeartbeatIntervalMs === 0
      ? 0
      : Math.max(60_000, Math.trunc(options?.stdoutHeartbeatIntervalMs ?? 15 * 60_000));

  sweepTimer = setInterval(() => {
    runHousekeepingSweep();
    let probeRes: RuntimeHealthProbeResult | null = null;
    if (options?.healthProbe) {
      try {
        probeRes = options.healthProbe();
      } catch {}
    }
    const lagSnap = getEventLoopLagMetrics();
    evaluateRuntimeHealthCheck({
      rssSoftReliefThresholdMb: options?.rssSoftReliefThresholdMb,
      rssWarnThresholdMb: options?.rssWarnThresholdMb,
      lagMetrics: lagSnap,
      lagWarnP95Ms: options?.lagWarnP95Ms,
      wsDisconnectWarnSec: options?.wsDisconnectWarnSec,
      wsDisconnectedSec: probeRes?.wsDisconnectedSec,
      wsDetail: probeRes?.detail,
      alertCooldownMs: options?.alertCooldownMs,
      onMemoryPressure: options?.onMemoryPressure,
      onAlert: options?.onAlert,
    });
    emitRuntimeHeartbeatIfDue({
      intervalMs: heartbeatIntervalMs,
      lagMetrics: lagSnap,
      heartbeatSummary: options?.heartbeatSummary,
    });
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
  lastWsWarnMs = 0;
  lastStdoutHeartbeatMs = 0;
  alertsEmitted = 0;
  lastAlert = null;
}
