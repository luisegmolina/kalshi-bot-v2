/**
 * Automated High-Impact US Macro News Calendar & Whipsaw Shield (Feature #7, `v2.158`).
 *
 *Evaluates exact Wall Street Eastern Time (`America/New_York`, handling EST/EDT automatically)
 * to pause new entries 2–5 minutes before through 4–12 minutes after violent macro shocks:
 * - US Non-Farm Payrolls (`NFP`, 1st Friday of month @ 08:30 ET)
 * - US CPI Inflation (`08:30 ET` scheduled BLS dates)
 * - FOMC Rate Decision & Powell Press Conference (`14:00–14:30 ET` scheduled Fed Wednesdays)
 * - Weekly Jobless Claims / GDP / PCE (`Thursdays @ 08:30 ET`)
 * - ISM Manufacturing (`1st business day @ 10:00 ET`)
 * - EIA Crude Oil (`Wed @ 10:30 ET`) & EIA NatGas (`Thu @ 10:30 ET`) — pauses ONLY `commodities`!
 */

export interface ActiveMacroPause {
  active: true;
  event_id: string;
  title_es: string;
  title_en: string;
  resume_in_sec: number;
  categories: "all" | string[];
}

export interface UpcomingMacroEvent {
  event_id: string;
  title_es: string;
  title_en: string;
  et_schedule: string;
  starts_in_min: number;
  impact: "high" | "medium";
  categories: "all" | string[];
}

export interface MacroCalendarSnapshot {
  enabled: boolean;
  et_time_str: string;
  active_pause: ActiveMacroPause | null;
  upcoming: UpcomingMacroEvent[];
}

const FOMC_DATES = new Set<string>([
  "2026-01-28",
  "2026-03-18",
  "2026-05-06",
  "2026-06-17",
  "2026-07-29",
  "2026-09-16",
  "2026-10-28",
  "2026-12-09",
  "2027-01-27",
  "2027-03-17",
  "2027-05-05",
  "2027-06-16",
  "2027-07-28",
  "2027-09-15",
  "2027-11-03",
  "2027-12-15",
]);

const CPI_DATES = new Set<string>([
  "2026-01-13",
  "2026-02-11",
  "2026-03-11",
  "2026-04-14",
  "2026-05-12",
  "2026-06-10",
  "2026-07-14",
  "2026-08-12",
  "2026-09-11",
  "2026-10-14",
  "2026-11-12",
  "2026-12-10",
  "2027-01-13",
  "2027-02-10",
  "2027-03-10",
  "2027-04-13",
  "2027-05-12",
  "2027-06-10",
]);

let cachedEtFmt: Intl.DateTimeFormat | null = null;

function getEtParts(date: Date): {
  year: number;
  month: number;
  day: number;
  dateKey: string;
  weekday: number; // 0=Sun .. 6=Sat
  hour: number;
  minute: number;
  second: number;
} {
  if (!cachedEtFmt) {
    cachedEtFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }
  const parts = cachedEtFmt.formatToParts(date);
  let yr = "2026";
  let mo = "01";
  let dy = "01";
  let wd = "Mon";
  let hr = "00";
  let mn = "00";
  let sc = "00";
  for (const p of parts) {
    if (p.type === "year") yr = p.value;
    else if (p.type === "month") mo = p.value;
    else if (p.type === "day") dy = p.value;
    else if (p.type === "weekday") wd = p.value;
    else if (p.type === "hour") hr = p.value;
    else if (p.type === "minute") mn = p.value;
    else if (p.type === "second") sc = p.value;
  }
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(yr),
    month: Number(mo),
    day: Number(dy),
    dateKey: `${yr}-${mo}-${dy}`,
    weekday: wdMap[wd] ?? 1,
    hour: Number(hr) % 24,
    minute: Number(mn),
    second: Number(sc),
  };
}

interface DayMacroRule {
  event_id: string;
  title_es: string;
  title_en: string;
  releaseMinOfDay: number;
  preMin: number;
  postMin: number;
  impact: "high" | "medium";
  categories: "all" | string[];
}

