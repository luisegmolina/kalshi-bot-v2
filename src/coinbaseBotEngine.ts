import {
  appendCoinbaseEquitySnapshotsBatch,
  computeCoinbasePaperProgress,
  deleteCoinbasePosition,
  getCoinbaseConfig,
  getCoinbaseConfigForClient,
  getCoinbaseEquitySnapshots,
  getCoinbaseOpenPositions,
  getCoinbaseOrderIntent,
  getCoinbaseRealizedPnlSince,
  getCoinbaseTrades,
  getConfig,
  getOpenPositions,
  getRecentTrades,
  getTodayRealizedPnl,
  getUserById,
  isSubscriptionActive,
  listCoinbaseConfigUserIds,
  logEvent,
  recordCoinbaseTradesBatch,
  saveCoinbaseConfig,
  saveCoinbaseOrderIntent,
  saveCoinbasePosition,
  type CoinbaseEquitySnapshot,
  type CoinbasePersistedPosition,
  type CoinbaseTradeRecord,
} from "./database.js";
import { botManager } from "./botEngine.js";
import {
  CoinbaseClient,
  type CoinbaseL2BookSummary,
  type CoinbaseWebSocketFactoryLike,
} from "./coinbaseClient.js";
import { CoinbaseWsStream, type CoinbaseWebSocketFactory } from "./coinbaseWs.js";
import {
  evaluateCryptoLiquiditySession,
  evaluateCryptoRegime,
  type CryptoRegimeDecision,
  type CryptoRegimeHysteresisState,
} from "./cryptoRegimeEngine.js";
import {
  computeCoinbaseOrderFeeUsd,
  computeRequiredMarginUsd,
  computeTradeExcursionsR,
  DEFAULT_CFM_PRODUCT_SPECS,
  DEFAULT_COINBASE_FEE_MODEL,
  evaluateBreakoutEntryAtBarClose,
  evaluateBreakoutOpenPositionStep,
  roundPriceDownToTick,
  roundPriceUpToTick,
  sizeBreakoutPosition,
  type CfmProductSpec,
  type CryptoAssetSymbol,
  type PositionDirection,
} from "./coinbaseBreakoutStrategy.js";
import type { CryptoCandle } from "./cryptoIndicators.js";
import { buildStrategyConfigsFromRules } from "./coinbaseRulesConfig.js";
import { evaluateAssetLiveGates } from "./coinbaseMarketAnalytics.js";
import {
  evaluateRangeMakerOpenPositionStep,
  evaluateRangeMakerQuotes,
  resolvePostOnlyLimitPrice,
  type S2LayerOrderPlan,
} from "./coinbaseRangeMakerStrategy.js";
import { composeCoinbaseQuantOverlays } from "./coinbaseQuantOverlays.js";
import {
  buildScopedCoinbaseClientOrderId,
  DEFAULT_PORTFOLIO_BUDGET_CONFIG,
  getChicagoWeekBoundary,
  parseCoinbaseClientOrderIdOwner,
  portfolioRiskSupervisor,
  type CoinbasePositionExposureItem,
  type CoinbaseSubSystemOwner,
  type PortfolioLiveTelemetryInput,
} from "./portfolioRiskSupervisor.js";

// Keep optional type alias clean
declare module "./coinbaseClient.js" {
  export type CoinbaseWebSocketFactoryLike = CoinbaseWebSocketFactory;
}

const ASSETS: ReadonlyArray<CryptoAssetSymbol> = ["BTC", "ETH", "SOL"];

export interface RestingPaperMakerOrder {
  clientOrderId: string;
  asset: CryptoAssetSymbol;
  productId: string;
  system: "S2";
  side: PositionDirection;
  orderSide: "BUY" | "SELL";
  contracts: number;
  limitPrice: number;
  tpLimitPrice: number;
  hardStopPrice: number;
  initialRiskUsd: number;
  createdAtMs: number;
}

export interface RestingPaperS1MakerOrder {
  clientOrderId: string;
  asset: CryptoAssetSymbol;
  productId: string;
  side: PositionDirection;
  orderSide: "BUY" | "SELL";
  contracts: number;
  limitPrice: number;
  atr15m: number;
  s1CapitalUsd: number;
  createdAtMs: number;
  expiresAtMs: number;
}

export function isCoinbaseS1AssetEnabled(
  cfg: { s1_btc_enabled?: boolean; s1_eth_enabled?: boolean; s1_sol_enabled?: boolean },
  asset: CryptoAssetSymbol
): boolean {
  if (asset === "BTC") return cfg.s1_btc_enabled !== false;
  if (asset === "ETH") return cfg.s1_eth_enabled !== false;
  if (asset === "SOL") return cfg.s1_sol_enabled !== false;
  return true;
}

export interface EffectiveCoinbaseBudgetCapital {
  totalCapitalUsd: number;
  s1CapitalUsd: number;
  s2CapitalUsd: number;
  cryptoCapitalUsd: number;
  source: "live_synced" | "paper_cfm_aligned" | "paper_custom";
}

/**
 * Aligns Paper engine capital 1:1 with real CFM collateral when the Paper budget is
 * still on the unedited $7,000 default (or when paperCapitalUsd matches the real account),
 * preventing Paper from sizing 5–8 nano contracts ($37–$38 risk/trade) against a ~$182.84
 * crypto Paper base ($243.78 real CFM account).
 */
export function resolveEffectiveCoinbaseBudgetCapital(params: {
  mode: "paper" | "live";
  budget: {
    totalCapitalUsd: number;
    s1Pct: number;
    s2Pct: number;
    s1CapitalUsd: number;
    s2CapitalUsd: number;
    cryptoCapitalUsd: number;
  };
  paperCapitalUsd: number | null;
  cachedLiveCollateralUsd: number | null;
  liveScale: number;
}): EffectiveCoinbaseBudgetCapital {
  const { mode, budget, paperCapitalUsd, cachedLiveCollateralUsd, liveScale } = params;
  if (mode === "live") {
    return {
      totalCapitalUsd: budget.totalCapitalUsd,
      s1CapitalUsd: Number((budget.s1CapitalUsd * liveScale).toFixed(2)),
      s2CapitalUsd: Number((budget.s2CapitalUsd * liveScale).toFixed(2)),
      cryptoCapitalUsd: budget.cryptoCapitalUsd,
      source: "live_synced",
    };
  }

  const defaultTotal = DEFAULT_PORTFOLIO_BUDGET_CONFIG.totalCapitalUsd;
  const hasRealCollateral =
    cachedLiveCollateralUsd !== null &&
    Number.isFinite(cachedLiveCollateralUsd) &&
    cachedLiveCollateralUsd >= 1;
  const hasCustomPaperCap =
    paperCapitalUsd !== null &&
    Number.isFinite(paperCapitalUsd) &&
    paperCapitalUsd >= 1 &&
    Math.abs(paperCapitalUsd - defaultTotal) > 0.01;

  let effectiveTotal = budget.totalCapitalUsd;
  let source: "paper_cfm_aligned" | "paper_custom" = "paper_custom";

  if (hasCustomPaperCap) {
    effectiveTotal = paperCapitalUsd!;
    source =
      hasRealCollateral && Math.abs(paperCapitalUsd! - cachedLiveCollateralUsd!) <= 1
        ? "paper_cfm_aligned"
        : "paper_custom";
  } else if (hasRealCollateral) {
    effectiveTotal = cachedLiveCollateralUsd!;
    source = "paper_cfm_aligned";
  }

  const s1CapitalUsd = Number(((effectiveTotal * budget.s1Pct) / 100).toFixed(2));
  const s2CapitalUsd = Number(((effectiveTotal * budget.s2Pct) / 100).toFixed(2));
  const cryptoCapitalUsd = Number((s1CapitalUsd + s2CapitalUsd).toFixed(2));
  return {
    totalCapitalUsd: Number(effectiveTotal.toFixed(2)),
    s1CapitalUsd,
    s2CapitalUsd,
    cryptoCapitalUsd,
    source,
  };
}

export interface CoinbaseUserBotStatus {
  userId: number;
  running: boolean;
  mode: "paper" | "live";
  reconciliationHalted: boolean;
  reconciliationMessage: string;
  wsConnected: boolean;
  effectiveLiveSizeMultiplier: number;
  paperDaysCompleted: number;
  paperDaysCalendar: number;
  paperDaysRunning: number;
  minPaperDaysRequired: number;
  regimesByAsset: Record<
    CryptoAssetSymbol,
    {
      regime: string;
      reason: string;
      s1Allowed: boolean;
      s2Allowed: boolean;
      lastPrice: number;
      spreadBps: number;
      stale: boolean;
      primaryBlocker?: string;
    }
  >;
  openPositionsCount: number;
  restingPaperOrdersCount: number;
  ordersSentLastMinute: number;
  lastCycleAtIso: string | null;
  lastError: string | null;
}

export interface CoinbaseUserBotInjectedDeps {
  clientFactory?: (mode: "paper" | "live", userId: number) => CoinbaseClient;
  wsFactory?: CoinbaseWebSocketFactory;
  pollIntervalMs?: number;
  batchFlushIntervalMs?: number;
}

export class CoinbaseUserBot {
  readonly userId: number;
  private running = false;
  private startingPromise: Promise<{ ok: boolean; error?: string }> | null = null;
  private cycleInFlight = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private batchFlushTimer: NodeJS.Timeout | null = null;
  private paperStartSessionMs: number | null = null;

  private client: CoinbaseClient | null = null;
  private wsStream: CoinbaseWsStream | null = null;
  private wsConnected = false;

  private productSpecs: Record<CryptoAssetSymbol, CfmProductSpec> = {
    BTC: { ...DEFAULT_CFM_PRODUCT_SPECS.BTC },
    ETH: { ...DEFAULT_CFM_PRODUCT_SPECS.ETH },
    SOL: { ...DEFAULT_CFM_PRODUCT_SPECS.SOL },
  };
  private regimeStateByAsset = new Map<CryptoAssetSymbol, CryptoRegimeHysteresisState>();
  private latestRegimeDecision = new Map<CryptoAssetSymbol, CryptoRegimeDecision>();
  private latestPrimaryBlocker = new Map<CryptoAssetSymbol, string>();
  private latestCandles15m = new Map<CryptoAssetSymbol, { candles: CryptoCandle[]; updatedAtMs: number }>();
  private latestCandles1h = new Map<CryptoAssetSymbol, { candles: CryptoCandle[]; updatedAtMs: number }>();
  private latestBooks = new Map<CryptoAssetSymbol, { summary: CoinbaseL2BookSummary; updatedAtMs: number }>();
  private lastEvaluated15mBarTs = new Map<CryptoAssetSymbol, number>();
  private lastFundingHourSec = new Map<CryptoAssetSymbol, number>();
  private latestFundingRateByAsset = new Map<CryptoAssetSymbol, { rate: number; updatedAtMs: number }>();
  private lastSlBarTsS1 = new Map<CryptoAssetSymbol, number>();
  private pendingPaperS1NextOpen = new Map<
    CryptoAssetSymbol,
    { side: PositionDirection; signalBarTs: number; atr15m: number; s1CapitalUsd?: number }
  >();
  private pendingPaperS1MakerOrders = new Map<CryptoAssetSymbol, RestingPaperS1MakerOrder>();
  private restingPaperS2Orders = new Map<CryptoAssetSymbol, RestingPaperMakerOrder[]>();
  private lastExecutionBlockerByAsset = new Map<CryptoAssetSymbol, { message: string; expiresAtMs: number }>();
  private lastCycleErrorLog = { message: "", loggedAtMs: 0 };

