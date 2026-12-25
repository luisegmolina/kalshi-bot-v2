/**
 * Standalone CLI entrypoint for Ancla-OFI + Escalera — Fase 1 Data Recorder.
 *
 * Run in an isolated Node.js process with explicit heap cap suited to Render Starter (512 MB):
 *   node --max-old-space-size=64 --max-semi-space-size=4 dist/src/anclaOfi/cliRecorder.js
 *
 * Supported CLI flags:
 *   --data-dir=<path>          Output directory for daily NDJSON/GZIP streams
 *   --duration-sec=<seconds>   Optional bounded run duration for validation tests
 *   --max-old-space-mb=<mb>    Reported heap cap for RAM monitoring (default: 64)
 *   --plan-limit-mb=<mb>       Render plan RAM ceiling in MB (default: 512)
 *   --spot-trade-mode=<mode>   "bucket_1s" (default, Render 1GB friendly) or "raw"
 *   --probe-brti-only          Runs a 6-second read-only Kalshi WS BRTI entitlement probe & exits
 */

import { readJournalSummary } from "./diskJournal.js";
import { KalshiBrtiWsClient } from "./kalshiWsBrti.js";
import { AnclaFase1Recorder } from "./recorderRunner.js";

function parseArgs(argv: string[]): {
  dataDir?: string;
  durationSec?: number;
  maxOldSpaceMb?: number;
  planLimitMb?: number;
  spotTradeMode?: "bucket_1s" | "raw";
  probeBrtiOnly: boolean;
} {
  const out: {
    dataDir?: string;
    durationSec?: number;
    maxOldSpaceMb?: number;
    planLimitMb?: number;
    spotTradeMode?: "bucket_1s" | "raw";
    probeBrtiOnly: boolean;
  } = { probeBrtiOnly: false };

  for (const arg of argv) {
    if (arg === "--probe-brti-only") {
      out.probeBrtiOnly = true;
    } else if (arg.startsWith("--data-dir=")) {
      out.dataDir = arg.slice("--data-dir=".length).trim();
    } else if (arg.startsWith("--duration-sec=")) {
      const n = Number(arg.slice("--duration-sec=".length));
      if (Number.isFinite(n) && n > 0) out.durationSec = n;
    } else if (arg.startsWith("--max-old-space-mb=")) {
      const n = Number(arg.slice("--max-old-space-mb=".length));
      if (Number.isFinite(n) && n > 0) out.maxOldSpaceMb = n;
    } else if (arg.startsWith("--plan-limit-mb=")) {
      const n = Number(arg.slice("--plan-limit-mb=".length));
      if (Number.isFinite(n) && n > 0) out.planLimitMb = n;
    } else if (arg.startsWith("--spot-trade-mode=")) {
      const v = arg.slice("--spot-trade-mode=".length).trim();
      if (v === "bucket_1s" || v === "raw") out.spotTradeMode = v;
    }
  }
  return out;
}

