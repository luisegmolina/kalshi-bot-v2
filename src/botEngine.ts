import {
  appendSyncedOrderFill,
  deduplicateTrades,
  deletePosition,
  findSyncedTradeByOrderId,
  getConfig,
  getLocalDateInfo,
  getMarketTradeCount,
  getOpenPositions,
  getTickerClosedPnl,
  getTodayRealizedPnl,
  getTodaySpend,
  getUserById,
  hasMatchingPrimaryTradeNearby,
  hasSettlementRecorded,
  hasTradeRefRecorded,
  isSubscriptionActive,
  isWithinTradingSchedule,
  listUsers,
  logEvent,
  recordTrade,
  saveConfig,
  savePosition,
  sendSystemPushAlert,
  type BotConfig,
  type OpenPosition,
} from "./database.js";
import { KalshiClient, formatKalshiErrorMessage } from "./kalshiClient.js";
import { analyzeMarket } from "./marketAnalyzer.js";
import { calcExitProtectionLevels } from "./presets.js";
import {
  detectActivePresetKey,
  extractAdaptivePresetPatch,
  getActiveProfileRiskMult,
  selectBestProfileForMarket,
  type AutoProfileSelectionResult,
} from "./autoProfileSelector.js";
import { buildExitSlippageSchedule, evaluateFreshEntryPrice } from "./executionOptimizer.js";
import {
  computeDynamicPositionSize,
  HARD_MAX_CONTRACTS_PER_ORDER,
  HARD_MAX_ORDER_USD,
  planLiquidityProtectedOrder,
  type LiquidityGuardMode,
  type OrderbookLevelsLike,
  type SizingMode,
} from "./positionSizing.js";

export function calcNetClosePnlUsd(
  entryCents: number,
  execCents: number,
  filled: number,
  exitIsMaker = false,
  entryIsMaker = false
): { grossUsd: number; feesUsd: number; netUsd: number } {
  const n = Math.max(0, Math.trunc(filled));
  const eP = Math.max(1, Math.min(99, entryCents)) / 100;
  const xP = Math.max(1, Math.min(99, execCents)) / 100;
  const grossUsd = Number((((execCents - entryCents) * n) / 100).toFixed(2));
  const entryRate = entryIsMaker ? 0.0175 : 0.07;
  const exitRate = exitIsMaker ? 0.0175 : 0.07;
  const entryFee = entryRate * eP * (1 - eP) * n;
  const exitFee = exitRate * xP * (1 - xP) * n;
  const feesUsd = Number((entryFee + exitFee).toFixed(2));
  const netUsd = Number((grossUsd - feesUsd).toFixed(2));
  return { grossUsd, feesUsd, netUsd };
}

function parseIsoMs(ts?: string | null): number | null {
  if (!ts) return null;
  const ms = Date.parse(String(ts));
  return Number.isFinite(ms) ? ms : null;
}

