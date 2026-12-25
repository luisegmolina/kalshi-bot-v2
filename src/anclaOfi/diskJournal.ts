/**
 * Streaming daily-partitioned NDJSON disk journal with automatic GZIP rotation
 * for Ancla-OFI Fase 1.
 *
 * - Rotates active `.ndjson` files into `.ndjson.gz` whenever a file exceeds
 *   `rotateMaxBytes` (default 256 KB raw) or `rotateMaxAgeMs` (default 10 min),
 *   and compresses remaining open `.ndjson` files on clean shutdown so disk
 *   footprint stays tiny (~10x smaller) without inflating RAM.
 * - Tracks clean vs unclean shutdowns via atomic `recorder-state.json`.
 */

import fs from "fs";
import path from "path";
import zlib from "zlib";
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

export interface DiskJournalOptions {
  /** Rotate & gzip active stream file once it reaches this raw size in bytes (default 256 KB). */
  rotateMaxBytes?: number;
  /** Rotate & gzip active stream file once it is older than this age in ms (default 10 min). */
  rotateMaxAgeMs?: number;
  /** Compress remaining active `.ndjson` files on clean close (default true). */
  compressOnClose?: boolean;
  /** Gzip compression level 1..9 (default 6 — optimal speed/size tradeoff on Render CPU). */
  gzipLevel?: number;
}

export interface RotationResult {
  stream: RecorderStreamName;
  gzPath: string;
  rawBytes: number;
  gzBytes: number;
}

