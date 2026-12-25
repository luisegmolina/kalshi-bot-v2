/**
 * Streaming daily-partitioned NDJSON disk journal for Ancla-OFI Fase 1.
 * Keeps memory footprint minimal (no in-memory event accumulation) and tracks
 * clean vs unclean shutdowns via recorder-state.json so every restart/downtime
 * is faithfully recorded.
 */

import fs from "fs";
import path from "path";
import {
  ANCLA_FASE1_SCHEMA_VERSION,
  type AnyRecordedEvent,
  type IndexMode,
  type JournalSummary,
  type RecorderStateFile,
  type RecorderStreamName,
  type StreamSummary,
} from "./recorderTypes.js";

export interface UncleanRestartInfo {
  previousBootId: string;
  previousPid: number;
  previousStartedAtMs: number;
  previousLastHeartbeatMs: number;
  downtimeMs: number;
}

function utcDateFolder(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export class DiskJournal {
  public readonly dataDir: string;
  public readonly statePath: string;
  private readonly bootId: string;
  private totalEventsWritten = 0;
  private readonly countsByStream = new Map<RecorderStreamName, number>();
  private readonly bytesByStream = new Map<RecorderStreamName, number>();
  private opened = false;
  private startedAtMs = 0;
  private lastIndexMode: IndexMode = "SOLO_RECOLECCION";

  constructor(dataDir: string, bootId: string) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, "recorder-state.json");
    this.bootId = bootId;
  }

  /**
   * Initializes directory structure and inspects previous state file for unclean crash/restart.
   */
  public open(nowMs = Date.now(), indexMode: IndexMode = "SOLO_RECOLECCION"): UncleanRestartInfo | null {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.startedAtMs = nowMs;
    this.lastIndexMode = indexMode;

    let unclean: UncleanRestartInfo | null = null;
    if (fs.existsSync(this.statePath)) {
      try {
        const raw = fs.readFileSync(this.statePath, "utf8");
        const prev = JSON.parse(raw) as Partial<RecorderStateFile>;
        if (prev && prev.status === "running" && typeof prev.last_heartbeat_ms === "number") {
          unclean = {
            previousBootId: String(prev.last_boot_id || "unknown"),
            previousPid: Number(prev.pid || 0),
            previousStartedAtMs: Number(prev.started_at_ms || prev.last_heartbeat_ms),
            previousLastHeartbeatMs: prev.last_heartbeat_ms,
            downtimeMs: Math.max(0, nowMs - prev.last_heartbeat_ms),
          };
        }
      } catch {
        // Corrupted prior state file is itself evidence of an unclean stop
        unclean = {
          previousBootId: "corrupted_state_file",
          previousPid: 0,
          previousStartedAtMs: nowMs,
          previousLastHeartbeatMs: nowMs,
          downtimeMs: 0,
        };
      }
    }

    this.opened = true;
    this.writeState("running", nowMs, null);
    return unclean;
  }

  public append(event: AnyRecordedEvent): number {
    if (!this.opened) {
      this.open(event.recv_ts_ms);
    }
    const dayDir = path.join(this.dataDir, utcDateFolder(event.recv_ts_ms));
    fs.mkdirSync(dayDir, { recursive: true });
    const filePath = path.join(dayDir, `${event.event_type}.ndjson`);
    const line = `${JSON.stringify(event)}\n`;
    const byteLen = Buffer.byteLength(line, "utf8");
    fs.appendFileSync(filePath, line, "utf8");

    this.totalEventsWritten += 1;
    this.countsByStream.set(
      event.event_type,
      (this.countsByStream.get(event.event_type) ?? 0) + 1
    );
    this.bytesByStream.set(
      event.event_type,
      (this.bytesByStream.get(event.event_type) ?? 0) + byteLen
    );
    return byteLen;
  }

  public heartbeat(nowMs = Date.now(), indexMode?: IndexMode): void {
    if (indexMode) this.lastIndexMode = indexMode;
    this.writeState("running", nowMs, null);
  }

  public closeClean(nowMs = Date.now(), indexMode?: IndexMode): void {
    if (indexMode) this.lastIndexMode = indexMode;
    this.writeState("stopped_clean", nowMs, nowMs);
  }

  public getStats(): {
    totalEventsWritten: number;
    countsByStream: Record<string, number>;
    bytesByStream: Record<string, number>;
  } {
    const counts: Record<string, number> = {};
    const bytes: Record<string, number> = {};
    for (const [k, v] of this.countsByStream.entries()) counts[k] = v;
    for (const [k, v] of this.bytesByStream.entries()) bytes[k] = v;
    return {
      totalEventsWritten: this.totalEventsWritten,
      countsByStream: counts,
      bytesByStream: bytes,
    };
  }

  private writeState(
    status: "running" | "stopped_clean",
    nowMs: number,
    stoppedAtMs: number | null
  ): void {
    const state: RecorderStateFile = {
      schema_version: ANCLA_FASE1_SCHEMA_VERSION,
      last_boot_id: this.bootId,
      pid: process.pid,
      status,
      started_at_ms: this.startedAtMs || nowMs,
      last_heartbeat_ms: nowMs,
      stopped_at_ms: stoppedAtMs,
      total_events_written: this.totalEventsWritten,
      index_mode: this.lastIndexMode,
    };
    const tmpPath = `${this.statePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmpPath, this.statePath);
  }
}

/**
 * Reads recorded NDJSON files from disk to produce an exact audit summary and sample records.
 */
export function readJournalSummary(dataDir: string): JournalSummary {
  const resolved = path.resolve(dataDir);
  const streams: Record<string, StreamSummary> = {};
  let totalRecords = 0;
  let totalBytes = 0;
  let state: RecorderStateFile | null = null;

  const statePath = path.join(resolved, "recorder-state.json");
  if (fs.existsSync(statePath)) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, "utf8")) as RecorderStateFile;
    } catch {
      state = null;
    }
  }

  if (!fs.existsSync(resolved)) {
    return { data_dir: resolved, total_records: 0, total_bytes: 0, streams, state };
  }

  const entries = fs.readdirSync(resolved, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
    const dayDir = path.join(resolved, entry.name);
    const files = fs.readdirSync(dayDir).filter((f) => f.endsWith(".ndjson")).sort();
    for (const fileName of files) {
      const streamName = fileName.replace(/\.ndjson$/, "") as RecorderStreamName;
      const fullPath = path.join(dayDir, fileName);
      const stat = fs.statSync(fullPath);
      const raw = fs.readFileSync(fullPath, "utf8");
      const lines = raw.split("\n").filter((l) => l.trim().length > 0);

      let summary = streams[streamName];
      if (!summary) {
        summary = {
          stream: streamName,
          files: [],
          records: 0,
          bytes: 0,
          first_recv_ts_ms: null,
          last_recv_ts_ms: null,
          sample_record: null,
        };
        streams[streamName] = summary;
      }

      summary.files.push(path.join(entry.name, fileName));
      summary.records += lines.length;
      summary.bytes += stat.size;
      totalRecords += lines.length;
      totalBytes += stat.size;

      for (let i = 0; i < lines.length; i++) {
        try {
          const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
          const ts = typeof parsed.recv_ts_ms === "number" ? parsed.recv_ts_ms : null;
          if (ts !== null) {
            if (summary.first_recv_ts_ms === null || ts < summary.first_recv_ts_ms) {
              summary.first_recv_ts_ms = ts;
            }
            if (summary.last_recv_ts_ms === null || ts > summary.last_recv_ts_ms) {
              summary.last_recv_ts_ms = ts;
            }
          }
          if (!summary.sample_record) {
            summary.sample_record = parsed;
          }
        } catch {
          // Skip malformed line if any
        }
      }
    }
  }

  return {
    data_dir: resolved,
    total_records: totalRecords,
    total_bytes: totalBytes,
    streams,
    state,
  };
}
