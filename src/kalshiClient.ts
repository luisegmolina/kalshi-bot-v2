import crypto from "crypto";
import { createRequire } from "module";
import { KalshiWsStream } from "./kalshiWs.js";
import { resolveKalshiApiBaseUrl } from "./kalshiEndpoints.js";

export const DEMO_BASE_URL = resolveKalshiApiBaseUrl("demo");
export const LIVE_BASE_URL = resolveKalshiApiBaseUrl("live");

const NATIVE_FETCH = globalThis.fetch;
const KALSHI_KEEPALIVE_DISPATCHER: unknown = (() => {
  if (process.env.NODE_ENV === "test") return undefined;
  try {
    const req = createRequire(import.meta.url);
    const undiciMod = req("undici");
    if (undiciMod && typeof undiciMod.Agent === "function") {
      return new undiciMod.Agent({
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 90_000,
        connections: 12,
        pipelining: 1,
        connect: { timeout: 2_000 },
      });
    }
  } catch {}
  return undefined;
})();

export interface ParsedRestingOrder {
  order_id: string;
  client_order_id: string;
  ticker: string;
  side: "yes" | "no";
  action: "buy" | "sell";
  book_side: "bid" | "ask";
  remaining_count: number;
  filled_count: number;
  total_count: number;
  price_cents: number | null;
  exchange_index: number | null;
  status: string;
}

export interface FastOrderResult {
  client_order_id: string;
  order_id: string;
  filled: number;
  remaining: number;
  avg_price_cents: number;
  status: string;
  exchange_index: number | null;
  latency_ms: number;
  response: any;
}

export interface AmendOrderParams {
  ticker: string;
  side: "yes" | "no";
  action: "buy" | "sell";
  priceCents: number;
  remainingCount: number;
  filledCount?: number;
  clientOrderId?: string;
  exchangeIndex?: number | null;
  fallbackCancelReplace?: boolean;
}

export interface KalshiShardBalance {
  exchange_index: number;
  balance_usd: number;
}

export interface KalshiBalanceDetails {
  balance_usd: number;
  balance_cents: number;
  portfolio_value_usd: number | null;
  balance_breakdown: any[] | null;
  shards?: KalshiShardBalance[];
  updated_ts: number | null;
  fetched_at: string;
}

const CRYPTO_SHARD_2_PREFIXES = new Set([
  "KXBTC15M",
  "KXETH15M",
  "KXSOL15M",
  "KXXRP15M",
  "KXDOGE15M",
  "KXBNB15M",
  "KXHYPE15M",
  "KXADA15M",
  "KXAVAX15M",
  "KXLINK15M",
  "KXLTC15M",
  "KXZEC15M",
  "KXDOT15M",
  "KXNEAR15M",
  "KXSUI15M",
  "KXUNI15M",
  "KXXLM15M",
  "KXBCH15M",
  "KXAPT15M",
  "KXSHIBA15M",
  "KXPEPE15M",
  "KXBONK15M",
  "KXTRUMP15M",
  "KXTON15M",
]);

export function parseKalshiShardBreakdown(rawBreakdown: any[] | null | undefined, totalBalanceUsd?: number): KalshiShardBalance[] {
  if (!Array.isArray(rawBreakdown) || rawBreakdown.length === 0) return [];
  const rawNums = rawBreakdown.map((item) => ({
    idx: Math.trunc(Number(item?.exchange_index ?? 0)),
    raw: item?.balance ?? item?.balance_dollars ?? 0,
  }));
  const anyDecimalString = rawNums.some((x) => typeof x.raw === "string" && x.raw.includes("."));
  const rawSum = rawNums.reduce((acc, x) => acc + (Number(x.raw) || 0), 0);
  // Kalshi returns fixed-point dollar strings like "470.2355" in V2 balance_breakdown; handle integer cents too if encountered
  const treatAsCents =
    !anyDecimalString &&
    totalBalanceUsd !== undefined &&
    totalBalanceUsd > 0 &&
    Math.abs(rawSum - totalBalanceUsd * 100) < Math.abs(rawSum - totalBalanceUsd);

  return rawNums
    .filter((x) => Number.isFinite(x.idx) && x.idx >= 0)
    .map((x) => {
      const val = Number(x.raw) || 0;
      const usd = treatAsCents ? val / 100 : val;
      return {
        exchange_index: x.idx,
        balance_usd: Number(Math.max(0, usd).toFixed(4)),
      };
    });
}

export function inferTargetShardForTicker(ticker: string, knownSeriesShards?: ReadonlyMap<string, number>): number {
  const up = String(ticker || "").trim().toUpperCase();
  const seriesPrefix = up.split("-")[0];
  if (knownSeriesShards && knownSeriesShards.has(seriesPrefix)) {
    return knownSeriesShards.get(seriesPrefix)!;
  }
  if (CRYPTO_SHARD_2_PREFIXES.has(seriesPrefix)) {
    return 2;
  }
  return 0;
}

export interface KalshiWireTelemetryEvent {
  mode: string;
  method: string;
  path: string;
  status_code: number | null;
  ok: boolean;
  latency_ms: number;
  retry_count?: number;
  degraded_fallback?: boolean;
  request_body?: any;
  response_raw?: string;
  error_message?: string;
  balance_details?: KalshiBalanceDetails | null;
}

let kalshiTelemetryHook: ((ev: KalshiWireTelemetryEvent) => void) | null = null;

export function setKalshiTelemetryHook(fn: ((ev: KalshiWireTelemetryEvent) => void) | null): void {
  kalshiTelemetryHook = fn;
}

export interface AmendOrderResult {
  ok: boolean;
  order_id: string;
  client_order_id: string;
  price_cents: number;
  remaining_count: number;
  total_count: number;
  amended: boolean;
  noop?: boolean;
  replaced?: boolean;
  latency_ms: number;
  response: any;
}

/**
 * Maps human (YES/NO + BUY/SELL + cents) into Kalshi Trade API v2 single-book event order fields.
 * Kalshi V2 Events Order Book is quoted in YES-price space:
 * - Buy YES @ p   => side="bid", price=p
 * - Sell YES @ p  => side="ask", price=p
 * - Buy NO @ p    => side="ask", price=(100 - p)
 * - Sell NO @ p   => side="bid", price=(100 - p)
 */
export function toEventBookOrder(
  side: "yes" | "no",
  action: "buy" | "sell",
  priceCents: number
): { bookSide: "bid" | "ask"; priceDollars: string; execCents: number } {
  if (side !== "yes" && side !== "no") {
    throw new Error("Lado inválido (usa yes o no).");
  }
  if (action !== "buy" && action !== "sell") {
    throw new Error("Acción inválida (usa buy o sell).");
  }
  const execCents = Math.max(1, Math.min(99, Math.trunc(priceCents)));
  const bookSide: "bid" | "ask" =
    (side === "yes" && action === "buy") || (side === "no" && action === "sell") ? "bid" : "ask";
  const yesSpaceCents = side === "yes" ? execCents : 100 - execCents;
  const priceDollars = (yesSpaceCents / 100).toFixed(4);
  return { bookSide, priceDollars, execCents };
}

export function isInsufficientBalanceOrShardError(raw: unknown): boolean {
  const hay = (raw instanceof Error ? raw.message : String(raw || "")).toLowerCase();
  return (
    hay.includes("insufficient_shard_balance") ||
    hay.includes("insufficient shard balance") ||
    hay.includes("insufficient_balance") ||
    hay.includes("insufficient balance") ||
    hay.includes("insufficient funds") ||
    hay.includes("not enough balance")
  );
}

function sanitizeKalshiWireText(txt: string, status: number): string {
  const trimmed = String(txt || "").trim();
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    return `CloudFront/Gateway HTTP ${status} Service Unavailable (HTML omitido)`;
  }
  return trimmed.length > 600 ? `${trimmed.slice(0, 597)}...` : trimmed;
}

/**
 * Formats raw Kalshi HTTP / JSON error messages into clean, human-readable Spanish strings.
 */
export function formatKalshiErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "Error desconocido de Kalshi.");
  const trimmed = raw.trim();
  if (!trimmed) return "Error desconocido al comunicar con Kalshi.";

  // Extract JSON body if present (e.g. "Kalshi HTTP 400: {\"error\":{...}}")
  const httpMatch = trimmed.match(/Kalshi HTTP (\d{3}):\s*([\s\S]*)/i);
  const statusCode = httpMatch ? Number(httpMatch[1]) : null;
  const bodyStr = httpMatch ? httpMatch[2].trim() : trimmed;

  let code = "";
  let message = "";
  const jsonStart = bodyStr.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(bodyStr.slice(jsonStart));
      const errObj = parsed?.error || parsed;
      code = String(errObj?.code || parsed?.code || "").toLowerCase().trim();
      message = String(errObj?.message || errObj?.details || parsed?.message || "").trim();
    } catch {
      // Not valid JSON, fall through
    }
  }

  const hay = `${code} ${message} ${trimmed}`.toLowerCase();
  if (hay.includes("insufficient_scope") || hay.includes("write::transfer")) {
    return "Tu API Key de Kalshi requiere habilitar el permiso de transferencias internas (write::transfer).";
  }
  if (hay.includes("kalshi shard #")) {
    const cleanIdx = trimmed.indexOf(" (Raw:");
    return cleanIdx > 0 ? trimmed.slice(0, cleanIdx) : trimmed;
  }
  if (hay.includes("insufficient_shard_balance") || hay.includes("insufficient shard balance")) {
    return "El Shard de Kalshi de este mercado no tenía saldo asignado; usa 'Equilibrar Shards Kalshi' o activa permisos de transferencia.";
  }
  if (statusCode === 401 || statusCode === 403 || hay.includes("unauthorized") || hay.includes("invalid_signature") || hay.includes("authentication")) {
    return "Kalshi rechazó las credenciales API. Verifica tu API Key ID, Clave Privada PEM y que el modo (DEMO/LIVE) coincida.";
  }
  if (hay.includes("insufficient_balance") || hay.includes("insufficient balance") || hay.includes("insufficient funds") || hay.includes("not enough balance")) {
    return "Saldo insuficiente en tu cuenta Kalshi para ejecutar esta orden.";
  }
  if (hay.includes("insufficient_position") || hay.includes("not enough contracts") || hay.includes("insufficient contracts")) {
    return "No tienes contratos suficientes disponibles para vender (revisa si hay una orden TP abierta bloqueándolos).";
  }
  if (hay.includes("market_closed") || hay.includes("not_open") || hay.includes("market is not active") || hay.includes("trading_closed")) {
    return "El mercado de 15 minutos ya cerró o está en transición a la siguiente ronda. Intenta en unos segundos.";
  }
  if (hay.includes("post_only") || hay.includes("would_cross")) {
    return "La orden Limit Maker cruzaría el libro inmediatamente; ajusta el precio 1¢ por debajo del Ask.";
  }
  if (statusCode === 429 || hay.includes("rate_limit") || hay.includes("too many requests")) {
    return "Límite temporal de peticiones en Kalshi (429). Reintenta en 2 segundos.";
  }
  if ((statusCode !== null && statusCode >= 500) || hay.includes("service unavailable") || hay.includes("bad gateway")) {
    return "El servidor de Kalshi reporta saturación temporal (5xx). Reintenta en unos segundos.";
  }
  if (hay.includes("timeout") || hay.includes("abort")) {
    return "Tiempo de espera agotado conectando con Kalshi. Verifica tu conexión e intenta nuevamente.";
  }

  if (message) {
    return statusCode ? `Kalshi (${statusCode}): ${message}` : `Kalshi: ${message}`;
  }
  return trimmed.length > 220 ? `${trimmed.slice(0, 217)}...` : trimmed;
}