export function extractTargetPrice(market: any): number | null {
  for (const key of ["floor_strike", "cap_strike", "strike_price"]) {
    const val = market?.[key];
    if (val !== undefined && val !== null) {
      const n = Number(val);
      if (Number.isFinite(n)) return n;
    }
  }
  const text = `${market?.title || ""} ${market?.subtitle || ""} ${market?.yes_sub_title || ""}`;
  const m = text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?)/);
  if (m) {
    const n = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function marketYesIsAbove(market: any): boolean | null {
  const strikeType = String(market?.strike_type || "").trim().toLowerCase();
  if (["greater", "greater_than", "greater_or_equal", "above", "over"].includes(strikeType)) return true;
  if (["less", "less_than", "below", "under"].includes(strikeType)) return false;
  const text = [market?.title, market?.subtitle, market?.yes_sub_title].map((v) => String(v || "")).join(" ").toLowerCase();
  if (/\b(below|under|less than|lower than|at or below)\b/.test(text)) return false;
  if (
    /\b(above|over|greater than|higher than|at least|at or above|price up|up in)\b/.test(text) ||
    (market?.floor_strike != null && market?.cap_strike == null)
  ) {
    return true;
  }
  return null;
}

export function centsFromMarket(market: any, centsKey: string, dollarsKey: string): number | null {
  const val = market?.[centsKey];
  if (val !== undefined && val !== null) {
    const n = Number(val);
    if (Number.isFinite(n)) return Math.round(n);
  }
  const dval = market?.[dollarsKey];
  if (dval !== undefined && dval !== null) {
    const n = Number(dval);
    if (Number.isFinite(n)) return Math.round(n * 100);
  }
  return null;
}

export function parseFillPriceCents(avgRaw: any, side: string, fallback: number): number {
  try {
    if (avgRaw === undefined || avgRaw === null || String(avgRaw).trim() === "") {
      return Math.max(1, Math.min(99, Math.trunc(fallback)));
    }
    const val = Number(avgRaw);
    if (!Number.isFinite(val)) return Math.max(1, Math.min(99, Math.trunc(fallback)));
    const avgBook = val <= 1.0 ? Math.round(val * 100) : Math.round(val);
    if (avgBook < 1 || avgBook > 99) return Math.max(1, Math.min(99, Math.trunc(fallback)));
    return Math.max(1, Math.min(99, side === "no" ? 100 - avgBook : avgBook));
  } catch {
    return Math.max(1, Math.min(99, Math.trunc(fallback)));
  }
}

export interface MultiScanItem {
  series: string;
  asset: string;
  ticker: string;
  minutes_left: number;
  yes_ask: number | null;
  no_ask: number | null;
  spread_cents: number | null;
  decision: "yes" | "no" | "wait";
  best_side: "yes" | "no";
  best_edge_cents: number;
  confluence_score: number;
  regime: string;
  target_usd?: number;
  has_open_position?: boolean;
}

const ALL_CRYPTO_15M_SERIES = ["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"] as const;

export class TradingBot {
  userId: number;
  running = false;
  private loopTimer: NodeJS.Timeout | null = null;
  private loopWakeResolver: (() => void) | null = null;
  private runToken = 0;
  lastBalance: number | null = null;
  lastBalanceTs = 0;
  activeMarketCache: { series: string; ts: number; market: any; closeMs: number } | null = null;
  private activeMarketsBySeries = new Map<string, { ts: number; market: any; closeMs: number }>();
  lastMultiScan: MultiScanItem[] = [];
  wsConnected = false;
  lastMarketInfo = "Esperando inicio del bot...";
  lastAnalysis: any = null;
  lastAutoProfileDecision: AutoProfileSelectionResult | null = null;
  private lastAutoProfileSwitchTs = 0;
  lastMarketData: any = {};
  openPositions: Record<string, OpenPosition> = {};
  private lastCloseTs: Record<string, number> = {};
  lastSettlementSync = 0;
  private lastPosSync: Record<string, number> = {};
  private client: KalshiClient | null = null;
  private clientSig = "";
  closeOnly = false;
  private consecutiveSl = 0;
  private lossStreakPauseUntil = 0;
  lastKalshiImportSync = 0;
  lastFastPosSync = 0;
  lastIdleSync = 0;
  dailyProfitHitDay = "";
  dailyLossHitDay = "";
  dailySpendHitDay = "";
  autoCloseOnlyDay = "";
  pauseReason = "";
  schedulePaused = false;
  private streakPaused = false;

  constructor(userId = 1) {
    this.userId = Math.trunc(userId);
    try {
      const cfg = getConfig(this.userId);
      this.openPositions = getOpenPositions(cfg.mode, this.userId);
    } catch {
      this.openPositions = {};
    }
  }

  getClient(cfg: BotConfig): KalshiClient {
    const sig = `${cfg.api_key_id}::${cfg.private_key_pem}::${cfg.mode}`;
    if (!this.client || this.clientSig !== sig) {
      if (this.client) {
        this.client.close().catch(() => {});
      }
      this.client = new KalshiClient(cfg.api_key_id, cfg.private_key_pem, cfg.mode);
      this.client.warmup();
      this.clientSig = sig;
      this.activeMarketCache = null;
      this.activeMarketsBySeries.clear();
      this.lastBalanceTs = 0;
    }
    return this.client;
  }

  private triggerWsFillSync(): void {
    this.lastKalshiImportSync = 0;
    this.lastFastPosSync = 0;
    this.lastBalanceTs = 0;
    if (this.loopTimer && this.loopWakeResolver) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
      const wake = this.loopWakeResolver;
      this.loopWakeResolver = null;
      wake();
    }
  }

  async getActiveMarketFast(client: KalshiClient, series: string, force = false): Promise<any | null> {
    const sUp = String(series || "KXBTC15M").trim().toUpperCase();
    const nowMs = Date.now();
    // 15m round market ticker stays constant until close; cache up to 30s per series when >15s remain
    const cachedEntry = this.activeMarketsBySeries.get(sUp);
    if (!force && cachedEntry && nowMs - cachedEntry.ts < 30_000 && cachedEntry.closeMs > nowMs + 15_000) {
      return cachedEntry.market;
    }
    const markets = await client.getOpenMarkets(sUp);
    const cands: Array<[number, any]> = [];
    for (const m of markets || []) {
      const cMs = parseIsoMs(m.close_time || m.expiration_time);
      if (cMs && cMs > nowMs) cands.push([cMs, m]);
    }
    if (!cands.length) {
      this.activeMarketsBySeries.delete(sUp);
      if (this.activeMarketCache?.series === sUp) this.activeMarketCache = null;
      return null;
    }
    cands.sort((a, b) => a[0] - b[0]);
    const [closeMs, market] = cands[0];
    this.activeMarketsBySeries.set(sUp, { ts: nowMs, market, closeMs });
    this.activeMarketCache = { series: sUp, ts: nowMs, market, closeMs };
    return market;
  }

  async getBalanceFast(client: KalshiClient, force = false): Promise<number | null> {
    const nowMs = Date.now();
    if (!force && this.lastBalance !== null && nowMs - this.lastBalanceTs < 8000) {
      return this.lastBalance;
    }
    const bal = await client.getBalance();
    this.lastBalance = bal;
    this.lastBalanceTs = Date.now();
    return bal;
  }

  async upsertPositionTp(ticker: string, tpPriceCents: number) {
    const cfg = getConfig(this.userId);
    const pos = this.openPositions[ticker];
    if (!pos) {
      return { ok: false, error: `No hay posición abierta en ${ticker}.` };
    }
    const tpPx = Math.max(2, Math.min(99, Math.trunc(Number(tpPriceCents))));
    if (!Number.isFinite(tpPx) || tpPx < 2 || tpPx > 99) {
      return { ok: false, error: "Precio TP inválido (2 a 99¢)." };
    }
    const client = this.getClient(cfg);
    const t0 = Date.now();
    try {
      let newOrderId = pos.tp_order_id || "";
      let amended = false;
      let replaced = false;
      if (pos.tp_order_id) {
        const res = await client.amendOrder(pos.tp_order_id, {
          ticker,
          side: pos.side,
          action: "sell",
          priceCents: tpPx,
          remainingCount: pos.contracts,
          fallbackCancelReplace: true,
        });
        newOrderId = res.order_id || pos.tp_order_id;
        amended = Boolean(res.amended);
        replaced = Boolean(res.replaced);
      } else {
        const res = await client.placeRestingSellOrder(ticker, pos.side, pos.contracts, tpPx);
        newOrderId = res.order_id;
      }
      if (!newOrderId) {
        return { ok: false, error: "Kalshi no devolvió ID de orden TP." };
      }
      pos.tp_order_id = newOrderId;
      pos.tp_price = tpPx;
      savePosition(cfg.mode, ticker, pos.side, pos.entry_cents, pos.contracts, {
        user_id: this.userId,
        tp_order_id: newOrderId,
        tp_price: tpPx,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
      });
      const latencyMs = Date.now() - t0;
      const verb = amended ? "actualizado in-place" : replaced ? "reemplazado" : "colocado";
      logEvent("INFO", `TP Maker ${verb} en ${ticker}: ${pos.contracts}x ${pos.side.toUpperCase()} @ ${tpPx}¢ (${latencyMs}ms)`, this.userId);
      return {
        ok: true,
        ticker,
        tp_price: tpPx,
        tp_order_id: newOrderId,
        amended,
        replaced,
        latency_ms: latencyMs,
      };
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e), latency_ms: Date.now() - t0 };
    }
  }

  start(persist = true, startLogMsg?: string): void {
    if (this.running) {
      if (persist) {
        saveConfig({ auto_running: 1, stopped_by_user: 0 }, this.userId);
      }
      return;
    }
    const cfg = getConfig(this.userId);
    this.openPositions = getOpenPositions(cfg.mode, this.userId);
    this.running = true;
    this.pauseReason = "";
    this.schedulePaused = false;
    this.streakPaused = false;
    if (persist) {
      saveConfig({ auto_running: 1, stopped_by_user: 0 }, this.userId);
    }
    logEvent(
      "INFO",
      startLogMsg || `Bot INICIADO. Posiciones recuperadas: ${Object.keys(this.openPositions).length}.`,
      this.userId
    );
    const token = ++this.runToken;
    this.runLoop(token).catch(() => {});
  }

  stop(reason = "Bot DETENIDO manualmente.", persist = true): void {
    if (persist) {
      saveConfig({ auto_running: 0, stopped_by_user: 1 }, this.userId);
    }
    if (!this.running) return;
    this.running = false;
    this.runToken++;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.loopWakeResolver = null;
    if (this.client) {
      this.client.close().catch(() => {});
    }
    this.wsConnected = false;
    this.pauseReason = "";
    this.schedulePaused = false;
    this.streakPaused = false;
    this.lastAnalysis = null;
    logEvent("WARN", reason, this.userId);
  }

  async flattenAllPositions(): Promise<{
    ok: boolean;
    closed: number;
    failed: number;
    total_pnl_usd: number;
    errors: string[];
  }> {
    const tickers = Object.keys(this.openPositions);
    if (!tickers.length) {
      return { ok: true, closed: 0, failed: 0, total_pnl_usd: 0, errors: [] };
    }
    const results = await Promise.allSettled(tickers.map((tk) => this.flattenPosition(tk)));
    let closed = 0;
    let failed = 0;
    let totalPnl = 0;
    const errors: string[] = [];
    results.forEach((r, idx) => {
      const tk = tickers[idx];
      if (r.status === "fulfilled" && r.value.ok) {
        closed++;
        totalPnl += Number(r.value.pnl_usd || 0);
      } else {
        failed++;
        const errTxt = r.status === "fulfilled" ? r.value.error || "Error cerrando" : String(r.reason);
        errors.push(`${tk}: ${errTxt}`);
      }
    });
    return {
      ok: failed === 0,
      closed,
      failed,
      total_pnl_usd: Number(totalPnl.toFixed(2)),
      errors,
    };
  }

  async killSwitch(): Promise<void> {
    this.stop("KILL SWITCH activado manualmente.");
    const cfg = getConfig(this.userId);
    try {
      const client = this.getClient(cfg);
      const cancelled = await client.cancelAllOrders();
      logEvent("WARN", `KILL SWITCH: órdenes resting canceladas=${cancelled}.`, this.userId);
    } catch (e: any) {
      logEvent("ERROR", `Error en Kill Switch: ${e?.message || e}`, this.userId);
    }
  }

  async manualBuy(sideRaw: string, contractsRaw?: number) {
    const t0 = Date.now();
    const side = String(sideRaw || "").trim().toLowerCase();
    if (side !== "yes" && side !== "no") {
      return { ok: false, error: "Lado inválido (usa yes o no)." };
    }
    const cfg = getConfig(this.userId);
    if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      return { ok: false, error: "Modo LIVE bloqueado en el servidor." };
    }

    const md = this.lastMarketData || {};
    let ticker = md.ticker;
    const client = this.getClient(cfg);

    if (!ticker) {
      const mkt = await this.getActiveMarketFast(client, cfg.series_ticker);
      if (!mkt?.ticker) return { ok: false, error: "No hay mercado abierto en este momento." };
      ticker = String(mkt.ticker);
    }

    const [ob, bal] = await Promise.all([
      client.getOrderbook(ticker, 3),
      this.getBalanceFast(client),
    ]);
    const obS = KalshiClient.parseOrderbookSummary(ob, 3);
    let askPrice = side === "yes" ? obS.yes_ask : obS.no_ask;
    if (askPrice === null) askPrice = side === "yes" ? md.yes_ask : md.no_ask;
    if (askPrice === null || askPrice < 1 || askPrice > 99) {
      return { ok: false, error: `Sin liquidez disponible para ${side.toUpperCase()} en ${ticker}.` };
    }

    const prevOpen = this.openPositions[ticker];
    if (prevOpen && prevOpen.side !== side) {
      return { ok: false, error: `Ya tienes posición ${prevOpen.side.toUpperCase()} abierta en ${ticker}. Ciérrala primero.` };
    }

    const maxOrderUsdManual = Math.min(HARD_MAX_ORDER_USD, Math.max(1, Number(cfg.max_order_usd || HARD_MAX_ORDER_USD)));
    const maxCtByUsd = Math.max(1, Math.floor(maxOrderUsdManual / (askPrice / 100)));
    const qty = Math.max(
      1,
      Math.min(HARD_MAX_CONTRACTS_PER_ORDER, maxCtByUsd, Math.trunc(Number(contractsRaw || cfg.contracts_per_trade || 2)))
    );
    const estCost = (askPrice / 100) * qty;
    if (bal !== null && estCost > bal * 0.95) {
      return { ok: false, error: `Saldo insuficiente ($${bal.toFixed(2)}) para $${estCost.toFixed(2)}.` };
    }
    const maxDailyCap = Number(cfg.max_daily_spend_usd || 0);
    const todayLoss = getTodaySpend(cfg.mode, this.userId);
    if (maxDailyCap > 0 && todayLoss >= maxDailyCap) {
      return { ok: false, error: `Límite de pérdida diaria alcanzado ($${todayLoss.toFixed(2)} / $${maxDailyCap.toFixed(2)}).` };
    }

    const res = await client.placeLimitOrder(ticker, side, qty, askPrice);
    const filled = res.filled;
    if (filled <= 0) {
      return { ok: false, error: `Orden no llenada en ${ticker} @ ${askPrice}¢.`, latency_ms: Date.now() - t0 };
    }

    let avgCents = res.avg_price_cents || askPrice;
    const realCost = Number(((avgCents / 100) * filled).toFixed(2));
    this.lastBalanceTs = 0;
    recordTrade({
      mode: cfg.mode,
      ticker,
      side,
      contracts: filled,
      price_cents: avgCents,
      cost_usd: realCost,
      client_order_id: res.client_order_id || "",
      order_id: res.order_id || "",
      reason: `COMPRA MANUAL COPILOTO -> ${side.toUpperCase()} @ ${avgCents}¢ (${res.latency_ms}ms)`,
      user_id: this.userId,
    });

    const prev = this.openPositions[ticker];
    let totalCt = filled;
    if (prev && prev.side === side) {
      if (prev.tp_order_id) {
        await client.cancelOrder(prev.tp_order_id, { marketTicker: ticker });
        delete prev.tp_order_id;
      }
      totalCt = prev.contracts + filled;
      avgCents = Math.round((prev.entry_cents * prev.contracts + avgCents * filled) / totalCt);
    }
    this.openPositions[ticker] = { side: side as "yes" | "no", entry_cents: avgCents, contracts: totalCt };
    savePosition(cfg.mode, ticker, side as "yes" | "no", avgCents, totalCt, { user_id: this.userId });
    logEvent("TRADE", `[${cfg.mode.toUpperCase()}] COMPRA MANUAL ${filled}x ${side.toUpperCase()} en ${ticker} @ ${avgCents}¢ ($${realCost.toFixed(2)}) · ${res.latency_ms}ms`, this.userId);
    return { ok: true, ticker, side, filled, price_cents: avgCents, cost_usd: realCost, latency_ms: Date.now() - t0, kalshi_ms: res.latency_ms };
  }

  async flattenPosition(ticker: string) {
    const t0 = Date.now();
    const cfg = getConfig(this.userId);
    const pos = this.openPositions[ticker];
    if (!pos) {
      deletePosition(cfg.mode, ticker, this.userId);
      return { ok: true, filled: 0, already_closed: true, price_cents: 0, pnl_usd: 0, latency_ms: Date.now() - t0 };
    }

    const client = this.getClient(cfg);
    const side = pos.side;
    const entry = Math.trunc(pos.entry_cents);
    let contracts = Math.trunc(pos.contracts);

    // Ultra-fast 1-RTT prep: cancel known TP order (if any) IN PARALLEL with fetching live top-3 orderbook
    const knownTpOid = pos.tp_order_id || "";
    const [, obRes] = await Promise.allSettled([
      knownTpOid ? client.cancelOrder(knownTpOid, { marketTicker: ticker }) : Promise.resolve(false),
      client.getOrderbook(ticker, 3),
    ]);
    if (knownTpOid) {
      delete pos.tp_order_id;
      delete pos.tp_price;
    }

    const ob = obRes.status === "fulfilled" ? obRes.value : {};
    const obS = KalshiClient.parseOrderbookSummary(ob, 3);
    let rawBid = side === "yes" ? obS.yes_bid : obS.no_bid;
    const rawAsk = side === "yes" ? obS.yes_ask : obS.no_ask;
    if (rawBid === null && this.lastMarketData?.ticker === ticker) {
      rawBid = side === "yes" ? this.lastMarketData.yes_bid : this.lastMarketData.no_bid;
    }

    if (rawBid === null || rawBid < 1) {
      const [pmRes, realCntRes] = await Promise.allSettled([
        client.getMarket(ticker),
        client.getPositionCount(ticker),
      ]);
      const mobj = pmRes.status === "fulfilled" ? (pmRes.value?.market || pmRes.value || {}) : {};
      const st = String(mobj.status || "").toLowerCase();
      const realCnt = realCntRes.status === "fulfilled" ? realCntRes.value : null;
      if (["closed", "settled", "finalized", "determined"].includes(st) || realCnt === 0) {
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
        this.lastCloseTs[ticker] = Date.now() / 1000;
        logEvent("INFO", `Posición ${ticker} ya estaba cerrada/liquidada en Kalshi: removida del panel.`, this.userId);
        return { ok: true, filled: 0, already_closed: true, price_cents: entry, pnl_usd: 0, latency_ms: Date.now() - t0 };
      }
      rawBid = side === "yes" ? centsFromMarket(mobj, "yes_bid", "yes_bid_dollars") : centsFromMarket(mobj, "no_bid", "no_bid_dollars");
      if (rawBid === null || rawBid < 1) {
        const errMsg = `Sin compradores en el libro (Bid 0¢) para cerrar ${ticker} ahora.`;
        logEvent("WARN", `Cierre manual ${ticker}: ${errMsg}`, this.userId);
        return { ok: false, error: errMsg, latency_ms: Date.now() - t0 };
      }
    }

    const bidCents = Math.max(1, Math.min(99, Math.trunc(rawBid)));
    const spreadCents = rawAsk !== null ? Math.max(0, rawAsk - bidCents) : null;
    const slipSchedule = buildExitSlippageSchedule("MANUAL", spreadCents);
    let filled = 0;
    let res: any = {};
    let execCents = bidCents;
    let lastErr: string | null = null;
    let unlockedResting = false;
    for (const slip of slipSchedule) {
      try {
        res = await client.sellPosition(ticker, side, contracts, bidCents, slip);
        filled = res.filled;
        execCents = res.avg_price_cents || bidCents;
        if (filled > 0) break;
      } catch (e: any) {
        const msg = e?.message || String(e);
        if (!unlockedResting && /insufficient|lock|position/i.test(msg)) {
          unlockedResting = true;
          await client.cancelTickerOrders(ticker);
          const realCnt = await client.getPositionCount(ticker);
          if (realCnt === 0) {
            delete this.openPositions[ticker];
            deletePosition(cfg.mode, ticker, this.userId);
            return { ok: true, filled: 0, already_closed: true, price_cents: bidCents, pnl_usd: 0, latency_ms: Date.now() - t0 };
          }
          if (realCnt !== null && realCnt > 0) contracts = Math.trunc(realCnt);
          continue;
        }
        lastErr = msg;
        break;
      }
    }

    if (filled <= 0) {
      if ((await client.getPositionCount(ticker)) === 0) {
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
        return { ok: true, filled: 0, already_closed: true, price_cents: bidCents, pnl_usd: 0, latency_ms: Date.now() - t0 };
      }
      const errMsg = lastErr || `Sin liquidez al bid ${bidCents}¢ para cerrar ${ticker}.`;
      logEvent("WARN", `Error cerrando ${ticker}: ${errMsg}`, this.userId);
      return { ok: false, error: errMsg, latency_ms: Date.now() - t0 };
    }

    const diff = execCents - entry;
    const { feesUsd, netUsd: pnlUsd } = calcNetClosePnlUsd(entry, execCents, filled, false, false);
    const payoutUsd = Number(((execCents * filled) / 100).toFixed(2));
    this.lastBalanceTs = 0;
    if (filled >= contracts) {
      delete this.openPositions[ticker];
      deletePosition(cfg.mode, ticker, this.userId);
    } else {
      pos.contracts = contracts - filled;
      savePosition(cfg.mode, ticker, side, entry, contracts - filled, {
        user_id: this.userId,
        tp_order_id: pos.tp_order_id || "",
        tp_price: pos.tp_price || 0,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
      });
    }
    this.lastCloseTs[ticker] = Date.now() / 1000;

    recordTrade({
      mode: cfg.mode,
      ticker,
      side: `${side} (CLOSE)`,
      contracts: filled,
      price_cents: execCents,
      cost_usd: 0.0,
      client_order_id: res.client_order_id || "",
      order_id: res.order_id || "",
      reason: `CIERRE MANUAL PANEL ${diff >= 0 ? "+" : ""}${diff}¢ | Entrada ${entry}¢ -> Salida ${execCents}¢ | Cobro $${payoutUsd.toFixed(2)} | Fees ~$${feesUsd.toFixed(2)} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD`,
      pnl_usd: pnlUsd,
      user_id: this.userId,
    });
    const latencyMs = Date.now() - t0;
    logEvent("TRADE", `CIERRE MANUAL en ${ticker}: ${filled}x ${side.toUpperCase()} @ ${execCents}¢ | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD (${latencyMs}ms)`, this.userId);
    return { ok: true, filled, price_cents: execCents, pnl_usd: pnlUsd, latency_ms: latencyMs };
  }

  async syncExternalPositions(
    client: KalshiClient,
    cfg: BotConfig,
    prefetchedPositions?: Array<{ ticker: string; side: "yes" | "no"; contracts: number; entry_cents: number }> | null,
    force = false
  ): Promise<boolean> {
    const nowTs = Date.now() / 1000;
    if (!force && prefetchedPositions === undefined && nowTs - this.lastKalshiImportSync < 0.5) {
      return false;
    }
    this.lastKalshiImportSync = nowTs;
    this.lastFastPosSync = nowTs;

    const extList =
      prefetchedPositions !== undefined ? prefetchedPositions : await client.getOpenPositions("");
    if (!extList) return false;

    const seriesUp = (cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
    const allowedPrefixes = ["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M", seriesUp];
    const diff = reconcileKalshiPositions(this.openPositions, extList, allowedPrefixes);
    let changed = false;

    // 1. Immediately clear positions closed manually on Kalshi (or filled via TP Maker)
    for (const removedTk of diff.removed) {
      const oldP = this.openPositions[removedTk];
      if (oldP?.tp_order_id) {
        try {
          const odI = await client.getOrder(oldP.tp_order_id);
          const rfI = odI.fill_count_fp ?? odI.fill_count ?? odI.filled_count ?? 0;
          const flI = Math.trunc(Number(rfI || 0));
          if (flI > 0) {
            const sdI = oldP.side || "yes";
            const enI = Math.trunc(oldP.entry_cents || 50);
            const pxI = parseFillPriceCents(odI.average_fill_price, sdI, Math.trunc(oldP.tp_price || enI));
            const dfI = pxI - enI;
            const { feesUsd: feesI, netUsd: pnlI } = calcNetClosePnlUsd(enI, pxI, flI, true, false);
            const payI = Number(((pxI * flI) / 100).toFixed(2));
            recordTrade({
              mode: cfg.mode,
              ticker: removedTk,
              side: `${sdI} (TP)`,
              contracts: flI,
              price_cents: pxI,
              cost_usd: 0.0,
              client_order_id: oldP.tp_order_id,
              order_id: oldP.tp_order_id,
              reason: `TAKE PROFIT MAKER ${dfI >= 0 ? "+" : ""}${dfI}¢ | Entrada ${enI}¢ -> Salida ${pxI}¢ | Cobro $${payI.toFixed(2)} | Fees ~$${feesI.toFixed(2)} | PnL neto ${pnlI >= 0 ? "+" : ""}${pnlI.toFixed(2)} USD`,
              pnl_usd: pnlI,
              user_id: this.userId,
            });
            logEvent(
              "TRADE",
              `TAKE PROFIT MAKER ${dfI >= 0 ? "+" : ""}${dfI}¢ en ${removedTk} (${flI}x ${sdI.toUpperCase()} vendido @ ${pxI}¢ | PnL neto ${pnlI >= 0 ? "+" : ""}${pnlI.toFixed(2)} USD)`,
              this.userId
            );
          }
        } catch {}
      }
      delete this.openPositions[removedTk];
      deletePosition(cfg.mode, removedTk, this.userId);
      changed = true;
    }

    // 2. Immediately add newly opened manual Kalshi positions
    for (const ep of diff.added) {
      this.openPositions[ep.ticker] = {
        side: ep.side,
        entry_cents: ep.entry_cents,
        contracts: ep.contracts,
        external: true,
      };
      savePosition(cfg.mode, ep.ticker, ep.side, ep.entry_cents, ep.contracts, {
        user_id: this.userId,
        is_external: true,
      });
      logEvent(
        "INFO",
        `Posición manual detectada en Kalshi: ${ep.contracts}x ${ep.side.toUpperCase()} en ${ep.ticker} @ ~${ep.entry_cents}¢ (monitoreo ultra-rápido activo).`,
        this.userId
      );
      changed = true;
    }

    // 3. Immediately apply contract count or side changes from Kalshi
    for (const ep of diff.updated) {
      const cur = this.openPositions[ep.ticker];
      if (!cur) continue;
      const sameSide = cur.side === ep.side;
      cur.side = ep.side;
      cur.contracts = ep.contracts;
      if (!sameSide) {
        cur.entry_cents = ep.entry_cents;
        cur.trail_armed = false;
        cur.be_armed = false;
        delete cur.tp_order_id;
        delete cur.tp_price;
      } else if (ep.entry_cents > 0 && cur.external) {
        cur.entry_cents = ep.entry_cents;
      }
      savePosition(cfg.mode, ep.ticker, cur.side, cur.entry_cents || ep.entry_cents, cur.contracts, {
        user_id: this.userId,
        tp_order_id: cur.tp_order_id || "",
        tp_price: cur.tp_price || 0,
        trail_armed: Boolean(cur.trail_armed),
        be_armed: Boolean(cur.be_armed),
        is_external: Boolean(cur.external),
      });
      logEvent(
        "INFO",
        `Posición actualizada desde Kalshi: ${ep.contracts}x ${ep.side.toUpperCase()} en ${ep.ticker} @ ~${cur.entry_cents}¢.`,
        this.userId
      );
      changed = true;
    }

    return changed;
  }

  async syncKalshiHistory(client: KalshiClient, cfg: BotConfig, force = false): Promise<number> {
    const nowTs = Date.now() / 1000;
    if (!force && nowTs - this.lastSettlementSync < 15) return 0;
    this.lastSettlementSync = nowTs;

    let sinceMs = parseIsoMs(cfg.settlements_since_ts);
    if (sinceMs === null) {
      // Default to 7-day lookback instead of discarding prior LIVE trades on first sync / restart
      const sevenDaysAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
      sinceMs = Date.parse(sevenDaysAgo);
      saveConfig({ settlements_since_ts: sevenDaysAgo }, this.userId);
    }

    const series = (cfg.series_ticker || "KXBTC15M").toUpperCase();
    const allowedPrefixes = ["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M", series];
    const [fillsRes, settlesRes] = await Promise.allSettled([
      client.getFills(60),
      client.getSettlements(30),
    ]);
    const fills = fillsRes.status === "fulfilled" ? fillsRes.value : [];
    const settlements = settlesRes.status === "fulfilled" ? settlesRes.value : [];
    let syncedCount = 0;

    // 1. Aggregate Kalshi fills by order_id so multi-leg fills count once and never duplicate bot/manual trades
    interface AggFillGroup {
      groupKey: string;
      orderId: string;
      clientOrderId: string;
      ticker: string;
      side: "yes" | "no";
      isSell: boolean;
      isMaker: boolean;
      totalContracts: number;
      weightedCentsSum: number;
      fillIds: string[];
      createdIso: string;
      createdMs: number | null;
    }

    const fillGroups = new Map<string, AggFillGroup>();
    for (const fl of fills) {
      const tk = String(fl.ticker || fl.market_ticker || "").trim();
      if (!tk || !allowedPrefixes.some((p) => tk.toUpperCase().startsWith(p))) continue;

      const fillIso = String(fl.created_time || fl.ts || "").trim();
      const fillMs = parseIsoMs(fillIso);
      if (fillMs !== null && fillMs <= sinceMs) continue;

      const fillId = String(fl.trade_id || fl.fill_id || "").trim();
      const orderId = String(fl.order_id || "").trim();
      const clientOid = String(fl.client_order_id || "").trim();

      // Skip individual fills already recorded anywhere (client_order_id, order_id, or fill_ids)
      if (fillId && hasTradeRefRecorded(cfg.mode, fillId, this.userId)) continue;
      if (clientOid && hasTradeRefRecorded(cfg.mode, clientOid, this.userId)) continue;

      const rawSide = String(fl.side || "yes").toLowerCase();
      const side: "yes" | "no" = rawSide === "no" ? "no" : "yes";
      const action = String(fl.action || "buy").toLowerCase();
      const isSell = action === "sell";
      const rawCnt = fl.count_fp != null && Number(fl.count_fp) > 0 ? Number(fl.count_fp) : Number(fl.count ?? 1);
      const cnt = Math.max(1, Math.round(Number.isFinite(rawCnt) ? rawCnt : 1));

      let rawPx: number | null = null;
      const sidePxInt = side === "yes" ? fl.yes_price : fl.no_price;
      const sidePxDollars = side === "yes" ? (fl.yes_price_dollars ?? fl.yes_price_fixed) : (fl.no_price_dollars ?? fl.no_price_fixed);
      if (sidePxInt != null && Number.isFinite(Number(sidePxInt)) && Number(sidePxInt) > 0) {
        const v = Number(sidePxInt);
        rawPx = v > 0 && v < 1 ? v * 100 : v;
      } else if (sidePxDollars != null && Number.isFinite(Number(sidePxDollars)) && Number(sidePxDollars) > 0) {
        rawPx = Number(sidePxDollars) * 100;
      } else if (fl.price != null && Number.isFinite(Number(fl.price)) && Number(fl.price) > 0) {
        const v = Number(fl.price);
        rawPx = v > 0 && v < 1 ? v * 100 : v;
      }
      const pxCents = Math.max(1, Math.min(99, Math.round(rawPx ?? 50)));
      const effectiveFillId = fillId || `fill_${tk}_${fillIso}_${cnt}_${pxCents}`;
      const groupKey = orderId ? `oid::${orderId}::${side}::${isSell ? "S" : "B"}` : `fid::${effectiveFillId}`;

      const prev = fillGroups.get(groupKey);
      if (prev) {
        prev.totalContracts += cnt;
        prev.weightedCentsSum += cnt * pxCents;
        if (!prev.fillIds.includes(effectiveFillId)) prev.fillIds.push(effectiveFillId);
        if (fillMs !== null && (prev.createdMs === null || fillMs > prev.createdMs)) {
          prev.createdMs = fillMs;
          prev.createdIso = fillIso;
        }
      } else {
        fillGroups.set(groupKey, {
          groupKey,
          orderId,
          clientOrderId: clientOid,
          ticker: tk,
          side,
          isSell,
          isMaker: fl.is_taker === false,
          totalContracts: cnt,
          weightedCentsSum: cnt * pxCents,
          fillIds: [effectiveFillId],
          createdIso: fillIso,
          createdMs: fillMs,
        });
      }
    }

    for (const grp of fillGroups.values()) {
      const avgPxCents = Math.max(1, Math.min(99, Math.round(grp.weightedCentsSum / Math.max(1, grp.totalContracts))));

      // If order_id already belongs to an existing synced row, append any late partial fills cleanly
      if (grp.orderId && findSyncedTradeByOrderId(cfg.mode, grp.orderId, this.userId)) {
        const appended = appendSyncedOrderFill(
          cfg.mode,
          grp.orderId,
          grp.totalContracts,
          avgPxCents,
          grp.fillIds,
          grp.isSell,
          this.userId
        );
        if (appended) syncedCount++;
        continue;
      }

      // Skip if order_id already recorded on a primary (bot/manual/IA) trade
      if (grp.orderId && hasTradeRefRecorded(cfg.mode, grp.orderId, this.userId)) continue;

      // Safety net for legacy trades without order_id AND opposite-side closing fills
      if (
        hasMatchingPrimaryTradeNearby({
          mode: cfg.mode,
          ticker: grp.ticker,
          side: grp.side,
          isSell: grp.isSell,
          priceCents: avgPxCents,
          createdMs: grp.createdMs,
          userId: this.userId,
        })
      ) {
        continue;
      }

      const costUsd = grp.isSell ? 0.0 : Number(((grp.totalContracts * avgPxCents) / 100).toFixed(2));
      const isHistorical = grp.createdMs !== null && Date.now() - grp.createdMs > 90_000;
      const primaryRef = grp.clientOrderId || grp.orderId || grp.fillIds[0];

      recordTrade({
        mode: cfg.mode,
        ticker: grp.ticker,
        side: grp.isSell ? `${grp.side} (SELL)` : grp.side,
        contracts: grp.totalContracts,
        price_cents: avgPxCents,
        cost_usd: costUsd,
        client_order_id: primaryRef,
        order_id: grp.orderId || undefined,
        fill_ids: grp.fillIds,
        reason: `Sincronizado Kalshi ${cfg.mode.toUpperCase()} (${grp.isSell ? "Venta" : "Compra"} · ${grp.isMaker ? "Maker" : "Taker"})`,
        status: "filled",
        pnl_usd: 0.0,
        user_id: this.userId,
        created_at: grp.createdIso || undefined,
        silent: isHistorical,
      });
      syncedCount++;
    }

    // 2. Sync market settlements (win/loss expiration payouts)
    for (const st of settlements) {
      const tk = String(st.ticker || "");
      if (!allowedPrefixes.some((p) => tk.toUpperCase().startsWith(p)) || hasSettlementRecorded(cfg.mode, tk, this.userId)) {
        continue;
      }
      const stIso = String(st.settled_time || st.created_time || "").trim();
      const stMs = parseIsoMs(stIso);
      if (stMs === null || stMs <= sinceMs) continue;
      const yesF =
        st.yes_count_fp != null && Number(st.yes_count_fp) > 0
          ? Number(st.yes_count_fp)
          : Number(st.yes_count ?? st.yes_count_fp ?? 0);
      const noF =
        st.no_count_fp != null && Number(st.no_count_fp) > 0
          ? Number(st.no_count_fp)
          : Number(st.no_count ?? st.no_count_fp ?? 0);
      const netF = yesF - noF;
      if (Math.abs(netF) < 0.01) continue;
      const side = netF > 0 ? "yes" : "no";
      const cnt = Math.max(1, Math.round(Math.abs(netF)));

      let revenueCents = 0;
      if (st.revenue_dollars != null && Number(st.revenue_dollars) > 0 && !(Number(st.revenue) > 0)) {
        revenueCents = Number(st.revenue_dollars) * 100;
      } else if (st.revenue !== undefined && st.revenue !== null) {
        revenueCents = Number(st.revenue);
      } else if (st.revenue_dollars !== undefined && st.revenue_dollars !== null) {
        revenueCents = Number(st.revenue_dollars) * 100;
      }

      const yesCost =
        st.yes_total_cost_dollars != null && Number(st.yes_total_cost_dollars) > 0 && !(Number(st.yes_total_cost) > 0)
          ? Number(st.yes_total_cost_dollars) * 100
          : st.yes_total_cost != null
          ? Number(st.yes_total_cost)
          : st.yes_total_cost_dollars != null
          ? Number(st.yes_total_cost_dollars) * 100
          : 0;
      const noCost =
        st.no_total_cost_dollars != null && Number(st.no_total_cost_dollars) > 0 && !(Number(st.no_total_cost) > 0)
          ? Number(st.no_total_cost_dollars) * 100
          : st.no_total_cost != null
          ? Number(st.no_total_cost)
          : st.no_total_cost_dollars != null
          ? Number(st.no_total_cost_dollars) * 100
          : 0;
      const costCents = yesCost + noCost;
      const feeUsd = Number(st.fee_cost || 0);
      const pairedF = Math.min(yesF, noF);
      const totalPayoutCents = revenueCents + pairedF * 100;
      const marketPnlUsd = Number((((totalPayoutCents - costCents) / 100) - feeUsd).toFixed(2));
      const prevClosedPnl = getTickerClosedPnl(cfg.mode, tk, this.userId);
      const pnlUsd = Number((marketPnlUsd - prevClosedPnl).toFixed(2));
      const effCostUsd = pairedF < 0.01 ? Number((costCents / 100).toFixed(2)) : Math.max(0, Number(((revenueCents / 100) - pnlUsd).toFixed(2)));
      const won = revenueCents > 0;
      const tag = won ? "SETTLE WIN" : "SETTLE LOSS";
      const isHistorical = Date.now() - stMs > 120_000;

      recordTrade({
        mode: cfg.mode,
        ticker: tk,
        side: `${side} (${tag})`,
        contracts: cnt,
        price_cents: won ? 100 : 0,
        cost_usd: 0.0,
        reason: `LIQUIDACIÓN KALSHI (${won ? "GANADA" : "PERDIDA"}) | Cobro $${(revenueCents / 100).toFixed(2)} | Costo $${effCostUsd.toFixed(2)} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD`,
        pnl_usd: pnlUsd,
        user_id: this.userId,
        created_at: stIso || undefined,
        silent: isHistorical,
      });
      syncedCount++;
      if (this.openPositions[tk]) {
        delete this.openPositions[tk];
        deletePosition(cfg.mode, tk, this.userId);
      }
      logEvent("TRADE", `${tag} en ${tk}: ${cnt}x ${side.toUpperCase()} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD`, this.userId);
    }

    deduplicateTrades(this.userId, cfg.mode);
    return syncedCount;
  }

  async syncSettlements(client: KalshiClient, cfg: BotConfig): Promise<void> {
    await this.syncKalshiHistory(client, cfg, false);
  }

  private pruneStaleTickerMaps(nowSec: number): void {
    const closeKeys = Object.keys(this.lastCloseTs);
    if (closeKeys.length > 60) {
      for (const k of closeKeys) {
        if (nowSec - (this.lastCloseTs[k] || 0) > 3600) delete this.lastCloseTs[k];
      }
    }
    const syncKeys = Object.keys(this.lastPosSync);
    if (syncKeys.length > 60) {
      for (const k of syncKeys) {
        if (nowSec - (this.lastPosSync[k] || 0) > 3600) delete this.lastPosSync[k];
      }
    }
  }

  private async runLoop(token: number): Promise<void> {
    let errors = 0;
    let subPausedLogged = false;
    while (this.running && token === this.runToken) {
      const user = getUserById(this.userId);
      if (!user) {
        // User account permanently deleted
        this.running = false;
        break;
      }
      if (!isSubscriptionActive(user)) {
        // Never shut down the bot on temporary subscription expiry; pause and auto-resume once renewed
        this.pauseReason = "Suscripción vencida o cuenta inactiva · En espera de renovación (reanudará solo).";
        if (!subPausedLogged) {
          subPausedLogged = true;
          logEvent("WARN", "⏸️ Suscripción vencida o inactiva: bot en espera automática (no cerrado).", this.userId);
        }
        await new Promise<void>((resolve) => {
          this.loopTimer = setTimeout(() => {
            this.loopTimer = null;
            resolve();
          }, 15_000);
        });
        continue;
      }
      if (subPausedLogged) {
        subPausedLogged = false;
        this.pauseReason = "";
        logEvent("INFO", "✅ Suscripción activa: bot reanudado automáticamente.", this.userId);
      }

      const cfg = getConfig(this.userId);
      const interval = Math.max(1, Math.trunc(Number(cfg.poll_interval_sec || 2)));
      let waitMs = interval * 1000;

      try {
        const wasInErrorPause = errors >= 5;
        if (wasInErrorPause) this.pauseReason = "";
        await this.tick(cfg);
        if (wasInErrorPause) {
          logEvent("INFO", "✅ Conexión recuperada: bot reanudado automáticamente tras pausa temporal.", this.userId);
        }
        errors = 0;
      } catch (e: any) {
        if (!this.running || token !== this.runToken) break;
        const errStr = e?.message || String(e);
        errors++;
        if (errors <= 5 || errors % 5 === 0) {
          logEvent("ERROR", `Error temporal en ciclo (${errors}): ${errStr}`, this.userId);
        }
        if (errors >= 5) {
          const backoff = Math.min(60, 10 * Math.pow(2, Math.min(errors - 5, 3)));
          this.pauseReason = `Error temporal de conexión (${errors} fallos). Reintentando automáticamente en ${backoff}s...`;
          if (errors === 5) {
            logEvent("WARN", `⏸️ Pausa temporal por 5 errores seguidos: reintentando automáticamente cada ${backoff}s–60s (el bot sigue activo).`, this.userId);
            sendSystemPushAlert("⏸️ Pausa temporal por errores", `5 errores seguidos (${errStr.slice(0, 100)}).`, this.userId);
          }
          waitMs = backoff * 1000;
        } else if (errStr.includes("429") || errStr.toLowerCase().includes("too_many_requests")) {
          waitMs = 10_000;
        }
      }

      if (!this.running || token !== this.runToken) break;
      const hasOpenPos = Object.keys(this.openPositions).length > 0;
      // When any position is open (bot or manual Kalshi), tighten protection cycle to <=450ms to capture exact prices
      if (errors === 0 && hasOpenPos) {
        waitMs = Math.min(waitMs, 450);
      } else if (errors === 0 && this.schedulePaused && !hasOpenPos) {
        // Gentle standby cadence outside schedule hours while no positions are open
        waitMs = Math.min(Math.max(waitMs, 5_000), 10_000);
      }
      await new Promise<void>((resolve) => {
        this.loopWakeResolver = resolve;
        this.loopTimer = setTimeout(() => {
          this.loopTimer = null;
          this.loopWakeResolver = null;
          resolve();
        }, waitMs);
      });
    }
  }

  private async manageSavedPositions(
    client: KalshiClient,
    cfg: BotConfig,
    currentTicker?: string,
    currentYesBid?: number | null,
    currentNoBid?: number | null,
    opts: {
      prefetchedTpOrders?: Record<string, any>;
      positionsJustSynced?: boolean;
      currentSpreadCents?: number | null;
    } = {}
  ): Promise<void> {
    const posTickers = Object.keys(this.openPositions);
    if (!posTickers.length) return;

    // Fetch quotes for any non-active-ticker open positions in parallel instead of sequentially
    const extraQuotes = new Map<string, { yesBid: number | null; noBid: number | null; spreadCents: number | null }>();
    const needFetchTickers = posTickers.filter(
      (tk) => tk !== currentTicker || (currentYesBid == null && currentNoBid == null)
    );
    if (needFetchTickers.length > 0) {
      await Promise.allSettled(
        needFetchTickers.map(async (tk) => {
          const { summary: obS } = await client.getLiveOrderbookSummaryFast(tk, 3);
          if (obS.yes_bid !== null || obS.no_bid !== null) {
            const sp =
              obS.yes_ask !== null && obS.yes_bid !== null ? Math.max(0, obS.yes_ask - obS.yes_bid) : null;
            extraQuotes.set(tk, { yesBid: obS.yes_bid, noBid: obS.no_bid, spreadCents: sp });
            return;
          }
          const pm = await client.getMarket(tk);
          const mobj = pm?.market || pm || {};
          const st = String(mobj.status || "").toLowerCase();
          if (["closed", "settled", "finalized", "determined"].includes(st)) {
            delete this.openPositions[tk];
            deletePosition(cfg.mode, tk, this.userId);
            logEvent("INFO", `Posición expirada/cerrada limpiada: ${tk}`, this.userId);
            return;
          }
          const yb = centsFromMarket(mobj, "yes_bid", "yes_bid_dollars");
          const nb = centsFromMarket(mobj, "no_bid", "no_bid_dollars");
          const ya = centsFromMarket(mobj, "yes_ask", "yes_ask_dollars");
          extraQuotes.set(tk, {
            yesBid: yb,
            noBid: nb,
            spreadCents: ya !== null && yb !== null ? Math.max(0, ya - yb) : null,
          });
        })
      );
    }

    for (const positionTicker of Object.keys(this.openPositions)) {
      const q = extraQuotes.get(positionTicker);
      const yesBid = q ? q.yesBid : (currentYesBid ?? null);
      const noBid = q ? q.noBid : (currentNoBid ?? null);
      const spreadCents = q ? q.spreadCents : (opts.currentSpreadCents ?? null);
      await this.checkTpSl(client, cfg, positionTicker, yesBid, noBid, {
        prefetchedTpOrder: opts.prefetchedTpOrders?.[positionTicker],
        positionsJustSynced: Boolean(opts.positionsJustSynced),
        spreadCents,
      });
    }
  }

  private async tick(cfg: BotConfig): Promise<void> {
    const nowSec = Date.now() / 1000;
    this.pruneStaleTickerMaps(nowSec);

    if (!(cfg.api_key_id || "").trim() || !(cfg.private_key_pem || "").trim()) {
      this.pauseReason = "Configura tu API Key ID y Clave Privada PEM en Ajustes · El bot arrancará solo al guardarlas.";
      return;
    }
    if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      // Never auto-stop the bot; hold in standby until LIVE is enabled or user switches to DEMO
      this.pauseReason = "Modo LIVE bloqueado en el servidor (ALLOW_LIVE_TRADING) · Cambia a DEMO o habilita LIVE.";
      return;
    }

    const { dayKey: localDayKey, hour: curHour } = getLocalDateInfo();

    // 1. Evaluate daily limit rollovers immediately so a new local day always unlocks yesterday's caps
    if (this.closeOnly && this.autoCloseOnlyDay) {
      if (this.autoCloseOnlyDay !== localDayKey) {
        this.closeOnly = false;
        this.autoCloseOnlyDay = "";
        this.dailyProfitHitDay = "";
        logEvent("INFO", "🌅 Nuevo día local: modo Solo Cerrar por meta diaria reiniciado automáticamente.", this.userId);
      } else {
        const mpChk = Number(cfg.max_daily_profit_usd || 0);
        if (mpChk <= 0 || getTodayRealizedPnl(cfg.mode, this.userId) < Math.abs(mpChk)) {
          this.closeOnly = false;
          this.autoCloseOnlyDay = "";
          this.dailyProfitHitDay = "";
          logEvent("INFO", "▶️ Meta diaria ajustada/desactivada: modo Solo Cerrar liberado automáticamente.", this.userId);
        }
      }
    }
    if (this.dailyLossHitDay && this.dailyLossHitDay !== localDayKey) {
      this.dailyLossHitDay = "";
      logEvent("INFO", "🌅 Nuevo día local: límite de pérdida diaria reiniciado automáticamente.", this.userId);
    }
    if (this.dailySpendHitDay && this.dailySpendHitDay !== localDayKey) {
      this.dailySpendHitDay = "";
      logEvent("INFO", "🌅 Nuevo día local: límite de gasto diario reiniciado automáticamente.", this.userId);
    }

    // 2. Evaluate trading schedule BEFORE heavy analysis/AI calls so out-of-hours standby never burns AI quota
    //    and schedule resumption happens the exact second the window opens even between 15m rounds.
    const hStart = Math.max(0, Math.min(23, Math.trunc(Number(cfg.trade_start_hour ?? 0))));
    const hEnd = Math.max(0, Math.min(23, Math.trunc(Number(cfg.trade_end_hour ?? 23))));
    const hStartStr = String(hStart).padStart(2, "0");
    const hEndStr = String(hEnd).padStart(2, "0");
    const inSchedule = isWithinTradingSchedule(curHour, hStart, hEnd);

    const client = this.getClient(cfg);
    const series = cfg.series_ticker;

    if (!inSchedule && cfg.strategy_mode !== "copilot_manual") {
      // Keep open positions 100% protected (TP/SL/Settlements) even while outside entry schedule hours!
      if (Object.keys(this.openPositions).length > 0 || nowSec - this.lastKalshiImportSync >= 15) {
        await this.syncExternalPositions(client, cfg, undefined, false);
        this.syncSettlements(client, cfg).catch(() => {});
        await this.manageSavedPositions(client, cfg);
      }
      this.pauseReason = `Fuera de horario (${hStartStr}:00–${hEndStr}:59). Arranque automático a las ${hStartStr}:00.`;
      if (!this.schedulePaused) {
        this.schedulePaused = true;
        logEvent(
          "INFO",
          `🌙 Bot en espera por horario (activo ${hStartStr}:00–${hEndStr}:59 · arrancará automáticamente a las ${hStartStr}:00).`,
          this.userId
        );
      }
      return;
    } else if (this.schedulePaused) {
      this.schedulePaused = false;
      this.pauseReason = "";
      logEvent(
        "INFO",
        `🌅 Horario activo (${hStartStr}:00–${hEndStr}:59): bot arrancado/reanudado automáticamente.`,
        this.userId
      );
    }

    // Reuse warm cached balance (8s TTL) and active 15m market (30s TTL) -> 0 RTT on normal ticks!
    const [balance, market] = await Promise.all([
      this.getBalanceFast(client, false),
      this.getActiveMarketFast(client, series, false),
    ]);

    if (!market?.ticker) {
      this.activeMarketCache = null;
      this.lastMarketInfo = `Sin mercados abiertos para ${series} (esperando siguiente ronda).`;
      if (!this.closeOnly && nowSec >= this.lossStreakPauseUntil && !this.dailyLossHitDay && !this.dailySpendHitDay) {
        this.pauseReason = "";
      }
      await this.manageSavedPositions(client, cfg);
      return;
    }

    const nowMs = Date.now();
    const closeMs = parseIsoMs(market.close_time || market.expiration_time) || (this.activeMarketCache?.closeMs ?? 0);
    if (!closeMs || closeMs <= nowMs) {
      this.activeMarketCache = null;
      this.lastMarketInfo = `Cambiando a la siguiente ronda 15m en ${series}...`;
      if (!this.closeOnly && nowSec >= this.lossStreakPauseUntil && !this.dailyLossHitDay && !this.dailySpendHitDay) {
        this.pauseReason = "";
      }
      await this.manageSavedPositions(client, cfg);
      return;
    }

    const minutesLeft = (closeMs - nowMs) / 60_000;
    const ticker = String(market.ticker || "");

    let yesAsk = centsFromMarket(market, "yes_ask", "yes_ask_dollars");
    let noAsk = centsFromMarket(market, "no_ask", "no_ask_dollars");
    let yesBid = centsFromMarket(market, "yes_bid", "yes_bid_dollars");
    let noBid = centsFromMarket(market, "no_bid", "no_bid_dollars");

    // Subscribe Kalshi V2 WebSocket L2 + Fill stream for active ticker & open positions (<30ms updates, automatic HTTP fallback)
    client.ensureWsStream([ticker, ...Object.keys(this.openPositions)], () => this.triggerWsFillSync());
    this.wsConnected = client.isWsConnected();

    // 1-RTT Parallel Hot Batch: WS/HTTP orderbook + live open positions + any resting TP order checks ALL AT ONCE
    const tpCheckEntries = Object.entries(this.openPositions).filter(([, p]) => Boolean(p?.tp_order_id));
    const [obFastRes, extPosRes, ...tpResList] = await Promise.allSettled([
      client.getLiveOrderbookSummaryFast(ticker, 3),
      client.getOpenPositions(""),
      ...tpCheckEntries.map(([, p]) => client.getOrder(p.tp_order_id!)),
    ]);
    const obFetchedAtMs = Date.now();
    this.wsConnected = client.isWsConnected();

    const prefetchedTpOrders: Record<string, any> = {};
    tpCheckEntries.forEach(([tk], idx) => {
      const r = tpResList[idx];
      if (r && r.status === "fulfilled" && r.value) {
        prefetchedTpOrders[tk] = r.value;
      }
    });

    let latestObSummary: OrderbookLevelsLike | null = null;
    if (obFastRes.status === "fulfilled" && obFastRes.value?.summary) {
      const obS = obFastRes.value.summary;
      latestObSummary = obS;
      if (obS.yes_bid !== null) {
        yesBid = obS.yes_bid;
        noAsk = obS.no_ask;
      }
      if (obS.no_bid !== null) {
        noBid = obS.no_bid;
        yesAsk = obS.yes_ask;
      }
    }

    if (noBid !== null && yesAsk === null) yesAsk = 100 - noBid;
    if (yesBid !== null && noAsk === null) noAsk = 100 - yesBid;

    const closeIso = new Date(closeMs).toISOString();
    const curSpreadCents = yesAsk !== null && yesBid !== null ? Math.max(0, yesAsk - yesBid) : null;
    const spreadTxt = curSpreadCents !== null ? ` | Spread: ${curSpreadCents}¢` : "";
    this.lastMarketInfo = `${ticker} | Falta: ${minutesLeft.toFixed(1)}m | YES Ask: ${yesAsk}¢ (Bid ${yesBid}¢) | NO Ask: ${noAsk}¢ (Bid ${noBid}¢)${spreadTxt}`;
    this.lastMarketData = {
      ticker,
      close_time: closeIso,
      minutes_left: Number(minutesLeft.toFixed(2)),
      yes_ask: yesAsk,
      no_ask: noAsk,
      yes_bid: yesBid,
      no_bid: noBid,
    };

    const prefetchedPos = extPosRes.status === "fulfilled" ? extPosRes.value : undefined;
    const positionsJustSynced = Array.isArray(prefetchedPos);
    await this.syncExternalPositions(client, cfg, prefetchedPos, true);
    // Run settlements/fills history sync strictly in the background so it NEVER delays TP/SL or entry execution!
    this.syncSettlements(client, cfg).catch(() => {});

    await this.manageSavedPositions(client, cfg, ticker, yesBid, noBid, {
      prefetchedTpOrders,
      positionsJustSynced,
      currentSpreadCents: curSpreadCents,
    });

    const targetPrice = extractTargetPrice(market);
    const todaySpend = getTodaySpend(cfg.mode, this.userId);
    const maxDailyCapTick = Number(cfg.max_daily_spend_usd || 0);
    const remainingDaily = maxDailyCapTick > 0 ? Math.max(0, maxDailyCapTick - todaySpend) : 1_000_000;

    const analysis = await analyzeMarket({
      series_ticker: series,
      ticker,
      cfg,
      target_price: targetPrice,
      yes_is_above: marketYesIsAbove(market),
      minutes_left: minutesLeft,
      yes_ask: yesAsk,
      no_ask: noAsk,
      yes_bid: yesBid,
      no_bid: noBid,
      balance_usd: balance,
      remaining_daily_usd: remainingDaily,
      open_position: this.openPositions[ticker] || null,
    });
    const liveMinutesLeftAfterAnalysis = Number(Math.max(0, (closeMs - Date.now()) / 60_000).toFixed(2));
    this.lastAnalysis = {
      ...analysis,
      minutes_left: liveMinutesLeftAfterAnalysis,
      close_time: closeIso,
      yes_ask: yesAsk,
      no_ask: noAsk,
      yes_bid: yesBid,
      no_bid: noBid,
    };

    // Evaluate optimal strategy profile for the current real-time market regime
    const spreadCents =
      yesAsk !== null && yesBid !== null ? Math.max(0, yesAsk - yesBid) : (analysis?.spread_cents ?? null);
    const spotPx = Number(analysis?.price ?? 0);
    const atrPctVal = Number(analysis?.atr_pct ?? 0);
    const distAtrRatio =
      targetPrice && spotPx > 0 && atrPctVal > 0
        ? Math.abs(((spotPx - targetPrice) / targetPrice) * 100) / atrPctVal
        : null;
    const autoDecision = selectBestProfileForMarket({
      regime: analysis?.regime,
      macro_60m_score: analysis?.macro_60m_score,
      macro_60m_label: analysis?.macro_60m_label,
      atr_pct: analysis?.atr_pct,
      spread_cents: spreadCents,
      rsi: analysis?.rsi,
      bb_pos: analysis?.bb_pos,
      vol_ratio: analysis?.vol_ratio,
      minutes_left: minutesLeft,
      yes_ask: yesAsk,
      no_ask: noAsk,
      dist_atr_ratio: distAtrRatio,
      ai_available: Boolean((process.env.GEMINI_API_KEY || "").trim()),
      balance_usd: balance,
    });
    this.lastAutoProfileDecision = autoDecision;

    if (
      Number(cfg.auto_select_profile || 0) === 1 &&
      Object.keys(this.openPositions).length === 0 &&
      Date.now() - this.lastAutoProfileSwitchTs >= 180_000
    ) {
      const currentKey = detectActivePresetKey(cfg);
      if (autoDecision.recommended_key !== currentKey && autoDecision.confidence >= 68) {
        const patch = extractAdaptivePresetPatch(autoDecision.recommended_key);
        if (Object.keys(patch).length > 0) {
          saveConfig(patch, this.userId);
          Object.assign(cfg, patch);
          this.lastAutoProfileSwitchTs = Date.now();
          logEvent(
            "INFO",
            `Auto-Perfil adaptó estrategia a "${autoDecision.label}" (${autoDecision.market_condition_es} · ${autoDecision.confidence}%): ${autoDecision.reason_es}`,
            this.userId
          );
        }
      }
    }

    if (cfg.strategy_mode === "copilot_manual") {
      this.pauseReason = "";
      return;
    }
    if (this.closeOnly) {
      this.pauseReason = this.autoCloseOnlyDay ? "Meta diaria alcanzada · Reanuda automáticamente mañana." : "Modo Solo Cerrar activo (manual).";
      return;
    }

    const nowTs = Date.now() / 1000;
    if (nowTs < this.lossStreakPauseUntil) {
      const remS = Math.max(1, Math.trunc(this.lossStreakPauseUntil - nowTs));
      this.pauseReason = `Pausa ${Math.floor(remS / 60)}m ${String(remS % 60).padStart(2, "0")}s tras 2 SL seguidos. Reanuda solo.`;
      this.streakPaused = true;
      return;
    } else if (this.streakPaused) {
      this.streakPaused = false;
      logEvent("INFO", "▶️ Pausa temporal tras 2 SL finalizada: reanudando entradas automáticamente.", this.userId);
    }

    const maxLoss = Number(cfg.max_daily_loss_usd ?? 20);
    const maxProfit = Number(cfg.max_daily_profit_usd ?? 0);
    if (maxLoss > 0 || maxProfit > 0) {
      const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
      if (maxProfit > 0 && todayPnl >= Math.abs(maxProfit)) {
        this.pauseReason = `Meta diaria alcanzada (+$${todayPnl.toFixed(2)}). Reanuda mañana.`;
        if (this.dailyProfitHitDay !== localDayKey) {
          this.dailyProfitHitDay = localDayKey;
          this.autoCloseOnlyDay = localDayKey;
          this.closeOnly = true;
          logEvent("TRADE", `🎯 Meta de ganancia diaria alcanzada (+$${todayPnl.toFixed(2)} >= +$${maxProfit.toFixed(2)}): pausa temporal hasta mañana.`, this.userId);
        }
        return;
      }
      if (maxLoss > 0 && todayPnl <= -Math.abs(maxLoss)) {
        this.pauseReason = `Límite pérdida diaria ($${todayPnl.toFixed(2)}). Reanuda mañana.`;
        if (this.dailyLossHitDay !== localDayKey) {
          this.dailyLossHitDay = localDayKey;
          logEvent("WARN", `🛑 Límite de pérdida diaria alcanzado ($${todayPnl.toFixed(2)} <= -$${Math.abs(maxLoss).toFixed(2)}): pausa temporal hasta mañana.`, this.userId);
        }
        return;
      }
    }

    const maxSpendCfg = Number(cfg.max_daily_spend_usd || 0);
    if (maxSpendCfg > 0 && todaySpend >= maxSpendCfg) {
      this.pauseReason = `Límite gasto diario ($${todaySpend.toFixed(2)}/$${maxSpendCfg.toFixed(0)}). Reanuda mañana.`;
      if (this.dailySpendHitDay !== localDayKey) {
        this.dailySpendHitDay = localDayKey;
        logEvent("WARN", `🛑 Límite de gasto diario alcanzado ($${todaySpend.toFixed(2)}/$${maxSpendCfg.toFixed(2)}): pausa temporal hasta mañana.`, this.userId);
      }
      return;
    }

    this.pauseReason = "";

    const multiScanEnabled = Number(cfg.multi_series_scan || 0) === 1;
    const maxTotalPos = Math.max(1, Math.min(4, Math.trunc(Number(cfg.max_total_open_positions ?? 2))));
    const stratCur = cfg.strategy_mode || "ai_quant_hybrid";
    const computeWindowBounds = () => {
      let minL = Number(cfg.min_minutes_left);
      let maxL = Number(cfg.max_minutes_left);
      if (stratCur === "smart_15m_automaton") {
        minL = Math.min(minL, 1.0);
        maxL = Math.max(maxL, 14.5);
      } else if (stratCur === "endgame_safe") {
        minL = Math.max(0.3, Number(cfg.min_minutes_left ?? 0.45));
        maxL = Math.min(2.5, Math.max(0.95, Number(cfg.max_minutes_left ?? 1.5)));
      }
      return [minL, maxL] as const;
    };
    const [effMinLeft, effMaxLeft] = computeWindowBounds();
    const cooldownS = Math.max(0, Math.trunc(Number(cfg.reentry_cooldown_sec ?? 60)));

    interface EntryCandidate {
      series: string;
      ticker: string;
      minutesLeft: number;
      yesAsk: number | null;
      noAsk: number | null;
      yesBid: number | null;
      noBid: number | null;
      obFetchedAtMs: number;
      obSummary: OrderbookLevelsLike | null;
      analysis: any;
      edgeScore: number;
    }

    const buildScanItem = (sCode: string, tkCode: string, mLeft: number, yA: number | null, nA: number | null, spC: number | null, an: any): MultiScanItem => {
      const eY = Number(an?.edge_yes_cents ?? 0);
      const eN = Number(an?.edge_no_cents ?? 0);
      const bestSide: "yes" | "no" = eY >= eN ? "yes" : "no";
      return {
        series: sCode,
        asset: String(an?.asset || sCode.replace(/^KX|15M$/g, "")),
        ticker: tkCode,
        minutes_left: Number(mLeft.toFixed(2)),
        yes_ask: yA,
        no_ask: nA,
        spread_cents: spC,
        decision: (an?.decision === "yes" || an?.decision === "no") ? an.decision : "wait",
        best_side: bestSide,
        best_edge_cents: Number(Math.max(eY, eN).toFixed(1)),
        confluence_score: Number(an?.confluence_score ?? 0),
        regime: String(an?.regime || "--"),
        target_usd: Number(an?.sizing_target_usd ?? 0),
        has_open_position: Boolean(this.openPositions[tkCode]),
      };
    };

    const candidates: EntryCandidate[] = [];
    const scanSummary: MultiScanItem[] = [
      buildScanItem(series.toUpperCase(), ticker, minutesLeft, yesAsk, noAsk, curSpreadCents, analysis),
    ];

    const primaryEdge = analysis.decision === "yes" ? Number(analysis.edge_yes_cents ?? 0) : Number(analysis.edge_no_cents ?? 0);
    candidates.push({
      series: series.toUpperCase(),
      ticker,
      minutesLeft,
      yesAsk,
      noAsk,
      yesBid,
      noBid,
      obFetchedAtMs,
      obSummary: latestObSummary,
      analysis,
      edgeScore: primaryEdge + Number(analysis.confluence_score ?? 0) * 0.35,
    });

    // Multi-Market 4x Simultaneous Scanner: evaluate the remaining 15m crypto series in parallel and pick highest +EV
    if (multiScanEnabled) {
      const otherSeries = ALL_CRYPTO_15M_SERIES.filter((s) => s !== series.toUpperCase());
      const fastScanCfg: BotConfig = {
        ...cfg,
        strategy_mode:
          cfg.strategy_mode === "ai_gemini" || cfg.strategy_mode === "ai_quant_hybrid"
            ? "pro_context"
            : cfg.strategy_mode,
      };
      const otherResults = await Promise.allSettled(
        otherSeries.map(async (sCode) => {
          const mkt = await this.getActiveMarketFast(client, sCode, false);
          if (!mkt?.ticker) return null;
          const cMs = parseIsoMs(mkt.close_time || mkt.expiration_time);
          if (!cMs || cMs <= Date.now()) return null;
          const tk = String(mkt.ticker);
          const mLeft = (cMs - Date.now()) / 60_000;
          client.ensureWsStream([tk], () => this.triggerWsFillSync());
          const { summary: obS } = await client.getLiveOrderbookSummaryFast(tk, 3);
          const fetchedMs = Date.now();
          let yBid = obS.yes_bid ?? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars");
          let nBid = obS.no_bid ?? centsFromMarket(mkt, "no_bid", "no_bid_dollars");
          let yAsk = obS.yes_ask ?? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars");
          let nAsk = obS.no_ask ?? centsFromMarket(mkt, "no_ask", "no_ask_dollars");
          if (nBid !== null && yAsk === null) yAsk = 100 - nBid;
          if (yBid !== null && nAsk === null) nAsk = 100 - yBid;
          const sp = yAsk !== null && yBid !== null ? Math.max(0, yAsk - yBid) : null;

          const an = await analyzeMarket({
            series_ticker: sCode,
            ticker: tk,
            cfg: fastScanCfg,
            target_price: extractTargetPrice(mkt),
            yes_is_above: marketYesIsAbove(mkt),
            minutes_left: mLeft,
            yes_ask: yAsk,
            no_ask: nAsk,
            yes_bid: yBid,
            no_bid: nBid,
            balance_usd: balance,
            remaining_daily_usd: remainingDaily,
            open_position: this.openPositions[tk] || null,
          });
          return { sCode, mkt, tk, mLeft, yAsk, nAsk, yBid, nBid, sp, fetchedMs, obS, an };
        })
      );

      for (const r of otherResults) {
        if (r.status === "fulfilled" && r.value) {
          const v = r.value;
          scanSummary.push(buildScanItem(v.sCode, v.tk, v.mLeft, v.yAsk, v.nAsk, v.sp, v.an));
          const decEdge = v.an.decision === "yes" ? Number(v.an.edge_yes_cents ?? 0) : Number(v.an.edge_no_cents ?? 0);
          candidates.push({
            series: v.sCode,
            ticker: v.tk,
            minutesLeft: v.mLeft,
            yesAsk: v.yAsk,
            noAsk: v.nAsk,
            yesBid: v.yBid,
            noBid: v.nBid,
            obFetchedAtMs: v.fetchedMs,
            obSummary: v.obS,
            analysis: v.an,
            edgeScore: decEdge + Number(v.an.confluence_score ?? 0) * 0.35,
          });
        }
      }
      scanSummary.sort((a, b) => b.best_edge_cents - a.best_edge_cents);
    }
    this.lastMultiScan = scanSummary;

    if (multiScanEnabled && Object.keys(this.openPositions).length >= maxTotalPos) {
      return;
    }

    // Filter actionable candidates passing all execution & risk gates, then pick highest net +EV score
    const eligible = candidates
      .filter((c) => {
        const dec = c.analysis?.decision;
        if (dec !== "yes" && dec !== "no") return false;
        if (c.minutesLeft < effMinLeft || c.minutesLeft > effMaxLeft) return false;
        if (this.openPositions[c.ticker]) return false;
        if (cooldownS > 0 && nowTs - (this.lastCloseTs[c.ticker] || 0) < cooldownS) return false;
        if (getMarketTradeCount(cfg.mode, c.ticker, this.userId) >= Math.trunc(Number(cfg.max_trades_per_market))) return false;
        const aPx = dec === "yes" ? c.yesAsk : c.noAsk;
        const bPx = dec === "yes" ? c.yesBid : c.noBid;
        if (aPx === null || bPx === null || aPx < cfg.min_price_cents || aPx > cfg.max_price_cents) return false;
        if (aPx < bPx || aPx - bPx > Math.trunc(Number(cfg.max_spread_cents ?? 6))) return false;
        return true;
      })
      .sort((a, b) => b.edgeScore - a.edgeScore);

    if (!eligible.length) return;
    const chosen = eligible[0];
    const execTicker = chosen.ticker;
    const execAnalysis = chosen.analysis;
    const decision: "yes" | "no" = execAnalysis.decision;

    let askPrice = (decision === "yes" ? chosen.yesAsk : chosen.noAsk)!;
    const bidPrice = (decision === "yes" ? chosen.yesBid : chosen.noBid)!;
    let execObSummary: OrderbookLevelsLike | null = chosen.obSummary;

    const aiPred = execAnalysis.ai_prediction;
    const aiMult =
      aiPred && typeof aiPred.suggested_contracts_mult === "number" && (stratCur === "ai_quant_hybrid" || stratCur === "ai_gemini")
        ? Math.max(0.5, Math.min(1.5, aiPred.suggested_contracts_mult))
        : 1;
    const fairSideProb =
      decision === "yes"
        ? Number(execAnalysis?.fair_yes_cents ?? (Number(execAnalysis?.prob_models?.ensemble ?? 0.5) * 100)) / 100
        : Number(execAnalysis?.fair_no_cents ?? ((1 - Number(execAnalysis?.prob_models?.ensemble ?? 0.5)) * 100)) / 100;

    let res: any = {};
    let orderObj: any = {};
    let filled = 0;

    // Pre-Entry Anti-Slippage Guard: if analyzeMarket/AI took >180ms, re-check live top-3 orderbook (WS or HTTP)
    // right before sending BUY so we NEVER overpay if price jumped, and capture cheaper fills if it dipped.
    let freshBid = bidPrice;
    if (Date.now() - chosen.obFetchedAtMs > 180) {
      const { summary: freshS } = await client.getLiveOrderbookSummaryFast(execTicker, 3);
      execObSummary = freshS;
      const liveAsk = decision === "yes" ? freshS.yes_ask : freshS.no_ask;
      const liveBid = decision === "yes" ? freshS.yes_bid : freshS.no_bid;
      const fairSideCents = fairSideProb * 100;
      const guard = evaluateFreshEntryPrice({
        plannedAsk: askPrice,
        liveAsk,
        liveBid,
        minPriceCents: Number(cfg.min_price_cents),
        maxPriceCents: Number(cfg.max_price_cents),
        maxSpreadCents: Math.trunc(Number(cfg.max_spread_cents ?? 6)),
        fairSideCents,
        minEdgeCents: Number(cfg.min_edge_cents ?? 5),
        maxDriftCents: 1,
      });
      if (!guard.allowed) {
        logEvent("INFO", `Protección anti-slippage en ${execTicker} (${decision.toUpperCase()}): ${guard.reason}`, this.userId);
        return;
      }
      askPrice = guard.execAsk;
      if (liveBid !== null) freshBid = liveBid;
    }

    const sizing = computeDynamicPositionSize({
      sizingMode: (cfg.sizing_mode || "pct_balance") as SizingMode,
      orderSizePct: Number(cfg.order_size_pct ?? 4),
      orderSizeUsd: Number(cfg.order_size_usd ?? 100),
      contractsPerTrade: Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(Number(cfg.contracts_per_trade || 3)))),
      maxOrderUsd: Math.min(HARD_MAX_ORDER_USD, Math.max(1, Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD))),
      useKelly: Boolean(Number(cfg.use_kelly ?? 1)),
      kellyFraction: Number(cfg.kelly_fraction ?? 0.25),
      fairProb: fairSideProb,
      priceCents: askPrice,
      balanceUsd: balance,
      remainingDailyUsd: remainingDaily,
      aiContractsMult: aiMult,
      profileRiskMult: getActiveProfileRiskMult(cfg),
    });
    let contracts = sizing.contracts;
    if (contracts < 1 || (maxSpendCfg > 0 && todaySpend >= maxSpendCfg)) return;

    const useMaker = Boolean(Number(cfg.maker_entry || 0)) && askPrice - freshBid >= 2;
    if (useMaker) {
      const makerPx = Math.min(askPrice - 1, freshBid + 1);
      const makerTimeout = Math.max(4, Math.min(30, Math.trunc(Number(cfg.maker_timeout_sec || 10))));
      res = await client.placeRestingBuyOrder(execTicker, decision, contracts, makerPx);
      const mOid = res.order_id;
      filled = res.filled || 0;
      const deadline = Date.now() + makerTimeout * 1000;
      while (mOid && filled < contracts && Date.now() < deadline && this.running) {
        await new Promise((r) => setTimeout(r, 250));
        orderObj = await client.getOrder(mOid);
        const rawF = orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? 0;
        filled = Math.trunc(Number(rawF || 0));
        const stM = String(orderObj.status || "").toLowerCase();
        if (filled >= contracts || stM === "executed" || stM === "canceled") break;
      }
      if (mOid && filled < contracts) {
        await client.cancelOrder(mOid, { marketTicker: execTicker, exchangeIndex: res.exchange_index ?? -1 });
      }
      if (filled <= 0) {
        logEvent("INFO", `Entrada Maker expirada (0/${contracts}) en ${execTicker} @ ${makerPx}¢ tras ${makerTimeout}s.`, this.userId);
        return;
      }
      askPrice = makerPx;
    } else {
      const liqPlan = planLiquidityProtectedOrder({
        desiredContracts: contracts,
        side: decision,
        targetAskCents: askPrice,
        orderbook: execObSummary,
        guardMode: (cfg.liquidity_guard_mode || "maker_overflow") as LiquidityGuardMode,
        maxBookImpactCents: Math.trunc(Number(cfg.max_book_impact_cents ?? 1)),
      });

      if (liqPlan.iocContracts <= 0 && liqPlan.makerContracts <= 0) {
        logEvent(
          "INFO",
          `Protección anti-barrido pausó entrada en ${execTicker}: liquidez insuficiente en Ask ${askPrice}¢ (libro=${liqPlan.availableAtAsk} ct).`,
          this.userId
        );
        return;
      }

      if (liqPlan.iocContracts > 0) {
        res = await client.placeLimitOrder(execTicker, decision, liqPlan.iocContracts, liqPlan.iocPriceCents, 0);
        const rawResp = res.response || {};
        orderObj = rawResp.order || rawResp;
        filled = res.filled;
        askPrice = liqPlan.iocPriceCents;
      }

      // Overflow excess contracts into a resting Limit Maker order (no book sweeping, 1.75% maker fee)
      const overflowContracts =
        liqPlan.guardMode === "maker_overflow" && liqPlan.wasProtected
          ? Math.max(0, contracts - filled)
          : liqPlan.makerContracts;
      if (overflowContracts > 0 && liqPlan.guardMode === "maker_overflow") {
        try {
          const makerRes = await client
            .placeOrderFast({
              ticker: execTicker,
              side: decision,
              action: "buy",
              count: overflowContracts,
              priceCents: liqPlan.makerPriceCents,
              orderType: "limit",
              postOnly: true,
            })
            .catch(async () =>
              client.placeOrderFast({
                ticker: execTicker,
                side: decision,
                action: "buy",
                count: overflowContracts,
                priceCents: liqPlan.makerPriceCents,
                orderType: "limit",
                postOnly: false,
              })
            );
          const makerImmediateFill = makerRes.filled || 0;
          if (makerImmediateFill > 0) {
            filled += makerImmediateFill;
          }
          logEvent(
            "INFO",
            `Protección anti-barrido en ${execTicker}: ${filled}x llenados IOC + ${Math.max(0, overflowContracts - makerImmediateFill)}x Limit Maker @ ${liqPlan.makerPriceCents}¢ (profundidad Ask=${liqPlan.availableAtAsk} ct).`,
            this.userId
          );
          if (filled <= 0 && makerRes.order_id) {
            return;
          }
        } catch (mErr: any) {
          logEvent("WARN", `Remanente Limit Maker no colocado (${overflowContracts}x @ ${liqPlan.makerPriceCents}¢): ${formatKalshiErrorMessage(mErr)}`, this.userId);
        }
      } else if (liqPlan.wasProtected && liqPlan.guardMode === "cap_to_book") {
        logEvent(
          "INFO",
          `Protección anti-barrido recortó orden en ${execTicker} de ${contracts}x a ${liqPlan.iocContracts}x según liquidez del libro (${liqPlan.availableWithinImpact} ct).`,
          this.userId
        );
      }

      if (filled <= 0) {
        logEvent("WARN", `Orden IOC no llenada (0/${liqPlan.iocContracts || contracts}) en ${execTicker} @ ${askPrice}¢ (${res.latency_ms || 0}ms)`, this.userId);
        return;
      }
    }

    const avgPriceCents = parseFillPriceCents(orderObj.average_fill_price, decision, res.avg_price_cents || askPrice);
    const realCost = (avgPriceCents / 100) * filled;
    this.lastBalanceTs = 0;

    // Persist 5-model probability predictions on entry for Empirical Brier Calibration
    const pm = execAnalysis?.prob_models;
    const modelProbs = pm
      ? {
          ensemble: Number(pm.ensemble ?? 0.5),
          student_t_jumps: Number(pm.student_t_jumps ?? 0.5),
          parkinson_drift: Number(pm.parkinson_drift ?? 0.5),
          mean_reversion_ou: Number(pm.mean_reversion_ou ?? 0.5),
          gbm_classic: Number(pm.gbm_classic ?? 0.5),
        }
      : undefined;
    const predProbYes = Number(
      aiPred?.fair_prob_yes ?? pm?.fair_prob_yes ?? (Number(execAnalysis?.fair_yes_cents ?? 50) / 100)
    );

    const multiTag = multiScanEnabled && chosen.series !== series.toUpperCase() ? `[MULTI-4X ${chosen.series}] ` : "";
    recordTrade({
      mode: cfg.mode,
      ticker: execTicker,
      side: decision,
      contracts: filled,
      price_cents: avgPriceCents,
      cost_usd: realCost,
      client_order_id: res.client_order_id || "",
      order_id: res.order_id || "",
      reason: `${multiTag}${execAnalysis.reason || ""}`,
      user_id: this.userId,
      predicted_prob_yes: predProbYes,
      model_probs: modelProbs,
    });
    this.openPositions[execTicker] = { side: decision, entry_cents: avgPriceCents, contracts: filled };
    savePosition(cfg.mode, execTicker, decision, avgPriceCents, filled, { user_id: this.userId });

    const isAutomaton = cfg.strategy_mode === "smart_15m_automaton";
    const isAiStrat = cfg.strategy_mode === "ai_quant_hybrid" || cfg.strategy_mode === "ai_gemini";
    let tpCfg = isAutomaton ? Math.trunc(execAnalysis.phase_tp_cents ?? cfg.tp_cents ?? 0) : Math.trunc(cfg.tp_cents ?? 0);
    let slCfg = isAutomaton ? Math.trunc(execAnalysis.phase_sl_cents ?? cfg.sl_cents ?? 0) : Math.trunc(cfg.sl_cents ?? 0);
    if (isAiStrat && aiPred) {
      if (tpCfg > 0 && aiPred.recommended_tp_cents >= 8 && aiPred.recommended_tp_cents <= 30) {
        tpCfg = Math.round((tpCfg + aiPred.recommended_tp_cents) / 2);
      }
      if (slCfg > 0 && aiPred.recommended_sl_cents >= 8 && aiPred.recommended_sl_cents <= 30) {
        slCfg = Math.round((slCfg + aiPred.recommended_sl_cents) / 2);
      }
    }
    if (isAutomaton || isAiStrat) {
      this.openPositions[execTicker].tp_cents = tpCfg;
      this.openPositions[execTicker].sl_cents = slCfg;
    }
    if (tpCfg > 0) {
      const tpTarget = Math.min(99, avgPriceCents + tpCfg);
      try {
        const tpRes = await client.placeRestingSellOrder(execTicker, decision, filled, tpTarget);
        if (tpRes.order_id) {
          this.openPositions[execTicker].tp_order_id = tpRes.order_id;
          this.openPositions[execTicker].tp_price = tpTarget;
          savePosition(cfg.mode, execTicker, decision, avgPriceCents, filled, {
            user_id: this.userId,
            tp_order_id: tpRes.order_id,
            tp_price: tpTarget,
          });
          logEvent("INFO", `TP Maker colocado en libro: ${filled}x ${decision.toUpperCase()} en ${execTicker} @ ${tpTarget}¢ (${tpRes.latency_ms}ms)`, this.userId);
        }
      } catch (tpErr: any) {
        logEvent("WARN", `No se pudo colocar TP Maker en ${execTicker}: ${tpErr?.message || tpErr}`, this.userId);
      }
    }
    logEvent("TRADE", `[${cfg.mode.toUpperCase()}] COMPRA REAL ${filled}x ${decision.toUpperCase()} en ${execTicker} @ ${avgPriceCents}¢ ($${realCost.toFixed(2)}) · ${res.latency_ms}ms | ${multiTag}${execAnalysis.reason || ""}`, this.userId);
  }

  private async checkTpSl(
    client: KalshiClient,
    cfg: BotConfig,
    ticker: string,
    yesBid: number | null,
    noBid: number | null,
    opts: { prefetchedTpOrder?: any; positionsJustSynced?: boolean; spreadCents?: number | null } = {}
  ): Promise<void> {
    const pos = this.openPositions[ticker];
    if (!pos) return;
    const isAuto = cfg.strategy_mode === "smart_15m_automaton";
    let tp = Math.trunc(pos.tp_cents ?? cfg.tp_cents ?? 0);
    let sl = Math.trunc(pos.sl_cents ?? cfg.sl_cents ?? 0);
    if (isAuto && ticker === this.lastMarketData?.ticker && this.lastMarketData?.minutes_left != null) {
      const mLeft = Number(this.lastMarketData.minutes_left);
      const baseTp = Math.trunc(cfg.tp_cents || 0);
      const baseSl = Math.trunc(cfg.sl_cents || 0);
      if (mLeft <= 2.5) {
        tp = baseTp > 0 ? Math.min(baseTp, 9) : 0;
        sl = baseSl > 0 ? Math.min(baseSl, 9) : 0;
      } else if (mLeft > 11.5) {
        tp = baseTp > 0 ? Math.min(baseTp, 12) : 0;
        sl = baseSl > 0 ? Math.min(baseSl, 10) : 0;
      } else {
        tp = baseTp > 0 ? Math.max(baseTp, 18) : 0;
        sl = baseSl > 0 ? Math.max(baseSl, 16) : 0;
      }
    }

    const { side, entry_cents: entry, contracts } = pos;
    const tpOid = pos.tp_order_id;
    let tpCheckFailed = false;
    if (tpOid) {
      try {
        // Reuse parallel prefetched TP order (0 extra RTT!) when available
        const ordData = opts.prefetchedTpOrder ?? (await client.getOrder(tpOid));
        const rawF = ordData.fill_count_fp ?? ordData.fill_count ?? ordData.filled_count ?? 0;
        const filledM = Math.trunc(Number(rawF || 0));
        const statusM = String(ordData.status || "").toLowerCase();
        if (filledM > 0 && (filledM >= contracts || statusM === "executed" || statusM === "canceled")) {
          const tpFallback = Math.trunc(pos.tp_price || entry + tp);
          const tpExec = parseFillPriceCents(ordData.average_fill_price, side, tpFallback);
          const diffM = tpExec - entry;
          const { feesUsd: feesM, netUsd: pnlM } = calcNetClosePnlUsd(entry, tpExec, filledM, true, false);
          const payoutM = Number(((tpExec * filledM) / 100).toFixed(2));
          if (filledM >= contracts) {
            delete this.openPositions[ticker];
            deletePosition(cfg.mode, ticker, this.userId);
          } else {
            pos.contracts = contracts - filledM;
            delete pos.tp_order_id;
            savePosition(cfg.mode, ticker, side, entry, contracts - filledM, {
              user_id: this.userId,
              trail_armed: Boolean(pos.trail_armed),
              be_armed: Boolean(pos.be_armed),
              is_external: Boolean(pos.external),
            });
          }
          recordTrade({
            mode: cfg.mode,
            ticker,
            side: `${side} (TP)`,
            contracts: filledM,
            price_cents: tpExec,
            cost_usd: 0.0,
            client_order_id: tpOid,
            order_id: tpOid,
            reason: `TAKE PROFIT MAKER ${diffM >= 0 ? "+" : ""}${diffM}¢ | Entrada ${entry}¢ -> Salida ${tpExec}¢ | Cobro $${payoutM.toFixed(2)} | Fees ~$${feesM.toFixed(2)} | PnL neto ${pnlM >= 0 ? "+" : ""}${pnlM.toFixed(2)} USD`,
            pnl_usd: pnlM,
            user_id: this.userId,
          });
          this.lastCloseTs[ticker] = Date.now() / 1000;
          this.consecutiveSl = 0;
          logEvent("TRADE", `TAKE PROFIT MAKER ${diffM >= 0 ? "+" : ""}${diffM}¢ en ${ticker} (${filledM}x ${side.toUpperCase()} vendido @ ${tpExec}¢ | PnL neto ${pnlM >= 0 ? "+" : ""}${pnlM.toFixed(2)} USD)`, this.userId);
          return;
        } else if (statusM === "canceled" && filledM === 0) {
          delete pos.tp_order_id;
          delete pos.tp_price;
          savePosition(cfg.mode, ticker, side, entry, contracts, {
            user_id: this.userId,
            trail_armed: Boolean(pos.trail_armed),
            be_armed: Boolean(pos.be_armed),
            is_external: Boolean(pos.external),
          });
        }
      } catch {
        tpCheckFailed = true;
      }
    }

    const nowTs = Date.now() / 1000;
    // Skip redundant getPositionCount RTT when getOpenPositions("") already ran in this tick!
    if (!opts.positionsJustSynced && !tpCheckFailed && nowTs - (this.lastPosSync[ticker] || 0) >= 3) {
      this.lastPosSync[ticker] = nowTs;
      if ((await client.getPositionCount(ticker)) === 0) {
        if (pos.tp_order_id) {
          await client.cancelOrder(pos.tp_order_id, { marketTicker: ticker });
          delete pos.tp_order_id;
        }
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
        this.lastCloseTs[ticker] = nowTs;
        logEvent("INFO", `Posición ${ticker} cerrada en Kalshi: removida del panel.`, this.userId);
        return;
      }
    }

    if (tp <= 0 && sl <= 0) return;

    const rawBid = side === "yes" ? yesBid : noBid;
    if (rawBid === null || rawBid <= 1 || rawBid >= 99) return;
    const currentBid = Math.trunc(rawBid);
    const diff = currentBid - entry;

    const prot = calcExitProtectionLevels(tp);
    if (prot.enabled) {
      if (diff >= prot.trailArm && !pos.trail_armed) {
        pos.trail_armed = true;
        pos.be_armed = true;
        savePosition(cfg.mode, ticker, side, entry, contracts, {
          user_id: this.userId,
          tp_order_id: pos.tp_order_id || "",
          tp_price: pos.tp_price || 0,
          trail_armed: true,
          be_armed: true,
          is_external: Boolean(pos.external),
        });
        logEvent("INFO", `Trailing Stop activado en ${ticker} (+${diff}¢): asegurando piso en +${prot.trailFloor}¢ (${entry + prot.trailFloor}¢).`, this.userId);
      } else if (diff >= prot.beArm && !pos.be_armed) {
        pos.be_armed = true;
        savePosition(cfg.mode, ticker, side, entry, contracts, {
          user_id: this.userId,
          tp_order_id: pos.tp_order_id || "",
          tp_price: pos.tp_price || 0,
          trail_armed: Boolean(pos.trail_armed),
          be_armed: true,
          is_external: Boolean(pos.external),
        });
        logEvent("INFO", `Break-Even activado en ${ticker} (+${diff}¢): protegiendo piso neto en +${prot.beFloor}¢ (${entry + prot.beFloor}¢).`, this.userId);
      }
    }

    const trailHit = prot.enabled && Boolean(pos.trail_armed) && diff <= prot.trailFloor;
    const beHit = prot.enabled && Boolean(pos.be_armed) && !pos.trail_armed && diff <= prot.beFloor;
    let trigger: "TP" | "TRAIL" | "BE" | "SL" | null = null;
    if (tp > 0 && diff >= tp) trigger = "TP";
    else if (trailHit) trigger = "TRAIL";
    else if (beHit) trigger = "BE";
    else if (sl > 0 && diff <= -sl) trigger = "SL";

    if (!trigger || ((trigger === "SL" || trigger === "BE") && currentBid <= 2)) return;

    const slRetries = Math.trunc(pos._sl_retries || 0);
    const slipSchedule = buildExitSlippageSchedule(trigger, opts.spreadCents);
    const effSlip = slipSchedule[Math.min(slRetries, slipSchedule.length - 1)];

    if (pos.tp_order_id) {
      await client.cancelOrder(pos.tp_order_id, { marketTicker: ticker });
      delete pos.tp_order_id;
      delete pos.tp_price;
    }

    let res: any = {};
    try {
      try {
        res = await client.sellPosition(ticker, side, contracts, currentBid, effSlip);
      } catch (firstErr: any) {
        if (/insufficient|lock|position/i.test(String(firstErr?.message || ""))) {
          await new Promise((r) => setTimeout(r, 40));
          res = await client.sellPosition(ticker, side, contracts, currentBid, effSlip);
        } else {
          throw firstErr;
        }
      }
    } catch (sellErr: any) {
      pos._sl_retries = slRetries + 1;
      if (nowTs - (pos._last_exit_warn_ts || 0) >= 8) {
        pos._last_exit_warn_ts = nowTs;
        logEvent("WARN", `Error temporal ejecutando ${trigger} en ${ticker} @ ${currentBid}¢: ${formatKalshiErrorMessage(sellErr)}`, this.userId);
      }
      return;
    }

    const rawResp = res.response || {};
    const orderObj = rawResp.order || rawResp;
    const rawFilled = orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? orderObj.taker_fill_count ?? 0;
    const filled = Math.trunc(Number(rawFilled || 0));
    if (filled <= 0) {
      if (trigger === "SL" || trigger === "TRAIL" || trigger === "BE") pos._sl_retries = slRetries + 1;
      if (nowTs - (pos._last_exit_warn_ts || 0) >= 10) {
        pos._last_exit_warn_ts = nowTs;
        logEvent("WARN", `${trigger} no llenado (0/${contracts}) en ${ticker} @ ${currentBid}¢ (slip ${effSlip}¢), reintentando.`, this.userId);
      }
      return;
    }

    delete pos._sl_retries;
    delete pos._last_exit_warn_ts;

    if (filled >= contracts) {
      delete this.openPositions[ticker];
      deletePosition(cfg.mode, ticker, this.userId);
    } else {
      pos.contracts = contracts - filled;
      savePosition(cfg.mode, ticker, side, entry, contracts - filled, {
        user_id: this.userId,
        tp_order_id: pos.tp_order_id || "",
        tp_price: pos.tp_price || 0,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
      });
    }

    const execCents = parseFillPriceCents(orderObj.average_fill_price, side, currentBid);
    const realDiff = execCents - entry;
    const { feesUsd, netUsd: pnlUsd } = calcNetClosePnlUsd(entry, execCents, filled, false, false);
    const payoutUsd = Number(((execCents * filled) / 100).toFixed(2));
    const trigLabel = trigger === "TP" ? "TAKE PROFIT" : trigger === "TRAIL" ? "TRAILING STOP" : trigger === "BE" ? "BREAK-EVEN" : "STOP LOSS";
    recordTrade({
      mode: cfg.mode,
      ticker,
      side: `${side} (${trigger})`,
      contracts: filled,
      price_cents: execCents,
      cost_usd: 0.0,
      client_order_id: res.client_order_id || "",
      order_id: res.order_id || "",
      reason: `${trigLabel} ${realDiff >= 0 ? "+" : ""}${realDiff}¢ | Entrada ${entry}¢ -> Salida ${execCents}¢ | Cobro $${payoutUsd.toFixed(2)} | Fees ~$${feesUsd.toFixed(2)} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD`,
      pnl_usd: pnlUsd,
      user_id: this.userId,
    });
    this.lastCloseTs[ticker] = Date.now() / 1000;
    if (trigger === "TP" || trigger === "TRAIL" || trigger === "BE" || pnlUsd >= 0) {
      this.consecutiveSl = 0;
    } else {
      this.consecutiveSl++;
      if (this.consecutiveSl >= 2) {
        this.lossStreakPauseUntil = Date.now() / 1000 + 600;
        this.consecutiveSl = 0;
        logEvent("WARN", "Pausa automática de 10 min activada tras 2 Stop Loss seguidos.", this.userId);
      }
    }
    logEvent(
      trigger === "SL" ? "WARN" : "TRADE",
      `${trigger} ${realDiff >= 0 ? "+" : ""}${realDiff}¢ en ${ticker} (${filled}x ${side.toUpperCase()} vendido @ ${execCents}¢ | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD)`,
      this.userId
    );
  }
}

