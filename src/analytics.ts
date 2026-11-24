import type { TradeRecord } from "./database.js";

export interface DailyPnlPoint {
  date: string;
  label: string;
  daily_pnl: number;
  cumulative_pnl: number;
  trades: number;
  wins: number;
  losses: number;
}

export interface AnalyticsSummary {
  closed_trades: number;
  wins: number;
  losses: number;
  win_rate: number;
  profit_factor: number;
  max_loss_streak: number;
  total_pnl: number;
  today_pnl: number;
  equity_curve: Array<{ ts: string; pnl: number; ticker: string }>;
  pnl_30d: DailyPnlPoint[];
  by_strategy: Array<{ name: string; trades: number; wins: number; pnl: number }>;
  by_hour: Array<{ hour: string; trades: number; wins: number; pnl: number }>;
}

export function getAnalyticsLocalDateInfo(date = new Date()): { dayKey: string; hour: number; tzName: string } {
  const tzName = (process.env.BOT_TIMEZONE || "America/Chicago").trim();
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(date);
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    const h = Number(map.hour || 0) % 24;
    return { dayKey: `${map.year}-${map.month}-${map.day}`, hour: h, tzName };
  } catch {
    const iso = date.toISOString();
    return { dayKey: iso.slice(0, 10), hour: date.getUTCHours(), tzName: "UTC" };
  }
}

export function extractTradePnlUsd(row: Pick<TradeRecord, "pnl_usd" | "reason">): number {
  const val = Number(row.pnl_usd || 0);
  if (val !== 0) return val;
  const m = String(row.reason || "").match(/PnL[^+-]*([+-]?\d+(?:\.\d+)?)\s*USD/i);
  return m ? Number(m[1]) : 0;
}

export function isClosedTradeSide(side: string): boolean {
  const s = String(side || "").toUpperCase();
  return (
    s.includes("(TP)") ||
    s.includes("(SL)") ||
    s.includes("(BE)") ||
    s.includes("(TRAIL)") ||
    s.includes("(CLOSE)") ||
    s.includes("(SELL)") ||
    s.includes("(SETTLE")
  );
}

function classifyStrategyLabel(reasonTxt: string): string {
  const txt = String(reasonTxt || "").toUpperCase();
  if (txt.includes("GEMINI") || txt.includes("IA ")) return "Gemini AI";
  if (txt.includes("CAZA-LATIGAZOS")) return "Caza-Latigazos";
  if (txt.includes("ENDGAME")) return "Endgame Seguro";
  if (txt.includes("AUTÓMATA 15M") || txt.includes("AUTOMATA 15M")) return "Autómata 15m";
  if (txt.includes("RONDA 15M")) return "Ganar Ronda";
  if (txt.includes("CONFLUENCIA")) return "Pro Contexto";
  if (txt.includes("MANUAL") || txt.includes("COPILOTO")) return "Manual";
  if (txt.includes("HÍBRIDO") || txt.includes("HIBRIDO")) return "Auto Híbrido";
  if (txt.includes("TENDENCIA")) return "Auto Tendencia";
  if (txt.includes("SOBREVENTA") || txt.includes("SOBRECOMPRA")) return "Auto Reversión";
  return "Otro";
}

function shiftDayKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

/**
 * Pure analytics builder covering KPIs, hourly/strategy breakdown, trade equity curve,
 * and a dense 30-day daily + cumulative PnL time series for D3 rendering.
 */
