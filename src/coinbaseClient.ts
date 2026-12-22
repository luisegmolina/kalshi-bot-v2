import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  resample1hTo4hUtc,
  validateAndCleanCandles,
  type CryptoCandle,
} from "./cryptoIndicators.js";
import {
  DEFAULT_CFM_PRODUCT_SPECS,
  floorContractsToIncrement,
  roundPriceDownToTick,
  roundPriceNearestTick,
  roundPriceUpToTick,
  type CfmProductSpec,
  type CryptoAssetSymbol,
} from "./coinbaseBreakoutStrategy.js";

export const COINBASE_DEFAULT_REST_BASE_URL = "https://api.coinbase.com";
export const COINBASE_BROKERAGE_PREFIX = "/api/v3/brokerage";

// ============================================================================
// TOKEN BUCKET RATE LIMITER & EXPONENTIAL BACKOFF WITH JITTER
// ============================================================================

class TokenBucketLimiter {
  private tokens: number;
  private lastRefillMs: number;
  private readonly capacity: number;
  private readonly refillPerSec: number;

  constructor(ratePerSec: number, burstCapacity = ratePerSec) {
    this.refillPerSec = Math.max(0.5, ratePerSec);
    this.capacity = Math.max(1, burstCapacity);
    this.tokens = this.capacity;
    this.lastRefillMs = Date.now();
  }

  async acquire(): Promise<void> {
    while (true) {
      const now = Date.now();
      const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
      if (elapsedSec > 0) {
        this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
        this.lastRefillMs = now;
      }
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.tokens) / this.refillPerSec) * 1000);
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(5, waitMs))));
    }
  }
}

function parseRetryAfterMs(headerVal: string | null | undefined): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.min(30_000, Math.round(asNum * 1000));
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.min(30_000, Math.max(0, asDate - Date.now()));
  }
  return null;
}

// ============================================================================
// CDP ECDSA (P-256 / ES256) KEY VALIDATION & IEEE-P1363 JWT GENERATION
// ============================================================================

export interface CoinbaseCdpCredentials {
  /** CDP API Key name, e.g. `organizations/{org_id}/apiKeys/{key_id}` */
  keyName: string;
  /** ECDSA P-256 PEM private key (`-----BEGIN EC PRIVATE KEY-----` or PKCS#8 `-----BEGIN PRIVATE KEY-----`) */
  privateKeyPem: string;
}

export function normalizePemString(rawPem: string): string {
  return String(rawPem || "")
    .trim()
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n");
}

/**
 * Validates and parses a Coinbase CDP private key PEM.
 * Explicitly rejects Ed25519 / RSA keys with an actionable Spanish message instructing ECDSA selection.
 */
export function parseAndValidateCdpEcdsaKey(rawPem: string): crypto.KeyObject {
  const pem = normalizePemString(rawPem);
  if (!pem || !pem.includes("PRIVATE KEY-----")) {
    throw new Error(
      "Formato PEM inválido para Coinbase CDP. Pega la clave privada ECDSA completa incluyendo -----BEGIN EC PRIVATE KEY-----."
    );
  }

  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPrivateKey({ key: pem, format: "pem" });
  } catch (err: any) {
    throw new Error(
      `No se pudo leer la clave privada CDP (${err?.message || "PEM corrupto"}). Asegúrate de crear una API Key con algoritmo ECDSA en Coinbase Developer Platform.`
    );
  }

  if (keyObj.asymmetricKeyType !== "ec") {
    const detected = String(keyObj.asymmetricKeyType || "desconocido").toUpperCase();
    throw new Error(
      `Tipo de llave no soportado (${detected}). Coinbase Advanced Trade JWT ES256 requiere una llave ECDSA (P-256), no Ed25519 ni RSA. Crea una nueva API Key seleccionando 'ECDSA' en portal.cdp.coinbase.com.`
    );
  }

  const namedCurve = keyObj.asymmetricKeyDetails?.namedCurve;
  if (namedCurve && namedCurve !== "prime256v1" && namedCurve !== "P-256") {
    throw new Error(
      `Curva ECDSA no soportada (${namedCurve}). Coinbase CDP ES256 requiere la curva P-256 (prime256v1).`
    );
  }

  return keyObj;
}