class BotManager {
  private bots = new Map<number, TradingBot>();
  private supervisorTimer: NodeJS.Timeout | null = null;

  getBot(userId: number): TradingBot {
    const uid = Math.trunc(userId);
    let b = this.bots.get(uid);
    if (!b) {
      b = new TradingBot(uid);
      this.bots.set(uid, b);
    }
    return b;
  }

  runningIds(): Set<number> {
    const out = new Set<number>();
    for (const [uid, b] of this.bots.entries()) {
      if (b.running) out.add(uid);
    }
    return out;
  }

  /**
   * Restores any bot that was active prior to a server restart (`auto_running === 1`)
   * AND automatically starts bots whose configured trading schedule (`trade_start_hour`..`trade_end_hour`)
   * is currently active, UNLESS the user explicitly stopped the bot (`stopped_by_user === 1`).
   */
  superviseOnce(nowDate = new Date()): number {
    let started = 0;
    const users = listUsers();
    const { hour: curHour } = getLocalDateInfo(nowDate);
    for (const u of users) {
      if (!isSubscriptionActive(u)) continue;
      const cfg = getConfig(u.id);
      const b = this.getBot(u.id);
      if (b.running) continue;
      if (Number(cfg.stopped_by_user || 0) === 1) continue;

      const hasKeys = Boolean((cfg.api_key_id || "").trim() && (cfg.private_key_pem || "").trim());
      const modeAllowed = cfg.mode !== "live" || process.env.ALLOW_LIVE_TRADING === "1";

      // 1. Restore bots that were left running before process restart / deploy
      if (Number(cfg.auto_running || 0) === 1 && hasKeys) {
        b.start(false, "♻️ Bot restaurado automáticamente tras reinicio del servidor (modo continuo 24/7).");
        started++;
        continue;
      }

      // 2. Auto-start when trading schedule limits are met (unless manually stopped by user)
      if (
        Number(cfg.auto_schedule_start ?? 1) === 1 &&
        hasKeys &&
        modeAllowed &&
        cfg.strategy_mode !== "copilot_manual"
      ) {
        const hStart = Math.max(0, Math.min(23, Math.trunc(Number(cfg.trade_start_hour ?? 0))));
        const hEnd = Math.max(0, Math.min(23, Math.trunc(Number(cfg.trade_end_hour ?? 23))));
        if (isWithinTradingSchedule(curHour, hStart, hEnd)) {
          const hs = String(hStart).padStart(2, "0");
          const he = String(hEnd).padStart(2, "0");
          b.start(true, `⏰ Límites de horario cumplidos (${hs}:00–${he}:59): bot arrancado automáticamente.`);
          started++;
        }
      }
    }
    return started;
  }