export function buildAnalyticsSummary(
  trades: TradeRecord[],
  mode: string,
  userId = 1,
  nowDate = new Date()
): AnalyticsSummary {
  const uid = Number(userId);
  const modeLower = String(mode || "demo").toLowerCase();

  const rows = trades
    .filter((r) => r.user_id === uid && r.mode.toLowerCase() === modeLower && isClosedTradeSide(r.side))
    .slice()
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));

  const entryRows = trades.filter(
    (r) => r.user_id === uid && r.mode.toLowerCase() === modeLower && !String(r.side || "").includes("(")
  );

  const tickerStrat: Record<string, string> = {};
  for (const er of entryRows) {
    tickerStrat[er.ticker] = classifyStrategyLabel(er.reason);
  }

  const { dayKey: todayKey } = getAnalyticsLocalDateInfo(nowDate);
  const startWindowKey = shiftDayKey(todayKey, -29);

  let wins = 0;
  let losses = 0;
  let curLossStreak = 0;
  let maxLossStreak = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let cum = 0;
  let todayPnl = 0;
  let preWindowPnl = 0;

  const curve: Array<{ ts: string; pnl: number; ticker: string }> = [];
  const byStrat: Record<string, { name: string; trades: number; wins: number; pnl: number }> = {};
  const byHour: Record<string, { hour: string; trades: number; wins: number; pnl: number }> = {};
  const byDay = new Map<string, { daily_pnl: number; trades: number; wins: number; losses: number }>();

  for (const r of rows) {
    const p = extractTradePnlUsd(r);
    if (p > 0) {
      wins++;
      grossWin += p;
      curLossStreak = 0;
    } else if (p < 0) {
      losses++;
      grossLoss += Math.abs(p);
      curLossStreak++;
      maxLossStreak = Math.max(maxLossStreak, curLossStreak);
    }
    cum = Number((cum + p).toFixed(2));
    curve.push({ ts: (r.created_at || "").slice(11, 19), pnl: cum, ticker: r.ticker });

    const sLbl = tickerStrat[r.ticker] || classifyStrategyLabel(r.reason);
    if (!byStrat[sLbl]) byStrat[sLbl] = { name: sLbl, trades: 0, wins: 0, pnl: 0 };
    byStrat[sLbl].trades++;
    if (p > 0) byStrat[sLbl].wins++;
    byStrat[sLbl].pnl = Number((byStrat[sLbl].pnl + p).toFixed(2));

    const dtMs = Date.parse(r.created_at);
    let hLbl = "??:00";
    let tradeDayKey = todayKey;
    if (Number.isFinite(dtMs)) {
      const info = getAnalyticsLocalDateInfo(new Date(dtMs));
      hLbl = `${String(info.hour).padStart(2, "0")}:00`;
      tradeDayKey = info.dayKey;
    }

    if (tradeDayKey === todayKey) {
      todayPnl = Number((todayPnl + p).toFixed(2));
    }

    if (tradeDayKey < startWindowKey) {
      preWindowPnl = Number((preWindowPnl + p).toFixed(2));
    } else if (tradeDayKey <= todayKey) {
      const dayEntry = byDay.get(tradeDayKey) || { daily_pnl: 0, trades: 0, wins: 0, losses: 0 };
      dayEntry.daily_pnl = Number((dayEntry.daily_pnl + p).toFixed(2));
      dayEntry.trades += 1;
      if (p > 0) dayEntry.wins += 1;
      else if (p < 0) dayEntry.losses += 1;
      byDay.set(tradeDayKey, dayEntry);
    }

    if (!byHour[hLbl]) byHour[hLbl] = { hour: hLbl, trades: 0, wins: 0, pnl: 0 };
    byHour[hLbl].trades++;
    if (p > 0) byHour[hLbl].wins++;
    byHour[hLbl].pnl = Number((byHour[hLbl].pnl + p).toFixed(2));
  }

  const pnl30d: DailyPnlPoint[] = [];
  let running30d = preWindowPnl;
  for (let offset = 29; offset >= 0; offset--) {
    const dk = shiftDayKey(todayKey, -offset);
    const stat = byDay.get(dk);
    const daily = stat ? stat.daily_pnl : 0;
    running30d = Number((running30d + daily).toFixed(2));
    pnl30d.push({
      date: dk,
      label: dk.slice(5), // MM-DD
      daily_pnl: daily,
      cumulative_pnl: running30d,
      trades: stat ? stat.trades : 0,
      wins: stat ? stat.wins : 0,
      losses: stat ? stat.losses : 0,
    });
  }

  const total = wins + losses;
  const wr = total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0;
  const pf =
    grossLoss > 0
      ? Number((grossWin / grossLoss).toFixed(2))
      : grossWin > 0
        ? Number(grossWin.toFixed(2))
        : 0;

  return {
    closed_trades: rows.length,
    wins,
    losses,
    win_rate: wr,
    profit_factor: pf,
    max_loss_streak: maxLossStreak,
    total_pnl: Number(cum.toFixed(2)),
    today_pnl: Number(todayPnl.toFixed(2)),
    equity_curve: curve.slice(-40),
    pnl_30d: pnl30d,
    by_strategy: Object.values(byStrat).sort((a, b) => b.pnl - a.pnl),
    by_hour: Object.values(byHour).sort((a, b) => a.hour.localeCompare(b.hour)),
  };
}