export function maskCdpKeyName(keyName: string | null | undefined): string {
  const s = String(keyName || "").trim();
  if (!s) return "";
  if (s.length <= 12) return `${s.slice(0, 3)}…${s.slice(-3)}`;
  const lastSlash = s.lastIndexOf("/");
  if (lastSlash !== -1 && s.length - lastSlash > 6) {
    const keyId = s.slice(lastSlash + 1);
    return `…/apiKeys/${keyId.slice(0, 4)}…${keyId.slice(-4)}`;
  }
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function toBase64Url(buf: Buffer | string): string {
  const b = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  return b.toString("base64url");
}

export interface BuildCdpJwtOptions {
  credentials: CoinbaseCdpCredentials;
  /** HTTP method (`GET`, `POST`, etc.). Omit when building a WebSocket subscription JWT. */
  method?: string;
  /** Hostname e.g. `api.coinbase.com`. */
  host?: string;
  /** Request path (any `?query` string is automatically stripped!). */
  requestPath?: string;
  /** Clock-offset-adjusted epoch seconds (`Math.floor((Date.now() + clockOffsetMs) / 1000)`). */
  nowEpochSec?: number;
  /** Cached KeyObject to avoid re-parsing PEM on hot paths while still emitting a brand-new JWT/nonce per call. */
  parsedPrivateKey?: crypto.KeyObject;
}

/**
 * Generates a fresh short-lived (`120s`) Coinbase CDP ES256 JWT signed using IEEE-P1363 (`r || s`, 64 bytes).
 * IMPORTANT: Node's default DER ECDSA encoding is invalid for JWS ES256; `dsaEncoding: 'ieee-p1363'` is mandatory.
 */
export function buildCoinbaseCdpJwt(opts: BuildCdpJwtOptions): string {
  const keyName = String(opts.credentials.keyName || "").trim();
  if (!keyName) {
    throw new Error("keyName de Coinbase CDP vacío.");
  }
  const privKey = opts.parsedPrivateKey || parseAndValidateCdpEcdsaKey(opts.credentials.privateKeyPem);
  const nbf =
    opts.nowEpochSec !== undefined && Number.isFinite(opts.nowEpochSec)
      ? Math.floor(opts.nowEpochSec)
      : Math.floor(Date.now() / 1000);
  const exp = nbf + 120;
  const nonce = crypto.randomBytes(16).toString("hex");

  const header: Record<string, string> = {
    alg: "ES256",
    kid: keyName,
    nonce,
    typ: "JWT",
  };

  const payload: Record<string, string | number> = {
    sub: keyName,
    iss: "cdp",
    nbf,
    exp,
  };

  if (opts.method && opts.requestPath) {
    const host = String(opts.host || "api.coinbase.com").trim();
    const cleanPath = String(opts.requestPath).split("?")[0];
    const normalizedPath = cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`;
    payload.uri = `${opts.method.toUpperCase()} ${host}${normalizedPath}`;
  }

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privKey,
    dsaEncoding: "ieee-p1363",
  });

  return `${signingInput}.${toBase64Url(signature)}`;
}

// ============================================================================
// WRITE-AHEAD IDEMPOTENCY STORE INTERFACES
// ============================================================================

export interface CoinbaseOrderIntentRecord {
  clientOrderId: string;
  userId: number;
  productId: string;
  side: "BUY" | "SELL";
  orderKind: "MARKET_IOC" | "LIMIT_POST_ONLY" | "STOP_LIMIT";
  contracts: number;
  limitPrice?: number;
  stopPrice?: number;
  status: "PENDING_SEND" | "CONFIRMED" | "RECONCILED_AFTER_TIMEOUT" | "REJECTED" | "NOT_FOUND_AFTER_TIMEOUT";
  exchangeOrderId?: string | null;
  createdAtIso: string;
  updatedAtIso: string;
  error?: string;
}

export interface CoinbaseOrderIntentStore {
  saveIntent(intent: CoinbaseOrderIntentRecord): void;
  getIntent(clientOrderId: string): CoinbaseOrderIntentRecord | null;
}

class InMemoryOrderIntentStore implements CoinbaseOrderIntentStore {
  private map = new Map<string, CoinbaseOrderIntentRecord>();
  saveIntent(intent: CoinbaseOrderIntentRecord): void {
    if (this.map.size > 1000 && !this.map.has(intent.clientOrderId)) {
      const oldest = this.map.keys().next().value;
      if (oldest) this.map.delete(oldest);
    }
    this.map.set(intent.clientOrderId, { ...intent });
  }
  getIntent(clientOrderId: string): CoinbaseOrderIntentRecord | null {
    const r = this.map.get(clientOrderId);
    return r ? { ...r } : null;
  }
}

// ============================================================================
// TYPES FOR PUBLIC & PRIVATE RESPONSES
// ============================================================================

export type CandleDataSource = "perp" | "spot_proxy";

export interface BasisOverlapReport {
  overlapBars: number;
  meanBasisBps: number;
  medianBasisBps: number;
  maxAbsBasisBps: number;
}

export interface HistoricalCandlesDataset {
  asset: CryptoAssetSymbol;
  granularity: "FIFTEEN_MINUTE" | "ONE_HOUR" | "FOUR_HOUR";
  productIdUsed: string;
  dataSource: CandleDataSource;
  candles: CryptoCandle[];
  duplicatesRemoved: number;
  anomaliesDropped: number;
  missingBarsCount: number;
  basisOverlap: BasisOverlapReport | null;
}

export interface CoinbaseL2BookSummary {
  productId: string;
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadBps: number;
  /** Orderbook imbalance `(-1..+1)` over top levels. */
  obi: number;
  bidDepthTop5Contracts: number;
  askDepthTop5Contracts: number;
  timestampIso: string;
}

export interface CoinbaseFundingSnapshot {
  productId: string;
  /** Hourly funding rate as decimal fraction (e.g. `0.00001` = `0.001%/hour`). Positive => LONG pays SHORT. */
  hourlyFundingRate: number;
  fundingSource: "exchange" | "assumed_conservative";
}

export interface CoinbaseKeyPermissions {
  canView: boolean;
  canTrade: boolean;
  canTransfer: boolean;
  portfolioUuid: string;
  portfolioType: string;
}

export interface CoinbaseCfmBalanceSummary {
  totalUsdBalance: number;
  availableMarginUsd: number;
  initialMarginUsd: number;
  unrealizedPnlUsd: number;
  dailyRealizedPnlUsd: number;
  liquidationBufferPct: number;
  cbiUsdBalance?: number;
  futuresBuyingPowerUsd?: number;
}

export interface CoinbaseAccountDetail {
  uuid: string;
  name: string;
  currency: string;
  availableBalance: number;
  holdBalance: number;
  retailPortfolioId: string;
  type: string;
  isDefault: boolean;
  ready: boolean;
}

export interface CoinbaseRealUsdBalanceSummary {
  /** Available USD (`available_balance.value`) from Principal portfolio (`GET /api/v3/brokerage/accounts`), USD only. */
  accountsAvailableUsd: number;
  /** Held/locked USD (`hold.value`) on matched USD accounts (informational only; NOT spendable). */
  accountsHoldUsd: number;
  /** Available USD spot cash from `GET /api/v3/brokerage/portfolios/{uuid}` (`spot_positions` asset `USD` `available_to_trade_fiat`), or null. */
  portfolioSpotUsdAvailable?: number | null;
  /** Available margin USD from `GET /api/v3/brokerage/cfm/balance_summary` (`available_margin`), or null if unavailable. */
  cfmAvailableMarginUsd: number | null;
  /** Total USD balance from `GET /api/v3/brokerage/cfm/balance_summary` (`total_usd_balance`), or null if unavailable. */
  cfmTotalUsdBalance: number | null;
  /** Spot USD held at CBI reported by `cfm/balance_summary.cbi_usd_balance` (informational), or null. */
  cbiUsdBalance?: number | null;
  /** Futures buying power reported by `cfm/balance_summary.futures_buying_power` (informational), or null. */
  futuresBuyingPowerUsd?: number | null;
  /** Informational available USDC balance (never counted as USD cash). */
  usdcAvailableUsd?: number;
  /** Effective available USD balance for LIVE cap & auto-fill (`max(accountsAvailableUsd, portfolioSpotUsdAvailable ?? 0, cfmAvailableMarginUsd ?? 0)` without double counting). */
  effectiveAvailableUsd: number;
  portfolioUuid: string | null;
  portfolioType: string | null;
  canView?: boolean | null;
  canTrade?: boolean | null;
  canTransfer?: boolean | null;
  matchedAccountCount: number;
  matchedPortfolioFallback?: boolean;
  source: "accounts_available" | "portfolio_spot" | "cfm_margin" | "none";
  fetchedAtIso: string;
}

/**
 * Computes real available USD balance strictly from `available_balance` (never `hold`/total)
 * and strictly for `USD` currency on the Principal portfolio linked to the CDP key.
 */
export function computeRealUsdBalanceSummary(params: {
  accounts: ReadonlyArray<CoinbaseAccountDetail>;
  keyPermissions?: (Pick<CoinbaseKeyPermissions, "portfolioUuid" | "portfolioType"> & {
    canView?: boolean;
    canTrade?: boolean;
    canTransfer?: boolean;
  }) | null;
  cfmSummary?: Pick<
    CoinbaseCfmBalanceSummary,
    "availableMarginUsd" | "totalUsdBalance" | "cbiUsdBalance" | "futuresBuyingPowerUsd"
  > | null;
  portfolioSpotUsdAvailable?: number | null;
  fetchedAtIso?: string;
}): CoinbaseRealUsdBalanceSummary {
  const portfolioUuid = String(params.keyPermissions?.portfolioUuid || "").trim() || null;
  const portfolioType = String(params.keyPermissions?.portfolioType || "").trim() || null;
  const canView =
    params.keyPermissions && typeof params.keyPermissions.canView === "boolean"
      ? params.keyPermissions.canView
      : null;
  const canTrade =
    params.keyPermissions && typeof params.keyPermissions.canTrade === "boolean"
      ? params.keyPermissions.canTrade
      : null;
  const canTransfer =
    params.keyPermissions && typeof params.keyPermissions.canTransfer === "boolean"
      ? params.keyPermissions.canTransfer
      : null;

  const filterByCurrency = (currencyCode: string) =>
    (params.accounts || []).filter((a) => {
      if (String(a.currency || "").trim().toUpperCase() !== currencyCode) return false;
      if (String(a.type || "").trim().toUpperCase() === "ACCOUNT_TYPE_VAULT") return false;
      if (a.ready === false) return false;
      return true;
    });

  const eligibleUsd = filterByCurrency("USD");
  const anyUsdHasPortfolioId = eligibleUsd.some((a) => Boolean(String(a.retailPortfolioId || "").trim()));
  const strictMatchedUsd =
    portfolioUuid && anyUsdHasPortfolioId
      ? eligibleUsd.filter((a) => String(a.retailPortfolioId || "").trim() === portfolioUuid)
      : eligibleUsd;

  const matchedPortfolioFallback =
    Boolean(portfolioUuid && anyUsdHasPortfolioId && strictMatchedUsd.length === 0 && eligibleUsd.length > 0);
  const matchedUsd = matchedPortfolioFallback ? eligibleUsd : strictMatchedUsd;

  let rawAvail = 0;
  let rawHold = 0;
  for (const a of matchedUsd) {
    const av = Number(a.availableBalance);
    const hd = Number(a.holdBalance);
    if (Number.isFinite(av) && av > 0) rawAvail += av;
    if (Number.isFinite(hd) && hd > 0) rawHold += hd;
  }

  const eligibleUsdc = filterByCurrency("USDC");
  const anyUsdcHasPortfolioId = eligibleUsdc.some((a) => Boolean(String(a.retailPortfolioId || "").trim()));
  const strictMatchedUsdc =
    portfolioUuid && anyUsdcHasPortfolioId
      ? eligibleUsdc.filter((a) => String(a.retailPortfolioId || "").trim() === portfolioUuid)
      : eligibleUsdc;
  const matchedUsdc =
    strictMatchedUsdc.length === 0 && eligibleUsdc.length > 0 ? eligibleUsdc : strictMatchedUsdc;
  let rawUsdcAvail = 0;
  for (const a of matchedUsdc) {
    const av = Number(a.availableBalance);
    if (Number.isFinite(av) && av > 0) rawUsdcAvail += av;
  }

  const accountsAvailableUsd = Number(rawAvail.toFixed(2));
  const accountsHoldUsd = Number(rawHold.toFixed(2));
  const usdcAvailableUsd = Number(rawUsdcAvail.toFixed(2));

  const portfolioSpotUsdAvailable =
    params.portfolioSpotUsdAvailable !== null &&
    params.portfolioSpotUsdAvailable !== undefined &&
    Number.isFinite(Number(params.portfolioSpotUsdAvailable))
      ? Number(Math.max(0, Number(params.portfolioSpotUsdAvailable)).toFixed(2))
      : null;

  const cfmAvailableMarginUsd =
    params.cfmSummary && Number.isFinite(params.cfmSummary.availableMarginUsd)
      ? Number(Math.max(0, params.cfmSummary.availableMarginUsd).toFixed(2))
      : null;
  const cfmTotalUsdBalance =
    params.cfmSummary && Number.isFinite(params.cfmSummary.totalUsdBalance)
      ? Number(Math.max(0, params.cfmSummary.totalUsdBalance).toFixed(2))
      : null;
  const cbiUsdBalance =
    params.cfmSummary &&
    params.cfmSummary.cbiUsdBalance !== undefined &&
    Number.isFinite(params.cfmSummary.cbiUsdBalance)
      ? Number(Math.max(0, params.cfmSummary.cbiUsdBalance).toFixed(2))
      : null;
  const futuresBuyingPowerUsd =
    params.cfmSummary &&
    params.cfmSummary.futuresBuyingPowerUsd !== undefined &&
    Number.isFinite(params.cfmSummary.futuresBuyingPowerUsd)
      ? Number(Math.max(0, params.cfmSummary.futuresBuyingPowerUsd).toFixed(2))
      : null;

  const spotPfAvail = portfolioSpotUsdAvailable ?? 0;
  const cfmAvail = cfmAvailableMarginUsd ?? 0;
  const effectiveAvailableUsd = Number(Math.max(accountsAvailableUsd, spotPfAvail, cfmAvail).toFixed(2));
  const source: CoinbaseRealUsdBalanceSummary["source"] =
    effectiveAvailableUsd <= 0
      ? "none"
      : cfmAvail >= accountsAvailableUsd && cfmAvail >= spotPfAvail && cfmAvail > 0
        ? "cfm_margin"
        : spotPfAvail > accountsAvailableUsd
          ? "portfolio_spot"
          : "accounts_available";

  return {
    accountsAvailableUsd,
    accountsHoldUsd,
    portfolioSpotUsdAvailable,
    cfmAvailableMarginUsd,
    cfmTotalUsdBalance,
    cbiUsdBalance,
    futuresBuyingPowerUsd,
    usdcAvailableUsd,
    effectiveAvailableUsd,
    portfolioUuid,
    portfolioType,
    canView,
    canTrade,
    canTransfer,
    matchedAccountCount: matchedUsd.length,
    matchedPortfolioFallback,
    source,
    fetchedAtIso: params.fetchedAtIso || new Date().toISOString(),
  };
}

export interface CoinbaseCfmRemotePosition {
  productId: string;
  side: "LONG" | "SHORT";
  contracts: number;
  avgEntryPrice: number;
  currentPrice: number;
  unrealizedPnlUsd: number;
}

export interface CoinbasePlacedOrderResult {
  success: boolean;
  reconciledAfterTimeout: boolean;
  clientOrderId: string;
  orderId: string | null;
  status: string;
  rejectReason?: string;
  raw?: Record<string, unknown>;
}

// ============================================================================
// COINBASE ADVANCED TRADE & CFM CLIENT
// ============================================================================

export interface CoinbaseClientOptions {
  baseUrl?: string;
  credentials?: CoinbaseCdpCredentials | null;
  userId?: number;
  requestTimeoutMs?: number;
  maxGetRetries?: number;
  publicRatePerSec?: number;
  privateRatePerSec?: number;
  /** Optional bounded disk cache directory for 90–180d candle pagination. */
  diskCacheDir?: string | null;
  maxDiskCacheBytes?: number;
  intentStore?: CoinbaseOrderIntentStore;
  /** Conservative hourly funding fallback when unauthenticated endpoint omits `funding_rate` (default: 0.00001 = 0.001%/h). */
  assumedHourlyFundingRate?: number;
  fetchImpl?: typeof fetch;
}

function validateSafeBaseUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === "https:") return parsed;
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")
  ) {
    return parsed;
  }
  throw new Error(`Insecure Coinbase baseUrl rejected: ${rawUrl}. Only https:// (or local mock 127.0.0.1) is permitted.`);
}

const COINBASE_GRANULARITY_SEC: Record<"FIFTEEN_MINUTE" | "ONE_HOUR", number> = {
  FIFTEEN_MINUTE: 900,
  ONE_HOUR: 3600,
};

export class CoinbaseClient {
  private readonly baseUrlObj: URL;
  private readonly baseUrl: string;
  private readonly credentials: CoinbaseCdpCredentials | null;
  private readonly parsedKey: crypto.KeyObject | null;
  private readonly userId: number;
  private readonly timeoutMs: number;
  private readonly maxGetRetries: number;
  private readonly publicLimiter: TokenBucketLimiter;
  private readonly privateLimiter: TokenBucketLimiter;
  private readonly diskCacheDir: string | null;
  private readonly maxDiskCacheBytes: number;
  private readonly intentStore: CoinbaseOrderIntentStore;
  private readonly assumedHourlyFundingRate: number;
  private readonly fetchFn: typeof fetch;

  private clockOffsetMs = 0;
  private lastClockSyncMs = 0;
  private cachedProducts: { fetchedAtMs: number; specs: Record<CryptoAssetSymbol, CfmProductSpec>; fundingByProduct: Map<string, number> } | null = null;
  private candleMemCache = new Map<string, { fetchedAtMs: number; candles: CryptoCandle[] }>();

  constructor(options: CoinbaseClientOptions = {}) {
    this.baseUrlObj = validateSafeBaseUrl(options.baseUrl || COINBASE_DEFAULT_REST_BASE_URL);
    this.baseUrl = this.baseUrlObj.origin;
    this.credentials = options.credentials || null;
    this.parsedKey = this.credentials ? parseAndValidateCdpEcdsaKey(this.credentials.privateKeyPem) : null;
    this.userId = Math.trunc(options.userId ?? 0);
    this.timeoutMs = Math.max(100, options.requestTimeoutMs ?? 8_000);
    this.maxGetRetries = Math.max(0, options.maxGetRetries ?? 3);
    this.publicLimiter = new TokenBucketLimiter(options.publicRatePerSec ?? 8, 10);
    this.privateLimiter = new TokenBucketLimiter(options.privateRatePerSec ?? 12, 15);
    this.diskCacheDir = options.diskCacheDir || null;
    this.maxDiskCacheBytes = Math.max(1_048_576, options.maxDiskCacheBytes ?? 20 * 1024 * 1024);
    this.intentStore = options.intentStore || new InMemoryOrderIntentStore();
    this.assumedHourlyFundingRate = Number.isFinite(options.assumedHourlyFundingRate)
      ? Number(options.assumedHourlyFundingRate)
      : 0.00001;
    this.fetchFn = options.fetchImpl || globalThis.fetch;
  }

  getClockOffsetMs(): number {
    return this.clockOffsetMs;
  }

  getMaskedKeyName(): string {
    return maskCdpKeyName(this.credentials?.keyName);
  }

  pruneMemCache(nowMs = Date.now(), aggressive = false): number {
    let pruned = 0;
    for (const [k, v] of this.candleMemCache.entries()) {
      if (aggressive || nowMs - v.fetchedAtMs > 5 * 60_000) {
        this.candleMemCache.delete(k);
        pruned++;
      }
    }
    return pruned;
  }

  private nowAdjustedEpochSec(): number {
    return Math.floor((Date.now() + this.clockOffsetMs) / 1000);
  }

  /**
   * Synchronizes local clock offset against Coinbase's `/api/v3/brokerage/time` endpoint so `nbf`/`exp` JWT claims
   * remain valid even if host NTP drifts by several seconds.
   */
  async syncServerClock(): Promise<{ serverEpochSec: number; offsetMs: number }> {
    const t0 = Date.now();
    const data = await this.requestJson("GET", `${COINBASE_BROKERAGE_PREFIX}/time`, { auth: false });
    const t1 = Date.now();
    const rttHalf = (t1 - t0) / 2;
    const serverMillis =
      Number(data?.epochMillis) ||
      (Number(data?.epochSeconds) ? Number(data.epochSeconds) * 1000 : Date.parse(String(data?.iso || "")));

    if (!Number.isFinite(serverMillis) || serverMillis <= 0) {
      throw new Error("Respuesta inválida del servidor de tiempo de Coinbase.");
    }
    this.clockOffsetMs = Math.round(serverMillis - (t0 + rttHalf));
    this.lastClockSyncMs = t1;
    return { serverEpochSec: Math.floor(serverMillis / 1000), offsetMs: this.clockOffsetMs };
  }

  private async ensureClockSyncedForAuth(): Promise<void> {
    if (Date.now() - this.lastClockSyncMs > 15 * 60_000) {
      try {
        await this.syncServerClock();
      } catch {
        // Keep last known offset if public time endpoint transiently fails
      }
    }
  }

  private async requestJson(
    method: "GET" | "POST",
    pathWithQuery: string,
    opts: { auth: boolean; body?: unknown; allowRetries?: boolean }
  ): Promise<any> {
    if (opts.auth && (!this.credentials || !this.parsedKey)) {
      throw new Error("Credenciales CDP de Coinbase no configuradas.");
    }

    if (opts.auth) {
      await this.ensureClockSyncedForAuth();
    }

    const canRetry = opts.allowRetries ?? method === "GET";
    const maxAttempts = canRetry ? this.maxGetRetries + 1 : 1;
    const limiter = opts.auth ? this.privateLimiter : this.publicLimiter;
    const cleanPathNoQuery = pathWithQuery.split("?")[0];

    let lastErr: any = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await limiter.acquire();

      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }
      if (opts.auth && this.credentials && this.parsedKey) {
        // Fresh ES256 P1363 JWT per request!
        const jwt = buildCoinbaseCdpJwt({
          credentials: this.credentials,
          parsedPrivateKey: this.parsedKey,
          method,
          host: this.baseUrlObj.host,
          requestPath: cleanPathNoQuery,
          nowEpochSec: this.nowAdjustedEpochSec(),
        });
        headers.Authorization = `Bearer ${jwt}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("coinbase_http_timeout")), this.timeoutMs);

      try {
        const res = await this.fetchFn(`${this.baseUrl}${pathWithQuery}`, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });

        const text = await res.text();
        clearTimeout(timer);

        if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
          if (attempt + 1 < maxAttempts) {
            const retryHeaderMs = parseRetryAfterMs(res.headers.get("retry-after"));
            const expBackoffMs = Math.min(8_000, 200 * Math.pow(2, attempt)) + Math.floor(Math.random() * 120);
            await new Promise((r) => setTimeout(r, retryHeaderMs ?? expBackoffMs));
            continue;
          }
        }

        if (!res.ok) {
          let detail = text.slice(0, 280);
          try {
            const parsed = JSON.parse(text);
            detail = String(parsed?.message || parsed?.error_details || parsed?.error || detail);
          } catch {
            // keep text preview
          }
          const err: any = new Error(`Coinbase HTTP ${res.status}: ${detail}`);
          err.status = res.status;
          throw err;
        }

        return text ? JSON.parse(text) : {};
      } catch (err: any) {
        clearTimeout(timer);
        lastErr = err;
        const isAbortOrNetwork =
          err?.name === "AbortError" ||
          /timeout|fetch|network|ECONN|socket/i.test(String(err?.message || ""));
        if (canRetry && isAbortOrNetwork && attempt + 1 < maxAttempts) {
          const backoffMs = Math.min(5_000, 180 * Math.pow(2, attempt)) + Math.floor(Math.random() * 100);
          await new Promise((r) => setTimeout(r, backoffMs));
          continue;
        }
        throw err;
      }
    }

    throw lastErr || new Error("coinbase_request_failed");
  }

  // ==========================================================================
  // 1. PUBLIC ENDPOINTS: NANO PERP DISCOVERY, CANDLES, L2 BOOK, FUNDING
  // ==========================================================================

  async resolveCfmNanoPerpProducts(forceRefresh = false): Promise<Record<CryptoAssetSymbol, CfmProductSpec>> {
    if (!forceRefresh && this.cachedProducts && Date.now() - this.cachedProducts.fetchedAtMs < 10 * 60_000) {
      return { ...this.cachedProducts.specs };
    }

    const res = await this.requestJson(
      "GET",
      `${COINBASE_BROKERAGE_PREFIX}/market/products?product_type=FUTURE`,
      { auth: false }
    );
    const products: any[] = Array.isArray(res?.products) ? res.products : [];
    const specs: Record<CryptoAssetSymbol, CfmProductSpec> = {
      BTC: { ...DEFAULT_CFM_PRODUCT_SPECS.BTC },
      ETH: { ...DEFAULT_CFM_PRODUCT_SPECS.ETH },
      SOL: { ...DEFAULT_CFM_PRODUCT_SPECS.SOL },
    };
    const fundingByProduct = new Map<string, number>();

    const matchPrefix: Record<CryptoAssetSymbol, RegExp> = {
      BTC: /^BIP-.*-CDE$/i,
      ETH: /^ETP-.*-CDE$/i,
      SOL: /^SLP-.*-CDE$/i,
    };

    for (const asset of ["BTC", "ETH", "SOL"] as const) {
      const candidates = products.filter((p) => {
        const pid = String(p?.product_id || "");
        const fpd = p?.future_product_details || {};
        const root = String(fpd?.contract_root_unit || "").toUpperCase();
        const isPerpStyle =
          matchPrefix[asset].test(pid) ||
          (root === asset && String(fpd?.perpetual_details?.open_interest || "") !== "");
        return isPerpStyle && !p?.is_disabled && !p?.trading_disabled;
      });

      if (candidates.length > 0) {
        // Pick most liquid active perpetual-style nano contract
        candidates.sort((a, b) => Number(b?.volume_24h || 0) - Number(a?.volume_24h || 0));
        const chosen = candidates[0];
        const fpd = chosen.future_product_details || {};
        const tick = Number(chosen.price_increment || chosen.quote_increment || specs[asset].priceIncrement);
        const cSize = Number(fpd.contract_size || specs[asset].contractSize);
        const bInc = Number(chosen.base_increment || 1);
        const bMin = Number(chosen.base_min_size || 1);
        const intraRate = Number(fpd?.intraday_margin_rate?.long_margin_rate || specs[asset].intradayMarginRate);
        const overLong = Number(fpd?.overnight_margin_rate?.long_margin_rate || specs[asset].overnightMarginRateLong);
        const overShort = Number(fpd?.overnight_margin_rate?.short_margin_rate || specs[asset].overnightMarginRateShort);
        const maxLev = intraRate > 0 ? Math.max(1, Math.round(1 / intraRate)) : specs[asset].maxExchangeLeverage;

        specs[asset] = {
          asset,
          productId: String(chosen.product_id),
          spotProxyProductId: `${asset}-USD`,
          displayName: String(chosen.display_name || specs[asset].displayName),
          contractSize: cSize > 0 ? cSize : specs[asset].contractSize,
          baseIncrement: bInc > 0 ? bInc : 1,
          baseMinSize: bMin > 0 ? bMin : 1,
          priceIncrement: tick > 0 ? tick : specs[asset].priceIncrement,
          intradayMarginRate: intraRate > 0 ? intraRate : specs[asset].intradayMarginRate,
          overnightMarginRateLong: overLong > 0 ? overLong : specs[asset].overnightMarginRateLong,
          overnightMarginRateShort: overShort > 0 ? overShort : specs[asset].overnightMarginRateShort,
          maxExchangeLeverage: maxLev,
        };

        const rawFunding = fpd?.perpetual_details?.funding_rate;
        if (rawFunding !== undefined && rawFunding !== null && String(rawFunding).trim() !== "") {
          const parsedFunding = Number(rawFunding);
          if (Number.isFinite(parsedFunding)) {
            fundingByProduct.set(String(chosen.product_id), parsedFunding);
          }
        }
      }
    }

    this.cachedProducts = { fetchedAtMs: Date.now(), specs, fundingByProduct };
    return { ...specs };
  }

  private readDiskCachedCandles(cacheKey: string): CryptoCandle[] | null {
    if (!this.diskCacheDir) return null;
    try {
      const safeName = cacheKey.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json";
      const filePath = path.join(this.diskCacheDir, safeName);
      if (!fs.existsSync(filePath)) return null;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(raw?.candles)) return raw.candles;
    } catch {
      // ignore cache miss
    }
    return null;
  }

  private writeDiskCachedCandles(cacheKey: string, candles: CryptoCandle[]): void {
    if (!this.diskCacheDir) return;
    try {
      fs.mkdirSync(this.diskCacheDir, { recursive: true });
      // Enforce total disk cache byte cap
      const files = fs
        .readdirSync(this.diskCacheDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const fp = path.join(this.diskCacheDir!, f);
          const st = fs.statSync(fp);
          return { fp, size: st.size, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs);

      let totalBytes = files.reduce((acc, f) => acc + f.size, 0);
      while (totalBytes > this.maxDiskCacheBytes * 0.85 && files.length > 0) {
        const oldest = files.shift()!;
        try {
          fs.unlinkSync(oldest.fp);
          totalBytes -= oldest.size;
        } catch {
          break;
        }
      }

      const safeName = cacheKey.replace(/[^a-zA-Z0-9_-]/g, "_") + ".json";
      const filePath = path.join(this.diskCacheDir, safeName);
      fs.writeFileSync(filePath, JSON.stringify({ savedAt: Date.now(), candles }));
    } catch {
      // non-fatal cache write failure
    }
  }

  /**
   * Paginates up to 180+ days of raw `FIFTEEN_MINUTE` or `ONE_HOUR` candles (`<= 300` bars per request).
   */
  async fetchPaginatedProductCandles(params: {
    productId: string;
    granularity: "FIFTEEN_MINUTE" | "ONE_HOUR";
    startSec: number;
    endSec: number;
    useCache?: boolean;
  }): Promise<ReturnType<typeof validateAndCleanCandles>> {
    const intervalSec = COINBASE_GRANULARITY_SEC[params.granularity];
    const alignedStart = Math.floor(params.startSec / intervalSec) * intervalSec;
    const alignedEnd = Math.floor(params.endSec / intervalSec) * intervalSec;
    const cacheKey = `${params.productId}_${params.granularity}_${alignedStart}_${alignedEnd}`;

    if (params.useCache !== false) {
      const mem = this.candleMemCache.get(cacheKey);
      if (mem && Date.now() - mem.fetchedAtMs < 5 * 60_000) {
        return validateAndCleanCandles(mem.candles, intervalSec);
      }
      const disk = this.readDiskCachedCandles(cacheKey);
      if (disk && disk.length > 0) {
        return validateAndCleanCandles(disk, intervalSec);
      }
    }

    const maxBarsPerReq = 300;
    const stepSec = maxBarsPerReq * intervalSec;
    const collected: CryptoCandle[] = [];

    for (let cursorStart = alignedStart; cursorStart < alignedEnd; cursorStart += stepSec) {
      const chunkEnd = Math.min(alignedEnd, cursorStart + stepSec - intervalSec);
      const q = new URLSearchParams({
        start: String(cursorStart),
        end: String(chunkEnd),
        granularity: params.granularity,
      });
      const data = await this.requestJson(
        "GET",
        `${COINBASE_BROKERAGE_PREFIX}/market/products/${encodeURIComponent(params.productId)}/candles?${q.toString()}`,
        { auth: false }
      );
      const list: any[] = Array.isArray(data?.candles) ? data.candles : [];
      for (const item of list) {
        const ts = Number(item?.start);
        // Strictly discard any candle that has NOT yet closed by `params.endSec`!
        if (ts + intervalSec > params.endSec) continue;
        collected.push({
          ts,
          open: Number(item?.open),
          high: Number(item?.high),
          low: Number(item?.low),
          close: Number(item?.close),
          volume: Number(item?.volume),
        });
      }
    }

    const cleaned = validateAndCleanCandles(collected, intervalSec);
    if (params.useCache !== false && cleaned.candles.length > 0) {
      if (this.candleMemCache.size >= 48) {
        const oldestKey = this.candleMemCache.keys().next().value;
        if (oldestKey) this.candleMemCache.delete(oldestKey);
      }
      this.candleMemCache.set(cacheKey, { fetchedAtMs: Date.now(), candles: cleaned.candles });
      this.writeDiskCachedCandles(cacheKey, cleaned.candles);
    }

    return cleaned;
  }

  /**
   * Fetches `15m`, `1h`, or resampled UTC `4h` candles for `BTC`, `ETH`, or `SOL`.
   * Uses the live CFTC nano perp directly when coverage is >= 90%, or falls back to `BTC-USD`/`ETH-USD`/`SOL-USD`
   * (`dataSource: "spot_proxy"`), computing exact basis bps over any overlapping bars!
   */
  async fetchAssetCandlesWithMetadata(params: {
    asset: CryptoAssetSymbol;
    granularity: "FIFTEEN_MINUTE" | "ONE_HOUR" | "FOUR_HOUR";
    startSec: number;
    endSec: number;
    productSpec?: CfmProductSpec;
    useCache?: boolean;
  }): Promise<HistoricalCandlesDataset> {
    const spec = params.productSpec || (await this.resolveCfmNanoPerpProducts())[params.asset];
    const baseGranularity: "FIFTEEN_MINUTE" | "ONE_HOUR" =
      params.granularity === "FOUR_HOUR" ? "ONE_HOUR" : params.granularity;
    const baseIntervalSec = COINBASE_GRANULARITY_SEC[baseGranularity];
    const expectedBars = Math.max(1, Math.floor((params.endSec - params.startSec) / baseIntervalSec));

    let perpReport: ReturnType<typeof validateAndCleanCandles> | null = null;
    try {
      perpReport = await this.fetchPaginatedProductCandles({
        productId: spec.productId,
        granularity: baseGranularity,
        startSec: params.startSec,
        endSec: params.endSec,
        useCache: params.useCache,
      });
    } catch {
      perpReport = null;
    }

    const perpCoverage = perpReport ? perpReport.candles.length / expectedBars : 0;
    const perpCoversStart =
      perpReport &&
      perpReport.candles.length > 0 &&
      perpReport.candles[0].ts <= params.startSec + baseIntervalSec * 6;

    if (perpReport && perpCoverage >= 0.9 && perpCoversStart) {
      const outCandles =
        params.granularity === "FOUR_HOUR"
          ? resample1hTo4hUtc(perpReport.candles, params.endSec, true)
          : perpReport.candles;
      return {
        asset: params.asset,
        granularity: params.granularity,
        productIdUsed: spec.productId,
        dataSource: "perp",
        candles: outCandles,
        duplicatesRemoved: perpReport.duplicatesRemoved,
        anomaliesDropped: perpReport.anomaliesDropped,
        missingBarsCount: perpReport.missingBarsCount,
        basisOverlap: null,
      };
    }

    // Fallback to Spot Proxy (`BTC-USD` / `ETH-USD` / `SOL-USD`) and report basis on overlap
    const spotReport = await this.fetchPaginatedProductCandles({
      productId: spec.spotProxyProductId,
      granularity: baseGranularity,
      startSec: params.startSec,
      endSec: params.endSec,
      useCache: params.useCache,
    });

    let basisOverlap: BasisOverlapReport | null = null;
    if (perpReport && perpReport.candles.length >= 5 && spotReport.candles.length >= 5) {
      const spotByTs = new Map<number, number>();
      for (const sc of spotReport.candles) spotByTs.set(sc.ts, sc.close);
      const diffsBps: number[] = [];
      for (const pc of perpReport.candles) {
        const scClose = spotByTs.get(pc.ts);
        if (scClose !== undefined && scClose > 0) {
          diffsBps.push(((pc.close - scClose) / scClose) * 10_000);
        }
      }
      if (diffsBps.length > 0) {
        diffsBps.sort((a, b) => a - b);
        const sum = diffsBps.reduce((a, b) => a + b, 0);
        const mid = diffsBps[Math.floor(diffsBps.length / 2)];
        const maxAbs = Math.max(Math.abs(diffsBps[0]), Math.abs(diffsBps[diffsBps.length - 1]));
        basisOverlap = {
          overlapBars: diffsBps.length,
          meanBasisBps: Number((sum / diffsBps.length).toFixed(2)),
          medianBasisBps: Number(mid.toFixed(2)),
          maxAbsBasisBps: Number(maxAbs.toFixed(2)),
        };
      }
    }

    const outCandles =
      params.granularity === "FOUR_HOUR"
        ? resample1hTo4hUtc(spotReport.candles, params.endSec, true)
        : spotReport.candles;

    return {
      asset: params.asset,
      granularity: params.granularity,
      productIdUsed: spec.spotProxyProductId,
      dataSource: "spot_proxy",
      candles: outCandles,
      duplicatesRemoved: spotReport.duplicatesRemoved,
      anomaliesDropped: spotReport.anomaliesDropped,
      missingBarsCount: spotReport.missingBarsCount,
      basisOverlap,
    };
  }

  async getPublicProductBook(productId: string, limit = 10): Promise<CoinbaseL2BookSummary> {
    const q = new URLSearchParams({ product_id: productId, limit: String(limit) });
    const data = await this.requestJson(
      "GET",
      `${COINBASE_BROKERAGE_PREFIX}/market/product_book?${q.toString()}`,
      { auth: false }
    );
    const pb = data?.pricebook || {};
    const bids: Array<{ price: string; size: string }> = Array.isArray(pb.bids) ? pb.bids : [];
    const asks: Array<{ price: string; size: string }> = Array.isArray(pb.asks) ? pb.asks : [];

    if (bids.length === 0 || asks.length === 0) {
      throw new Error(`Libro L2 vacío o incompleto en Coinbase para ${productId}.`);
    }

    // Sort bids descending, asks ascending
    const sortedBids = bids
      .map((b) => ({ price: Number(b.price), size: Number(b.size) }))
      .filter((b) => b.price > 0 && b.size > 0)
      .sort((a, b) => b.price - a.price);
    const sortedAsks = asks
      .map((a) => ({ price: Number(a.price), size: Number(a.size) }))
      .filter((a) => a.price > 0 && a.size > 0)
      .sort((a, b) => a.price - b.price);

    if (sortedBids.length === 0 || sortedAsks.length === 0 || sortedBids[0].price >= sortedAsks[0].price) {
      throw new Error(`Libro L2 cruzado o inválido en Coinbase para ${productId}.`);
    }

    const bestBid = sortedBids[0].price;
    const bestAsk = sortedAsks[0].price;
    const midPrice = (bestBid + bestAsk) / 2;
    const spreadBps = ((bestAsk - bestBid) / midPrice) * 10_000;

    let bidDepth = 0;
    let askDepth = 0;
    for (let i = 0; i < Math.min(5, sortedBids.length); i++) bidDepth += sortedBids[i].size;
    for (let i = 0; i < Math.min(5, sortedAsks.length); i++) askDepth += sortedAsks[i].size;
    const denom = bidDepth + askDepth;
    const obi = denom > 0 ? (bidDepth - askDepth) / denom : 0;

    return {
      productId,
      bestBid,
      bestAsk,
      midPrice,
      spreadBps: Number(spreadBps.toFixed(3)),
      obi: Number(obi.toFixed(4)),
      bidDepthTop5Contracts: bidDepth,
      askDepthTop5Contracts: askDepth,
      timestampIso: String(pb.time || new Date().toISOString()),
    };
  }

  async getCurrentFundingRate(productId: string): Promise<CoinbaseFundingSnapshot> {
    try {
      const data = await this.requestJson(
        "GET",
        `${COINBASE_BROKERAGE_PREFIX}/market/products/${encodeURIComponent(productId)}`,
        { auth: Boolean(this.credentials && this.parsedKey) }
      );
      const rawRate = data?.future_product_details?.perpetual_details?.funding_rate;
      if (rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== "") {
        const parsed = Number(rawRate);
        if (Number.isFinite(parsed)) {
          return { productId, hourlyFundingRate: parsed, fundingSource: "exchange" };
        }
      }
    } catch {
      // Fall back to conservative assumed rate
    }
    return {
      productId,
      hourlyFundingRate: this.assumedHourlyFundingRate,
      fundingSource: "assumed_conservative",
    };
  }

  // ==========================================================================
  // 2. AUTHENTICATED ENDPOINTS: PERMISSIONS, CFM BALANCES/POSITIONS, ORDERS
  // ==========================================================================

  async getKeyPermissions(): Promise<CoinbaseKeyPermissions> {
    const data = await this.requestJson("GET", `${COINBASE_BROKERAGE_PREFIX}/key_permissions`, {
      auth: true,
    });
    return {
      canView: Boolean(data?.can_view),
      canTrade: Boolean(data?.can_trade),
      canTransfer: Boolean(data?.can_transfer),
      portfolioUuid: String(data?.portfolio_uuid || ""),
      portfolioType: String(data?.portfolio_type || ""),
    };
  }

  /**
   * Mandatory security check before saving or enabling `live` trading:
   * - Requires `can_view === true` and `can_trade === true`.
   * - HARD REJECTS if `can_transfer === true`!
   */
  async verifyKeyPermissionsForLive(): Promise<{
    ok: boolean;
    permissions: CoinbaseKeyPermissions;
    error?: string;
  }> {
    const perms = await this.getKeyPermissions();
    if (perms.canTransfer) {
      return {
        ok: false,
        permissions: perms,
        error:
          "SEGURIDAD BLOQUEADA: La API Key de Coinbase tiene permiso de retiro/transferencia (can_transfer=true). Por seguridad, revócala inmediatamente y crea una API Key únicamente con permisos View + Trade.",
      };
    }
    if (!perms.canView || !perms.canTrade) {
      return {
        ok: false,
        permissions: perms,
        error: `Permisos insuficientes en API Key (can_view=${perms.canView}, can_trade=${perms.canTrade}). Habilita View y Trade sin Transfer.`,
      };
    }
    return { ok: true, permissions: perms };
  }

  async getCfmBalanceSummary(): Promise<CoinbaseCfmBalanceSummary> {
    const data = await this.requestJson("GET", `${COINBASE_BROKERAGE_PREFIX}/cfm/balance_summary`, {
      auth: true,
    });
    const bs = data?.balance_summary || {};
    const numVal = (field: any): number => {
      if (field === null || field === undefined) return 0;
      if (typeof field === "object" && field.value !== undefined) return Number(field.value) || 0;
      return Number(field) || 0;
    };
    return {
      totalUsdBalance: numVal(bs.total_usd_balance) || numVal(bs.cfm_usd_balance),
      availableMarginUsd: numVal(bs.available_margin),
      initialMarginUsd: numVal(bs.initial_margin),
      unrealizedPnlUsd: numVal(bs.unrealized_pnl),
      dailyRealizedPnlUsd: numVal(bs.daily_realized_pnl),
      liquidationBufferPct: numVal(bs.liquidation_buffer_percentage),
      cbiUsdBalance: numVal(bs.cbi_usd_balance),
      futuresBuyingPowerUsd: numVal(bs.futures_buying_power),
    };
  }

  async getCfmPositions(): Promise<CoinbaseCfmRemotePosition[]> {
    const data = await this.requestJson("GET", `${COINBASE_BROKERAGE_PREFIX}/cfm/positions`, {
      auth: true,
    });
    const list: any[] = Array.isArray(data?.positions) ? data.positions : [];
    const out: CoinbaseCfmRemotePosition[] = [];
    for (const p of list) {
      const contracts = Math.abs(Number(p?.number_of_contracts ?? p?.net_size ?? 0));
      if (!(contracts > 0)) continue;
      const rawSide = String(p?.side || "").toUpperCase();
      const side: "LONG" | "SHORT" = rawSide.includes("SHORT") ? "SHORT" : "LONG";
      out.push({
        productId: String(p?.product_id || ""),
        side,
        contracts,
        avgEntryPrice: Number(p?.avg_entry_price || p?.entry_vwap || 0),
        currentPrice: Number(p?.current_price || 0),
        unrealizedPnlUsd: Number(p?.unrealized_pnl || 0),
      });
    }
    return out;
  }

  async getAccounts(): Promise<CoinbaseAccountDetail[]> {
    const out: CoinbaseAccountDetail[] = [];
    let cursor: string | null = null;

    for (let page = 0; page < 5; page++) {
      const q = new URLSearchParams({ limit: "250" });
      if (cursor) q.set("cursor", cursor);
      const data = await this.requestJson(
        "GET",
        `${COINBASE_BROKERAGE_PREFIX}/accounts?${q.toString()}`,
        { auth: true }
      );
      const accs: any[] = Array.isArray(data?.accounts) ? data.accounts : [];
      for (const a of accs) {
        const avRaw = a?.available_balance?.value ?? a?.available_balance ?? 0;
        const hdRaw = a?.hold?.value ?? a?.hold ?? 0;
        out.push({
          uuid: String(a?.uuid || ""),
          name: String(a?.name || ""),
          currency: String(a?.currency || a?.available_balance?.currency || ""),
          availableBalance: Number(avRaw) || 0,
          holdBalance: Number(hdRaw) || 0,
          retailPortfolioId: String(a?.retail_portfolio_id || ""),
          type: String(a?.type || ""),
          isDefault: Boolean(a?.default),
          ready: a?.ready !== false,
        });
      }
      const hasNext = Boolean(data?.has_next);
      const nextCursor = String(data?.cursor || "").trim();
      if (!hasNext || !nextCursor || accs.length === 0) break;
      cursor = nextCursor;
    }

    return out;
  }

  async listPortfolios(): Promise<Array<{ uuid: string; name: string; type: string; deleted: boolean }>> {
    const data = await this.requestJson("GET", `${COINBASE_BROKERAGE_PREFIX}/portfolios`, {
      auth: true,
    });
    const list: any[] = Array.isArray(data?.portfolios) ? data.portfolios : [];
    return list
      .map((p) => ({
        uuid: String(p?.uuid || ""),
        name: String(p?.name || ""),
        type: String(p?.type || ""),
        deleted: Boolean(p?.deleted),
      }))
      .filter((p) => Boolean(p.uuid) && !p.deleted);
  }

  async getPortfolioSpotUsdAvailable(portfolioUuid: string): Promise<number | null> {
    const uuid = String(portfolioUuid || "").trim();
    if (!uuid) return null;
    const data = await this.requestJson(
      "GET",
      `${COINBASE_BROKERAGE_PREFIX}/portfolios/${encodeURIComponent(uuid)}?currency=USD`,
      { auth: true }
    );
    const breakdown = data?.breakdown || {};
    const spotPositions: any[] = Array.isArray(breakdown?.spot_positions) ? breakdown.spot_positions : [];
    let usdAvail = 0;
    let foundUsdPos = false;
    for (const sp of spotPositions) {
      const asset = String(sp?.asset || "").trim().toUpperCase();
      if (asset !== "USD") continue;
      foundUsdPos = true;
      const avail = Number(sp?.available_to_trade_fiat ?? sp?.available_to_trade_crypto ?? 0);
      if (Number.isFinite(avail) && avail > 0) usdAvail += avail;
    }
    if (foundUsdPos) {
      return Number(usdAvail.toFixed(2));
    }
    return 0;
  }

  /**
   * Reads the user's real USD balance tied to the CDP key's Principal portfolio:
   * - `GET /api/v3/brokerage/accounts` (`available_balance` in `USD` only, excluding holds & non-USD assets)
   * - `GET /api/v3/brokerage/key_permissions` (Principal `portfolio_uuid`)
   * - `GET /api/v3/brokerage/portfolios/{uuid}` (fallback spot USD check when accounts returns 0)
   * - `GET /api/v3/brokerage/cfm/balance_summary` (futures `available_margin`, non-fatal if CFM not active)
   */
  async getRealUsdBalanceSummary(): Promise<CoinbaseRealUsdBalanceSummary> {
    const [permRes, accountsRes, cfmRes] = await Promise.allSettled([
      this.getKeyPermissions(),
      this.getAccounts(),
      this.getCfmBalanceSummary(),
    ]);

    if (accountsRes.status === "rejected") {
      throw accountsRes.reason;
    }

    const perms = permRes.status === "fulfilled" ? permRes.value : null;
    const cfm = cfmRes.status === "fulfilled" ? cfmRes.value : null;

    const prelim = computeRealUsdBalanceSummary({
      accounts: accountsRes.value,
      keyPermissions: perms,
      cfmSummary: cfm,
    });

    let portfolioSpotUsdAvailable: number | null = null;
    if (prelim.effectiveAvailableUsd <= 0) {
      try {
        let targetUuid = String(perms?.portfolioUuid || "").trim();
        if (!targetUuid) {
          const pfs = await this.listPortfolios();
          const def =
            pfs.find((p) => p.type.toUpperCase() === "DEFAULT") ||
            pfs.find((p) => p.type.toUpperCase() === "CONSUMER") ||
            pfs[0];
          if (def) targetUuid = def.uuid;
        }
        if (targetUuid) {
          portfolioSpotUsdAvailable = await this.getPortfolioSpotUsdAvailable(targetUuid);
        }
      } catch {
        // Non-fatal: keep accounts + CFM summary
      }
    }

    return computeRealUsdBalanceSummary({
      accounts: accountsRes.value,
      keyPermissions: perms,
      cfmSummary: cfm,
      portfolioSpotUsdAvailable,
    });
  }

  async listRecentOrders(params?: {
    productId?: string;
    orderStatus?: string[];
    limit?: number;
  }): Promise<Array<{ orderId: string; clientOrderId: string; productId: string; side: string; status: string }>> {
    const q = new URLSearchParams();
    if (params?.productId) q.append("product_ids", params.productId);
    if (params?.orderStatus) {
      for (const st of params.orderStatus) q.append("order_status", st);
    }
    q.set("limit", String(params?.limit ?? 50));
    const qs = q.toString();
    const data = await this.requestJson(
      "GET",
      `${COINBASE_BROKERAGE_PREFIX}/orders/historical/batch${qs ? `?${qs}` : ""}`,
      { auth: true }
    );
    const orders: any[] = Array.isArray(data?.orders) ? data.orders : [];
    return orders.map((o) => ({
      orderId: String(o?.order_id || ""),
      clientOrderId: String(o?.client_order_id || ""),
      productId: String(o?.product_id || ""),
      side: String(o?.side || ""),
      status: String(o?.status || ""),
    }));
  }

  async cancelOrdersBatch(orderIds: string[]): Promise<{ cancelledIds: string[] }> {
    const clean = orderIds.map((id) => String(id || "").trim()).filter(Boolean);
    if (clean.length === 0) return { cancelledIds: [] };
    const data = await this.requestJson("POST", `${COINBASE_BROKERAGE_PREFIX}/orders/batch_cancel`, {
      auth: true,
      body: { order_ids: clean },
      allowRetries: false,
    });
    const results: any[] = Array.isArray(data?.results) ? data.results : [];
    const cancelledIds = results.filter((r) => Boolean(r?.success)).map((r) => String(r?.order_id || ""));
    return { cancelledIds };
  }

  /**
   * Write-ahead idempotent order dispatcher.
   * 1. Persists `CoinbaseOrderIntentRecord` (`PENDING_SEND`) BEFORE sending `POST /orders`.
   * 2. On timeout / network / 5xx uncertainty, reconciles by `client_order_id` via `listRecentOrders`
   *    so an in-flight executed/resting order is NEVER duplicated!
   */
  private async submitIdempotentOrder(params: {
    clientOrderId: string;
    productId: string;
    side: "BUY" | "SELL";
    orderKind: CoinbaseOrderIntentRecord["orderKind"];
    contracts: number;
    limitPrice?: number;
    stopPrice?: number;
    orderConfiguration: Record<string, unknown>;
    leverage?: number;
    marginType?: "CROSS" | "ISOLATED";
  }): Promise<CoinbasePlacedOrderResult> {
    const clientOrderId = String(params.clientOrderId || "").trim();
    if (!clientOrderId) {
      throw new Error("clientOrderId obligatorio para idempotencia en Coinbase.");
    }

    const existingIntent = this.intentStore.getIntent(clientOrderId);
    if (
      existingIntent &&
      (existingIntent.status === "CONFIRMED" || existingIntent.status === "RECONCILED_AFTER_TIMEOUT")
    ) {
      return {
        success: true,
        reconciledAfterTimeout: true,
        clientOrderId,
        orderId: existingIntent.exchangeOrderId || null,
        status: existingIntent.status,
      };
    }

    const nowIso = new Date().toISOString();
    const intent: CoinbaseOrderIntentRecord = {
      clientOrderId,
      userId: this.userId,
      productId: params.productId,
      side: params.side,
      orderKind: params.orderKind,
      contracts: params.contracts,
      limitPrice: params.limitPrice,
      stopPrice: params.stopPrice,
      status: "PENDING_SEND",
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    // Write-Ahead persistence BEFORE network I/O!
    this.intentStore.saveIntent(intent);

    const payload: Record<string, unknown> = {
      client_order_id: clientOrderId,
      product_id: params.productId,
      side: params.side,
      order_configuration: params.orderConfiguration,
    };
    if (params.leverage !== undefined && params.leverage > 0) {
      payload.leverage = String(Number(params.leverage.toFixed(2)));
    }
    if (params.marginType) {
      payload.margin_type = params.marginType;
    }

    try {
      const resp = await this.requestJson("POST", `${COINBASE_BROKERAGE_PREFIX}/orders`, {
        auth: true,
        body: payload,
        allowRetries: false,
      });

      if (resp?.success === false) {
        const errResp = resp?.error_response || {};
        const reason = String(
          errResp?.preview_failure_reason || errResp?.new_order_failure_reason || errResp?.message || "order_rejected"
        );
        this.intentStore.saveIntent({
          ...intent,
          status: "REJECTED",
          updatedAtIso: new Date().toISOString(),
          error: reason,
        });
        return {
          success: false,
          reconciledAfterTimeout: false,
          clientOrderId,
          orderId: null,
          status: "REJECTED",
          rejectReason: reason,
          raw: resp,
        };
      }

      const sr = resp?.success_response || {};
      const orderId = String(sr?.order_id || resp?.order_id || "") || null;
      this.intentStore.saveIntent({
        ...intent,
        status: "CONFIRMED",
        exchangeOrderId: orderId,
        updatedAtIso: new Date().toISOString(),
      });
      return {
        success: true,
        reconciledAfterTimeout: false,
        clientOrderId,
        orderId,
        status: "CONFIRMED",
        raw: resp,
      };
    } catch (err: any) {
      const status = Number(err?.status || 0);
      const isDefiniteClientReject = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (isDefiniteClientReject) {
        this.intentStore.saveIntent({
          ...intent,
          status: "REJECTED",
          updatedAtIso: new Date().toISOString(),
          error: err?.message,
        });
        throw err;
      }

      // Uncertain outcome (timeout / network / 5xx): reconcile by `client_order_id` BEFORE allowing any retry!
      const recent = await this.listRecentOrders({ productId: params.productId, limit: 50 });
      const matched = recent.find((o) => o.clientOrderId === clientOrderId);
      if (matched) {
        this.intentStore.saveIntent({
          ...intent,
          status: "RECONCILED_AFTER_TIMEOUT",
          exchangeOrderId: matched.orderId,
          updatedAtIso: new Date().toISOString(),
        });
        return {
          success: true,
          reconciledAfterTimeout: true,
          clientOrderId,
          orderId: matched.orderId,
          status: matched.status || "RECONCILED",
        };
      }

      this.intentStore.saveIntent({
        ...intent,
        status: "NOT_FOUND_AFTER_TIMEOUT",
        updatedAtIso: new Date().toISOString(),
        error: err?.message,
      });
      throw err;
    }
  }

  async placeMarketIocOrder(params: {
    clientOrderId: string;
    product: CfmProductSpec;
    side: "BUY" | "SELL";
    contracts: number;
    leverage?: number;
    marginType?: "CROSS" | "ISOLATED";
  }): Promise<CoinbasePlacedOrderResult> {
    const qty = floorContractsToIncrement(params.contracts, params.product.baseIncrement);
    if (qty < params.product.baseMinSize) {
      throw new Error(`Cantidad ${qty} menor al mínimo ${params.product.baseMinSize} en ${params.product.productId}.`);
    }
    return this.submitIdempotentOrder({
      clientOrderId: params.clientOrderId,
      productId: params.product.productId,
      side: params.side,
      orderKind: "MARKET_IOC",
      contracts: qty,
      leverage: params.leverage ?? 2,
      marginType: params.marginType ?? "CROSS",
      orderConfiguration: {
        market_market_ioc: {
          base_size: String(qty),
        },
      },
    });
  }

  async placePostOnlyLimitOrder(params: {
    clientOrderId: string;
    product: CfmProductSpec;
    side: "BUY" | "SELL";
    contracts: number;
    limitPrice: number;
    leverage?: number;
    marginType?: "CROSS" | "ISOLATED";
  }): Promise<CoinbasePlacedOrderResult> {
    const qty = floorContractsToIncrement(params.contracts, params.product.baseIncrement);
    if (qty < params.product.baseMinSize) {
      throw new Error(`Cantidad ${qty} menor al mínimo ${params.product.baseMinSize} en ${params.product.productId}.`);
    }
    const roundedPrice =
      params.side === "BUY"
        ? roundPriceDownToTick(params.limitPrice, params.product.priceIncrement)
        : roundPriceUpToTick(params.limitPrice, params.product.priceIncrement);

    return this.submitIdempotentOrder({
      clientOrderId: params.clientOrderId,
      productId: params.product.productId,
      side: params.side,
      orderKind: "LIMIT_POST_ONLY",
      contracts: qty,
      limitPrice: roundedPrice,
      leverage: params.leverage ?? 2,
      marginType: params.marginType ?? "CROSS",
      orderConfiguration: {
        limit_limit_gtc: {
          base_size: String(qty),
          limit_price: String(roundedPrice),
          post_only: true,
        },
      },
    });
  }

  async placeProtectiveStopLimitOrder(params: {
    clientOrderId: string;
    product: CfmProductSpec;
    /** Closing order side (`SELL` to protect a `LONG`, `BUY` to protect a `SHORT`). */
    side: "BUY" | "SELL";
    contracts: number;
    stopPrice: number;
    /** Protective slippage offset in bps from `stopPrice` to `limitPrice` so stop-limit fills reliably (default: 25 bps). */
    slippageOffsetBps?: number;
    leverage?: number;
    marginType?: "CROSS" | "ISOLATED";
  }): Promise<CoinbasePlacedOrderResult> {
    const qty = floorContractsToIncrement(params.contracts, params.product.baseIncrement);
    if (qty < params.product.baseMinSize) {
      throw new Error(`Cantidad stop ${qty} menor al mínimo ${params.product.baseMinSize}.`);
    }
    const tick = params.product.priceIncrement;
    const roundedStop = roundPriceNearestTick(params.stopPrice, tick);
    const offsetBps = Math.max(2, params.slippageOffsetBps ?? 25);
    const rawOffset = Math.max(tick, roundedStop * (offsetBps / 10_000));

    const roundedLimit =
      params.side === "SELL"
        ? roundPriceDownToTick(Math.max(tick, roundedStop - rawOffset), tick)
        : roundPriceUpToTick(roundedStop + rawOffset, tick);

    const stopDirection =
      params.side === "SELL" ? "STOP_DIRECTION_STOP_DOWN" : "STOP_DIRECTION_STOP_UP";

    return this.submitIdempotentOrder({
      clientOrderId: params.clientOrderId,
      productId: params.product.productId,
      side: params.side,
      orderKind: "STOP_LIMIT",
      contracts: qty,
      stopPrice: roundedStop,
      limitPrice: roundedLimit,
      leverage: params.leverage ?? 2,
      marginType: params.marginType ?? "CROSS",
      orderConfiguration: {
        stop_limit_stop_limit_gtc: {
          base_size: String(qty),
          stop_price: String(roundedStop),
          limit_price: String(roundedLimit),
          stop_direction: stopDirection,
        },
      },
    });
  }
}