  // Batched write buffers (flushed periodically and on shutdown, NEVER per tick!)
  private pendingTradesBuffer: Array<Omit<CoinbaseTradeRecord, "id">> = [];
  private pendingEquityBuffer: CoinbaseEquitySnapshot[] = [];
  private orderTimestampsWindowMs: number[] = [];

  private reconciliationHalted = false;
  private reconciliationMessage = "";
  private cachedLiveCollateralUsd: number | null = null;
  private lastLiveBalanceSyncMs = 0;
  private lastCycleAtIso: string | null = null;
  private lastError: string | null = null;
  private readonly deps: CoinbaseUserBotInjectedDeps;

  constructor(userId: number, deps: CoinbaseUserBotInjectedDeps = {}) {
    this.userId = Math.trunc(userId);
    this.deps = deps;

    portfolioRiskSupervisor.registerUserTelemetryProvider(this.userId, () =>
      this.buildLiveSupervisorTelemetry()
    );
  }

  setLiveCollateralHintUsd(usd: number | null): void {
    this.cachedLiveCollateralUsd =
      usd !== null && Number.isFinite(usd) && usd >= 0 ? Number(usd.toFixed(2)) : null;
  }

  private getEffectiveLiveSizeScale(nowMs = Date.now()): number {
    const cfg = getCoinbaseConfig(this.userId);
    if (cfg.mode !== "live") return 1.0;
    const capPct = Math.min(100, Math.max(5, Number(cfg.initial_live_size_cap_pct || 25)));
    const rampDays = Math.max(0, Number(cfg.initial_live_ramp_days || 7));
    if (rampDays <= 0 || !cfg.live_activated_at) return capPct / 100;
    const elapsedDays = (nowMs - Date.parse(cfg.live_activated_at)) / 86_400_000;
    return elapsedDays < rampDays ? capPct / 100 : 1.0;
  }

  private computeKalshiWeeklyRealizedPnl(mode: string, mondayStartMs: number): number {
    const recent = getRecentTrades(500, this.userId, mode);
    let sum = 0;
    for (const tr of recent) {
      const ms = Date.parse(tr.created_at);
      if (Number.isFinite(ms) && ms >= mondayStartMs) {
        sum += Number(tr.pnl_usd) || 0;
      }
    }
    return Number(sum.toFixed(2));
  }

  buildLiveSupervisorTelemetry(nowMs = Date.now()): PortfolioLiveTelemetryInput {
    const cbCfg = getCoinbaseConfig(this.userId);
    const kalshiCfg = getConfig(this.userId);
    const weekBound = getChicagoWeekBoundary(nowMs);

    const openPos = getCoinbaseOpenPositions(this.userId, cbCfg.mode);
    const exposureItems: CoinbasePositionExposureItem[] = [];
    let s1Unrealized = 0;
    let s2Unrealized = 0;

    for (const pos of openPos) {
      const spec = this.productSpecs[pos.asset] || DEFAULT_CFM_PRODUCT_SPECS[pos.asset];
      const book = this.latestBooks.get(pos.asset);
      const markPx = book ? book.summary.midPrice : pos.avg_entry_price;
      const units = pos.contracts * spec.contractSize;
      const notionalUsd = units * markPx;
      const uPnl =
        (pos.side === "LONG" ? markPx - pos.avg_entry_price : pos.avg_entry_price - markPx) * units -
        pos.entry_fees_paid_usd -
        pos.accrued_funding_cost_usd;
      const usedMarginUsd = computeRequiredMarginUsd(notionalUsd, pos.side, spec, 2.0, true);

      if (pos.owner === "S1") s1Unrealized += uPnl;
      else s2Unrealized += uPnl;

      exposureItems.push({
        asset: pos.asset,
        productId: pos.product_id,
        owner: pos.owner,
        side: pos.side,
        contracts: pos.contracts,
        notionalUsd: Number(notionalUsd.toFixed(2)),
        unrealizedPnlUsd: Number(uPnl.toFixed(2)),
        usedMarginUsd: Number(usedMarginUsd.toFixed(2)),
      });
    }

    const s1DayReal = getCoinbaseRealizedPnlSince(this.userId, cbCfg.mode, weekBound.dayStartEpochMs, "S1");
    const s2DayReal = getCoinbaseRealizedPnlSince(this.userId, cbCfg.mode, weekBound.dayStartEpochMs, "S2");
    const s1WeekReal = getCoinbaseRealizedPnlSince(this.userId, cbCfg.mode, weekBound.mondayStartEpochMs, "S1");
    const s2WeekReal = getCoinbaseRealizedPnlSince(this.userId, cbCfg.mode, weekBound.mondayStartEpochMs, "S2");

    const kalshiTodayPnlUsd = getTodayRealizedPnl(kalshiCfg.mode, this.userId);
    const kalshiWeekPnlUsd = this.computeKalshiWeeklyRealizedPnl(
      kalshiCfg.mode,
      weekBound.mondayStartEpochMs
    );
    const kalshiOpenPositions = getOpenPositions(kalshiCfg.mode, this.userId);
    const kalshiBot = botManager.getBot(this.userId);

    const anyStale = this.running
      ? ASSETS.some((a) => {
          const b = this.latestBooks.get(a);
          return !b || nowMs - b.updatedAtMs > 45_000;
        })
      : false;

    return {
      nowMs,
      s1TodayPnlUsd: Number((s1DayReal + s1Unrealized).toFixed(2)),
      s2TodayPnlUsd: Number((s2DayReal + s2Unrealized).toFixed(2)),
      kalshiTodayPnlUsd,
      s1WeekPnlUsd: Number((s1WeekReal + s1Unrealized).toFixed(2)),
      s2WeekPnlUsd: Number((s2WeekReal + s2Unrealized).toFixed(2)),
      kalshiWeekPnlUsd,
      coinbasePositions: exposureItems,
      coinbaseCollateralUsd:
        cbCfg.mode === "live" && this.cachedLiveCollateralUsd !== null && this.cachedLiveCollateralUsd > 0
          ? this.cachedLiveCollateralUsd
          : undefined,
      kalshiOpenPositions,
      kalshiBalanceUsd: kalshiBot.lastBalance,
      coinbaseStateHealthy: !this.reconciliationHalted && !anyStale,
    };
  }

  private buildClient(mode: "paper" | "live"): CoinbaseClient {
    if (this.deps.clientFactory) {
      return this.deps.clientFactory(mode, this.userId);
    }
    const cfg = getCoinbaseConfig(this.userId);
    const credentials =
      mode === "live" && cfg.cdp_key_name && cfg.cdp_private_key_pem
        ? { keyName: cfg.cdp_key_name, privateKeyPem: cfg.cdp_private_key_pem }
        : null;

    return new CoinbaseClient({
      credentials,
      userId: this.userId,
      intentStore: {
        saveIntent: (it) => saveCoinbaseOrderIntent(it),
        getIntent: (id) => getCoinbaseOrderIntent(id),
      },
    });
  }

  /**
   * Mandatory Live Startup Reconciliation:
   * Queries real CFM positions and open orders on Coinbase; if ANY unknown position or order without
   * this user's `s1-u<id>-` / `s2-u<id>-` prefix is found, halts immediately without trading!
   */
  async reconcileLiveStateOnStart(client: CoinbaseClient): Promise<{ ok: boolean; error?: string }> {
    const remotePositions = await client.getCfmPositions();
    const remoteOpenOrders = await client.listRecentOrders({ orderStatus: ["OPEN"], limit: 50 });
    const localPositions = getCoinbaseOpenPositions(this.userId, "live");
    const localByProduct = new Map(localPositions.map((p) => [p.product_id, p]));

    for (const rp of remotePositions) {
      if (!(rp.contracts > 0)) continue;
      const loc = localByProduct.get(rp.productId);
      if (!loc || loc.side !== rp.side || Math.abs(loc.contracts - rp.contracts) > 1e-6) {
        const msg = `Reconciliación bloqueada al arranque: posición desconocida o desincronizada en Coinbase (${rp.productId} ${rp.side} ${rp.contracts} ct). Resuélvela manualmente o usa 'Cerrar posiciones Coinbase'.`;
        this.reconciliationHalted = true;
        this.reconciliationMessage = msg;
        logEvent("ERROR", `🚨 ${msg}`, this.userId);
        return { ok: false, error: msg };
      }
    }

    const expectedPrefixS1 = `s1-u${this.userId}-`;
    const expectedPrefixS2 = `s2-u${this.userId}-`;
    for (const ro of remoteOpenOrders) {
      const coid = String(ro.clientOrderId || "").toLowerCase();
      if (!coid.startsWith(expectedPrefixS1) && !coid.startsWith(expectedPrefixS2)) {
        const msg = `Reconciliación bloqueada al arranque: orden abierta desconocida en Coinbase (${ro.productId} orderId=${ro.orderId}, clientOrderId=${ro.clientOrderId || "vacío"}). Cancélala antes de iniciar LIVE.`;
        this.reconciliationHalted = true;
        this.reconciliationMessage = msg;
        logEvent("ERROR", `🚨 ${msg}`, this.userId);
        return { ok: false, error: msg };
      }
    }

    this.reconciliationHalted = false;
    this.reconciliationMessage = "";
    return { ok: true };
  }

  clearReconciliationHalt(): void {
    this.reconciliationHalted = false;
    this.reconciliationMessage = "";
  }

