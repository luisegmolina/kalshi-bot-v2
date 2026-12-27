import express, { type Request, type Router } from "express";
import {
  getConfig,
  getUserTotpState,
  isSubscriptionActive,
  logEvent,
  recordAudit,
  saveConfig,
  savePosition,
  type BotConfig,
  type User,
} from "../database.js";
import { botManager } from "../botEngine.js";
import { formatKalshiErrorMessage } from "../kalshiClient.js";
import { parseStrictFloat, parseStrictInt } from "../configValidation.js";
import { HARD_MAX_CONTRACTS_PER_ORDER, HARD_MAX_ORDER_USD } from "../positionSizing.js";
import { detectActivePresetKey } from "../autoProfileSelector.js";

export interface TradingRoutesDeps {
  getCurrentUser: (req: Request) => User;
  requireAdmin: (req: Request) => User;
  clientIp: (req: Request) => string;
  hasApiKeys: (cfg: BotConfig) => boolean;
  sanitizeConfigForClient: (cfg: BotConfig) => Record<string, any>;
  clearCopilotCache: (userId: number) => void;
  validSeriesSet: ReadonlySet<string>;
}

/**
 * Shared Kalshi Shard #0 (Macro/FX) <-> Shard #2 (Crypto) rebalance engine
 * used by both user-facing and admin shard rebalance endpoints.
 */
export async function executeKalshiShardRebalance(params: {
  user: User;
  cfg: BotConfig;
  cryptoPct: number;
  minDiffUsd: number;
  ip: string;
  adminFormat?: boolean;
}): Promise<{ status: number; body: Record<string, any> }> {
  const { user, cfg, cryptoPct, minDiffUsd, ip, adminFormat } = params;
  const macroPct = 100 - cryptoPct;
  const b = botManager.getBot(user.id);
  const client = b.getClient(cfg);
  await client.getBalance(true);
  const shards = client.lastBalanceDetails?.shards || [];
  const s0 = shards.find((s) => s.exchange_index === 0)?.balance_usd ?? 0;
  const s2 = shards.find((s) => s.exchange_index === 2)?.balance_usd ?? 0;
  const total = s0 + s2;
  if (total < 4) {
    return {
      status: 400,
      body: { ok: false, error: `Saldo combinado en Shards #0 y #2 insuficiente ($${total.toFixed(2)}).` },
    };
  }
  const targetS0 = (total * macroPct) / 100;
  const deltaS0 = s0 - targetS0;
  const diffUsd = Number(Math.abs(deltaS0).toFixed(2));
  if (diffUsd < minDiffUsd) {
    await client.setTargetShardAllocation([
      { exchange_index: 0, percent: macroPct },
      { exchange_index: 2, percent: cryptoPct },
    ]);
    return {
      status: 200,
      body: {
        ok: true,
        shards: client.lastBalanceDetails?.shards,
        shards_summary: b.peekCachedShardsSummary(cfg),
        message: adminFormat
          ? `Shards ya equilibrados (Shard #0: $${s0.toFixed(2)} · Shard #2 Cripto: $${s2.toFixed(2)}). Auto-rebalanceo ${macroPct}/${cryptoPct} activado.`
          : `Shards ya equilibrados (${macroPct}% Macro #0: $${s0.toFixed(2)} · ${cryptoPct}% Cripto #2: $${s2.toFixed(2)}).`,
      },
    };
  }
  const sourceIdx = deltaS0 > 0 ? 0 : 2;
  const destIdx = sourceIdx === 0 ? 2 : 0;
  const tx = await client.transferBetweenShards(sourceIdx, destIdx, diffUsd);
  const alloc = await client.setTargetShardAllocation([
    { exchange_index: 0, percent: macroPct },
    { exchange_index: 2, percent: cryptoPct },
  ]);
  if (tx.ok) {
    b.lastBalance = client.lastBalanceDetails?.balance_usd ?? b.lastBalance;
    recordAudit(
      user.id,
      user.email,
      "KALSHI_SHARD_REBALANCE",
      `S#${sourceIdx}->S#${destIdx}`,
      `$${tx.transferred_usd.toFixed(2)} transferidos (${macroPct}/${cryptoPct})`,
      ip
    );
    const summary = b.peekCachedShardsSummary(cfg);
    const newS0 = client.lastBalanceDetails?.shards?.find((s) => s.exchange_index === 0)?.balance_usd ?? summary?.shard_0_macro_usd ?? s0;
    const newS2 = client.lastBalanceDetails?.shards?.find((s) => s.exchange_index === 2)?.balance_usd ?? summary?.shard_2_crypto_usd ?? s2;
    return {
      status: 200,
      body: {
        ok: true,
        transferred_usd: tx.transferred_usd,
        auto_allocation_enabled: alloc.ok,
        shards: client.lastBalanceDetails?.shards,
        shards_summary: summary,
        message: adminFormat
          ? `Transferidos $${tx.transferred_usd.toFixed(2)} de Shard #${sourceIdx} a Shard #${destIdx}. Nuevo reparto: Shard #0 $${newS0.toFixed(2)} · Shard #2 (Cripto) $${newS2.toFixed(2)}.`
          : `Shards equilibrados ${macroPct}%/#0 · ${cryptoPct}%/#2: Macro #0 $${newS0.toFixed(2)} · Cripto #2 $${newS2.toFixed(2)}.`,
      },
    };
  }
  if (alloc.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        auto_allocation_enabled: true,
        shards_summary: b.peekCachedShardsSummary(cfg),
        message: adminFormat
          ? `Auto-rebalanceo ${macroPct}/${cryptoPct} activado en Kalshi (Shard #0 y Shard #2 Cripto se igualarán en ~10 segundos).`
          : `Auto-rebalanceo ${macroPct}% Macro #0 / ${cryptoPct}% Cripto #2 activado en Kalshi.`,
      },
    };
  }
  return {
    status: 400,
    body: {
      ok: false,
      error: adminFormat
        ? `Tu API Key de Kalshi rechazó la transferencia interna (Shard #0 tiene $${s0.toFixed(2)} y Shard #2 Cripto tiene $${s2.toFixed(2)}). Activa permisos de Transferencia en tu API Key de Kalshi o ejecuta 1 compra mínima de Cripto desde la web/app oficial de Kalshi para mover saldo al Shard #2.`
        : `Tu API Key rechazó la transferencia interna (Macro #0: $${s0.toFixed(2)} · Cripto #2: $${s2.toFixed(2)}). Verifica permisos de transferencia en Kalshi.`,
      raw_error: tx.error || alloc.error,
    },
  };
}