function utcDateFolder(tsMs: number): string {
  const d = new Date(tsMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function utcTimeTag(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const ms = String(d.getUTCMilliseconds()).padStart(3, "0");
  return `${hh}${mm}${ss}_${ms}`;
}

interface ActiveFileMeta {
  filePath: string;
  dayFolder: string;
  openedAtMs: number;
  bytesWritten: number;
}

export class DiskJournal {
  public readonly dataDir: string;
  public readonly statePath: string;
  private readonly bootId: string;
  private readonly rotateMaxBytes: number;
  private readonly rotateMaxAgeMs: number;
  private readonly compressOnClose: boolean;
  private readonly gzipLevel: number;

  private totalEventsWritten = 0;
  private totalRawBytesWritten = 0;
  private totalRotations = 0;
  private readonly countsByStream = new Map<RecorderStreamName, number>();
  private readonly bytesByStream = new Map<RecorderStreamName, number>();
  private readonly activeFiles = new Map<RecorderStreamName, ActiveFileMeta>();
  private opened = false;
  private startedAtMs = 0;
  private lastIndexMode: IndexMode = "SOLO_RECOLECCION";

  constructor(
    dataDir: string,
    bootId: string,
    options: DiskJournalOptions = {}
  ) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, "recorder-state.json");
    this.bootId = bootId;
    this.rotateMaxBytes = options.rotateMaxBytes ?? 256 * 1024;
    this.rotateMaxAgeMs = options.rotateMaxAgeMs ?? 10 * 60_000;
    this.compressOnClose = options.compressOnClose ?? true;
    this.gzipLevel = options.gzipLevel ?? 6;
  }

  public open(
    nowMs = Date.now(),
    indexMode: IndexMode = "SOLO_RECOLECCION"
  ): UncleanRestartInfo | null {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.startedAtMs = nowMs;
    this.lastIndexMode = indexMode;

    let unclean: UncleanRestartInfo | null = null;
    if (fs.existsSync(this.statePath)) {
      try {
        const raw = fs.readFileSync(this.statePath, "utf8");
        const prev = JSON.parse(raw) as Partial<RecorderStateFile>;
        if (
          prev &&
          prev.status === "running" &&
          typeof prev.last_heartbeat_ms === "number"
        ) {
          unclean = {
            previousBootId: String(prev.last_boot_id || "unknown"),
            previousPid: Number(prev.pid || 0),
            previousStartedAtMs: Number(
              prev.started_at_ms || prev.last_heartbeat_ms
            ),
            previousLastHeartbeatMs: prev.last_heartbeat_ms,
            downtimeMs: Math.max(0, nowMs - prev.last_heartbeat_ms),
          };
        }
      } catch {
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
    const dayFolder = utcDateFolder(event.recv_ts_ms);
    const dayDir = path.join(this.dataDir, dayFolder);
    fs.mkdirSync(dayDir, { recursive: true });

    const existing = this.activeFiles.get(event.event_type);
    // If UTC day rolled over, rotate the previous day's active file first
    if (existing && existing.dayFolder !== dayFolder) {
      this.rotateStreamFile(event.event_type, event.recv_ts_ms);
    }

    const filePath = path.join(dayDir, `${event.event_type}.ndjson`);
    const line = `${JSON.stringify(event)}\n`;
    const byteLen = Buffer.byteLength(line, "utf8");
    fs.appendFileSync(filePath, line, "utf8");

    let meta = this.activeFiles.get(event.event_type);
    if (!meta || meta.filePath !== filePath) {
      const currentSize = fs.existsSync(filePath) ? fs.statSync(filePath).size : byteLen;
      meta = {
        filePath,
        dayFolder,
        openedAtMs: event.recv_ts_ms,
        bytesWritten: currentSize,
      };
      this.activeFiles.set(event.event_type, meta);
    } else {
      meta.bytesWritten += byteLen;
    }

    this.totalEventsWritten += 1;
    this.totalRawBytesWritten += byteLen;
    this.countsByStream.set(
      event.event_type,
      (this.countsByStream.get(event.event_type) ?? 0) + 1
    );
    this.bytesByStream.set(
      event.event_type,
      (this.bytesByStream.get(event.event_type) ?? 0) + byteLen
    );

    if (
      this.rotateMaxBytes > 0 &&
      meta.bytesWritten >= this.rotateMaxBytes
    ) {
      this.rotateStreamFile(event.event_type, event.recv_ts_ms);
    }

    return byteLen;
  }

  /**
   * Checks all active `.ndjson` files and rotates+gzips any that exceed `rotateMaxAgeMs`.
   */
  public rotateAgedFiles(nowMs = Date.now()): RotationResult[] {
    if (this.rotateMaxAgeMs <= 0) return [];
    const rotated: RotationResult[] = [];
    for (const [stream, meta] of [...this.activeFiles.entries()]) {
      if (meta.bytesWritten > 0 && nowMs - meta.openedAtMs >= this.rotateMaxAgeMs) {
        const res = this.rotateStreamFile(stream, nowMs);
        if (res) rotated.push(res);
      }
    }
    return rotated;
  }

  /**
   * Compresses all currently open `.ndjson` files into `.ndjson.gz`.
   */
  public rotateAllActive(nowMs = Date.now()): RotationResult[] {
    const rotated: RotationResult[] = [];
    for (const stream of [...this.activeFiles.keys()]) {
      const res = this.rotateStreamFile(stream, nowMs);
      if (res) rotated.push(res);
    }
    return rotated;
  }

  public rotateStreamFile(
    stream: RecorderStreamName,
    nowMs = Date.now()
  ): RotationResult | null {
    const meta = this.activeFiles.get(stream);
    if (!meta || !fs.existsSync(meta.filePath)) {
      this.activeFiles.delete(stream);
      return null;
    }

    const rawBuf = fs.readFileSync(meta.filePath);
    if (rawBuf.length === 0) {
      this.activeFiles.delete(stream);
      return null;
    }

    const dir = path.dirname(meta.filePath);
    let gzName = `${stream}.${utcTimeTag(nowMs)}.ndjson.gz`;
    let gzPath = path.join(dir, gzName);
    let suffix = 1;
    while (fs.existsSync(gzPath)) {
      gzName = `${stream}.${utcTimeTag(nowMs)}_${suffix}.ndjson.gz`;
      gzPath = path.join(dir, gzName);
      suffix += 1;
    }

    const gzBuf = zlib.gzipSync(rawBuf, { level: this.gzipLevel });
    const tmpGzPath = `${gzPath}.tmp`;
    fs.writeFileSync(tmpGzPath, gzBuf);
    fs.renameSync(tmpGzPath, gzPath);
    fs.unlinkSync(meta.filePath);

    this.activeFiles.delete(stream);
    this.totalRotations += 1;

    return {
      stream,
      gzPath,
      rawBytes: rawBuf.length,
      gzBytes: gzBuf.length,
    };
  }

  public heartbeat(nowMs = Date.now(), indexMode?: IndexMode): void {
    if (indexMode) this.lastIndexMode = indexMode;
    this.writeState("running", nowMs, null);
  }

  public closeClean(nowMs = Date.now(), indexMode?: IndexMode): RotationResult[] {
    if (indexMode) this.lastIndexMode = indexMode;
    const rotated = this.compressOnClose ? this.rotateAllActive(nowMs) : [];
    this.writeState("stopped_clean", nowMs, nowMs);
    return rotated;
  }

  public getStats(): {
    totalEventsWritten: number;
    totalRawBytesWritten: number;
    totalRotations: number;
    countsByStream: Record<string, number>;
    bytesByStream: Record<string, number>;
  } {
    const counts: Record<string, number> = {};
    const bytes: Record<string, number> = {};
    for (const [k, v] of this.countsByStream.entries()) counts[k] = v;
    for (const [k, v] of this.bytesByStream.entries()) bytes[k] = v;
    return {
      totalEventsWritten: this.totalEventsWritten,
      totalRawBytesWritten: this.totalRawBytesWritten,
      totalRotations: this.totalRotations,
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
 * Extracts stream name from either `<stream>.ndjson` or `<stream>.<tag>.ndjson.gz`.
 */
function parseStreamNameFromFile(fileName: string): RecorderStreamName | null {
  if (fileName.endsWith(".ndjson")) {
    return fileName.slice(0, -".ndjson".length) as RecorderStreamName;
  }
  if (fileName.endsWith(".ndjson.gz")) {
    const stem = fileName.slice(0, -".ndjson.gz".length);
    const dotIdx = stem.indexOf(".");
    return (dotIdx >= 0 ? stem.slice(0, dotIdx) : stem) as RecorderStreamName;
  }
  return null;
}

/**
 * Reads both active `.ndjson` and rotated `.ndjson.gz` files from disk to produce
 * an exact audit summary, compression ratio, and sample records.
 */
export function readJournalSummary(dataDir: string): JournalSummary {
  const resolved = path.resolve(dataDir);
  const streams: Record<string, StreamSummary> = {};
  let totalRecords = 0;
  let totalBytes = 0;
  let totalRawBytes = 0;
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
    return {
      data_dir: resolved,
      total_records: 0,
      total_bytes: 0,
      total_raw_bytes: 0,
      compression_ratio: 1,
      streams,
      state,
    };
  }

  const entries = fs.readdirSync(resolved, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
    const dayDir = path.join(resolved, entry.name);
    const files = fs
      .readdirSync(dayDir)
      .filter((f) => f.endsWith(".ndjson") || f.endsWith(".ndjson.gz"))
      .sort();

    for (const fileName of files) {
      const streamName = parseStreamNameFromFile(fileName);
      if (!streamName) continue;

      const fullPath = path.join(dayDir, fileName);
      const stat = fs.statSync(fullPath);
      const isGz = fileName.endsWith(".ndjson.gz");
      const rawBuf = isGz
        ? zlib.gunzipSync(fs.readFileSync(fullPath))
        : fs.readFileSync(fullPath);
      const rawText = rawBuf.toString("utf8");
      const lines = rawText.split("\n").filter((l) => l.trim().length > 0);

      let summary = streams[streamName];
      if (!summary) {
        summary = {
          stream: streamName,
          files: [],
          gzip_files: 0,
          records: 0,
          bytes: 0,
          raw_bytes: 0,
          first_recv_ts_ms: null,
          last_recv_ts_ms: null,
          sample_record: null,
        };
        streams[streamName] = summary;
      }

      summary.files.push(path.join(entry.name, fileName));
      if (isGz) summary.gzip_files += 1;
      summary.records += lines.length;
      summary.bytes += stat.size;
      summary.raw_bytes += rawBuf.length;
      totalRecords += lines.length;
      totalBytes += stat.size;
      totalRawBytes += rawBuf.length;

      for (let i = 0; i < lines.length; i++) {
        try {
          const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
          const ts =
            typeof parsed.recv_ts_ms === "number" ? parsed.recv_ts_ms : null;
          if (ts !== null) {
            if (
              summary.first_recv_ts_ms === null ||
              ts < summary.first_recv_ts_ms
            ) {
              summary.first_recv_ts_ms = ts;
            }
            if (
              summary.last_recv_ts_ms === null ||
              ts > summary.last_recv_ts_ms
            ) {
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

  const compressionRatio =
    totalBytes > 0 ? Number((totalRawBytes / totalBytes).toFixed(2)) : 1;

  return {
    data_dir: resolved,
    total_records: totalRecords,
    total_bytes: totalBytes,
    total_raw_bytes: totalRawBytes,
    compression_ratio: compressionRatio,
    streams,
    state,
  };
}