function getMacroEventsForEtDay(et: { dateKey: string; day: number; weekday: number }): DayMacroRule[] {
  const { dateKey, day, weekday } = et;
  if (weekday === 0 || weekday === 6) return [];
  const rules: DayMacroRule[] = [];

  // 1. NFP: First Friday of the month (day 1..7 & Friday) @ 08:30 ET
  if (weekday === 5 && day <= 7) {
    rules.push({
      event_id: `NFP-${dateKey}`,
      title_es: "NFP Nóminas EE. UU. (08:30 ET)",
      title_en: "US Non-Farm Payrolls (08:30 ET)",
      releaseMinOfDay: 8 * 60 + 30,
      preMin: 4,
      postMin: 6,
      impact: "high",
      categories: "all",
    });
  }

  // 2. Scheduled US CPI @ 08:30 ET
  if (CPI_DATES.has(dateKey)) {
    rules.push({
      event_id: `CPI-${dateKey}`,
      title_es: "IPC Inflación EE. UU. (08:30 ET)",
      title_en: "US CPI Inflation (08:30 ET)",
      releaseMinOfDay: 8 * 60 + 30,
      preMin: 4,
      postMin: 6,
      impact: "high",
      categories: "all",
    });
  }

  // 3. Scheduled FOMC Rate Decision + Powell Press Conference (14:00–14:30 ET)
  if (FOMC_DATES.has(dateKey)) {
    rules.push({
      event_id: `FOMC-${dateKey}`,
      title_es: "Decisión Tasas FED / FOMC (14:00 ET)",
      title_en: "FED / FOMC Rate Decision (14:00 ET)",
      releaseMinOfDay: 14 * 60,
      preMin: 5,
      postMin: 42, // Covers both 14:00 statement and 14:30 Powell Q&A opening whipsaw
      impact: "high",
      categories: "all",
    });
  }

  // 4. Weekly Thursday 08:30 ET Macro Window (Initial Jobless Claims / GDP / PCE)
  if (weekday === 4 && !CPI_DATES.has(dateKey)) {
    rules.push({
      event_id: `MACRO-THU-${dateKey}`,
      title_es: "Datos Macro / Desempleo EE. UU. (08:30 ET)",
      title_en: "US Jobless Claims / Macro (08:30 ET)",
      releaseMinOfDay: 8 * 60 + 30,
      preMin: 2,
      postMin: 4,
      impact: "medium",
      categories: "all",
    });
  }

  // 5. ISM Manufacturing on 1st business day of month @ 10:00 ET
  const isFirstBusinessDay =
    (day === 1 && weekday >= 1 && weekday <= 5) ||
    (day === 2 && weekday === 1) ||
    (day === 3 && weekday === 1);
  if (isFirstBusinessDay) {
    rules.push({
      event_id: `ISM-${dateKey}`,
      title_es: "ISM Manufacturero EE. UU. (10:00 ET)",
      title_en: "US ISM Manufacturing (10:00 ET)",
      releaseMinOfDay: 10 * 60,
      preMin: 2,
      postMin: 4,
      impact: "medium",
      categories: ["indices", "forex", "rates", "commodities"],
    });
  }

  // 6. EIA Crude Oil Inventories (Wednesdays @ 10:30 ET — Commodities only!)
  if (weekday === 3) {
    rules.push({
      event_id: `EIA-OIL-${dateKey}`,
      title_es: "Inventarios Petróleo EIA (10:30 ET)",
      title_en: "EIA Crude Oil Inventories (10:30 ET)",
      releaseMinOfDay: 10 * 60 + 30,
      preMin: 2,
      postMin: 5,
      impact: "medium",
      categories: ["commodities"],
    });
  }

  // 7. EIA Natural Gas Storage (Thursdays @ 10:30 ET — Commodities only!)
  if (weekday === 4) {
    rules.push({
      event_id: `EIA-GAS-${dateKey}`,
      title_es: "Inventarios Gas Natural EIA (10:30 ET)",
      title_en: "EIA Natural Gas Storage (10:30 ET)",
      releaseMinOfDay: 10 * 60 + 30,
      preMin: 2,
      postMin: 5,
      impact: "medium",
      categories: ["commodities"],
    });
  }

  return rules;
}

function fmtEtHourMin(minOfDay: number): string {
  const h = Math.floor(minOfDay / 60);
  const m = minOfDay % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} ET`;
}

export function evaluateMacroCalendar(now = new Date(), enabled = true): MacroCalendarSnapshot {
  const etNow = getEtParts(now);
  const curSecOfDay = etNow.hour * 3600 + etNow.minute * 60 + etNow.second;
  const etTimeStr = `${String(etNow.hour).padStart(2, "0")}:${String(etNow.minute).padStart(2, "0")} ET`;

  let activePause: ActiveMacroPause | null = null;
  const todayRules = getMacroEventsForEtDay(etNow);

  if (enabled) {
    for (const r of todayRules) {
      const startSec = (r.releaseMinOfDay - r.preMin) * 60;
      const endSec = (r.releaseMinOfDay + r.postMin) * 60;
      if (curSecOfDay >= startSec && curSecOfDay < endSec) {
        activePause = {
          active: true,
          event_id: r.event_id,
          title_es: r.title_es,
          title_en: r.title_en,
          resume_in_sec: Math.max(1, endSec - curSecOfDay),
          categories: r.categories,
        };
        break;
      }
    }
  }

  // Scan next 5 days for upcoming scheduled windows
  const upcoming: UpcomingMacroEvent[] = [];
  for (let dayOffset = 0; dayOffset <= 5 && upcoming.length < 3; dayOffset++) {
    const probeDate = new Date(now.getTime() + dayOffset * 86_400_000);
    const etProbe = dayOffset === 0 ? etNow : getEtParts(probeDate);
    const rules = dayOffset === 0 ? todayRules : getMacroEventsForEtDay(etProbe);
    for (const r of rules) {
      const releaseSec = r.releaseMinOfDay * 60;
      const diffMin =
        dayOffset === 0
          ? Math.round((releaseSec - curSecOfDay) / 60)
          : dayOffset * 1440 + Math.round((releaseSec - curSecOfDay) / 60);
      if (diffMin > -r.postMin) {
        upcoming.push({
          event_id: r.event_id,
          title_es: r.title_es,
          title_en: r.title_en,
          et_schedule: `${etProbe.dateKey.slice(5)} · ${fmtEtHourMin(r.releaseMinOfDay)}`,
          starts_in_min: Math.max(0, diffMin),
          impact: r.impact,
          categories: r.categories,
        });
        if (upcoming.length >= 3) break;
      }
    }
  }

  return {
    enabled,
    et_time_str: etTimeStr,
    active_pause: activePause,
    upcoming,
  };
}

export function isCategoryPausedByMacro(
  category: string,
  snap: MacroCalendarSnapshot
): { paused: boolean; reason?: string } {
  if (!snap.enabled || !snap.active_pause) {
    return { paused: false };
  }
  const p = snap.active_pause;
  const affected = p.categories === "all" || (Array.isArray(p.categories) && p.categories.includes(category));
  if (!affected) {
    return { paused: false };
  }
  return {
    paused: true,
    reason: `📰 Escudo Noticias Macro (${p.title_es}): entradas pausadas durante el latigazo inicial (reanuda en ${p.resume_in_sec}s).`,
  };
}