  startSupervisor(intervalMs = 15_000): void {
    this.stopSupervisor();
    try {
      this.superviseOnce();
    } catch {}
    this.supervisorTimer = setInterval(() => {
      try {
        this.superviseOnce();
      } catch {}
    }, Math.max(2_000, intervalMs));
    if (typeof this.supervisorTimer.unref === "function") {
      this.supervisorTimer.unref();
    }
  }

  stopSupervisor(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = null;
    }
  }

  resetForTest(): void {
    this.stopSupervisor();
    for (const b of this.bots.values()) {
      b.stop("Test cleanup", false);
    }
    this.bots.clear();
  }
}

export interface KalshiRemotePosition {
  ticker: string;
  side: "yes" | "no";
  contracts: number;
  entry_cents: number;
}

export interface PositionReconcileDiff {
  added: KalshiRemotePosition[];
  updated: KalshiRemotePosition[];
  removed: string[];
}

/**
 * Pure diff helper comparing locally tracked open positions against Kalshi's
 * live portfolio positions across allowed 15m crypto prefixes.
 */
export function reconcileKalshiPositions(
  currentMap: Record<string, OpenPosition>,
  remoteList: KalshiRemotePosition[],
  allowedPrefixes: string[]
): PositionReconcileDiff {
  const normPrefixes = allowedPrefixes.map((p) => String(p || "").trim().toUpperCase()).filter(Boolean);
  const remoteMap = new Map<string, KalshiRemotePosition>();
  for (const rp of remoteList || []) {
    const tk = String(rp.ticker || "").trim();
    if (!tk || rp.contracts <= 0) continue;
    if (normPrefixes.length > 0 && !normPrefixes.some((pref) => tk.toUpperCase().startsWith(pref))) {
      continue;
    }
    remoteMap.set(tk, rp);
  }

  const removed: string[] = [];
  for (const oldTk of Object.keys(currentMap || {})) {
    if (!remoteMap.has(oldTk)) {
      removed.push(oldTk);
    }
  }

  const added: KalshiRemotePosition[] = [];
  const updated: KalshiRemotePosition[] = [];
  for (const [tk, rp] of remoteMap.entries()) {
    const cur = currentMap?.[tk];
    if (!cur) {
      added.push(rp);
    } else if (cur.side !== rp.side || cur.contracts !== rp.contracts) {
      updated.push(rp);
    }
  }

  return { added, updated, removed };
}

export const botManager = new BotManager();
