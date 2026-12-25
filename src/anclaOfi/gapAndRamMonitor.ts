/**
 * Pure decoupled Data Gap Watchdog & Combined Linux /proc RAM Monitor for Fase 1.
 *
 * - FeedGapWatchdog detects silence or abrupt jumps per feed and computes exact
 *   affected UTC 15m and 1h window IDs so Phase 2 can exclude incomplete windows
 *   blindly without inspecting outcomes.
 * - sampleCombinedMemoryUsage measures recorder RSS + main kalshi-bot-v2 server RSS
 *   directly from /proc (zero subprocess spawning, negligible memory overhead).
 */

import fs from "fs";
import path from "path";
import {
  ANCLA_FASE1_SCHEMA_VERSION,
  type DataGapRecord,
  type DiskSpaceSample,
  type MemorySampleRecord,
} from "./recorderTypes.js";

/**
 * Computes all UTC window start ISO timestamps (e.g. "2026-12-25T17:45:00.000Z")
 * overlapping [startMs, endMs] for a given window size in minutes (15 or 60).
 */
export function computeAffectedWindowIds(
  startMs: number,
  endMs: number,
  bucketMinutes: number
): string[] {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || bucketMinutes <= 0) {
    return [];
  }
  const lo = Math.min(startMs, endMs);
  const hi = Math.max(startMs, endMs);
  const stepMs = bucketMinutes * 60_000;
  const firstBucket = Math.floor(lo / stepMs) * stepMs;
  const lastBucket = Math.floor(hi / stepMs) * stepMs;
  const result: string[] = [];
  // Safety cap of 500 buckets in case of multi-day downtime
  for (let b = firstBucket, n = 0; b <= lastBucket && n < 500; b += stepMs, n += 1) {
    result.push(new Date(b).toISOString());
  }
  return result;
}

interface FeedWatchState {
  thresholdMs: number;
  lastRecvMs: number | null;
  inGap: boolean;
  gapStartMs: number | null;
}

export class FeedGapWatchdog {
  private readonly bootId: string;
  private readonly feeds = new Map<string, FeedWatchState>();

  constructor(bootId: string, thresholdsMs: Record<string, number>) {
    this.bootId = bootId;
    for (const [feedId, thresholdMs] of Object.entries(thresholdsMs)) {
      this.feeds.set(feedId, {
        thresholdMs,
        lastRecvMs: null,
        inGap: false,
        gapStartMs: null,
      });
    }
  }

  public registerFeed(feedId: string, thresholdMs: number): void {
    if (!this.feeds.has(feedId)) {
      this.feeds.set(feedId, {
        thresholdMs,
        lastRecvMs: null,
        inGap: false,
        gapStartMs: null,
      });
    }
  }

  /**
   * Records arrival of a tick on `feedId`. If the elapsed interval since the last tick
   * exceeded `thresholdMs` (or closed an active silence gap), emits a resolved DataGapRecord.
   */
  public recordTick(feedId: string, recvTsMs: number): DataGapRecord | null {
    const state = this.feeds.get(feedId);
    if (!state) return null;

    let gapRecord: DataGapRecord | null = null;
    if (state.lastRecvMs !== null) {
      const gapStart = state.inGap && state.gapStartMs !== null ? state.gapStartMs : state.lastRecvMs;
      const elapsed = recvTsMs - gapStart;
      if (elapsed > state.thresholdMs) {
        gapRecord = {
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "data_gap",
          boot_id: this.bootId,
          recv_ts_ms: recvTsMs,
          exchange_ts_ms: null,
          clock_skew_ms: null,
          feed_id: feedId,
          gap_start_ms: gapStart,
          gap_end_ms: recvTsMs,
          gap_duration_ms: elapsed,
          threshold_ms: state.thresholdMs,
          affected_windows_15m: computeAffectedWindowIds(gapStart, recvTsMs, 15),
          affected_windows_1h: computeAffectedWindowIds(gapStart, recvTsMs, 60),
          reason: state.inGap ? "feed_recovered_after_silence" : "inter_tick_gap_exceeded",
          resolved: true,
        };
      }
    }

    state.lastRecvMs = recvTsMs;
    state.inGap = false;
    state.gapStartMs = null;
    return gapRecord;
  }