export function createTradingRouter(deps: TradingRoutesDeps): Router {
  const router = express.Router();
  const {
    getCurrentUser,
    requireAdmin,
    clientIp,
    hasApiKeys,
    sanitizeConfigForClient,
    clearCopilotCache,
    validSeriesSet,
  } = deps;

  router.post("/api/admin/kalshi/rebalance-shards", async (req, res) => {
    const admin = requireAdmin(req);
    const cfg = getConfig(admin.id);
    if (!hasApiKeys(cfg)) {
      res.status(400).json({ ok: false, error: "Configura primero tus claves API de Kalshi en Ajustes." });
      return;
    }
    try {
      const out = await executeKalshiShardRebalance({
        user: admin,
        cfg,
        cryptoPct: 50,
        minDiffUsd: 2,
        ip: clientIp(req),
        adminFormat: true,
      });
      res.status(out.status).json(out.body);
    } catch (e: any) {
      res.status(400).json({ ok: false, error: formatKalshiErrorMessage(e), raw_error: e?.message || String(e) });
    }
  });

  router.post("/api/kalshi/rebalance-shards", async (req, res) => {
    const user = getCurrentUser(req);
    if (!isSubscriptionActive(user)) {
      res.status(402).json({ ok: false, error: "Suscripción vencida." });
      return;
    }
    const cfg = getConfig(user.id);
    if (!hasApiKeys(cfg)) {
      res.status(400).json({ ok: false, error: "Configura primero tus claves API de Kalshi en Ajustes." });
      return;
    }
    try {
      let cryptoPct = 45;
      if (req.body?.crypto_pct !== undefined && req.body?.crypto_pct !== null && String(req.body.crypto_pct).trim() !== "") {
        const cpParsed = parseStrictFloat(req.body.crypto_pct, { min: 20, max: 80, decimals: 1, label: "% Cripto Shard" });
        if (!cpParsed.ok) {
          res.status(400).json({ ok: false, error: cpParsed.error });
          return;
        }
        cryptoPct = Math.round(cpParsed.value);
      }
      const out = await executeKalshiShardRebalance({
        user,
        cfg,
        cryptoPct,
        minDiffUsd: 1.5,
        ip: clientIp(req),
        adminFormat: false,
      });
      res.status(out.status).json(out.body);
    } catch (e: any) {
      res.status(400).json({ ok: false, error: formatKalshiErrorMessage(e) });
    }
  });

  router.post("/api/bot/close-only", (req, res) => {
    const user = getCurrentUser(req);
    const b = botManager.getBot(user.id);
    b.closeOnly = !Boolean(b.closeOnly);
    b.autoCloseOnlyDay = "";
    b.autoCloseOnlySource = "";
    if (!b.closeOnly) {
      b.dailyProfitHitDay = "";
      b.trailingLockHitDay = "";
    }
    b.pauseReason = b.closeOnly ? "Modo Solo Cerrar activo (manual)." : "";
    b.persistRiskState();
    recordAudit(user.id, user.email, "CLOSE_ONLY_TOGGLE", "", b.closeOnly ? "Solo Cerrar: ON" : "Solo Cerrar: OFF", clientIp(req));
    res.json({ ok: true, close_only: b.closeOnly });
  });

  router.post("/api/bot/unpause-series", (req, res) => {
    const user = getCurrentUser(req);
    const b = botManager.getBot(user.id);
    const rawSeries = String(req.body?.series || "").trim();
    if (!rawSeries) {
      res.status(400).json({ ok: false, error: "Debes indicar la serie a reactivar o 'ALL'." });
      return;
    }
    const result = b.unpauseSeries(rawSeries);
    recordAudit(
      user.id,
      user.email,
      "UNPAUSE_SERIES",
      rawSeries.toUpperCase(),
      result.unpaused.length ? `Reactivadas: ${result.unpaused.join(", ")}` : "Sin pausa SL activa",
      clientIp(req)
    );
    res.json({
      ok: true,
      unpaused: result.unpaused,
      paused_series: result.remaining,
    });
  });

  router.post("/api/series/switch", (req, res) => {
    const user = getCurrentUser(req);
    const series = String(req.body?.series_ticker || "").trim().toUpperCase();
    if (!validSeriesSet.has(series)) {
      res.status(400).json({ ok: false, error: "Serie 15m inválida." });
      return;
    }
    const uid = user.id;
    saveConfig({ series_ticker: series }, uid);
    clearCopilotCache(uid);
    const b = botManager.getBot(uid);
    b.lastAnalysis = null;
    b.lastMarketData = {};
    b.activeMarketCache = null;
    b.lastMarketInfo = `Cambiando mercado a ${series}...`;
    b.lastKalshiImportSync = 0;
    b.lastIdleSync = 0;
    recordAudit(uid, user.email, "SERIES_SWITCH", series, `Cambio rápido desde Terminal a ${series}`, clientIp(req));
    res.json({ ok: true, series_ticker: series });
  });

  router.post("/api/manual/buy", async (req, res) => {
    const user = getCurrentUser(req);
    if (!isSubscriptionActive(user)) {
      res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
      return;
    }
    const cfgBuy = getConfig(user.id);
    if (!hasApiKeys(cfgBuy)) {
      res.status(400).json({ ok: false, error: "Primero configura tu API Key ID y Clave Privada PEM en ⚙️ Ajustes." });
      return;
    }
    if (cfgBuy.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      res.status(403).json({ ok: false, error: "Modo LIVE bloqueado por ALLOW_LIVE_TRADING." });
      return;
    }
    let contractsArg: number | undefined;
    if (req.body?.contracts !== undefined) {
      const ctParsed = parseStrictInt(req.body.contracts, {
        min: 1,
        max: HARD_MAX_CONTRACTS_PER_ORDER,
        label: "Contratos",
      });
      if (!ctParsed.ok) {
        res.status(400).json({ ok: false, error: ctParsed.error });
        return;
      }
      contractsArg = ctParsed.value;
    }
    const result = await botManager.getBot(user.id).manualBuy(req.body?.side, contractsArg);
    if (result.ok) {
      clearCopilotCache(user.id);
      recordAudit(
        user.id,
        user.email,
        "MANUAL_BUY",
        String(result.ticker || ""),
        `${result.filled}x ${String(result.side).toUpperCase()} @ ${result.price_cents}¢`,
        clientIp(req)
      );
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post("/api/position/close", async (req, res) => {
    const user = getCurrentUser(req);
    if (!hasApiKeys(getConfig(user.id))) {
      res.status(400).json({ ok: false, error: "Claves API no configuradas en Ajustes." });
      return;
    }
    const ticker = String(req.body?.ticker || "").trim();
    if (!ticker) {
      res.status(400).json({ ok: false, error: "Falta ticker" });
      return;
    }
    const result = await botManager.getBot(user.id).flattenPosition(ticker);
    if (result.ok) {
      clearCopilotCache(user.id);
      botManager.getBot(user.id).lastIdleSync = 0;
      recordAudit(
        user.id,
        user.email,
        "MANUAL_CLOSE_POS",
        ticker,
        `Cerrada ${result.filled}x @ ${result.price_cents}¢ | PnL ${Number(result.pnl_usd || 0) >= 0 ? "+" : ""}${Number(result.pnl_usd || 0).toFixed(2)} USD`,
        clientIp(req)
      );
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post("/api/positions/close-all", async (req, res) => {
    const user = getCurrentUser(req);
    if (!hasApiKeys(getConfig(user.id))) {
      res.status(400).json({ ok: false, error: "Claves API no configuradas en Ajustes." });
      return;
    }
    const b = botManager.getBot(user.id);
    const summary = await b.flattenAllPositions();
    clearCopilotCache(user.id);
    b.lastIdleSync = 0;
    recordAudit(
      user.id,
      user.email,
      "MANUAL_CLOSE_ALL_POS",
      "",
      `Cerradas=${summary.closed}, Fallidas=${summary.failed}, PnL=${summary.total_pnl_usd >= 0 ? "+" : ""}${summary.total_pnl_usd.toFixed(2)} USD`,
      clientIp(req)
    );
    res.status(summary.ok || summary.closed > 0 ? 200 : 400).json(summary);
  });

  router.post("/api/bot/emergency-panic", async (req, res) => {
    const user = getCurrentUser(req);
    const cfg = getConfig(user.id);
    const b = botManager.getBot(user.id);

    b.closeOnly = true;
    b.autoCloseOnlyDay = "";
    b.autoCloseOnlySource = "";
    b.pauseReason = "Pánico de emergencia activado: solo cerrar (sin nuevas entradas).";
    b.persistRiskState(cfg.mode);

    let canceled = 0;
    let closed = 0;
    let failed = 0;
    let totalPnlUsd = 0;
    const warnings: string[] = [];

    if (hasApiKeys(cfg)) {
      try {
        const client = b.getClient(cfg);
        canceled = await client.cancelAllOrders();
        for (const [tk, p] of Object.entries(b.openPositions)) {
          if (p.tp_order_id) {
            delete p.tp_order_id;
            delete p.tp_price;
            savePosition(cfg.mode, tk, p.side, p.entry_cents, p.contracts, {
              user_id: user.id,
              tp_order_id: "",
              tp_price: 0,
              trail_armed: Boolean(p.trail_armed),
              be_armed: Boolean(p.be_armed),
              is_external: Boolean(p.external),
            });
          }
        }
      } catch (e: any) {
        warnings.push(`Cancelación de órdenes: ${e?.message || String(e)}`);
      }

      try {
        const summary = await b.flattenAllPositions();
        closed = summary.closed;
        failed = summary.failed;
        totalPnlUsd = summary.total_pnl_usd;
        if (Array.isArray(summary.errors) && summary.errors.length) {
          warnings.push(...summary.errors);
        }
      } catch (e: any) {
        warnings.push(`Aplanado de posiciones: ${e?.message || String(e)}`);
      }
    }

    clearCopilotCache(user.id);
    b.lastIdleSync = 0;
    const details = `Canceladas=${canceled}, Cerradas=${closed}, Fallidas=${failed}, PnL=${totalPnlUsd >= 0 ? "+" : ""}${totalPnlUsd.toFixed(2)} USD, Modo=CLOSE_ONLY`;
    recordAudit(user.id, user.email, "EMERGENCY_PANIC_FLATTEN", "", details, clientIp(req));
    logEvent("WARN", `🚨 PÁNICO EJECUTADO: ${details}`, user.id);

    res.json({
      ok: true,
      canceled,
      closed,
      failed,
      total_pnl_usd: totalPnlUsd,
      close_only: true,
      warnings,
      message_es: `Pánico ejecutado: ${canceled} orden(es) cancelada(s), ${closed} posición(es) cerrada(s) y bot en modo Solo Cerrar.`,
    });
  });

  router.post("/api/position/update-tp", async (req, res) => {
    const user = getCurrentUser(req);
    if (!hasApiKeys(getConfig(user.id))) {
      res.status(400).json({ ok: false, error: "Claves API no configuradas en Ajustes." });
      return;
    }
    const ticker = String(req.body?.ticker || "").trim();
    const tpParsed = parseStrictInt(req.body?.tp_price_cents, { min: 2, max: 99, label: "Precio TP (¢)" });
    if (!ticker || !tpParsed.ok) {
      res.status(400).json({ ok: false, error: tpParsed.error || "Ticker o precio TP inválido (2 a 99¢)." });
      return;
    }
    const tpPriceCents = tpParsed.value;
    const result = await botManager.getBot(user.id).upsertPositionTp(ticker, tpPriceCents);
    if (result.ok) {
      clearCopilotCache(user.id);
      recordAudit(
        user.id,
        user.email,
        "POSITION_UPDATE_TP",
        ticker,
        `TP Maker -> ${result.tp_price}¢ (${result.amended ? "AMEND" : result.replaced ? "REPLACE" : "NEW"}, ${result.latency_ms}ms)`,
        clientIp(req)
      );
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post("/api/position/close-partial", async (req, res) => {
    const user = getCurrentUser(req);
    if (!hasApiKeys(getConfig(user.id))) {
      res.status(400).json({ ok: false, error: "Claves API no configuradas en Ajustes." });
      return;
    }
    const ticker = String(req.body?.ticker || "").trim();
    if (!ticker) {
      res.status(400).json({ ok: false, error: "Falta ticker" });
      return;
    }
    let fraction = 0.5;
    if (req.body?.fraction !== undefined) {
      const fracParsed = parseStrictFloat(req.body.fraction, {
        min: 0.05,
        max: 0.95,
        decimals: 2,
        label: "Fracción de cierre parcial",
      });
      if (!fracParsed.ok) {
        res.status(400).json({ ok: false, error: fracParsed.error });
        return;
      }
      fraction = fracParsed.value;
    }
    const result = await botManager.getBot(user.id).partialClosePosition(ticker, fraction);
    if (result.ok) {
      clearCopilotCache(user.id);
      botManager.getBot(user.id).lastIdleSync = 0;
      recordAudit(
        user.id,
        user.email,
        "MANUAL_PARTIAL_CLOSE_POS",
        ticker,
        `Cerrado parcial ${result.filled}x @ ${result.price_cents}¢ | PnL ${Number(result.pnl_usd || 0) >= 0 ? "+" : ""}${Number(result.pnl_usd || 0).toFixed(2)} USD`,
        clientIp(req)
      );
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post("/api/bot/quick-mode", (req, res) => {
    const user = getCurrentUser(req);
    const opMode = String(req.body?.op_mode || "").trim().toLowerCase();
    if (opMode !== "autonomous" && opMode !== "copilot_endgame" && opMode !== "close_only") {
      res.status(400).json({ ok: false, error: "Modo rápido inválido." });
      return;
    }
    const b = botManager.getBot(user.id);
    const cur = getConfig(user.id);
    let labelEs = "";
    if (opMode === "close_only") {
      b.closeOnly = true;
      b.autoCloseOnlyDay = "";
      b.autoCloseOnlySource = "";
      b.pauseReason = "Modo Solo Cerrar activo (manual).";
      labelEs = "⏸ Modo Solo Cerrar activo (sin nuevas entradas; salidas protegidas).";
    } else if (opMode === "copilot_endgame") {
      b.closeOnly = false;
      b.autoCloseOnlyDay = "";
      b.autoCloseOnlySource = "";
      b.dailyProfitHitDay = "";
      b.trailingLockHitDay = "";
      b.pauseReason = "";
      saveConfig(
        {
          strategy_mode: "copilot_endgame",
          copilot_endgame_only: 1,
          auto_endgame_harvest: 1,
        },
        user.id
      );
      b.lastAnalysis = null;
      labelEs = "🛡️ Modo Copiloto Manual + Endgame Élite 1:30 activado (0 entradas Mid-Round autónomas).";
    } else {
      b.closeOnly = false;
      b.autoCloseOnlyDay = "";
      b.autoCloseOnlySource = "";
      b.dailyProfitHitDay = "";
      b.trailingLockHitDay = "";
      b.pauseReason = "";
      const nextStrat = cur.strategy_mode === "copilot_endgame" || cur.strategy_mode === "copilot_manual" ? "ai_quant_hybrid" : cur.strategy_mode;
      saveConfig(
        {
          strategy_mode: nextStrat,
          copilot_endgame_only: 0,
          midround_gamma_shield_enabled: 1,
        },
        user.id
      );
      b.lastAnalysis = null;
      labelEs = `🤖 Modo Autónomo Blindado activado (${nextStrat} · Mid-Round ≥${cur.midround_min_minutes ?? 5.5}m & ≥${cur.midround_min_strike_atr ?? 0.35}× ATR + Endgame 1:30).`;
    }
    b.persistRiskState();
    logEvent("INFO", labelEs, user.id);
    const updatedCfg = getConfig(user.id);
    if (opMode !== "close_only") {
      b.reloadConfig(updatedCfg);
    }
    res.json({
      ok: true,
      quick_op_mode: opMode,
      close_only: b.closeOnly,
      message: labelEs,
      active_preset_key: detectActivePresetKey(updatedCfg),
      config: sanitizeConfigForClient(updatedCfg),
    });
  });

  router.post("/api/endgame/snipe", async (req, res) => {
    const user = getCurrentUser(req);
    if (!isSubscriptionActive(user)) {
      res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
      return;
    }
    const cfg = getConfig(user.id);
    if (!hasApiKeys(cfg)) {
      res.status(400).json({ ok: false, error: "Primero configura tus claves API en Ajustes." });
      return;
    }
    if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      res.status(403).json({ ok: false, error: "Modo LIVE bloqueado por ALLOW_LIVE_TRADING." });
      return;
    }
    if (cfg.mode === "live" && user.role === "admin" && !getUserTotpState(user.id).enabled) {
      res.status(403).json({
        ok: false,
        needs_totp_setup: true,
        error: "Seguridad Admin LIVE: debes habilitar 2FA (Authenticator) en Configuración antes de operar en LIVE.",
      });
      return;
    }
    const ticker = String(req.body?.ticker || "").trim();
    let customUsd: number | undefined;
    if (req.body?.usd !== undefined && req.body?.usd !== null && String(req.body.usd).trim() !== "") {
      const usdParsed = parseStrictFloat(req.body.usd, {
        min: 1,
        max: HARD_MAX_ORDER_USD,
        decimals: 2,
        label: "Monto Snipe USD",
      });
      if (!usdParsed.ok) {
        res.status(400).json({ ok: false, error: usdParsed.error });
        return;
      }
      customUsd = usdParsed.value;
    }
    const result = await botManager.getBot(user.id).snipeEndgameOpportunity(ticker, customUsd);
    if (result.ok) {
      clearCopilotCache(user.id);
      recordAudit(
        user.id,
        user.email,
        "ENDGAME_RADAR_SNIPE",
        String(result.ticker || ticker),
        `${result.filled}x ${String(result.side || "").toUpperCase()} @ ${result.price_cents}¢ ($${Number(result.cost_usd || 0).toFixed(2)})`,
        clientIp(req)
      );
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  router.post("/api/position/reverse", async (req, res) => {
    const user = getCurrentUser(req);
    if (!isSubscriptionActive(user)) {
      res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
      return;
    }
    const cfg = getConfig(user.id);
    if (!hasApiKeys(cfg)) {
      res.status(400).json({ ok: false, error: "Claves API no configuradas en Ajustes." });
      return;
    }
    if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      res.status(403).json({ ok: false, error: "Modo LIVE bloqueado por ALLOW_LIVE_TRADING." });
      return;
    }
    if (cfg.mode === "live" && user.role === "admin" && !getUserTotpState(user.id).enabled) {
      res.status(403).json({
        ok: false,
        needs_totp_setup: true,
        error: "Seguridad Admin LIVE: debes habilitar 2FA (Authenticator) en Configuración antes de operar en LIVE.",
      });
      return;
    }
    const ticker = String(req.body?.ticker || "").trim();
    if (!ticker) {
      res.status(400).json({ ok: false, error: "Falta ticker" });
      return;
    }
    const result = await botManager.getBot(user.id).reversePosition(ticker);
    if (result.ok) {
      clearCopilotCache(user.id);
      recordAudit(
        user.id,
        user.email,
        "MANUAL_REVERSE_POS",
        ticker,
        `${String(result.closed_side || "").toUpperCase()} -> ${result.opened_filled}x ${String(result.opened_side || "").toUpperCase()} @ ${result.open_price_cents}¢`,
        clientIp(req)
      );
    }
    res.status(result.ok ? 200 : 400).json(result);
  });

  return router;
}
