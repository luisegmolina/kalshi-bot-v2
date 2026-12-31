import crypto from "node:crypto";
import { getChicagoCalendar } from "./regime.js";
import { getKalshi15mSeriesInfo } from "./kalshiSeries.js";
import type { OpenPosition } from "./database.js";
import type { CryptoAssetSymbol, PositionDirection } from "./coinbaseBreakoutStrategy.js";

// ============================================================================
// OPTIONAL KALSHI / MULTI-BOT GLOBAL RISK GATE INTERFACE
// ============================================================================

export type PortfolioSystemId = "S1_BREAKOUT" | "S2_RANGE_MAKER" | "S3_KALSHI";

export type GlobalRiskRejectCode =
  | "OK"
  | "ADMIN_MASTER_KILL_SWITCH"
  | "MANUAL_PAUSE_ALL"
  | "WEEKLY_LOSS_PAUSED"
  | "DAILY_LOSS_KILL_SWITCH"
  | "CORRELATION_SHIELD_EXCEEDED"
  | "SYMBOL_OWNED_BY_OTHER_SYSTEM"
  | "CLIENT_ORDER_ID_PREFIX_MISMATCH"
  | "AGGREGATE_LEVERAGE_EXCEEDED"
  | "MARGIN_UTILIZATION_EXCEEDED"
  | "STALE_OR_INVALID_STATE_FAIL_CLOSED"
  | "SUPERVISOR_ERROR_FAIL_CLOSED";

export interface GlobalRiskGateDecision {
  allowed: boolean;
  code: GlobalRiskRejectCode;
  reason?: string;
}

export interface GlobalRiskGateKalshiEntryRequest {
  userId: number;
  mode: "demo" | "live" | string;
  seriesTicker: string;
  marketTicker: string;
  side: "yes" | "no";
  yesIsAbove: boolean | null;
  contracts: number;
  priceCents: number;
  maxLossUsd: number;
}

/**
 * Minimal, zero-regression optional gate injected into `TradingBot` (`src/botEngine.ts`).
 * - Default implementation (`NOOP_GLOBAL_RISK_GATE`) always returns `{ allowed: true, code: "OK" }`.
 * - Consulted ONLY before opening new non-Endgame Kalshi entries (`!isEndgameEntry`).
 * - NEVER blocks exits, Hard SL, Target Shield, or Endgame 1:30.
 */
export interface GlobalRiskGate {
  canOpenKalshiEntry(
    req: GlobalRiskGateKalshiEntryRequest
  ): GlobalRiskGateDecision | Promise<GlobalRiskGateDecision>;
}

export const NOOP_GLOBAL_RISK_GATE: Readonly<GlobalRiskGate> = Object.freeze({
  canOpenKalshiEntry: () => ({ allowed: true, code: "OK" as const }),
});

// ============================================================================
// EXACT AMERICA/CHICAGO DAILY & WEEKLY (MONDAY 00:00 CT) BOUNDARIES WITH DST
// ============================================================================

/**
 * Resolves exact UTC epoch milliseconds for `00:00:00.000 America/Chicago` on civil date `YYYY-MM-DD`.
 * Handles CST (`UTC-6`, `+06:00Z`) and CDT (`UTC-5`, `+05:00Z`) transitions without `24h`-subtraction drift.
 */