export function roundKalshiFillCount(raw: unknown): number {
  const n = Number(raw || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (Math.abs(n - Math.round(n)) <= 0.12) return Math.max(0, Math.round(n));
  return n >= 0.5 ? Math.round(n) : 0;
}

export function roundKalshiPositionContracts(raw: unknown): number {
  const val = Math.abs(Number(raw || 0));
  if (!Number.isFinite(val) || val < 0.05) return 0;
  return Math.max(1, Math.ceil(val - 0.02));
}

/**
 * Extracts fill/status metadata consistently across Kalshi V2 event orders and legacy order payloads.
 */
export function extractOrderFill(rawResp: any, side: "yes" | "no", fallbackCents: number) {
  const orderObj = rawResp?.order || rawResp || {};
  const takerFill = Number(orderObj.taker_fill_count_fp ?? orderObj.taker_fill_count ?? 0);
  const makerFill = Number(orderObj.maker_fill_count_fp ?? orderObj.maker_fill_count ?? 0);
  const combinedTm = (Number.isFinite(takerFill) ? takerFill : 0) + (Number.isFinite(makerFill) ? makerFill : 0);
  const directFilled =
    orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? (combinedTm > 0 ? combinedTm : 0);
  const rawRem = orderObj.remaining_count_fp ?? orderObj.remaining_count ?? 0;
  const status = String(orderObj.status || "").toLowerCase();
  let filled = roundKalshiFillCount(directFilled);
  const remaining = roundKalshiFillCount(rawRem);
  if (filled === 0 && status === "executed" && remaining === 0) {
    const initialCt = Number(orderObj.initial_count_fp ?? orderObj.initial_count ?? orderObj.count_fp ?? orderObj.count ?? 0);
    if (Number.isFinite(initialCt) && initialCt > 0) {
      filled = roundKalshiFillCount(initialCt);
    }
  }

  let avgPriceCents = Math.max(1, Math.min(99, Math.trunc(fallbackCents)));
  const avgRaw = orderObj.average_fill_price;
  if (avgRaw !== undefined && avgRaw !== null && String(avgRaw).trim() !== "") {
    const val = Number(avgRaw);
    if (Number.isFinite(val) && val > 0) {
      const avgBook = val <= 1.0 ? Math.max(1, Math.min(99, Math.round(val * 100))) : Math.round(val);
      if (avgBook >= 1 && avgBook <= 99) {
        avgPriceCents = Math.max(1, Math.min(99, side === "no" ? 100 - avgBook : avgBook));
      }
    }
  }

  const exchangeIdx =
    orderObj.exchange_index !== undefined && orderObj.exchange_index !== null && Number.isFinite(Number(orderObj.exchange_index))
      ? Math.trunc(Number(orderObj.exchange_index))
      : null;

  return {
    order_id: String(orderObj.order_id || ""),
    client_order_id: String(orderObj.client_order_id || ""),
    filled,
    remaining,
    avg_price_cents: avgPriceCents,
    status,
    exchange_index: exchangeIdx,
  };
}

export interface ParseRestingOrderHint {
  noPositionTpOrderIds?: ReadonlySet<string>;
  openNoTickers?: ReadonlySet<string>;
}

/**
 * Normalizes a Kalshi resting order whether returned in legacy (yes/no + action) or V2 event-book (bid/ask + price) format.
 * When optional position hints are supplied, V2 event-book resting orders belonging to an open NO position (e.g. TP Maker)
 * are mapped back into human NO space (SELL NO @ 100 - yesPx) so UI display and /amend stay 100% consistent.
 */
export function parseRestingOrder(o: any, hint?: ParseRestingOrderHint): ParsedRestingOrder {
  const rawSide = String(o?.side || "").trim().toLowerCase();
  const rawAction = String(o?.action || "").trim().toLowerCase();
  const oidStr = String(o?.order_id || "");
  const tkStr = String(o?.ticker || "");

  let side: "yes" | "no" = "yes";
  let action: "buy" | "sell" = "buy";
  let bookSide: "bid" | "ask" = "bid";
  let priceCents: number | null = null;

  if (rawSide === "bid" || rawSide === "ask") {
    bookSide = rawSide;
    const pRaw = o?.price ?? o?.yes_price_dollars ?? o?.yes_price;
    let yesBookCents: number | null = null;
    if (pRaw !== undefined && pRaw !== null && Number.isFinite(Number(pRaw))) {
      const pNum = Number(pRaw);
      yesBookCents = pNum <= 1.0 ? Math.round(pNum * 100) : Math.round(pNum);
    }
    const isKnownNoTp = Boolean(oidStr && hint?.noPositionTpOrderIds?.has(oidStr));
    const isReduceOnlyNo = Boolean(o?.reduce_only && rawSide === "bid" && tkStr && hint?.openNoTickers?.has(tkStr));
    if (isKnownNoTp || isReduceOnlyNo) {
      side = "no";
      action = rawSide === "bid" ? "sell" : "buy";
      priceCents = yesBookCents !== null ? Math.max(1, Math.min(99, 100 - yesBookCents)) : null;
    } else {
      side = "yes";
      action = rawSide === "bid" ? "buy" : "sell";
      priceCents = yesBookCents !== null ? Math.max(1, Math.min(99, yesBookCents)) : null;
    }
  } else {
    side = rawSide === "no" ? "no" : "yes";
    action = rawAction === "sell" ? "sell" : "buy";
    bookSide = (side === "yes" && action === "buy") || (side === "no" && action === "sell") ? "bid" : "ask";
    let px = side === "yes" ? o?.yes_price : o?.no_price;
    if (px == null) {
      const pxD = side === "yes" ? o?.yes_price_dollars : o?.no_price_dollars;
      if (pxD != null && Number.isFinite(Number(pxD))) {
        px = Math.round(Number(pxD) * 100);
      }
    }
    if (px == null && o?.price != null && Number.isFinite(Number(o.price))) {
      const pNum = Number(o.price);
      const yesPx = pNum <= 1.0 ? Math.round(pNum * 100) : Math.round(pNum);
      px = side === "yes" ? yesPx : 100 - yesPx;
    }
    priceCents = px != null && Number.isFinite(Number(px)) ? Math.max(1, Math.min(99, Math.round(Number(px)))) : null;
  }

  const remaining = Math.max(
    0,
    Math.trunc(Number(o?.remaining_count_fp ?? o?.remaining_count ?? o?.count ?? o?.initial_count_fp ?? 0))
  );
  const filled = Math.max(0, Math.trunc(Number(o?.fill_count_fp ?? o?.fill_count ?? o?.filled_count ?? 0)));
  const total = Math.max(
    remaining + filled,
    Math.trunc(Number(o?.initial_count_fp ?? o?.initial_count ?? o?.count ?? remaining + filled))
  );

  const exchangeIndex =
    o?.exchange_index !== undefined && o?.exchange_index !== null && Number.isFinite(Number(o.exchange_index))
      ? Math.trunc(Number(o.exchange_index))
      : null;

  return {
    order_id: String(o?.order_id || ""),
    client_order_id: String(o?.client_order_id || ""),
    ticker: String(o?.ticker || ""),
    side,
    action,
    book_side: bookSide,
    remaining_count: remaining,
    filled_count: filled,
    total_count: total,
    price_cents: priceCents,
    exchange_index: exchangeIndex,
    status: String(o?.status || "resting").toLowerCase(),
  };
}

const SHARED_KALSHI_BALANCE_CACHE = new Map<string, { ts: number; details: KalshiBalanceDetails }>();
const SHARED_KALSHI_BALANCE_INFLIGHT = new Map<string, Promise<number>>();
const SHARED_OPEN_MARKETS_CACHE = new Map<string, { ts: number; markets: any[] }>();
const SHARED_OPEN_MARKETS_INFLIGHT = new Map<string, Promise<any[]>>();
const SHARED_ORDERBOOK_CACHE = new Map<string, { ts: number; raw: any; summary: ReturnType<typeof KalshiClient.parseOrderbookSummary> }>();
const SHARED_ORDERBOOK_INFLIGHT = new Map<string, Promise<any>>();
const SHARED_SINGLE_MARKET_CACHE = new Map<string, { ts: number; market: any }>();
const SHARED_SINGLE_MARKET_INFLIGHT = new Map<string, Promise<any>>();
const SHARED_MARKETS_COOLDOWN_UNTIL_MS = new Map<string, number>();

let sharedMarketCacheTestOverride = false;

export function setSharedMarketCacheForTest(enabled: boolean): void {
  sharedMarketCacheTestOverride = enabled;
}

export function clearSharedKalshiMarketCaches(): void {
  SHARED_OPEN_MARKETS_CACHE.clear();
  SHARED_OPEN_MARKETS_INFLIGHT.clear();
  SHARED_ORDERBOOK_CACHE.clear();
  SHARED_ORDERBOOK_INFLIGHT.clear();
  SHARED_SINGLE_MARKET_CACHE.clear();
  SHARED_SINGLE_MARKET_INFLIGHT.clear();
  SHARED_MARKETS_COOLDOWN_UNTIL_MS.clear();
}

/** Reclaims expired shared Kalshi market/orderbook/balance cache entries; when aggressive=true drops volatile market caches. */
export function pruneSharedKalshiCaches(nowMs = Date.now(), aggressive = false): number {
  let pruned = 0;
  for (const [k, v] of SHARED_KALSHI_BALANCE_CACHE.entries()) {
    if (nowMs - v.ts > 5 * 60_000) {
      SHARED_KALSHI_BALANCE_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of SHARED_OPEN_MARKETS_CACHE.entries()) {
    if (aggressive || nowMs - v.ts > 2 * 60_000) {
      SHARED_OPEN_MARKETS_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of SHARED_ORDERBOOK_CACHE.entries()) {
    if (aggressive || nowMs - v.ts > 60_000) {
      SHARED_ORDERBOOK_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of SHARED_SINGLE_MARKET_CACHE.entries()) {
    if (aggressive || nowMs - v.ts > 2 * 60_000) {
      SHARED_SINGLE_MARKET_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, untilMs] of SHARED_MARKETS_COOLDOWN_UNTIL_MS.entries()) {
    if (untilMs <= nowMs) {
      SHARED_MARKETS_COOLDOWN_UNTIL_MS.delete(k);
      pruned++;
    }
  }
  return pruned;
}

function isSharedMarketCacheActive(): boolean {
  return process.env.NODE_ENV !== "test" || sharedMarketCacheTestOverride;
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class KalshiClient {
  apiKeyId: string;
  mode: string;
  baseUrl: string;
  privateKey: crypto.KeyObject | null = null;
  keyType: "rsa" | "ed25519" | null = null;
  lastLatencyMs = 0;
  lastBalanceDetails: KalshiBalanceDetails | null = null;
  private balanceInFlight: Promise<number> | null = null;
  private lastBalanceFetchMs = 0;
  private seriesShardMap = new Map<string, number>();
  private orderbookCache = new Map<string, { ts: number; raw: any; summary: ReturnType<typeof KalshiClient.parseOrderbookSummary> }>();
  private orderbookInFlight = new Map<string, Promise<any>>();
  private orderbookErrorCooldownUntil = new Map<string, number>();
  private openMarketsInFlight = new Map<string, Promise<any[]>>();
  private restingOrdersCache = new Map<string, { ts: number; orders: ParsedRestingOrder[] }>();
  private restingOrdersInFlight = new Map<string, Promise<ParsedRestingOrder[]>>();
  private openPositionsCache = new Map<string, { ts: number; positions: Array<{ ticker: string; side: "yes" | "no"; contracts: number; exact_contracts?: number; entry_cents: number }> }>();
  private openPositionsInFlight = new Map<string, Promise<Array<{ ticker: string; side: "yes" | "no"; contracts: number; exact_contracts?: number; entry_cents: number }> | null>>();
  private positionCountInFlight = new Map<string, Promise<number | null>>();
  private exactPositionCountInFlight = new Map<string, Promise<number | null>>();
  private marketsQueueTail: Promise<void> = Promise.resolve();
  private lastMarketsReqMs = 0;
  private marketsRateCooldownUntilMs = 0;
  private warmedUp = false;
  private wsStream: KalshiWsStream | null = null;
  private serverClockOffsetMs = 0;
  private clockOffsetSamples = 0;

  constructor(apiKeyId: string, privateKeyPem: string, mode = "demo") {
    this.apiKeyId = (apiKeyId || "").trim();
    this.mode = mode === "live" ? "live" : "demo";
    this.baseUrl = resolveKalshiApiBaseUrl(this.mode);

    if (privateKeyPem && privateKeyPem.trim()) {
      this.privateKey = crypto.createPrivateKey({
        key: privateKeyPem.trim(),
        format: "pem",
      });
      const asymType = this.privateKey.asymmetricKeyType;
      if (asymType === "rsa" || asymType === "rsa-pss") {
        this.keyType = "rsa";
      } else if (asymType === "ed25519") {
        this.keyType = "ed25519";
      } else {
        throw new Error("Tipo de clave privada no soportado (usa RSA o Ed25519).");
      }
    }
  }

  private updateClockOffsetFromResponse(res: Response, t0Ms?: number, t1Ms?: number, parsedBody?: any): void {
    // Ignore CDN/edge cached responses whose Date header reflects stale cache origin time
    const ageRaw = res.headers?.get?.("age");
    if (ageRaw !== null && ageRaw !== undefined && Number(ageRaw) > 0) return;
    const xCache = String(res.headers?.get?.("x-cache") || "");
    if (/(^|\W)hit(\W|$)/i.test(xCache)) return;
    const cfCache = String(res.headers?.get?.("cf-cache-status") || "");
    if (/^hit$/i.test(cfCache.trim())) return;

    const nowT1 = Number.isFinite(t1Ms) ? (t1Ms as number) : Date.now();
    const startT0 = Number.isFinite(t0Ms) ? (t0Ms as number) : nowT1;
    const rttMs = Math.max(0, nowT1 - startT0);
    const midClientMs = Math.round(startT0 + rttMs / 2);

    const dateHdr = res.headers?.get?.("date");
    const hdrMs = dateHdr ? Date.parse(dateHdr) : Number.NaN;

    // Prefer sub-millisecond server timestamp from JSON body when present and coherent,
    // otherwise use Cristian's NTP midpoint with +500ms unbiased RFC-7231 Date second midpoint.
    let serverMs = Number.NaN;
    const rawBodyTs = parsedBody?.updated_ts ?? parsedBody?.server_ts ?? parsedBody?.ts ?? null;
    if (rawBodyTs !== null && rawBodyTs !== undefined) {
      const numTs = Number(rawBodyTs);
      if (Number.isFinite(numTs) && numTs > 1_600_000_000) {
        const candMs =
          numTs > 1e14 ? Math.round(numTs / 1000) : numTs > 1e11 ? Math.round(numTs) : Math.round(numTs * 1000);
        if (!Number.isFinite(hdrMs) || Math.abs(candMs - hdrMs) <= 2_500) {
          serverMs = candMs;
        }
      }
    }
    if (!Number.isFinite(serverMs)) {
      if (!Number.isFinite(hdrMs)) return;
      serverMs = hdrMs + 500;
    }

    const sampleOffset = serverMs - midClientMs;
    // Ignore extreme >10m outliers from malformed proxy headers
    if (Math.abs(sampleOffset) > 600_000) return;

    if (this.clockOffsetSamples === 0 || Math.abs(sampleOffset - this.serverClockOffsetMs) >= 250) {
      // Immediate step-lock on first sample or >=250ms drift jump so clock stays within <50ms of Kalshi
      this.serverClockOffsetMs = sampleOffset;
    } else {
      const alpha = rttMs <= 180 ? 0.35 : 0.15;
      this.serverClockOffsetMs = Math.round(this.serverClockOffsetMs * (1 - alpha) + sampleOffset * alpha);
    }
    this.clockOffsetSamples++;
  }

  getSyncedNowMs(): number {
    return Date.now() + this.serverClockOffsetMs;
  }

  getClockOffsetMs(): number {
    return this.serverClockOffsetMs;
  }

  private signHeaders(method: string, path: string): Record<string, string> {
    if (!this.apiKeyId || !this.privateKey || !this.keyType) {
      throw new Error("Faltan API Key ID o Private Key PEM en la configuración.");
    }
    const timestampMs = String(this.getSyncedNowMs());
    const qIdx = path.indexOf("?");
    const pathNoQuery = qIdx === -1 ? path : path.slice(0, qIdx);
    const upperMethod = method === "GET" || method === "POST" || method === "DELETE" ? method : method.toUpperCase();
    const message = Buffer.from(`${timestampMs}${upperMethod}${pathNoQuery}`, "utf8");

    let signature: Buffer;
    if (this.keyType === "rsa") {
      signature = crypto.sign("sha256", message, {
        key: this.privateKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
      });
    } else {
      signature = crypto.sign(null, message, this.privateKey);
    }

    return {
      "KALSHI-ACCESS-KEY": this.apiKeyId,
      "KALSHI-ACCESS-TIMESTAMP": timestampMs,
      "KALSHI-ACCESS-SIGNATURE": signature.toString("base64"),
      "Content-Type": "application/json",
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
    };
  }

  invalidateOrderStateCaches(): void {
    this.restingOrdersCache.clear();
    this.openPositionsCache.clear();
  }

  pruneInstanceCaches(nowMs = Date.now(), aggressive = false): number {
    let pruned = 0;
    for (const [k, v] of this.orderbookCache.entries()) {
      if (aggressive || nowMs - v.ts > 60_000) {
        this.orderbookCache.delete(k);
        pruned++;
      }
    }
    for (const [k, untilMs] of this.orderbookErrorCooldownUntil.entries()) {
      if (untilMs <= nowMs) {
        this.orderbookErrorCooldownUntil.delete(k);
        pruned++;
      }
    }
    for (const [k, v] of this.restingOrdersCache.entries()) {
      if (aggressive || nowMs - v.ts > 60_000) {
        this.restingOrdersCache.delete(k);
        pruned++;
      }
    }
    for (const [k, v] of this.openPositionsCache.entries()) {
      if (aggressive || nowMs - v.ts > 60_000) {
        this.openPositionsCache.delete(k);
        pruned++;
      }
    }
    const shardCap = aggressive ? 24 : 64;
    while (this.seriesShardMap.size > shardCap) {
      const oldest = this.seriesShardMap.keys().next().value;
      if (oldest === undefined) break;
      this.seriesShardMap.delete(oldest);
      pruned++;
    }
    return pruned;
  }

  async close(): Promise<void> {
    if (this.wsStream) {
      this.wsStream.close();
      this.wsStream = null;
    }
  }

  ensureWsStream(
    tickers: string[],
    onFill?: (fillMsg: any) => void,
    onBookTick?: (ticker: string) => void
  ): void {
    if (!this.apiKeyId || !this.privateKey || !this.keyType || process.env.NODE_ENV === "test") return;
    if (!this.wsStream) {
      // 80-ticker capacity comfortably holds 21+ 15m series across overlapping rollovers + open positions.
      this.wsStream = new KalshiWsStream(this.mode, (method, path) => this.signHeaders(method, path), 80);
    }
    if (onFill) {
      this.wsStream.onFillCallback = onFill;
    }
    if (onBookTick) {
      this.wsStream.onOrderbookTickCallback = onBookTick;
    }
    this.wsStream.ensureSubscribed(tickers);
  }

  isWsConnected(): boolean {
    return Boolean(this.wsStream?.isConnected());
  }

  getWsLastMessageMs(): number {
    return this.wsStream?.lastMessageAtMs || 0;
  }

  isOrderbookInErrorCooldown(ticker: string, nowMs = Date.now()): boolean {
    const until = this.orderbookErrorCooldownUntil.get(ticker) || 0;
    return until > nowMs;
  }

  private setOrderbookCache(
    ticker: string,
    entry: { ts: number; raw: any; summary: ReturnType<typeof KalshiClient.parseOrderbookSummary> }
  ): void {
    const nowMs = Date.now();
    if (this.orderbookCache.size >= 60) {
      for (const [k, v] of this.orderbookCache.entries()) {
        if (nowMs - v.ts > 60_000) this.orderbookCache.delete(k);
      }
    }
    setBoundedMapEntry(this.orderbookCache, ticker, entry, 80);
  }

  /**
   * Returns top-3 orderbook summary in 0ms from the live Kalshi V2 WebSocket L2 stream when fresh,
   * falling back seamlessly to HTTP /orderbook?depth=3 if WS is connecting or stale.
   * When `forExecution: true`, enforces strict freshness (<=2.5s WS, <=250ms cache, 0 stale error fallback).
   */
  async getLiveOrderbookSummaryFast(
    ticker: string,
    depth = 5,
    opts: { forExecution?: boolean; maxWsAgeMs?: number; maxCacheAgeMs?: number } = {}
  ): Promise<{
    summary: ReturnType<typeof KalshiClient.parseOrderbookSummary>;
    source: "ws" | "cache" | "http" | "http_error";
    ageMs?: number;
  }> {
    const effTopN = Math.max(3, Math.trunc(depth || 5));
    const forExec = Boolean(opts.forExecution);
    const wsMaxAgeMs = opts.maxWsAgeMs ?? (forExec ? 2_500 : 3_500);
    const quietMaxAgeMs = forExec ? wsMaxAgeMs : 12_000;
    const wsBook = this.wsStream?.getBookSummary(ticker, wsMaxAgeMs, effTopN, quietMaxAgeMs);
    if (wsBook) {
      const nowMs = Date.now();
      const summary = {
        yes_levels: wsBook.yes_levels,
        no_levels: wsBook.no_levels,
        yes_bid: wsBook.yes_bid,
        no_bid: wsBook.no_bid,
        yes_ask: wsBook.yes_ask,
        no_ask: wsBook.no_ask,
      };
      const entry = { ts: wsBook.updated_at_ms, raw: wsBook, summary };
      this.setOrderbookCache(ticker, entry);
      if (isSharedMarketCacheActive()) {
        setBoundedMapEntry(SHARED_ORDERBOOK_CACHE, `${this.mode}::${ticker}`, entry, 200);
      }
      return { summary, source: "ws", ageMs: Math.max(0, nowMs - wsBook.updated_at_ms) };
    }
    const maxCacheMs = opts.maxCacheAgeMs ?? (forExec ? 250 : 300);
    const cached = this.getCachedOrderbookSummary(ticker, maxCacheMs);
    if (cached) {
      const cachedTs = this.orderbookCache.get(ticker)?.ts ?? Date.now();
      return { summary: cached, source: "cache", ageMs: Math.max(0, Date.now() - cachedTs) };
    }
    if (this.isOrderbookInErrorCooldown(ticker)) {
      return {
        summary: KalshiClient.parseOrderbookSummary({}, effTopN),
        source: "http_error",
        ageMs: Number.POSITIVE_INFINITY,
      };
    }
    try {
      const raw = await this.getOrderbook(ticker, effTopN, { maxStaleFallbackMs: forExec ? 0 : 5_000 });
      const summary = KalshiClient.parseOrderbookSummary(raw, effTopN);
      if (this.isOrderbookInErrorCooldown(ticker)) {
        return {
          summary: forExec ? KalshiClient.parseOrderbookSummary({}, effTopN) : summary,
          source: "http_error",
          ageMs: Number.POSITIVE_INFINITY,
        };
      }
      return { summary, source: "http", ageMs: 0 };
    } catch (err: any) {
      const msg = String(err?.message || "");
      // Graceful fallback to recent cached orderbook (<=5s, display/scan only) during transient CloudFront 502/503/504 blips
      if (!forExec && /HTTP 50[0234]/.test(msg)) {
        const fallbackCached = this.getCachedOrderbookSummary(ticker, 5_000);
        if (fallbackCached) {
          const cachedTs = this.orderbookCache.get(ticker)?.ts ?? Date.now();
          return { summary: fallbackCached, source: "cache", ageMs: Math.max(0, Date.now() - cachedTs) };
        }
      }
      throw err;
    }
  }

  /**
   * Pre-warms TCP + TLS keep-alive pool and shard balance cache before the first trade hits the wire.
   */
  warmup(): void {
    if (this.warmedUp || !this.apiKeyId || !this.privateKey || process.env.NODE_ENV === "test") return;
    this.warmedUp = true;
    this.getBalance(false).catch(() => {});
  }

  getCachedOrderbookSummary(ticker: string, maxAgeMs = 300) {
    const now = Date.now();
    const entry = this.orderbookCache.get(ticker);
    if (entry && now - entry.ts <= maxAgeMs) {
      return entry.summary;
    }
    if (isSharedMarketCacheActive()) {
      const shared = SHARED_ORDERBOOK_CACHE.get(`${this.mode}::${ticker}`);
      if (shared && now - shared.ts <= maxAgeMs) {
        return shared.summary;
      }
    }
    return null;
  }

  static parseOrderbookSummary(rawOb: any, topN = 3) {
    const legacyBook = rawOb?.orderbook && typeof rawOb.orderbook === "object" ? rawOb.orderbook : null;
    const fpBook = rawOb?.orderbook_fp && typeof rawOb.orderbook_fp === "object" ? rawOb.orderbook_fp : null;
    const directBook = !legacyBook && !fpBook && rawOb && typeof rawOb === "object" ? rawOb : {};
    const pickSideArray = (primaryA: any, primaryB: any, fallbackA: any, fallbackB: any): any[] => {
      for (const cand of [primaryA, primaryB, fallbackA, fallbackB]) {
        if (Array.isArray(cand) && cand.length > 0) return cand;
      }
      return [];
    };
    const rawYes = pickSideArray(fpBook?.yes_dollars, legacyBook?.yes, directBook.yes_dollars, directBook.yes);
    const rawNo = pickSideArray(fpBook?.no_dollars, legacyBook?.no, directBook.no_dollars, directBook.no);

    const parseSide = (arr: any[]): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      for (const item of arr) {
        if (Array.isArray(item) && item.length >= 2) {
          const p = Number(item[0]);
          const q = Math.trunc(Number(item[1]));
          if (q > 0 && Number.isFinite(p)) {
            const pc = p <= 1.0 ? Math.round(p * 100) : Math.round(p);
            if (pc >= 1 && pc <= 99) {
              out.push([pc, q]);
            }
          }
        }
      }
      out.sort((a, b) => b[0] - a[0]);
      return out.slice(0, topN);
    };

    const yesLv = parseSide(rawYes);
    const noLv = parseSide(rawNo);
    const yesBid = yesLv.length ? yesLv[0][0] : null;
    const noBid = noLv.length ? noLv[0][0] : null;

    // Mirror the WS guard in kalshiWs.getBookSummary: a crossed book
    // (yes_bid + no_bid > 100) is transient feed noise, not executable
    // prices. Null the legs so the HTTP fallback cannot inject crossed quotes
    // into the collector or the trading paths; the level arrays stay as raw
    // evidence (depth/display only). A locked book (sum exactly 100, spread
    // 0) still passes, like the WS guard. All leg consumers already handle
    // null legs (empty-book case).
    if (yesBid !== null && noBid !== null && yesBid + noBid > 100) {
      return {
        yes_levels: yesLv,
        no_levels: noLv,
        yes_bid: null,
        no_bid: null,
        yes_ask: null,
        no_ask: null,
      };
    }

    return {
      yes_levels: yesLv,
      no_levels: noLv,
      yes_bid: yesBid,
      no_bid: noBid,
      yes_ask: noBid !== null ? 100 - noBid : null,
      no_ask: yesBid !== null ? 100 - yesBid : null,
    };
  }

  static toEventBookOrder = toEventBookOrder;
  static parseRestingOrder = parseRestingOrder;
  static extractOrderFill = extractOrderFill;

  async request(
    method: string,
    path: string,
    jsonBody?: any,
    opts: {
      timeoutMs?: number;
      maxRetries?: number;
      quiet404?: boolean;
      quietPostOnlyCross?: boolean;
      softGatewayFallback?: boolean;
    } = {}
  ): Promise<any> {
    const url = `${this.baseUrl}${path}`;
    const isOrderWrite = (method === "POST" || method === "DELETE") && path.includes("/orders");
    const isHotRead = method === "GET" && (path.includes("/orderbook") || path.includes("/positions") || path.includes("/orders"));
    const isMarketsDiscovery = method === "GET" && path.startsWith("/trade-api/v2/markets?");
    const isBalanceRead = method === "GET" && path.includes("/portfolio/balance");
    const timeoutMs = opts.timeoutMs ?? (isOrderWrite ? 3200 : isHotRead ? 2500 : 5000);
    const maxAttempts = opts.maxRetries !== undefined ? opts.maxRetries + 1 : isMarketsDiscovery ? 4 : 3;
    const retryDelaysMs = isMarketsDiscovery
      ? [350, 850, 1750, 2800]
      : isBalanceRead
      ? [700, 1450, 2200]
      : [150, 400, 900];

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const headers = this.signHeaders(method, path);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const t0 = Date.now();
      let resp: Response;
      let txt: string;
      try {
        const fetchInit: Record<string, any> = {
          method,
          headers,
          body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
          signal: controller.signal,
          keepalive: true,
        };
        if (KALSHI_KEEPALIVE_DISPATCHER && globalThis.fetch === NATIVE_FETCH) {
          fetchInit.dispatcher = KALSHI_KEEPALIVE_DISPATCHER;
        }
        resp = await fetch(url, fetchInit as RequestInit);
        txt = await resp.text();
      } catch (netErr: any) {
        clearTimeout(timer);
        if (method === "GET" && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 80));
          continue;
        }
        if (kalshiTelemetryHook) {
          try {
            kalshiTelemetryHook({
              mode: this.mode,
              method,
              path,
              status_code: null,
              ok: false,
              latency_ms: Date.now() - t0,
              request_body: jsonBody,
              error_message: netErr?.message || String(netErr),
              balance_details: this.lastBalanceDetails,
            });
          } catch {}
        }
        throw netErr;
      } finally {
        clearTimeout(timer);
      }
      const t1 = Date.now();
      this.lastLatencyMs = t1 - t0;
      let parsedForClock: any = null;
      if (resp.status < 400 && txt && txt.charCodeAt(0) === 123) {
        try {
          parsedForClock = JSON.parse(txt);
        } catch {}
      }
      this.updateClockOffsetFromResponse(resp, t0, t1, parsedForClock);

      if (resp.status === 429) {
        if (isMarketsDiscovery) {
          const until429 = Date.now() + 1800 + Math.floor(Math.random() * 400);
          this.marketsRateCooldownUntilMs = Math.max(this.marketsRateCooldownUntilMs, until429);
          SHARED_MARKETS_COOLDOWN_UNTIL_MS.set(
            this.mode,
            Math.max(SHARED_MARKETS_COOLDOWN_UNTIL_MS.get(this.mode) || 0, until429)
          );
        }
        if (attempt >= maxAttempts - 1) {
          if (kalshiTelemetryHook) {
            try {
              kalshiTelemetryHook({
                mode: this.mode,
                method,
                path,
                status_code: 429,
                ok: false,
                latency_ms: this.lastLatencyMs,
                request_body: jsonBody,
                response_raw: txt.length > 900 ? txt.slice(0, 900) : txt,
                error_message: `Kalshi HTTP 429: ${txt.length > 400 ? txt.slice(0, 400) : txt}`,
                balance_details: this.lastBalanceDetails,
              });
            } catch {}
          }
          throw new Error(`Kalshi HTTP 429: ${txt}`);
        }
        const retryAfter = resp.headers.get("Retry-After");
        let waitMs = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] + Math.floor(Math.random() * 140);
        if (retryAfter && Number.isFinite(Number(retryAfter))) {
          waitMs = Math.min(Math.max(200, Number(retryAfter) * 1000), 3500);
        }
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      if (resp.status >= 400) {
        // Retry idempotent GET requests on transient CloudFront / gateway 502, 503, 504 errors before surfacing an error
        if (method === "GET" && (resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt < maxAttempts - 1) {
          const gwWaitMs = 120 * (attempt + 1) + Math.floor(Math.random() * 80);
          await new Promise((r) => setTimeout(r, gwWaitMs));
          continue;
        }
        const cleanWire = sanitizeKalshiWireText(txt, resp.status);
        const isTransientGateway = resp.status === 502 || resp.status === 503 || resp.status === 504;
        const isQuietPostOnlyCross =
          Boolean(opts.quietPostOnlyCross) && resp.status === 400 && /post[_\s-]*only|would[_\s-]*cross/i.test(cleanWire);
        if (!(opts.quiet404 && resp.status === 404) && !isQuietPostOnlyCross && kalshiTelemetryHook) {
          try {
            kalshiTelemetryHook({
              mode: this.mode,
              method,
              path,
              status_code: resp.status,
              ok: false,
              latency_ms: this.lastLatencyMs,
              retry_count: attempt,
              degraded_fallback: Boolean(opts.softGatewayFallback && isTransientGateway),
              request_body: jsonBody,
              response_raw: cleanWire,
              error_message: `Kalshi HTTP ${resp.status}: ${cleanWire}`,
              balance_details: this.lastBalanceDetails,
            });
          } catch {}
        }
        throw new Error(`Kalshi HTTP ${resp.status}: ${cleanWire}`);
      }
      if ((isOrderWrite || attempt > 0) && kalshiTelemetryHook) {
        try {
          kalshiTelemetryHook({
            mode: this.mode,
            method,
            path,
            status_code: resp.status,
            ok: true,
            latency_ms: this.lastLatencyMs,
            retry_count: attempt,
            request_body: jsonBody,
            response_raw: isOrderWrite ? (txt.length > 900 ? txt.slice(0, 900) : txt) : undefined,
            balance_details: this.lastBalanceDetails,
          });
        } catch {}
      }
      return parsedForClock !== null ? parsedForClock : txt ? JSON.parse(txt) : {};
    }
    throw new Error("Kalshi HTTP 429: too many requests");
  }

  async getBalance(force = false): Promise<number> {
    const nowMs = Date.now();
    const minIntervalMs = force ? 900 : 1500;
    if (this.lastBalanceDetails && nowMs - this.lastBalanceFetchMs < minIntervalMs) {
      return this.lastBalanceDetails.balance_usd;
    }
    if (this.balanceInFlight) {
      return this.balanceInFlight;
    }
    const sharedKey =
      process.env.NODE_ENV !== "test" && this.apiKeyId
        ? `${this.mode}::${this.apiKeyId}`
        : "";
    if (sharedKey) {
      const sharedCached = SHARED_KALSHI_BALANCE_CACHE.get(sharedKey);
      if (sharedCached && nowMs - sharedCached.ts < minIntervalMs) {
        this.lastBalanceDetails = sharedCached.details;
        this.lastBalanceFetchMs = sharedCached.ts;
        return sharedCached.details.balance_usd;
      }
      const sharedPending = SHARED_KALSHI_BALANCE_INFLIGHT.get(sharedKey);
      if (sharedPending) {
        return sharedPending;
      }
    }
    const job = (async (): Promise<number> => {
      try {
        const data = await this.request("GET", "/trade-api/v2/portfolio/balance");
        const balCents = Number(data?.balance ?? 0);
        const balUsd = Number((balCents / 100.0).toFixed(2));
        const portValCents = data?.portfolio_value !== undefined && data?.portfolio_value !== null ? Number(data.portfolio_value) : null;
        const breakdown = Array.isArray(data?.balance_breakdown) ? data.balance_breakdown : null;
        const shards = parseKalshiShardBreakdown(breakdown, balUsd);
        const fetchedMs = Date.now();
        this.lastBalanceDetails = {
          balance_usd: balUsd,
          balance_cents: balCents,
          portfolio_value_usd: portValCents !== null && Number.isFinite(portValCents) ? Number((portValCents / 100.0).toFixed(2)) : null,
          balance_breakdown: breakdown,
          shards,
          updated_ts: data?.updated_ts !== undefined ? Number(data.updated_ts) : null,
          fetched_at: new Date(fetchedMs).toISOString(),
        };
        this.lastBalanceFetchMs = fetchedMs;
        if (sharedKey) {
          setBoundedMapEntry(SHARED_KALSHI_BALANCE_CACHE, sharedKey, { ts: fetchedMs, details: this.lastBalanceDetails }, 100);
        }
        return balUsd;
      } catch (err: any) {
        const msg = String(err?.message || "");
        const isTransientGatewayOrLimit =
          msg.includes("429") ||
          /too_many_requests/i.test(msg) ||
          /\b(?:500|502|503|504)\b/.test(msg) ||
          /service unavailable|bad gateway|gateway timeout|cloudfront/i.test(msg);
        const prevFetchedMs = this.lastBalanceDetails?.fetched_at
          ? Date.parse(this.lastBalanceDetails.fetched_at)
          : this.lastBalanceFetchMs;
        // Graceful fallback on transient HTTP 429/5xx gateway burst if a warm balance snapshot (<60s) exists
        if (
          isTransientGatewayOrLimit &&
          this.lastBalanceDetails &&
          Number.isFinite(prevFetchedMs) &&
          Date.now() - prevFetchedMs < 60_000
        ) {
          return this.lastBalanceDetails.balance_usd;
        }
        if (isTransientGatewayOrLimit && sharedKey) {
          const sharedFallback = SHARED_KALSHI_BALANCE_CACHE.get(sharedKey);
          if (sharedFallback && Date.now() - sharedFallback.ts < 60_000) {
            this.lastBalanceDetails = sharedFallback.details;
            this.lastBalanceFetchMs = sharedFallback.ts;
            return sharedFallback.details.balance_usd;
          }
        }
        throw err;
      }
    })();
    this.balanceInFlight = job;
    if (sharedKey) {
      SHARED_KALSHI_BALANCE_INFLIGHT.set(sharedKey, job);
    }
    try {
      return await job;
    } finally {
      if (this.balanceInFlight === job) {
        this.balanceInFlight = null;
      }
      if (sharedKey && SHARED_KALSHI_BALANCE_INFLIGHT.get(sharedKey) === job) {
        SHARED_KALSHI_BALANCE_INFLIGHT.delete(sharedKey);
      }
    }
  }

  invalidateBalanceCache(): void {
    this.lastBalanceFetchMs = 0;
    if (process.env.NODE_ENV !== "test" && this.apiKeyId) {
      SHARED_KALSHI_BALANCE_CACHE.delete(`${this.mode}::${this.apiKeyId}`);
    }
  }

  /**
   * Transfers free cash between Kalshi V2 exchange shards (`source_exchange_shard` -> `destination_exchange_shard`)
   * within primary subaccount 0. Amount in Kalshi's endpoint is denominated in centicents ($1.00 = 10,000 centicents).
   */
  async transferBetweenShards(
    sourceShard: number,
    destShard: number,
    amountUsd: number
  ): Promise<{ ok: boolean; transferred_usd: number; error?: string }> {
    const cleanUsd = Number(amountUsd.toFixed(2));
    const centicents = Math.floor(cleanUsd * 10_000);
    if (sourceShard === destShard || centicents < 100) {
      return { ok: false, transferred_usd: 0, error: "Monto o shards inválidos para transferencia." };
    }
    try {
      await this.request("POST", "/trade-api/v2/portfolio/intra_exchange_instance_transfer", {
        amount: centicents,
        client_transfer_id: crypto.randomUUID(),
        source: "event_contract",
        destination: "event_contract",
        source_exchange_shard: Math.trunc(sourceShard),
        destination_exchange_shard: Math.trunc(destShard),
        source_subaccount: 0,
        destination_subaccount: 0,
      });
      // Update cached shard breakdown optimistically instead of firing a back-to-back GET /portfolio/balance
      // within <650ms (prevents #4687 Kalshi HTTP 429 burst and ensures #4688 reports exact post-transfer shards!).
      if (this.lastBalanceDetails && Array.isArray(this.lastBalanceDetails.shards)) {
        const srcIdx = Math.trunc(sourceShard);
        const dstIdx = Math.trunc(destShard);
        const nextShards = this.lastBalanceDetails.shards.map((s) => {
          if (s.exchange_index === srcIdx) {
            return { ...s, balance_usd: Number(Math.max(0, s.balance_usd - cleanUsd).toFixed(4)) };
          }
          if (s.exchange_index === dstIdx) {
            return { ...s, balance_usd: Number((s.balance_usd + cleanUsd).toFixed(4)) };
          }
          return { ...s };
        });
        if (!nextShards.some((s) => s.exchange_index === dstIdx)) {
          nextShards.push({ exchange_index: dstIdx, balance_usd: cleanUsd });
          nextShards.sort((a, b) => a.exchange_index - b.exchange_index);
        }
        const nowTransferMs = Date.now();
        this.lastBalanceDetails = {
          ...this.lastBalanceDetails,
          shards: nextShards,
          fetched_at: new Date(nowTransferMs).toISOString(),
        };
        this.lastBalanceFetchMs = nowTransferMs;
        if (process.env.NODE_ENV !== "test" && this.apiKeyId) {
          SHARED_KALSHI_BALANCE_CACHE.set(`${this.mode}::${this.apiKeyId}`, {
            ts: nowTransferMs,
            details: this.lastBalanceDetails,
          });
        }
      } else {
        this.invalidateBalanceCache();
      }
      return { ok: true, transferred_usd: cleanUsd };
    } catch (err: any) {
      return {
        ok: false,
        transferred_usd: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Configures Kalshi's native 10-second automatic cross-shard balance allocation (`POST /portfolio/target_balance_allocation`).
   */
  async setTargetShardAllocation(
    allocations: Array<{ exchange_index: number; percent: number }>
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.request("POST", "/trade-api/v2/portfolio/target_balance_allocation", {
        allocations: allocations.map((a) => ({
          exchange_index: Math.trunc(a.exchange_index),
          percent: Math.round(a.percent),
        })),
      });
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Ensures `destShard` has at least `neededUsd` by pulling surplus funds from the richest shard in `balance_breakdown`.
   */
  async ensureShardFundedForTicker(
    ticker: string,
    neededUsd: number,
    explicitShard?: number | null
  ): Promise<{ transferred: boolean; destShard: number; destBalanceUsd: number; richestShard: KalshiShardBalance | null; transferError?: string }> {
    if (!this.lastBalanceDetails || Date.now() - this.lastBalanceFetchMs > 3000) {
      await this.getBalance(true).catch(() => {});
    }
    const shards = this.lastBalanceDetails?.shards || [];
    const destShard =
      explicitShard !== undefined && explicitShard !== null && explicitShard >= 0
        ? Math.trunc(explicitShard)
        : inferTargetShardForTicker(ticker, this.seriesShardMap);
    if (!shards.length) {
      return { transferred: false, destShard, destBalanceUsd: this.lastBalanceDetails?.balance_usd ?? 0, richestShard: null };
    }
    const destObj = shards.find((s) => s.exchange_index === destShard);
    const destBal = destObj?.balance_usd ?? 0;
    if (destBal >= neededUsd) {
      return { transferred: false, destShard, destBalanceUsd: destBal, richestShard: null };
    }
    const shortfall = neededUsd - destBal;
    const candidates = shards
      .filter((s) => s.exchange_index !== destShard && s.balance_usd > shortfall + 0.25)
      .sort((a, b) => b.balance_usd - a.balance_usd);
    const richest = candidates[0] || shards.filter((s) => s.exchange_index !== destShard).sort((a, b) => b.balance_usd - a.balance_usd)[0] || null;
    if (!richest || richest.balance_usd < shortfall) {
      return { transferred: false, destShard, destBalanceUsd: destBal, richestShard: richest };
    }
    // Transfer enough buffer (at least 3x the order or $50, up to 55% of richest shard) so subsequent orders don't need extra RTTs
    const desiredTransfer = Math.min(
      Math.max(shortfall + 0.5, Number((richest.balance_usd - 0.5).toFixed(2))),
      Math.max(shortfall + 2, Math.min(Number((richest.balance_usd * 0.55).toFixed(2)), Math.max(neededUsd * 4, 60)))
    );
    const txRes = await this.transferBetweenShards(richest.exchange_index, destShard, desiredTransfer);
    if (txRes.ok) {
      const updatedDest = this.lastBalanceDetails?.shards?.find((s) => s.exchange_index === destShard)?.balance_usd ?? destBal + txRes.transferred_usd;
      return { transferred: true, destShard, destBalanceUsd: updatedDest, richestShard: richest };
    }
    // Best-effort fallback: request Kalshi's native 50/50 auto-rebalance between richest shard and destShard
    await this.setTargetShardAllocation([
      { exchange_index: richest.exchange_index, percent: 50 },
      { exchange_index: destShard, percent: 50 },
    ]).catch(() => {});
    return {
      transferred: false,
      destShard,
      destBalanceUsd: destBal,
      richestShard: richest,
      transferError: txRes.error,
    };
  }

  private async paceMarketsDiscoverySlot(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    const minIntervalMs = 55;
    const prev = this.marketsQueueTail;
    let release!: () => void;
    this.marketsQueueTail = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const now = Date.now();
      const sharedCooldown = SHARED_MARKETS_COOLDOWN_UNTIL_MS.get(this.mode) || 0;
      const targetMs = Math.max(this.lastMarketsReqMs + minIntervalMs, this.marketsRateCooldownUntilMs, sharedCooldown);
      if (targetMs > now) {
        await new Promise((r) => setTimeout(r, Math.min(2500, targetMs - now)));
      }
      this.lastMarketsReqMs = Date.now();
    } finally {
      release();
    }
  }

  async getOpenMarkets(seriesTicker: string): Promise<any[]> {
    const cleanSeries = String(seriesTicker || "").trim().toUpperCase();
    const existing = this.openMarketsInFlight.get(cleanSeries);
    if (existing) return existing;

    const sharedActive = isSharedMarketCacheActive();
    const sharedKey = `${this.mode}::${cleanSeries}`;
    if (sharedActive) {
      const cached = SHARED_OPEN_MARKETS_CACHE.get(sharedKey);
      if (cached && Date.now() - cached.ts <= 2500) {
        return cached.markets;
      }
      const sharedFlight = SHARED_OPEN_MARKETS_INFLIGHT.get(sharedKey);
      if (sharedFlight) return sharedFlight;
    }

    const job = (async (): Promise<any[]> => {
      await this.paceMarketsDiscoverySlot();
      const qs = new URLSearchParams({
        series_ticker: cleanSeries,
        status: "open",
        limit: "15",
      }).toString();
      const data = await this.request("GET", `/trade-api/v2/markets?${qs}`);
      const markets = data?.markets || [];
      if (sharedActive) {
        setBoundedMapEntry(SHARED_OPEN_MARKETS_CACHE, sharedKey, { ts: Date.now(), markets }, 120);
      }
      return markets;
    })();

    this.openMarketsInFlight.set(cleanSeries, job);
    if (sharedActive) {
      SHARED_OPEN_MARKETS_INFLIGHT.set(sharedKey, job);
    }
    try {
      return await job;
    } finally {
      if (this.openMarketsInFlight.get(cleanSeries) === job) {
        this.openMarketsInFlight.delete(cleanSeries);
      }
      if (sharedActive && SHARED_OPEN_MARKETS_INFLIGHT.get(sharedKey) === job) {
        SHARED_OPEN_MARKETS_INFLIGHT.delete(sharedKey);
      }
    }
  }

  async getMarket(ticker: string): Promise<any> {
    const cleanTicker = String(ticker || "").trim();
    const sharedActive = isSharedMarketCacheActive();
    const sharedKey = `${this.mode}::${cleanTicker}`;
    if (sharedActive && cleanTicker) {
      const cached = SHARED_SINGLE_MARKET_CACHE.get(sharedKey);
      if (cached && Date.now() - cached.ts <= 1_000) {
        return cached.market;
      }
      const pending = SHARED_SINGLE_MARKET_INFLIGHT.get(sharedKey);
      if (pending) return pending;
    }
    const job = (async () => {
      const data = await this.request("GET", `/trade-api/v2/markets/${encodeURIComponent(cleanTicker)}`);
      const mkt = data?.market || data;
      if (sharedActive && cleanTicker && mkt) {
        setBoundedMapEntry(SHARED_SINGLE_MARKET_CACHE, sharedKey, { ts: Date.now(), market: mkt }, 160);
      }
      return mkt;
    })();
    if (sharedActive && cleanTicker) {
      SHARED_SINGLE_MARKET_INFLIGHT.set(sharedKey, job);
    }
    try {
      return await job;
    } finally {
      if (sharedActive && cleanTicker && SHARED_SINGLE_MARKET_INFLIGHT.get(sharedKey) === job) {
        SHARED_SINGLE_MARKET_INFLIGHT.delete(sharedKey);
      }
    }
  }

  async getOrderbook(ticker: string, depth = 3, opts: { maxStaleFallbackMs?: number } = {}): Promise<any> {
    const nowPre = Date.now();
    const sharedObKey = `${this.mode}::${ticker}`;
    const maxStaleMs = opts.maxStaleFallbackMs ?? 5_000;
    const getBoundedStaleRaw = (nowMs: number): any => {
      if (maxStaleMs <= 0) return {};
      const local = this.orderbookCache.get(ticker);
      if (local && nowMs - local.ts <= maxStaleMs) return local.raw;
      const shared = SHARED_ORDERBOOK_CACHE.get(sharedObKey);
      if (shared && nowMs - shared.ts <= maxStaleMs) return shared.raw;
      return {};
    };
    const cooldownUntil = this.orderbookErrorCooldownUntil.get(ticker) || 0;
    if (cooldownUntil > nowPre) {
      return getBoundedStaleRaw(nowPre);
    }
    const flightKey = `${ticker}::${depth}`;
    const existingFlight = this.orderbookInFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }
    const sharedActive = isSharedMarketCacheActive();
    const sharedFlightKey = `${this.mode}::${ticker}::${depth}`;
    if (sharedActive) {
      const warmShared = SHARED_ORDERBOOK_CACHE.get(sharedObKey);
      if (warmShared && nowPre - warmShared.ts <= 300) {
        this.orderbookCache.set(ticker, warmShared);
        return warmShared.raw;
      }
      const sharedFlight = SHARED_ORDERBOOK_INFLIGHT.get(sharedFlightKey);
      if (sharedFlight) {
        return sharedFlight;
      }
    }
    const job = (async (): Promise<any> => {
      try {
        const data = await this.request("GET", `/trade-api/v2/markets/${encodeURIComponent(ticker)}/orderbook?depth=${depth}`, undefined, {
          timeoutMs: 2200,
          maxRetries: 2,
          softGatewayFallback: true,
        });
        this.orderbookErrorCooldownUntil.delete(ticker);
        // Keep full envelope if orderbook_fp is present so V2 yes_dollars/no_dollars are never dropped
        const raw = data?.orderbook_fp ? data : data?.orderbook || data;
        const nowMs = Date.now();
        const entry = {
          ts: nowMs,
          raw,
          summary: KalshiClient.parseOrderbookSummary(raw, Math.max(3, depth)),
        };
        this.setOrderbookCache(ticker, entry);
        if (sharedActive) {
          setBoundedMapEntry(SHARED_ORDERBOOK_CACHE, sharedObKey, entry, 200);
        }
        return raw;
      } catch {
        // Back off HTTP /orderbook on this ticker for 12s if CloudFront returns 503 so WS/market quotes take over without spam
        const nowErr = Date.now();
        if (this.orderbookErrorCooldownUntil.size > 80) {
          for (const [k, untilMs] of this.orderbookErrorCooldownUntil.entries()) {
            if (untilMs <= nowErr) this.orderbookErrorCooldownUntil.delete(k);
          }
        }
        setBoundedMapEntry(this.orderbookErrorCooldownUntil, ticker, nowErr + 12_000, 100);
        return getBoundedStaleRaw(nowErr);
      }
    })();
    this.orderbookInFlight.set(flightKey, job);
    if (sharedActive) {
      SHARED_ORDERBOOK_INFLIGHT.set(sharedFlightKey, job);
    }
    try {
      return await job;
    } finally {
      if (this.orderbookInFlight.get(flightKey) === job) {
        this.orderbookInFlight.delete(flightKey);
      }
      if (sharedActive && SHARED_ORDERBOOK_INFLIGHT.get(sharedFlightKey) === job) {
        SHARED_ORDERBOOK_INFLIGHT.delete(sharedFlightKey);
      }
    }
  }

  /**
   * Unified ultra-fast order placement on Kalshi V2 /portfolio/events/orders.
   */
  async placeOrderFast(params: {
    ticker: string;
    side: "yes" | "no";
    action: "buy" | "sell";
    count: number;
    exactCountFp?: number;
    priceCents: number;
    orderType: "ioc" | "limit";
    reduceOnly?: boolean;
    postOnly?: boolean;
    quietPostOnlyCross?: boolean;
    slippageCents?: number;
    clientOrderIdPrefix?: string;
  }): Promise<FastOrderResult> {
    const {
      ticker,
      side,
      action,
      count,
      exactCountFp,
      priceCents,
      orderType,
      reduceOnly = false,
      postOnly = false,
      quietPostOnlyCross = false,
      slippageCents = 0,
      clientOrderIdPrefix = "",
    } = params;
    const rawExact =
      exactCountFp !== undefined && Number.isFinite(exactCountFp) && exactCountFp >= 0.01
        ? Number(exactCountFp.toFixed(2))
        : null;
    const qty = rawExact !== null ? rawExact : Math.trunc(count);
    if (!ticker || !["yes", "no"].includes(side) || !["buy", "sell"].includes(action) || priceCents < 1 || priceCents > 99 || qty < 0.01) {
      throw new Error("Parámetros de orden inválidos.");
    }

    const slip = Math.max(0, Math.trunc(slippageCents || 0));
    const adjustedCents =
      orderType === "ioc" && slip > 0
        ? action === "buy"
          ? Math.min(99, Math.trunc(priceCents) + slip)
          : Math.max(1, Math.trunc(priceCents) - slip)
        : Math.trunc(priceCents);

    const { bookSide, priceDollars, execCents } = toEventBookOrder(side, action, adjustedCents);
    const cleanPrefix = String(clientOrderIdPrefix || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12);
    const makeClientOrderId = () =>
      cleanPrefix ? `${cleanPrefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}` : crypto.randomUUID();
    const clientOrderId = makeClientOrderId();
    const payload: Record<string, any> = {
      ticker,
      side: bookSide,
      count: qty.toFixed(2),
      price: priceDollars,
      time_in_force: orderType === "limit" ? "good_till_canceled" : "immediate_or_cancel",
      self_trade_prevention_type: "taker_at_cross",
      client_order_id: clientOrderId,
    };
    // Kalshi V2 strictly forbids combining `reduce_only: true` with `good_till_canceled` (returns HTTP 400 `invalid_order`).
    // Only attach `reduce_only: true` on `immediate_or_cancel` orders!
    if (reduceOnly && orderType === "ioc") payload.reduce_only = true;
    if (postOnly && orderType === "limit") payload.post_only = true;

    const neededUsd = Number((((qty * execCents) / 100) * 1.08).toFixed(2));
    // Proactive shard pre-funding: if cached balance_breakdown already shows destination shard < neededUsd while another shard has funds, transfer BEFORE hitting 404!
    if (action === "buy" && this.lastBalanceDetails?.shards && this.lastBalanceDetails.shards.length > 1) {
      const targetShard = inferTargetShardForTicker(ticker, this.seriesShardMap);
      const destBal = this.lastBalanceDetails.shards.find((s) => s.exchange_index === targetShard)?.balance_usd ?? 0;
      const otherMax = this.lastBalanceDetails.shards
        .filter((s) => s.exchange_index !== targetShard)
        .reduce((mx, s) => Math.max(mx, s.balance_usd), 0);
      if (destBal < neededUsd && otherMax > neededUsd - destBal + 0.25) {
        await this.ensureShardFundedForTicker(ticker, neededUsd, targetShard).catch(() => {});
      }
    }

    const t0 = Date.now();
    let res: any;
    try {
      res = await this.request("POST", "/trade-api/v2/portfolio/events/orders", payload, {
        quietPostOnlyCross: Boolean(postOnly && quietPostOnlyCross),
      });
    } catch (orderErr: any) {
      if (orderErr && typeof orderErr === "object") {
        (orderErr as any).client_order_id = payload.client_order_id;
      }
      const errMsg = String(orderErr?.message || orderErr || "");
      const isAmbiguousTransportErr =
        /abort|timeout|econnreset|etimedout|fetch failed|socket|HTTP 50[234]/i.test(errMsg);
      if (isAmbiguousTransportErr && payload.client_order_id) {
        const reconciled = await this.reconcileOrderByClientOrderId(ticker, String(payload.client_order_id), execCents, side);
        if (reconciled) {
          res = reconciled;
        }
      }
      if (!res) {
        if (action === "buy" && isInsufficientBalanceOrShardError(orderErr)) {
          const shardFund = await this.ensureShardFundedForTicker(ticker, neededUsd);
          if (shardFund.transferred) {
            payload.client_order_id = makeClientOrderId();
            res = await this.request("POST", "/trade-api/v2/portfolio/events/orders", payload);
          } else if (shardFund.richestShard && shardFund.richestShard.balance_usd > neededUsd) {
            throw new Error(
              `Kalshi Shard #${shardFund.destShard} (${ticker.split("-")[0]}) solo tiene $${shardFund.destBalanceUsd.toFixed(2)} disponibles mientras el Shard #${shardFund.richestShard.exchange_index} guarda $${shardFund.richestShard.balance_usd.toFixed(2)} (Total $${(this.lastBalanceDetails?.balance_usd ?? 0).toFixed(2)}). Pulsa 'Equilibrar Shards Kalshi' en Admin o activa el permiso 'Transfers' en tu API Key de Kalshi. (Raw: ${orderErr?.message || orderErr})`
            );
          } else {
            throw orderErr;
          }
        } else {
          throw orderErr;
        }
      }
    }
    const latencyMs = Date.now() - t0;
    this.invalidateOrderStateCaches();
    const fill = extractOrderFill(res, side, execCents);
    if (fill.exchange_index !== null && fill.exchange_index >= 0) {
      this.seriesShardMap.set(ticker.split("-")[0].toUpperCase(), fill.exchange_index);
    }

    return {
      client_order_id: fill.client_order_id || clientOrderId,
      order_id: fill.order_id,
      filled: fill.filled,
      remaining: fill.remaining,
      avg_price_cents: fill.avg_price_cents,
      status: fill.status,
      exchange_index: fill.exchange_index,
      latency_ms: latencyMs,
      response: res,
    };
  }

  /**
   * Reconciles an ambiguous POST /orders transport timeout by querying Kalshi /portfolio/orders
   * with the deterministic `client_order_id`, preventing phantom unmanaged fills or duplicate exits.
   */
  async reconcileOrderByClientOrderId(
    ticker: string,
    clientOrderId: string,
    fallbackPriceCents: number,
    side: "yes" | "no"
  ): Promise<any | null> {
    const cleanCid = String(clientOrderId || "").trim();
    if (!cleanCid) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const qs = new URLSearchParams({ ticker, limit: "25" }).toString();
        const data = await this.request("GET", `/trade-api/v2/portfolio/orders?${qs}`, undefined, {
          timeoutMs: 2500,
          maxRetries: 1,
        });
        const orders: any[] = Array.isArray(data?.orders) ? data.orders : [];
        const hit = orders.find((o) => String(o?.client_order_id || "").trim() === cleanCid);
        if (hit) {
          return { order: hit, reconciled_after_timeout: true };
        }
      } catch {
        // Retry once after brief settle pause
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, process.env.NODE_ENV === "test" ? 20 : 350));
      }
    }
    void fallbackPriceCents;
    void side;
    return null;
  }

  async placeLimitOrder(
    ticker: string,
    side: string,
    count: number,
    priceCents: number,
    slippageCents = 0,
    clientOrderIdPrefix?: string
  ): Promise<FastOrderResult> {
    return this.placeOrderFast({
      ticker,
      side: side === "no" ? "no" : "yes",
      action: "buy",
      count,
      priceCents,
      orderType: "ioc",
      slippageCents,
      clientOrderIdPrefix,
    });
  }

  async sellPosition(ticker: string, side: string, count: number, bidCents: number, slippageCents = 0): Promise<FastOrderResult> {
    return this.placeOrderFast({
      ticker,
      side: side === "no" ? "no" : "yes",
      action: "sell",
      count,
      priceCents: bidCents,
      orderType: "ioc",
      reduceOnly: true,
      slippageCents,
    });
  }

  async placeRestingSellOrder(
    ticker: string,
    side: string,
    count: number,
    priceCents: number,
    exactCountFp?: number
  ): Promise<FastOrderResult> {
    const cleanSide = side === "no" ? "no" : "yes";
    const useExact =
      exactCountFp !== undefined && Number.isFinite(exactCountFp) && exactCountFp >= 0.01
        ? Number(exactCountFp.toFixed(2))
        : undefined;
    try {
      return await this.placeOrderFast({
        ticker,
        side: cleanSide,
        action: "sell",
        count,
        exactCountFp: useExact,
        priceCents,
        orderType: "limit",
      });
    } catch (err: any) {
      // Fall back to whole-integer `Math.floor(useExact)` ONLY on explicit HTTP 400/422 validation rejection
      // (never on network timeouts or 5xx errors where the initial non-reduce_only GTC sell may have landed!).
      const status = Number(err?.status ?? err?.statusCode ?? 0);
      const msg = String(err?.message || "");
      const isExplicitValidationRejection =
        status === 400 ||
        status === 422 ||
        (/\bHTTP (?:400|422)\b/i.test(msg) && !/timeout|abort|network|econn|socket/i.test(msg));
      if (isExplicitValidationRejection && useExact !== undefined && useExact % 1 !== 0 && Math.floor(useExact) >= 1) {
        return this.placeOrderFast({
          ticker,
          side: cleanSide,
          action: "sell",
          count: Math.floor(useExact),
          priceCents,
          orderType: "limit",
        });
      }
      throw err;
    }
  }

  async placeRestingBuyOrder(ticker: string, side: string, count: number, priceCents: number): Promise<FastOrderResult> {
    return this.placeOrderFast({
      ticker,
      side: side === "no" ? "no" : "yes",
      action: "buy",
      count,
      priceCents,
      orderType: "limit",
    });
  }

  /**
   * In-place single-RTT order price/quantity amendment via Kalshi V2 /events/orders/{order_id}/amend.
   * Preserves queue priority when decreasing size and avoids cancel+recreate round-trips.
   */
  async amendOrder(orderId: string, params: AmendOrderParams): Promise<AmendOrderResult> {
    const oid = String(orderId || "").trim();
    if (!oid) throw new Error("Falta order_id para actualizar la orden.");
    const rem = Math.max(1, Math.trunc(params.remainingCount));
    const filled = Math.max(0, Math.trunc(params.filledCount || 0));
    const totalCount = rem + filled;
    const { bookSide, priceDollars, execCents } = toEventBookOrder(params.side, params.action, params.priceCents);
    const updatedClientOrderId = crypto.randomUUID();

    const payload: Record<string, any> = {
      ticker: params.ticker,
      side: bookSide,
      price: priceDollars,
      count: totalCount.toFixed(2),
      updated_client_order_id: updatedClientOrderId,
    };
    if (params.clientOrderId) {
      payload.client_order_id = params.clientOrderId;
    }
    if (params.exchangeIndex !== undefined && params.exchangeIndex !== null) {
      payload.exchange_index = Math.trunc(params.exchangeIndex);
    }

    const t0 = Date.now();
    try {
      const res = await this.request(
        "POST",
        `/trade-api/v2/portfolio/events/orders/${encodeURIComponent(oid)}/amend`,
        payload
      );
      this.invalidateOrderStateCaches();
      const orderObj = res?.order || res || {};
      return {
        ok: true,
        order_id: String(orderObj.order_id || oid),
        client_order_id: String(orderObj.client_order_id || updatedClientOrderId),
        price_cents: execCents,
        remaining_count: rem,
        total_count: totalCount,
        amended: true,
        latency_ms: Date.now() - t0,
        response: res,
      };
    } catch (err: any) {
      const msg = String(err?.message || err);
      if (msg.includes("AMEND_ORDER_NO_OP") || msg.toLowerCase().includes("no_op")) {
        return {
          ok: true,
          order_id: oid,
          client_order_id: params.clientOrderId || updatedClientOrderId,
          price_cents: execCents,
          remaining_count: rem,
          total_count: totalCount,
          amended: false,
          noop: true,
          latency_ms: Date.now() - t0,
          response: {},
        };
      }
      if (params.fallbackCancelReplace) {
        await this.cancelOrder(oid, {
          marketTicker: params.ticker,
          exchangeIndex: params.exchangeIndex ?? -1,
        });
        const created = await this.placeOrderFast({
          ticker: params.ticker,
          side: params.side,
          action: params.action,
          count: rem,
          priceCents: execCents,
          orderType: "limit",
        });
        return {
          ok: true,
          order_id: created.order_id,
          client_order_id: created.client_order_id,
          price_cents: execCents,
          remaining_count: rem,
          total_count: rem,
          amended: false,
          replaced: true,
          latency_ms: Date.now() - t0,
          response: created.response,
        };
      }
      throw err;
    }
  }

  async getRestingOrders(ticker?: string, limit = 50, hint?: ParseRestingOrderHint): Promise<ParsedRestingOrder[]> {
    const cacheEnabled = isSharedMarketCacheActive();
    const cleanLimit = Math.trunc(limit);
    const cacheKey = `${ticker || "*"}::${cleanLimit}`;
    if (cacheEnabled && !hint) {
      const cached = this.restingOrdersCache.get(cacheKey);
      if (cached && Date.now() - cached.ts <= 400) {
        return cached.orders;
      }
      const pending = this.restingOrdersInFlight.get(cacheKey);
      if (pending) return pending;
    }
    const job = (async (): Promise<ParsedRestingOrder[]> => {
      try {
        const params: Record<string, string> = { status: "resting", limit: String(cleanLimit) };
        if (ticker) params.ticker = ticker;
        const qs = new URLSearchParams(params).toString();
        const data = await this.request("GET", `/trade-api/v2/portfolio/orders?${qs}`);
        const parsed = (data?.orders || []).map((o: any) => parseRestingOrder(o, hint));
        if (cacheEnabled && !hint) {
          setBoundedMapEntry(this.restingOrdersCache, cacheKey, { ts: Date.now(), orders: parsed }, 40);
        }
        return parsed;
      } catch {
        return [];
      }
    })();
    if (cacheEnabled && !hint) {
      this.restingOrdersInFlight.set(cacheKey, job);
    }
    try {
      return await job;
    } finally {
      if (cacheEnabled && !hint && this.restingOrdersInFlight.get(cacheKey) === job) {
        this.restingOrdersInFlight.delete(cacheKey);
      }
    }
  }

  async getExactPositionCount(ticker: string): Promise<number | null> {
    const existing = this.exactPositionCountInFlight.get(ticker);
    if (existing) return existing;
    const job = (async (): Promise<number | null> => {
      try {
        const data = await this.request("GET", `/trade-api/v2/portfolio/positions?ticker=${encodeURIComponent(ticker)}`);
        const positions = data?.market_positions || data?.positions || [];
        for (const p of positions) {
          if (p.ticker === ticker) {
            const raw = p.position !== undefined && p.position !== null ? p.position : p.position_fp ?? 0;
            const n = Math.abs(Number(raw || 0));
            return Number.isFinite(n) && n >= 0.02 ? Number(n.toFixed(2)) : 0;
          }
        }
        return 0;
      } catch {
        return null;
      }
    })();
    this.exactPositionCountInFlight.set(ticker, job);
    try {
      return await job;
    } finally {
      if (this.exactPositionCountInFlight.get(ticker) === job) {
        this.exactPositionCountInFlight.delete(ticker);
      }
    }
  }

  async getPositionCount(ticker: string): Promise<number | null> {
    const existing = this.positionCountInFlight.get(ticker);
    if (existing) return existing;
    const job = (async (): Promise<number | null> => {
      try {
        const data = await this.request("GET", `/trade-api/v2/portfolio/positions?ticker=${encodeURIComponent(ticker)}`);
        const positions = data?.market_positions || data?.positions || [];
        for (const p of positions) {
          if (p.ticker === ticker) {
            const raw = p.position !== undefined && p.position !== null ? p.position : p.position_fp ?? 0;
            return roundKalshiPositionContracts(raw);
          }
        }
        return 0;
      } catch {
        return null;
      }
    })();
    this.positionCountInFlight.set(ticker, job);
    try {
      return await job;
    } finally {
      if (this.positionCountInFlight.get(ticker) === job) {
        this.positionCountInFlight.delete(ticker);
      }
    }
  }

  async getOpenPositions(
    seriesTicker = ""
  ): Promise<Array<{ ticker: string; side: "yes" | "no"; contracts: number; exact_contracts?: number; entry_cents: number }> | null> {
    const cacheEnabled = isSharedMarketCacheActive();
    const seriesUp = (seriesTicker || "").trim().toUpperCase();
    const cacheKey = seriesUp || "*";
    if (cacheEnabled) {
      const cached = this.openPositionsCache.get(cacheKey);
      if (cached && Date.now() - cached.ts <= 450) {
        return cached.positions;
      }
      const pending = this.openPositionsInFlight.get(cacheKey);
      if (pending) return pending;
    }
    const job = (async (): Promise<Array<{ ticker: string; side: "yes" | "no"; contracts: number; exact_contracts?: number; entry_cents: number }> | null> => {
      try {
        const out: Array<{ ticker: string; side: "yes" | "no"; contracts: number; exact_contracts?: number; entry_cents: number }> = [];
        const seenTickers = new Set<string>();
        let cursor = "";
        const maxPages = 10;

        for (let page = 0; page < maxPages; page++) {
          const qs = new URLSearchParams({
            limit: "100",
            settlement_status: "unsettled",
            count_filter: "position",
          });
          if (cursor) qs.set("cursor", cursor);
          const data = await this.request("GET", `/trade-api/v2/portfolio/positions?${qs.toString()}`);
          const positions = data?.market_positions || data?.positions || [];
          for (const p of positions) {
            const tk = String(p.ticker || "").trim();
            if (!tk || seenTickers.has(tk)) continue;
            if (seriesUp && !tk.toUpperCase().startsWith(seriesUp)) continue;
            const rawPos = p.position !== undefined && p.position !== null ? p.position : p.position_fp ?? 0;
            const posFloat = Number(rawPos || 0);
            const cnt = roundKalshiPositionContracts(posFloat);
            if (cnt <= 0) continue;
            seenTickers.add(tk);
            const side: "yes" | "no" = posFloat > 0 ? "yes" : "no";
            const cntFloat = Math.abs(posFloat);
            let entryCents = 50;
            if (p.market_exposure !== undefined && p.market_exposure !== null) {
              entryCents = Math.max(1, Math.min(99, Math.round(Math.abs(Number(p.market_exposure)) / Math.max(0.01, cntFloat))));
            } else if (p.market_exposure_dollars !== undefined && p.market_exposure_dollars !== null) {
              entryCents = Math.max(
                1,
                Math.min(99, Math.round((Math.abs(Number(p.market_exposure_dollars)) * 100) / Math.max(0.01, cntFloat)))
              );
            }
            out.push({
              ticker: tk,
              side,
              contracts: cnt,
              exact_contracts: Number(cntFloat.toFixed(2)),
              entry_cents: entryCents,
            });
          }
          const nextCursor = String(data?.cursor || "").trim();
          if (!nextCursor || nextCursor === cursor || positions.length < 100) {
            break;
          }
          cursor = nextCursor;
        }
        if (cacheEnabled) {
          setBoundedMapEntry(this.openPositionsCache, cacheKey, { ts: Date.now(), positions: out }, 30);
        }
        return out;
      } catch {
        return null;
      }
    })();
    if (cacheEnabled) {
      this.openPositionsInFlight.set(cacheKey, job);
    }
    try {
      return await job;
    } finally {
      if (cacheEnabled && this.openPositionsInFlight.get(cacheKey) === job) {
        this.openPositionsInFlight.delete(cacheKey);
      }
    }
  }

  async getOrder(orderId: string, ticker?: string): Promise<any> {
    if (!orderId) return {};
    // Querying ?ticker=... routes directly to the market's exchange shard on Kalshi V2 and avoids 404 shard-misses on Shard #2
    if (ticker) {
      try {
        const qs = new URLSearchParams({ ticker, limit: "25" }).toString();
        const data = await this.request("GET", `/trade-api/v2/portfolio/orders?${qs}`, undefined, { quiet404: true });
        const orders = Array.isArray(data?.orders) ? data.orders : [];
        const match = orders.find((o: any) => String(o?.order_id || "") === orderId);
        if (match) return match;
        return {};
      } catch {
        return {};
      }
    }
    try {
      const data = await this.request("GET", `/trade-api/v2/portfolio/orders/${encodeURIComponent(orderId)}`, undefined, {
        quiet404: true,
      });
      return data?.order || data || {};
    } catch {
      return {};
    }
  }

  /**
   * Shard-routed single order cancel. Always sends exchange_index (-1 for auto-route if unknown)
   * and market_ticker when available to prevent shard-miss 404s.
   * Returns `notFound: true` cleanly when the order already filled or expired on Kalshi.
   */
  async cancelOrderFast(
    orderId: string,
    opts: { marketTicker?: string; exchangeIndex?: number | null } = {}
  ): Promise<{ ok: boolean; notFound?: boolean; reducedBy?: number; latency_ms: number; error?: string }> {
    if (!orderId) return { ok: false, latency_ms: 0, error: "missing_order_id" };
    const qsParams = new URLSearchParams();
    if (opts.marketTicker) qsParams.set("market_ticker", opts.marketTicker);
    let exIdx = -1;
    if (
      opts.exchangeIndex !== undefined &&
      opts.exchangeIndex !== null &&
      Number.isFinite(Number(opts.exchangeIndex)) &&
      Math.trunc(Number(opts.exchangeIndex)) >= 0
    ) {
      exIdx = Math.trunc(Number(opts.exchangeIndex));
    } else if (opts.marketTicker) {
      const seriesPrefix = String(opts.marketTicker).trim().toUpperCase().split("-")[0];
      const knownShard = this.seriesShardMap.get(seriesPrefix);
      if (knownShard !== undefined && Number.isFinite(knownShard) && knownShard >= 0) {
        exIdx = Math.trunc(knownShard);
      }
    }
    qsParams.set("exchange_index", String(exIdx));
    const path = `/trade-api/v2/portfolio/events/orders/${encodeURIComponent(orderId)}?${qsParams.toString()}`;
    const t0 = Date.now();
    try {
      const delBody = await this.request("DELETE", path, undefined, { quiet404: true });
      this.invalidateOrderStateCaches();
      const rawReduced =
        delBody?.reduced_by_fp ?? delBody?.reduced_by ?? delBody?.order?.reduced_by_fp ?? delBody?.order?.reduced_by;
      const parsedReduced =
        rawReduced !== undefined && rawReduced !== null && rawReduced !== "" ? Number(rawReduced) : NaN;
      return {
        ok: true,
        notFound: false,
        reducedBy: Number.isFinite(parsedReduced) && parsedReduced >= 0 ? roundKalshiFillCount(parsedReduced) : undefined,
        latency_ms: Date.now() - t0,
      };
    } catch (e: any) {
      const msg = String(e?.message || e || "");
      const is404 = msg.includes("HTTP 404") || /not_found|not found/i.test(msg);
      return { ok: false, notFound: is404, latency_ms: Date.now() - t0, error: msg };
    }
  }

  async cancelOrder(orderId: string, opts: { marketTicker?: string; exchangeIndex?: number | null } = {}): Promise<boolean> {
    const r = await this.cancelOrderFast(orderId, opts);
    return r.ok;
  }

  /**
   * Batch cancels up to 20 orders per RTT via Kalshi V2 /events/orders/batched,
   * falling back to parallel Promise.allSettled if batched endpoint rejects.
   */
  async cancelBatchOrders(
    orders: Array<{ order_id: string; ticker?: string; exchange_index?: number | null }>
  ): Promise<{ canceled: number; latency_ms: number }> {
    const valid = (orders || []).filter((o) => Boolean(o?.order_id));
    if (!valid.length) return { canceled: 0, latency_ms: 0 };
    const t0 = Date.now();
    let canceled = 0;

    for (let i = 0; i < valid.length; i += 20) {
      const chunk = valid.slice(i, i + 20);
      try {
        const payload = {
          orders: chunk.map((o) => ({
            order_id: o.order_id,
            ...(o.exchange_index !== undefined && o.exchange_index !== null
              ? { exchange_index: Math.trunc(o.exchange_index) }
              : { exchange_index: -1 }),
          })),
        };
        const res = await this.request("DELETE", "/trade-api/v2/portfolio/events/orders/batched", payload);
        if (Array.isArray(res?.orders)) {
          canceled += res.orders.filter((r: any) => !r?.error).length;
        } else {
          canceled += chunk.length;
        }
      } catch {
        const results = await Promise.allSettled(
          chunk.map((o) =>
            this.cancelOrder(o.order_id, {
              marketTicker: o.ticker,
              exchangeIndex: o.exchange_index ?? -1,
            })
          )
        );
        for (const r of results) {
          if (r.status === "fulfilled" && r.value) canceled++;
        }
      }
    }
    this.invalidateOrderStateCaches();
    return { canceled, latency_ms: Date.now() - t0 };
  }

  async getSettlements(limit = 30): Promise<any[]> {
    try {
      const data = await this.request("GET", `/trade-api/v2/portfolio/settlements?limit=${Math.trunc(limit)}`);
      return data?.settlements || [];
    } catch {
      return [];
    }
  }

  async getFills(limit = 60, ticker?: string): Promise<any[]> {
    try {
      const params: Record<string, string> = { limit: String(Math.trunc(limit)) };
      if (ticker) params.ticker = ticker;
      const qs = new URLSearchParams(params).toString();
      const data = await this.request("GET", `/trade-api/v2/portfolio/fills?${qs}`);
      return data?.fills || [];
    } catch {
      return [];
    }
  }

  async cancelTickerOrders(ticker: string): Promise<number> {
    if (!ticker) return 0;
    try {
      const orders = await this.getRestingOrders(ticker, 100);
      if (!orders.length) return 0;
      const { canceled } = await this.cancelBatchOrders(orders);
      return canceled;
    } catch {
      return 0;
    }
  }

  async cancelAllOrders(): Promise<number> {
    // Fast path: single-RTT global cancel on Kalshi V2
    try {
      const res = await this.request("DELETE", "/trade-api/v2/portfolio/events/orders");
      this.invalidateOrderStateCaches();
      if (Array.isArray(res?.orders)) return res.orders.length;
      if (typeof res?.canceled_count === "number") return res.canceled_count;
      if (typeof res?.cancelled_count === "number") return res.cancelled_count;
      // Check if any resting orders remain; if 0, global cancel succeeded
      const rem = await this.getRestingOrders(undefined, 20);
      if (rem.length === 0) return 0;
    } catch {
      // Fall through to batched cancel of resting orders
    }

    let cancelled = 0;
    let cursor: string | null = null;
    while (true) {
      const params: Record<string, string> = { status: "resting", limit: "200" };
      if (cursor) params.cursor = cursor;
      const qs = new URLSearchParams(params).toString();
      const data = await this.request("GET", `/trade-api/v2/portfolio/orders?${qs}`);
      const list = (data?.orders || []).map((o: any) => parseRestingOrder(o));
      if (list.length > 0) {
        const res = await this.cancelBatchOrders(list);
        cancelled += res.canceled;
      }
      cursor = data?.cursor || null;
      if (!cursor) break;
    }
    return cancelled;
  }
}

