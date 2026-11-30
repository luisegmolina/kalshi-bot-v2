/**
 * regime.ts — Régimen semana / fin de semana (America/Chicago).
 *
 * El mercado se comporta distinto de lunes a viernes que en fin de semana
 * (lo señaló Luis el 30-nov-2026: el walk-forward mezclaba un test en
 * sábado con entrenamiento casi todo de días de semana y el veredicto era
 * ruido). Por eso TODO lo que separa por régimen — backtest, ranking,
 * walk-forward, jerarquía de cambio de perfil y prompt de Gemini — lee de
 * este módulo y de ningún otro cálculo de día de semana.
 *
 * REGLA DE ZONA HORARIA: el día SIEMPRE se calcula en America/Chicago
 * con Intl.DateTimeFormat. Nunca se usa la fecha UTC (un lunes 00:30 UTC
 * es domingo noche en Chicago) ni la zona local del servidor.
 *
 * - Fin de semana = sábado y domingo.
 * - Días de semana = lunes a viernes.
 */
export const REGIME_TIME_ZONE = "America/Chicago";

export type Regime = "weekday" | "weekend";

/** Filtro de régimen para backtest/ranking: "all" = sin filtrar (mezclado). */
export type RegimeFilter = "all" | Regime;

export const REGIME_FILTERS: readonly RegimeFilter[] = ["all", "weekday", "weekend"];

const calendarFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: REGIME_TIME_ZONE,
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const weekdayNumbers: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ChicagoCalendar {
  /** Día en Chicago, "YYYY-MM-DD". */
  day_key: string;
  /** 0 = domingo … 6 = sábado. */
  day_of_week: number;
  hour: number;
  minute: number;
  is_weekend: boolean;
}

const MAX_CHICAGO_CALENDAR_CACHE_MINUTES = 6_000;
const chicagoCalendarByMinute = new Map<number, Readonly<ChicagoCalendar>>();

/**
 * Partes del calendario en America/Chicago para un instante dado.
 * Acepta ms desde epoch o Date. Es la ÚNICA fuente de día de semana del
 * bot: mlDataset.ts la reutiliza para su `is_weekend`.
 */
export function getChicagoCalendar(timestampMs: number | Date): ChicagoCalendar {
  const ms = timestampMs instanceof Date ? timestampMs.getTime() : Number(timestampMs);
  if (!Number.isFinite(ms)) throw new Error("Invalid date for Chicago calendar.");
  const minuteBucket = Math.floor(ms / 60_000);
  const cached = chicagoCalendarByMinute.get(minuteBucket);
  if (cached) {
    return { ...cached };
  }
  const value = new Date(minuteBucket * 60_000);
  let weekday = "";
  let year = "";
  let month = "";
  let day = "";
  let hourStr = "";
  let minuteStr = "";
  for (const part of calendarFormatter.formatToParts(value)) {
    switch (part.type) {
      case "weekday":
        weekday = part.value;
        break;
      case "year":
        year = part.value;
        break;
      case "month":
        month = part.value;
        break;
      case "day":
        day = part.value;
        break;
      case "hour":
        hourStr = part.value;
        break;
      case "minute":
        minuteStr = part.value;
        break;
    }
  }
  const dayOfWeek = weekdayNumbers[weekday];
  if (dayOfWeek === undefined) throw new Error(`Unsupported Chicago weekday: ${weekday}`);
  const result: ChicagoCalendar = {
    day_key: `${year}-${month}-${day}`,
    day_of_week: dayOfWeek,
    hour: Number(hourStr) % 24,
    minute: Number(minuteStr),
    is_weekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
  if (chicagoCalendarByMinute.size >= MAX_CHICAGO_CALENDAR_CACHE_MINUTES) {
    const oldest = chicagoCalendarByMinute.keys().next().value;
    if (oldest !== undefined) chicagoCalendarByMinute.delete(oldest);
  }
  chicagoCalendarByMinute.set(minuteBucket, Object.freeze(result));
  return { ...result };
}

/** Día de semana en Chicago (0 = domingo … 6 = sábado). */
export function getChicagoDayOfWeek(timestampMs: number | Date): number {
  return getChicagoCalendar(timestampMs).day_of_week;
}

/** Clave de día en Chicago ("YYYY-MM-DD"). */
export function getChicagoDayKey(timestampMs: number | Date): string {
  return getChicagoCalendar(timestampMs).day_key;
}

/** Régimen de un instante: "weekend" sábado/domingo, "weekday" lunes-viernes. */
export function getRegime(timestampMs: number | Date): Regime {
  return getChicagoCalendar(timestampMs).is_weekend ? "weekend" : "weekday";
}

/** true si el instante cae en sábado o domingo en America/Chicago. */
export function isWeekend(timestampMs: number | Date): boolean {
  return getChicagoCalendar(timestampMs).is_weekend;
}

export function regimeLabelES(regime: Regime | RegimeFilter): string {
  if (regime === "weekend") return "fin de semana (sábado y domingo)";
  if (regime === "weekday") return "días de semana (lunes a viernes)";
  return "todos los días (mezclado)";
}

export function regimeLabelEN(regime: Regime | RegimeFilter): string {
  if (regime === "weekend") return "weekend (Saturday and Sunday)";
  if (regime === "weekday") return "weekdays (Monday to Friday)";
  return "all days (mixed)";
}

/** Valida un filtro de régimen llegado por API; devuelve el fallback si no es válido. */
export function parseRegimeFilter(value: unknown, fallback: RegimeFilter = "weekday"): RegimeFilter {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "all" || raw === "weekday" || raw === "weekend") return raw;
  return fallback;
}

export function isRegimeFilter(value: unknown): value is RegimeFilter {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "all" || raw === "weekday" || raw === "weekend";
}