  async start(): Promise<{ ok: boolean; error?: string }> {
    // Singleton start lock: coalesce concurrent start calls for the same user!
    if (this.running) return { ok: true };
    if (this.startingPromise) return this.startingPromise;

    this.startingPromise = (async () => {
      try {
        const cfg = getCoinbaseConfig(this.userId);
        const realMode: "paper" | "live" = cfg.mode === "live" ? "live" : "paper";

        if (realMode === "live") {
          const paperProgress = computeCoinbasePaperProgress(cfg);
          if (!cfg.cdp_key_name || !cfg.cdp_private_key_pem || !cfg.cdp_permissions_verified) {
            return {
              ok: false,
              error: "Modo LIVE requiere credenciales CDP ECDSA válidas y verificadas (View + Trade sin Transfer).",
            };
          }
          if (cfg.cdp_can_transfer_blocked) {
            return {
              ok: false,
              error: "Modo LIVE bloqueado: la API Key tiene permiso can_transfer=true.",
            };
          }
          if (paperProgress.paper_days_completed < paperProgress.min_paper_days_before_live) {
            return {
              ok: false,
              error: `Requisito de seguridad: debes acumular al menos ${paperProgress.min_paper_days_before_live} días en modo PAPER antes de activar LIVE (actual: ${paperProgress.paper_days_completed} días · cal: ${paperProgress.paper_days_calendar}d · motor: ${paperProgress.paper_days_running}d).`,
            };
          }
        }

        const client = this.buildClient(cfg.mode);
        this.client = client;

        try {
          this.productSpecs = await client.resolveCfmNanoPerpProducts();
        } catch {
          // Retain verified default CDE specs if discovery transiently fails in paper
          if (cfg.mode === "live") {
            return { ok: false, error: "No se pudo consultar el catálogo de futuros CFM en Coinbase." };
          }
        }

        if (cfg.mode === "live") {
          const permCheck = await client.verifyKeyPermissionsForLive();
          if (!permCheck.ok) {
            saveCoinbaseConfig(this.userId, {
              cdp_can_transfer_blocked: permCheck.permissions.canTransfer,
              cdp_permissions_verified: false,
              mode: "paper",
            });
            return { ok: false, error: permCheck.error };
          }
          const recon = await this.reconcileLiveStateOnStart(client);
          if (!recon.ok) {
            return recon;
          }
          if (typeof (client as any).getRealUsdBalanceSummary === "function") {
            const bal = await client.getRealUsdBalanceSummary();
            this.cachedLiveCollateralUsd = bal.effectiveAvailableUsd;
            this.lastLiveBalanceSyncMs = Date.now();
            const syncRes = portfolioRiskSupervisor.syncCapitalWithCoinbaseLiveBalance(
              this.userId,
              bal.effectiveAvailableUsd
            );
            if (bal.effectiveAvailableUsd < 1) {
              return {
                ok: false,
                error:
                  syncRes.warning ||
                  "Saldo real disponible en Coinbase USD insuficiente (< $1.00) para iniciar LIVE.",
              };
            }
          }
        }

        this.running = true;
        this.lastError = null;
        if (cfg.mode === "paper") {
          this.paperStartSessionMs = Date.now();
          saveCoinbaseConfig(
            this.userId,
            {
              auto_running: true,
              stopped_by_user: false,
              paper_started_at: cfg.paper_started_at || new Date().toISOString(),
            },
            { durableSync: true }
          );
        } else {
          saveCoinbaseConfig(
            this.userId,
            {
              auto_running: true,
              stopped_by_user: false,
              live_activated_at: cfg.live_activated_at || new Date().toISOString(),
            },
            { durableSync: true }
          );
        }

        // Start WebSocket stream
        const pids = ASSETS.map((a) => this.productSpecs[a].productId);
        this.wsStream = new CoinbaseWsStream({
          productIds: pids,
          credentials:
            cfg.mode === "live"
              ? { keyName: cfg.cdp_key_name, privateKeyPem: cfg.cdp_private_key_pem }
              : null,
          webSocketFactory: this.deps.wsFactory,
          onStateChange: (st) => {
            this.wsConnected = st === "OPEN";
          },
          onBookUpdate: (pid, summary) => {
            const asset = ASSETS.find((a) => this.productSpecs[a].productId === pid);
            if (asset) {
              this.latestBooks.set(asset, { summary, updatedAtMs: Date.now() });
              if (getCoinbaseConfig(this.userId).mode === "paper") {
                this.processPaperTickFills(asset, summary);
              }
            }
          },
        });
        this.wsStream.start();

        // Run initial cycle immediately (non-blocking) + start periodic intervals
        await this.runCycleOnce();

        const pollMs = Math.max(1_000, this.deps.pollIntervalMs ?? 15_000);
        this.pollTimer = setInterval(() => {
          void this.runCycleOnce();
        }, pollMs);
        if (typeof (this.pollTimer as any).unref === "function") {
          (this.pollTimer as any).unref();
        }

        const flushMs = Math.max(2_000, this.deps.batchFlushIntervalMs ?? 60_000);
        this.batchFlushTimer = setInterval(() => {
          this.flushBatchedPersistence();
        }, flushMs);
        if (typeof (this.batchFlushTimer as any).unref === "function") {
          (this.batchFlushTimer as any).unref();
        }

        logEvent(
          "INFO",
          `🚀 Motor Coinbase Futuros iniciado en modo ${cfg.mode.toUpperCase()} (BTC/ETH/SOL).`,
          this.userId
        );
        return { ok: true };
      } catch (err: any) {
        this.running = false;
        this.lastError = err?.message || String(err);
        return { ok: false, error: this.lastError || "coinbase_start_failed" };
      } finally {
        this.startingPromise = null;
      }
    })();

    return this.startingPromise;
  }

  stop(reason = "Detenido por el usuario", opts?: { preserveAutoRunning?: boolean }): void {
    const wasRunning = this.running;
    this.running = false;
    this.startingPromise = null;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.batchFlushTimer) {
      clearInterval(this.batchFlushTimer);
      this.batchFlushTimer = null;
    }
    if (this.wsStream) {
      this.wsStream.close();
      this.wsStream = null;
    }
    this.wsConnected = false;

    const cfg = getCoinbaseConfig(this.userId);
    let extraPaperSec = 0;
    if (this.paperStartSessionMs !== null && cfg.mode === "paper") {
      extraPaperSec = Math.max(0, Math.round((Date.now() - this.paperStartSessionMs) / 1000));
      this.paperStartSessionMs = null;
    }

    this.flushBatchedPersistence();
    const preserveAuto = Boolean(opts?.preserveAutoRunning);
    saveCoinbaseConfig(
      this.userId,
      {
        auto_running: preserveAuto ? cfg.auto_running : false,
        stopped_by_user: preserveAuto ? Boolean(cfg.stopped_by_user) : true,
        paper_accumulated_sec: cfg.paper_accumulated_sec + extraPaperSec,
      },
      { durableSync: !preserveAuto }
    );