/**
 * Reconciles live Kalshi unified orderbook quotes (`obSummary`) with fallback market quotes without ever creating
 * crossed/inverted quotes (fixes telemetry #21460 `yes_bid: 5, yes_ask: 1, no_bid: 99, no_ask: 95`).
 * - When `obSummary` has at least one resting side (even one-sided deep ITM/OTM), `obSummary` is authoritative and missing sides remain `null`.
 * - When `obSummary` is completely empty, fallback quotes are sanitized so `yes_bid <= yes_ask`, `no_bid <= no_ask`, and `yes_bid + no_bid <= 100`.
 */
export function reconcileCoherentCopilotQuotes(params: {
  obSummary: {
    yes_bid: number | null;
    yes_ask: number | null;
    no_bid: number | null;
    no_ask: number | null;
  } | null;
  fallbackQuotes?: {
    yes_bid?: number | null;
    yes_ask?: number | null;
    no_bid?: number | null;
    no_ask?: number | null;
  } | null;
}): {
  yes_bid: number | null;
  yes_ask: number | null;
  no_bid: number | null;
  no_ask: number | null;
} {
  const validC = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const iv = Math.round(Number(v));
    return Number.isFinite(iv) && iv >= 1 && iv <= 99 ? iv : null;
  };

  const ob = params.obSummary;
  const obYb = validC(ob?.yes_bid);
  const obYa = validC(ob?.yes_ask);
  const obNb = validC(ob?.no_bid);
  const obNa = validC(ob?.no_ask);
  const hasLiveOb = obYb !== null || obYa !== null || obNb !== null || obNa !== null;

  if (hasLiveOb) {
    return {
      yes_bid: obYb,
      yes_ask: obYa,
      no_bid: obNb,
      no_ask: obNa,
    };
  }

  let yb = validC(params.fallbackQuotes?.yes_bid);
  let ya = validC(params.fallbackQuotes?.yes_ask);
  let nb = validC(params.fallbackQuotes?.no_bid);
  let na = validC(params.fallbackQuotes?.no_ask);

  if (yb !== null && ya !== null && yb > ya) yb = null;
  if (nb !== null && na !== null && nb > na) nb = null;
  if (yb !== null && nb !== null && yb + nb > 100) {
    yb = null;
    nb = null;
  }

  return { yes_bid: yb, yes_ask: ya, no_bid: nb, no_ask: na };
}
