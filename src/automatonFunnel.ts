/**
 * Sequential 6-stage entry funnel tracker for `smart_15m_automaton`
 * on Kalshi 15m crypto benchmarks (`KXBTC15M` / `KXETH15M`).
 *
 * Pure, decoupled, zero-I/O logic so it can be unit-tested and replayed
 * deterministically without touching network or live state.
 */

export type AutomatonFunnelStage =
  | "scan"
  | "time_gamma"
  | "chop_strike"
  | "price_band"
  | "min_edge"
  | "eth_stricter"
  | "anti_slippage"
  | "anti_slippage_blocked"
  | "smart_maker_sent"
  | "smart_maker_filled"
  | "smart_maker_expired"
  | "ioc_fallback_approved"
  | "ioc_fallback_aborted_drift"
  | "order_sent";

export interface AutomatonFunnelSeriesCounters {
  scans_total: number;
  passed_time_gamma: number;
  passed_chop_strike: number;
  passed_price_band: number;
  passed_min_edge: number;
  blocked_by_eth_stricter: number;
  passed_anti_slippage: number;
  blocked_by_anti_slippage: number;
  smart_maker_sent: number;
  smart_maker_filled: number;
  smart_maker_expired: number;
  ioc_fallback_approved: number;
  ioc_fallback_aborted_drift: number;
  orders_sent: number;
}

export interface AutomatonFunnelCounters extends AutomatonFunnelSeriesCounters {
  by_series: Record<string, AutomatonFunnelSeriesCounters>;
  window_started_at: string;
  updated_at: string;
}

function createEmptySeriesBucket(): AutomatonFunnelSeriesCounters {
  return {
    scans_total: 0,
    passed_time_gamma: 0,
    passed_chop_strike: 0,
    passed_price_band: 0,
    passed_min_edge: 0,
    blocked_by_eth_stricter: 0,
    passed_anti_slippage: 0,
    blocked_by_anti_slippage: 0,
    smart_maker_sent: 0,
    smart_maker_filled: 0,
    smart_maker_expired: 0,
    ioc_fallback_approved: 0,
    ioc_fallback_aborted_drift: 0,
    orders_sent: 0,
  };
}

export function createEmptyFunnelCounters(nowMs = Date.now()): AutomatonFunnelCounters {
  const iso = new Date(nowMs).toISOString();
  return {
    ...createEmptySeriesBucket(),
    by_series: {},
    window_started_at: iso,
    updated_at: iso,
  };
}

function ensureSeriesBucket(counters: AutomatonFunnelCounters, series: string): AutomatonFunnelSeriesCounters {
  const key = String(series || "UNKNOWN").trim().toUpperCase();
  if (!counters.by_series[key]) {
    counters.by_series[key] = createEmptySeriesBucket();
  }
  return counters.by_series[key];
}

export function recordFunnelStep(
  counters: AutomatonFunnelCounters,
  series: string,
  stage: AutomatonFunnelStage,
  nowMs = Date.now()
): void {
  const bucket = ensureSeriesBucket(counters, series);
  switch (stage) {
    case "scan":
      counters.scans_total += 1;
      bucket.scans_total += 1;
      break;
    case "time_gamma":
      counters.passed_time_gamma += 1;
      bucket.passed_time_gamma += 1;
      break;
    case "chop_strike":
      counters.passed_chop_strike += 1;
      bucket.passed_chop_strike += 1;
      break;
    case "price_band":
      counters.passed_price_band += 1;
      bucket.passed_price_band += 1;
      break;
    case "min_edge":
      counters.passed_min_edge += 1;
      bucket.passed_min_edge += 1;
      break;
    case "eth_stricter":
      counters.blocked_by_eth_stricter += 1;
      bucket.blocked_by_eth_stricter += 1;
      break;
    case "anti_slippage":
      counters.passed_anti_slippage += 1;
      bucket.passed_anti_slippage += 1;
      break;
    case "anti_slippage_blocked":
      counters.blocked_by_anti_slippage += 1;
      bucket.blocked_by_anti_slippage += 1;
      break;
    case "smart_maker_sent":
      counters.smart_maker_sent += 1;
      bucket.smart_maker_sent += 1;
      break;
    case "smart_maker_filled":
      counters.smart_maker_filled += 1;
      bucket.smart_maker_filled += 1;
      break;
    case "smart_maker_expired":
      counters.smart_maker_expired += 1;
      bucket.smart_maker_expired += 1;
      break;
    case "ioc_fallback_approved":
      counters.ioc_fallback_approved += 1;
      bucket.ioc_fallback_approved += 1;
      break;
    case "ioc_fallback_aborted_drift":
      counters.ioc_fallback_aborted_drift += 1;
      bucket.ioc_fallback_aborted_drift += 1;
      break;
    case "order_sent":
      counters.orders_sent += 1;
      bucket.orders_sent += 1;
      break;
  }
  counters.updated_at = new Date(nowMs).toISOString();
}

export function formatFunnelSummaryEs(counters: AutomatonFunnelCounters): string {
  const smPart =
    counters.smart_maker_sent > 0 || counters.smart_maker_filled > 0 || counters.smart_maker_expired > 0
      ? ` | SmartMaker env=${counters.smart_maker_sent} llen=${counters.smart_maker_filled} exp=${counters.smart_maker_expired}`
      : "";
  const iocPart =
    counters.ioc_fallback_approved > 0 || counters.ioc_fallback_aborted_drift > 0
      ? ` | IOC aprob=${counters.ioc_fallback_approved} abort_drift=${counters.ioc_fallback_aborted_drift}`
      : "";
  return (
    `Embudo 15m: escaneos=${counters.scans_total}` +
    ` → tiempo/gamma=${counters.passed_time_gamma}` +
    ` → chop/strike=${counters.passed_chop_strike}` +
    ` → precio=${counters.passed_price_band}` +
    ` → edge=${counters.passed_min_edge}` +
    (counters.blocked_by_eth_stricter > 0 ? ` (ETH+2¢ bloq=${counters.blocked_by_eth_stricter})` : "") +
    ` → anti-slip=${counters.passed_anti_slippage}` +
    (counters.blocked_by_anti_slippage > 0 ? ` (bloq=${counters.blocked_by_anti_slippage})` : "") +
    ` → órdenes=${counters.orders_sent}` +
    smPart +
    iocPart
  );
}
