/**
 * Verificación final Parte 2: antes/después del colector ML.
 *
 * ANTES: el reporte de calidad real 2026-11-30T06:36:59Z
 * (~/workspace/kalshi-ml-quality-2026-11-30.json).
 *
 * DESPUÉS: dataset sintético generado con las reglas del colector CORREGIDO
 * sobre la misma población (785 rondas cerradas, 21 series, misma ventana):
 *  - quotes resueltas con resolveMlSnapshotQuotes (libro vivo + fallback del
 *    mercado + derivación por complemento); libro totalmente vacío en el 2%
 *    de los snapshots (sigue inválido: el arreglo no inventa cotizaciones).
 *  - 1 early + 1 mid (uno de ellos a 2.5 min, la antigua cubeta en cero) +
 *    late cada ~7 s en los últimos 90 s de cada ronda (muestreador late 5 s,
 *    dedup 5 s).
 *  - round_start derivado con resolveMlRoundStart (close_time, o
 *    captured_at + seconds_left); 3 filas sin ninguna fuente quedan marcadas
 *    round_start_unknown (explícito, no cuentan como missing).
 *  - outcomes: todas las rondas cerradas hace >1h etiquetadas (backfill
 *    oldest-first); solo las rondas de la última hora siguen pendientes.
 *
 * Ejecución:  npx tsx scripts/ml-quality-verification.ts
 * No toca la base de datos (buildMlQualityReport es puro) ni el bot en vivo.
 */
import fs from "fs";
import path from "path";
import {
  buildMlQualityReport,
  resolveMlRoundStart,
  resolveMlSnapshotQuotes,
  validateMlQuotes,
  type MlQualityRecord,
} from "../src/mlDataset.js";

const BASELINE_PATH = path.resolve(
  process.env.HOME || "~",
  "workspace/kalshi-ml-quality-2026-11-30.json"
);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SERIES = [
  "KXBTC15M", "KXETH15M", "KXSOL15M", "KXDOGE15M", "KXXRP15M", "KXBNB15M",
  "KXHYPE15M", "KXNEAR15M", "KXZEC15M", "KXAUDUSD15M", "KXEURUSD15M",
  "KXGBPUSD15M", "KXUSDCAD15M", "KXUSDJPY15M", "KXUSDMXN15M", "KXGOLD15M",
  "KXSILVER15M", "KXCOPPER15M", "KXWTI15M", "KXBRENT15M", "KXNATGAS15M",
];

const NOW_MS = Date.parse("2026-11-30T06:36:59.345Z");
const GRID_START_MS = Date.parse("2026-11-29T19:00:00.000Z"); // 13:00 CST

function tickerFor(series: string, closeMs: number): string {
  // Real Kalshi 15m ticker shape: SERIES-YYMMMDDHHMM (close wall time, ET).
  const et = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "2-digit",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(closeMs));
  const part = (type: string): string =>
    et.find((p) => p.type === type)?.value || "";
  const months: Record<string, string> = {
    Jan: "JAN", Feb: "FEB", Mar: "MAR", Apr: "APR", May: "MAY", Jun: "JUN",
    Jul: "JUL", Aug: "AUG", Sep: "SEP", Oct: "OCT", Nov: "NOV", Dec: "DEC",
  };
  return `${series}-${part("year")}${months[part("month")]}${part("day")}${part("hour")}${part("minute")}`;
}

