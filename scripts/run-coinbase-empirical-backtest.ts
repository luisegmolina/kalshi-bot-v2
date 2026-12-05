/**
 * Empirical 120-Day Coinbase Nano Perp Backtest Runner (BTC, ETH, SOL).
 *
 * Fetches real public historical 15m and 1h candles from Coinbase Advanced Trade REST v3
 * (zero API keys required), executes the walk-forward backtester inside `worker_threads`
 * while measuring main-thread event-loop p99 lag, and writes:
 *   - `docs/coinbase-multibot/EMPIRICAL_BACKTEST.json`
 *   - `docs/coinbase-multibot/EMPIRICAL_BACKTEST.md`
 */
import fs from "node:fs";
import path from "node:path";
import { CoinbaseClient } from "../src/coinbaseClient.js";
import { CoinbaseBacktestJobManager } from "../src/coinbaseBacktestWorker.js";
import type { AssetBacktestInputData } from "../src/coinbaseBacktester.js";
import type { CryptoAssetSymbol } from "../src/coinbaseBreakoutStrategy.js";

const DAYS = Math.max(90, Math.min(180, Number(process.env.BACKTEST_DAYS || 120)));

async function main() {
  const outDir = path.resolve(process.cwd(), "docs/coinbase-multibot");
  const cacheDir = path.resolve(process.cwd(), "data/coinbase-candle-cache");
  fs.mkdirSync(outDir, { recursive: true });

  const client = new CoinbaseClient({
    publicRatePerSec: 7,
    diskCacheDir: cacheDir,
    maxDiskCacheBytes: 25 * 1024 * 1024,
  });

  console.log(`[Empirical Backtest] Syncing Coinbase server clock & discovering US CDE Nano Perps...`);
  const clock = await client.syncServerClock();
  const specs = await client.resolveCfmNanoPerpProducts();

  // Align endSec to latest closed 1h boundary in Coinbase server time!
  const endSec = Math.floor(clock.serverEpochSec / 3600) * 3600;
  const startSec = endSec - DAYS * 86_400;

  console.log(
    `[Empirical Backtest] Window: ${new Date(startSec * 1000).toISOString()} -> ${new Date(endSec * 1000).toISOString()} (${DAYS} days)`
  );

  const assetsInput: AssetBacktestInputData[] = [];
  for (const asset of ["BTC", "ETH", "SOL"] as CryptoAssetSymbol[]) {
    const spec = specs[asset];
    console.log(`[Empirical Backtest] Downloading ${asset} (${spec.productId}, tick=$${spec.priceIncrement})...`);
    const ds15m = await client.fetchAssetCandlesWithMetadata({
      asset,
      granularity: "FIFTEEN_MINUTE",
      startSec,
      endSec,
      productSpec: spec,
      useCache: true,
    });
    const ds1h = await client.fetchAssetCandlesWithMetadata({
      asset,
      granularity: "ONE_HOUR",
      startSec,
      endSec,
      productSpec: spec,
      useCache: true,
    });
    console.log(
      `  -> ${asset}: source=${ds15m.dataSource} (${ds15m.productIdUsed}) | 15m=${ds15m.candles.length} bars | 1h=${ds1h.candles.length} bars`
    );
    assetsInput.push({
      asset,
      product: spec,
      dataSource: ds15m.dataSource,
      basisOverlap: ds15m.basisOverlap,
      candles15m: ds15m.candles,
      candles1h: ds1h.candles,
    });
  }

  const manager = new CoinbaseBacktestJobManager({ defaultTimeoutMs: 120_000 });
  // Keep a lightweight 20ms heartbeat timer alive on the main thread so `monitorEventLoopDelay` samples real bot cadence!
  const kalshiSimPulse = setInterval(() => {}, 20);

  try {
    const enq = manager.enqueueJob({
      userId: 1,
      assetsInput,
      config: {
        totalPortfolioCapitalUsd: 7_000,
        s1AllocationPct: 45,
        s2AllocationPct: 30,
        inSampleFraction: 0.7,
        parameterCombinationsTested: 1,
        bootstrapIterations: 1_000,
      },
    });
    if (!enq.accepted || !enq.jobId) {
      throw new Error(`Failed to enqueue empirical backtest: ${enq.reason}`);
    }

    const completed = await manager.waitForJobCompletion(enq.jobId, 100);
    clearInterval(kalshiSimPulse);

    if (completed.status !== "COMPLETED" || !completed.result) {
      throw new Error(`Empirical backtest failed (${completed.status}): ${completed.error}`);
    }

    const res = completed.result;
    const lag = completed.eventLoopLagDuringRun!;

    const jsonSummary = {
      executedAtIso: new Date().toISOString(),
      durationMs: completed.durationMs,
      mainThreadEventLoopLagMs: lag,
      rangeStartIso: res.rangeStartIso,
      rangeEndIso: res.rangeEndIso,
      daysCovered: res.daysCovered,
      splitBoundaryIso: res.splitBoundaryIso,
      parameterCombinationsTested: res.parameterCombinationsTested,
      fundingSource: res.fundingSource,
      assumedHourlyFundingRate: res.assumedHourlyFundingRate,
      assetsMetadata: res.assetsMetadata,
      benchmarks: res.benchmarks,
      systems: {
        S1: {
          allocatedCapitalUsd: res.systems.S1.allocatedCapitalUsd,
          validationGate: res.systems.S1.validationGate,
          fullWindow: { ...res.systems.S1.fullWindow, dailyEquityCurve: undefined },
          inSample: { ...res.systems.S1.inSample, dailyEquityCurve: undefined },
          outOfSample: { ...res.systems.S1.outOfSample, dailyEquityCurve: undefined },
        },
        S2: {
          allocatedCapitalUsd: res.systems.S2.allocatedCapitalUsd,
          validationGate: res.systems.S2.validationGate,
          fullWindow: { ...res.systems.S2.fullWindow, dailyEquityCurve: undefined },
          inSample: { ...res.systems.S2.inSample, dailyEquityCurve: undefined },
          outOfSample: { ...res.systems.S2.outOfSample, dailyEquityCurve: undefined },
        },
        COMBINED: {
          allocatedCapitalUsd: res.systems.COMBINED.allocatedCapitalUsd,
          validationGate: res.systems.COMBINED.validationGate,
          fullWindow: { ...res.systems.COMBINED.fullWindow, dailyEquityCurve: undefined },
          inSample: { ...res.systems.COMBINED.inSample, dailyEquityCurve: undefined },
          outOfSample: { ...res.systems.COMBINED.outOfSample, dailyEquityCurve: undefined },
        },
      },
      limitationsNotes: res.limitationsNotes,
    };

    const jsonPath = path.join(outDir, "EMPIRICAL_BACKTEST.json");
    fs.writeFileSync(jsonPath, JSON.stringify(jsonSummary, null, 2));

    const fmtSysRow = (label: string, s: typeof res.systems.S1) =>
      `| **${label}** | $${s.allocatedCapitalUsd.toFixed(0)} | $${s.fullWindow.netPnlUsd.toFixed(2)} (${s.fullWindow.netPnlPct.toFixed(2)}%) | ${s.fullWindow.tradesCount} | $${s.outOfSample.netPnlUsd.toFixed(2)} (${s.outOfSample.netPnlPct.toFixed(2)}%) | ${s.outOfSample.tradesCount} | ${s.outOfSample.profitFactor.toFixed(2)} | ${s.outOfSample.expectancyR.toFixed(3)}R [${s.outOfSample.expectancyRBootstrap95Ci[0].toFixed(2)}R, ${s.outOfSample.expectancyRBootstrap95Ci[1].toFixed(2)}R] | ${s.outOfSample.maxDrawdownPct.toFixed(2)}% | ${s.outOfSample.sharpeAnnualized.toFixed(2)} | **${s.validationGate.statusLabel}** |`;

    const md = [
      `# Backtest Empírico Real (${res.daysCovered} días) — Coinbase CFM Nano Perps (BTC, ETH, SOL)`,
      ``,
      `- **Rango evaluado:** \`${res.rangeStartIso}\` → \`${res.rangeEndIso}\` (\`${res.daysCovered}\` días)`,
      `- **Frontera Walk-Forward (70% IS / 30% OOS congelado):** \`${res.splitBoundaryIso}\` (\`parameterCombinationsTested = ${res.parameterCombinationsTested}\`)`,
      `- **Fuente de Funding:** \`${res.fundingSource}\` (\`${(res.assumedHourlyFundingRate * 100).toFixed(4)}%/hora\`)`,
      `- **Duración en \`worker_threads\`:** \`${completed.durationMs} ms\` · **Event-Loop Lag Hilo Principal:** \`p50=${lag.p50Ms}ms, p95=${lag.p95Ms}ms, p99=${lag.p99Ms}ms, max=${lag.maxMs}ms\``,
      ``,
      `## 1. Fuentes de Datos Reales por Activo`,
      `| Activo | Producto Usado | \`dataSource\` | Velas 15m | Velas 1h | Velas 4h UTC | Basis Overlap |`,
      `|---|---|---|---|---|---|---|`,
      ...(["BTC", "ETH", "SOL"] as const).map((a) => {
        const m = res.assetsMetadata[a];
        const b = m.basisOverlap
          ? `${m.basisOverlap.meanBasisBps} bps (${m.basisOverlap.overlapBars} barras)`
          : "N/A (100% perp nativo)";
        return `| **${a}** | \`${m.productId}\` | \`${m.dataSource}\` | ${m.bars15m} | ${m.bars1h} | ${m.bars4h} | ${b} |`;
      }),
      ``,
      `## 2. Resultados por Sistema y Gate de Validación OOS`,
      `| Sistema | Capital | PnL Neto Total | Trades Total | PnL Neto OOS | Trades OOS | PF OOS | Expectativa OOS (IC 95%) | Max DD OOS | Sharpe OOS | Estado Gate |`,
      `|---|---|---|---|---|---|---|---|---|---|---|`,
      fmtSysRow("S1 Tendencia/Breakout", res.systems.S1),
      fmtSysRow("S2 Maker Rango", res.systems.S2),
      fmtSysRow("Combinado (S1+S2)", res.systems.COMBINED),
      ``,
      `## 3. Benchmarks en Ventana Out-of-Sample (OOS)`,
      `- **${res.benchmarks.buyAndHoldBasket.name}:** PnL Neto \`$${res.benchmarks.buyAndHoldBasket.netPnlUsd.toFixed(2)}\` (\`${res.benchmarks.buyAndHoldBasket.netPnlPct.toFixed(2)}%\`), Max DD \`${res.benchmarks.buyAndHoldBasket.maxDrawdownPct.toFixed(2)}%\`, Sharpe \`${res.benchmarks.buyAndHoldBasket.sharpeAnnualized.toFixed(2)}\``,
      `- **${res.benchmarks.randomEntrySameExits.name}:** PnL Neto \`$${res.benchmarks.randomEntrySameExits.netPnlUsd.toFixed(2)}\` (\`${res.benchmarks.randomEntrySameExits.netPnlPct.toFixed(2)}%\`), Trades \`${res.benchmarks.randomEntrySameExits.tradesCount}\`, PF \`${res.benchmarks.randomEntrySameExits.profitFactor.toFixed(2)}\`, Expectativa \`${res.benchmarks.randomEntrySameExits.expectancyR.toFixed(3)}R\``,
      ``,
      `## 4. Motivos del Gate de Validación y Limitaciones`,
      `- **S1:** ${res.systems.S1.validationGate.failedReasons.join("; ") || "Superó todos los criterios OOS."}`,
      `- **S2:** ${res.systems.S2.validationGate.failedReasons.join("; ") || "Superó todos los criterios OOS."}`,
      `- **Combinado:** ${res.systems.COMBINED.validationGate.failedReasons.join("; ") || "Superó todos los criterios OOS."}`,
      ...res.limitationsNotes.map((n) => `- ${n}`),
      ``,
    ].join("\n");

    const mdPath = path.join(outDir, "EMPIRICAL_BACKTEST.md");
    fs.writeFileSync(mdPath, md);

    console.log(`\n[Empirical Backtest] DONE in ${completed.durationMs}ms! Main-thread p99 lag = ${lag.p99Ms}ms`);
    console.log(md);
  } finally {
    clearInterval(kalshiSimPulse);
    await manager.shutdown();
  }
}

main().catch((err) => {
  console.error("[Empirical Backtest ERROR]", err);
  process.exit(1);
});
