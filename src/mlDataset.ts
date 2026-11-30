export const ML_DATASET_TIME_ZONE = "America/Chicago";

const calendarFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: ML_DATASET_TIME_ZONE,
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

export interface MlChicagoCalendar {
  day_key: string;
  day_of_week: number;
  hour: number;
  minute: number;
  is_weekend: boolean;
}

export function getMlChicagoCalendar(date: Date | number): MlChicagoCalendar {
  const value = typeof date === "number" ? new Date(date) : date;
  if (!Number.isFinite(value.getTime())) throw new Error("Invalid date for ML dataset calendar.");
  const parts = Object.fromEntries(calendarFormatter.formatToParts(value).map((part) => [part.type, part.value]));
  const weekday = parts.weekday;
  const dayOfWeek = weekdayNumbers[weekday];
  if (dayOfWeek === undefined) throw new Error(`Unsupported Chicago weekday: ${weekday}`);
  return {
    day_key: `${parts.year}-${parts.month}-${parts.day}`,
    day_of_week: dayOfWeek,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    is_weekend: dayOfWeek === 0 || dayOfWeek === 6,
  };
}

export function getMlChicagoSession(hour: number): string {
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) return "unknown";
  if (hour < 8) return "overnight";
  if (hour < 12) return "us_morning";
  if (hour < 17) return "us_afternoon";
  if (hour < 22) return "evening";
  return "overnight";
}

export interface MlQuoteSnapshot {
  yes_bid: number | null;
  yes_ask: number | null;
  no_bid: number | null;
  no_ask: number | null;
}

export interface MlQuoteValidation extends MlQuoteSnapshot {
  yes_spread_cents: number | null;
  no_spread_cents: number | null;
  yes_mid_prob: number | null;
  no_mid_prob: number | null;
  price_valid: boolean;
  invalid_reason: string | null;
}

export type MlBlockingFilterCategory = "ev" | "price" | "size" | "stop" | "target_shield" | "minutes" | "other";

export function classifyMlBlockingFilter(reason: string | null | undefined, mlFilterBlocked = false): MlBlockingFilterCategory | null {
  if (!reason && !mlFilterBlocked) return null;
  if (mlFilterBlocked) return "ev";
  const text = String(reason || "").toLowerCase();
  if (/minut|segund|ventana|cierre|faltan|1:30/.test(text)) return "minutes";
  if (/strike|target|escudo|colch[oó]n|atr|cushion/.test(text)) return "target_shield";
  if (/tama[nñ]o|liquidez|profundidad|contratos|saldo|balance/.test(text)) return "size";
  if (/stop|loss|p[eé]rdida/.test(text)) return "stop";
  if (/precio|ask|spread|cotiz|libro|banda/.test(text)) return "price";
  if (/\bev\b|ventaja|margen|rentab|filtro ml/.test(text)) return "ev";
  return "other";
}

export function validateMlQuotes(quotes: MlQuoteSnapshot): MlQuoteValidation {
  const normalized = {
    yes_bid: Number.isFinite(quotes.yes_bid) ? quotes.yes_bid : null,
    yes_ask: Number.isFinite(quotes.yes_ask) ? quotes.yes_ask : null,
    no_bid: Number.isFinite(quotes.no_bid) ? quotes.no_bid : null,
    no_ask: Number.isFinite(quotes.no_ask) ? quotes.no_ask : null,
  };
  const reasons: string[] = [];
  for (const [side, bid, ask] of [
    ["yes", normalized.yes_bid, normalized.yes_ask],
    ["no", normalized.no_bid, normalized.no_ask],
  ] as const) {
    if (bid === null || ask === null) {
      reasons.push(`${side}_quote_missing`);
    } else if (bid < 1 || ask > 99 || bid >= ask) {
      reasons.push(`${side}_quote_crossed_or_out_of_range`);
    }
  }
  const yesSpread =
    normalized.yes_bid !== null && normalized.yes_ask !== null
      ? normalized.yes_ask - normalized.yes_bid
      : null;
  const noSpread =
    normalized.no_bid !== null && normalized.no_ask !== null
      ? normalized.no_ask - normalized.no_bid
      : null;
  if (yesSpread === 0 || noSpread === 0) reasons.push("zero_spread_while_open");
  const yesMid =
    normalized.yes_bid !== null && normalized.yes_ask !== null
      ? (normalized.yes_bid + normalized.yes_ask) / 200
      : null;
  const noMid =
    normalized.no_bid !== null && normalized.no_ask !== null
      ? (normalized.no_bid + normalized.no_ask) / 200
      : null;
  if ((yesMid !== null && yesMid <= 0.01) || (noMid !== null && noMid <= 0.01)) {
    reasons.push("mid_at_or_below_one_cent");
  }
  return {
    ...normalized,
    yes_spread_cents: yesSpread,
    no_spread_cents: noSpread,
    yes_mid_prob: yesMid,
    no_mid_prob: noMid,
    price_valid: reasons.length === 0,
    invalid_reason: reasons.length ? reasons.join(";") : null,
  };
}