async function runBrtiProbeOnly(): Promise<void> {
  let firstTick: unknown = null;
  const client = new KalshiBrtiWsClient({
    onTick: (tick) => {
      if (!firstTick) firstTick = tick;
    },
    onStatusChange: () => {
      // Collected in client.status
    },
  });
  client.start(undefined, true);
  await new Promise((r) => setTimeout(r, 6_000));
  client.stop();
  console.log(
    JSON.stringify(
      {
        probe: "kalshi_ws_cfbenchmarks_value_readonly",
        status: client.status,
        first_tick: firstTick,
      },
      null,
      2
    )
  );
  process.exit(0);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.probeBrtiOnly) {
    await runBrtiProbeOnly();
    return;
  }

  const recorder = new AnclaFase1Recorder({
    ...(args.dataDir ? { dataDir: args.dataDir } : {}),
    ...(args.maxOldSpaceMb ? { maxOldSpaceMb: args.maxOldSpaceMb } : {}),
    ...(args.planLimitMb ? { renderPlanLimitMb: args.planLimitMb } : {}),
    ...(args.spotTradeMode ? { coinbaseSpotTradeMode: args.spotTradeMode } : {}),
  });

  let progressTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }

    const elapsedSec = Math.max(1, recorder.getElapsedSec());
    await recorder.stop(reason);

    const summary = readJournalSummary(recorder.journal.dataDir);
    const mem = recorder.getMemorySummary();
    const scaleToDay = 86_400 / elapsedSec;
    const projectedRawMbPerDay = Number(
      ((summary.total_raw_bytes * scaleToDay) / (1024 * 1024)).toFixed(2)
    );
    const projectedDiskMbPerDay = Number(
      ((summary.total_bytes * scaleToDay) / (1024 * 1024)).toFixed(2)
    );
    const projectedDiskGb28d = Number(
      ((projectedDiskMbPerDay * 28) / 1024).toFixed(3)
    );

    console.log(
      JSON.stringify(
        {
          status: "stopped_clean",
          reason,
          elapsed_sec: elapsedSec,
          boot_id: recorder.bootId,
          index_mode: recorder.getIndexMode(),
          brti_ws_probe: recorder.getBrtiProbeStatus(),
          memory: {
            sample_count: mem.sampleCount,
            render_plan_limit_mb: mem.renderPlanLimitMb,
            recorder_rss_mb: mem.recorderRssMb,
            recorder_heap_used_mb: mem.recorderHeapUsedMb,
            main_process_rss_mb: mem.mainProcessRssMb,
            combined_rss_mb: mem.combinedRssMb,
            peak_recorder_rss_mb: mem.peakRecorderRssMb,
            peak_combined_rss_mb: mem.peakCombinedRssMb,
            min_headroom_mb: mem.minHeadroomMb,
            last_sample: mem.lastSample,
          },
          disk: {
            data_dir: summary.data_dir,
            total_records: summary.total_records,
            skipped_unchanged_ticks: recorder.getSkippedUnchangedCount(),
            raw_coinbase_spot_trades_ingested:
              recorder.getRawCoinbaseSpotTradesIngested(),
            raw_uncompressed_bytes: summary.total_raw_bytes,
            compressed_disk_bytes: summary.total_bytes,
            compression_ratio: summary.compression_ratio,
            projected_raw_mb_per_day: projectedRawMbPerDay,
            projected_disk_mb_per_day: projectedDiskMbPerDay,
            projected_disk_gb_28d: projectedDiskGb28d,
            filesystem: mem.diskSpace,
            streams: Object.fromEntries(
              Object.entries(summary.streams).map(([k, v]) => [
                k,
                {
                  records: v.records,
                  gzip_files: v.gzip_files,
                  raw_bytes: v.raw_bytes,
                  disk_bytes: v.bytes,
                  first_recv_ts_ms: v.first_recv_ts_ms,
                  last_recv_ts_ms: v.last_recv_ts_ms,
                },
              ])
            ),
          },
        },
        null,
        2
      )
    );
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await recorder.start();
  console.log(
    `[Ancla-OFI Fase 1] Recorder started | pid=${process.pid} | boot_id=${recorder.bootId} | mode=${recorder.getIndexMode().index_mode} | spot_trades=${recorder.config.coinbaseSpotTradeMode} | data_dir=${recorder.journal.dataDir}`
  );

  // Minute-by-minute compact telemetry on stderr so long runs show live progress
  progressTimer = setInterval(() => {
    const mem = recorder.getMemorySummary();
    const st = recorder.journal.getStats();
    console.error(
      `[Ancla-OFI Fase 1] t=${recorder.getElapsedSec()}s | mode=${recorder.getIndexMode().index_mode} | events=${st.totalEventsWritten} | skipped=${recorder.getSkippedUnchangedCount()} | rec_rss=${mem.lastSample?.recorder_rss_mb ?? "?"}MB (peak ${mem.peakRecorderRssMb}MB) | comb_rss=${mem.lastSample?.combined_rss_mb ?? "?"}MB (peak ${mem.peakCombinedRssMb}MB)`
    );
  }, 60_000);

  if (args.durationSec) {
    setTimeout(() => {
      void shutdown(`duration_elapsed_${args.durationSec}s`);
    }, args.durationSec * 1000);
  }
}

void main().catch((err) => {
  console.error("[Ancla-OFI Fase 1] Fatal error:", err);
  process.exit(1);
});
