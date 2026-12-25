/**
 * Standalone CLI entrypoint for Ancla-OFI + Escalera — Fase 2 (PAPER/SHADOW ONLY).
 *
 * Runs strictly in an isolated Node.js process without modifying the existing live bot:
 *   node --max-old-space-size=80 --max-semi-space-size=4 dist/src/anclaOfi/cliFase2.js
 *
 * Flags:
 *   --data-dir=<path>          Output directory (default: ANCLA_DATA_DIR or /var/data/ancla-ofi-fase2 if /var/data exists, else data/ancla-ofi-fase2)
 *   --duration-sec=<seconds>   Optional bounded duration for validation smoke runs
 *   --min-free-disk-mb=<mb>    Safe disk guard stop threshold in MB (default: 120)
 *   --plan-limit-mb=<mb>       Render RAM plan ceiling in MB (default: 512)
 *   --bankroll-usd=<usd>       Virtual PAPER bankroll in USD (default: 500)
 *   --report-only              Prints the latest saved Day-10 / Day-28 JSON report & exits
 */

import fs from "fs";
import path from "path";
import { readJournalSummary } from "./diskJournal.js";
import { AnclaFase2PaperEngine } from "./fase2Runner.js";

function resolveDefaultDataDir(): string {
  if (process.env.ANCLA_DATA_DIR) return process.env.ANCLA_DATA_DIR;
  const renderDisk = (process.env.RENDER_DISK_PATH || "").trim();
  if (renderDisk && fs.existsSync(renderDisk)) {
    return path.join(renderDisk, "ancla-ofi-fase2");
  }
  if (fs.existsSync("/var/data")) {
    return "/var/data/ancla-ofi-fase2";
  }
  return "data/ancla-ofi-fase2";
}

function parseArgs(argv: string[]): {
  dataDir: string;
  durationSec?: number;
  minFreeDiskMb?: number;
  planLimitMb?: number;
  bankrollUsd?: number;
  reportOnly: boolean;
} {
  const out: {
    dataDir: string;
    durationSec?: number;
    minFreeDiskMb?: number;
    planLimitMb?: number;
    bankrollUsd?: number;
    reportOnly: boolean;
  } = {
    dataDir: resolveDefaultDataDir(),
    reportOnly: false,
  };

  for (const arg of argv) {
    if (arg === "--report-only") {
      out.reportOnly = true;
    } else if (arg.startsWith("--data-dir=")) {
      out.dataDir = arg.slice("--data-dir=".length).trim();
    } else if (arg.startsWith("--duration-sec=")) {
      const n = Number(arg.slice("--duration-sec=".length));
      if (Number.isFinite(n) && n > 0) out.durationSec = n;
    } else if (arg.startsWith("--min-free-disk-mb=")) {
      const n = Number(arg.slice("--min-free-disk-mb=".length));
      if (Number.isFinite(n) && n > 0) out.minFreeDiskMb = n;
    } else if (arg.startsWith("--plan-limit-mb=")) {
      const n = Number(arg.slice("--plan-limit-mb=".length));
      if (Number.isFinite(n) && n > 0) out.planLimitMb = n;
    } else if (arg.startsWith("--bankroll-usd=")) {
      const n = Number(arg.slice("--bankroll-usd=".length));
      if (Number.isFinite(n) && n > 0) out.bankrollUsd = n;
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.reportOnly) {
    const reportPath = path.join(path.resolve(args.dataDir), "ancla-fase2-report.json");
    if (!fs.existsSync(reportPath)) {
      console.error(`[Ancla-OFI Fase 2] No report found at ${reportPath}`);
      process.exit(1);
    }
    console.log(fs.readFileSync(reportPath, "utf8"));
    process.exit(0);
  }

  let shuttingDown = false;
  let progressTimer: NodeJS.Timeout | null = null;
  let engine: AnclaFase2PaperEngine;

  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }

    const report = await engine.stop(reason);
    const mem = engine.recorder.getMemorySummary();
    const journal = readJournalSummary(engine.recorder.journal.dataDir);
    const ofi = engine.getOfiSnapshots();
    const diskGuard = engine.recorder.getDiskGuardState();

    console.log(
      JSON.stringify(
        {
          status: "stopped_clean",
          mode: "PAPER_SHADOW_ONLY",
          reason,
          elapsed_sec: engine.recorder.getElapsedSec(),
          boot_id: engine.recorder.bootId,
          brti_ws_probe: engine.recorder.getBrtiProbeStatus(),
          disk_guard: diskGuard,
          ofi_bbo: ofi,
          memory: {
            sample_count: mem.sampleCount,
            recorder_rss_mb: mem.recorderRssMb,
            recorder_heap_used_mb: mem.recorderHeapUsedMb,
            main_process_rss_mb: mem.mainProcessRssMb,
            combined_rss_mb: mem.combinedRssMb,
            min_headroom_mb: mem.minHeadroomMb,
            disk_space: mem.diskSpace,
          },
          journal: {
            total_records: journal.total_records,
            raw_bytes: journal.total_raw_bytes,
            compressed_disk_bytes: journal.total_bytes,
            compression_ratio: journal.compression_ratio,
          },
          validation_report: report,
        },
        null,
        2
      )
    );
    process.exit(0);
  };

  engine = new AnclaFase2PaperEngine(
    {
      recorder: {
        dataDir: args.dataDir,
        maxOldSpaceMb: 80,
        ...(args.minFreeDiskMb ? { minFreeDiskMb: args.minFreeDiskMb } : {}),
        ...(args.planLimitMb ? { renderPlanLimitMb: args.planLimitMb } : {}),
      },
      simulator: {
        ...(args.bankrollUsd ? { initialBankrollUsd: args.bankrollUsd } : {}),
      },
    },
    (autoStopReason) => {
      void shutdown(autoStopReason);
    }
  );

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await engine.start();
  console.log(
    `[Ancla-OFI Fase 2 PAPER/SHADOW] Started | pid=${process.pid} | day1=${engine.calendar.day1_start_iso} | mode=${engine.recorder.getIndexMode().index_mode} | disk_guard<${engine.recorder.config.minFreeDiskMb}MB | data_dir=${engine.recorder.journal.dataDir}`
  );

  progressTimer = setInterval(() => {
    const rep = engine.buildReport();
    const mem = engine.recorder.getMemorySummary();
    const ofi = engine.getOfiSnapshots();
    console.error(
      `[Ancla-OFI Fase 2] Day ${rep.currentDayNumber}/28 (${rep.currentPhase}) | mode=${rep.indexMode} | OFI_BBO(BTC=${ofi.btc?.ofiNorm ?? "N/D"}, n=${ofi.bboUpdatesProcessed}) | orders=${rep.paperMetrics.ordersSubmitted} fills=${rep.paperMetrics.ordersFilled} PnL=$${rep.paperMetrics.realizedNetPnlUsd} DD=${rep.paperMetrics.maxDrawdownPct}% | rss=${mem.lastSample?.recorder_rss_mb ?? "?"}MB | disk_avail=${mem.diskSpace?.avail_mb ?? "?"}MB`
    );
  }, 60_000);

  if (args.durationSec) {
    setTimeout(() => {
      void shutdown(`duration_elapsed_${args.durationSec}s`);
    }, args.durationSec * 1000);
  }
}

void main().catch((err) => {
  console.error("[Ancla-OFI Fase 2] Fatal error:", err);
  process.exit(1);
});