export interface MlQualityRecord {
  ticker: string;
  series_ticker: string;
  captured_at: string;
  close_time?: string | null;
  round_id?: string;
  seconds_left?: number | null;
  round_sequence?: number;
  round_started_at?: string | null;
  phase_bucket: string;
  features: number[];
  is_weekend?: boolean;
  yes_bid?: number | null;
  yes_ask?: number | null;
  no_bid?: number | null;
  no_ask?: number | null;
  yes_mid_prob?: number | null;
  spread_cents?: number | null;
  price_valid?: boolean;
  invalid_reason?: string | null;
  outcome_yes: 0 | 1 | null;
  resolved_at?: string | null;
  resolution_source?: string | null;
}

export interface MlQualityReport {
  generated_at: string;
  timezone: typeof ML_DATASET_TIME_ZONE;
  total_snapshots: number;
  phase_counts: Record<string, number>;
  series_counts: Record<string, number>;
  day_counts: Record<string, number>;
  day_phase_counts: Record<string, Record<string, number>>;
  invalid_prices_by_hour: Record<string, { total: number; invalid: number; invalid_pct: number }>;
  late_snapshots: number;
  observed_rounds: number;
  closed_rounds: number;
  closed_rounds_without_late: number;
  late_round_coverage_pct: number;
  late_sampling_gaps_seconds: {
    count: number;
    median: number | null;
    p90: number | null;
    max: number | null;
    over_10s: number;
  };
  minutes_left_histogram: Record<string, number>;
  yes_mid_prob_distribution: {
    count: number;
    min: number | null;
    p10: number | null;
    q1: number | null;
    median: number | null;
    q3: number | null;
    p90: number | null;
    max: number | null;
    below_0_05: number;
    bins: Record<string, number>;
  };
  spread_distribution: {
    count: number;
    min_cents: number | null;
    p10_cents: number | null;
    q1_cents: number | null;
    median_cents: number | null;
    q3_cents: number | null;
    p90_cents: number | null;
    max_cents: number | null;
    zero: number;
    bins: Record<string, number>;
  };
  invalid_prices: number;
  invalid_price_pct: number;
  pending_outcomes: number;
  pending_outcome_pct: number;
  pending_age_minutes: {
    median: number | null;
    p90: number | null;
    over_15m: number;
    over_60m: number;
    over_15m_pct: number;
    over_60m_pct: number;
  };
  pending_age_buckets: Record<string, { count: number; pct_of_pending: number }>;
  resolution_latency_minutes: { count: number; median: number | null; p90: number | null };
  weekend_counts: { weekend: number; weekday: number };
  weekend_mismatches: number;
  missing_round_start: number;
  checks: {
    has_late_snapshots: boolean;
    closed_rounds_have_late: boolean;
    invalid_price_rate_ok: boolean;
    hourly_invalid_price_rate_ok: boolean;
    weekend_timezone_consistent: boolean;
    pass: boolean;
  };
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function percentile(values: number[], fraction: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function getExactSecondsLeft(record: MlQualityRecord): number | null {
  if (record.seconds_left === null || record.seconds_left === undefined) return null;
  const exactSeconds = Number(record.seconds_left);
  if (Number.isFinite(exactSeconds)) return exactSeconds;
  return null;
}

function getMinutesLeft(record: MlQualityRecord): number | null {
  const exactSeconds = getExactSecondsLeft(record);
  if (exactSeconds !== null) return exactSeconds / 60;
  const featureMinutes = Number(record.features?.[1]);
  return Number.isFinite(featureMinutes) ? featureMinutes : null;
}

function distributionBins(values: number[], bins: Array<{ key: string; matches: (value: number) => boolean }>): Record<string, number> {
  return Object.fromEntries(bins.map(({ key, matches }) => [key, values.filter(matches).length]));
}

function isRecordPriceValid(record: MlQualityRecord): boolean {
  if (record.price_valid === false) return false;
  return validateMlQuotes(record as MlQuoteSnapshot).price_valid;
}

export function buildMlQualityReport(records: ReadonlyArray<MlQualityRecord>, nowMs = Date.now()): MlQualityReport {
  const phaseCounts: Record<string, number> = {};
  const seriesCounts: Record<string, number> = {};
  const dayCounts: Record<string, number> = {};
  const dayPhaseCounts: Record<string, Record<string, number>> = {};
  const hourlyCounts: Record<string, { total: number; invalid: number; invalid_pct: number }> = {};
  const histogram: Record<string, number> = {
    "late_<=1.5m": 0,
    "1.5-3.5m": 0,
    "3.5-8m": 0,
    "8-13.5m": 0,
    ">13.5m": 0,
    unknown: 0,
  };
  const mids: number[] = [];
  const spreads: number[] = [];
  const pendingAges: number[] = [];
  const resolutionLatencies: number[] = [];
  const lateSnapshotsByRound = new Map<string, number[]>();
  const rounds = new Map<string, { closed: boolean; hasLate: boolean }>();
  let invalidPrices = 0;
  let pending = 0;
  let lateSnapshots = 0;
  let weekend = 0;
  let weekday = 0;
  let weekendMismatches = 0;
  let missingRoundStart = 0;

  for (const record of records) {
    phaseCounts[record.phase_bucket] = (phaseCounts[record.phase_bucket] || 0) + 1;
    seriesCounts[record.series_ticker] = (seriesCounts[record.series_ticker] || 0) + 1;
    const capturedMs = Date.parse(record.captured_at);
    const calendar = getMlChicagoCalendar(capturedMs);
    dayCounts[calendar.day_key] = (dayCounts[calendar.day_key] || 0) + 1;
    const hourKey = `${calendar.day_key}T${String(calendar.hour).padStart(2, "0")}:00`;
    const hourCount = (hourlyCounts[hourKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
    hourCount.total++;
    const dailyPhases = (dayPhaseCounts[calendar.day_key] ||= {});
    dailyPhases[record.phase_bucket] = (dailyPhases[record.phase_bucket] || 0) + 1;
    const roundId = record.round_id || record.ticker;
    const round = rounds.get(roundId) || { closed: false, hasLate: false };
    const closeMs = record.close_time ? Date.parse(record.close_time) : NaN;
    if (record.outcome_yes !== null || (Number.isFinite(closeMs) && closeMs <= nowMs)) round.closed = true;
    const secondsLeft = getExactSecondsLeft(record);
    const isLateSnapshot =
      record.phase_bucket === "late" && secondsLeft !== null && secondsLeft >= 0 && secondsLeft < 90;
    if (isLateSnapshot) {
      lateSnapshots++;
      round.hasLate = true;
      const roundGaps = lateSnapshotsByRound.get(roundId) || [];
      roundGaps.push(capturedMs);
      lateSnapshotsByRound.set(roundId, roundGaps);
    }
    rounds.set(roundId, round);
    if (record.is_weekend === undefined ? calendar.is_weekend : record.is_weekend) weekend++;
    else weekday++;
    if (record.is_weekend !== undefined && record.is_weekend !== calendar.is_weekend) weekendMismatches++;
    if (!record.round_started_at) missingRoundStart++;

    const minutesLeft = getMinutesLeft(record);
    if (minutesLeft === null) histogram.unknown++;
    else if (minutesLeft < 0) histogram.unknown++;
    else if (minutesLeft <= 1.5) histogram["late_<=1.5m"]++;
    else if (minutesLeft <= 3.5) histogram["1.5-3.5m"]++;
    else if (minutesLeft < 8) histogram["3.5-8m"]++;
    else if (minutesLeft <= 13.5) histogram["8-13.5m"]++;
    else histogram[">13.5m"]++;

    if (isRecordPriceValid(record)) {
      if (Number.isFinite(record.yes_mid_prob)) mids.push(Number(record.yes_mid_prob));
      const spread = Number.isFinite(record.spread_cents)
        ? Number(record.spread_cents)
        : record.yes_bid !== undefined && record.yes_bid !== null && record.yes_ask !== undefined && record.yes_ask !== null
        ? record.yes_ask - record.yes_bid
        : null;
      if (spread !== null) spreads.push(spread);
    } else {
      invalidPrices++;
      hourCount.invalid++;
    }
    if (record.outcome_yes === null) {
      pending++;
      const ageStartMs = record.close_time && Number.isFinite(Date.parse(record.close_time))
        ? Date.parse(record.close_time)
        : capturedMs;
      if (Number.isFinite(ageStartMs)) pendingAges.push(Math.max(0, (nowMs - ageStartMs) / 60_000));
    } else if (record.resolved_at && record.close_time) {
      const closeTime = Date.parse(record.close_time);
      const resolvedTime = Date.parse(record.resolved_at);
      if (Number.isFinite(closeTime) && Number.isFinite(resolvedTime) && resolvedTime >= closeTime) {
        resolutionLatencies.push((resolvedTime - closeTime) / 60_000);
      }
    }
  }

  const total = records.length;
  const invalidPricePct = total ? (invalidPrices / total) * 100 : 0;
  for (const counts of Object.values(hourlyCounts)) {
    counts.invalid_pct = counts.total ? Number(((counts.invalid / counts.total) * 100).toFixed(2)) : 0;
  }
  const hourlyInvalidOk = Object.values(hourlyCounts).every((counts) => counts.invalid_pct <= 5);
  const pendingAgeMedian = median(pendingAges);
  const closedRounds = Array.from(rounds.values()).filter((round) => round.closed);
  const closedRoundsWithoutLate = closedRounds.filter((round) => !round.hasLate).length;
  const samplingGaps = Array.from(lateSnapshotsByRound.values()).flatMap((timestamps) => {
    timestamps.sort((a, b) => a - b);
    return timestamps.slice(1).map((capturedAt, index) => (capturedAt - timestamps[index]) / 1000);
  });
  const sortedMids = [...mids].sort((a, b) => a - b);
  const sortedSpreads = [...spreads].sort((a, b) => a - b);
  const pendingAgeBuckets = [
    { key: "under_15m", matches: (age: number) => age < 15 },
    { key: "15m_to_1h", matches: (age: number) => age >= 15 && age < 60 },
    { key: "1h_to_6h", matches: (age: number) => age >= 60 && age < 360 },
    { key: "over_6h", matches: (age: number) => age >= 360 },
  ];
  const bucketedPendingAges = Object.fromEntries(
    pendingAgeBuckets.map(({ key, matches }) => {
      const count = pendingAges.filter(matches).length;
      return [key, { count, pct_of_pending: pending ? Number(((count / pending) * 100).toFixed(2)) : 0 }];
    })
  );
  const checks = {
    has_late_snapshots: lateSnapshots > 0,
    closed_rounds_have_late: closedRoundsWithoutLate === 0,
    invalid_price_rate_ok: invalidPricePct <= 5,
    hourly_invalid_price_rate_ok: hourlyInvalidOk,
    weekend_timezone_consistent: weekendMismatches === 0,
    pass:
      lateSnapshots > 0 &&
      closedRoundsWithoutLate === 0 &&
      invalidPricePct <= 5 &&
      hourlyInvalidOk &&
      weekendMismatches === 0,
  };
  return {
    generated_at: new Date(nowMs).toISOString(),
    timezone: ML_DATASET_TIME_ZONE,
    total_snapshots: total,
    phase_counts: phaseCounts,
    series_counts: seriesCounts,
    day_counts: dayCounts,
    day_phase_counts: dayPhaseCounts,
    invalid_prices_by_hour: hourlyCounts,
    late_snapshots: lateSnapshots,
    observed_rounds: rounds.size,
    closed_rounds: closedRounds.length,
    closed_rounds_without_late: closedRoundsWithoutLate,
    late_round_coverage_pct: closedRounds.length
      ? Number((((closedRounds.length - closedRoundsWithoutLate) / closedRounds.length) * 100).toFixed(2))
      : 0,
    late_sampling_gaps_seconds: {
      count: samplingGaps.length,
      median: median(samplingGaps) === null ? null : Number(median(samplingGaps)!.toFixed(2)),
      p90: percentile(samplingGaps, 0.9) === null ? null : Number(percentile(samplingGaps, 0.9)!.toFixed(2)),
      max: samplingGaps.length ? Number(Math.max(...samplingGaps).toFixed(2)) : null,
      over_10s: samplingGaps.filter((gap) => gap > 10).length,
    },
    minutes_left_histogram: histogram,
    yes_mid_prob_distribution: {
      count: sortedMids.length,
      min: sortedMids[0] ?? null,
      p10: percentile(sortedMids, 0.1),
      q1: percentile(sortedMids, 0.25),
      median: median(sortedMids),
      q3: percentile(sortedMids, 0.75),
      p90: percentile(sortedMids, 0.9),
      max: percentile(sortedMids, 1),
      below_0_05: sortedMids.filter((value) => value < 0.05).length,
      bins: distributionBins(sortedMids, [
        { key: "under_0_05", matches: (value) => value < 0.05 },
        { key: "0_05_to_0_20", matches: (value) => value >= 0.05 && value < 0.2 },
        { key: "0_20_to_0_50", matches: (value) => value >= 0.2 && value < 0.5 },
        { key: "0_50_to_0_80", matches: (value) => value >= 0.5 && value < 0.8 },
        { key: "0_80_to_0_95", matches: (value) => value >= 0.8 && value < 0.95 },
        { key: "0_95_and_over", matches: (value) => value >= 0.95 },
      ]),
    },
    spread_distribution: {
      count: sortedSpreads.length,
      min_cents: sortedSpreads[0] ?? null,
      p10_cents: percentile(sortedSpreads, 0.1),
      q1_cents: percentile(sortedSpreads, 0.25),
      median_cents: median(sortedSpreads),
      q3_cents: percentile(sortedSpreads, 0.75),
      p90_cents: percentile(sortedSpreads, 0.9),
      max_cents: percentile(sortedSpreads, 1),
      zero: sortedSpreads.filter((value) => value === 0).length,
      bins: distributionBins(sortedSpreads, [
        { key: "zero", matches: (value) => value === 0 },
        { key: "1_to_2c", matches: (value) => value >= 1 && value <= 2 },
        { key: "3_to_5c", matches: (value) => value >= 3 && value <= 5 },
        { key: "6_to_10c", matches: (value) => value >= 6 && value <= 10 },
        { key: "over_10c", matches: (value) => value > 10 },
      ]),
    },
    invalid_prices: invalidPrices,
    invalid_price_pct: Number(invalidPricePct.toFixed(2)),
    pending_outcomes: pending,
    pending_outcome_pct: total ? Number(((pending / total) * 100).toFixed(2)) : 0,
    pending_age_minutes: {
      median: pendingAgeMedian === null ? null : Number(pendingAgeMedian.toFixed(2)),
      p90: percentile(pendingAges, 0.9) === null ? null : Number(percentile(pendingAges, 0.9)!.toFixed(2)),
      over_15m: pendingAges.filter((age) => age > 15).length,
      over_60m: pendingAges.filter((age) => age > 60).length,
      over_15m_pct: pending ? Number(((pendingAges.filter((age) => age > 15).length / pending) * 100).toFixed(2)) : 0,
      over_60m_pct: pending ? Number(((pendingAges.filter((age) => age > 60).length / pending) * 100).toFixed(2)) : 0,
    },
    pending_age_buckets: bucketedPendingAges,
    resolution_latency_minutes: {
      count: resolutionLatencies.length,
      median: median(resolutionLatencies) === null ? null : Number(median(resolutionLatencies)!.toFixed(2)),
      p90: percentile(resolutionLatencies, 0.9) === null ? null : Number(percentile(resolutionLatencies, 0.9)!.toFixed(2)),
    },
    weekend_counts: { weekend, weekday },
    weekend_mismatches: weekendMismatches,
    missing_round_start: missingRoundStart,
    checks,
  };
}

export function splitMlRecordsByRoundAndDay<T extends MlQualityRecord>(
  records: ReadonlyArray<T>,
  validationFraction = 0.25
): { train: T[]; validation: T[]; train_days: string[]; validation_days: string[] } {
  if (!Number.isFinite(validationFraction) || validationFraction <= 0 || validationFraction >= 1) {
    throw new Error("validationFraction must be between zero and one.");
  }
  const byDay = new Map<string, T[]>();
  for (const record of records) {
    const day = getMlChicagoCalendar(Date.parse(record.captured_at)).day_key;
    const rows = byDay.get(day) || [];
    rows.push(record);
    byDay.set(day, rows);
  }
  const days = Array.from(byDay.keys()).sort();
  if (days.length < 2) {
    return { train: [], validation: [], train_days: [], validation_days: days };
  }
  const validationDayCount = Math.max(1, Math.ceil(days.length * validationFraction));
  const splitIndex = Math.max(1, days.length - validationDayCount);
  const trainDaySet = new Set(days.slice(0, splitIndex));
  const validationDaySet = new Set(days.slice(splitIndex));

  while (true) {
    const trainRounds = new Set(
      Array.from(trainDaySet).flatMap((day) => (byDay.get(day) || []).map((r) => r.round_id || r.ticker))
    );
    const validationRounds = new Set(
      Array.from(validationDaySet).flatMap((day) => (byDay.get(day) || []).map((r) => r.round_id || r.ticker))
    );
    const overlap = new Set(Array.from(trainRounds).filter((roundId) => validationRounds.has(roundId)));
    if (!overlap.size) break;
    const daysToMove = Array.from(trainDaySet).filter((day) =>
      (byDay.get(day) || []).some((r) => overlap.has(r.round_id || r.ticker))
    );
    if (!daysToMove.length) break;
    for (const day of daysToMove) {
      trainDaySet.delete(day);
      validationDaySet.add(day);
    }
  }

  const train = days.filter((day) => trainDaySet.has(day)).flatMap((day) => byDay.get(day) || []);
  const validation = days.filter((day) => validationDaySet.has(day)).flatMap((day) => byDay.get(day) || []);
  const trainRoundIds = new Set(train.map((r) => r.round_id || r.ticker));
  if (validation.some((r) => trainRoundIds.has(r.round_id || r.ticker))) {
    throw new Error("ML validation split leaks a round_id across train and validation.");
  }
  return {
    train,
    validation,
    train_days: days.filter((day) => trainDaySet.has(day)),
    validation_days: days.filter((day) => validationDaySet.has(day)),
  };
}

export function selectLatestValidLateSnapshotPerRound<T extends MlQualityRecord>(records: ReadonlyArray<T>): T[] {
  const latest = new Map<string, T>();
  for (const record of records) {
    const secondsLeft = getExactSecondsLeft(record);
    if (
      record.phase_bucket !== "late" ||
      secondsLeft === null ||
      secondsLeft < 0 ||
      secondsLeft >= 90 ||
      record.outcome_yes === null ||
      record.price_valid === false ||
      !validateMlQuotes(record as MlQuoteSnapshot).price_valid
    ) {
      continue;
    }
    const roundId = record.round_id || record.ticker;
    const previous = latest.get(roundId);
    if (!previous || Date.parse(record.captured_at) > Date.parse(previous.captured_at)) latest.set(roundId, record);
  }
  return Array.from(latest.values()).sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
}
