import express, { type Request, type Response, type Router } from "express";
import fs from "node:fs";
import path from "node:path";
import {
  archiveCoinbasePaperTrades,
  clearCoinbaseCredentials,
  computeCoinbasePaperProgress,
  getArchivedCoinbaseTrades,
  getCoinbaseConfig,
  getCoinbaseConfigForClient,
  getCoinbaseEquitySnapshots,
  getCoinbaseOpenPositions,
  getCoinbaseTrades,
  getUserById,
  getUserTotpState,
  isSubscriptionActive,
  logEvent,
  recordAudit,
  resetCoinbasePaperBaseline,
  saveCoinbaseConfig,
  verifyPassword,
  type User,
} from "../database.js";
import { verifyTotpCode } from "../totp.js";
import {
  CoinbaseClient,
  maskCdpKeyName,
  parseAndValidateCdpEcdsaKey,
  type CoinbaseRealUsdBalanceSummary,
} from "../coinbaseClient.js";
import { coinbaseBotManager } from "../coinbaseBotEngine.js";
import {
  portfolioRiskSupervisor,
  validateLiveCapitalAssignment,
  validatePortfolioBudgetConfig,
} from "../portfolioRiskSupervisor.js";
import { coinbaseBacktestJobManager } from "../coinbaseBacktestWorker.js";
import type { AssetBacktestInputData } from "../coinbaseBacktester.js";
import type { CryptoAssetSymbol } from "../coinbaseBreakoutStrategy.js";
import {
  buildCoinbaseConfigExportPayload,
  buildStrategyConfigsFromRules,
  cloneCoinbaseStrategyRules,
  COINBASE_RULE_PRESETS,
  DEFAULT_COINBASE_STRATEGY_RULES,
  getPresetRulesById,
  parseCoinbaseConfigImportPayload,
  sanitizeCoinbaseStrategyRules,
} from "../coinbaseRulesConfig.js";
import {
  buildCoinbaseAnalyticsReport,
  buildCoinbaseMarketChartsData,
  computeS1AssetValidationSemaphores,
  enrichCoinbaseTradeRecord,
  evaluateAssetLiveGates,
  resolveCoinbaseAnalyticsCapitalBase,
} from "../coinbaseMarketAnalytics.js";
import {
  buildCdpPermissionsSummary,
  buildStrategyValidationSummary,
  computeCfmMarginFeasibility,
} from "../coinbaseMarginFeasibility.js";
import { evaluateCryptoRegime } from "../cryptoRegimeEngine.js";
import type { CryptoCandle } from "../cryptoIndicators.js";
import type { CoinbaseL2BookSummary } from "../coinbaseClient.js";
import { DEFAULT_CFM_PRODUCT_SPECS, type CfmProductSpec } from "../coinbaseBreakoutStrategy.js";

export const LIVE_CONFIRMATION_PHRASE = "CONFIRMO OPERAR DINERO REAL EN COINBASE";
export const UNVALIDATED_OOS_CONFIRMATION_PHRASE = "ACEPTO RIESGO LIVE NO VALIDADO";

export interface CoinbaseRoutesDeps {
  getCurrentUser: (req: Request) => User;
  requireAdmin: (req: Request) => User;
  clientIp: (req: Request) => string;
  /** Optional override for deterministic route unit tests without external network calls. */
  clientFactoryForVerify?: (keyName: string, privateKeyPem: string, userId: number) => CoinbaseClient;
  /** Optional override for empirical backtest JSON in isolated route unit tests. */
  empiricalSummaryOverride?: Record<string, any> | null;
  /** Optional deterministic market data provider for chart route tests. */
  publicMarketChartsProvider?: (asset: CryptoAssetSymbol) => Promise<{
    product: CfmProductSpec;
    candles15m: CryptoCandle[];
    candles1h: CryptoCandle[];
    book: CoinbaseL2BookSummary;
  }>;
}