export function getChicagoMidnightEpochMs(dayKey: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || "").trim());
  if (!m) throw new Error(`Invalid Chicago dayKey: ${dayKey}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);

  // America/Chicago midnight is always either 05:00 UTC (CDT) or 06:00 UTC (CST); DST switches occur at 02:00 local time.
  for (const utcHour of [5, 6, 4, 7]) {
    const candidateMs = Date.UTC(year, month - 1, day, utcHour, 0, 0, 0);
    const cal = getChicagoCalendar(candidateMs);
    if (cal.day_key === dayKey && cal.hour === 0 && cal.minute === 0) {
      return candidateMs;
    }
  }
  return Date.UTC(year, month - 1, day, 6, 0, 0, 0);
}

export interface ChicagoWeekBoundary {
  dayKey: string;
  mondayDayKey: string;
  dayStartEpochMs: number;
  mondayStartEpochMs: number;
  dayOfWeek: number;
}

/**
 * Computes both the current `America/Chicago` day (`00:00 CT`) and current week start (`Monday 00:00 America/Chicago`),
 * preserving exact calendar boundaries across Spring-Forward (23h Sunday) and Fall-Back (25h Sunday) DST transitions.
 */
export function getChicagoWeekBoundary(now: number | Date): ChicagoWeekBoundary {
  const cal = getChicagoCalendar(now);
  const [y, mo, d] = cal.day_key.split("-").map(Number);
  // Sunday (0) -> 6 days after Monday; Monday (1) -> 0 days; ... Saturday (6) -> 5 days
  const daysSinceMonday = (cal.day_of_week + 6) % 7;
  const mondayUtcDate = new Date(Date.UTC(y, mo - 1, d - daysSinceMonday, 12, 0, 0, 0));
  const mondayDayKey = `${mondayUtcDate.getUTCFullYear()}-${String(mondayUtcDate.getUTCMonth() + 1).padStart(2, "0")}-${String(mondayUtcDate.getUTCDate()).padStart(2, "0")}`;

  return {
    dayKey: cal.day_key,
    mondayDayKey,
    dayStartEpochMs: getChicagoMidnightEpochMs(cal.day_key),
    mondayStartEpochMs: getChicagoMidnightEpochMs(mondayDayKey),
    dayOfWeek: cal.day_of_week,
  };
}

// ============================================================================
// PORTFOLIO BUDGET, CORRELATION & SUPERVISOR TYPES
// ============================================================================

export interface PortfolioBudgetConfig {
  /** Target total portfolio capital in USD (default: $7,000). */
  totalCapitalUsd: number;
  /** S1 Breakout allocation % (default: 45%). */
  s1Pct: number;
  /** S2 Range Maker allocation % (default: 30%). */
  s2Pct: number;
  /** S3 Kalshi 15m allocation % (default: 25%). */
  s3Pct: number;
  /** Daily consolidated loss limit fraction triggering automatic daily kill switch (default: 0.03 = -3.0%). */
  dailyLossLimitPct: number;
  /** Weekly consolidated loss limit fraction triggering global pause until manual reactivation (default: 0.07 = -7.0%). */
  weeklyLossLimitPct: number;
  /** Anti-correlation directional exposure cap across S1 + S2 + Kalshi as fraction of total capital (default: 0.65 = 65%). */
  maxDirectionalExposurePct: number;
  /** Aggregate Coinbase notional leverage ceiling over (S1 + S2) crypto capital (default: 2.0). */
  maxCryptoLeverage: number;
  /** Maximum Coinbase CFM margin utilization fraction (default: 0.80 = 80%). */
  maxMarginUtilizationPct: number;
  /** Optional directional beta weights per crypto asset (default: 1.0 each). */
  betaWeights: Record<CryptoAssetSymbol, number>;
}

export const DEFAULT_PORTFOLIO_BUDGET_CONFIG: Readonly<PortfolioBudgetConfig> = {
  totalCapitalUsd: 7_000,
  s1Pct: 45,
  s2Pct: 30,
  s3Pct: 25,
  dailyLossLimitPct: 0.03,
  weeklyLossLimitPct: 0.07,
  maxDirectionalExposurePct: 0.65,
  maxCryptoLeverage: 2.0,
  maxMarginUtilizationPct: 0.8,
  betaWeights: { BTC: 1.0, ETH: 1.0, SOL: 1.0 },
};

export interface ValidatedPortfolioBudget extends PortfolioBudgetConfig {
  s1CapitalUsd: number;
  s2CapitalUsd: number;
  s3CapitalUsd: number;
  cryptoCapitalUsd: number;
  dailyLossLimitUsd: number;
  weeklyLossLimitUsd: number;
  maxDirectionalExposureUsd: number;
}

export function validatePortfolioBudgetConfig(
  raw: Partial<PortfolioBudgetConfig> | null | undefined
): { ok: boolean; error?: string; budget: ValidatedPortfolioBudget } {
  const cleanRaw: Partial<PortfolioBudgetConfig> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined) (cleanRaw as any)[k] = v;
    }
  }
  const merged: PortfolioBudgetConfig = {
    ...DEFAULT_PORTFOLIO_BUDGET_CONFIG,
    ...cleanRaw,
    betaWeights: {
      ...DEFAULT_PORTFOLIO_BUDGET_CONFIG.betaWeights,
      ...(cleanRaw.betaWeights || {}),
    },
  };

  const buildValidated = (cfg: PortfolioBudgetConfig): ValidatedPortfolioBudget => {
    const s1CapitalUsd = Number(((cfg.totalCapitalUsd * cfg.s1Pct) / 100).toFixed(2));
    const s2CapitalUsd = Number(((cfg.totalCapitalUsd * cfg.s2Pct) / 100).toFixed(2));
    const s3CapitalUsd = Number((cfg.totalCapitalUsd - s1CapitalUsd - s2CapitalUsd).toFixed(2));
    return {
      ...cfg,
      s1CapitalUsd,
      s2CapitalUsd,
      s3CapitalUsd,
      cryptoCapitalUsd: Number((s1CapitalUsd + s2CapitalUsd).toFixed(2)),
      dailyLossLimitUsd: Number((cfg.totalCapitalUsd * cfg.dailyLossLimitPct).toFixed(2)),
      weeklyLossLimitUsd: Number((cfg.totalCapitalUsd * cfg.weeklyLossLimitPct).toFixed(2)),
      maxDirectionalExposureUsd: Number((cfg.totalCapitalUsd * cfg.maxDirectionalExposurePct).toFixed(2)),
    };
  };

  if (!Number.isFinite(merged.totalCapitalUsd) || merged.totalCapitalUsd < 1 || merged.totalCapitalUsd > 10_000_000) {
    return {
      ok: false,
      error: "El capital total del portafolio debe estar entre $1 y $10,000,000.",
      budget: buildValidated(DEFAULT_PORTFOLIO_BUDGET_CONFIG),
    };
  }

  for (const [k, v] of [
    ["S1", merged.s1Pct],
    ["S2", merged.s2Pct],
    ["S3", merged.s3Pct],
  ] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 100) {
      return {
        ok: false,
        error: `Porcentaje inválido para ${k} (${v}%).`,
        budget: buildValidated(DEFAULT_PORTFOLIO_BUDGET_CONFIG),
      };
    }
  }

  const sumPct = merged.s1Pct + merged.s2Pct + merged.s3Pct;
  if (Math.abs(sumPct - 100) > 0.01) {
    return {
      ok: false,
      error: `Las asignaciones S1 + S2 + S3 deben sumar exactamente 100% (actual: ${sumPct.toFixed(2)}%).`,
      budget: buildValidated(DEFAULT_PORTFOLIO_BUDGET_CONFIG),
    };
  }

  if (
    !Number.isFinite(merged.dailyLossLimitPct) ||
    merged.dailyLossLimitPct <= 0.002 ||
    merged.dailyLossLimitPct > 0.25 ||
    !Number.isFinite(merged.weeklyLossLimitPct) ||
    merged.weeklyLossLimitPct < merged.dailyLossLimitPct ||
    merged.weeklyLossLimitPct > 0.5
  ) {
    return {
      ok: false,
      error: "Límites de pérdida diaria/semanal fuera de rango seguro.",
      budget: buildValidated(DEFAULT_PORTFOLIO_BUDGET_CONFIG),
    };
  }

  if (
    !Number.isFinite(merged.maxDirectionalExposurePct) ||
    merged.maxDirectionalExposurePct < 0.1 ||
    merged.maxDirectionalExposurePct > 1.0
  ) {
    return {
      ok: false,
      error: "El tope de exposición direccional anti-correlación debe estar entre 10% y 100%.",
      budget: buildValidated(DEFAULT_PORTFOLIO_BUDGET_CONFIG),
    };
  }

  return { ok: true, budget: buildValidated(merged) };
}

export interface LiveCapitalCapValidationResult {
  ok: boolean;
  effectiveCapitalUsd: number;
  isCustomLowerCap: boolean;
  error?: string;
}

/**
 * Validates a LIVE capital allocation against the real available USD balance read from Coinbase CDP.
 * Enforces: `1 <= requestedCapitalUsd <= realAvailableUsd`, failing closed when real balance is unknown.
 */
export function validateLiveCapitalAssignment(params: {
  requestedCapitalUsd: number;
  realAvailableUsd: number | null;
  balanceError?: string | null;
}): LiveCapitalCapValidationResult {
  const req = Number(params.requestedCapitalUsd);
  const avail =
    params.realAvailableUsd !== null && params.realAvailableUsd !== undefined
      ? Number(params.realAvailableUsd)
      : null;

  if (avail === null || !Number.isFinite(avail)) {
    return {
      ok: false,
      effectiveCapitalUsd: 0,
      isCustomLowerCap: false,
      error: params.balanceError
        ? `No se pudo confirmar tu saldo real en Coinbase (${params.balanceError}). No se guardó el capital en modo LIVE.`
        : "No se pudo confirmar tu saldo real en Coinbase para validar el tope en modo LIVE. Intenta actualizar el saldo.",
    };
  }

  const roundedAvail = Number(Math.max(0, avail).toFixed(2));
  if (roundedAvail < 1) {
    return {
      ok: false,
      effectiveCapitalUsd: roundedAvail,
      isCustomLowerCap: false,
      error: `Tu saldo real disponible en Coinbase USD es $${roundedAvail.toFixed(2)}. Necesitas al menos $1.00 USD disponible para asignar capital en modo LIVE.`,
    };
  }

  if (!Number.isFinite(req) || req < 1) {
    return {
      ok: false,
      effectiveCapitalUsd: roundedAvail,
      isCustomLowerCap: false,
      error: "El capital asignado al bot debe ser al menos $1.00 USD.",
    };
  }

  if (req > roundedAvail + 0.009) {
    return {
      ok: false,
      effectiveCapitalUsd: roundedAvail,
      isCustomLowerCap: false,
      error: `Saldo real insuficiente en Coinbase ($${roundedAvail.toFixed(2)} USD disponibles). El capital asignado ($${req.toFixed(2)}) no puede superar tu saldo real.`,
    };
  }

  const effectiveCapitalUsd = Number(req.toFixed(2));
  return {
    ok: true,
    effectiveCapitalUsd,
    isCustomLowerCap: effectiveCapitalUsd < roundedAvail - 0.009,
  };
}

// ============================================================================
// KALSHI READ-ONLY DIRECTIONAL CRYPTO EXPOSURE MAPPING
// ============================================================================

export function inferKalshiCryptoAsset(seriesOrMarketTicker: string): CryptoAssetSymbol | "OTHER_CRYPTO" | null {
  const upper = String(seriesOrMarketTicker || "").trim().toUpperCase();
  if (!upper) return null;
  const seriesPrefix = upper.split("-")[0];
  const info = getKalshi15mSeriesInfo(seriesPrefix);
  if (info.category !== "crypto") return null;
  if (seriesPrefix.startsWith("KXBTC")) return "BTC";
  if (seriesPrefix.startsWith("KXETH")) return "ETH";
  if (seriesPrefix.startsWith("KXSOL")) return "SOL";
  return "OTHER_CRYPTO";
}

export function resolveKalshiCryptoDirection(
  side: "yes" | "no" | string,
  yesIsAbove: boolean | null | undefined = true
): PositionDirection {
  const normSide = String(side || "").toLowerCase() === "no" ? "no" : "yes";
  const above = yesIsAbove !== false;
  if (above) {
    return normSide === "yes" ? "LONG" : "SHORT";
  }
  return normSide === "yes" ? "SHORT" : "LONG";
}

/**
 * Computes conservative signed crypto directional exposure from open Kalshi binary positions.
 * Each binary position's exposure is its cost / maximum loss (`contracts * entry_cents / 100`),
 * signed `+` when bullish underlying crypto and `-` when bearish underlying crypto.
 */
export function computeKalshiSignedCryptoExposureUsd(
  openPositions: Readonly<Record<string, Pick<OpenPosition, "side" | "entry_cents" | "contracts">>>,
  betaWeights: Record<CryptoAssetSymbol, number> = DEFAULT_PORTFOLIO_BUDGET_CONFIG.betaWeights,
  yesIsAboveByTicker?: Readonly<Record<string, boolean | null>>
): { netSignedUsd: number; grossMaxLossUsd: number } {
  let netSignedUsd = 0;
  let grossMaxLossUsd = 0;

  for (const [ticker, pos] of Object.entries(openPositions || {})) {
    if (!pos || !(pos.contracts > 0) || !(pos.entry_cents > 0)) continue;
    // Skip market-neutral parity arb paired inventory (`arb_` prefix if any)
    if (ticker.startsWith("arb_")) continue;

    const cryptoKind = inferKalshiCryptoAsset(ticker);
    if (!cryptoKind) continue;

    const maxLossUsd = pos.contracts * (pos.entry_cents / 100);
    const beta =
      cryptoKind === "OTHER_CRYPTO" ? 1.0 : Math.max(0.1, Number(betaWeights[cryptoKind] ?? 1.0));
    const dir = resolveKalshiCryptoDirection(pos.side, yesIsAboveByTicker?.[ticker] ?? true);
    const sign = dir === "LONG" ? 1 : -1;

    grossMaxLossUsd += maxLossUsd;
    netSignedUsd += sign * maxLossUsd * beta;
  }

  return {
    netSignedUsd: Number(netSignedUsd.toFixed(2)),
    grossMaxLossUsd: Number(grossMaxLossUsd.toFixed(2)),
  };
}

// ============================================================================
// PERSISTENT SUPERVISOR STATE & STORAGE ADAPTER
// ============================================================================

export type CoinbaseSubSystemOwner = "S1" | "S2";

export interface PersistedSupervisorUserState {
  userId: number;
  budget: PortfolioBudgetConfig;
  manualPauseAll: boolean;
  manualPauseReason: string;
  /** Latched `YYYY-MM-DD` (America/Chicago) when daily loss limit hit; auto-clears on next Chicago day, budget widening, or manual reactivation. */
  dailyKillSwitchDayKey: string | null;
  dailyKillSwitchReason: string;
  dailyKillSwitchTrippedPnlUsd?: number | null;
  dailyKillSwitchLimitUsd?: number | null;
  /** Baseline daily PnL recorded at manual reactivation within the same Chicago day so past losses don't re-trip instantly. */
  dailyReactivationBaselinePnlUsd?: number | null;
  dailyReactivationDayKey?: string | null;
  /** Latched `true` when weekly loss limit hit; NEVER auto-clears without manual reactivation or limit widening. */
  weeklyKillSwitchPaused: boolean;
  weeklyKillSwitchWeekKey: string | null;
  weeklyKillSwitchReason: string;
  weeklyKillSwitchTrippedPnlUsd?: number | null;
  weeklyKillSwitchLimitUsd?: number | null;
  /** Baseline weekly PnL recorded at manual reactivation within the same week so past losses don't re-trip instantly. */
  weeklyReactivationBaselinePnlUsd: number | null;
  weeklyReactivationWeekKey: string | null;
  /** Exclusive per-symbol netting owner (`BTC`, `ETH`, `SOL`) so S1 and S2 never share a product. */
  symbolOwners: Partial<Record<CryptoAssetSymbol, CoinbaseSubSystemOwner>>;
  /** Virtual sub-ledger of active `client_order_id`s (`s1-...`, `s2-...`). */
  activeClientOrderIds: Record<CoinbaseSubSystemOwner, string[]>;
  /** Virtual Paper budget preserved separately from LIVE Coinbase balance sync. */
  paperCapitalUsd?: number | null;
  /** Optional lower cap chosen by user in LIVE mode (`null` = auto-use 100% of real available USD balance). */
  liveCapitalCapUsd?: number | null;
  /** One-time V2.192 migration marker ensuring legacy 4%/50% rows upgrade once to 3%/65% without overriding explicit user saves. */
  migratedBudget65_3V2192?: boolean;
  updatedAtIso: string;
}

export interface PortfolioSupervisorStorage {
  loadUserState(userId: number): PersistedSupervisorUserState | null;
  saveUserState(userId: number, state: PersistedSupervisorUserState): void;
  loadAdminMasterSwitch?(): { paused: boolean; reason: string } | null;
  saveAdminMasterSwitch?(state: { paused: boolean; reason: string }): void;
}

export interface CoinbasePositionExposureItem {
  asset: CryptoAssetSymbol;
  productId: string;
  owner: CoinbaseSubSystemOwner;
  side: PositionDirection;
  contracts: number;
  notionalUsd: number;
  unrealizedPnlUsd: number;
  usedMarginUsd: number;
}

export interface PortfolioLiveTelemetryInput {
  nowMs?: number;
  /** Realized + unrealized PnL today (since 00:00 America/Chicago) per system. */
  s1TodayPnlUsd: number;
  s2TodayPnlUsd: number;
  kalshiTodayPnlUsd: number;
  /** Realized + unrealized PnL since Monday 00:00 America/Chicago per system. */
  s1WeekPnlUsd: number;
  s2WeekPnlUsd: number;
  kalshiWeekPnlUsd: number;
  /** Active Coinbase positions (S1 & S2). */
  coinbasePositions: ReadonlyArray<CoinbasePositionExposureItem>;
  /** Total available/posted Coinbase futures collateral in USD (defaults to S1+S2 budget in paper mode). */
  coinbaseCollateralUsd?: number;
  /** Read-only Kalshi open positions for anti-correlation shield. */
  kalshiOpenPositions?: Readonly<Record<string, Pick<OpenPosition, "side" | "entry_cents" | "contracts">>>;
  kalshiYesIsAboveByTicker?: Readonly<Record<string, boolean | null>>;
  /** Read-only Kalshi balance USD for consolidated overview. */
  kalshiBalanceUsd?: number | null;
  /** True if Coinbase feed/state is healthy; false triggers fail-closed on Coinbase entries. */
  coinbaseStateHealthy?: boolean;
}

export interface PortfolioOverviewSnapshot {
  userId: number;
  asOfIso: string;
  chicagoDayKey: string;
  chicagoMondayWeekKey: string;
  budget: ValidatedPortfolioBudget;
  adminMasterPaused: boolean;
  manualPauseAll: boolean;
  dailyKillSwitchActive: boolean;
  weeklyKillSwitchActive: boolean;
  entriesBlockedAllSystems: boolean;
  activeBlockCode: GlobalRiskRejectCode;
  activeBlockReason: string;
  pnl: {
    s1TodayUsd: number;
    s2TodayUsd: number;
    kalshiTodayUsd: number;
    consolidatedTodayUsd: number;
    consolidatedTodayPct: number;
    s1WeekUsd: number;
    s2WeekUsd: number;
    kalshiWeekUsd: number;
    consolidatedWeekUsd: number;
    consolidatedWeekPct: number;
  };
  exposure: {
    s1SignedCryptoUsd: number;
    s2SignedCryptoUsd: number;
    kalshiSignedCryptoUsd: number;
    netSignedCryptoUsd: number;
    netSignedCryptoPctOfTotal: number;
    grossCoinbaseNotionalUsd: number;
    effectiveCryptoLeverage: number;
    coinbaseUsedMarginUsd: number;
    coinbaseMarginUtilizationPct: number;
  };
  symbolOwners: Partial<Record<CryptoAssetSymbol, CoinbaseSubSystemOwner>>;
}

export interface CoinbaseEmergencyFlattenExecutor {
  cancelAllCoinbaseOrders(): Promise<number>;
  getOpenCoinbasePositions(): Promise<
    Array<{ productId: string; asset?: CryptoAssetSymbol; side: PositionDirection; contracts: number }>
  >;
  closeCoinbasePositionMarketReduce(params: {
    productId: string;
    side: PositionDirection;
    contracts: number;
    clientOrderId: string;
  }): Promise<void>;
  closeAllKalshiPositionsOptional?(): Promise<number>;
}

export interface EmergencyCloseCoinbaseResult {
  ok: boolean;
  manualPauseActivated: boolean;
  cancelledOrders: number;
  closeOrdersSent: number;
  remainingOpenContracts: number;
  verifiedFlat: boolean;
  kalshiTouched: boolean;
  error?: string;
}

// ============================================================================
// CLIENT ORDER ID VIRTUAL SUB-LEDGER HELPERS (`s1-` / `s2-`)
// ============================================================================

export function buildScopedCoinbaseClientOrderId(
  owner: CoinbaseSubSystemOwner,
  userId: number,
  asset: CryptoAssetSymbol,
  tag = "ord"
): string {
  const prefix = owner === "S1" ? "s1" : "s2";
  const cleanTag = String(tag || "ord").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase() || "ord";
  const nonce = crypto.randomBytes(4).toString("hex");
  return `${prefix}-u${Math.trunc(userId)}-${asset.toLowerCase()}-${cleanTag}-${Date.now().toString(36)}-${nonce}`;
}

export function parseCoinbaseClientOrderIdOwner(clientOrderId: string | null | undefined): CoinbaseSubSystemOwner | null {
  const norm = String(clientOrderId || "").trim().toLowerCase();
  if (norm.startsWith("s1-")) return "S1";
  if (norm.startsWith("s2-")) return "S2";
  return null;
}

// ============================================================================
// GLOBAL PORTFOLIO RISK SUPERVISOR
// ============================================================================

export class PortfolioRiskSupervisor {
  private storage: PortfolioSupervisorStorage;
  private memUsers = new Map<number, PersistedSupervisorUserState>();
  private memAdminMaster: { paused: boolean; reason: string } = { paused: false, reason: "" };
  private telemetryProviders = new Map<number, () => PortfolioLiveTelemetryInput>();

  constructor(storage?: PortfolioSupervisorStorage) {
    this.storage = storage || {
      loadUserState: (uid) => this.memUsers.get(uid) || null,
      saveUserState: (uid, st) => {
        this.memUsers.set(uid, JSON.parse(JSON.stringify(st)));
      },
      loadAdminMasterSwitch: () => ({ ...this.memAdminMaster }),
      saveAdminMasterSwitch: (st) => {
        this.memAdminMaster = { ...st };
      },
    };
  }

  setStorageAdapter(storage: PortfolioSupervisorStorage): void {
    this.storage = storage;
  }

  registerUserTelemetryProvider(userId: number, provider: () => PortfolioLiveTelemetryInput): void {
    this.telemetryProviders.set(Math.trunc(userId), provider);
  }

  getAdminMasterSwitch(): { paused: boolean; reason: string } {
    return this.storage.loadAdminMasterSwitch?.() || { ...this.memAdminMaster };
  }

  setAdminMasterSwitch(paused: boolean, reason = "Admin Master Kill Switch"): void {
    const next = { paused: Boolean(paused), reason: paused ? reason : "" };
    this.memAdminMaster = next;
    this.storage.saveAdminMasterSwitch?.(next);
  }

  getUserState(userId: number, nowMs = Date.now()): PersistedSupervisorUserState {
    const uid = Math.trunc(userId);
    const loaded = this.storage.loadUserState(uid);
    const weekInfo = getChicagoWeekBoundary(nowMs);

    const base: PersistedSupervisorUserState = loaded
      ? {
          ...loaded,
          budget: {
            ...DEFAULT_PORTFOLIO_BUDGET_CONFIG,
            ...(loaded.budget || {}),
            betaWeights: {
              ...DEFAULT_PORTFOLIO_BUDGET_CONFIG.betaWeights,
              ...(loaded.budget?.betaWeights || {}),
            },
          },
          symbolOwners: { ...(loaded.symbolOwners || {}) },
          activeClientOrderIds: {
            S1: Array.isArray(loaded.activeClientOrderIds?.S1) ? [...loaded.activeClientOrderIds.S1] : [],
            S2: Array.isArray(loaded.activeClientOrderIds?.S2) ? [...loaded.activeClientOrderIds.S2] : [],
          },
        }
      : {
          userId: uid,
          budget: {
            ...DEFAULT_PORTFOLIO_BUDGET_CONFIG,
            betaWeights: { ...DEFAULT_PORTFOLIO_BUDGET_CONFIG.betaWeights },
          },
          manualPauseAll: false,
          manualPauseReason: "",
          dailyKillSwitchDayKey: null,
          dailyKillSwitchReason: "",
          weeklyKillSwitchPaused: false,
          weeklyKillSwitchWeekKey: null,
          weeklyKillSwitchReason: "",
          weeklyReactivationBaselinePnlUsd: null,
          weeklyReactivationWeekKey: null,
          symbolOwners: {},
          activeClientOrderIds: { S1: [], S2: [] },
          updatedAtIso: new Date(nowMs).toISOString(),
        };

    let mutated = !loaded;

    // Auto-reset Daily Kill Switch and daily reactivation baseline at `00:00 America/Chicago`
    if (base.dailyKillSwitchDayKey && base.dailyKillSwitchDayKey !== weekInfo.dayKey) {
      base.dailyKillSwitchDayKey = null;
      base.dailyKillSwitchReason = "";
      base.dailyKillSwitchTrippedPnlUsd = null;
      base.dailyKillSwitchLimitUsd = null;
      mutated = true;
    }
    if (base.dailyReactivationDayKey && base.dailyReactivationDayKey !== weekInfo.dayKey) {
      base.dailyReactivationBaselinePnlUsd = null;
      base.dailyReactivationDayKey = null;
      mutated = true;
    }

    // Clear intra-week reactivation baseline once a new Monday `00:00 America/Chicago` arrives
    // (Note: `weeklyKillSwitchPaused` itself NEVER auto-clears without manual reactivation!)
    if (base.weeklyReactivationWeekKey && base.weeklyReactivationWeekKey !== weekInfo.mondayDayKey) {
      base.weeklyReactivationBaselinePnlUsd = null;
      base.weeklyReactivationWeekKey = null;
      mutated = true;
    }

    if (mutated) {
      base.updatedAtIso = new Date(nowMs).toISOString();
      this.storage.saveUserState(uid, base);
    }

    return base;
  }

  private parseLimitFromKillSwitchReason(reason: string | null | undefined): number | null {
    const m = /<=\s*-\$(\d+(?:\.\d+)?)/.exec(String(reason || ""));
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  private parseTrippedPnlFromKillSwitchReason(reason: string | null | undefined): number | null {
    const m = /PnL\s+(?:hoy|semana)\s+\$(-?\d+(?:\.\d+)?)/i.exec(String(reason || ""));
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
  }

  private formatDailyKillSwitchReason(pct: number, todayUsd: number, limitUsd: number): string {
    return `Kill Switch Diario (-${(pct * 100).toFixed(1)}%): PnL hoy $${todayUsd.toFixed(2)} <= -$${limitUsd.toFixed(2)}. Se reinicia a las 00:00 America/Chicago.`;
  }

  private formatWeeklyKillSwitchReason(pct: number, weekUsd: number, limitUsd: number): string {
    return `Pausa Global Semanal (-${(pct * 100).toFixed(1)}%): PnL semana $${weekUsd.toFixed(2)} <= -$${limitUsd.toFixed(2)}. Requiere reactivación manual.`;
  }

  private reconcileCircuitBreakersWithUpdatedBudget(
    uid: number,
    state: PersistedSupervisorUserState,
    budget: ValidatedPortfolioBudget,
    nowMs = Date.now()
  ): void {
    const weekInfo = getChicagoWeekBoundary(nowMs);
    const liveTel = this.telemetryProviders.get(uid)?.();

    if (state.dailyKillSwitchDayKey === weekInfo.dayKey) {
      const rawToday = liveTel
        ? Number(
            (
              (Number(liveTel.s1TodayPnlUsd) || 0) +
              (Number(liveTel.s2TodayPnlUsd) || 0) +
              (Number(liveTel.kalshiTodayPnlUsd) || 0)
            ).toFixed(2)
          )
        : state.dailyKillSwitchTrippedPnlUsd ?? this.parseTrippedPnlFromKillSwitchReason(state.dailyKillSwitchReason);
      const dayBaseline =
        state.dailyReactivationDayKey === weekInfo.dayKey &&
        state.dailyReactivationBaselinePnlUsd !== null &&
        state.dailyReactivationBaselinePnlUsd !== undefined
          ? state.dailyReactivationBaselinePnlUsd
          : 0;
      if (rawToday !== null && rawToday !== undefined && Number.isFinite(rawToday)) {
        const effectiveToday = rawToday - dayBaseline;
        if (effectiveToday > -budget.dailyLossLimitUsd + 1e-9) {
          state.dailyKillSwitchDayKey = null;
          state.dailyKillSwitchReason = "";
          state.dailyKillSwitchTrippedPnlUsd = null;
          state.dailyKillSwitchLimitUsd = null;
        } else {
          state.dailyKillSwitchTrippedPnlUsd = rawToday;
          state.dailyKillSwitchLimitUsd = budget.dailyLossLimitUsd;
          state.dailyKillSwitchReason = this.formatDailyKillSwitchReason(
            budget.dailyLossLimitPct,
            rawToday,
            budget.dailyLossLimitUsd
          );
        }
      }
    }

    if (state.weeklyKillSwitchPaused) {
      const rawWeek = liveTel
        ? Number(
            (
              (Number(liveTel.s1WeekPnlUsd) || 0) +
              (Number(liveTel.s2WeekPnlUsd) || 0) +
              (Number(liveTel.kalshiWeekPnlUsd) || 0)
            ).toFixed(2)
          )
        : state.weeklyKillSwitchTrippedPnlUsd ?? this.parseTrippedPnlFromKillSwitchReason(state.weeklyKillSwitchReason);
      const weekBaseline =
        state.weeklyReactivationWeekKey === weekInfo.mondayDayKey &&
        state.weeklyReactivationBaselinePnlUsd !== null
          ? state.weeklyReactivationBaselinePnlUsd
          : 0;
      if (rawWeek !== null && rawWeek !== undefined && Number.isFinite(rawWeek)) {
        const effectiveWeek = rawWeek - weekBaseline;
        if (effectiveWeek > -budget.weeklyLossLimitUsd + 1e-9) {
          state.weeklyKillSwitchPaused = false;
          state.weeklyKillSwitchReason = "";
          state.weeklyKillSwitchTrippedPnlUsd = null;
          state.weeklyKillSwitchLimitUsd = null;
        } else {
          state.weeklyKillSwitchTrippedPnlUsd = rawWeek;
          state.weeklyKillSwitchLimitUsd = budget.weeklyLossLimitUsd;
          state.weeklyKillSwitchReason = this.formatWeeklyKillSwitchReason(
            budget.weeklyLossLimitPct,
            rawWeek,
            budget.weeklyLossLimitUsd
          );
        }
      }
    }
  }

  updateBudgetConfig(
    userId: number,
    patch: Partial<PortfolioBudgetConfig>,
    nowMs = Date.now()
  ): { ok: boolean; error?: string; budget: ValidatedPortfolioBudget } {
    const uid = Math.trunc(userId);
    const state = this.getUserState(uid, nowMs);
    const cleanPatch: Partial<PortfolioBudgetConfig> = {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (v !== undefined) (cleanPatch as any)[k] = v;
    }
    const candidate: Partial<PortfolioBudgetConfig> = {
      ...state.budget,
      ...cleanPatch,
      betaWeights: {
        ...state.budget.betaWeights,
        ...(cleanPatch.betaWeights || {}),
      },
    };
    const res = validatePortfolioBudgetConfig(candidate);
    if (!res.ok) return res;

    state.budget = {
      totalCapitalUsd: res.budget.totalCapitalUsd,
      s1Pct: res.budget.s1Pct,
      s2Pct: res.budget.s2Pct,
      s3Pct: res.budget.s3Pct,
      dailyLossLimitPct: res.budget.dailyLossLimitPct,
      weeklyLossLimitPct: res.budget.weeklyLossLimitPct,
      maxDirectionalExposurePct: res.budget.maxDirectionalExposurePct,
      maxCryptoLeverage: res.budget.maxCryptoLeverage,
      maxMarginUtilizationPct: res.budget.maxMarginUtilizationPct,
      betaWeights: { ...res.budget.betaWeights },
    };
    this.reconcileCircuitBreakersWithUpdatedBudget(uid, state, res.budget, nowMs);
    state.migratedBudget65_3V2192 = true;
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(uid, state);
    return res;
  }

  recordPaperCapitalUsd(userId: number, capitalUsd: number, nowMs = Date.now()): void {
    if (!Number.isFinite(capitalUsd) || capitalUsd < 1) return;
    const state = this.getUserState(userId, nowMs);
    state.paperCapitalUsd = Number(capitalUsd.toFixed(2));
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(Math.trunc(userId), state);
  }

  restorePaperCapitalOnModeSwitch(userId: number, nowMs = Date.now()): number {
    const uid = Math.trunc(userId);
    const state = this.getUserState(uid, nowMs);
    const target =
      state.paperCapitalUsd !== null &&
      state.paperCapitalUsd !== undefined &&
      Number.isFinite(state.paperCapitalUsd) &&
      state.paperCapitalUsd >= 1
        ? Number(state.paperCapitalUsd.toFixed(2))
        : DEFAULT_PORTFOLIO_BUDGET_CONFIG.totalCapitalUsd;
    let mutated = false;
    if (Math.abs(state.budget.totalCapitalUsd - target) > 0.009) {
      state.budget.totalCapitalUsd = target;
      mutated = true;
    }
    const { budget } = validatePortfolioBudgetConfig(state.budget);
    const beforeDaily = state.dailyKillSwitchDayKey;
    const beforeWeekly = state.weeklyKillSwitchPaused;
    this.reconcileCircuitBreakersWithUpdatedBudget(uid, state, budget, nowMs);
    if (mutated || beforeDaily !== state.dailyKillSwitchDayKey || beforeWeekly !== state.weeklyKillSwitchPaused) {
      state.updatedAtIso = new Date(nowMs).toISOString();
      this.storage.saveUserState(uid, state);
    }
    return state.budget.totalCapitalUsd;
  }

  setLiveCapitalCap(
    userId: number,
    capUsd: number | null,
    realAvailableUsd: number,
    nowMs = Date.now()
  ): ValidatedPortfolioBudget {
    const uid = Math.trunc(userId);
    const state = this.getUserState(uid, nowMs);
    if (state.paperCapitalUsd === undefined || state.paperCapitalUsd === null) {
      state.paperCapitalUsd = state.budget.totalCapitalUsd;
    }
    const avail = Number(Math.max(0, realAvailableUsd).toFixed(2));
    if (capUsd === null) {
      state.liveCapitalCapUsd = null;
      if (avail >= 1) {
        state.budget.totalCapitalUsd = avail;
      }
    } else {
      const clamped = Number(Math.min(avail, Math.max(1, capUsd)).toFixed(2));
      state.liveCapitalCapUsd = clamped < avail - 0.009 ? clamped : null;
      state.budget.totalCapitalUsd = clamped;
    }
    const validated = validatePortfolioBudgetConfig(state.budget).budget;
    this.reconcileCircuitBreakersWithUpdatedBudget(uid, state, validated, nowMs);
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(uid, state);
    return validated;
  }

  /**
   * Synchronizes LIVE portfolio capital with real Coinbase available USD balance:
   * - Never allows LIVE `totalCapitalUsd` to exceed `realAvailableUsd` (auto-clamps invented defaults like $7,000!).
   * - When `liveCapitalCapUsd` is unset (`null`), auto-fills `totalCapitalUsd` directly from `realAvailableUsd`.
   */
  syncCapitalWithCoinbaseLiveBalance(
    userId: number,
    realAvailableUsd: number,
    nowMs = Date.now()
  ): {
    effectiveCapitalUsd: number;
    cappedByUser: boolean;
    clampedFromHigherCap: boolean;
    warning: string | null;
  } {
    const state = this.getUserState(userId, nowMs);
    let mutated = false;
    if (state.paperCapitalUsd === undefined || state.paperCapitalUsd === null) {
      state.paperCapitalUsd = state.budget.totalCapitalUsd;
      mutated = true;
    }

    const avail = Number(Math.max(0, realAvailableUsd).toFixed(2));
    if (avail < 1) {
      if (mutated) {
        state.updatedAtIso = new Date(nowMs).toISOString();
        this.storage.saveUserState(Math.trunc(userId), state);
      }
      return {
        effectiveCapitalUsd: avail,
        cappedByUser: false,
        clampedFromHigherCap: state.budget.totalCapitalUsd > avail,
        warning: `Tu saldo real disponible en Coinbase USD es $${avail.toFixed(2)} (< $1.00). Deposita USD o libera órdenes en hold para operar en LIVE.`,
      };
    }

    const prevCap = state.liveCapitalCapUsd;
    let nextCapital = avail;
    let cappedByUser = false;
    let clampedFromHigherCap = false;
    let warning: string | null = null;

    if (prevCap !== undefined && prevCap !== null && Number.isFinite(prevCap) && prevCap >= 1) {
      if (prevCap > avail + 0.009) {
        nextCapital = avail;
        clampedFromHigherCap = true;
        warning = `Tu tope asignado ($${prevCap.toFixed(2)}) supera tu saldo real disponible en Coinbase ($${avail.toFixed(2)}); capital activo limitado a $${avail.toFixed(2)}.`;
      } else if (prevCap < avail - 0.009) {
        nextCapital = Number(prevCap.toFixed(2));
        cappedByUser = true;
      }
    }

    const prevCapital = state.budget.totalCapitalUsd;
    if (Math.abs(prevCapital - nextCapital) > 0.009) {
      state.budget.totalCapitalUsd = nextCapital;
      if (nextCapital > prevCapital + 0.009) {
        this.reconcileCircuitBreakersWithUpdatedBudget(
          Math.trunc(userId),
          state,
          validatePortfolioBudgetConfig(state.budget).budget,
          nowMs
        );
      }
      mutated = true;
    }

    if (mutated) {
      state.updatedAtIso = new Date(nowMs).toISOString();
      this.storage.saveUserState(Math.trunc(userId), state);
    }

    return {
      effectiveCapitalUsd: nextCapital,
      cappedByUser,
      clampedFromHigherCap,
      warning,
    };
  }

  setManualPauseAll(userId: number, paused: boolean, reason = "Pausa manual activada por el usuario", nowMs = Date.now()): PersistedSupervisorUserState {
    const state = this.getUserState(userId, nowMs);
    state.manualPauseAll = Boolean(paused);
    state.manualPauseReason = paused ? reason : "";
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(Math.trunc(userId), state);
    return state;
  }

  /**
   * Explicit manual reactivation clearing manual pause, weekly pause, and daily kill switch.
   * Records current daily & weekly PnL as baselines for the remainder of the current Chicago day/week
   * so historical losses already acknowledged do not immediately re-trip unless further losses hit the limit.
   */
  resumeGlobalTrading(
    userId: number,
    currentConsolidatedWeekPnlUsd = 0,
    nowMs = Date.now(),
    currentConsolidatedTodayPnlUsd?: number
  ): PersistedSupervisorUserState {
    const uid = Math.trunc(userId);
    const state = this.getUserState(uid, nowMs);
    const weekInfo = getChicagoWeekBoundary(nowMs);
    state.manualPauseAll = false;
    state.manualPauseReason = "";
    if (state.weeklyKillSwitchPaused) {
      state.weeklyKillSwitchPaused = false;
      state.weeklyKillSwitchReason = "";
      state.weeklyKillSwitchTrippedPnlUsd = null;
      state.weeklyKillSwitchLimitUsd = null;
      state.weeklyReactivationBaselinePnlUsd = currentConsolidatedWeekPnlUsd;
      state.weeklyReactivationWeekKey = weekInfo.mondayDayKey;
    }
    if (state.dailyKillSwitchDayKey) {
      const liveTel =
        currentConsolidatedTodayPnlUsd === undefined ? this.telemetryProviders.get(uid)?.() : undefined;
      const resolvedTodayPnl =
        currentConsolidatedTodayPnlUsd !== undefined && Number.isFinite(currentConsolidatedTodayPnlUsd)
          ? currentConsolidatedTodayPnlUsd
          : liveTel
            ? (Number(liveTel.s1TodayPnlUsd) || 0) +
              (Number(liveTel.s2TodayPnlUsd) || 0) +
              (Number(liveTel.kalshiTodayPnlUsd) || 0)
            : state.dailyKillSwitchTrippedPnlUsd ??
              this.parseTrippedPnlFromKillSwitchReason(state.dailyKillSwitchReason) ??
              0;
      state.dailyKillSwitchDayKey = null;
      state.dailyKillSwitchReason = "";
      state.dailyKillSwitchTrippedPnlUsd = null;
      state.dailyKillSwitchLimitUsd = null;
      state.dailyReactivationBaselinePnlUsd = Number(resolvedTodayPnl.toFixed(2));
      state.dailyReactivationDayKey = weekInfo.dayKey;
    }
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(uid, state);
    return state;
  }

  // ==========================================================================
  // EXCLUSIVE SYMBOL OWNERSHIP & VIRTUAL SUB-LEDGER (`s1-` / `s2-`)
  // ==========================================================================

  getSymbolOwner(userId: number, asset: CryptoAssetSymbol): CoinbaseSubSystemOwner | null {
    const state = this.getUserState(userId);
    return state.symbolOwners[asset] ?? null;
  }

  claimSymbolOwnership(
    userId: number,
    asset: CryptoAssetSymbol,
    owner: CoinbaseSubSystemOwner,
    clientOrderId?: string,
    nowMs = Date.now()
  ): { ok: boolean; code: GlobalRiskRejectCode; reason?: string } {
    if (clientOrderId) {
      const parsedOwner = parseCoinbaseClientOrderIdOwner(clientOrderId);
      if (parsedOwner !== owner) {
        return {
          ok: false,
          code: "CLIENT_ORDER_ID_PREFIX_MISMATCH",
          reason: `Prefijo de client_order_id inválido (${clientOrderId}) para ${owner}.`,
        };
      }
    }

    const state = this.getUserState(userId, nowMs);
    const currentOwner = state.symbolOwners[asset];
    if (currentOwner && currentOwner !== owner) {
      return {
        ok: false,
        code: "SYMBOL_OWNED_BY_OTHER_SYSTEM",
        reason: `${asset} ya está asignado exclusivamente a ${currentOwner}; ${owner} bloqueado para evitar netting cruzado.`,
      };
    }

    state.symbolOwners[asset] = owner;
    if (clientOrderId && !state.activeClientOrderIds[owner].includes(clientOrderId)) {
      state.activeClientOrderIds[owner].push(clientOrderId);
      if (state.activeClientOrderIds[owner].length > 200) {
        state.activeClientOrderIds[owner] = state.activeClientOrderIds[owner].slice(-200);
      }
    }
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(Math.trunc(userId), state);
    return { ok: true, code: "OK" };
  }

  /**
   * Verifies that a software/exchange stop or close action belongs strictly to the system that owns `asset`.
   * Guarantees S1's stop can NEVER close S2's position (and vice versa).
   */
  canExecuteSystemStopOrClose(
    userId: number,
    asset: CryptoAssetSymbol,
    actingSystem: CoinbaseSubSystemOwner,
    clientOrderId?: string
  ): { allowed: boolean; reason?: string } {
    if (clientOrderId) {
      const idOwner = parseCoinbaseClientOrderIdOwner(clientOrderId);
      if (idOwner !== actingSystem) {
        return {
          allowed: false,
          reason: `client_order_id ${clientOrderId} no pertenece a ${actingSystem}.`,
        };
      }
    }
    const state = this.getUserState(userId);
    const currentOwner = state.symbolOwners[asset];
    if (currentOwner && currentOwner !== actingSystem) {
      return {
        allowed: false,
        reason: `Stop/cierre bloqueado: ${asset} pertenece a ${currentOwner}, no a ${actingSystem}.`,
      };
    }
    return { allowed: true };
  }

  releaseSymbolOwnership(
    userId: number,
    asset: CryptoAssetSymbol,
    owner: CoinbaseSubSystemOwner,
    completedClientOrderIds: string[] = [],
    hasRemainingPositionOrOrders = false,
    nowMs = Date.now()
  ): void {
    const state = this.getUserState(userId, nowMs);
    if (completedClientOrderIds.length > 0) {
      const doneSet = new Set(completedClientOrderIds);
      state.activeClientOrderIds[owner] = state.activeClientOrderIds[owner].filter((id) => !doneSet.has(id));
    }
    if (!hasRemainingPositionOrOrders && state.symbolOwners[asset] === owner) {
      delete state.symbolOwners[asset];
    }
    state.updatedAtIso = new Date(nowMs).toISOString();
    this.storage.saveUserState(Math.trunc(userId), state);
  }

  // ==========================================================================
  // PORTFOLIO EVALUATION & AUTOMATIC -3% DAILY / -7% WEEKLY CIRCUIT BREAKERS
  // ==========================================================================

  evaluatePortfolio(userId: number, telemetry?: PortfolioLiveTelemetryInput): PortfolioOverviewSnapshot {
    const uid = Math.trunc(userId);
    const t: PortfolioLiveTelemetryInput =
      telemetry ||
      this.telemetryProviders.get(uid)?.() || {
        s1TodayPnlUsd: 0,
        s2TodayPnlUsd: 0,
        kalshiTodayPnlUsd: 0,
        s1WeekPnlUsd: 0,
        s2WeekPnlUsd: 0,
        kalshiWeekPnlUsd: 0,
        coinbasePositions: [],
        coinbaseStateHealthy: true,
      };

    const nowMs = t.nowMs !== undefined && Number.isFinite(t.nowMs) ? t.nowMs : Date.now();
    const weekInfo = getChicagoWeekBoundary(nowMs);
    const state = this.getUserState(uid, nowMs);
    const { budget } = validatePortfolioBudgetConfig(state.budget);
    const adminMaster = this.getAdminMasterSwitch();

    const consolidatedTodayUsd = Number(
      (
        (Number(t.s1TodayPnlUsd) || 0) +
        (Number(t.s2TodayPnlUsd) || 0) +
        (Number(t.kalshiTodayPnlUsd) || 0)
      ).toFixed(2)
    );
    const consolidatedWeekUsd = Number(
      (
        (Number(t.s1WeekPnlUsd) || 0) +
        (Number(t.s2WeekPnlUsd) || 0) +
        (Number(t.kalshiWeekPnlUsd) || 0)
      ).toFixed(2)
    );

    let stateMutated = false;

    // 1. Check Daily Loss Kill Switch (reconciling cleanly if user widened capital or dailyLossLimitPct)
    const effectiveDayLossCheckUsd =
      state.dailyReactivationDayKey === weekInfo.dayKey &&
      state.dailyReactivationBaselinePnlUsd !== null &&
      state.dailyReactivationBaselinePnlUsd !== undefined
        ? consolidatedTodayUsd - state.dailyReactivationBaselinePnlUsd
        : consolidatedTodayUsd;

    if (state.dailyKillSwitchDayKey === weekInfo.dayKey) {
      const recordedDailyLimit =
        state.dailyKillSwitchLimitUsd ?? this.parseLimitFromKillSwitchReason(state.dailyKillSwitchReason);
      if (recordedDailyLimit !== null && budget.dailyLossLimitUsd > recordedDailyLimit + 0.01) {
        if (effectiveDayLossCheckUsd > -budget.dailyLossLimitUsd + 1e-9) {
          state.dailyKillSwitchDayKey = null;
          state.dailyKillSwitchReason = "";
          state.dailyKillSwitchTrippedPnlUsd = null;
          state.dailyKillSwitchLimitUsd = null;
          stateMutated = true;
        } else {
          state.dailyKillSwitchTrippedPnlUsd = consolidatedTodayUsd;
          state.dailyKillSwitchLimitUsd = budget.dailyLossLimitUsd;
          state.dailyKillSwitchReason = this.formatDailyKillSwitchReason(
            budget.dailyLossLimitPct,
            consolidatedTodayUsd,
            budget.dailyLossLimitUsd
          );
          stateMutated = true;
        }
      }
    }

    if (
      effectiveDayLossCheckUsd <= -budget.dailyLossLimitUsd + 1e-9 &&
      state.dailyKillSwitchDayKey !== weekInfo.dayKey
    ) {
      state.dailyKillSwitchDayKey = weekInfo.dayKey;
      state.dailyKillSwitchTrippedPnlUsd = consolidatedTodayUsd;
      state.dailyKillSwitchLimitUsd = budget.dailyLossLimitUsd;
      state.dailyKillSwitchReason = this.formatDailyKillSwitchReason(
        budget.dailyLossLimitPct,
        consolidatedTodayUsd,
        budget.dailyLossLimitUsd
      );
      stateMutated = true;
    }

    // 2. Check Weekly Loss Global Pause (persists until manual reactivation or explicit limit widening)
    const effectiveWeekLossCheckUsd =
      state.weeklyReactivationWeekKey === weekInfo.mondayDayKey &&
      state.weeklyReactivationBaselinePnlUsd !== null
        ? consolidatedWeekUsd - state.weeklyReactivationBaselinePnlUsd
        : consolidatedWeekUsd;

    if (state.weeklyKillSwitchPaused) {
      const recordedWeeklyLimit =
        state.weeklyKillSwitchLimitUsd ?? this.parseLimitFromKillSwitchReason(state.weeklyKillSwitchReason);
      if (recordedWeeklyLimit !== null && budget.weeklyLossLimitUsd > recordedWeeklyLimit + 0.01) {
        if (effectiveWeekLossCheckUsd > -budget.weeklyLossLimitUsd + 1e-9) {
          state.weeklyKillSwitchPaused = false;
          state.weeklyKillSwitchReason = "";
          state.weeklyKillSwitchTrippedPnlUsd = null;
          state.weeklyKillSwitchLimitUsd = null;
          stateMutated = true;
        } else {
          state.weeklyKillSwitchTrippedPnlUsd = consolidatedWeekUsd;
          state.weeklyKillSwitchLimitUsd = budget.weeklyLossLimitUsd;
          state.weeklyKillSwitchReason = this.formatWeeklyKillSwitchReason(
            budget.weeklyLossLimitPct,
            consolidatedWeekUsd,
            budget.weeklyLossLimitUsd
          );
          stateMutated = true;
        }
      }
    }

    if (effectiveWeekLossCheckUsd <= -budget.weeklyLossLimitUsd + 1e-9 && !state.weeklyKillSwitchPaused) {
      state.weeklyKillSwitchPaused = true;
      state.weeklyKillSwitchWeekKey = weekInfo.mondayDayKey;
      state.weeklyKillSwitchTrippedPnlUsd = consolidatedWeekUsd;
      state.weeklyKillSwitchLimitUsd = budget.weeklyLossLimitUsd;
      state.weeklyKillSwitchReason = this.formatWeeklyKillSwitchReason(
        budget.weeklyLossLimitPct,
        consolidatedWeekUsd,
        budget.weeklyLossLimitUsd
      );
      stateMutated = true;
    }

    // Sync active position owners if reported
    for (const pos of t.coinbasePositions || []) {
      if (pos.contracts > 0 && !state.symbolOwners[pos.asset]) {
        state.symbolOwners[pos.asset] = pos.owner;
        stateMutated = true;
      }
    }

    if (stateMutated) {
      state.updatedAtIso = new Date(nowMs).toISOString();
      this.storage.saveUserState(uid, state);
    }

    // 3. Signed directional crypto exposure (`S1 + S2 + Kalshi`)
    let s1SignedCryptoUsd = 0;
    let s2SignedCryptoUsd = 0;
    let grossCoinbaseNotionalUsd = 0;
    let coinbaseUsedMarginUsd = 0;

    for (const pos of t.coinbasePositions || []) {
      if (!(pos.contracts > 0) || !(pos.notionalUsd > 0)) continue;
      const beta = Math.max(0.1, Number(budget.betaWeights[pos.asset] ?? 1.0));
      const signed = (pos.side === "LONG" ? 1 : -1) * pos.notionalUsd * beta;
      if (pos.owner === "S1") s1SignedCryptoUsd += signed;
      else s2SignedCryptoUsd += signed;
      grossCoinbaseNotionalUsd += pos.notionalUsd;
      coinbaseUsedMarginUsd += Math.max(0, Number(pos.usedMarginUsd) || 0);
    }

    const kalshiExp = computeKalshiSignedCryptoExposureUsd(
      t.kalshiOpenPositions || {},
      budget.betaWeights,
      t.kalshiYesIsAboveByTicker
    );

    const netSignedCryptoUsd = Number(
      (s1SignedCryptoUsd + s2SignedCryptoUsd + kalshiExp.netSignedUsd).toFixed(2)
    );
    const collateralBase =
      t.coinbaseCollateralUsd !== undefined && t.coinbaseCollateralUsd > 0
        ? t.coinbaseCollateralUsd
        : Math.max(1, budget.cryptoCapitalUsd);

    const effectiveCryptoLeverage =
      budget.cryptoCapitalUsd > 0 ? grossCoinbaseNotionalUsd / budget.cryptoCapitalUsd : 0;
    const coinbaseMarginUtilizationPct = (coinbaseUsedMarginUsd / collateralBase) * 100;

    const dailyKillSwitchActive = state.dailyKillSwitchDayKey === weekInfo.dayKey;
    const weeklyKillSwitchActive = state.weeklyKillSwitchPaused;

    let activeBlockCode: GlobalRiskRejectCode = "OK";
    let activeBlockReason = "";
    if (adminMaster.paused) {
      activeBlockCode = "ADMIN_MASTER_KILL_SWITCH";
      activeBlockReason = adminMaster.reason || "Master Kill Switch global activo por el administrador.";
    } else if (state.manualPauseAll) {
      activeBlockCode = "MANUAL_PAUSE_ALL";
      activeBlockReason = state.manualPauseReason || "Pausa manual global activa.";
    } else if (weeklyKillSwitchActive) {
      activeBlockCode = "WEEKLY_LOSS_PAUSED";
      activeBlockReason = state.weeklyKillSwitchReason;
    } else if (dailyKillSwitchActive) {
      activeBlockCode = "DAILY_LOSS_KILL_SWITCH";
      activeBlockReason = state.dailyKillSwitchReason;
    }

    return {
      userId: uid,
      asOfIso: new Date(nowMs).toISOString(),
      chicagoDayKey: weekInfo.dayKey,
      chicagoMondayWeekKey: weekInfo.mondayDayKey,
      budget,
      adminMasterPaused: adminMaster.paused,
      manualPauseAll: state.manualPauseAll,
      dailyKillSwitchActive,
      weeklyKillSwitchActive,
      entriesBlockedAllSystems: activeBlockCode !== "OK",
      activeBlockCode,
      activeBlockReason,
      pnl: {
        s1TodayUsd: Number((Number(t.s1TodayPnlUsd) || 0).toFixed(2)),
        s2TodayUsd: Number((Number(t.s2TodayPnlUsd) || 0).toFixed(2)),
        kalshiTodayUsd: Number((Number(t.kalshiTodayPnlUsd) || 0).toFixed(2)),
        consolidatedTodayUsd,
        consolidatedTodayPct: Number(((consolidatedTodayUsd / budget.totalCapitalUsd) * 100).toFixed(2)),
        s1WeekUsd: Number((Number(t.s1WeekPnlUsd) || 0).toFixed(2)),
        s2WeekUsd: Number((Number(t.s2WeekPnlUsd) || 0).toFixed(2)),
        kalshiWeekUsd: Number((Number(t.kalshiWeekPnlUsd) || 0).toFixed(2)),
        consolidatedWeekUsd,
        consolidatedWeekPct: Number(((consolidatedWeekUsd / budget.totalCapitalUsd) * 100).toFixed(2)),
      },
      exposure: {
        s1SignedCryptoUsd: Number(s1SignedCryptoUsd.toFixed(2)),
        s2SignedCryptoUsd: Number(s2SignedCryptoUsd.toFixed(2)),
        kalshiSignedCryptoUsd: kalshiExp.netSignedUsd,
        netSignedCryptoUsd,
        netSignedCryptoPctOfTotal: Number(
          ((Math.abs(netSignedCryptoUsd) / budget.totalCapitalUsd) * 100).toFixed(2)
        ),
        grossCoinbaseNotionalUsd: Number(grossCoinbaseNotionalUsd.toFixed(2)),
        effectiveCryptoLeverage: Number(effectiveCryptoLeverage.toFixed(3)),
        coinbaseUsedMarginUsd: Number(coinbaseUsedMarginUsd.toFixed(2)),
        coinbaseMarginUtilizationPct: Number(coinbaseMarginUtilizationPct.toFixed(2)),
      },
      symbolOwners: { ...state.symbolOwners },
    };
  }

  // ==========================================================================
  // PRE-TRADE GATE EVALUATION (FAIL-CLOSED ON COINBASE, FAIL-OPEN ON KALSHI)
  // ==========================================================================

  /**
   * Evaluates Coinbase kill switches strictly for PAPER mode (ignoring Kalshi LIVE PnL and
   * LIVE-latched circuit breakers, while still honoring Admin Master & Manual Pause).
   */
  getCoinbasePaperKillSwitchStatus(
    userId: number,
    telemetry?: PortfolioLiveTelemetryInput
  ): { blocked: boolean; code: GlobalRiskRejectCode; reason: string; paperTodayUsd: number; paperWeekUsd: number } {
    const uid = Math.trunc(userId);
    const t = telemetry || this.telemetryProviders.get(uid)?.();
    const nowMs = t?.nowMs !== undefined && Number.isFinite(t.nowMs) ? t.nowMs : Date.now();
    const state = this.getUserState(uid, nowMs);
    const { budget } = validatePortfolioBudgetConfig(state.budget);
    const adminMaster = this.getAdminMasterSwitch();

    const paperTodayUsd = Number((((Number(t?.s1TodayPnlUsd) || 0) + (Number(t?.s2TodayPnlUsd) || 0))).toFixed(2));
    const paperWeekUsd = Number((((Number(t?.s1WeekPnlUsd) || 0) + (Number(t?.s2WeekPnlUsd) || 0))).toFixed(2));

    if (adminMaster.paused) {
      return {
        blocked: true,
        code: "ADMIN_MASTER_KILL_SWITCH",
        reason: adminMaster.reason,
        paperTodayUsd,
        paperWeekUsd,
      };
    }
    if (state.manualPauseAll) {
      return {
        blocked: true,
        code: "MANUAL_PAUSE_ALL",
        reason: state.manualPauseReason || "Pausa manual global activa.",
        paperTodayUsd,
        paperWeekUsd,
      };
    }
    if (paperWeekUsd <= -budget.weeklyLossLimitUsd + 1e-9) {
      return {
        blocked: true,
        code: "WEEKLY_LOSS_PAUSED",
        reason: `Pausa semanal PAPER (-${(budget.weeklyLossLimitPct * 100).toFixed(1)}%): PnL Coinbase Paper $${paperWeekUsd.toFixed(2)} <= -$${budget.weeklyLossLimitUsd.toFixed(2)}.`,
        paperTodayUsd,
        paperWeekUsd,
      };
    }
    if (paperTodayUsd <= -budget.dailyLossLimitUsd + 1e-9) {
      return {
        blocked: true,
        code: "DAILY_LOSS_KILL_SWITCH",
        reason: `Kill-Switch diario PAPER (-${(budget.dailyLossLimitPct * 100).toFixed(1)}%): PnL Coinbase Paper $${paperTodayUsd.toFixed(2)} <= -$${budget.dailyLossLimitUsd.toFixed(2)}.`,
        paperTodayUsd,
        paperWeekUsd,
      };
    }
    return { blocked: false, code: "OK", reason: "", paperTodayUsd, paperWeekUsd };
  }

  canOpenCoinbaseEntry(params: {
    userId: number;
    system: CoinbaseSubSystemOwner;
    asset: CryptoAssetSymbol;
    side: PositionDirection;
    notionalUsd: number;
    requiredMarginUsd: number;
    clientOrderId: string;
    contracts?: number;
    mode?: "paper" | "live";
    telemetry?: PortfolioLiveTelemetryInput;
  }): GlobalRiskGateDecision {
    try {
      const uid = Math.trunc(params.userId);
      const t = params.telemetry || this.telemetryProviders.get(uid)?.();
      if (!t || t.coinbaseStateHealthy === false) {
        return {
          allowed: false,
          code: "STALE_OR_INVALID_STATE_FAIL_CLOSED",
          reason: "Fail-closed Coinbase: telemetría o feed de mercado obsoleto/no disponible.",
        };
      }
      if (
        !Number.isFinite(params.notionalUsd) ||
        params.notionalUsd <= 0 ||
        !Number.isFinite(params.requiredMarginUsd) ||
        params.requiredMarginUsd < 0
      ) {
        return {
          allowed: false,
          code: "STALE_OR_INVALID_STATE_FAIL_CLOSED",
          reason: "Fail-closed Coinbase: nocional o margen inválido.",
        };
      }

      // 1. Check `client_order_id` prefix
      const idOwner = parseCoinbaseClientOrderIdOwner(params.clientOrderId);
      if (idOwner !== params.system) {
        return {
          allowed: false,
          code: "CLIENT_ORDER_ID_PREFIX_MISMATCH",
          reason: `Prefijo de client_order_id inválido (${params.clientOrderId}); ${params.system} requiere prefijo ${params.system.toLowerCase()}-.`,
        };
      }

      const snap = this.evaluatePortfolio(uid, t);

      // 2. Circuit breakers:
      // - In PAPER mode, evaluate Coinbase PAPER PnL ONLY (decoupled from Kalshi LIVE losses).
      // - In LIVE mode (or default), keep consolidated global coupling (S1 + S2 + Kalshi LIVE).
      if (params.mode === "paper") {
        const paperKs = this.getCoinbasePaperKillSwitchStatus(uid, t);
        if (paperKs.blocked) {
          return {
            allowed: false,
            code: paperKs.code,
            reason: paperKs.reason,
          };
        }
      } else if (snap.entriesBlockedAllSystems) {
        return {
          allowed: false,
          code: snap.activeBlockCode,
          reason: snap.activeBlockReason,
        };
      }

      // 3. Exclusive symbol ownership (`BTC`, `ETH`, `SOL`)
      const currentOwner = snap.symbolOwners[params.asset];
      if (currentOwner && currentOwner !== params.system) {
        return {
          allowed: false,
          code: "SYMBOL_OWNED_BY_OTHER_SYSTEM",
          reason: `${params.asset} tiene posición/orden activa de ${currentOwner}; ${params.system} bloqueado.`,
        };
      }

      // 4. Aggregate Coinbase leverage & margin utilization
      const proposedNotional = snap.exposure.grossCoinbaseNotionalUsd + params.notionalUsd;
      const maxAllowedCryptoNotional = snap.budget.cryptoCapitalUsd * snap.budget.maxCryptoLeverage;
      if (proposedNotional > maxAllowedCryptoNotional + 1e-6) {
        return {
          allowed: false,
          code: "AGGREGATE_LEVERAGE_EXCEEDED",
          reason: `Apalancamiento cripto agregado excedido ($${proposedNotional.toFixed(0)} > $${maxAllowedCryptoNotional.toFixed(0)} = ${snap.budget.maxCryptoLeverage}x).`,
        };
      }

      const collateralBase =
        t.coinbaseCollateralUsd !== undefined && t.coinbaseCollateralUsd > 0
          ? t.coinbaseCollateralUsd
          : Math.max(1, snap.budget.cryptoCapitalUsd);
      const proposedMargin = snap.exposure.coinbaseUsedMarginUsd + params.requiredMarginUsd;
      if (proposedMargin / collateralBase > snap.budget.maxMarginUtilizationPct + 1e-6) {
        return {
          allowed: false,
          code: "MARGIN_UTILIZATION_EXCEEDED",
          reason: `Utilización de margen CFM excedida (${((proposedMargin / collateralBase) * 100).toFixed(1)}% > ${(snap.budget.maxMarginUtilizationPct * 100).toFixed(0)}%).`,
        };
      }

      // 5. Anti-correlation directional shield (65% of total capital across S1 + S2 + Kalshi).
      // Exception: allow exactly 1 minimum contract when starting from flat (curNet === 0 && no open Coinbase exposure),
      // provided SL risk & leverage/margin checks above already passed. Multi-contract & stacked exposure keep strict 65% cap.
      const beta = Math.max(0.1, Number(snap.budget.betaWeights[params.asset] ?? 1.0));
      const signedDelta = (params.side === "LONG" ? 1 : -1) * params.notionalUsd * beta;
      const curNet = snap.exposure.netSignedCryptoUsd;
      const nextNet = curNet + signedDelta;
      const isSingleMinContractFromFlat =
        params.contracts === 1 &&
        Math.abs(curNet) < 1e-6 &&
        snap.exposure.grossCoinbaseNotionalUsd < 1e-6;

      if (
        !isSingleMinContractFromFlat &&
        Math.abs(nextNet) > snap.budget.maxDirectionalExposureUsd + 1e-6 &&
        Math.abs(nextNet) > Math.abs(curNet)
      ) {
        return {
          allowed: false,
          code: "CORRELATION_SHIELD_EXCEEDED",
          reason: `Escudo anti-correlación cripto (${(snap.budget.maxDirectionalExposurePct * 100).toFixed(0)}%): exposición direccional neta proyectada $${nextNet.toFixed(2)} supera ±$${snap.budget.maxDirectionalExposureUsd.toFixed(2)}.`,
        };
      }

      return { allowed: true, code: "OK" };
    } catch (err: any) {
      // Invariant #7: Coinbase is strictly FAIL-CLOSED on any unexpected error!
      return {
        allowed: false,
        code: "SUPERVISOR_ERROR_FAIL_CLOSED",
        reason: `Fail-closed Coinbase por excepción en Supervisor: ${err?.message || "unknown_error"}`,
      };
    }
  }

  /**
   * Builds the optional `GlobalRiskGate` adapter for `TradingBot` (`src/botEngine.ts`).
   * Invariant #7: If the Supervisor throws unexpectedly, Kalshi fails OPEN so Kalshi is never degraded!
   */
  createKalshiRiskGate(
    userId: number,
    telemetryOverride?: () => PortfolioLiveTelemetryInput
  ): GlobalRiskGate {
    const uid = Math.trunc(userId);
    return {
      canOpenKalshiEntry: (req: GlobalRiskGateKalshiEntryRequest): GlobalRiskGateDecision => {
        try {
          const t = telemetryOverride?.() || this.telemetryProviders.get(uid)?.();
          const snap = this.evaluatePortfolio(uid, t);

          if (snap.entriesBlockedAllSystems) {
            return {
              allowed: false,
              code: snap.activeBlockCode,
              reason: snap.activeBlockReason,
            };
          }

          // Anti-correlation check applies ONLY when Kalshi entry is on a crypto 15m series
          const cryptoKind = inferKalshiCryptoAsset(req.seriesTicker || req.marketTicker);
          if (cryptoKind && req.maxLossUsd > 0) {
            const beta =
              cryptoKind === "OTHER_CRYPTO"
                ? 1.0
                : Math.max(0.1, Number(snap.budget.betaWeights[cryptoKind] ?? 1.0));
            const dir = resolveKalshiCryptoDirection(req.side, req.yesIsAbove);
            const signedDelta = (dir === "LONG" ? 1 : -1) * req.maxLossUsd * beta;
            const curNet = snap.exposure.netSignedCryptoUsd;
            const nextNet = curNet + signedDelta;

            if (
              Math.abs(nextNet) > snap.budget.maxDirectionalExposureUsd + 1e-6 &&
              Math.abs(nextNet) > Math.abs(curNet)
            ) {
              return {
                allowed: false,
                code: "CORRELATION_SHIELD_EXCEEDED",
                reason: `Escudo anti-correlación cripto (${(snap.budget.maxDirectionalExposurePct * 100).toFixed(0)}%): exposición neta S1+S2+Kalshi ($${nextNet.toFixed(2)}) supera ±$${snap.budget.maxDirectionalExposureUsd.toFixed(2)}.`,
              };
            }
          }

          return { allowed: true, code: "OK" };
        } catch {
          // Invariant #7: Kalshi fails OPEN if Supervisor throws!
          return { allowed: true, code: "OK" };
        }
      },
    };
  }

  // ==========================================================================
  // MANUAL KILL SWITCH: "CERRAR POSICIONES COINBASE"
  // ==========================================================================

  async emergencyCloseCoinbasePositions(
    userId: number,
    executor: CoinbaseEmergencyFlattenExecutor,
    options?: { closeKalshiPositions?: boolean; reason?: string }
  ): Promise<EmergencyCloseCoinbaseResult> {
    const uid = Math.trunc(userId);
    this.setManualPauseAll(
      uid,
      true,
      options?.reason || "Kill Switch Manual: Cerrar posiciones Coinbase"
    );

    let cancelledOrders = 0;
    let closeOrdersSent = 0;
    let kalshiTouched = false;

    try {
      cancelledOrders = await executor.cancelAllCoinbaseOrders();
      const openPositions = await executor.getOpenCoinbasePositions();

      for (const pos of openPositions) {
        if (!(pos.contracts > 0)) continue;
        const asset: CryptoAssetSymbol =
          pos.asset ||
          (pos.productId.startsWith("ET")
            ? "ETH"
            : pos.productId.startsWith("SL")
              ? "SOL"
              : "BTC");
        const owner = this.getSymbolOwner(uid, asset) || "S1";
        const clientOrderId = buildScopedCoinbaseClientOrderId(owner, uid, asset, "kill");
        await executor.closeCoinbasePositionMarketReduce({
          productId: pos.productId,
          side: pos.side,
          contracts: pos.contracts,
          clientOrderId,
        });
        closeOrdersSent++;
      }

      // Verify flat on Coinbase
      const afterPositions = await executor.getOpenCoinbasePositions();
      const remainingOpenContracts = afterPositions.reduce(
        (acc, p) => acc + Math.max(0, Number(p.contracts) || 0),
        0
      );
      const verifiedFlat = remainingOpenContracts === 0;

      if (verifiedFlat) {
        const state = this.getUserState(uid);
        state.symbolOwners = {};
        state.activeClientOrderIds = { S1: [], S2: [] };
        state.updatedAtIso = new Date().toISOString();
        this.storage.saveUserState(uid, state);
      }

      // Kalshi positions are NEVER closed automatically unless explicitly requested!
      if (options?.closeKalshiPositions === true && executor.closeAllKalshiPositionsOptional) {
        await executor.closeAllKalshiPositionsOptional();
        kalshiTouched = true;
      }

      return {
        ok: verifiedFlat,
        manualPauseActivated: true,
        cancelledOrders,
        closeOrdersSent,
        remainingOpenContracts,
        verifiedFlat,
        kalshiTouched,
      };
    } catch (err: any) {
      return {
        ok: false,
        manualPauseActivated: true,
        cancelledOrders,
        closeOrdersSent,
        remainingOpenContracts: -1,
        verifiedFlat: false,
        kalshiTouched,
        error: err?.message || "emergency_close_failed",
      };
    }
  }
}

export const portfolioRiskSupervisor = new PortfolioRiskSupervisor();