    if (wasRunning) {
      logEvent("INFO", `⏹️ Motor Coinbase detenido: ${reason}`, this.userId);
    }
  }

  flushBatchedPersistence(): void {
    if (this.pendingTradesBuffer.length > 0) {
      const batch = this.pendingTradesBuffer.splice(0, this.pendingTradesBuffer.length);
      recordCoinbaseTradesBatch(batch);
    }
    if (this.pendingEquityBuffer.length > 0) {
      const eqBatch = this.pendingEquityBuffer.splice(0, this.pendingEquityBuffer.length);
      appendCoinbaseEquitySnapshotsBatch(this.userId, eqBatch);
    }
  }

  clearPendingPaperEquityBuffer(): void {
    if (this.pendingEquityBuffer.length > 0) {
      this.pendingEquityBuffer = this.pendingEquityBuffer.filter((s) => s.mode !== "paper");
    }
  }

  private checkOrderRateLimit(nowMs = Date.now()): boolean {
    const cfg = getCoinbaseConfig(this.userId);
    this.orderTimestampsWindowMs = this.orderTimestampsWindowMs.filter((ts) => nowMs - ts < 60_000);
    return this.orderTimestampsWindowMs.length < Math.max(1, cfg.max_orders_per_minute);
  }

  private recordOrderSentTimestamp(nowMs = Date.now()): void {
    this.orderTimestampsWindowMs.push(nowMs);
  }

  private processPaperTickFills(asset: CryptoAssetSymbol, book: CoinbaseL2BookSummary, nowMs = Date.now()): void {
    // 1. Resting S1 Maker post_only entry orders (cancel cleanly on timeout — NEVER chase Taker!)
    const s1Maker = this.pendingPaperS1MakerOrders.get(asset);
    if (s1Maker) {
      const existingForS1 = getCoinbaseOpenPositions(this.userId, "paper").find((p) => p.asset === asset);
      if (existingForS1) {
        this.pendingPaperS1MakerOrders.delete(asset);
      } else if (nowMs >= s1Maker.expiresAtMs) {
        this.pendingPaperS1MakerOrders.delete(asset);
        logEvent(
          "INFO",
          `[PAPER] S1 Maker post_only expiró sin fill en ${s1Maker.productId} (${s1Maker.side} @ $${s1Maker.limitPrice}) — cancelada sin persecución.`,
          this.userId
        );
      } else {
        const crossed =
          s1Maker.orderSide === "BUY" ? book.bestAsk <= s1Maker.limitPrice : book.bestBid >= s1Maker.limitPrice;
        if (crossed) {
          this.pendingPaperS1MakerOrders.delete(asset);
          const client = this.client || this.buildClient("paper");
          void this.tryOpenPositionS1({
            mode: "paper",
            asset,
            spec: this.productSpecs[asset],
            side: s1Maker.side,
            execPrice: s1Maker.limitPrice,
            atr15m: s1Maker.atr15m,
            s1CapitalUsd: s1Maker.s1CapitalUsd,
            book,
            client,
            nowSec: Math.floor(nowMs / 1000),
            entryLiquidity: "maker",
          });
        }
      }
    }

    const orders = this.restingPaperS2Orders.get(asset);
    if (!orders || orders.length === 0) return;

    const existingPos = getCoinbaseOpenPositions(this.userId, "paper").find((p) => p.asset === asset);
    if (existingPos && existingPos.owner === "S1") {
      this.restingPaperS2Orders.delete(asset);
      return;
    }

    const spec = this.productSpecs[asset];
    const remaining: RestingPaperMakerOrder[] = [];

    for (const ord of orders) {
      // Strict maker price-cross fill: BUY fills when bestAsk < limitPrice; SELL fills when bestBid > limitPrice
      const crossed =
        ord.orderSide === "BUY" ? book.bestAsk <= ord.limitPrice : book.bestBid >= ord.limitPrice;
      if (!crossed) {
        remaining.push(ord);
        continue;
      }

      const notional = ord.contracts * spec.contractSize * ord.limitPrice;
      const makerFee = computeCoinbaseOrderFeeUsd(notional, ord.contracts, "maker", DEFAULT_COINBASE_FEE_MODEL);

      const curPos = getCoinbaseOpenPositions(this.userId, "paper").find((p) => p.asset === asset);
      if (!curPos) {
        saveCoinbasePosition({
          user_id: this.userId,
          mode: "paper",
          asset,
          product_id: spec.productId,
          owner: "S2",
          side: ord.side,
          contracts: ord.contracts,
          avg_entry_price: ord.limitPrice,
          initial_stop_price: ord.hardStopPrice,
          active_stop_price: ord.hardStopPrice,
          tp_limit_price: ord.tpLimitPrice,
          initial_r_price: Math.abs(ord.limitPrice - ord.hardStopPrice),
          initial_risk_usd: ord.initialRiskUsd,
          partial_taken: false,
          be_armed: false,
          trailing_armed: false,
          highest_since_entry: ord.limitPrice,
          lowest_since_entry: ord.limitPrice,
          bars_held_15m: 0,
          filled_layers: 1,
          entry_fees_paid_usd: makerFee,
          accrued_funding_cost_usd: 0,
          exchange_stop_order_id: null,
          exchange_tp_order_id: null,
          opened_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        portfolioRiskSupervisor.claimSymbolOwnership(this.userId, asset, "S2", ord.clientOrderId);
      } else if (curPos.owner === "S2" && curPos.side === ord.side) {
        const tot = curPos.contracts + ord.contracts;
        const avg =
          (curPos.avg_entry_price * curPos.contracts + ord.limitPrice * ord.contracts) / tot;
        saveCoinbasePosition({
          ...curPos,
          contracts: tot,
          avg_entry_price: avg,
          filled_layers: curPos.filled_layers + 1,
          entry_fees_paid_usd: curPos.entry_fees_paid_usd + makerFee,
          initial_risk_usd: curPos.initial_risk_usd + ord.initialRiskUsd,
        });
      }
    }

    if (remaining.length > 0) {
      this.restingPaperS2Orders.set(asset, remaining);
    } else {
      this.restingPaperS2Orders.delete(asset);
    }
  }

  /**
   * Executes one deterministic market evaluation & position management cycle across BTC, ETH, and SOL.
   */
  async runCycleOnce(nowSecOverride?: number): Promise<void> {
    if (this.cycleInFlight || this.reconciliationHalted) return;
    const client = this.client || this.buildClient(getCoinbaseConfig(this.userId).mode);
    this.client = client;
    this.cycleInFlight = true;

    try {
      const cfg = getCoinbaseConfig(this.userId);
      const activeRules = buildStrategyConfigsFromRules(cfg.strategy_rules);
      const nowSec = nowSecOverride ?? Math.floor(Date.now() / 1000);
      const latestClosed15mEndSec = Math.floor(nowSec / 900) * 900;
      const start15mSec = latestClosed15mEndSec - 240 * 900; // 60 hours of 15m bars (>= 200 for EMA200, < 300 single REST page)
      const start1hSec = latestClosed15mEndSec - 520 * 3600; // ~21.6 days of 1h bars (>= 200 1h EMA200 & >= 125 4h bars for 20d Macro EMA)

      if (
        cfg.mode === "live" &&
        typeof (client as any).getRealUsdBalanceSummary === "function" &&
        Date.now() - this.lastLiveBalanceSyncMs >= 30_000
      ) {
        try {
          const realBal = await client.getRealUsdBalanceSummary();
          this.cachedLiveCollateralUsd = realBal.effectiveAvailableUsd;
          this.lastLiveBalanceSyncMs = Date.now();
          portfolioRiskSupervisor.syncCapitalWithCoinbaseLiveBalance(
            this.userId,
            realBal.effectiveAvailableUsd,
            nowSec * 1000
          );
        } catch {
          // Keep last cached live collateral on transient network blip
        }
      }

      const liveTelemetry = this.buildLiveSupervisorTelemetry(nowSec * 1000);
      const snapOverview = portfolioRiskSupervisor.evaluatePortfolio(this.userId, liveTelemetry);
      const paperKillSwitch =
        cfg.mode === "paper"
          ? portfolioRiskSupervisor.getCoinbasePaperKillSwitchStatus(this.userId, liveTelemetry)
          : null;
      const overlayTodayPnlUsd =
        cfg.mode === "paper"
          ? Number((snapOverview.pnl.s1TodayUsd + snapOverview.pnl.s2TodayUsd).toFixed(2))
          : snapOverview.pnl.consolidatedTodayUsd;
      const overlayWeekPnlUsd =
        cfg.mode === "paper"
          ? Number((snapOverview.pnl.s1WeekUsd + snapOverview.pnl.s2WeekUsd).toFixed(2))
          : snapOverview.pnl.consolidatedWeekUsd;
      const supState = portfolioRiskSupervisor.getUserState(this.userId, nowSec * 1000);
      const liveScale = this.getEffectiveLiveSizeScale(nowSec * 1000);
      const effCap = resolveEffectiveCoinbaseBudgetCapital({
        mode: cfg.mode,
        budget: snapOverview.budget,
        paperCapitalUsd: supState.paperCapitalUsd ?? null,
        cachedLiveCollateralUsd: this.cachedLiveCollateralUsd,
        liveScale,
      });
      const s1EffectiveCap = effCap.s1CapitalUsd;
      const s2EffectiveCap = effCap.s2CapitalUsd;

      for (const asset of ASSETS) {
        const spec = this.productSpecs[asset];

        // Refresh L2 book via WS if fresh, else public REST fallback
        let bookSummary: CoinbaseL2BookSummary | null = null;
        if (this.wsStream) {
          const wsBook = this.wsStream.getLiveBook(spec.productId, nowSec * 1000);
          if (!wsBook.stale && wsBook.summary) {
            bookSummary = wsBook.summary;
          }
        }
        if (!bookSummary) {
          bookSummary = await client.getPublicProductBook(spec.productId);
        }
        this.latestBooks.set(asset, { summary: bookSummary, updatedAtMs: nowSec * 1000 });

        if (cfg.mode === "paper") {
          this.processPaperTickFills(asset, bookSummary, nowSec * 1000);
        }

        // Fetch closed 15m & 1h candles
        const c15 = await client.fetchPaginatedProductCandles({
          productId: spec.productId,
          granularity: "FIFTEEN_MINUTE",
          startSec: start15mSec,
          endSec: latestClosed15mEndSec,
          useCache: true,
        });
        const c1h = await client.fetchPaginatedProductCandles({
          productId: spec.productId,
          granularity: "ONE_HOUR",
          startSec: start1hSec,
          endSec: latestClosed15mEndSec,
          useCache: true,
        });

        if (c15.candles.length === 0 || c1h.candles.length === 0) continue;

        this.latestCandles15m.set(asset, { candles: c15.candles, updatedAtMs: nowSec * 1000 });
        this.latestCandles1h.set(asset, { candles: c1h.candles, updatedAtMs: nowSec * 1000 });

        const prevHyst = this.regimeStateByAsset.get(asset) || null;
        const lastBar = c15.candles[c15.candles.length - 1];
        const isNew15mBar = this.lastEvaluated15mBarTs.get(asset) !== lastBar.ts;

        const regimeDec = evaluateCryptoRegime({
          candles15m: c15.candles,
          candles1h: c1h.candles,
          evalCloseTs: latestClosed15mEndSec,
          prevState: isNew15mBar ? prevHyst : prevHyst,
          config: activeRules.regimeConfig,
        });
        if (isNew15mBar) {
          this.regimeStateByAsset.set(asset, regimeDec.hysteresisState);
          this.lastEvaluated15mBarTs.set(asset, lastBar.ts);
        }
        this.latestRegimeDecision.set(asset, regimeDec);
        const liveGates = evaluateAssetLiveGates({
          asset,
          candles15m: c15.candles,
          candles1h: c1h.candles,
          book: bookSummary,
          regimeDecision: regimeDec,
          rules: cfg.strategy_rules,
          s1CapitalUsd: s1EffectiveCap,
          s2CapitalUsd: s2EffectiveCap,
          product: spec,
          s1Enabled: cfg.s1_enabled,
          s2Enabled: cfg.s2_enabled,
          lastSlExitBarTs: this.lastSlBarTsS1.get(asset) ?? null,
        });
        const activeExecBlocker = this.lastExecutionBlockerByAsset.get(asset);
        const modeKillBlocked =
          cfg.mode === "paper"
            ? Boolean(paperKillSwitch?.blocked)
            : snapOverview.entriesBlockedAllSystems;
        const modeKillReason =
          cfg.mode === "paper"
            ? paperKillSwitch?.reason || `Bloqueo Supervisor PAPER: ${paperKillSwitch?.code || ""}`
            : snapOverview.activeBlockReason || `Bloqueo Supervisor: ${snapOverview.activeBlockCode}`;
        if (modeKillBlocked) {
          this.latestPrimaryBlocker.set(asset, modeKillReason);
        } else if (activeExecBlocker && activeExecBlocker.expiresAtMs > nowSec * 1000) {
          this.latestPrimaryBlocker.set(asset, activeExecBlocker.message);
        } else {
          this.latestPrimaryBlocker.set(asset, liveGates.primaryBlocker);
        }

        // Hourly funding accrual on open positions + cached rate for Funding Crowding / GLFT Skew overlay
        const currentHourSec = Math.floor(nowSec / 3600) * 3600;
        const cachedFunding = this.latestFundingRateByAsset.get(asset);
        const needFundingForOverlay =
          activeRules.quantOverlays.fundingGuardEnabled &&
          (!cachedFunding || nowSec * 1000 - cachedFunding.updatedAtMs > 30 * 60_000);
        if (this.lastFundingHourSec.get(asset) !== currentHourSec || needFundingForOverlay) {
          this.lastFundingHourSec.set(asset, currentHourSec);
          const openForAsset = getCoinbaseOpenPositions(this.userId, cfg.mode).find(
            (p) => p.asset === asset
          );
          if (
            needFundingForOverlay ||
            (openForAsset && Date.parse(openForAsset.opened_at) < currentHourSec * 1000)
          ) {
            const fSnap = await client.getCurrentFundingRate(spec.productId);
            this.latestFundingRateByAsset.set(asset, {
              rate: fSnap.hourlyFundingRate,
              updatedAtMs: nowSec * 1000,
            });
            if (openForAsset && Date.parse(openForAsset.opened_at) < currentHourSec * 1000) {
              const notional = openForAsset.contracts * spec.contractSize * bookSummary.midPrice;
              const costDelta =
                notional * fSnap.hourlyFundingRate * (openForAsset.side === "LONG" ? 1 : -1);
              saveCoinbasePosition({
                ...openForAsset,
                accrued_funding_cost_usd: Number(
                  (openForAsset.accrued_funding_cost_usd + costDelta).toFixed(4)
                ),
              });
            }
          }
        }
        const observedHourlyFundingRate = this.latestFundingRateByAsset.get(asset)?.rate ?? 0;

        // Execute pending Paper S1 signal on next open (prefer Maker post_only with timeout & no chasing)
        const pendingS1 = this.pendingPaperS1NextOpen.get(asset);
        if (cfg.mode === "paper" && pendingS1 && lastBar.ts >= pendingS1.signalBarTs) {
          this.pendingPaperS1NextOpen.delete(asset);
          if (!isCoinbaseS1AssetEnabled(cfg, asset)) {
            continue;
          }
          const pendingS1Cap =
            pendingS1.s1CapitalUsd !== undefined && Number.isFinite(pendingS1.s1CapitalUsd)
              ? pendingS1.s1CapitalUsd
              : s1EffectiveCap;
          if (activeRules.s1Config.preferMakerPostOnly !== false) {
            const limitPx =
              pendingS1.side === "LONG"
                ? roundPriceDownToTick(bookSummary.bestBid, spec.priceIncrement)
                : roundPriceUpToTick(bookSummary.bestAsk, spec.priceIncrement);
            const sizingPreview = sizeBreakoutPosition({
              side: pendingS1.side,
              entryPrice: limitPx,
              atrPrice: pendingS1.atr15m,
              s1CapitalUsd: pendingS1Cap,
              product: spec,
              config: activeRules.s1Config,
            });
            if (sizingPreview.ok && sizingPreview.notionalUsd <= cfg.max_order_notional_usd) {
              const timeoutSec = Math.max(30, Number(activeRules.s1Config.makerTimeoutSec || 180));
              const coid = buildScopedCoinbaseClientOrderId("S1", this.userId, asset, "mkr");
              this.pendingPaperS1MakerOrders.set(asset, {
                clientOrderId: coid,
                asset,
                productId: spec.productId,
                side: pendingS1.side,
                orderSide: pendingS1.side === "LONG" ? "BUY" : "SELL",
                contracts: sizingPreview.contracts,
                limitPrice: limitPx,
                atr15m: pendingS1.atr15m,
                s1CapitalUsd: pendingS1Cap,
                createdAtMs: nowSec * 1000,
                expiresAtMs: nowSec * 1000 + timeoutSec * 1000,
              });
              logEvent(
                "INFO",
                `[PAPER] S1 Orden Maker post_only armada ${pendingS1.side} ${sizingPreview.contracts}x ${spec.productId} @ $${limitPx} (timeout ${timeoutSec}s, riesgo $${sizingPreview.actualRiskUsd.toFixed(2)} / obj $${sizingPreview.targetRiskUsd.toFixed(2)})`,
                this.userId
              );
            } else {
              const skipDetail = !sizingPreview.ok
                ? `${sizingPreview.reason} (riesgo 1ct $${sizingPreview.actualRiskUsd.toFixed(2)} > obj $${sizingPreview.targetRiskUsd.toFixed(2)}, cap S1 $${pendingS1Cap.toFixed(2)})`
                : `notional $${sizingPreview.notionalUsd.toFixed(2)} > max $${cfg.max_order_notional_usd}`;
              this.latestPrimaryBlocker.set(asset, `S1 omitido (1ct CFM): ${skipDetail}`);
              this.lastExecutionBlockerByAsset.set(asset, {
                message: `S1 omitido (1ct CFM): ${skipDetail}`,
                expiresAtMs: nowSec * 1000 + 15 * 60_000,
              });
              logEvent(
                "INFO",
                `[PAPER] S1 ${asset} (${spec.productId}) omitido por paridad CFM: ${skipDetail}`,
                this.userId
              );
            }
          } else {
            await this.tryOpenPositionS1({
              mode: "paper",
              asset,
              spec,
              side: pendingS1.side,
              execPrice: bookSummary.midPrice,
              atr15m: pendingS1.atr15m,
              s1CapitalUsd: pendingS1Cap,
              book: bookSummary,
              client,
              nowSec,
              entryLiquidity: "taker",
            });
          }
        }

        // Manage open position on `asset` (if any)
        const activePos = getCoinbaseOpenPositions(this.userId, cfg.mode).find(
          (p) => p.asset === asset
        );

        if (activePos) {
          if (activePos.owner === "S1" && isNew15mBar) {
            // Verify exclusive ownership and ensure bar closed strictly AFTER position opened
            const posOpenedSec = Math.floor(Date.parse(activePos.opened_at) / 1000);
            if (
              portfolioRiskSupervisor.canExecuteSystemStopOrClose(this.userId, asset, "S1").allowed &&
              (!Number.isFinite(posOpenedSec) || lastBar.ts + 900 > posOpenedSec)
            ) {
              const step = evaluateBreakoutOpenPositionStep({
                position: {
                  asset,
                  productId: spec.productId,
                  side: activePos.side,
                  entryPrice: activePos.avg_entry_price,
                  entryTs: Number.isFinite(posOpenedSec) ? posOpenedSec : 0,
                  initialContracts: activePos.contracts,
                  remainingContracts: activePos.contracts,
                  initialStopPrice: activePos.initial_stop_price,
                  activeStopPrice: activePos.active_stop_price,
                  initialRPrice: activePos.initial_r_price,
                  partialTaken: activePos.partial_taken,
                  beArmed: activePos.be_armed,
                  trailingArmed: activePos.trailing_armed,
                  highestPriceSinceEntry: activePos.highest_since_entry,
                  lowestPriceSinceEntry: activePos.lowest_since_entry,
                  entryFeeRemainingUsd: activePos.entry_fees_paid_usd,
                  accruedFundingCostUsd: activePos.accrued_funding_cost_usd,
                },
                bar: lastBar,
                atr15m: regimeDec.metrics?.atr15m ?? activePos.initial_r_price,
                regimeDecision: regimeDec,
                product: spec,
                config: activeRules.s1Config,
              });

              if (step.action === "FULL_EXIT" && step.exitPrice !== null) {
                await this.closePositionInternal(activePos, step.exitPrice, step.exitReason || "S1_EXIT", "taker", client);
                if (step.triggersSlCooldown) {
                  this.lastSlBarTsS1.set(asset, lastBar.ts);
                }
              } else {
                if (step.action === "PARTIAL_EXIT" && step.exitContracts > 0 && step.exitPrice !== null) {
                  const closedFrac = activePos.contracts > 0 ? step.exitContracts / activePos.contracts : 0;
                  const partUnits = step.exitContracts * spec.contractSize;
                  const partExitNotional = partUnits * step.exitPrice;
                  const partExitFee = computeCoinbaseOrderFeeUsd(partExitNotional, step.exitContracts, "maker");
                  const partEntryFee = activePos.entry_fees_paid_usd * closedFrac;
                  const partFunding = activePos.accrued_funding_cost_usd * closedFrac;
                  const partGross =
                    (activePos.side === "LONG"
                      ? step.exitPrice - activePos.avg_entry_price
                      : activePos.avg_entry_price - step.exitPrice) * partUnits;
                  const partNet = Number((partGross - (partEntryFee + partExitFee) - partFunding).toFixed(2));
                  const partRisk = activePos.initial_risk_usd * closedFrac;
                  const partClosedIso = new Date().toISOString();
                  const partDurSec = Number.isFinite(posOpenedSec)
                    ? Math.max(0, Math.round((Date.parse(partClosedIso) - posOpenedSec * 1000) / 1000))
                    : 0;
                  this.pendingTradesBuffer.push({
                    user_id: this.userId,
                    created_at: partClosedIso,
                    opened_at: activePos.opened_at,
                    closed_at: partClosedIso,
                    duration_sec: partDurSec,
                    mode: activePos.mode,
                    system: activePos.owner,
                    asset: activePos.asset,
                    product_id: activePos.product_id,
                    side: activePos.side,
                    contracts: step.exitContracts,
                    entry_price: activePos.avg_entry_price,
                    exit_price: step.exitPrice,
                    notional_usd: Number(partExitNotional.toFixed(2)),
                    gross_pnl_usd: Number(partGross.toFixed(2)),
                    fee_usd: Number((partEntryFee + partExitFee).toFixed(2)),
                    funding_usd: Number(partFunding.toFixed(2)),
                    pnl_usd: partNet,
                    realized_r: partRisk > 0 ? Number((partNet / partRisk).toFixed(4)) : 0,
                    mfe_r: step.mfeR,
                    mae_r: step.maeR,
                    exit_reason: step.exitReason || "PARTIAL_TP_1_5R",
                    client_order_id: buildScopedCoinbaseClientOrderId("S1", this.userId, asset, "part"),
                  });
                  this.flushBatchedPersistence();
                }
                saveCoinbasePosition({
                  ...activePos,
                  contracts: step.updatedPosition.remainingContracts,
                  active_stop_price: step.updatedPosition.activeStopPrice,
                  partial_taken: step.updatedPosition.partialTaken,
                  be_armed: step.updatedPosition.beArmed,
                  trailing_armed: step.updatedPosition.trailingArmed,
                  highest_since_entry: step.updatedPosition.highestPriceSinceEntry,
                  lowest_since_entry: step.updatedPosition.lowestPriceSinceEntry,
                  entry_fees_paid_usd: step.updatedPosition.entryFeeRemainingUsd,
                });
              }
            }
          } else if (activePos.owner === "S2" && isNew15mBar) {
            if (portfolioRiskSupervisor.canExecuteSystemStopOrClose(this.userId, asset, "S2").allowed) {
              const step2 = evaluateRangeMakerOpenPositionStep({
                position: {
                  asset,
                  productId: spec.productId,
                  side: activePos.side,
                  avgEntryPrice: activePos.avg_entry_price,
                  entryTs: Math.floor(Date.parse(activePos.opened_at) / 1000),
                  contracts: activePos.contracts,
                  filledLayers: activePos.filled_layers,
                  tpLimitPrice: activePos.tp_limit_price ?? activePos.avg_entry_price,
                  activeHardStopPrice: activePos.active_stop_price,
                  barsHeld15m: activePos.bars_held_15m,
                  entryFeesPaidUsd: activePos.entry_fees_paid_usd,
                  accruedFundingCostUsd: activePos.accrued_funding_cost_usd,
                },
                bar: lastBar,
                regimeDecision: regimeDec,
                product: spec,
                config: activeRules.s2Config,
              });
              if (step2.cancelPendingEntries) {
                this.restingPaperS2Orders.delete(asset);
              }
              if (step2.action === "FULL_EXIT" && step2.exitPrice !== null) {
                await this.closePositionInternal(
                  activePos,
                  step2.exitPrice,
                  step2.exitReason || "S2_EXIT",
                  step2.exitOrderType === "MAKER_LIMIT" ? "maker" : "taker",
                  client
                );
              } else {
                saveCoinbasePosition({
                  ...activePos,
                  bars_held_15m: step2.updatedPosition.barsHeld15m,
                  active_stop_price: step2.updatedPosition.activeHardStopPrice,
                });
              }
            }
          }
          continue;
        }

        // Flat on `asset`: evaluate new S1 / S2 signals on closed 15m bar
        if (!isNew15mBar) continue;

        if (
          regimeDec.regime !== "RANGE_CALM" ||
          !evaluateCryptoLiquiditySession(latestClosed15mEndSec, activeRules.sessionFilter).allowed
        ) {
          this.restingPaperS2Orders.delete(asset);
        }

        if (cfg.s1_enabled && isCoinbaseS1AssetEnabled(cfg, asset) && regimeDec.s1Allowed) {
          const s1Overlay = regimeDec.s1Direction
            ? composeCoinbaseQuantOverlays({
                side: regimeDec.s1Direction,
                candles15m: c15.candles,
                hourlyFundingRate: observedHourlyFundingRate,
                consolidatedTodayPnlUsd: overlayTodayPnlUsd,
                dailyLossLimitUsd: snapOverview.budget.dailyLossLimitUsd,
                consolidatedWeekPnlUsd: overlayWeekPnlUsd,
                weeklyLossLimitUsd: snapOverview.budget.weeklyLossLimitUsd,
                config: activeRules.quantOverlays,
              })
            : null;
          if (s1Overlay?.blocked) {
            this.latestPrimaryBlocker.set(asset, s1Overlay.summary);
          } else {
            const s1OverlayCap = s1EffectiveCap * (s1Overlay?.effectiveCapitalScale ?? 1.0);
            const sig = evaluateBreakoutEntryAtBarClose({
              candles15m: c15.candles,
              regimeDecision: regimeDec,
              spreadBps: bookSummary.spreadBps,
              s1CapitalUsd: s1OverlayCap,
              product: spec,
              lastSlExitBarTs: this.lastSlBarTsS1.get(asset) ?? null,
              config: activeRules.s1Config,
            });
            if (sig.action === "SKIP" && sig.reason.startsWith("sizing_rejected:")) {
              const riskDetail = sig.sizing
                ? ` (riesgo 1ct $${sig.sizing.actualRiskUsd.toFixed(2)} vs obj $${sig.sizing.targetRiskUsd.toFixed(2)}, cap S1 $${s1OverlayCap.toFixed(2)})`
                : "";
              this.latestPrimaryBlocker.set(asset, `S1 omitido (1ct CFM): ${sig.reason}${riskDetail}`);
              logEvent(
                "INFO",
                `[${cfg.mode.toUpperCase()}] S1 ${asset} (${spec.productId}) omitido por paridad CFM: ${sig.reason}${riskDetail}`,
                this.userId
              );
            }
            if (sig.action === "ENTER" && sig.side && sig.diagnostics) {
              if (cfg.mode === "paper") {
                this.pendingPaperS1NextOpen.set(asset, {
                  side: sig.side,
                  signalBarTs: sig.signalBarTs,
                  atr15m: sig.diagnostics.atr15m,
                  s1CapitalUsd: s1OverlayCap,
                });
              } else {
                const useMaker = activeRules.s1Config.preferMakerPostOnly !== false;
                await this.tryOpenPositionS1({
                  mode: "live",
                  asset,
                  spec,
                  side: sig.side,
                  execPrice: useMaker
                    ? sig.side === "LONG"
                      ? roundPriceDownToTick(bookSummary.bestBid, spec.priceIncrement)
                      : roundPriceUpToTick(bookSummary.bestAsk, spec.priceIncrement)
                    : sig.side === "LONG"
                      ? bookSummary.bestAsk
                      : bookSummary.bestBid,
                  atr15m: sig.diagnostics.atr15m,
                  s1CapitalUsd: s1OverlayCap,
                  book: bookSummary,
                  client,
                  nowSec,
                  entryLiquidity: useMaker ? "maker" : "taker",
                });
              }
              continue;
            }
          }
        }

        if (cfg.s2_enabled && regimeDec.s2Allowed) {
          const q2 = evaluateRangeMakerQuotes({
            candles15m: c15.candles,
            regimeDecision: regimeDec,
            bestBid: bookSummary.bestBid,
            bestAsk: bookSummary.bestAsk,
            s2CapitalUsd: s2EffectiveCap,
            product: spec,
            config: {
              ...activeRules.s2Config,
              allowShort: cfg.s2_allow_short,
            },
          });
          if (q2.cancelPendingEntries) {
            this.restingPaperS2Orders.delete(asset);
          } else if (!q2.armed && q2.reason.includes("risk_cap")) {
            this.latestPrimaryBlocker.set(
              asset,
              `S2 omitido (1ct CFM): ${q2.reason} (cap S2 $${s2EffectiveCap.toFixed(2)})`
            );
            logEvent(
              "INFO",
              `[${cfg.mode.toUpperCase()}] S2 ${asset} (${spec.productId}) omitido por paridad CFM: ${q2.reason} (cap S2 $${s2EffectiveCap.toFixed(2)}, riesgo máx ${(activeRules.s2Config.maxTotalRiskPct * 100).toFixed(2)}%, lev máx ${activeRules.s2Config.maxEffectiveLeverage}x)`,
              this.userId
            );
          } else if (q2.armed && q2.layers.length > 0 && q2.side) {
            const s2Overlay = composeCoinbaseQuantOverlays({
              side: q2.side,
              candles15m: c15.candles,
              hourlyFundingRate: observedHourlyFundingRate,
              consolidatedTodayPnlUsd: overlayTodayPnlUsd,
              dailyLossLimitUsd: snapOverview.budget.dailyLossLimitUsd,
              consolidatedWeekPnlUsd: overlayWeekPnlUsd,
              weeklyLossLimitUsd: snapOverview.budget.weeklyLossLimitUsd,
              config: activeRules.quantOverlays,
            });
            if (s2Overlay.blocked) {
              this.latestPrimaryBlocker.set(asset, s2Overlay.summary);
              this.restingPaperS2Orders.delete(asset);
            } else {
              let layersToArm = q2.layers;
              if (s2Overlay.effectiveCapitalScale < 0.999) {
                const scaledQ2 = evaluateRangeMakerQuotes({
                  candles15m: c15.candles,
                  regimeDecision: regimeDec,
                  bestBid: bookSummary.bestBid,
                  bestAsk: bookSummary.bestAsk,
                  s2CapitalUsd: s2EffectiveCap * s2Overlay.effectiveCapitalScale,
                  product: spec,
                  config: {
                    ...activeRules.s2Config,
                    allowShort: cfg.s2_allow_short,
                  },
                });
                layersToArm = scaledQ2.armed ? scaledQ2.layers : [];
                if (layersToArm.length === 0) {
                  this.latestPrimaryBlocker.set(
                    asset,
                    `S2 omitido tras overlay (${s2Overlay.effectiveCapitalScale.toFixed(2)}x): 1ct CFM excede riesgo/apalancamiento`
                  );
                  logEvent(
                    "INFO",
                    `[${cfg.mode.toUpperCase()}] S2 ${asset} (${spec.productId}) omitido tras overlay defensivo (${s2Overlay.summary}): 1ct excede riesgo permitido.`,
                    this.userId
                  );
                }
              }
              if (layersToArm.length > 0 && s2Overlay.s2QuoteSkewTicks !== 0) {
                layersToArm = layersToArm
                  .map((layer) => {
                    const skewedDesired =
                      layer.limitPrice + s2Overlay.s2QuoteSkewTicks * spec.priceIncrement;
                    const reQuote = resolvePostOnlyLimitPrice({
                      desiredPrice: skewedDesired,
                      orderSide: layer.orderSide,
                      bestBid: bookSummary.bestBid,
                      bestAsk: bookSummary.bestAsk,
                      priceIncrement: spec.priceIncrement,
                      maxRetries: 2,
                    });
                    return reQuote.accepted ? { ...layer, limitPrice: reQuote.limitPrice } : null;
                  })
                  .filter((l): l is S2LayerOrderPlan => l !== null);
              }
              if (layersToArm.length > 0) {
                await this.armS2MakerLayers(cfg.mode, asset, spec, layersToArm, bookSummary, client);
              }
            }
          }
        }
      }

      // Queue batched equity snapshot
      const postTel = this.buildLiveSupervisorTelemetry(nowSec * 1000);
      const postSnap = portfolioRiskSupervisor.evaluatePortfolio(this.userId, postTel);
      const realizedTotal =
        getCoinbaseRealizedPnlSince(this.userId, cfg.mode, 0, "S1") +
        getCoinbaseRealizedPnlSince(this.userId, cfg.mode, 0, "S2");
      const unrealizedTotal = postTel.coinbasePositions.reduce(
        (acc, p) => acc + p.unrealizedPnlUsd,
        0
      );

      this.pendingEquityBuffer.push({
        ts_iso: new Date(nowSec * 1000).toISOString(),
        mode: cfg.mode,
        equity_usd: Number((effCap.cryptoCapitalUsd + realizedTotal + unrealizedTotal).toFixed(2)),
        realized_pnl_usd: Number(realizedTotal.toFixed(2)),
        unrealized_pnl_usd: Number(unrealizedTotal.toFixed(2)),
      });

      this.lastCycleAtIso = new Date(nowSec * 1000).toISOString();
      this.lastError = null;
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      this.lastError = errMsg;
      const nowErrMs = Date.now();
      if (
        this.lastCycleErrorLog.message !== errMsg ||
        nowErrMs - this.lastCycleErrorLog.loggedAtMs >= 5 * 60_000
      ) {
        this.lastCycleErrorLog = { message: errMsg, loggedAtMs: nowErrMs };
        logEvent(
          "WARN",
          `[COINBASE] Error en ciclo del motor (${getCoinbaseConfig(this.userId).mode.toUpperCase()}): ${errMsg.slice(0, 180)}`,
          this.userId
        );
      }
    } finally {
      this.cycleInFlight = false;
    }
  }

  private async tryOpenPositionS1(params: {
    mode: "paper" | "live";
    asset: CryptoAssetSymbol;
    spec: CfmProductSpec;
    side: PositionDirection;
    execPrice: number;
    atr15m: number;
    s1CapitalUsd: number;
    book: CoinbaseL2BookSummary;
    client: CoinbaseClient;
    nowSec: number;
    entryLiquidity?: "maker" | "taker";
  }): Promise<boolean> {
    const cfg = getCoinbaseConfig(this.userId);
    const { mode, asset, spec, side, execPrice, atr15m, s1CapitalUsd, book, client, nowSec } = params;
    const liquidity: "maker" | "taker" = params.entryLiquidity === "maker" ? "maker" : "taker";

    if (!isCoinbaseS1AssetEnabled(cfg, asset)) return false;

    // Price vs Mark/Mid sanity band check
    const devBps = (Math.abs(execPrice - book.midPrice) / book.midPrice) * 10_000;
    if (devBps > cfg.mark_price_sanity_band_bps) {
      const msg = `S1 bloqueado por banda de precio (${devBps.toFixed(1)} bps > ${cfg.mark_price_sanity_band_bps} bps)`;
      this.latestPrimaryBlocker.set(asset, msg);
      this.lastExecutionBlockerByAsset.set(asset, { message: msg, expiresAtMs: nowSec * 1000 + 15 * 60_000 });
      logEvent("WARN", `[${mode.toUpperCase()}] ${asset} (${spec.productId}) ${msg}`, this.userId);
      return false;
    }
    if (!this.checkOrderRateLimit(nowSec * 1000)) {
      const msg = `S1 bloqueado por rate-limit de órdenes (${cfg.max_orders_per_minute}/min)`;
      this.latestPrimaryBlocker.set(asset, msg);
      this.lastExecutionBlockerByAsset.set(asset, { message: msg, expiresAtMs: nowSec * 1000 + 2 * 60_000 });
      logEvent("WARN", `[${mode.toUpperCase()}] ${asset} (${spec.productId}) ${msg}`, this.userId);
      return false;
    }

    const activeRules = buildStrategyConfigsFromRules(cfg.strategy_rules);
    const sizing = sizeBreakoutPosition({
      side,
      entryPrice: execPrice,
      atrPrice: atr15m,
      s1CapitalUsd,
      product: spec,
      config: activeRules.s1Config,
    });
    if (!sizing.ok || sizing.notionalUsd > cfg.max_order_notional_usd) {
      const skipMsg = !sizing.ok
        ? `${sizing.reason} (1ct riesgo $${sizing.actualRiskUsd.toFixed(2)} vs obj $${sizing.targetRiskUsd.toFixed(2)}, cap S1 $${s1CapitalUsd.toFixed(2)})`
        : `notional $${sizing.notionalUsd.toFixed(2)} > max $${cfg.max_order_notional_usd}`;
      this.latestPrimaryBlocker.set(asset, `S1 omitido (1ct CFM): ${skipMsg}`);
      this.lastExecutionBlockerByAsset.set(asset, {
        message: `S1 omitido (1ct CFM): ${skipMsg}`,
        expiresAtMs: nowSec * 1000 + 15 * 60_000,
      });
      logEvent(
        "INFO",
        `[${mode.toUpperCase()}] S1 ${asset} (${spec.productId}) omitido por paridad CFM: ${skipMsg}`,
        this.userId
      );
      return false;
    }

    const clientOrderId = buildScopedCoinbaseClientOrderId("S1", this.userId, asset, "open");
    const supCheck = portfolioRiskSupervisor.canOpenCoinbaseEntry({
      userId: this.userId,
      system: "S1",
      asset,
      side,
      contracts: sizing.contracts,
      mode,
      notionalUsd: sizing.notionalUsd,
      requiredMarginUsd: sizing.requiredMarginUsd,
      clientOrderId,
      telemetry: this.buildLiveSupervisorTelemetry(nowSec * 1000),
    });
    if (!supCheck.allowed) {
      const blockReason = supCheck.reason || supCheck.code;
      const msg = `S1 bloqueado por Supervisor (${supCheck.code}): ${blockReason}`;
      this.latestPrimaryBlocker.set(asset, msg);
      this.lastExecutionBlockerByAsset.set(asset, {
        message: msg,
        expiresAtMs: nowSec * 1000 + 15 * 60_000,
      });
      logEvent(
        "WARN",
        `[${mode.toUpperCase()}] S1 ${asset} (${spec.productId}) ${side} ${sizing.contracts}x bloqueado por Supervisor [${supCheck.code}]: ${blockReason}`,
        this.userId
      );
      return false;
    }

    let stopOrderId: string | null = null;
    if (mode === "live") {
      const bal = await client.getCfmBalanceSummary();
      if (bal.availableMarginUsd < sizing.requiredMarginUsd) {
        logEvent("WARN", `Margen CFM insuficiente en ${asset} ($${bal.availableMarginUsd.toFixed(2)} < $${sizing.requiredMarginUsd.toFixed(2)}).`, this.userId);
        return false;
      }
      const ordSide = side === "LONG" ? "BUY" : "SELL";
      const entryRes =
        liquidity === "maker"
          ? await client.placePostOnlyLimitOrder({
              clientOrderId,
              product: spec,
              side: ordSide,
              contracts: sizing.contracts,
              limitPrice: execPrice,
              leverage: 2,
            })
          : await client.placeMarketIocOrder({
              clientOrderId,
              product: spec,
              side: ordSide,
              contracts: sizing.contracts,
              leverage: 2,
            });
      if (!entryRes.success) return false;
      this.recordOrderSentTimestamp(nowSec * 1000);

      // Immediate Exchange Stop-Limit protection from second 0!
      const stopCoid = buildScopedCoinbaseClientOrderId("S1", this.userId, asset, "sl");
      const stopRes = await client.placeProtectiveStopLimitOrder({
        clientOrderId: stopCoid,
        product: spec,
        side: side === "LONG" ? "SELL" : "BUY",
        contracts: sizing.contracts,
        stopPrice: sizing.initialStopPrice,
      });
      stopOrderId = stopRes.orderId;
      this.recordOrderSentTimestamp(nowSec * 1000);
    }

    const entryPx =
      mode === "paper"
        ? liquidity === "maker"
          ? execPrice
          : side === "LONG"
            ? roundPriceUpToTick(book.bestAsk, spec.priceIncrement)
            : roundPriceDownToTick(book.bestBid, spec.priceIncrement)
        : execPrice;
    const entryFee = computeCoinbaseOrderFeeUsd(
      sizing.contracts * spec.contractSize * entryPx,
      sizing.contracts,
      liquidity
    );

    portfolioRiskSupervisor.claimSymbolOwnership(this.userId, asset, "S1", clientOrderId, nowSec * 1000);
    saveCoinbasePosition({
      user_id: this.userId,
      mode,
      asset,
      product_id: spec.productId,
      owner: "S1",
      side,
      contracts: sizing.contracts,
      avg_entry_price: entryPx,
      initial_stop_price: sizing.initialStopPrice,
      active_stop_price: sizing.initialStopPrice,
      tp_limit_price: sizing.maxProfitTpPrice,
      initial_r_price: sizing.initialRPrice,
      initial_risk_usd: sizing.actualRiskUsd,
      partial_taken: false,
      be_armed: false,
      trailing_armed: false,
      highest_since_entry: entryPx,
      lowest_since_entry: entryPx,
      bars_held_15m: 0,
      filled_layers: 1,
      entry_fees_paid_usd: entryFee,
      accrued_funding_cost_usd: 0,
      exchange_stop_order_id: stopOrderId,
      exchange_tp_order_id: null,
      opened_at: new Date(nowSec * 1000).toISOString(),
      updated_at: new Date(nowSec * 1000).toISOString(),
    });

    logEvent(
      "TRADE",
      `[${mode.toUpperCase()}] S1 Entrada ${side} ${sizing.contracts}x ${spec.productId} @ $${entryPx} | SL $${sizing.initialStopPrice}`,
      this.userId
    );
    return true;
  }

  private async armS2MakerLayers(
    mode: "paper" | "live",
    asset: CryptoAssetSymbol,
    spec: CfmProductSpec,
    layers: S2LayerOrderPlan[],
    book: CoinbaseL2BookSummary,
    client: CoinbaseClient
  ): Promise<void> {
    const cfg = getCoinbaseConfig(this.userId);
    const paperOrders: RestingPaperMakerOrder[] = [];

    for (const layer of layers) {
      if (layer.notionalUsd > cfg.max_order_notional_usd) continue;
      const devBps = (Math.abs(layer.limitPrice - book.midPrice) / book.midPrice) * 10_000;
      if (devBps > cfg.mark_price_sanity_band_bps) continue;
      if (!this.checkOrderRateLimit()) break;

      const coid = buildScopedCoinbaseClientOrderId("S2", this.userId, asset, `l${layer.layerIndex}`);
      const reqMargin = computeRequiredMarginUsd(layer.notionalUsd, layer.side, spec, 1.5, true);
      const supCheck = portfolioRiskSupervisor.canOpenCoinbaseEntry({
        userId: this.userId,
        system: "S2",
        asset,
        side: layer.side,
        contracts: layer.contracts,
        mode,
        notionalUsd: layer.notionalUsd,
        requiredMarginUsd: reqMargin,
        clientOrderId: coid,
        telemetry: this.buildLiveSupervisorTelemetry(),
      });
      if (!supCheck.allowed) {
        const blockReason = supCheck.reason || supCheck.code;
        const msg = `S2 bloqueado por Supervisor (${supCheck.code}): ${blockReason}`;
        this.latestPrimaryBlocker.set(asset, msg);
        this.lastExecutionBlockerByAsset.set(asset, {
          message: msg,
          expiresAtMs: Date.now() + 15 * 60_000,
        });
        logEvent(
          "WARN",
          `[${mode.toUpperCase()}] S2 ${asset} (${spec.productId}) capa ${layer.layerIndex} bloqueada por Supervisor [${supCheck.code}]: ${blockReason}`,
          this.userId
        );
        continue;
      }

      if (mode === "paper") {
        paperOrders.push({
          clientOrderId: coid,
          asset,
          productId: spec.productId,
          system: "S2",
          side: layer.side,
          orderSide: layer.orderSide,
          contracts: layer.contracts,
          limitPrice: layer.limitPrice,
          tpLimitPrice: layer.tpLimitPrice,
          hardStopPrice: layer.hardStopPrice,
          initialRiskUsd: layer.actualRiskUsd,
          createdAtMs: Date.now(),
        });
      } else {
        const res = await client.placePostOnlyLimitOrder({
          clientOrderId: coid,
          product: spec,
          side: layer.orderSide,
          contracts: layer.contracts,
          limitPrice: layer.limitPrice,
          leverage: 2,
        });
        if (res.success) {
          this.recordOrderSentTimestamp();
          portfolioRiskSupervisor.claimSymbolOwnership(this.userId, asset, "S2", coid);
        }
      }
    }

    if (mode === "paper" && paperOrders.length > 0) {
      this.restingPaperS2Orders.set(asset, paperOrders);
    }
  }

  private async closePositionInternal(
    pos: CoinbasePersistedPosition,
    exitPrice: number,
    exitReason: string,
    liquidity: "maker" | "taker",
    client: CoinbaseClient
  ): Promise<void> {
    const spec = this.productSpecs[pos.asset] || DEFAULT_CFM_PRODUCT_SPECS[pos.asset];
    const coid = buildScopedCoinbaseClientOrderId(pos.owner, this.userId, pos.asset, "close");

    if (pos.mode === "live") {
      if (pos.exchange_stop_order_id) {
        await client.cancelOrdersBatch([pos.exchange_stop_order_id]).catch(() => {});
      }
      await client.placeMarketIocOrder({
        clientOrderId: coid,
        product: spec,
        side: pos.side === "LONG" ? "SELL" : "BUY",
        contracts: pos.contracts,
        leverage: 2,
      });
      this.recordOrderSentTimestamp();
    }

    const units = pos.contracts * spec.contractSize;
    const exitNotional = units * exitPrice;
    const exitFee = computeCoinbaseOrderFeeUsd(exitNotional, pos.contracts, liquidity);
    const grossPnl =
      (pos.side === "LONG" ? exitPrice - pos.avg_entry_price : pos.avg_entry_price - exitPrice) * units;
    const totalFees = pos.entry_fees_paid_usd + exitFee;
    const netPnl = Number((grossPnl - totalFees - pos.accrued_funding_cost_usd).toFixed(2));
    const realizedR = pos.initial_risk_usd > 0 ? Number((netPnl / pos.initial_risk_usd).toFixed(4)) : 0;
    const { mfeR, maeR } = computeTradeExcursionsR({
      side: pos.side,
      entryPrice: pos.avg_entry_price,
      initialRPrice: pos.initial_r_price,
      highestSinceEntry: Math.max(pos.highest_since_entry, exitPrice),
      lowestSinceEntry: Math.min(pos.lowest_since_entry, exitPrice),
    });

    const closedAtIso = new Date().toISOString();
    const openedMs = Date.parse(pos.opened_at);
    const closedMs = Date.parse(closedAtIso);
    const durationSec =
      Number.isFinite(openedMs) && Number.isFinite(closedMs) && closedMs >= openedMs
        ? Math.round((closedMs - openedMs) / 1000)
        : 0;

    deleteCoinbasePosition(this.userId, pos.mode, pos.product_id);
    portfolioRiskSupervisor.releaseSymbolOwnership(this.userId, pos.asset, pos.owner, [coid], false);

    this.pendingTradesBuffer.push({
      user_id: this.userId,
      created_at: closedAtIso,
      opened_at: pos.opened_at,
      closed_at: closedAtIso,
      duration_sec: durationSec,
      mode: pos.mode,
      system: pos.owner,
      asset: pos.asset,
      product_id: pos.product_id,
      side: pos.side,
      contracts: pos.contracts,
      entry_price: pos.avg_entry_price,
      exit_price: exitPrice,
      notional_usd: Number(exitNotional.toFixed(2)),
      gross_pnl_usd: Number(grossPnl.toFixed(2)),
      fee_usd: Number(totalFees.toFixed(2)),
      funding_usd: Number(pos.accrued_funding_cost_usd.toFixed(2)),
      pnl_usd: netPnl,
      realized_r: realizedR,
      mfe_r: mfeR,
      mae_r: maeR,
      exit_reason: exitReason,
      client_order_id: coid,
    });
    this.flushBatchedPersistence();

    logEvent(
      "TRADE",
      `[${pos.mode.toUpperCase()}] ${pos.owner} Cierre ${pos.side} ${pos.contracts}x ${pos.product_id} @ $${exitPrice} (${exitReason}) | Bruto ${grossPnl >= 0 ? "+" : ""}$${grossPnl.toFixed(2)} | Fees $${totalFees.toFixed(2)} | Fund $${pos.accrued_funding_cost_usd.toFixed(2)} | Neto ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)} (${realizedR >= 0 ? "+" : ""}${realizedR.toFixed(2)}R) | MFE +${mfeR.toFixed(2)}R | MAE ${maeR.toFixed(2)}R`,
      this.userId
    );
  }

  async emergencyFlattenAll(options?: { closeKalshiPositions?: boolean }) {
    const cfg = getCoinbaseConfig(this.userId);
    this.restingPaperS2Orders.clear();
    this.pendingPaperS1NextOpen.clear();

    if (cfg.mode === "paper") {
      const openPaper = getCoinbaseOpenPositions(this.userId, "paper");
      const client = this.client || this.buildClient("paper");
      for (const p of openPaper) {
        const px = this.latestBooks.get(p.asset)?.summary.midPrice ?? p.avg_entry_price;
        await this.closePositionInternal(p, px, "EMERGENCY_KILL_SWITCH", "taker", client);
      }
      portfolioRiskSupervisor.setManualPauseAll(
        this.userId,
        true,
        "Kill Switch Manual: Posiciones Paper Coinbase cerradas"
      );
      this.stop("Kill Switch Manual activado");
      return {
        ok: true,
        manualPauseActivated: true,
        cancelledOrders: 0,
        closeOrdersSent: openPaper.length,
        remainingOpenContracts: 0,
        verifiedFlat: true,
        kalshiTouched: false,
      };
    }

    const client = this.client || this.buildClient("live");
    const res = await portfolioRiskSupervisor.emergencyCloseCoinbasePositions(
      this.userId,
      {
        cancelAllCoinbaseOrders: async () => {
          const openOrders = await client.listRecentOrders({ orderStatus: ["OPEN"], limit: 100 });
          if (openOrders.length === 0) return 0;
          const c = await client.cancelOrdersBatch(openOrders.map((o) => o.orderId));
          return c.cancelledIds.length;
        },
        getOpenCoinbasePositions: async () => {
          const r = await client.getCfmPositions();
          return r.map((p) => ({
            productId: p.productId,
            side: p.side,
            contracts: p.contracts,
          }));
        },
        closeCoinbasePositionMarketReduce: async ({ productId, side, contracts, clientOrderId }) => {
          const asset = ASSETS.find((a) => this.productSpecs[a].productId === productId) || "BTC";
          await client.placeMarketIocOrder({
            clientOrderId,
            product: this.productSpecs[asset],
            side: side === "LONG" ? "SELL" : "BUY",
            contracts,
            leverage: 2,
          });
          deleteCoinbasePosition(this.userId, "live", productId);
        },
      },
      options
    );
    this.stop("Kill Switch Manual LIVE ejecutado");
    return res;
  }

  getCachedMarketData(asset: CryptoAssetSymbol): {
    product: CfmProductSpec;
    candles15m: CryptoCandle[];
    candles1h: CryptoCandle[];
    book: CoinbaseL2BookSummary | null;
    regimeDecision: CryptoRegimeDecision | null;
    lastSlBarTsS1: number | null;
    updatedAtMs: number;
  } {
    const c15 = this.latestCandles15m.get(asset);
    const c1h = this.latestCandles1h.get(asset);
    const b = this.latestBooks.get(asset);
    return {
      product: this.productSpecs[asset] || DEFAULT_CFM_PRODUCT_SPECS[asset],
      candles15m: c15 ? c15.candles : [],
      candles1h: c1h ? c1h.candles : [],
      book: b ? b.summary : null,
      regimeDecision: this.latestRegimeDecision.get(asset) || null,
      lastSlBarTsS1: this.lastSlBarTsS1.get(asset) ?? null,
      updatedAtMs: Math.min(c15?.updatedAtMs || 0, c1h?.updatedAtMs || 0, b?.updatedAtMs || 0),
    };
  }

  getStatus(): CoinbaseUserBotStatus {
    const pubCfg = getCoinbaseConfigForClient(this.userId);
    const openPos = getCoinbaseOpenPositions(this.userId, pubCfg.mode);
    let restingCount = 0;
    for (const arr of this.restingPaperS2Orders.values()) restingCount += arr.length;

    const nowMs = Date.now();
    this.orderTimestampsWindowMs = this.orderTimestampsWindowMs.filter((t) => nowMs - t < 60_000);

    const regimesByAsset = {} as CoinbaseUserBotStatus["regimesByAsset"];
    for (const a of ASSETS) {
      const dec = this.latestRegimeDecision.get(a);
      const b = this.latestBooks.get(a);
      const stale = !b || nowMs - b.updatedAtMs > 45_000;
      regimesByAsset[a] = {
        regime: dec?.regime || "NEUTRAL",
        reason: dec?.reason || "sin_evaluar",
        s1Allowed: Boolean(dec?.s1Allowed),
        s2Allowed: Boolean(dec?.s2Allowed),
        lastPrice: b?.summary.midPrice || 0,
        spreadBps: b?.summary.spreadBps || 0,
        stale,
        primaryBlocker: this.latestPrimaryBlocker.get(a) || undefined,
      };
    }

    return {
      userId: this.userId,
      running: this.running,
      mode: pubCfg.mode,
      reconciliationHalted: this.reconciliationHalted,
      reconciliationMessage: this.reconciliationMessage,
      wsConnected: this.wsConnected,
      effectiveLiveSizeMultiplier: this.getEffectiveLiveSizeScale(nowMs),
      paperDaysCompleted: pubCfg.paper_days_completed,
      paperDaysCalendar: pubCfg.paper_days_calendar,
      paperDaysRunning: pubCfg.paper_days_running,
      minPaperDaysRequired: pubCfg.min_paper_days_before_live,
      regimesByAsset,
      openPositionsCount: openPos.length,
      restingPaperOrdersCount: restingCount,
      ordersSentLastMinute: this.orderTimestampsWindowMs.length,
      lastCycleAtIso: this.lastCycleAtIso,
      lastError: this.lastError,
    };
  }

  /**
   * Bounded memory hygiene for Render 512 MB / 380 MB RSS soft-limit protection.
   * Evicts stale candle caches, expired paper orders, old timestamps, and client mem caches.
   */
  pruneStaleState(nowMs = Date.now(), aggressive = false): number {
    let pruned = 0;
    const beforeTs = this.orderTimestampsWindowMs.length;
    this.orderTimestampsWindowMs = this.orderTimestampsWindowMs.filter((t) => nowMs - t < 60_000);
    pruned += Math.max(0, beforeTs - this.orderTimestampsWindowMs.length);

    for (const [asset, ord] of this.pendingPaperS1MakerOrders.entries()) {
      if (nowMs >= ord.expiresAtMs) {
        this.pendingPaperS1MakerOrders.delete(asset);
        pruned++;
      }
    }

    const maxCandleAgeMs = aggressive ? 5 * 60_000 : 30 * 60_000;
    for (const [asset, entry] of this.latestCandles15m.entries()) {
      if (aggressive || nowMs - entry.updatedAtMs > maxCandleAgeMs) {
        if (!this.running || nowMs - entry.updatedAtMs > maxCandleAgeMs) {
          this.latestCandles15m.delete(asset);
          pruned++;
        } else if (aggressive && entry.candles.length > 240) {
          entry.candles = entry.candles.slice(-240);
          pruned++;
        }
      }
    }
    for (const [asset, entry] of this.latestCandles1h.entries()) {
      if (aggressive || nowMs - entry.updatedAtMs > maxCandleAgeMs) {
        if (!this.running || nowMs - entry.updatedAtMs > maxCandleAgeMs) {
          this.latestCandles1h.delete(asset);
          pruned++;
        } else if (aggressive && entry.candles.length > 520) {
          entry.candles = entry.candles.slice(-520);
          pruned++;
        }
      }
    }
    for (const [asset, f] of this.latestFundingRateByAsset.entries()) {
      if (nowMs - f.updatedAtMs > 6 * 3600_000) {
        this.latestFundingRateByAsset.delete(asset);
        pruned++;
      }
    }
    if (this.pendingEquityBuffer.length > 200) {
      const drop = this.pendingEquityBuffer.length - 200;
      this.pendingEquityBuffer.splice(0, drop);
      pruned += drop;
    }
    if (this.pendingTradesBuffer.length > 200) {
      const drop = this.pendingTradesBuffer.length - 200;
      this.pendingTradesBuffer.splice(0, drop);
      pruned += drop;
    }
    if (this.wsStream) {
      pruned += this.wsStream.pruneBooks(aggressive ? 16 : 24);
    }
    if (this.client) {
      pruned += this.client.pruneMemCache(nowMs, aggressive);
    }
    return pruned;
  }
}

// ============================================================================
// SINGLETON MULTI-USER COINBASE BOT MANAGER
// ============================================================================

export class CoinbaseBotManager {
  private bots = new Map<number, CoinbaseUserBot>();

  constructor() {
    // Wire Kalshi's optional GlobalRiskGate factory once so all users' Kalshi bots share the Supervisor seamlessly!
    botManager.setGlobalRiskGateFactory((uid) => {
      this.getBot(uid); // Ensures telemetry provider is registered
      return portfolioRiskSupervisor.createKalshiRiskGate(uid);
    });
  }

  getBot(userId: number, deps?: CoinbaseUserBotInjectedDeps): CoinbaseUserBot {
    const uid = Math.trunc(userId);
    let b = this.bots.get(uid);
    if (!b) {
      b = new CoinbaseUserBot(uid, deps);
      this.bots.set(uid, b);
    }
    return b;
  }

  replaceBotForTest(userId: number, deps: CoinbaseUserBotInjectedDeps): CoinbaseUserBot {
    const uid = Math.trunc(userId);
    const old = this.bots.get(uid);
    if (old) old.stop("Test reset");
    const next = new CoinbaseUserBot(uid, deps);
    this.bots.set(uid, next);
    return next;
  }

  runningUserIds(): number[] {
    const out: number[] = [];
    for (const [uid, b] of this.bots.entries()) {
      if (b.getStatus().running) out.push(uid);
    }
    return out;
  }

  pruneAllBots(nowMs = Date.now(), aggressive = false): number {
    let pruned = 0;
    for (const b of this.bots.values()) {
      pruned += b.pruneStaleState(nowMs, aggressive);
    }
    return pruned;
  }

  /**
   * Restores Coinbase PAPER bots that were running prior to a server restart/crash (`auto_running === true`
   * and `!stopped_by_user`). Strict safety invariant: NEVER auto-starts `mode === "live"`.
   */
  async restorePaperBotsOnBoot(): Promise<{ restoredUserIds: number[]; skippedLiveUserIds: number[] }> {
    const restoredUserIds: number[] = [];
    const skippedLiveUserIds: number[] = [];
    const userIds = listCoinbaseConfigUserIds();
    for (const uid of userIds) {
      const cfg = getCoinbaseConfig(uid);
      if (!cfg.auto_running || cfg.stopped_by_user) continue;
      if (cfg.mode !== "paper") {
        skippedLiveUserIds.push(uid);
        logEvent(
          "WARN",
          "🛡️ Motor Coinbase LIVE no se auto-reanuda tras reinicio por seguridad; inicia manualmente desde el panel tras revisar estado.",
          uid
        );
        continue;
      }
      const user = getUserById(uid);
      if (user && !isSubscriptionActive(user)) continue;
      const bot = this.getBot(uid);
      if (bot.getStatus().running) continue;
      try {
        const res = await bot.start();
        if (res.ok) {
          restoredUserIds.push(uid);
          logEvent(
            "INFO",
            "♻️ Motor Coinbase (MODO PAPER) restaurado automáticamente tras reinicio del servidor.",
            uid
          );
        }
      } catch (err: any) {
        logEvent(
          "WARN",
          `⚠️ No se pudo auto-reanudar Coinbase PAPER tras reinicio: ${err?.message || String(err)}`,
          uid
        );
      }
    }
    return { restoredUserIds, skippedLiveUserIds };
  }

  shutdownAll(reason = "Apagado ordenado del servidor", opts?: { preserveAutoRunning?: boolean }): void {
    const preserve = opts?.preserveAutoRunning !== false;
    for (const b of this.bots.values()) {
      b.stop(reason, { preserveAutoRunning: preserve });
    }
  }

  resetForTest(): void {
    this.shutdownAll("Test cleanup", { preserveAutoRunning: false });
    this.bots.clear();
  }
}

export const coinbaseBotManager = new CoinbaseBotManager();

// Re-export read helpers for convenience in routes
export { getCoinbaseEquitySnapshots, getCoinbaseTrades, parseCoinbaseClientOrderIdOwner };