  /**
   * Checks all feeds for ongoing silence exceeding their threshold.
   * Emits an unresolved DataGapRecord once when a feed transitions into silence.
   */
  public checkSilence(nowMs: number): DataGapRecord[] {
    const gaps: DataGapRecord[] = [];
    for (const [feedId, state] of this.feeds.entries()) {
      if (state.lastRecvMs === null || state.inGap) continue;
      const elapsed = nowMs - state.lastRecvMs;
      if (elapsed > state.thresholdMs) {
        state.inGap = true;
        state.gapStartMs = state.lastRecvMs;
        gaps.push({
          schema_version: ANCLA_FASE1_SCHEMA_VERSION,
          event_type: "data_gap",
          boot_id: this.bootId,
          recv_ts_ms: nowMs,
          exchange_ts_ms: null,
          clock_skew_ms: null,
          feed_id: feedId,
          gap_start_ms: state.lastRecvMs,
          gap_end_ms: nowMs,
          gap_duration_ms: elapsed,
          threshold_ms: state.thresholdMs,
          affected_windows_15m: computeAffectedWindowIds(state.lastRecvMs, nowMs, 15),
          affected_windows_1h: computeAffectedWindowIds(state.lastRecvMs, nowMs, 60),
          reason: "feed_silence_detected",
          resolved: false,
        });
      }
    }
    return gaps;
  }
}

export interface MainProcessMemoryInfo {
  pid: number;
  rssMb: number;
  cmdline: string;
}

/**
 * Reads the main kalshi-bot-v2 server process RSS directly from Linux /proc
 * without spawning shell subprocesses.
 */
export function findMainBotProcessMemory(
  procDir = "/proc",
  excludePid = process.pid
): MainProcessMemoryInfo | null {
  if (!fs.existsSync(procDir)) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(procDir);
  } catch {
    return null;
  }

  let best: MainProcessMemoryInfo | null = null;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === excludePid) continue;

    let cmdline = "";
    try {
      cmdline = fs
        .readFileSync(path.join(procDir, name, "cmdline"), "utf8")
        .replace(/\0/g, " ")
        .trim();
    } catch {
      continue;
    }

    // Match dist/server.js or tsx server.ts (excluding cliRecorder / test runners)
    const isMainBot =
      (/\bdist\/server\.js\b/.test(cmdline) || /\bserver\.ts\b/.test(cmdline)) &&
      !cmdline.includes("cliRecorder") &&
      !cmdline.includes("--test");

    if (!isMainBot) continue;

    let rssMb: number | null = null;
    try {
      const status = fs.readFileSync(path.join(procDir, name, "status"), "utf8");
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (m) {
        rssMb = Number((Number(m[1]) / 1024).toFixed(2));
      }
    } catch {
      continue;
    }

    if (rssMb !== null && (!best || rssMb > best.rssMb)) {
      best = { pid, rssMb, cmdline };
    }
  }
  return best;
}

export interface NumericSeriesStats {
  count: number;
  min: number;
  avg: number;
  max: number;
}

export function computeNumericStats(values: number[]): NumericSeriesStats | null {
  const valid = values.filter((v) => Number.isFinite(v));
  if (valid.length === 0) return null;
  let min = valid[0];
  let max = valid[0];
  let sum = 0;
  for (const v of valid) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  return {
    count: valid.length,
    min: Number(min.toFixed(2)),
    avg: Number((sum / valid.length).toFixed(2)),
    max: Number(max.toFixed(2)),
  };
}

/**
 * Reads actual filesystem free/available space using Node 22 native fs.statfsSync
 * (zero shell subprocesses).
 */
