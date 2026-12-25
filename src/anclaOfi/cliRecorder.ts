/**
 * Standalone CLI entrypoint for Ancla-OFI + Escalera — Fase 1 Data Recorder.
 *
 * Designed to run in a separate Node.js process with an explicit heap cap suited
 * to Render Starter (512 MB):
 *   node --max-old-space-size=64 --max-semi-space-size=4 dist/src/anclaOfi/cliRecorder.js
 *
 * Supported CLI flags:
 *   --data-dir=<path>          Output directory for daily NDJSON streams (default: data/ancla-ofi-fase1)
 *   --duration-sec=<seconds>   Optional bounded run duration for validation/smoke tests
 *   --max-old-space-mb=<mb>    Reported heap cap for RAM monitoring (default: 64)
 *   --plan-limit-mb=<mb>       Render plan RAM ceiling in MB (default: 512)
 */

import { readJournalSummary } from "./diskJournal.js";
import { AnclaFase1Recorder } from "./recorderRunner.js";

function parseArgs(argv: string[]): {
  dataDir?: string;
  durationSec?: number;
  maxOldSpaceMb?: number;
  planLimitMb?: number;
} {
  const out: {
    dataDir?: string;
    durationSec?: number;
    maxOldSpaceMb?: number;
    planLimitMb?: number;
  } = {};

  for (const arg of argv) {
    if (arg.startsWith("--data-dir=")) {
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
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const recorder = new AnclaFase1Recorder({
    ...(args.dataDir ? { dataDir: args.dataDir } : {}),
    ...(args.maxOldSpaceMb ? { maxOldSpaceMb: args.maxOldSpaceMb } : {}),
    ...(args.planLimitMb ? { renderPlanLimitMb: args.planLimitMb } : {}),
  });

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await recorder.stop(reason);
    const summary = readJournalSummary(recorder.journal.dataDir);
    const mem = recorder.getMemorySummary();
    console.log(
      JSON.stringify(
        {
          status: "stopped_clean",
          reason,
          boot_id: recorder.bootId,
          index_mode: recorder.getIndexMode(),
          memory: {
            last_sample: mem.lastSample,
            peak_recorder_rss_mb: mem.peakRecorderRssMb,
            peak_combined_rss_mb: mem.peakCombinedRssMb,
          },
          journal: {
            data_dir: summary.data_dir,
            total_records: summary.total_records,
            total_bytes: summary.total_bytes,
            streams: Object.fromEntries(
              Object.entries(summary.streams).map(([k, v]) => [
                k,
                {
                  records: v.records,
                  bytes: v.bytes,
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
    `[Ancla-OFI Fase 1] Recorder started | pid=${process.pid} | boot_id=${recorder.bootId} | mode=${recorder.getIndexMode().index_mode} | data_dir=${recorder.journal.dataDir}`
  );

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