function loadEmpiricalBacktestSummaryCached(): Record<string, any> | null {
  try {
    const p = path.resolve(process.cwd(), "docs/coinbase-multibot/EMPIRICAL_BACKTEST.json");
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function createCoinbaseRouter(deps: CoinbaseRoutesDeps): Router {
  const router = express.Router();
  const { getCurrentUser, requireAdmin, clientIp } = deps;
  const getEmpiricalSummary = (): Record<string, any> | null =>
    deps.empiricalSummaryOverride !== undefined
      ? deps.empiricalSummaryOverride
      : loadEmpiricalBacktestSummaryCached();

  // Dedicated per-user/IP rate limiter for Coinbase & Portfolio mutation endpoints (max 45 writes / min)
  const writeRateBuckets = new Map<string, { count: number; resetAtMs: number }>();
  const enforceWriteRateLimit = (req: Request, res: Response, keySuffix: string, maxPerMin = 45): boolean => {
    const now = Date.now();
    const bucketKey = `${clientIp(req)}:${keySuffix}`;
    let b = writeRateBuckets.get(bucketKey);
    if (!b || now >= b.resetAtMs) {
      b = { count: 0, resetAtMs: now + 60_000 };
      writeRateBuckets.set(bucketKey, b);
      if (writeRateBuckets.size > 2000) {
        for (const [k, v] of writeRateBuckets.entries()) {
          if (now >= v.resetAtMs) writeRateBuckets.delete(k);
        }
      }
    }
    b.count++;
    if (b.count > maxPerMin) {
      res.status(429).json({
        ok: false,
        error: "Demasiadas solicitudes en endpoints de Portafolio/Coinbase. Espera unos segundos.",
      });
      return false;
    }
    return true;
  };

  const BALANCE_CACHE_TTL_MS = 20_000;
  const balanceCacheByUser = new Map<
    number,
    { fetchedAtMs: number; summary: CoinbaseRealUsdBalanceSummary | null; error: string | null }
  >();

  interface CoinbaseBalanceView {
    configured: boolean;
    availableUsd: number | null;
    accountsAvailableUsd: number | null;
    accountsHoldUsd: number | null;
    portfolioUsdAvailable: number | null;
    cfmAvailableMarginUsd: number | null;
    cfmTotalUsdBalance: number | null;
    cbiUsdBalance: number | null;
    futuresBuyingPowerUsd: number | null;
    usdcAvailableUsd: number;
    portfolioUuid: string | null;
    portfolioType: string | null;
    canView: boolean | null;
    canTrade: boolean | null;
    canTransfer: boolean | null;
    source: "accounts_available" | "portfolio_spot" | "cfm_margin" | "none" | "unavailable";
    fetchedAtIso: string | null;
    error: string | null;
  }

  const PUBLIC_BOOK_CACHE_TTL_MS = 30_000;
  const publicBookSnapshotCache = new Map<
    CryptoAssetSymbol,
    { fetchedAtMs: number; midPrice: number; spreadBps: number; productId: string }
  >();
  let publicSpecsCache: { fetchedAtMs: number; specs: Record<CryptoAssetSymbol, CfmProductSpec> } | null = null;

  const readPublicBooksForOverview = async (
    bot: ReturnType<typeof coinbaseBotManager.getBot>
  ): Promise<{
    booksByAsset: Record<CryptoAssetSymbol, { midPrice: number; spreadBps: number; source: "bot" | "public" | "none" }>;
    productsByAsset: Record<CryptoAssetSymbol, CfmProductSpec>;
    priceSource: "live_book" | "cached_book" | "mixed" | "reference";
  }> => {
    const assets: CryptoAssetSymbol[] = ["BTC", "ETH", "SOL"];
    const nowMs = Date.now();
    const booksByAsset = {} as Record<CryptoAssetSymbol, { midPrice: number; spreadBps: number; source: "bot" | "public" | "none" }>;
    const productsByAsset: Record<CryptoAssetSymbol, CfmProductSpec> = {
      BTC: { ...DEFAULT_CFM_PRODUCT_SPECS.BTC },
      ETH: { ...DEFAULT_CFM_PRODUCT_SPECS.ETH },
      SOL: { ...DEFAULT_CFM_PRODUCT_SPECS.SOL },
    };

    const missingAssets: CryptoAssetSymbol[] = [];
    let botHits = 0;
    let publicHits = 0;

    for (const asset of assets) {
      const cached = bot.getCachedMarketData(asset);
      if (cached.product) productsByAsset[asset] = cached.product;
      if (cached.book && cached.book.midPrice > 0 && nowMs - cached.updatedAtMs <= 120_000) {
        booksByAsset[asset] = {
          midPrice: cached.book.midPrice,
          spreadBps: cached.book.spreadBps,
          source: "bot",
        };
        botHits++;
        continue;
      }
      const pubCached = publicBookSnapshotCache.get(asset);
      if (pubCached && pubCached.midPrice > 0 && nowMs - pubCached.fetchedAtMs < PUBLIC_BOOK_CACHE_TTL_MS) {
        booksByAsset[asset] = {
          midPrice: pubCached.midPrice,
          spreadBps: pubCached.spreadBps,
          source: "public",
        };
        publicHits++;
        continue;
      }
      missingAssets.push(asset);
    }

    if (missingAssets.length > 0 && (deps.publicMarketChartsProvider || process.env.NODE_ENV !== "test")) {
      const fetchOne = async (asset: CryptoAssetSymbol) => {
        try {
          if (deps.publicMarketChartsProvider) {
            const supplied = await deps.publicMarketChartsProvider(asset);
            if (supplied?.product) productsByAsset[asset] = supplied.product;
            if (supplied?.book && supplied.book.midPrice > 0) {
              publicBookSnapshotCache.set(asset, {
                fetchedAtMs: Date.now(),
                midPrice: supplied.book.midPrice,
                spreadBps: supplied.book.spreadBps,
                productId: supplied.product.productId,
              });
              booksByAsset[asset] = {
                midPrice: supplied.book.midPrice,
                spreadBps: supplied.book.spreadBps,
                source: "public",
              };
              publicHits++;
            }
            return;
          }

          const pubClient = new CoinbaseClient({ publicRatePerSec: 8 });
          if (!publicSpecsCache || Date.now() - publicSpecsCache.fetchedAtMs > 10 * 60_000) {
            const resolved = await Promise.race([
              pubClient.resolveCfmNanoPerpProducts(),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
            ]);
            if (resolved) publicSpecsCache = { fetchedAtMs: Date.now(), specs: resolved };
          }
          const spec = publicSpecsCache?.specs[asset] || DEFAULT_CFM_PRODUCT_SPECS[asset];
          productsByAsset[asset] = spec;
          const book = await Promise.race([
            pubClient.getPublicProductBook(spec.productId),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
          ]);
          if (book && book.midPrice > 0) {
            publicBookSnapshotCache.set(asset, {
              fetchedAtMs: Date.now(),
              midPrice: book.midPrice,
              spreadBps: book.spreadBps,
              productId: spec.productId,
            });
            booksByAsset[asset] = {
              midPrice: book.midPrice,
              spreadBps: book.spreadBps,
              source: "public",
            };
            publicHits++;
          }
        } catch {
          // Non-fatal fallback; overview must remain responsive even if public book times out
        }
      };

      await Promise.allSettled(missingAssets.map((a) => fetchOne(a)));
    }

    for (const asset of assets) {
      if (!booksByAsset[asset]) {
        const stalePub = publicBookSnapshotCache.get(asset);
        if (stalePub && stalePub.midPrice > 0) {
          booksByAsset[asset] = {
            midPrice: stalePub.midPrice,
            spreadBps: stalePub.spreadBps,
            source: "public",
          };
          publicHits++;
        } else {
          booksByAsset[asset] = { midPrice: 0, spreadBps: 0, source: "none" };
        }
      }
    }

    const totalHits = botHits + publicHits;
    const priceSource: "live_book" | "cached_book" | "mixed" | "reference" =
      totalHits === 0 ? "reference" : totalHits < 3 ? "mixed" : botHits > 0 && publicHits === 0 ? "live_book" : "cached_book";

    return { booksByAsset, productsByAsset, priceSource };
  };

  const readUserCoinbaseBalanceSnapshot = async (
    userId: number,
    options?: { forceRefresh?: boolean }
  ): Promise<CoinbaseBalanceView> => {
    const uid = Math.trunc(userId);
    const cfg = getCoinbaseConfig(uid);
    const hasCreds = Boolean(cfg.cdp_key_name.trim() && cfg.cdp_private_key_pem.trim());
    if (!hasCreds) {
      balanceCacheByUser.delete(uid);
      return {
        configured: false,
        availableUsd: null,
        accountsAvailableUsd: null,
        accountsHoldUsd: null,
        portfolioUsdAvailable: null,
        cfmAvailableMarginUsd: null,
        cfmTotalUsdBalance: null,
        cbiUsdBalance: null,
        futuresBuyingPowerUsd: null,
        usdcAvailableUsd: 0,
        portfolioUuid: null,
        portfolioType: null,
        canView: null,
        canTrade: null,
        canTransfer: null,
        source: "none",
        fetchedAtIso: null,
        error: null,
      };
    }

    const cached = balanceCacheByUser.get(uid);
    if (!options?.forceRefresh && cached && Date.now() - cached.fetchedAtMs < BALANCE_CACHE_TTL_MS && cached.summary) {
      const s = cached.summary;
      return {
        configured: true,
        availableUsd: s.effectiveAvailableUsd,
        accountsAvailableUsd: s.accountsAvailableUsd,
        accountsHoldUsd: s.accountsHoldUsd,
        portfolioUsdAvailable: s.portfolioSpotUsdAvailable ?? null,
        cfmAvailableMarginUsd: s.cfmAvailableMarginUsd,
        cfmTotalUsdBalance: s.cfmTotalUsdBalance,
        cbiUsdBalance: s.cbiUsdBalance ?? null,
        futuresBuyingPowerUsd: s.futuresBuyingPowerUsd ?? null,
        usdcAvailableUsd: s.usdcAvailableUsd ?? 0,
        portfolioUuid: s.portfolioUuid,
        portfolioType: s.portfolioType,
        canView: s.canView ?? null,
        canTrade: s.canTrade ?? null,
        canTransfer: s.canTransfer ?? null,
        source: s.source,
        fetchedAtIso: s.fetchedAtIso,
        error: null,
      };
    }

    const client = deps.clientFactoryForVerify
      ? deps.clientFactoryForVerify(cfg.cdp_key_name, cfg.cdp_private_key_pem, uid)
      : new CoinbaseClient({
          credentials: { keyName: cfg.cdp_key_name, privateKeyPem: cfg.cdp_private_key_pem },
          userId: uid,
        });

    if (typeof (client as any).getRealUsdBalanceSummary !== "function") {
      return {
        configured: true,
        availableUsd: null,
        accountsAvailableUsd: null,
        accountsHoldUsd: null,
        portfolioUsdAvailable: null,
        cfmAvailableMarginUsd: null,
        cfmTotalUsdBalance: null,
        cbiUsdBalance: null,
        futuresBuyingPowerUsd: null,
        usdcAvailableUsd: 0,
        portfolioUuid: null,
        portfolioType: null,
        canView: null,
        canTrade: null,
        canTransfer: null,
        source: "unavailable",
        fetchedAtIso: null,
        error: null,
      };
    }

    try {
      const s = await Promise.race([
        client.getRealUsdBalanceSummary(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("coinbase_balance_timeout_3500ms")), 3500)
        ),
      ]);
      balanceCacheByUser.set(uid, { fetchedAtMs: Date.now(), summary: s, error: null });
      coinbaseBotManager.getBot(uid).setLiveCollateralHintUsd(s.effectiveAvailableUsd);
      return {
        configured: true,
        availableUsd: s.effectiveAvailableUsd,
        accountsAvailableUsd: s.accountsAvailableUsd,
        accountsHoldUsd: s.accountsHoldUsd,
        portfolioUsdAvailable: s.portfolioSpotUsdAvailable ?? null,
        cfmAvailableMarginUsd: s.cfmAvailableMarginUsd,
        cfmTotalUsdBalance: s.cfmTotalUsdBalance,
        cbiUsdBalance: s.cbiUsdBalance ?? null,
        futuresBuyingPowerUsd: s.futuresBuyingPowerUsd ?? null,
        usdcAvailableUsd: s.usdcAvailableUsd ?? 0,
        portfolioUuid: s.portfolioUuid,
        portfolioType: s.portfolioType,
        canView: s.canView ?? null,
        canTrade: s.canTrade ?? null,
        canTransfer: s.canTransfer ?? null,
        source: s.source,
        fetchedAtIso: s.fetchedAtIso,
        error: null,
      };
    } catch (err: any) {
      const msg = String(err?.message || "No se pudo consultar el saldo en Coinbase");
      const prevSummary = cached?.summary || null;
      return {
        configured: true,
        availableUsd: prevSummary ? prevSummary.effectiveAvailableUsd : null,
        accountsAvailableUsd: prevSummary ? prevSummary.accountsAvailableUsd : null,
        accountsHoldUsd: prevSummary ? prevSummary.accountsHoldUsd : null,
        portfolioUsdAvailable: prevSummary ? (prevSummary.portfolioSpotUsdAvailable ?? null) : null,
        cfmAvailableMarginUsd: prevSummary ? prevSummary.cfmAvailableMarginUsd : null,
        cfmTotalUsdBalance: prevSummary ? prevSummary.cfmTotalUsdBalance : null,
        cbiUsdBalance: prevSummary ? (prevSummary.cbiUsdBalance ?? null) : null,
        futuresBuyingPowerUsd: prevSummary ? (prevSummary.futuresBuyingPowerUsd ?? null) : null,
        usdcAvailableUsd: prevSummary ? (prevSummary.usdcAvailableUsd ?? 0) : 0,
        portfolioUuid: prevSummary ? prevSummary.portfolioUuid : null,
        portfolioType: prevSummary ? prevSummary.portfolioType : null,
        canView: prevSummary ? (prevSummary.canView ?? null) : null,
        canTrade: prevSummary ? (prevSummary.canTrade ?? null) : null,
        canTransfer: prevSummary ? (prevSummary.canTransfer ?? null) : null,
        source: prevSummary ? prevSummary.source : "unavailable",
        fetchedAtIso: prevSummary ? prevSummary.fetchedAtIso : null,
        error: msg,
      };
    }
  };

  // ==========================================================================
  // 1. MASTER PORTFOLIO OVERVIEW, CONFIG & KILL SWITCHES
  // ==========================================================================

  router.get("/api/portfolio/overview", async (req, res) => {
    try {
      const user = getCurrentUser(req);
      const bot = coinbaseBotManager.getBot(user.id);
      const forceRefresh =
        req.query.refresh_balance === "1" || req.query.refresh_balance === "true";

      const [coinbaseBalance, pubMarkets] = await Promise.all([
        readUserCoinbaseBalanceSnapshot(user.id, { forceRefresh }),
        readPublicBooksForOverview(bot),
      ]);
      const rawCfg = getCoinbaseConfig(user.id);

    let liveBalanceWarning: string | null = null;
    if (rawCfg.mode === "live" && coinbaseBalance.configured) {
      if (coinbaseBalance.availableUsd !== null) {
        const syncRes = portfolioRiskSupervisor.syncCapitalWithCoinbaseLiveBalance(
          user.id,
          coinbaseBalance.availableUsd
        );
        liveBalanceWarning = syncRes.warning;
      } else if (coinbaseBalance.error) {
        liveBalanceWarning = `No se pudo actualizar el saldo real de Coinbase: ${coinbaseBalance.error}`;
      }
    }

    const telemetry = bot.buildLiveSupervisorTelemetry();
    const overview = portfolioRiskSupervisor.evaluatePortfolio(user.id, telemetry);
    const supState = portfolioRiskSupervisor.getUserState(user.id);
    const coinbaseCfg = getCoinbaseConfigForClient(user.id);
    const botStatus = bot.getStatus();
    const empirical = getEmpiricalSummary();

    // Hydrate Mid/Spread from public book snapshot even when engine is DETENIDO
    for (const asset of ["BTC", "ETH", "SOL"] as CryptoAssetSymbol[]) {
      const rInfo = botStatus.regimesByAsset[asset];
      const pubInfo = pubMarkets.booksByAsset[asset];
      if (rInfo && (!rInfo.lastPrice || rInfo.lastPrice <= 0) && pubInfo && pubInfo.midPrice > 0) {
        rInfo.lastPrice = pubInfo.midPrice;
        rInfo.spreadBps = pubInfo.spreadBps;
        if (!botStatus.running && !rInfo.primaryBlocker) {
          rInfo.primaryBlocker = "Motor detenido · precio público en vivo";
        }
      }
    }

    const activePresetId = String(rawCfg.strategy_rules?.presetId || "institutional_default");
    const activePresetMeta = COINBASE_RULE_PRESETS.find((p) => p.id === activePresetId);
    const activePresetName = activePresetMeta?.name || activePresetId;

    const s1Validation = buildStrategyValidationSummary({
      system: "S1",
      presetId: activePresetId,
      presetName: activePresetName,
      empiricalOosPassed: empirical?.systems?.S1?.validationGate?.passed === true,
      empiricalOosLabel: empirical?.systems?.S1?.validationGate?.statusLabel,
      accountLiveValidated: Boolean(coinbaseCfg.s1_live_validated),
      paperDaysCompleted: coinbaseCfg.paper_days_completed,
      minPaperDaysRequired: coinbaseCfg.min_paper_days_before_live,
      mode: coinbaseCfg.mode,
    });
    const s2Validation = buildStrategyValidationSummary({
      system: "S2",
      presetId: activePresetId,
      presetName: activePresetName,
      empiricalOosPassed: empirical?.systems?.S2?.validationGate?.passed === true,
      empiricalOosLabel: empirical?.systems?.S2?.validationGate?.statusLabel,
      accountLiveValidated: Boolean(coinbaseCfg.s2_live_validated),
      paperDaysCompleted: coinbaseCfg.paper_days_completed,
      minPaperDaysRequired: coinbaseCfg.min_paper_days_before_live,
      mode: coinbaseCfg.mode,
    });

    const realMarginUsd =
      coinbaseBalance.cfmAvailableMarginUsd !== null && coinbaseBalance.cfmAvailableMarginUsd !== undefined
        ? coinbaseBalance.cfmAvailableMarginUsd
        : coinbaseBalance.availableUsd;
    if (realMarginUsd !== null && Number.isFinite(realMarginUsd) && realMarginUsd >= 1) {
      bot.setLiveCollateralHintUsd(realMarginUsd);
    }
    const marginSource =
      coinbaseBalance.cfmAvailableMarginUsd !== null && coinbaseBalance.cfmAvailableMarginUsd !== undefined
        ? "cfm_margin"
        : coinbaseBalance.source === "accounts_available" || coinbaseBalance.source === "portfolio_spot"
          ? coinbaseBalance.source
          : realMarginUsd !== null
            ? "effective_balance"
            : "paper_capital";

    // Evaluate live risk feasibility dynamically against the real CFM balance read from CDP
    // using the configured S1/S2 percentage split (no hardcoded historical balance).
    const feasibilityBaseUsd =
      realMarginUsd !== null ? realMarginUsd : overview.budget.totalCapitalUsd;
    const s1BasisUsd = Number(((feasibilityBaseUsd * overview.budget.s1Pct) / 100).toFixed(2));
    const s2BasisUsd = Number(((feasibilityBaseUsd * overview.budget.s2Pct) / 100).toFixed(2));

    const paperTradesForFeas = getCoinbaseTrades(user.id, "paper", 500);
    const paperNetPnlUsd = paperTradesForFeas.reduce((acc, t) => acc + (Number(t.pnl_usd) || 0), 0);
    const s1AssetSemaphores = computeS1AssetValidationSemaphores(paperTradesForFeas);

    const cfmMarginFeasibility = computeCfmMarginFeasibility({
      availableMarginUsd: feasibilityBaseUsd,
      marginSource,
      s1CapitalUsd: s1BasisUsd,
      s2CapitalUsd: s2BasisUsd,
      totalCapitalUsd: feasibilityBaseUsd,
      cryptoCapitalUsd: Number((s1BasisUsd + s2BasisUsd).toFixed(2)),
      maxCryptoLeverage: overview.budget.maxCryptoLeverage,
      maxDirectionalExposurePct: overview.budget.maxDirectionalExposurePct,
      betaWeights: overview.budget.betaWeights,
      rules: rawCfg.strategy_rules,
      prices: {
        BTC: pubMarkets.booksByAsset.BTC?.midPrice || botStatus.regimesByAsset.BTC?.lastPrice || 0,
        ETH: pubMarkets.booksByAsset.ETH?.midPrice || botStatus.regimesByAsset.ETH?.lastPrice || 0,
        SOL: pubMarkets.booksByAsset.SOL?.midPrice || botStatus.regimesByAsset.SOL?.lastPrice || 0,
      },
      products: pubMarkets.productsByAsset,
      priceSource: pubMarkets.priceSource,
      maxMarginUtilizationPct: overview.budget.maxMarginUtilizationPct,
      paperTradesCount: paperTradesForFeas.length,
      paperNetPnlUsd,
    });

    const cdpPermissions = buildCdpPermissionsSummary({
      hasCredentials: coinbaseCfg.has_credentials,
      maskedKeyName: coinbaseCfg.masked_key_name,
      permissionsVerified: Boolean(coinbaseCfg.cdp_permissions_verified),
      canTransferBlocked: Boolean(coinbaseCfg.cdp_can_transfer_blocked),
      liveCanView: coinbaseBalance.canView,
      liveCanTrade: coinbaseBalance.canTrade,
      liveCanTransfer: coinbaseBalance.canTransfer,
    });

    res.json({
      ok: true,
      overview,
      coinbase_config: coinbaseCfg,
      coinbase_status: botStatus,
      coinbase_balance: coinbaseBalance,
      cfm_margin_feasibility: cfmMarginFeasibility,
      cdp_permissions: cdpPermissions,
      capital_governance: {
        mode: rawCfg.mode,
        has_credentials: coinbaseCfg.has_credentials,
        source:
          rawCfg.mode === "live" && coinbaseCfg.has_credentials
            ? coinbaseBalance.availableUsd !== null
              ? "coinbase_live_synced"
              : "coinbase_live_unverified"
            : "manual_virtual",
        live_manual_cap_usd: supState.liveCapitalCapUsd ?? null,
        paper_capital_usd: supState.paperCapitalUsd ?? overview.budget.totalCapitalUsd,
        warning: liveBalanceWarning,
      },
      validation_badges: {
        S1: s1Validation.badgeLabel,
        S2: s2Validation.badgeLabel,
      },
      validation_summary: {
        S1: s1Validation,
        S2: s2Validation,
      },
      s1_asset_semaphores: s1AssetSemaphores,
      rule_presets: COINBASE_RULE_PRESETS,
      empirical_backtest_summary: empirical,
    });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 500;
      res.status(status).json({
        ok: false,
        error: String(err?.message || "No se pudo cargar el resumen de portafolio Coinbase."),
      });
    }
  });

  router.post("/api/portfolio/config", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `pconf:${user.id}`, 30)) return;

    const bot = coinbaseBotManager.getBot(user.id);
    const body = req.body || {};
    const rawCfg = getCoinbaseConfig(user.id);
    const hasCreds = Boolean(rawCfg.cdp_key_name.trim() && rawCfg.cdp_private_key_pem.trim());
    const useFullBalance = body.useFullCoinbaseBalance === true;

    let resolvedTotalCapitalUsd: number | undefined =
      body.totalCapitalUsd !== undefined ? Number(body.totalCapitalUsd) : undefined;
    let liveCapCheck: { applyCap: boolean; capUsd: number | null; realAvailUsd: number } | null = null;
    let coinbaseBalance: CoinbaseBalanceView | null = null;

    if (rawCfg.mode === "live" && hasCreds && (resolvedTotalCapitalUsd !== undefined || useFullBalance)) {
      coinbaseBalance = await readUserCoinbaseBalanceSnapshot(user.id, { forceRefresh: true });
      if (useFullBalance) {
        const check = validateLiveCapitalAssignment({
          requestedCapitalUsd: coinbaseBalance.availableUsd ?? 0,
          realAvailableUsd: coinbaseBalance.availableUsd,
          balanceError: coinbaseBalance.error,
        });
        if (!check.ok) {
          res.status(400).json({ ok: false, error: check.error, coinbase_balance: coinbaseBalance });
          return;
        }
        resolvedTotalCapitalUsd = check.effectiveCapitalUsd;
        liveCapCheck = { applyCap: true, capUsd: null, realAvailUsd: coinbaseBalance.availableUsd! };
      } else if (resolvedTotalCapitalUsd !== undefined) {
        const check = validateLiveCapitalAssignment({
          requestedCapitalUsd: resolvedTotalCapitalUsd,
          realAvailableUsd: coinbaseBalance.availableUsd,
          balanceError: coinbaseBalance.error,
        });
        if (!check.ok) {
          res.status(400).json({ ok: false, error: check.error, coinbase_balance: coinbaseBalance });
          return;
        }
        resolvedTotalCapitalUsd = check.effectiveCapitalUsd;
        liveCapCheck = {
          applyCap: true,
          capUsd: check.isCustomLowerCap ? check.effectiveCapitalUsd : null,
          realAvailUsd: coinbaseBalance.availableUsd!,
        };
      }
    }

    const budgetRes = portfolioRiskSupervisor.updateBudgetConfig(user.id, {
      totalCapitalUsd: resolvedTotalCapitalUsd,
      s1Pct: body.s1Pct !== undefined ? Number(body.s1Pct) : undefined,
      s2Pct: body.s2Pct !== undefined ? Number(body.s2Pct) : undefined,
      s3Pct: body.s3Pct !== undefined ? Number(body.s3Pct) : undefined,
      dailyLossLimitPct: body.dailyLossLimitPct !== undefined ? Number(body.dailyLossLimitPct) : undefined,
      weeklyLossLimitPct: body.weeklyLossLimitPct !== undefined ? Number(body.weeklyLossLimitPct) : undefined,
      maxDirectionalExposurePct:
        body.maxDirectionalExposurePct !== undefined ? Number(body.maxDirectionalExposurePct) : undefined,
      maxCryptoLeverage: body.maxCryptoLeverage !== undefined ? Number(body.maxCryptoLeverage) : undefined,
      maxMarginUtilizationPct:
        body.maxMarginUtilizationPct !== undefined ? Number(body.maxMarginUtilizationPct) : undefined,
    });

    if (!budgetRes.ok) {
      res.status(400).json({ ok: false, error: budgetRes.error });
      return;
    }

    let finalBudget = budgetRes.budget;
    if (liveCapCheck?.applyCap) {
      finalBudget = portfolioRiskSupervisor.setLiveCapitalCap(
        user.id,
        liveCapCheck.capUsd,
        liveCapCheck.realAvailUsd
      );
    } else if (rawCfg.mode === "paper" && resolvedTotalCapitalUsd !== undefined) {
      portfolioRiskSupervisor.recordPaperCapitalUsd(user.id, finalBudget.totalCapitalUsd);
    }

    const cbPatch: Record<string, any> = {};
    if (typeof body.s1_enabled === "boolean") cbPatch.s1_enabled = body.s1_enabled;
    if (typeof body.s1_btc_enabled === "boolean") cbPatch.s1_btc_enabled = body.s1_btc_enabled;
    if (typeof body.s1_eth_enabled === "boolean") cbPatch.s1_eth_enabled = body.s1_eth_enabled;
    if (typeof body.s1_sol_enabled === "boolean") cbPatch.s1_sol_enabled = body.s1_sol_enabled;
    if (typeof body.s2_enabled === "boolean") cbPatch.s2_enabled = body.s2_enabled;
    if (typeof body.s2_allow_short === "boolean") cbPatch.s2_allow_short = body.s2_allow_short;
    if (typeof body.spot_post_only_enabled === "boolean") {
      cbPatch.spot_post_only_enabled = body.spot_post_only_enabled;
    }
    if (body.min_paper_days_before_live !== undefined) {
      const days = Number(body.min_paper_days_before_live);
      if (Number.isFinite(days) && days >= 0 && days <= 90) {
        cbPatch.min_paper_days_before_live = days;
      }
    }
    if (body.max_order_notional_usd !== undefined) {
      const cap = Number(body.max_order_notional_usd);
      if (Number.isFinite(cap) && cap >= 50 && cap <= 100_000) {
        cbPatch.max_order_notional_usd = cap;
      }
    }
    if (body.strategy_rules && typeof body.strategy_rules === "object") {
      const currentCfg = getCoinbaseConfig(user.id);
      cbPatch.strategy_rules = sanitizeCoinbaseStrategyRules(
        body.strategy_rules,
        currentCfg.strategy_rules
      );
    }
    if (Object.keys(cbPatch).length > 0) {
      saveCoinbaseConfig(user.id, cbPatch, { durableSync: true });
    }

    recordAudit(
      user.id,
      user.email,
      "PORTFOLIO_CONFIG_UPDATE",
      `$${finalBudget.totalCapitalUsd}`,
      `S1=${finalBudget.s1Pct}% / S2=${finalBudget.s2Pct}% / S3=${finalBudget.s3Pct}%`,
      clientIp(req)
    );

    res.json({
      ok: true,
      budget: finalBudget,
      overview: portfolioRiskSupervisor.evaluatePortfolio(user.id, bot.buildLiveSupervisorTelemetry()),
      coinbase_config: getCoinbaseConfigForClient(user.id),
      ...(coinbaseBalance ? { coinbase_balance: coinbaseBalance } : {}),
    });
  });

  router.post("/api/coinbase/rules", (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbrules:${user.id}`, 30)) return;

    const body = req.body || {};
    const currentCfg = getCoinbaseConfig(user.id);

    let nextRules = cloneCoinbaseStrategyRules(currentCfg.strategy_rules);
    if (body.reset === true) {
      nextRules = cloneCoinbaseStrategyRules(DEFAULT_COINBASE_STRATEGY_RULES);
    } else if (typeof body.presetId === "string" && !body.rules) {
      const preset = getPresetRulesById(body.presetId);
      if (!preset) {
        res.status(400).json({ ok: false, error: `Preset de reglas desconocido: ${body.presetId}` });
        return;
      }
      nextRules = preset;
    } else {
      const candidate = body.rules && typeof body.rules === "object" ? body.rules : body;
      nextRules = sanitizeCoinbaseStrategyRules(candidate, currentCfg.strategy_rules);
    }

    saveCoinbaseConfig(
      user.id,
      {
        strategy_rules: nextRules,
        s2_allow_short: nextRules.s2.allowShort,
      },
      { durableSync: true }
    );

    recordAudit(
      user.id,
      user.email,
      "COINBASE_RULES_UPDATE",
      nextRules.presetId,
      `session=${nextRules.sessionFilter.enabled ? "ON" : "24/7"}, adx1h>=${nextRules.regime.trendMinAdx1h}, donchian=${nextRules.s1.donchianPeriod}, s2Risk=${(nextRules.s2.maxTotalRiskPct * 100).toFixed(2)}%`,
      clientIp(req)
    );

    res.json({
      ok: true,
      strategy_rules: nextRules,
      coinbase_config: getCoinbaseConfigForClient(user.id),
    });
  });

  router.get("/api/coinbase/config/export", (req, res) => {
    const user = getCurrentUser(req);
    const presetParam = String(req.query.preset || "").trim();
    const rawCfg = getCoinbaseConfig(user.id);
    const supState = portfolioRiskSupervisor.getUserState(user.id);

    let bundle;
    let filename = "coinbase-quant-config.json";
    if (presetParam) {
      const presetRules = getPresetRulesById(presetParam);
      if (!presetRules) {
        res.status(400).json({ ok: false, error: `Preset desconocido: ${presetParam}` });
        return;
      }
      const presetMeta = COINBASE_RULE_PRESETS.find((p) => p.id === presetParam);
      bundle = buildCoinbaseConfigExportPayload({
        rules: presetRules,
        name: presetMeta?.name || presetParam,
        note: presetMeta?.tagline || "Preset exportado desde Coinbase Futuros",
        budget: {
          s1Pct: 45,
          s2Pct: 30,
          s3Pct: 25,
          dailyLossLimitPct: supState.budget.dailyLossLimitPct,
          weeklyLossLimitPct: supState.budget.weeklyLossLimitPct,
          maxDirectionalExposurePct: supState.budget.maxDirectionalExposurePct,
          maxCryptoLeverage: supState.budget.maxCryptoLeverage,
          maxMarginUtilizationPct: supState.budget.maxMarginUtilizationPct,
        },
        coinbaseConfig: {
          s1_enabled: true,
          s2_enabled: true,
          s2_allow_short: presetRules.s2.allowShort,
          spot_post_only_enabled: rawCfg.spot_post_only_enabled,
          max_order_notional_usd: Math.max(4500, rawCfg.max_order_notional_usd),
        },
      });
      filename =
        presetParam === "pro_profitable"
          ? "coinbase-pro-profitable-config.json"
          : `coinbase-${presetParam}-config.json`;
    } else {
      bundle = buildCoinbaseConfigExportPayload({
        rules: rawCfg.strategy_rules,
        name: `Config Coinbase (${rawCfg.strategy_rules.presetId})`,
        note: "Exportación segura sin credenciales API CDP.",
        budget: supState.budget,
        coinbaseConfig: {
          s1_enabled: rawCfg.s1_enabled,
          s2_enabled: rawCfg.s2_enabled,
          s2_allow_short: rawCfg.s2_allow_short,
          spot_post_only_enabled: rawCfg.spot_post_only_enabled,
          max_order_notional_usd: rawCfg.max_order_notional_usd,
        },
      });
    }

    recordAudit(
      user.id,
      user.email,
      "COINBASE_CONFIG_EXPORT",
      filename,
      `preset=${bundle.strategy_rules.presetId}`,
      clientIp(req)
    );

    if (String(req.query.download || "") === "1" || String(req.query.download || "") === "true") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(JSON.stringify(bundle, null, 2));
      return;
    }

    res.json({ ok: true, filename, bundle });
  });

  router.post("/api/coinbase/config/import", (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbimp:${user.id}`, 20)) return;

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const rawCandidate =
      body.bundle !== undefined
        ? body.bundle
        : body.payload !== undefined
          ? body.payload
          : body.rawJson !== undefined
            ? body.rawJson
            : body;

    const currentCfg = getCoinbaseConfig(user.id);
    const parsed = parseCoinbaseConfigImportPayload(rawCandidate, currentCfg.strategy_rules);
    if (!parsed.ok || !parsed.bundle) {
      res.status(400).json({ ok: false, error: parsed.error || "Configuración JSON inválida." });
      return;
    }

    const { bundle } = parsed;
    const cbPatch: Record<string, any> = {
      strategy_rules: bundle.strategy_rules,
      s2_allow_short: bundle.strategy_rules.s2.allowShort,
    };
    if (bundle.system_toggles) {
      cbPatch.s1_enabled = bundle.system_toggles.s1_enabled;
      cbPatch.s2_enabled = bundle.system_toggles.s2_enabled;
      cbPatch.s2_allow_short = bundle.system_toggles.s2_allow_short;
      if (bundle.system_toggles.spot_post_only_enabled !== undefined) {
        cbPatch.spot_post_only_enabled = bundle.system_toggles.spot_post_only_enabled;
      }
      if (bundle.system_toggles.max_order_notional_usd !== undefined) {
        cbPatch.max_order_notional_usd = bundle.system_toggles.max_order_notional_usd;
      }
    }

    saveCoinbaseConfig(user.id, cbPatch, { durableSync: true });

    let updatedBudget = portfolioRiskSupervisor.getUserState(user.id).budget;
    if (bundle.portfolio_allocation && body.applyAllocation !== false) {
      const allocRes = portfolioRiskSupervisor.updateBudgetConfig(user.id, bundle.portfolio_allocation);
      if (allocRes.ok) {
        updatedBudget = allocRes.budget;
      }
    }

    recordAudit(
      user.id,
      user.email,
      "COINBASE_CONFIG_IMPORT",
      bundle.strategy_rules.presetId,
      `session=${bundle.strategy_rules.sessionFilter.enabled ? "FILTERED" : "24/7"}, S1=${cbPatch.s1_enabled ?? currentCfg.s1_enabled}, S2=${cbPatch.s2_enabled ?? currentCfg.s2_enabled}`,
      clientIp(req)
    );

    res.json({
      ok: true,
      name: bundle.name || null,
      note: bundle.note || null,
      strategy_rules: bundle.strategy_rules,
      coinbase_config: getCoinbaseConfigForClient(user.id),
      budget: updatedBudget,
    });
  });

  router.post("/api/portfolio/kill-switch", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `pkill:${user.id}`, 20)) return;

    const action = String(req.body?.action || "").trim().toLowerCase();
    const bot = coinbaseBotManager.getBot(user.id);

    if (action === "admin_master_pause" || action === "admin_master_resume") {
      const admin = requireAdmin(req);
      const pause = action === "admin_master_pause";
      portfolioRiskSupervisor.setAdminMasterSwitch(
        pause,
        pause ? `Master Kill Switch activado por Admin (${admin.email})` : ""
      );
      recordAudit(admin.id, admin.email, "ADMIN_MASTER_KILL_SWITCH", pause ? "PAUSED" : "RESUMED", "", clientIp(req));
      res.json({ ok: true, admin_master: portfolioRiskSupervisor.getAdminMasterSwitch() });
      return;
    }

    if (action === "pause_all") {
      const st = portfolioRiskSupervisor.setManualPauseAll(
        user.id,
        true,
        String(req.body?.reason || "Pausa Global Manual activada desde la terminal")
      );
      recordAudit(user.id, user.email, "PORTFOLIO_PAUSE_ALL", "ALL", st.manualPauseReason, clientIp(req));
      res.json({ ok: true, state: st });
      return;
    }

    if (action === "resume_all" || action === "reset_daily_kill_switch") {
      const snap = portfolioRiskSupervisor.evaluatePortfolio(
        user.id,
        bot.buildLiveSupervisorTelemetry()
      );
      const st = portfolioRiskSupervisor.resumeGlobalTrading(
        user.id,
        snap.pnl.consolidatedWeekUsd,
        Date.now(),
        snap.pnl.consolidatedTodayUsd
      );
      bot.clearReconciliationHalt();
      const updatedOverview = portfolioRiskSupervisor.evaluatePortfolio(
        user.id,
        bot.buildLiveSupervisorTelemetry()
      );
      recordAudit(user.id, user.email, "PORTFOLIO_RESUME_ALL", "ALL", "Reactivación manual / Reset Kill Switch", clientIp(req));
      res.json({ ok: true, state: st, overview: updatedOverview });
      return;
    }

    if (action === "close_coinbase") {
      const closeKalshi = req.body?.closeKalshiPositions === true;
      const flattenRes = await bot.emergencyFlattenAll({ closeKalshiPositions: closeKalshi });
      recordAudit(
        user.id,
        user.email,
        "COINBASE_EMERGENCY_CLOSE_ALL",
        "COINBASE",
        `verifiedFlat=${flattenRes.verifiedFlat}, closed=${flattenRes.closeOrdersSent}`,
        clientIp(req)
      );
      res.status(flattenRes.ok ? 200 : 500).json(flattenRes);
      return;
    }

    res.status(400).json({ ok: false, error: `Acción de Kill Switch desconocida: ${action}` });
  });

  // ==========================================================================
  // 2. WRITE-ONLY CDP CREDENTIALS & LIVE MODE GATING
  // ==========================================================================

  router.post("/api/coinbase/credentials", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbcred:${user.id}`, 10)) return;

    const keyName = String(req.body?.keyName || "").trim();
    const privateKeyPem = String(req.body?.privateKeyPem || "").trim();

    if (!keyName || !privateKeyPem) {
      res.status(400).json({ ok: false, error: "Debes proporcionar keyName y privateKeyPem ECDSA de Coinbase CDP." });
      return;
    }

    try {
      parseAndValidateCdpEcdsaKey(privateKeyPem);
    } catch (err: any) {
      res.status(400).json({ ok: false, error: err?.message || "Llave privada CDP inválida." });
      return;
    }

    const client = deps.clientFactoryForVerify
      ? deps.clientFactoryForVerify(keyName, privateKeyPem, user.id)
      : new CoinbaseClient({ credentials: { keyName, privateKeyPem }, userId: user.id });

    try {
      const permCheck = await client.verifyKeyPermissionsForLive();
      if (!permCheck.ok) {
        recordAudit(
          user.id,
          user.email,
          "COINBASE_KEY_REJECTED",
          maskCdpKeyName(keyName),
          permCheck.error || "invalid_permissions",
          clientIp(req)
        );
        res.status(400).json({
          ok: false,
          error: permCheck.error,
          can_transfer_blocked: permCheck.permissions.canTransfer,
        });
        return;
      }

      saveCoinbaseConfig(
        user.id,
        {
          cdp_key_name: keyName,
          cdp_private_key_pem: privateKeyPem,
          cdp_permissions_verified: true,
          cdp_can_transfer_blocked: false,
        },
        { durableSync: true }
      );

      recordAudit(
        user.id,
        user.email,
        "COINBASE_KEY_SAVED",
        maskCdpKeyName(keyName),
        "Permisos verificados (View+Trade, sin Transfer)",
        clientIp(req)
      );

      const freshBalance = await readUserCoinbaseBalanceSnapshot(user.id, { forceRefresh: true });

      // Write-only guarantee: response NEVER includes `keyName` or `privateKeyPem`!
      res.json({
        ok: true,
        has_credentials: true,
        masked_key_name: maskCdpKeyName(keyName),
        permissions: {
          canView: permCheck.permissions.canView,
          canTrade: permCheck.permissions.canTrade,
          canTransfer: permCheck.permissions.canTransfer,
        },
        coinbase_balance: freshBalance,
      });
    } catch (err: any) {
      res.status(400).json({
        ok: false,
        error: `No se pudieron verificar los permisos de la API Key en Coinbase: ${err?.message || "error_red"}`,
      });
    }
  });

  router.delete("/api/coinbase/credentials", (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbcred:${user.id}`, 10)) return;
    const bot = coinbaseBotManager.getBot(user.id);
    bot.stop("Credenciales CDP eliminadas");
    bot.setLiveCollateralHintUsd(null);
    balanceCacheByUser.delete(user.id);
    clearCoinbaseCredentials(user.id);
    portfolioRiskSupervisor.restorePaperCapitalOnModeSwitch(user.id);
    recordAudit(user.id, user.email, "COINBASE_KEY_DELETED", "CDP", "Credenciales borradas", clientIp(req));
    res.json({ ok: true, coinbase_config: getCoinbaseConfigForClient(user.id) });
  });

  const buildCoinbaseSyncPayload = (userId: number) => {
    const pubCfg = getCoinbaseConfigForClient(userId);
    const botStatus = coinbaseBotManager.getBot(userId).getStatus();
    return {
      mode: pubCfg.mode,
      paper_days_completed: pubCfg.paper_days_completed,
      paper_days_calendar: pubCfg.paper_days_calendar,
      paper_days_running: pubCfg.paper_days_running,
      coinbase_config: pubCfg,
      status: botStatus,
    };
  };

  router.post("/api/coinbase/mode", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbmode:${user.id}`, 12)) return;

    const targetMode = String(req.body?.mode || "").trim().toLowerCase();
    if (targetMode !== "paper" && targetMode !== "live") {
      res.status(400).json({
        ok: false,
        error: "Modo inválido (usa 'paper' o 'live').",
        ...buildCoinbaseSyncPayload(user.id),
      });
      return;
    }

    const bot = coinbaseBotManager.getBot(user.id);
    if (targetMode === "paper") {
      bot.stop("Cambio a modo PAPER");
      saveCoinbaseConfig(user.id, { mode: "paper" }, { durableSync: true });
      portfolioRiskSupervisor.restorePaperCapitalOnModeSwitch(user.id);
      res.json({ ok: true, ...buildCoinbaseSyncPayload(user.id) });
      return;
    }

    // Switching to LIVE requires:
    // 1) Password + 2FA (if enabled) re-authentication
    const fullUser = getUserById(user.id);
    const password = String(req.body?.password || "");
    if (!fullUser || !password || !verifyPassword(password, fullUser.password_hash)) {
      res.status(401).json({
        ok: false,
        error: "Reautenticación fallida: ingresa tu contraseña actual para habilitar dinero real (LIVE).",
        ...buildCoinbaseSyncPayload(user.id),
      });
      return;
    }
    const totpState = getUserTotpState(user.id);
    if (totpState.enabled && totpState.secret) {
      const code = String(req.body?.totpCode || "").trim();
      if (!verifyTotpCode(totpState.secret, code)) {
        res.status(401).json({
          ok: false,
          error: "Código 2FA (Authenticator) requerido o inválido para pasar a modo LIVE.",
          ...buildCoinbaseSyncPayload(user.id),
        });
        return;
      }
    }

    // 2) Explicit written confirmation phrase
    const confirmText = String(req.body?.confirmationText || "").trim();
    if (confirmText !== LIVE_CONFIRMATION_PHRASE) {
      res.status(400).json({
        ok: false,
        error: `Confirmación escrita inválida. Debes escribir exactamente: "${LIVE_CONFIRMATION_PHRASE}"`,
        ...buildCoinbaseSyncPayload(user.id),
      });
      return;
    }

    // 3) Check Validation Gate ("NO VALIDADO" requires explicit extra written confirmation!)
    const rawCfg = getCoinbaseConfig(user.id);
    const paperProgress = computeCoinbasePaperProgress(rawCfg);
    const empirical = getEmpiricalSummary();
    const s1Unvalidated =
      rawCfg.s1_enabled &&
      !rawCfg.s1_live_validated &&
      empirical?.systems?.S1?.validationGate?.passed !== true;
    const s2Unvalidated =
      rawCfg.s2_enabled &&
      !rawCfg.s2_live_validated &&
      empirical?.systems?.S2?.validationGate?.passed !== true;

    if (s1Unvalidated || s2Unvalidated) {
      const unvalConfirm = String(req.body?.unvalidatedConfirmationText || "").trim();
      if (unvalConfirm !== UNVALIDATED_OOS_CONFIRMATION_PHRASE) {
        res.status(400).json({
          ok: false,
          code: "UNVALIDATED_SYSTEM_CONFIRMATION_REQUIRED",
          error: `Al menos un sistema activo está etiquetado "NO VALIDADO" en OOS. Si aún deseas operar bajo tu responsabilidad, escribe adicionalmente: "${UNVALIDATED_OOS_CONFIRMATION_PHRASE}"`,
          ...buildCoinbaseSyncPayload(user.id),
        });
        return;
      }
    }

    // 4) N-day paper gate + verified CDP keys without `can_transfer`
    if (!rawCfg.cdp_key_name || !rawCfg.cdp_private_key_pem || !rawCfg.cdp_permissions_verified || rawCfg.cdp_can_transfer_blocked) {
      res.status(400).json({
        ok: false,
        error: "Configura y verifica primero una API Key CDP ECDSA válida (View + Trade, sin Transfer).",
        ...buildCoinbaseSyncPayload(user.id),
      });
      return;
    }

    if (paperProgress.paper_days_completed < paperProgress.min_paper_days_before_live) {
      res.status(400).json({
        ok: false,
        error: `Debes completar al menos ${paperProgress.min_paper_days_before_live} días en modo PAPER antes de activar LIVE (actual: ${paperProgress.paper_days_completed} días · cal: ${paperProgress.paper_days_calendar}d · motor: ${paperProgress.paper_days_running}d).`,
        ...buildCoinbaseSyncPayload(user.id),
      });
      return;
    }

    bot.stop("Cambio a modo LIVE");
    saveCoinbaseConfig(
      user.id,
      {
        mode: "live",
        live_activated_at: rawCfg.live_activated_at || new Date().toISOString(),
      },
      { durableSync: true }
    );

    const liveBalance = await readUserCoinbaseBalanceSnapshot(user.id, { forceRefresh: true });
    let balanceWarning: string | null = null;
    if (liveBalance.availableUsd !== null) {
      const syncRes = portfolioRiskSupervisor.syncCapitalWithCoinbaseLiveBalance(
        user.id,
        liveBalance.availableUsd
      );
      balanceWarning = syncRes.warning;
    }

    recordAudit(user.id, user.email, "COINBASE_LIVE_ENABLED", "LIVE", `Tamaño inicial protegido ${rawCfg.initial_live_size_cap_pct}%`, clientIp(req));
    logEvent("WARN", `⚠️ Modo LIVE de Coinbase habilitado con tamaño inicial protegido al ${rawCfg.initial_live_size_cap_pct}% durante ${rawCfg.initial_live_ramp_days} días.`, user.id);

    res.json({
      ok: true,
      ...buildCoinbaseSyncPayload(user.id),
      coinbase_balance: liveBalance,
      balance_warning: balanceWarning,
    });
  });

  // ==========================================================================
  // 3. BOT LIFECYCLE, POSITIONS, TRADES & ASYNC WORKER BACKTESTER
  // ==========================================================================

  router.post("/api/coinbase/start", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbstart:${user.id}`, 15)) return;
    if (!isSubscriptionActive(user)) {
      res.status(403).json({ ok: false, error: "Suscripción inactiva.", ...buildCoinbaseSyncPayload(user.id) });
      return;
    }

    const bot = coinbaseBotManager.getBot(user.id);
    const startRes = await bot.start();
    if (!startRes.ok) {
      res.status(400).json({ ok: false, error: startRes.error, ...buildCoinbaseSyncPayload(user.id) });
      return;
    }
    res.json({ ok: true, ...buildCoinbaseSyncPayload(user.id) });
  });

  router.post("/api/coinbase/stop", (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbstop:${user.id}`, 20)) return;
    const bot = coinbaseBotManager.getBot(user.id);
    bot.stop("Detenido desde panel web");
    res.json({ ok: true, status: bot.getStatus() });
  });

  router.post("/api/coinbase/close-all", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbclose:${user.id}`, 15)) return;
    const bot = coinbaseBotManager.getBot(user.id);
    const r = await bot.emergencyFlattenAll({ closeKalshiPositions: false });
    res.status(r.ok ? 200 : 500).json(r);
  });

  router.get("/api/coinbase/positions", (req, res) => {
    try {
      const user = getCurrentUser(req);
      const cfg = getCoinbaseConfigForClient(user.id);
      res.json({
        ok: true,
        mode: cfg.mode,
        positions: getCoinbaseOpenPositions(user.id, cfg.mode),
        status: coinbaseBotManager.getBot(user.id).getStatus(),
      });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 500;
      res.status(status).json({
        ok: false,
        error: String(err?.message || "No se pudieron cargar las posiciones de Coinbase."),
      });
    }
  });

  router.get("/api/coinbase/trades", (req, res) => {
    try {
      const user = getCurrentUser(req);
      const cfg = getCoinbaseConfigForClient(user.id);
      const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100)));
      const includeArchived =
        req.query.include_archived === "1" || req.query.include_archived === "true";
      const trades = getCoinbaseTrades(user.id, undefined, limit, { includeArchived }).map((t) =>
        enrichCoinbaseTradeRecord(t)
      );
      const archived = getArchivedCoinbaseTrades(user.id, undefined, 200);
      res.json({
        ok: true,
        mode: cfg.mode,
        trades,
        archived_count: archived.length,
        equity_snapshots: getCoinbaseEquitySnapshots(user.id, { includeArchived }),
      });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 500;
      res.status(status).json({
        ok: false,
        error: String(err?.message || "No se pudo cargar el historial de operaciones de Coinbase."),
      });
    }
  });

  router.post("/api/coinbase/paper/reset-baseline", (req, res) => {
    try {
      const user = getCurrentUser(req);
      if (!enforceWriteRateLimit(req, res, `cbresetbase:${user.id}`, 10)) return;
      const reason = String(req.body?.reason || "manual_paper_baseline_reset").slice(0, 120);
      const result = resetCoinbasePaperBaseline(user.id, reason);
      coinbaseBotManager.getBot(user.id).clearPendingPaperEquityBuffer();
      recordAudit(
        user.id,
        user.email,
        "COINBASE_PAPER_BASELINE_RESET",
        result.baselineId,
        JSON.stringify({
          archivedCount: result.archivedCount,
          archivedSnapshotsCount: result.archivedSnapshotsCount,
        }),
        clientIp(req)
      );
      logEvent(
        "INFO",
        `📦 Nueva base limpia Paper iniciada (${result.archivedCount} trades legados archivados sin borrar).`,
        user.id
      );
      res.json({
        ok: true,
        ...result,
      });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 500;
      res.status(status).json({
        ok: false,
        error: String(err?.message || "No se pudo iniciar la nueva base Paper."),
      });
    }
  });

  router.get("/api/coinbase/market-charts", async (req, res) => {
    const user = getCurrentUser(req);
    const rawAsset = String(req.query.asset || "BTC").toUpperCase();
    const asset: CryptoAssetSymbol =
      rawAsset === "ETH" || rawAsset === "SOL" ? rawAsset : "BTC";
    const rawTf = String(req.query.timeframe || "15m").toLowerCase();
    const timeframe: "15m" | "1h" = rawTf === "1h" ? "1h" : "15m";

    const cfg = getCoinbaseConfig(user.id);
    const bot = coinbaseBotManager.getBot(user.id);
    const supState = portfolioRiskSupervisor.getUserState(user.id);
    const valBudget = validatePortfolioBudgetConfig(supState.budget).budget;
    const s1Cap = valBudget.s1CapitalUsd;
    const s2Cap = valBudget.s2CapitalUsd;
    const ruleBundle = buildStrategyConfigsFromRules(cfg.strategy_rules);

    try {
      const cached = bot.getCachedMarketData(asset);
      const cacheFresh =
        cached.candles15m.length >= 40 &&
        cached.candles1h.length >= 40 &&
        cached.book !== null &&
        Date.now() - cached.updatedAtMs <= 120_000;

      let product = cached.product || DEFAULT_CFM_PRODUCT_SPECS[asset];
      let candles15m = cached.candles15m;
      let candles1h = cached.candles1h;
      let book = cached.book;
      let regimeDecision = cached.regimeDecision;

      if (!cacheFresh) {
        if (deps.publicMarketChartsProvider) {
          const supplied = await deps.publicMarketChartsProvider(asset);
          product = supplied.product;
          candles15m = supplied.candles15m;
          candles1h = supplied.candles1h;
          book = supplied.book;
        } else {
          const cacheDir = path.resolve(process.cwd(), "data/coinbase-candle-cache");
          const pubClient = new CoinbaseClient({
            publicRatePerSec: 8,
            diskCacheDir: cacheDir,
            maxDiskCacheBytes: 25 * 1024 * 1024,
          });
          const specs = await pubClient.resolveCfmNanoPerpProducts();
          product = specs[asset];
          const nowSec = Math.floor(Date.now() / 1000);
          const endSec = Math.floor(nowSec / 900) * 900;
          const ds15 = await pubClient.fetchAssetCandlesWithMetadata({
            asset,
            granularity: "FIFTEEN_MINUTE",
            startSec: endSec - 260 * 900,
            endSec,
            productSpec: product,
            useCache: true,
          });
          const ds1h = await pubClient.fetchAssetCandlesWithMetadata({
            asset,
            granularity: "ONE_HOUR",
            startSec: endSec - 520 * 3600,
            endSec,
            productSpec: product,
            useCache: true,
          });
          candles15m = ds15.candles;
          candles1h = ds1h.candles;
          book = await pubClient.getPublicProductBook(product.productId);
        }

        if (candles15m.length >= 40 && candles1h.length >= 40) {
          const lastBar = candles15m[candles15m.length - 1];
          regimeDecision = evaluateCryptoRegime({
            candles15m,
            candles1h,
            evalCloseTs: lastBar.ts + 900,
            prevState: null,
            config: ruleBundle.regimeConfig,
          });
        }
      } else {
        // Recompute regime dynamically using latest saved rules so immediate admin tweaks show up right away
        const lastBar = candles15m[candles15m.length - 1];
        regimeDecision = evaluateCryptoRegime({
          candles15m,
          candles1h,
          evalCloseTs: lastBar.ts + 900,
          prevState: null,
          config: ruleBundle.regimeConfig,
        });
      }

      const gates = evaluateAssetLiveGates({
        asset,
        candles15m,
        candles1h,
        book,
        regimeDecision,
        rules: cfg.strategy_rules,
        s1CapitalUsd: s1Cap,
        s2CapitalUsd: s2Cap,
        product,
        s1Enabled: cfg.s1_enabled,
        s2Enabled: cfg.s2_enabled,
        lastSlExitBarTs: cached.lastSlBarTsS1,
      });

      const chartData = buildCoinbaseMarketChartsData({
        asset,
        timeframe,
        candles15m,
        candles1h,
        book,
        regimeDecision,
        gates,
        rules: cfg.strategy_rules,
        product,
      });

      res.json({ ok: true, ...chartData });
    } catch (err: any) {
      res.status(500).json({
        ok: false,
        error: `No se pudieron cargar las gráficas en vivo de ${asset}: ${err?.message || "network_error"}`,
      });
    }
  });

  router.get("/api/coinbase/analytics", async (req, res) => {
    try {
      const user = getCurrentUser(req);
      const rawMode = String(req.query.mode || "all").toLowerCase();
      const modeFilter: "all" | "paper" | "live" =
        rawMode === "paper" || rawMode === "live" ? rawMode : "all";
      const rawAsset = String(req.query.asset || "ALL").toUpperCase();
      const assetFilter: "ALL" | CryptoAssetSymbol =
        rawAsset === "BTC" || rawAsset === "ETH" || rawAsset === "SOL" ? rawAsset : "ALL";
      const forceRefreshBalance =
        req.query.refresh_balance === "1" || req.query.refresh_balance === "true";

      let coinbaseBalance: CoinbaseBalanceView;
      try {
        coinbaseBalance = await readUserCoinbaseBalanceSnapshot(user.id, {
          forceRefresh: forceRefreshBalance,
        });
      } catch (balErr: any) {
        coinbaseBalance = {
          configured: false,
          availableUsd: null,
          accountsAvailableUsd: null,
          accountsHoldUsd: null,
          portfolioUsdAvailable: null,
          cfmAvailableMarginUsd: null,
          cfmTotalUsdBalance: null,
          cbiUsdBalance: null,
          futuresBuyingPowerUsd: null,
          usdcAvailableUsd: 0,
          portfolioUuid: null,
          portfolioType: null,
          canView: null,
          canTrade: null,
          canTransfer: null,
          source: "unavailable",
          fetchedAtIso: null,
          error: String(balErr?.message || "balance_sync_fallback"),
        };
      }

      const supState = portfolioRiskSupervisor.getUserState(user.id);
      const valBudget = validatePortfolioBudgetConfig(supState.budget).budget;

      const realMarginUsd =
        coinbaseBalance.cfmAvailableMarginUsd !== null && coinbaseBalance.cfmAvailableMarginUsd !== undefined
          ? coinbaseBalance.cfmAvailableMarginUsd
          : coinbaseBalance.availableUsd;
      if (realMarginUsd !== null && Number.isFinite(realMarginUsd) && realMarginUsd >= 1) {
        coinbaseBotManager.getBot(user.id).setLiveCollateralHintUsd(realMarginUsd);
      }

      const capitalBase = resolveCoinbaseAnalyticsCapitalBase({
        modeFilter,
        paperTotalCapitalUsd: supState.paperCapitalUsd ?? null,
        s1Pct: valBudget.s1Pct,
        s2Pct: valBudget.s2Pct,
        fallbackCryptoCapitalUsd: valBudget.cryptoCapitalUsd,
        realCoinbaseBalanceUsd: realMarginUsd,
        realBalanceSource: coinbaseBalance.source,
        realBalanceFetchedAtIso: coinbaseBalance.fetchedAtIso,
      });

      // Non-destructively archive legacy distorted oversized Paper trades once if present
      // (e.g. $37-$38 risk per trade vs ~$182.84 Paper base) so active baseline metrics are clean.
      const autoArchiveRes = archiveCoinbasePaperTrades(user.id, {
        onlyOversized: true,
        paperCryptoCapitalUsd: capitalBase.paperBaseUsd,
        reason: "legacy_oversized_paper_baseline_v2191",
      });
      if (autoArchiveRes.archivedCount > 0) {
        coinbaseBotManager.getBot(user.id).clearPendingPaperEquityBuffer();
        logEvent(
          "INFO",
          `📦 Archivados automáticamente ${autoArchiveRes.archivedCount} trades Paper legados distorsionados (sin borrar) para iniciar base limpia acorde al capital Paper ($${capitalBase.paperBaseUsd.toFixed(2)}).`,
          user.id
        );
      }

      const latestCfg = getCoinbaseConfigForClient(user.id);
      const paperBaselineResetAt = latestCfg.paper_baseline_reset_at ?? null;
      const trades = getCoinbaseTrades(user.id, undefined, 1000, { includeArchived: false });
      const archivedTrades = getArchivedCoinbaseTrades(user.id, undefined, 50).map((t) =>
        enrichCoinbaseTradeRecord(t)
      );
      const snapshots = getCoinbaseEquitySnapshots(user.id, {
        includeArchived: false,
        sinceIso: paperBaselineResetAt,
      });

      const liveReport = buildCoinbaseAnalyticsReport({
        trades,
        snapshots,
        initialCapitalUsd: capitalBase.initialCapitalUsd,
        modeFilter,
        assetFilter,
        paperBaselineResetAt,
      });

      const s1AssetSemaphores = computeS1AssetValidationSemaphores(trades);

      res.json({
        ok: true,
        active_mode: latestCfg.mode,
        mode_filter: modeFilter,
        asset_filter: assetFilter,
        counts_by_mode: liveReport.modeCounts,
        capital_base: capitalBase,
        s1_asset_semaphores: s1AssetSemaphores,
        budget: valBudget,
        live: liveReport,
        archived_paper_count: archivedTrades.filter((t) => t.mode === "paper").length,
        archived_trades: archivedTrades,
        paper_baseline_reset_at: paperBaselineResetAt,
        balance_sync_warning: coinbaseBalance.error || null,
        empirical_backtest: getEmpiricalSummary(),
      });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 500;
      res.status(status).json({
        ok: false,
        error: String(err?.message || "No se pudo sincronizar la analítica de Coinbase."),
      });
    }
  });

  router.post("/api/coinbase/backtest", async (req, res) => {
    const user = getCurrentUser(req);
    if (!enforceWriteRateLimit(req, res, `cbbt:${user.id}`, 10)) return;

    const days = Math.max(30, Math.min(180, Number(req.body?.days || 120)));
    const rawAssets: string[] = Array.isArray(req.body?.assets) ? req.body.assets : ["BTC", "ETH", "SOL"];
    const selectedAssets = rawAssets.filter(
      (a): a is CryptoAssetSymbol => a === "BTC" || a === "ETH" || a === "SOL"
    );
    if (selectedAssets.length === 0) {
      res.status(400).json({ ok: false, error: "Selecciona al menos un activo válido (BTC, ETH, SOL)." });
      return;
    }

    const savedCfg = getCoinbaseConfig(user.id);
    const effectiveRules =
      req.body?.strategyRules && typeof req.body.strategyRules === "object"
        ? sanitizeCoinbaseStrategyRules(req.body.strategyRules, savedCfg.strategy_rules)
        : savedCfg.strategy_rules;
    const ruleBundle = buildStrategyConfigsFromRules(effectiveRules);

    try {
      const cacheDir = path.resolve(process.cwd(), "data/coinbase-candle-cache");
      const pubClient = new CoinbaseClient({
        publicRatePerSec: 8,
        diskCacheDir: cacheDir,
        maxDiskCacheBytes: 25 * 1024 * 1024,
      });

      const specs = await pubClient.resolveCfmNanoPerpProducts();
      const endSec = Math.floor(Date.now() / 3600_000) * 3600;
      const startSec = endSec - days * 86_400;

      const assetsInput: AssetBacktestInputData[] = [];
      for (const asset of selectedAssets) {
        const spec = specs[asset];
        const ds15 = await pubClient.fetchAssetCandlesWithMetadata({
          asset,
          granularity: "FIFTEEN_MINUTE",
          startSec,
          endSec,
          productSpec: spec,
          useCache: true,
        });
        const ds1h = await pubClient.fetchAssetCandlesWithMetadata({
          asset,
          granularity: "ONE_HOUR",
          startSec,
          endSec,
          productSpec: spec,
          useCache: true,
        });
        assetsInput.push({
          asset,
          product: spec,
          dataSource: ds15.dataSource,
          basisOverlap: ds15.basisOverlap,
          candles15m: ds15.candles,
          candles1h: ds1h.candles,
        });
      }

      const supState = portfolioRiskSupervisor.getUserState(user.id);
      const enq = coinbaseBacktestJobManager.enqueueJob({
        userId: user.id,
        assetsInput,
        config: {
          ...ruleBundle.backtestOverrides,
          totalPortfolioCapitalUsd: Number(req.body?.totalCapitalUsd || supState.budget.totalCapitalUsd || 7_000),
          s1AllocationPct: Number(req.body?.s1Pct || supState.budget.s1Pct || 45),
          s2AllocationPct: Number(req.body?.s2Pct || supState.budget.s2Pct || 30),
        },
      });

      if (!enq.accepted) {
        res.status(429).json({ ok: false, error: enq.reason });
        return;
      }

      res.status(202).json({
        ok: true,
        jobId: enq.jobId,
        status: enq.job?.status,
        applied_rules: effectiveRules,
      });
    } catch (err: any) {
      res.status(500).json({
        ok: false,
        error: `Error al preparar el backtest de Coinbase: ${err?.message || "unknown_error"}`,
      });
    }
  });

  router.get("/api/coinbase/backtest/:jobId", (req, res) => {
    const user = getCurrentUser(req);
    const job = coinbaseBacktestJobManager.getJob(String(req.params.jobId || ""), user.id);
    if (!job) {
      res.status(404).json({ ok: false, error: "Job de backtest no encontrado." });
      return;
    }
    res.json({ ok: true, job });
  });

  router.post("/api/coinbase/backtest/:jobId/cancel", async (req, res) => {
    const user = getCurrentUser(req);
    const c = await coinbaseBacktestJobManager.cancelJob(String(req.params.jobId || ""), user.id);
    if (!c.cancelled) {
      res.status(404).json({ ok: false, error: "Job no activo o no encontrado." });
      return;
    }
    res.json({ ok: true, status: c.status });
  });

  return router;
}