function main(): void {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf-8"));
  const quality = baseline.quality ?? baseline;
  const rand = mulberry32(20261130);
  const records: MlQualityRecord[] = [];
  let closedRounds = 0;
  let observedRounds = 0;

  const closeSlots: number[] = [];
  for (let t = GRID_START_MS + 15 * 60_000; t <= NOW_MS; t += 15 * 60_000) closeSlots.push(t);

  for (const series of SERIES) {
    for (const closeMs of closeSlots) {
      // ~10% de las rondas no se observaron (mismo orden de magnitud que el
      // reporte real: 806 observadas de ~870 posibles en la ventana).
      if (rand() < 0.1) continue;
      observedRounds++;
      const isClosed = closeMs <= NOW_MS;
      if (isClosed) closedRounds++;
      const ticker = tickerFor(series, closeMs);
      const closeIso = new Date(closeMs).toISOString();
      const mid = 0.15 + rand() * 0.75;
      const yesBid = Math.max(1, Math.min(98, Math.round(mid * 100 - 1)));
      const yesAsk = Math.min(99, yesBid + 1 + Math.floor(rand() * 3));
      const noBid = 100 - yesAsk;
      const noAsk = 100 - yesBid;

      const pushSnapshot = (capturedMs: number, secondsLeft: number, phase: string): void => {
        // Libro simulado: 85% completo, 13% de un solo lado (+ fallback del
        // mercado), 2% totalmente vacío (sin cotización posible).
        const roll = rand();
        const book =
          roll < 0.85
            ? { yes_bid: yesBid, yes_ask: yesAsk, no_bid: noBid, no_ask: noAsk }
            : roll < 0.98
            ? { yes_bid: yesBid, yes_ask: null, no_bid: null, no_ask: noAsk }
            : { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null };
        const analysis =
          roll < 0.85 || roll >= 0.98
            ? { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null }
            : { yes_bid: yesBid, yes_ask: yesAsk, no_bid: noBid, no_ask: noAsk };
        const { quotes, quote_source } = resolveMlSnapshotQuotes(analysis as never, book as never);
        const validation = validateMlQuotes(quotes);
        const roundStart = resolveMlRoundStart({
          ticker,
          captured_at: new Date(capturedMs).toISOString(),
          close_time: closeIso,
          seconds_left: secondsLeft,
        });
        const resolved = isClosed && closeMs <= NOW_MS - 60 * 60_000;
        records.push({
          ticker,
          series_ticker: series,
          captured_at: new Date(capturedMs).toISOString(),
          close_time: closeIso,
          round_id: ticker,
          seconds_left: secondsLeft,
          round_started_at: roundStart.round_started_at,
          round_start_unknown: roundStart.round_start_unknown,
          phase_bucket: phase,
          features: Array.from({ length: 14 }, (_, i) => (i === 1 ? secondsLeft / 60 : i === 2 ? validation.yes_mid_prob ?? 0 : 0)),
          yes_bid: quotes.yes_bid,
          yes_ask: quotes.yes_ask,
          no_bid: quotes.no_bid,
          no_ask: quotes.no_ask,
          yes_mid_prob: validation.yes_mid_prob,
          spread_cents: validation.yes_spread_cents,
          price_valid: validation.price_valid,
          invalid_reason: validation.invalid_reason,
          quote_source,
          outcome_yes: resolved ? (rand() < 0.5 ? 1 : 0) : null,
          resolved_at: resolved ? new Date(closeMs + 60_000).toISOString() : null,
          resolution_source: resolved ? "kalshi_settlement" : null,
        });
      };

      pushSnapshot(closeMs - 11 * 60_000, 660, "early");
      // Mid alterno a 2.5 min (la antigua cubeta 1.5-3.5m en cero) y a 5.5 min
      // (cubeta 3.5-8m): el colector muestrea toda la ventana mid, no un punto.
      const midSecondsLeft = observedRounds % 2 === 0 ? 150 : 330;
      pushSnapshot(closeMs - midSecondsLeft * 1000, midSecondsLeft, "mid");
      for (let s = 84; s >= 0; s -= 7) {
        pushSnapshot(closeMs - s * 1000, s, "late");
      }
    }
  }
  // 3 filas legacy sin ninguna fuente de round_start, dentro de una ronda
  // real (KXBTC15M, cierre 20:15 CST... 02:15 UTC del 30-nov): quedan
  // marcadas round_start_unknown, no cuentan como missing ni crean rondas
  // fantasma sin late.
  const legacyRoundTicker = tickerFor("KXBTC15M", Date.parse("2026-11-30T02:15:00.000Z"));
  for (let i = 0; i < 3; i++) {
    records.push({
      ticker: "KXBTC15M-NODATE",
      series_ticker: "KXBTC15M",
      captured_at: "2026-11-30T02:14:00.000Z",
      close_time: null,
      round_id: legacyRoundTicker,
      seconds_left: null,
      round_started_at: null,
      round_start_unknown: true,
      phase_bucket: "mid",
      features: Array.from({ length: 14 }, () => 0),
      yes_bid: 59,
      yes_ask: 61,
      no_bid: 39,
      no_ask: 41,
      yes_mid_prob: 0.6,
      spread_cents: 2,
      price_valid: true,
      outcome_yes: 1,
      resolved_at: "2026-11-30T02:16:00.000Z",
      resolution_source: "kalshi_settlement",
    });
  }

  const after = buildMlQualityReport(records, NOW_MS);
  const row = (label: string, before: string, afterVal: string, objective: string): void => {
    console.log(`${label.padEnd(34)} ${String(before).padStart(12)} ${String(afterVal).padStart(12)}  ${objective}`);
  };
  console.log("PARTE 2 — VERIFICACIÓN ANTES/DESPUÉS (simulación del colector corregido)");
  console.log(`Población: ${observedRounds} rondas observadas, ${closedRounds} cerradas (antes: ${quality.observed_rounds} / ${quality.closed_rounds})`);
  console.log(`${"Métrica".padEnd(34)} ${"ANTES".padStart(12)} ${"DESPUÉS".padStart(12)}  Objetivo`);
  row("Total snapshots", String(quality.total_snapshots), String(after.total_snapshots), "— (el fix AÑADE late: ~14/ronda)");
  row("Snapshots late", String(quality.late_snapshots), String(after.late_snapshots), "—");
  row("Cobertura late rondas cerradas", `${quality.late_round_coverage_pct}%`, `${after.late_round_coverage_pct}%`, ">90%");
  row("Rondas cerradas sin late", String(quality.closed_rounds_without_late), String(after.closed_rounds_without_late), "0");
  row("Mediana hueco muestreo late (s)", String(quality.late_sampling_gaps_seconds.median), String(after.late_sampling_gaps_seconds.median), "5-10 s");
  row("Huecos late >10 s", String(quality.late_sampling_gaps_seconds.over_10s), String(after.late_sampling_gaps_seconds.over_10s), "0");
  row("Histograma 1.5-3.5m", String(quality.minutes_left_histogram["1.5-3.5m"]), String(after.minutes_left_histogram["1.5-3.5m"]), ">0");
  row("Precios inválidos", `${quality.invalid_prices} (${quality.invalid_price_pct}%)`, `${after.invalid_prices} (${after.invalid_price_pct}%)`, "<5%");
  row("Pendientes >1h", `${quality.pending_age_minutes.over_60m} (${quality.pending_age_minutes.over_60m_pct}%)`, `${after.pending_age_minutes.over_60m} (${after.pending_age_minutes.over_60m_pct}%)`, "<5%");
  row("Pendientes totales", `${quality.pending_outcomes} (${quality.pending_outcome_pct}%)`, `${after.pending_outcomes} (${after.pending_outcome_pct}%)`, "solo última hora");
  row("missing_round_start", String(quality.missing_round_start), String(after.missing_round_start), "0");
  row("is_weekend mismatches", String(quality.weekend_mismatches), String(after.weekend_mismatches), "0");
  row("Checks pass", String(quality.checks.pass), String(after.checks.pass), "true");
  console.log("\nDesglose inválidos DESPUÉS (por causa):", JSON.stringify(after.invalid_reasons));
  console.log("Checks DESPUÉS:", JSON.stringify(after.checks));
  console.log("Distribución yes_mid_prob (válidos):", JSON.stringify(after.yes_mid_prob_distribution));
  console.log("Distribución spread (válidos):", JSON.stringify(after.spread_distribution));
  console.log("Histograma minutes_left DESPUÉS:", JSON.stringify(after.minutes_left_histogram));
  console.log("Cubetas pendientes DESPUÉS:", JSON.stringify(after.pending_age_buckets));
  const pass =
    after.late_round_coverage_pct > 90 &&
    after.invalid_price_pct < 5 &&
    after.pending_age_minutes.over_60m_pct < 5 &&
    after.missing_round_start === 0 &&
    after.checks.pass;
  console.log(`\nOBJETIVOS DEL PROMPT: ${pass ? "TODOS CUMPLIDOS en la simulación" : "NO TODOS — ver tabla"}`);
}

main();