export function sampleDiskSpace(targetDir: string): DiskSpaceSample | null {
  try {
    const resolved = path.resolve(targetDir);
    const probePath = fs.existsSync(resolved) ? resolved : path.dirname(resolved);
    const st = fs.statfsSync(probePath);
    const bsize = Number(st.bsize);
    const totalBytes = Number(st.blocks) * bsize;
    const freeBytes = Number(st.bfree) * bsize;
    const availBytes = Number(st.bavail) * bsize;
    const totalMb = Number((totalBytes / (1024 * 1024)).toFixed(2));
    const freeMb = Number((freeBytes / (1024 * 1024)).toFixed(2));
    const availMb = Number((availBytes / (1024 * 1024)).toFixed(2));
    const usedPct =
      totalMb > 0 ? Number((((totalMb - availMb) / totalMb) * 100).toFixed(2)) : 0;
    return {
      path: probePath,
      total_mb: totalMb,
      free_mb: freeMb,
      avail_mb: availMb,
      used_pct: usedPct,
    };
  } catch {
    return null;
  }
}

export function sampleCombinedMemoryUsage(params: {
  bootId: string;
  maxOldSpaceMb: number;
  renderPlanLimitMb?: number;
  procDir?: string;
  diskDir?: string;
  nowMs?: number;
  ownMemoryUsage?: NodeJS.MemoryUsage;
  ownPid?: number;
}): MemorySampleRecord {
  const nowMs = params.nowMs ?? Date.now();
  const renderPlanLimitMb = params.renderPlanLimitMb ?? 512;
  const ownPid = params.ownPid ?? process.pid;
  const mem = params.ownMemoryUsage ?? process.memoryUsage();

  const recorderRssMb = Number((mem.rss / (1024 * 1024)).toFixed(2));
  const recorderHeapUsedMb = Number((mem.heapUsed / (1024 * 1024)).toFixed(2));
  const recorderHeapTotalMb = Number((mem.heapTotal / (1024 * 1024)).toFixed(2));
  const recorderExternalMb = Number((mem.external / (1024 * 1024)).toFixed(2));

  const mainInfo = findMainBotProcessMemory(params.procDir ?? "/proc", ownPid);
  const mainRssMb = mainInfo ? mainInfo.rssMb : null;
  const combinedRssMb = Number((recorderRssMb + (mainRssMb ?? 0)).toFixed(2));
  const headroomMb = Number((renderPlanLimitMb - combinedRssMb).toFixed(2));
  const combinedPct = Number(((combinedRssMb / renderPlanLimitMb) * 100).toFixed(1));

  let memoryStatus: "OK" | "WARN" | "CRITICAL" = "OK";
  if (combinedPct >= 88 || headroomMb <= 60) {
    memoryStatus = "CRITICAL";
  } else if (combinedPct >= 75 || headroomMb <= 128) {
    memoryStatus = "WARN";
  }

  const disk = params.diskDir ? sampleDiskSpace(params.diskDir) : null;

  return {
    schema_version: ANCLA_FASE1_SCHEMA_VERSION,
    event_type: "memory_sample",
    boot_id: params.bootId,
    recv_ts_ms: nowMs,
    exchange_ts_ms: null,
    clock_skew_ms: null,
    recorder_pid: ownPid,
    recorder_rss_mb: recorderRssMb,
    recorder_heap_used_mb: recorderHeapUsedMb,
    recorder_heap_total_mb: recorderHeapTotalMb,
    recorder_external_mb: recorderExternalMb,
    max_old_space_mb: params.maxOldSpaceMb,
    main_process_pid: mainInfo ? mainInfo.pid : null,
    main_process_rss_mb: mainRssMb,
    combined_rss_mb: combinedRssMb,
    render_plan_limit_mb: renderPlanLimitMb,
    headroom_mb: headroomMb,
    combined_pct_of_limit: combinedPct,
    memory_status: memoryStatus,
    ...(disk ? { disk_avail_mb: disk.avail_mb, disk_total_mb: disk.total_mb } : {}),
  };
}
