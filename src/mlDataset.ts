import { getChicagoCalendar, REGIME_TIME_ZONE, type ChicagoCalendar } from "./regime.js";

export const ML_DATASET_TIME_ZONE = REGIME_TIME_ZONE;

export type MlChicagoCalendar = ChicagoCalendar;

export function getMlChicagoCalendar(date: Date | number): MlChicagoCalendar {
  return getChicagoCalendar(date);
}

export function getMlChicagoSession(hour: number): string {
  if (!Number.isFinite(hour) || hour < 0 || hour > 23) return "unknown";
  if (hour < 8) return "overnight";
  if (hour < 12) return "us_morning";
  if (hour < 17) return "us_afternoon";
  if (hour < 22) return "evening";
  return "overnight";
}

export type MlBookState = "two_sided" | "locked" | "one_sided" | "empty" | "invalid";
export type MlImputationSource = "market_last_price" | "one_sided_book_bound" | null;

export interface MlQuoteSnapshot {
  yes_bid: number | null;
  yes_ask: number | null;
  no_bid: number | null;
  no_ask: number | null;
  last_price_cents?: number | null;
  quote_source?: MlQuoteSource | string | null;
}

export interface MlQuoteValidation extends MlQuoteSnapshot {
  yes_spread_cents: number | null;
  no_spread_cents: number | null;
  yes_mid_prob: number | null;
  no_mid_prob: number | null;
  book_state: MlBookState;
  quotes_imputed: boolean;
  imputation_source: MlImputationSource;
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

/** Minimum resting bid (cents) required to impute a tight one-sided book bound without last_price. */
export const ML_ONE_SIDED_TIGHT_BID_MIN_CENTS = 85;
/** Maximum distance (cents) between resting bid and last_price_cents to trust market_last_price on a one-sided book. */
export const ML_ONE_SIDED_LAST_PRICE_MAX_GAP_CENTS = 15;

/**
 * Encodes the spread feature (cents) without conflating imputed one-sided books
 * with zero-spread locked books: two-sided/locked books use their measured spread,
 * while one-sided books encode the real resting-bid upper bound width (`100 - bid`).
 */
export function computeMlBookSpreadFeatureCents(
  validation: Pick<MlQuoteValidation, "book_state" | "yes_bid" | "no_bid" | "yes_spread_cents" | "no_spread_cents">
): number {
  if (validation.yes_spread_cents !== null || validation.no_spread_cents !== null) {
    return Math.max(validation.yes_spread_cents ?? 0, validation.no_spread_cents ?? 0);
  }
  if (validation.book_state === "one_sided") {
    const restingBid = validation.yes_bid ?? validation.no_bid;
    if (restingBid !== null && Number.isFinite(restingBid)) {
      return Math.max(1, Math.min(99, Math.round(100 - restingBid)));
    }
  }
  return 0;
}

export function validateMlQuotes(quotes: MlQuoteSnapshot): MlQuoteValidation {
  const toFinite = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const normalized = {
    yes_bid: toFinite(quotes.yes_bid),
    yes_ask: toFinite(quotes.yes_ask),
    no_bid: toFinite(quotes.no_bid),
    no_ask: toFinite(quotes.no_ask),
  };
  const rawLast = toFinite(quotes.last_price_cents);
  const lastPriceCents = rawLast !== null && rawLast >= 1 && rawLast <= 99 ? Math.round(rawLast) : null;

  const allMissing =
    normalized.yes_bid === null &&
    normalized.yes_ask === null &&
    normalized.no_bid === null &&
    normalized.no_ask === null;

  if (allMissing) {
    return {
      ...normalized,
      last_price_cents: lastPriceCents,
      yes_spread_cents: null,
      no_spread_cents: null,
      yes_mid_prob: null,
      no_mid_prob: null,
      book_state: "empty",
      quotes_imputed: false,
      imputation_source: null,
      price_valid: false,
      invalid_reason:
        "yes_quote_missing;yes_bid_missing;yes_ask_missing;no_quote_missing;no_bid_missing;no_ask_missing",
    };
  }

  // Case A: Honest one-sided Kalshi book (exactly one resting bid + its binary complement ask).
  // Never fabricates the missing executable ask and never uses model fair_yes_cents (no circularity).
  const yesOnlyOneSided =
    normalized.yes_bid !== null &&
    normalized.yes_bid >= 1 &&
    normalized.yes_bid <= 99 &&
    normalized.yes_ask === null &&
    normalized.no_bid === null &&
    (normalized.no_ask === null || normalized.no_ask === 100 - normalized.yes_bid);

  const noOnlyOneSided =
    normalized.no_bid !== null &&
    normalized.no_bid >= 1 &&
    normalized.no_bid <= 99 &&
    normalized.no_ask === null &&
    normalized.yes_bid === null &&
    (normalized.yes_ask === null || normalized.yes_ask === 100 - normalized.no_bid);

  if (yesOnlyOneSided) {
    const yesBid = normalized.yes_bid!;
    const noAsk = normalized.no_ask ?? 100 - yesBid;
    if (
      lastPriceCents !== null &&
      lastPriceCents >= yesBid &&
      lastPriceCents <= 99 &&
      lastPriceCents - yesBid <= ML_ONE_SIDED_LAST_PRICE_MAX_GAP_CENTS
    ) {
      const yesMid = Number((lastPriceCents / 100).toFixed(4));
      return {
        yes_bid: yesBid,
        yes_ask: null,
        no_bid: null,
        no_ask: noAsk,
        last_price_cents: lastPriceCents,
        yes_spread_cents: null,
        no_spread_cents: null,
        yes_mid_prob: yesMid,
        no_mid_prob: Number((1 - yesMid).toFixed(4)),
        book_state: "one_sided",
        quotes_imputed: true,
        imputation_source: "market_last_price",
        price_valid: true,
        invalid_reason: null,
      };
    }
    if (yesBid >= ML_ONE_SIDED_TIGHT_BID_MIN_CENTS) {
      const yesMid = Number(((yesBid + 100) / 200).toFixed(4));
      return {
        yes_bid: yesBid,
        yes_ask: null,
        no_bid: null,
        no_ask: noAsk,
        last_price_cents: lastPriceCents,
        yes_spread_cents: null,
        no_spread_cents: null,
        yes_mid_prob: yesMid,
        no_mid_prob: Number((1 - yesMid).toFixed(4)),
        book_state: "one_sided",
        quotes_imputed: true,
        imputation_source: "one_sided_book_bound",
        price_valid: true,
        invalid_reason: null,
      };
    }
    return {
      yes_bid: yesBid,
      yes_ask: null,
      no_bid: null,
      no_ask: noAsk,
      last_price_cents: lastPriceCents,
      yes_spread_cents: null,
      no_spread_cents: null,
      yes_mid_prob: null,
      no_mid_prob: null,
      book_state: "one_sided",
      quotes_imputed: false,
      imputation_source: null,
      price_valid: false,
      invalid_reason: "yes_quote_missing;yes_ask_missing;no_quote_missing;no_bid_missing",
    };
  }

  if (noOnlyOneSided) {
    const noBid = normalized.no_bid!;
    const yesAsk = normalized.yes_ask ?? 100 - noBid;
    if (
      lastPriceCents !== null &&
      lastPriceCents >= 1 &&
      lastPriceCents <= yesAsk &&
      yesAsk - lastPriceCents <= ML_ONE_SIDED_LAST_PRICE_MAX_GAP_CENTS
    ) {
      const yesMid = Number((lastPriceCents / 100).toFixed(4));
      return {
        yes_bid: null,
        yes_ask: yesAsk,
        no_bid: noBid,
        no_ask: null,
        last_price_cents: lastPriceCents,
        yes_spread_cents: null,
        no_spread_cents: null,
        yes_mid_prob: yesMid,
        no_mid_prob: Number((1 - yesMid).toFixed(4)),
        book_state: "one_sided",
        quotes_imputed: true,
        imputation_source: "market_last_price",
        price_valid: true,
        invalid_reason: null,
      };
    }
    if (noBid >= ML_ONE_SIDED_TIGHT_BID_MIN_CENTS) {
      const yesMid = Number((yesAsk / 200).toFixed(4));
      return {
        yes_bid: null,
        yes_ask: yesAsk,
        no_bid: noBid,
        no_ask: null,
        last_price_cents: lastPriceCents,
        yes_spread_cents: null,
        no_spread_cents: null,
        yes_mid_prob: yesMid,
        no_mid_prob: Number((1 - yesMid).toFixed(4)),
        book_state: "one_sided",
        quotes_imputed: true,
        imputation_source: "one_sided_book_bound",
        price_valid: true,
        invalid_reason: null,
      };
    }
    return {
      yes_bid: null,
      yes_ask: yesAsk,
      no_bid: noBid,
      no_ask: null,
      last_price_cents: lastPriceCents,
      yes_spread_cents: null,
      no_spread_cents: null,
      yes_mid_prob: null,
      no_mid_prob: null,
      book_state: "one_sided",
      quotes_imputed: false,
      imputation_source: null,
      price_valid: false,
      invalid_reason: "yes_quote_missing;yes_bid_missing;no_quote_missing;no_ask_missing",
    };
  }

  // Case B: Coherent locked book (punto 4): all four legs present from a coherent
  // non-mixed source, bid === ask on both sides, yes_bid + no_bid === 100, and both
  // mids strictly above 1¢ (excludes synthetic 1¢/99¢ artifacts and stale-vs-fresh mixes).
  const isCoherentLocked =
    quotes.quote_source !== "mixed" &&
    normalized.yes_bid !== null &&
    normalized.yes_ask !== null &&
    normalized.no_bid !== null &&
    normalized.no_ask !== null &&
    normalized.yes_bid === normalized.yes_ask &&
    normalized.no_bid === normalized.no_ask &&
    normalized.yes_bid + normalized.no_bid === 100 &&
    normalized.yes_bid >= 2 &&
    normalized.yes_bid <= 98;

  if (isCoherentLocked) {
    return {
      ...normalized,
      last_price_cents: lastPriceCents,
      yes_spread_cents: 0,
      no_spread_cents: 0,
      yes_mid_prob: normalized.yes_bid! / 100,
      no_mid_prob: normalized.no_bid! / 100,
      book_state: "locked",
      quotes_imputed: false,
      imputation_source: null,
      price_valid: true,
      invalid_reason: null,
    };
  }

  const reasons: string[] = [];
  for (const [side, bid, ask] of [
    ["yes", normalized.yes_bid, normalized.yes_ask],
    ["no", normalized.no_bid, normalized.no_ask],
  ] as const) {
    if (bid === null || ask === null) {
      reasons.push(`${side}_quote_missing`);
      // Per-field cause: the side token alone cannot tell which leg of the
      // book was empty (one-sided Kalshi books usually lack exactly one leg).
      if (bid === null) reasons.push(`${side}_bid_missing`);
      if (ask === null) reasons.push(`${side}_ask_missing`);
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
  const priceValid = reasons.length === 0;
  return {
    ...normalized,
    last_price_cents: lastPriceCents,
    yes_spread_cents: yesSpread,
    no_spread_cents: noSpread,
    yes_mid_prob: yesMid,
    no_mid_prob: noMid,
    book_state: priceValid ? "two_sided" : "invalid",
    quotes_imputed: false,
    imputation_source: null,
    price_valid: priceValid,
    invalid_reason: reasons.length ? reasons.join(";") : null,
  };
}

export type MlQuoteSource = "orderbook" | "analysis" | "mixed" | "complement" | "empty" | "http_error";

/**
 * One leg the coherence guard discarded because it made its side crossed.
 * `discarded_value` was the stale (analysis-sourced) price; `repaired_value`
 * is the re-derivation from the fresh opposite leg, or null when no coherent
 * re-derivation existed and the leg was left missing (still invalid, but for
 * the honest reason — missing, not crossed).
 */
export interface MlCoherenceRepair {
  leg: keyof MlQuoteSnapshot;
  discarded_value: number;
  repaired_value: number | null;
}

/**
 * Names the exact quote legs that are missing, for the per-cause invalid-price log.
 * Returns e.g. ["yes_ask", "no_bid"] or [] when the four legs are present.
 */
export function diagnoseMlQuoteGaps(quotes: MlQuoteSnapshot): string[] {
  const gaps: string[] = [];
  for (const field of ["yes_bid", "yes_ask", "no_bid", "no_ask"] as const) {
    const value = quotes[field];
    if (value === null || value === undefined || !Number.isFinite(value)) gaps.push(field);
  }
  return gaps;
}

/**
 * Merges the two quote sources a snapshot can carry — the live orderbook (the
 * freshest executable prices) and the analysis passthrough (which already fell
 * back to the market object's yes/no bid/ask fields) — and, as a last resort,
 * derives the missing legs from the Kalshi binary identity
 * `yes_ask = 100 - no_bid` / `no_ask = 100 - yes_bid` (and symmetrically
 * `yes_bid = 100 - no_ask` / `no_bid = 100 - yes_ask`). The identity is not
 * invented data: Kalshi's own book builders (`parseOrderbookSummary`,
 * `summarizeBookState`) derive asks exactly this way, because a YES ask IS the
 * complement of the best resting NO bid. A snapshot is still invalid when the
 * book is empty on both sides or crossed — validation is unchanged.
 *
 * quote_source records which path produced the quotes:
 * - "orderbook": all four legs came from the live book.
 * - "analysis": all four legs came from the analysis passthrough.
 * - "mixed": legs came from both sources, no derivation needed.
 * - "complement": at least one leg was derived from the opposite side.
 *
 * Coherence guard (30-nov-2026): a crossed side (bid >= ask) means the two
 * legs came from different instants — the fresh live book on one leg, a
 * stale market-object field on the other. The stale leg is the suspect: it is
 * discarded and re-derived from the fresh opposite leg when that yields a
 * coherent price; otherwise the leg is left missing (still invalid, but for
 * the honest reason). A side whose legs both come from the same source is
 * left alone: a crossed live book is the book guards' job (WS guard,
 * parseOrderbookSummary), and a locked book (bid == ask) is a real market
 * state the validator still marks invalid (punto 4, no tocado aquí).
 * `coherence_repairs` records every discarded leg so the caller can log it.
 */
export function resolveMlSnapshotQuotes(
  analysis: { yes_bid?: unknown; yes_ask?: unknown; no_bid?: unknown; no_ask?: unknown } | null | undefined,
  orderbook: { yes_bid?: unknown; yes_ask?: unknown; no_bid?: unknown; no_ask?: unknown } | null | undefined
): { quotes: MlQuoteSnapshot; quote_source: MlQuoteSource; coherence_repairs: MlCoherenceRepair[] } {
  const asCents = (value: unknown): number | null => {
    if (value === null || value === undefined || value === "") return null;
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const fields = ["yes_bid", "yes_ask", "no_bid", "no_ask"] as const;
  type LegField = (typeof fields)[number];
  type LegProvenance = "orderbook" | "analysis" | null;
  const fromOrderbook: Record<string, boolean> = {};
  // Provenance per leg: the live book is the fresh source, the analysis
  // passthrough is the older one (market-object fields, up to ~35 s old).
  // Derived legs inherit the provenance of the leg they were derived from,
  // so a leg derived from a stale leg can never count as fresh.
  const legSource: Record<LegField, LegProvenance> = {
    yes_bid: null,
    yes_ask: null,
    no_bid: null,
    no_ask: null,
  };
  const quotes: MlQuoteSnapshot = { yes_bid: null, yes_ask: null, no_bid: null, no_ask: null };
  for (const field of fields) {
    const obValue = asCents((orderbook as Record<string, unknown> | null | undefined)?.[field]);
    if (obValue !== null) {
      quotes[field] = obValue;
      fromOrderbook[field] = true;
      legSource[field] = "orderbook";
    } else {
      quotes[field] = asCents((analysis as Record<string, unknown> | null | undefined)?.[field]);
      if (quotes[field] !== null) legSource[field] = "analysis";
    }
  }
  const classifySource = (derivedAny: boolean): MlQuoteSource => {
    const presentFields = fields.filter((field) => quotes[field] !== null);
    if (presentFields.length === 0) return "empty";
    if (derivedAny) return "complement";
    const allFromOrderbook = presentFields.every((field) => fromOrderbook[field]);
    const allFromAnalysis = presentFields.every((field) => !fromOrderbook[field]);
    return allFromOrderbook ? "orderbook" : allFromAnalysis ? "analysis" : "mixed";
  };
  const derive = (target: LegField, source: LegField): boolean => {
    if (quotes[target] !== null || quotes[source] === null) return false;
    const derived = 100 - Number(quotes[source]);
    if (!Number.isFinite(derived) || derived < 1 || derived > 99) return false;
    quotes[target] = derived;
    legSource[target] = legSource[source];
    return true;
  };
  // Evaluate every derivation (no || short-circuit: each leg is independent).
  const derivedYesAsk = derive("yes_ask", "no_bid");
  const derivedNoAsk = derive("no_ask", "yes_bid");
  const derivedYesBid = derive("yes_bid", "no_ask");
  const derivedNoBid = derive("no_bid", "yes_ask");
  let derivedAny = derivedYesAsk || derivedNoAsk || derivedYesBid || derivedNoBid;
  let quoteSource = classifySource(derivedAny);

  // Coherence guard: decide every discard from the pre-repair provenance, so
  // one side's repair cannot change what the other side sees.
  const complementOf: Record<LegField, LegField> = {
    yes_ask: "no_bid",
    no_ask: "yes_bid",
    yes_bid: "no_ask",
    no_bid: "yes_ask",
  };
  const sides = [
    { bid: "yes_bid", ask: "yes_ask" },
    { bid: "no_bid", ask: "no_ask" },
  ] as const;
  const repairs: MlCoherenceRepair[] = [];
  for (const { bid, ask } of sides) {
    const bidValue = quotes[bid];
    const askValue = quotes[ask];
    if (bidValue === null || askValue === null || bidValue < askValue) continue;
    // Crossed side: repair only when exactly one leg is stale (analysis) and
    // the other is fresh (orderbook). Both fresh or both stale: leave as-is.
    const bidStale = legSource[bid] === "analysis";
    const askStale = legSource[ask] === "analysis";
    if (bidStale === askStale) continue;
    const staleLeg: LegField = bidStale ? bid : ask;
    const survivingLeg: LegField = bidStale ? ask : bid;
    const discardedValue = quotes[staleLeg];
    if (discardedValue === null) continue;
    // Discard the stale leg first; then try to re-derive it from the fresh
    // opposite leg (never from a leg derived from the discarded one: its
    // provenance is "analysis", so it cannot count as fresh).
    quotes[staleLeg] = null;
    legSource[staleLeg] = null;
    fromOrderbook[staleLeg] = false;
    let repairedValue: number | null = null;
    const opposite = complementOf[staleLeg];
    if (legSource[opposite] === "orderbook" && quotes[opposite] !== null) {
      const candidate = 100 - Number(quotes[opposite]);
      const survivingValue = quotes[survivingLeg];
      const coherent =
        Number.isFinite(candidate) &&
        candidate >= 1 &&
        candidate <= 99 &&
        survivingValue !== null &&
        (staleLeg === "yes_ask" || staleLeg === "no_ask" ? candidate > survivingValue : candidate < survivingValue);
      if (coherent) {
        repairedValue = candidate;
        quotes[staleLeg] = candidate;
        legSource[staleLeg] = "orderbook";
        fromOrderbook[staleLeg] = true;
        derivedAny = true;
      }
    }
    repairs.push({ leg: staleLeg, discarded_value: discardedValue, repaired_value: repairedValue });
  }
  if (repairs.length > 0) quoteSource = classifySource(derivedAny);
  return { quotes, quote_source: quoteSource, coherence_repairs: repairs };
}

/** Counts every invalid_reason token across records (the per-cause breakdown). */
export function summarizeMlInvalidReasons(
  records: ReadonlyArray<{ price_valid?: boolean; invalid_reason?: string | null }>
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    if (record.price_valid !== false && !record.invalid_reason) continue;
    const reason = record.invalid_reason;
    if (!reason) continue;
    for (const token of reason.split(";")) {
      const key = token.trim();
      if (key) counts[key] = (counts[key] || 0) + 1;
    }
  }
  return counts;
}

export const ML_ROUND_MS = 15 * 60_000;

const KALSHI_15M_TICKER_CLOSE_RE =
  /^KX[A-Z0-9]+15M-(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})(\d{2})(\d{2})(?:-|$)/;

const TICKER_MONTHS: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

const easternOffsetFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** UTC offset (ms) of America/New_York at the given UTC instant. */
function easternOffsetMs(utcMs: number): number {
  const parts = Object.fromEntries(
    easternOffsetFormatter.formatToParts(new Date(utcMs)).map((part) => [part.type, part.value])
  );
  const wallAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return wallAsUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Converts a wall-clock time in America/New_York to UTC milliseconds. */
function easternWallToUtcMs(year: number, month: number, day: number, hour: number, minute: number): number {
  const targetWallAsUtc = Date.UTC(year, month, day, hour, minute);
  // Fixed-point iteration from the target wall time (NOT from the previous
  // guess: the NY offset is constant inside a DST period, so guessing forward
  // from the previous guess diverges by one offset per step).
  let guess = targetWallAsUtc - easternOffsetMs(targetWallAsUtc);
  guess = targetWallAsUtc - easternOffsetMs(guess);
  return guess;
}

/**
 * Parses the close time embedded in a Kalshi 15m market ticker
 * (e.g. "KXGOLD15M-26NOV241245-45" -> 2026-11-24 12:45 America/New_York).
 * Kalshi publishes 15m tickers with the round's close wall time in ET.
 * Returns null when the ticker does not carry a parseable close time.
 */
export function parseKalshi15mTickerCloseMs(ticker: string): number | null {
  const match = KALSHI_15M_TICKER_CLOSE_RE.exec(String(ticker || "").trim().toUpperCase());
  if (!match) return null;
  const year = 2000 + Number(match[1]);
  const month = TICKER_MONTHS[match[2]];
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month === undefined || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const utcMs = easternWallToUtcMs(year, month, day, hour, minute);
  return Number.isFinite(utcMs) ? utcMs : null;
}

export interface MlRoundStartResolution {
  round_started_at: string | null;
  round_start_unknown: boolean;
  close_time: string | null;
}

/**
 * Reconstructs a round's start (close - 15 min) for one snapshot, in priority order:
 * 1. explicit close_time; 2. captured_at + seconds_left; 3. the close time embedded
 * in the market ticker — accepted ONLY when it falls inside the round that contains
 * captured_at (after capture, within 15 min + 2 min tolerance), so a misread of the
 * ticker convention (start vs close, ET vs UTC) can only skip the derivation, never
 * produce a wrong round_start.
 * When nothing reconstructs it, the record is marked round_start_unknown=true
 * explicitly instead of leaving round_started_at silently empty.
 */
export function resolveMlRoundStart(input: {
  ticker: string;
  captured_at: string;
  close_time?: string | null;
  seconds_left?: number | null;
}): MlRoundStartResolution {
  const capturedMs = Date.parse(String(input.captured_at || ""));
  const explicitCloseMs = input.close_time ? Date.parse(input.close_time) : NaN;
  let closeMs: number | null = Number.isFinite(explicitCloseMs) ? explicitCloseMs : null;
  if (closeMs === null && Number.isFinite(capturedMs)) {
    const rawSecondsLeft = input.seconds_left;
    const secondsLeft =
      rawSecondsLeft === null || rawSecondsLeft === undefined ? NaN : Number(rawSecondsLeft);
    if (Number.isFinite(secondsLeft) && secondsLeft >= -120 && secondsLeft <= ML_ROUND_MS / 1000 + 120) {
      closeMs = capturedMs + Math.round(secondsLeft * 1000);
    }
  }
  if (closeMs === null && Number.isFinite(capturedMs)) {
    const tickerCloseMs = parseKalshi15mTickerCloseMs(input.ticker);
    if (
      tickerCloseMs !== null &&
      tickerCloseMs > capturedMs &&
      tickerCloseMs <= capturedMs + ML_ROUND_MS + 120_000
    ) {
      closeMs = tickerCloseMs;
    }
  }
  if (closeMs === null || !Number.isFinite(capturedMs)) {
    return {
      round_started_at: null,
      round_start_unknown: true,
      close_time: Number.isFinite(explicitCloseMs) ? new Date(explicitCloseMs).toISOString() : null,
    };
  }
  return {
    round_started_at: new Date(closeMs - ML_ROUND_MS).toISOString(),
    round_start_unknown: false,
    close_time: new Date(closeMs).toISOString(),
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
  /** True when round_start could not be reconstructed from any source (explicit, not silent). */
  round_start_unknown?: boolean;
  quote_source?: string | null;
  phase_bucket: string;
  features: number[];
  is_weekend?: boolean;
  yes_bid?: number | null;
  yes_ask?: number | null;
  no_bid?: number | null;
  no_ask?: number | null;
  last_price_cents?: number | null;
  yes_mid_prob?: number | null;
  spread_cents?: number | null;
  book_state?: MlBookState | null;
  quotes_imputed?: boolean;
  imputation_source?: MlImputationSource;
  price_valid?: boolean;
  invalid_reason?: string | null;
  outcome_yes: 0 | 1 | null;
  resolved_at?: string | null;
  resolution_source?: string | null;
}

export interface MlInvalidBreakdownEntry {
  total: number;
  invalid: number;
  invalid_pct: number;
}

export interface MlSeriesInvalidBreakdownEntry extends MlInvalidBreakdownEntry {
  empty: number;
  one_sided: number;
}

export interface MlQualityReport {
  generated_at: string;
  timezone: typeof ML_DATASET_TIME_ZONE;
  total_snapshots: number;
  phase_counts: Record<string, number>;
  series_counts: Record<string, number>;
  day_counts: Record<string, number>;
  day_phase_counts: Record<string, Record<string, number>>;
  book_state_counts: Record<string, number>;
  imputed_snapshots: number;
  imputed_snapshot_pct: number;
  invalid_prices_by_hour: Record<string, MlInvalidBreakdownEntry>;
  invalid_by_phase: Record<string, MlInvalidBreakdownEntry>;
  invalid_by_source: Record<string, MlInvalidBreakdownEntry>;
  invalid_by_series: Record<string, MlSeriesInvalidBreakdownEntry>;
  recent_hour_key: string | null;
  recent_hour_invalid_reasons: Record<string, number>;
  recent_hour_invalid_by_phase: Record<string, MlInvalidBreakdownEntry>;
  recent_hour_invalid_by_source: Record<string, MlInvalidBreakdownEntry>;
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
  /** Per-cause breakdown of invalid_reason tokens (e.g. yes_ask_missing: 120). */
  invalid_reasons: Record<string, number>;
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
    recent_hour_invalid_price_rate_ok: boolean;
    recent_24h_invalid_price_rate_ok?: boolean;
    recent_24h_closed_rounds_have_late?: boolean;
    recent_24h_pass?: boolean;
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

function finalizeBreakdown(
  map: Record<string, MlInvalidBreakdownEntry>
): Record<string, MlInvalidBreakdownEntry> {
  for (const counts of Object.values(map)) {
    counts.invalid_pct = counts.total ? Number(((counts.invalid / counts.total) * 100).toFixed(2)) : 0;
  }
  return map;
}

export function isHistoricalBootstrapRecord(record: MlQualityRecord): boolean {
  if (record.quote_source === "historical_bootstrap") return true;
  const rAny = record as unknown as Record<string, unknown>;
  return (
    rAny.bot_decision === "WAIT" &&
    typeof record.resolved_at === "string" &&
    record.resolved_at.length > 0 &&
    record.resolved_at === record.close_time
  );
}

export function buildMlQualityReport(records: ReadonlyArray<MlQualityRecord>, nowMs = Date.now()): MlQualityReport {
  const phaseCounts: Record<string, number> = {};
  const seriesCounts: Record<string, number> = {};
  const dayCounts: Record<string, number> = {};
  const dayPhaseCounts: Record<string, Record<string, number>> = {};
  const bookStateCounts: Record<string, number> = {};
  const hourlyCounts: Record<string, MlInvalidBreakdownEntry> = {};
  const invalidByPhase: Record<string, MlInvalidBreakdownEntry> = {};
  const invalidBySource: Record<string, MlInvalidBreakdownEntry> = {};
  const invalidBySeries: Record<string, MlSeriesInvalidBreakdownEntry> = {};
  const hourlyReasons = new Map<string, Record<string, number>>();
  const hourlyByPhase = new Map<string, Record<string, MlInvalidBreakdownEntry>>();
  const hourlyBySource = new Map<string, Record<string, MlInvalidBreakdownEntry>>();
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
  const rounds = new Map<string, { closed: boolean; hasLate: boolean; hasLiveCapture: boolean }>();
  const recent24hCutoffMs = nowMs - 24 * 60 * 60_000;
  const recent24hHourlyCounts: Record<string, MlInvalidBreakdownEntry> = {};
  const recent24hRounds = new Map<string, { closed: boolean; hasLate: boolean; hasLiveCapture: boolean }>();
  let recent24hTotal = 0;
  let recent24hInvalid = 0;
  let recent24hLateSnapshots = 0;
  let recent24hWeekendMismatches = 0;
  let invalidPrices = 0;
  let imputedSnapshots = 0;
  const invalidReasons: Record<string, number> = {};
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
    const isRecent24h = Number.isFinite(capturedMs) && capturedMs >= recent24hCutoffMs;
    const calendar = getMlChicagoCalendar(capturedMs);
    dayCounts[calendar.day_key] = (dayCounts[calendar.day_key] || 0) + 1;
    const hourKey = `${calendar.day_key}T${String(calendar.hour).padStart(2, "0")}:00`;
    const hourCount = (hourlyCounts[hourKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
    hourCount.total++;
    let recentHourBucket: MlInvalidBreakdownEntry | null = null;
    if (isRecent24h) {
      recent24hTotal++;
      recentHourBucket = (recent24hHourlyCounts[hourKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
      recentHourBucket.total++;
    }
    const dailyPhases = (dayPhaseCounts[calendar.day_key] ||= {});
    dailyPhases[record.phase_bucket] = (dailyPhases[record.phase_bucket] || 0) + 1;

    const quoteEval = validateMlQuotes(record as MlQuoteSnapshot);
    const bookState = record.book_state || quoteEval.book_state;
    bookStateCounts[bookState] = (bookStateCounts[bookState] || 0) + 1;
    const isImputed = record.quotes_imputed ?? quoteEval.quotes_imputed;
    if (isImputed) imputedSnapshots++;

    const phaseKey = record.phase_bucket || "unknown";
    const sourceKey =
      record.quote_source ||
      (bookState === "empty" ? "empty" : "unknown");
    const seriesKey = record.series_ticker || "unknown";

    const phaseEntry = (invalidByPhase[phaseKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
    phaseEntry.total++;
    const sourceEntry = (invalidBySource[sourceKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
    sourceEntry.total++;
    const seriesEntry = (invalidBySeries[seriesKey] ||= {
      total: 0,
      invalid: 0,
      invalid_pct: 0,
      empty: 0,
      one_sided: 0,
    });
    seriesEntry.total++;
    if (bookState === "empty") seriesEntry.empty++;
    if (bookState === "one_sided") seriesEntry.one_sided++;

    let hrPhaseMap = hourlyByPhase.get(hourKey);
    if (!hrPhaseMap) {
      hrPhaseMap = {};
      hourlyByPhase.set(hourKey, hrPhaseMap);
    }
    const hrPhaseEntry = (hrPhaseMap[phaseKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
    hrPhaseEntry.total++;

    let hrSourceMap = hourlyBySource.get(hourKey);
    if (!hrSourceMap) {
      hrSourceMap = {};
      hourlyBySource.set(hourKey, hrSourceMap);
    }
    const hrSourceEntry = (hrSourceMap[sourceKey] ||= { total: 0, invalid: 0, invalid_pct: 0 });
    hrSourceEntry.total++;

    const roundId = record.round_id || record.ticker;
    const isHistBootstrap = isHistoricalBootstrapRecord(record);
    const round = rounds.get(roundId) || { closed: false, hasLate: false, hasLiveCapture: false };
    if (!isHistBootstrap) round.hasLiveCapture = true;
    const closeMs = record.close_time ? Date.parse(record.close_time) : NaN;
    if (record.outcome_yes !== null || (Number.isFinite(closeMs) && closeMs <= nowMs)) round.closed = true;
    const secondsLeft = getExactSecondsLeft(record);
    const isLateSnapshot =
      record.phase_bucket === "late" && secondsLeft !== null && secondsLeft >= 0 && secondsLeft < 90;
    if (isLateSnapshot) {
      lateSnapshots++;
      round.hasLate = true;
      if (isRecent24h) recent24hLateSnapshots++;
      if (!isHistBootstrap) {
        const roundGaps = lateSnapshotsByRound.get(roundId) || [];
        roundGaps.push(capturedMs);
        lateSnapshotsByRound.set(roundId, roundGaps);
      }
    }
    rounds.set(roundId, round);
    if (isRecent24h) {
      const r24 = recent24hRounds.get(roundId) || { closed: false, hasLate: false, hasLiveCapture: false };
      if (!isHistBootstrap) r24.hasLiveCapture = true;
      if (round.closed) r24.closed = true;
      if (isLateSnapshot) r24.hasLate = true;
      recent24hRounds.set(roundId, r24);
    }
    if (record.is_weekend === undefined ? calendar.is_weekend : record.is_weekend) weekend++;
    else weekday++;
    if (record.is_weekend !== undefined && record.is_weekend !== calendar.is_weekend) {
      weekendMismatches++;
      if (isRecent24h) recent24hWeekendMismatches++;
    }
    // Explicitly-marked unknown round starts are not "missing": the collector
    // already proved no source can reconstruct them; only silent nulls count.
    if (!record.round_started_at && !record.round_start_unknown) missingRoundStart++;

    const minutesLeft = getMinutesLeft(record);
    if (minutesLeft === null) histogram.unknown++;
    else if (minutesLeft < 0) histogram.unknown++;
    else if (minutesLeft <= 1.5) histogram["late_<=1.5m"]++;
    else if (minutesLeft <= 3.5) histogram["1.5-3.5m"]++;
    else if (minutesLeft < 8) histogram["3.5-8m"]++;
    else if (minutesLeft <= 13.5) histogram["8-13.5m"]++;
    else histogram[">13.5m"]++;

    if (isRecordPriceValid(record)) {
      const midVal =
        Number.isFinite(record.yes_mid_prob) && record.yes_mid_prob !== null
          ? Number(record.yes_mid_prob)
          : quoteEval.yes_mid_prob;
      if (midVal !== null && Number.isFinite(midVal)) mids.push(midVal);
      const spread = Number.isFinite(record.spread_cents) && record.spread_cents !== null
        ? Number(record.spread_cents)
        : record.yes_bid !== undefined && record.yes_bid !== null && record.yes_ask !== undefined && record.yes_ask !== null
        ? record.yes_ask - record.yes_bid
        : null;
      if (spread !== null) spreads.push(spread);
    } else {
      invalidPrices++;
      hourCount.invalid++;
      if (isRecent24h) {
        recent24hInvalid++;
        if (recentHourBucket) recentHourBucket.invalid++;
      }
      phaseEntry.invalid++;
      sourceEntry.invalid++;
      seriesEntry.invalid++;
      hrPhaseEntry.invalid++;
      hrSourceEntry.invalid++;
      const reason = quoteEval.invalid_reason || record.invalid_reason || "";
      let hrReasonCounts = hourlyReasons.get(hourKey);
      if (!hrReasonCounts) {
        hrReasonCounts = {};
        hourlyReasons.set(hourKey, hrReasonCounts);
      }
      for (const token of reason.split(";")) {
        const key = token.trim();
        if (key) {
          invalidReasons[key] = (invalidReasons[key] || 0) + 1;
          hrReasonCounts[key] = (hrReasonCounts[key] || 0) + 1;
        }
      }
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
  finalizeBreakdown(hourlyCounts);
  finalizeBreakdown(invalidByPhase);
  finalizeBreakdown(invalidBySource);
  for (const counts of Object.values(invalidBySeries)) {
    counts.invalid_pct = counts.total ? Number(((counts.invalid / counts.total) * 100).toFixed(2)) : 0;
  }
  const sortedHourKeys = Object.keys(hourlyCounts).sort();
  const recentHourKey = sortedHourKeys.length ? sortedHourKeys[sortedHourKeys.length - 1] : null;
  const recentHourInvalidReasons = recentHourKey ? hourlyReasons.get(recentHourKey) || {} : {};
  const recentHourInvalidByPhase = recentHourKey ? finalizeBreakdown(hourlyByPhase.get(recentHourKey) || {}) : {};
  const recentHourInvalidBySource = recentHourKey ? finalizeBreakdown(hourlyBySource.get(recentHourKey) || {}) : {};
  const recentHourInvalidOk = recentHourKey ? hourlyCounts[recentHourKey].invalid_pct <= 5 : true;
  const hourlyInvalidOk = Object.values(hourlyCounts).every((counts) => counts.invalid_pct <= 5);
  const pendingAgeMedian = median(pendingAges);
  const closedRounds = Array.from(rounds.values()).filter((round) => round.closed && round.hasLiveCapture);
  const closedRoundsWithoutLate = closedRounds.filter((round) => !round.hasLate).length;
  const liveLateCoveragePct = closedRounds.length
    ? ((closedRounds.length - closedRoundsWithoutLate) / closedRounds.length) * 100
    : 100;
  const closedRoundsHaveLate =
    closedRounds.length < 6 ? closedRoundsWithoutLate === 0 : liveLateCoveragePct >= 75;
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
  finalizeBreakdown(recent24hHourlyCounts);
  const recent24hInvalidPct = recent24hTotal ? (recent24hInvalid / recent24hTotal) * 100 : 0;
  const recent24hHourlyInvalidOk = Object.values(recent24hHourlyCounts).every((counts) => counts.invalid_pct <= 5);
  const recent24hLiveClosedRounds = Array.from(recent24hRounds.values()).filter((round) => round.closed && round.hasLiveCapture);
  const recent24hClosedRoundsWithoutLate = recent24hLiveClosedRounds.filter((round) => !round.hasLate).length;
  const recent24hLiveCoveragePct = recent24hLiveClosedRounds.length
    ? ((recent24hLiveClosedRounds.length - recent24hClosedRoundsWithoutLate) / recent24hLiveClosedRounds.length) * 100
    : 100;
  const recent24hInvalidOk = recent24hInvalidPct <= 5 && recent24hHourlyInvalidOk;
  const recent24hClosedRoundsHaveLate =
    recent24hLiveClosedRounds.length < 6
      ? recent24hClosedRoundsWithoutLate === 0
      : recent24hLiveCoveragePct >= 75;
  const recent24hPass =
    recent24hTotal > 0 &&
    (recent24hLateSnapshots > 0 || (recent24hLiveClosedRounds.length === 0 && lateSnapshots > 0)) &&
    recent24hClosedRoundsHaveLate &&
    recent24hInvalidOk &&
    recent24hWeekendMismatches === 0;
  const fullPass =
    lateSnapshots > 0 &&
    closedRoundsHaveLate &&
    invalidPricePct <= 5 &&
    hourlyInvalidOk &&
    weekendMismatches === 0;
  // When historical >24h rows coexist with a clean rolling 24h window, do not let
  // expired legacy rows permanently fail live dataset readiness.
  const hasLegacyAndRecentSplit = recent24hTotal > 0 && total > recent24hTotal;
  const checks = {
    has_late_snapshots: lateSnapshots > 0,
    closed_rounds_have_late: closedRoundsHaveLate,
    invalid_price_rate_ok: invalidPricePct <= 5,
    hourly_invalid_price_rate_ok: hourlyInvalidOk,
    recent_hour_invalid_price_rate_ok: recentHourInvalidOk,
    recent_24h_invalid_price_rate_ok: recent24hInvalidOk,
    recent_24h_closed_rounds_have_late: recent24hClosedRoundsHaveLate,
    recent_24h_pass: recent24hPass,
    weekend_timezone_consistent: weekendMismatches === 0,
    pass: hasLegacyAndRecentSplit ? recent24hPass : fullPass,
  };
  return {
    generated_at: new Date(nowMs).toISOString(),
    timezone: ML_DATASET_TIME_ZONE,
    total_snapshots: total,
    phase_counts: phaseCounts,
    series_counts: seriesCounts,
    day_counts: dayCounts,
    day_phase_counts: dayPhaseCounts,
    book_state_counts: bookStateCounts,
    imputed_snapshots: imputedSnapshots,
    imputed_snapshot_pct: total ? Number(((imputedSnapshots / total) * 100).toFixed(2)) : 0,
    invalid_prices_by_hour: hourlyCounts,
    invalid_by_phase: invalidByPhase,
    invalid_by_source: invalidBySource,
    invalid_by_series: invalidBySeries,
    recent_hour_key: recentHourKey,
    recent_hour_invalid_reasons: recentHourInvalidReasons,
    recent_hour_invalid_by_phase: recentHourInvalidByPhase,
    recent_hour_invalid_by_source: recentHourInvalidBySource,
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
    invalid_reasons: invalidReasons,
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

export function selectLatestValidLateSnapshotPerRound<T extends MlQualityRecord>(
  records: ReadonlyArray<T>,
  opts?: { excludeImputed?: boolean }
): T[] {
  const excludeImputed = Boolean(opts?.excludeImputed);
  const latest = new Map<string, T>();
  for (const record of records) {
    const secondsLeft = getExactSecondsLeft(record);
    if (
      record.phase_bucket !== "late" ||
      secondsLeft === null ||
      secondsLeft < 0 ||
      secondsLeft >= 90 ||
      record.outcome_yes === null ||
      record.price_valid === false
    ) {
      continue;
    }
    const quoteEval = validateMlQuotes(record as MlQuoteSnapshot);
    if (!quoteEval.price_valid) continue;
    if (
      excludeImputed &&
      (record.quotes_imputed === true ||
        record.book_state === "one_sided" ||
        quoteEval.quotes_imputed ||
        quoteEval.book_state === "one_sided")
    ) {
      continue;
    }
    const roundId = record.round_id || record.ticker;
    const previous = latest.get(roundId);
    if (!previous || Date.parse(record.captured_at) > Date.parse(previous.captured_at)) latest.set(roundId, record);
  }
  return Array.from(latest.values()).sort((a, b) => Date.parse(a.captured_at) - Date.parse(b.captured_at));
}
