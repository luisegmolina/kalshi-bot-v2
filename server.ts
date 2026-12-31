import crypto from "crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import fs from "fs";
import nunjucks from "nunjucks";
import path from "path";
import {
  authenticateUser,
  authenticateUserAsync,
  clearLogs,
  clearTrades,
  createUser,
  createUserAsync,
  deleteCustomPreset,
  deletePosition,
  deletePushSubscription,
  deleteUserCompletely,
  disableUserTotp,
  dispatchUserWebPush,
  enableUserTotp,
  extendUserSubscription,
  flushDbToDisk,
  getAdminCredentials,
  getAllTradesForCsv,
  getAllTradesSnapshot,
  getAnalyticsSummary,
  getAuditLogs,
  getConfig,
  getCredentialsSummary,
  getCustomPresetById,
  getFilteredLogs,
  getGlobalMlModel,
  getLocalDateInfo,
  getMemoryDiagnostics,
  getMlDatasetStats,
  pruneDatabaseCaches,
  getOpenPositions,
  getPersistenceDiagnostics,
  getRecentLogs,
  getRecentTrades,
  getTodayRealizedPnl,
  getTodaySpend,
  getTradeByIdForUser,
  getTradesByTickerForUser,
  getUserById,
  getUserTotpState,
  getVapidPublicKey,
  initDb,
  isSessionSigRevoked,
  isSubscriptionActive,
  listCustomPresets,
  listUsers,
  logEvent,
  notifyAdminsCriticalAlert,
  pruneExpiredRevokedSessions,
  recordAudit,
  recordRevokedSessionSig,
  recordTelemetryEvent,
  recordMlExecutionEvent,
  recordTrade,
  resetUserPassword,
  saveConfig,
  saveCustomPreset,
  savePosition,
  savePushSubscription,
  sendTestPhoneNotification,
  setPendingUserTotpSecret,
  setUserActive,
  subscriptionDaysLeft,
  verifyPassword,
  type BotConfig,
  type User,
} from "./src/database.js";
import { buildKalshiReferenceSnapshot } from "./src/kalshiSignalRef.js";
import {
  buildExportableConfigPayload,
  buildWinningConfigBackupPayload,
  parseImportedConfigPayload,
  sanitizeBlockedHoursMap,
} from "./src/configBackup.js";
import {
  blendLocalMlIntoConsensus,
  extractMlFeatureVector,
  predictLocalMlProbYes,
} from "./src/localMlModel.js";
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from "./src/totp.js";
import { botManager, calcNetClosePnlUsd, centsFromMarket, parseFillPriceCents } from "./src/botEngine.js";
import {
  KalshiClient,
  formatKalshiErrorMessage,
  isInsufficientBalanceOrShardError,
  pruneSharedKalshiCaches,
  reconcileCoherentCopilotQuotes,
  setKalshiTelemetryHook,
} from "./src/kalshiClient.js";
import {
  fetchHistory1m,
  runPresetsBacktest,
  runPresetsBacktestWithStability,
  buildPresetSimConfigs,
} from "./src/backtester.js";
import { runWalkForward } from "./src/walkForward.js";
import { getRegime, parseRegimeFilter, type Regime, type RegimeFilter } from "./src/regime.js";
import {
  rememberBacktestRanking,
  getLastBacktestRanking,
} from "./src/profileRanking.js";
import {
  recordGeminiRecommendation,
  geminiHitRate,
  geminiConfidenceLabel,
  getGeminiAdvisorState,
} from "./src/geminiCalibration.js";
import {
  computeTradeExcursionMetrics,
  evaluateRoundPhaseTimeline,
  resolveMonotonicRoundMinutesLeft,
  simulateWhatIfOnTrades,
} from "./src/whatIfSimulator.js";
import { buildShadowStrategyComparison } from "./src/shadowComparator.js";
import {
  recordProfileSwitch,
  trailingStatsFromRow,
  getProfileSwitchLog,
  findSwitchDisagreements,
} from "./src/profileSwitchLog.js";
import { setAutoSwitchMode, type AutoSwitchMode } from "./src/profileHierarchy.js";
import {
  ACTIVE_PRESETS_CFG,
  ACTIVE_PRESET_KEYS,
  ADMIN_PERSONAL_CONFIG_PRESET,
  ADMIN_AUTO_WINNER_CONFIG_PATCH,
  MARKET_SPECIALIZED_PROFILES,
  PRESETS_CFG,
  PRESET_KEYS,
  STRATEGY_SL_BOUNDS,
} from "./src/presets.js";
import { isCopilotEndgameOnlyMode } from "./src/quantBoosters.js";
import {
  detectActivePresetKey,
  extractAdaptivePresetPatch,
  selectBestProfileForMarket,
  type AutoProfileSelectionResult,
} from "./src/autoProfileSelector.js";
import { isInWeekendOverreactionWindow } from "./src/weekendOverreaction.js";
import { VALID_PROB_MODELS, computeAllProbModels, type ProbModelKey } from "./src/probModels.js";
import {
  classifyGeminiHttpStatus,
  formatGeminiErrorMessage,
  getAiModelHealthSnapshot,
  getGeminiQuotaSnapshot,
  getPrimaryAiModelName,
  isGeminiPrepayment402Error,
  probeGeminiQuotaLive,
  runGeminiMarketPrediction,
  runGeminiStrategyAdvisor,
  setGeminiQuotaExhaustedHook,
  setGeminiTelemetryHook,
  updateGeminiQuotaLimits,
  type AiMarketContext,
} from "./src/aiTrader.js";
import { shouldTagDemoNoiseInLive } from "./src/telemetryRecorder.js";
import {
  CAPITAL_TIERS,
  CAPITAL_TIER_KEYS,
  computeDynamicPositionSize,
  detectActiveCapitalTier,
  extractCapitalTierPatch,
  HARD_MAX_CONTRACTS_PER_ORDER,
  HARD_MAX_ORDER_USD,
  planLiquidityProtectedOrder,
  VALID_LIQUIDITY_GUARD_MODES,
  VALID_SIZING_MODES,
  type LiquidityGuardMode,
  type OrderbookLevelsLike,
  type SizingMode,
} from "./src/positionSizing.js";
import {
  analyzeMarket,
  assetFromSeries,
  atrPctCalc,
  bollingerCalc,
  classifyMarketRegime,
  computeKellyContracts,
  ema,
  emaSeries,
  fetchCandles1m,
  fetchCompositeSpotForSeries,
  fetchCompositeUsdSpot,
  isBasisProneCategory,
  kalshiTakerFeeCents,
  preRoundContext,
  pruneMarketAnalyzerCaches,
  resolveUnifiedMinEdgeCents,
  rsiCalc,
  rsiSeries,
  vwapAndVolume,
  vwapSeries,
} from "./src/marketAnalyzer.js";
import {
  getKalshi15mSeriesInfo,
  HARD_MAX_SIMULTANEOUS_POSITIONS,
  KALSHI_15M_CATALOG,
  normalizeEnabledSeries,
  VALID_15M_SERIES_SET,
} from "./src/kalshiSeries.js";
import {
  extractStrikeDecimals,
  extractTargetPrice,
  marketYesIsAbove,
  resolveAuthoritativeMarketTarget,
} from "./src/botEngine.js";
import { brtiStream, computeRealtimePrediction } from "./src/brtiStream.js";
import {
  applyChartBasisToSeries,
  bridgeTrailingCandleGap,
  estimateChartBasisCalibration,
} from "./src/chartCalibration.js";
import { createGzipCompressionMiddleware } from "./src/httpCompression.js";
import {
  getRuntimeHealthMetrics,
  registerHousekeepingHook,
  startRuntimeMonitor,
  stopRuntimeMonitor,
} from "./src/runtimeMonitor.js";
import { createMlRouter } from "./src/routes/mlRoutes.js";
import { createTelemetryRouter } from "./src/routes/telemetryRoutes.js";
import { createSecurityRouter } from "./src/routes/securityRoutes.js";
import { createTradingRouter } from "./src/routes/tradingRoutes.js";
import { createCoinbaseRouter } from "./src/routes/coinbaseRoutes.js";
import { coinbaseBotManager } from "./src/coinbaseBotEngine.js";
import { coinbaseBacktestJobManager } from "./src/coinbaseBacktestWorker.js";
import { pruneOrderbookFlowHistory } from "./src/orderbookFlow.js";
import { pruneMlBackfillCaches } from "./src/mlBackfill.js";
import {
  centsToUsdExact,
  parseConfigNumericField,
  parseStrictFloat,
  parseStrictInt,
  sanitizeCustomPresetSettings,
  usdToCentsExact,
  VALID_MANUAL_POS_SL_MODES,
  validateBotConfigInput,
} from "./src/configValidation.js";
import { evaluateFreshEntryPrice } from "./src/executionOptimizer.js";
import { sendTelegramMessage } from "./src/telegramAlerts.js";
import { extractTradePnlUsd, isClosedTradeSide } from "./src/analytics.js";

let assetVerCache: { sig: string; v: string } | null = null;
function getAssetVersion(): string {
  try {
    const files = ["app-core.js", "app-live.js", "app-pro.js", "app-crypto-portfolio.js", "app-coinbase-pro-charts.js", "styles.css"].map((f) => fs.statSync(path.join(process.cwd(), "public", f)));
    const sig = files.map((st) => `${st.size}:${Math.floor(st.mtimeMs)}`).join("|");
    if (assetVerCache && assetVerCache.sig === sig) return assetVerCache.v;
    const v = crypto.createHash("sha1").update(sig).digest("hex").slice(0, 8);
    assetVerCache = { sig, v };
    return v;
  } catch {
    return "0";
  }
}

function getAppVersion(): string {
  try {
    return fs.readFileSync(path.join(process.cwd(), "version.txt"), "utf8").trim() || "3.0-SaaS";
  } catch {
    return "3.0-SaaS";
  }
}

const { adminUser, isGeneratedFallback } = getAdminCredentials();
const ENV_SECRET = (process.env.SECRET_KEY || "").trim();
if (!ENV_SECRET && String(process.env.NODE_ENV || "").trim().toLowerCase() === "production") {
  throw new Error("[FATAL] SECRET_KEY is required in production (NODE_ENV=production).");
}
const SECRET_KEY = Buffer.from(ENV_SECRET || crypto.randomBytes(32).toString("hex"), "utf8");
const FREE_TRIAL_DAYS = Number(process.env.FREE_TRIAL_DAYS ?? "0") || 0;

initDb();

// Pre-serialized immutable JSON blobs rendered in GET / dashboard (eliminates 6x JSON.stringify per page load)
const STATIC_PRESETS_JSON = JSON.stringify(PRESETS_CFG);
const STATIC_ACTIVE_PRESETS_JSON = JSON.stringify(ACTIVE_PRESETS_CFG);
const STATIC_STRATEGY_SL_BOUNDS_JSON = JSON.stringify(STRATEGY_SL_BOUNDS);
const STATIC_MARKET_PROFILES_JSON = JSON.stringify(MARKET_SPECIALIZED_PROFILES);
const STATIC_CAPITAL_TIERS_JSON = JSON.stringify(CAPITAL_TIERS);
const STATIC_KALSHI_15M_CATALOG_JSON = JSON.stringify(KALSHI_15M_CATALOG);

if (isGeneratedFallback) {
  console.warn(`[Kalshi Quant Pro] ADMIN_PASS not set (dev/test); generated ephemeral password for "${adminUser}".`);
} else {
  console.log(`[Kalshi Quant Pro] Admin user "${adminUser}" synced from environment variables.`);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.urlencoded({ extended: true, limit: "256kb" }));
app.use(express.json({ limit: "256kb" }));
app.use(cookieParser());
app.use(createGzipCompressionMiddleware({ thresholdBytes: 2048, level: 5 }));

const DANGEROUS_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function scrubPrototypePollution(val: unknown, depth = 0): void {
  if (!val || typeof val !== "object" || depth > 8) return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) scrubPrototypePollution(val[i], depth + 1);
    return;
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (DANGEROUS_PROTO_KEYS.has(key)) {
      delete (val as Record<string, unknown>)[key];
    } else {
      scrubPrototypePollution((val as Record<string, unknown>)[key], depth + 1);
    }
  }
}

const API_RATE_BUCKETS = new Map<string, { count: number; windowStartMs: number }>();

function checkApiRateLimit(req: Request): boolean {
  if (process.env.NODE_ENV === "test" && req.headers["x-test-enforce-ratelimit"] !== "1") {
    return true;
  }
  const now = Date.now();
  if (API_RATE_BUCKETS.size > 2000) {
    for (const [k, v] of API_RATE_BUCKETS.entries()) {
      if (now - v.windowStartMs > 60_000) API_RATE_BUCKETS.delete(k);
    }
    while (API_RATE_BUCKETS.size > 2000) {
      const oldest = API_RATE_BUCKETS.keys().next().value;
      if (oldest === undefined) break;
      API_RATE_BUCKETS.delete(oldest);
    }
  }
  const isMutating = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE";
  const maxPerMin = isMutating ? 90 : 360;
  const ip = clientIp(req);
  const sessTag = String(req.cookies?.kalshi_session || "").slice(0, 18);
  const bucketKey = `${isMutating ? "W" : "R"}::${ip}::${sessTag}`;
  const cur = API_RATE_BUCKETS.get(bucketKey);
  if (!cur || now - cur.windowStartMs >= 60_000) {
    API_RATE_BUCKETS.delete(bucketKey);
    API_RATE_BUCKETS.set(bucketKey, { count: 1, windowStartMs: now });
    return true;
  }
  cur.count += 1;
  return cur.count <= maxPerMin;
}

// Security headers, prototype-pollution guard, API rate limiter & same-origin CSRF check on mutating routes
app.use((req, res, next) => {
  scrubPrototypePollution(req.body);
  scrubPrototypePollution(req.query);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self'; object-src 'none'; base-uri 'self'");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    if (isHttps(req)) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
  }
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
    if (!checkApiRateLimit(req)) {
      res.status(429).json({ ok: false, error: "Demasiadas peticiones seguidas. Espera unos segundos e intenta de nuevo." });
      return;
    }
  }
  const isMutating = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE";
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  const hasCustomHeader = Boolean(req.headers["x-requested-with"]);
  if (isMutating && secFetchSite === "cross-site" && !hasCustomHeader) {
    if (req.path.startsWith("/api/")) {
      res.status(403).json({ ok: false, error: "Origen cruzado no autorizado." });
    } else {
      res.status(403).send("Origen cruzado no autorizado.");
    }
    return;
  }
  if (isMutating && req.headers.origin) {
    const rawOrigin = String(req.headers.origin).trim();
    const isAuthForm = req.path === "/login" || req.path === "/register";

    // Mobile WebViews / in-app browsers sometimes emit "Origin: null" on unauthenticated login/register forms
    if (rawOrigin === "null") {
      if (!isAuthForm && !hasCustomHeader) {
        if (req.path.startsWith("/api/")) {
          res.status(403).json({ ok: false, error: "Origen no autorizado." });
        } else {
          res.status(403).send("Origen no autorizado.");
        }
        return;
      }
    } else if (secFetchSite !== "same-origin" && !hasCustomHeader) {
      try {
        const originHost = new URL(rawOrigin).host.toLowerCase().replace(/:(80|443)$/, "");
        const candidateHosts = [
          String(req.headers["x-forwarded-host"] || ""),
          String(req.headers.host || ""),
        ]
          .flatMap((h) => h.split(","))
          .map((h) => h.trim().toLowerCase().replace(/:(80|443)$/, ""))
          .filter(Boolean);
        if (candidateHosts.length > 0 && !candidateHosts.includes(originHost)) {
          if (req.path.startsWith("/api/")) {
            res.status(403).json({ ok: false, error: "Origen no autorizado." });
          } else {
            res.status(403).send("Origen no autorizado.");
          }
          return;
        }
      } catch {
        res.status(403).json({ ok: false, error: "Cabecera Origin inválida." });
        return;
      }
    }
  } else if (isMutating && !req.headers.origin && req.headers.referer && secFetchSite !== "same-origin" && !hasCustomHeader) {
    try {
      const refererHost = new URL(String(req.headers.referer).trim()).host.toLowerCase().replace(/:(80|443)$/, "");
      const candidateHosts = [
        String(req.headers["x-forwarded-host"] || ""),
        String(req.headers.host || ""),
      ]
        .flatMap((h) => h.split(","))
        .map((h) => h.trim().toLowerCase().replace(/:(80|443)$/, ""))
        .filter(Boolean);
      if (candidateHosts.length > 0 && !candidateHosts.includes(refererHost)) {
        if (req.path.startsWith("/api/")) {
          res.status(403).json({ ok: false, error: "Referer no autorizado." });
        } else {
          res.status(403).send("Referer no autorizado.");
        }
        return;
      }
    } catch {
      res.status(403).json({ ok: false, error: "Cabecera Referer inválida." });
      return;
    }
  }
  next();
});

let lastHighRssWarnMs = 0;

app.get(["/healthz", "/api/healthz"], (_req, res) => {
  const diag = getPersistenceDiagnostics();
  const mem = getMemoryDiagnostics();
  const runtime = getRuntimeHealthMetrics();
  if (mem.rss_mb > 400 && Date.now() - lastHighRssWarnMs > 5 * 60_000) {
    lastHighRssWarnMs = Date.now();
    console.warn(
      `[Memory Warning] High RSS=${mem.rss_mb}MB heapUsed=${mem.heap_used_mb}MB/${mem.heap_total_mb}MB external=${mem.external_mb}MB mlRecords=${mem.collections.ml_dataset_records}`
    );
  }
  res.status(200).json({
    ok: true,
    status: "healthy",
    version: getAppVersion(),
    uptime_sec: Math.round(process.uptime()),
    active_bots: botManager.runningIds().size,
    memory_mb: {
      rss: mem.rss_mb,
      heap_used: mem.heap_used_mb,
      heap_total: mem.heap_total_mb,
      external: mem.external_mb,
      ml_dataset_records: mem.collections.ml_dataset_records,
    },
    event_loop_lag_ms: runtime.event_loop_lag_ms,
    storage: {
      env_configured: diag.env_configured,
      persistent_disk_mounted: diag.is_separate_mount,
      writable: diag.writable,
      has_backup: diag.backup_exists,
      users_count: diag.users_count,
      configured_keys_count: diag.configured_keys_count,
      warning: diag.warning,
    },
    ts: new Date().toISOString(),
  });
});

// Defense-in-depth: never expose internal debug paste / screenshot directories over HTTP
app.use("/assets/aistudio", (_req, res) => {
  res.status(404).end();
});

app.get("/styles.css", (_req, res) => {
  const cssPath = path.join(process.cwd(), "public", "styles.css");
  if (!fs.existsSync(cssPath)) {
    res.status(404).type("text/css").send("/* styles.css not built yet */");
    return;
  }
  res.setHeader("Content-Type", "text/css; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.sendFile(cssPath);
});

app.get(["/app-core.js", "/app-live.js", "/app-profile-ranking.js", "/app-pro.js", "/app-crypto-portfolio.js", "/app-coinbase-pro-charts.js"], (req, res) => {
  const jsFile =
    req.path === "/app-core.js"
      ? "app-core.js"
      : req.path === "/app-profile-ranking.js"
        ? "app-profile-ranking.js"
        : req.path === "/app-pro.js"
          ? "app-pro.js"
          : req.path === "/app-crypto-portfolio.js"
            ? "app-crypto-portfolio.js"
            : req.path === "/app-coinbase-pro-charts.js"
              ? "app-coinbase-pro-charts.js"
              : "app-live.js";
  const jsPath = path.join(process.cwd(), "public", jsFile);
  if (!fs.existsSync(jsPath)) {
    res.status(404).type("application/javascript").send(`/* ${jsFile} not found */`);
    return;
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
  res.sendFile(jsPath);
});

app.get(["/favicon.svg", "/favicon.ico", "/icon.svg"], (_req, res) => {
  const iconPath = path.join(process.cwd(), "public", "favicon.svg");
  if (!fs.existsSync(iconPath)) {
    res.status(404).end();
    return;
  }
  res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(iconPath);
});

app.get("/manifest.json", (_req, res) => {
  const manifestPath = path.join(process.cwd(), "public", "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    res.status(404).end();
    return;
  }
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.sendFile(manifestPath);
});

app.get("/coinbase-pro-profitable-config.json", (_req, res) => {
  const cfgPath = path.join(process.cwd(), "public", "coinbase-pro-profitable-config.json");
  if (!fs.existsSync(cfgPath)) {
    res.status(404).json({ ok: false, error: "Config file not found" });
    return;
  }
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="coinbase-pro-profitable-config.json"');
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(cfgPath);
});

app.get("/vendor/d3.min.js", (_req, res) => {
  const d3Path = path.join(process.cwd(), "node_modules", "d3", "dist", "d3.min.js");
  if (!fs.existsSync(d3Path)) {
    res.status(404).send("d3 bundle not found");
    return;
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(d3Path);
});

app.get("/vendor/lightweight-charts.js", (_req, res) => {
  const lwcPath = path.join(
    process.cwd(),
    "node_modules",
    "lightweight-charts",
    "dist",
    "lightweight-charts.standalone.production.js"
  );
  if (!fs.existsSync(lwcPath)) {
    res.status(404).send("lightweight-charts bundle not found");
    return;
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(lwcPath);
});

// Configure Nunjucks for templates/index.html
const env = nunjucks.configure(path.join(process.cwd(), "templates"), {
  autoescape: true,
  express: app,
  noCache: process.env.NODE_ENV !== "production",
});

env.addFilter("format", (fmt: string, val: any) => {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return String(val ?? "");
  if (fmt === "%.2f") return num.toFixed(2);
  if (fmt === "%+.2f") return (num >= 0 ? "+" : "") + num.toFixed(2);
  if (fmt === "%.0f") return num.toFixed(0);
  if (fmt === "%.1f") return num.toFixed(1);
  if (fmt === "%+.1f") return (num >= 0 ? "+" : "") + num.toFixed(1);
  if (fmt === "%.4g") return Number(num.toPrecision(4)).toString();
  return String(num);
});

env.addFilter("float", (val: any) => {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
});

env.addFilter("urlencode", (val: any) => encodeURIComponent(String(val ?? "")));

function escHtml(s: any): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isHttps(req: Request): boolean {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (req.secure || proto === "https") return true;
  const forwarded = String(req.headers["forwarded"] || "").toLowerCase();
  if (forwarded.includes("proto=https")) return true;
  const origin = String(req.headers.origin || "").toLowerCase();
  const referer = String(req.headers.referer || "").toLowerCase();
  return origin.startsWith("https://") || referer.startsWith("https://");
}

function setSessionCookie(req: Request, res: Response, userId: number): void {
  const https = isHttps(req) || process.env.NODE_ENV === "production";
  res.cookie("kalshi_session", signSession(userId), {
    httpOnly: true,
    secure: https,
    sameSite: "lax",
    maxAge: 14 * 24 * 60 * 60 * 1000,
  });
}

function clientIp(req: Request): string {
  return String(req.ip || req.socket?.remoteAddress || "unknown").trim();
}

function hasApiKeys(cfg: BotConfig): boolean {
  return Boolean((cfg.api_key_id || "").trim() && (cfg.private_key_pem || "").trim());
}

function sanitizeConfigForClient(cfg: BotConfig): BotConfig {
  return {
    ...cfg,
    api_key_id: "",
    demo_api_key_id: "",
    live_api_key_id: "",
    private_key_pem: (cfg.private_key_pem || "").trim() ? "[ENCRYPTED]" : "",
    demo_private_key_pem: (cfg.demo_private_key_pem || "").trim() ? "[ENCRYPTED]" : "",
    live_private_key_pem: (cfg.live_private_key_pem || "").trim() ? "[ENCRYPTED]" : "",
    telegram_bot_token: (cfg.telegram_bot_token || "").trim() ? "********" : "",
  };
}

function sanitizeCredentialsSummaryForClient(creds: ReturnType<typeof getCredentialsSummary>) {
  return {
    ...creds,
    demo_api_key_id: "",
    live_api_key_id: "",
  };
}

const REVOKED_SESSION_SIGS = new Map<string, number>();

function revokeSessionCookie(cookieVal?: string): void {
  if (!cookieVal) return;
  const parts = String(cookieVal).split(".");
  if (parts.length !== 3 && parts.length !== 4) return;
  const sig = parts[parts.length - 1];
  const expSec = Number(parts[1]) || Math.trunc(Date.now() / 1000) + 86400;
  if (REVOKED_SESSION_SIGS.size >= 2000) {
    const nowSec = Math.trunc(Date.now() / 1000);
    for (const [k, exp] of REVOKED_SESSION_SIGS.entries()) {
      if (exp < nowSec) REVOKED_SESSION_SIGS.delete(k);
    }
    // FIFO eviction preserves active session revocations instead of wiping the entire set.
    while (REVOKED_SESSION_SIGS.size >= 2000) {
      const oldest = REVOKED_SESSION_SIGS.keys().next().value;
      if (oldest === undefined) break;
      REVOKED_SESSION_SIGS.delete(oldest);
    }
  }
  REVOKED_SESSION_SIGS.delete(sig);
  REVOKED_SESSION_SIGS.set(sig, expSec);
  recordRevokedSessionSig(sig, expSec);
}

function signTotpChallenge(userId: number, pwHash: string, ip: string): string {
  const uidStr = String(Math.trunc(userId));
  const exp = String(Math.trunc(Date.now() / 1000) + 180);
  const pwTag = String(pwHash || "").slice(-12);
  const payload = `${uidStr}.${exp}`;
  const sig = crypto.createHmac("sha256", SECRET_KEY).update(`totp_step::${payload}::${pwTag}::${ip}`).digest("hex");
  return `${payload}.${sig}`;
}

function verifyTotpChallenge(token: string, expectedUserId: number, pwHash: string, ip: string): boolean {
  if (!token) return false;
  const parts = String(token).split(".");
  if (parts.length !== 3) return false;
  const [uidStr, expStr, sig] = parts;
  if (!/^\d+$/.test(uidStr) || !/^\d+$/.test(expStr)) return false;
  if (Number(uidStr) !== Math.trunc(expectedUserId)) return false;
  if (Number(expStr) < Math.trunc(Date.now() / 1000)) return false;
  const pwTag = String(pwHash || "").slice(-12);
  const expected = crypto.createHmac("sha256", SECRET_KEY).update(`totp_step::${uidStr}.${expStr}::${pwTag}::${ip}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function signSession(userId: number): string {
  const uidStr = String(Math.trunc(userId));
  const exp = String(Math.trunc(Date.now() / 1000) + 60 * 60 * 24 * 14);
  const nonce = crypto.randomBytes(6).toString("hex");
  const u = getUserById(userId);
  const pwTag = String(u?.password_hash || "").slice(-12);
  const payload = `${uidStr}.${exp}.${nonce}`;
  const sig = crypto.createHmac("sha256", SECRET_KEY).update(`session::${payload}::${pwTag}`).digest("hex");
  return `${payload}.${sig}`;
}

function verifySession(cookieVal?: string): number | null {
  if (!cookieVal) return null;
  const parts = String(cookieVal).split(".");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const uidStr = parts[0];
  const expStr = parts[1];
  const sig = parts[parts.length - 1];
  const payload = parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}` : `${parts[0]}.${parts[1]}`;
  if (!/^\d+$/.test(uidStr) || !/^\d+$/.test(expStr)) return null;
  if (Number(expStr) < Math.trunc(Date.now() / 1000)) return null;
  if (REVOKED_SESSION_SIGS.has(sig) || isSessionSigRevoked(sig)) return null;
  const u = getUserById(Number(uidStr));
  if (!u) return null;
  const pwTag = String(u.password_hash || "").slice(-12);
  const expected = crypto.createHmac("sha256", SECRET_KEY).update(`session::${payload}::${pwTag}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return null;
  return crypto.timingSafeEqual(a, b) ? Number(uidStr) : null;
}

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function getCurrentUser(req: Request): User {
  const uid = verifySession(req.cookies?.kalshi_session);
  const user = uid ? getUserById(uid) : null;
  if (!user || !Number(user.is_active || 0)) {
    throw new HttpError(401, "Sesión requerida");
  }
  return user;
}

function requireAdmin(req: Request): User {
  const user = getCurrentUser(req);
  if (user.role !== "admin") {
    throw new HttpError(403, "Solo Super Admin");
  }
  return user;
}

const LOGIN_FAILS = new Map<string, number[]>();
const REGISTER_ATTEMPTS = new Map<string, number[]>();
const COPILOT_CACHE = new Map<number, { ts: number; data: any }>();
const COPILOT_INFLIGHT = new Map<number, Promise<any>>();
const PAST_CACHE = new Map<string, { ts: number; data: string[] }>();
const CLIENT_TELEMETRY_RATE = new Map<number, { windowStart: number; count: number }>();

function setBoundedServerMap<K, V>(map: Map<K, V>, key: K, val: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function buildUserTelemetryContextSnapshot(userId: number | null): Record<string, any> | null {
  if (!userId || !Number.isFinite(userId)) return null;
  try {
    const cfg = getConfig(userId);
    const b = botManager.getBot(userId);
    const rawClient = (b as any).client as KalshiClient | null | undefined;
    return {
      mode: cfg.mode,
      credentials: getCredentialsSummary(cfg),
      running: b.running,
      close_only: Boolean(b.closeOnly),
      schedule_paused: Boolean(b.schedulePaused),
      pause_reason: b.pauseReason || "",
      ws_connected: Boolean(b.wsConnected),
      series_ticker: cfg.series_ticker,
      multi_series_scan: cfg.multi_series_scan,
      enabled_series_count: Array.isArray(cfg.enabled_series) ? cfg.enabled_series.length : 1,
      max_total_open_positions: cfg.max_total_open_positions,
      strategy_mode: cfg.strategy_mode,
      prob_model: cfg.prob_model,
      sizing: {
        sizing_mode: cfg.sizing_mode,
        order_size_pct: cfg.order_size_pct,
        order_size_usd: cfg.order_size_usd,
        max_order_usd: cfg.max_order_usd,
        contracts_per_trade: cfg.contracts_per_trade,
        max_daily_spend_usd: cfg.max_daily_spend_usd,
        liquidity_guard_mode: cfg.liquidity_guard_mode,
      },
      balance_cached_usd: b.lastBalance,
      kalshi_balance_details: rawClient?.lastBalanceDetails || null,
      today_spend_usd: getTodaySpend(cfg.mode, userId),
      sl_paused_series: b.getPausedSeriesList(),
      open_positions: Object.entries(b.openPositions).map(([tk, p]) => ({
        ticker: tk,
        side: p.side,
        contracts: p.contracts,
        entry_cents: p.entry_cents,
        tp_price: p.tp_price ?? null,
        tp_order_id: p.tp_order_id ?? null,
      })),
      last_market_data: b.lastMarketData
        ? {
            ticker: b.lastMarketData.ticker,
            yes_bid: b.lastMarketData.yes_bid,
            yes_ask: b.lastMarketData.yes_ask,
            no_bid: b.lastMarketData.no_bid,
            no_ask: b.lastMarketData.no_ask,
            minutes_left: b.lastMarketData.minutes_left,
          }
        : null,
      automaton_funnel: typeof b.getAutomatonFunnel === "function" ? b.getAutomatonFunnel() : null,
      bottleneck_telemetry: typeof b.getBottleneckTelemetry === "function" ? b.getBottleneckTelemetry() : null,
    };
  } catch {
    return null;
  }
}

function buildAdminLiveSystemSnapshot(focusUserId = 1): Record<string, any> {
  const users = listUsers();
  const runningSet = botManager.runningIds();
  const persistDiag = getPersistenceDiagnostics();
  const mem = getMemoryDiagnostics();
  const runtime = getRuntimeHealthMetrics();
  return {
    app_version: getAppVersion(),
    uptime_sec: Math.round(process.uptime()),
    bot_timezone: getLocalDateInfo().tzName,
    allow_live_trading: process.env.ALLOW_LIVE_TRADING === "1",
    users_total: users.length,
    running_bots: Array.from(runningSet),
    memory: mem,
    runtime,
    gemini_health: getAiModelHealthSnapshot(),
    storage: {
      writable: persistDiag.writable,
      persistent_disk_mounted: persistDiag.is_separate_mount,
      users_count: persistDiag.users_count,
      warning: persistDiag.warning,
    },
    admin_account_state: buildUserTelemetryContextSnapshot(focusUserId),
  };
}

async function respondManualKalshiError(res: Response, e: any, userId: number, cfg: BotConfig, t0: number): Promise<void> {
  const rawErrStr = e instanceof Error ? e.message : String(e || "");
  let friendlyErr = formatKalshiErrorMessage(e);
  let balanceDiag: any = null;
  if (!rawErrStr.toLowerCase().includes("kalshi shard #") && isInsufficientBalanceOrShardError(rawErrStr)) {
    try {
      const botInst = botManager.getBot(userId);
      const client = botInst.getClient(cfg);
      const [freshBal, restingList] = await Promise.all([
        client.getBalance().catch(() => botInst.lastBalance),
        client.getRestingOrders().catch(() => [] as Awaited<ReturnType<KalshiClient["getRestingOrders"]>>),
      ]);
      if (freshBal !== null && freshBal !== undefined) {
        botInst.lastBalance = freshBal;
        botInst.lastBalanceTs = Date.now();
      }
      const det = client.lastBalanceDetails;
      const restingLockedUsd = restingList.reduce<number>((acc, o) => {
        const px = o.price_cents ?? 50;
        return acc + (o.remaining_count * px) / 100;
      }, 0);
      balanceDiag = {
        free_cash_usd: freshBal,
        portfolio_value_usd: det?.portfolio_value_usd ?? null,
        balance_breakdown: det?.balance_breakdown ?? null,
        resting_orders_count: restingList.length,
        resting_orders_est_locked_usd: Number(restingLockedUsd.toFixed(2)),
      };
      const parts: string[] = [`Efectivo libre actual: $${Number(freshBal ?? 0).toFixed(2)}`];
      if (det?.portfolio_value_usd != null) {
        parts.push(`Portafolio total: $${det.portfolio_value_usd.toFixed(2)}`);
      }
      if (restingList.length > 0) {
        parts.push(`Órdenes abiertas bloqueando colateral: ${restingList.length} (~$${restingLockedUsd.toFixed(2)})`);
      }
      if (Array.isArray(det?.balance_breakdown) && det!.balance_breakdown.length > 1) {
        const nonZeroShards = det!.balance_breakdown.filter((s: any) => Number(s?.balance ?? 0) > 0);
        parts.push(`Shards con saldo: ${nonZeroShards.length}/${det!.balance_breakdown.length}`);
      }
      friendlyErr = `Kalshi rechazó la orden por colateral disponible insuficiente (${parts.join(" · ")}).`;
    } catch {}
  }
  res.status(400).json({
    ok: false,
    error: friendlyErr,
    raw_error: rawErrStr,
    balance_diagnostics: balanceDiag,
    latency_ms: Date.now() - t0,
  });
}

// Wire low-level Kalshi & Gemini hooks into the Admin Telemetry Blackbox
let lastDemoNoiseTelemetryMs = 0;
let suppressedDemoNoiseCount = 0;
setKalshiTelemetryHook((ev) => {
  const tickerGuess =
    ev.request_body?.ticker ||
    (ev.path.includes("/markets/") ? ev.path.split("/markets/")[1]?.split("/")[0] || "" : "") ||
    ev.path;
  const isSoftFallback = !ev.ok && Boolean(ev.degraded_fallback);
  const isDemoMode = String(ev.mode || "").toLowerCase() === "demo";
  const mainCfg = getConfig(1);
  const isDemoNoise = shouldTagDemoNoiseInLive({
    isDemoMode,
    mainBotMode: mainCfg.mode,
    silenceEnabled: Number(mainCfg.sprint2_silence_demo_503_in_live ?? 1) !== 0,
    statusCode: ev.status_code,
    degradedFallback: isSoftFallback,
    ok: ev.ok,
  });
  if (isDemoNoise) {
    // Collapse repetitive [DEMO] transient errors in LIVE to at most 1 compact heartbeat every 60s
    // so they never bloat the forensic ring buffer or memory snapshot.
    const nowMs = Date.now();
    if (nowMs - lastDemoNoiseTelemetryMs < 60_000) {
      suppressedDemoNoiseCount++;
      return;
    }
    const collapsed = suppressedDemoNoiseCount;
    suppressedDemoNoiseCount = 0;
    lastDemoNoiseTelemetryMs = nowMs;
    recordTelemetryEvent({
      source: "kalshi_api",
      level: "INFO",
      user_id: 1,
      action: `[DEMO] KALSHI ${ev.method} ${ev.path.split("?")[0]}`,
      target: String(tickerGuess || ev.mode),
      ok: true,
      status_code: ev.status_code,
      latency_ms: ev.latency_ms,
      summary: `[demo_noise] [DEMO] HTTP ${ev.status_code ?? "NET"} silenciado en LIVE (${ev.latency_ms}ms${collapsed > 0 ? ` · +${collapsed} agrupados` : ""})`,
      context: { mode: ev.mode, demo_noise: true, degraded_fallback: isSoftFallback, suppressed_count: collapsed },
    });
    return;
  }
  const demoTag = isDemoMode ? "[DEMO] " : "";
  const compactWire = ev.response_raw ? String(ev.response_raw).slice(0, 800) : undefined;
  const includeBal = !ev.ok || ev.path.includes("/balance");
  recordTelemetryEvent({
    source: "kalshi_api",
    level: ev.ok ? "ACTION" : isSoftFallback ? "WARN" : "ERROR",
    user_id: 1,
    action: `${demoTag}KALSHI ${ev.method} ${ev.path.split("?")[0]}`,
    target: String(tickerGuess || ev.mode),
    ok: ev.ok,
    status_code: ev.status_code,
    latency_ms: ev.latency_ms,
    summary: ev.ok
      ? `${demoTag}Kalshi ${ev.method} OK (${ev.status_code ?? 200} · ${ev.latency_ms}ms${ev.retry_count ? ` · retry=${ev.retry_count}` : ""})`
      : isSoftFallback
        ? `${demoTag}Pasarela Kalshi ${ev.status_code} transitoria tras ${ev.retry_count ?? 1} reintentos; respaldado por caché L2/WS (${ev.latency_ms}ms)`
        : `${demoTag}${formatKalshiErrorMessage(ev.error_message || compactWire || "Error Kalshi")}`,
    input: ev.request_body ?? { query: ev.path.split("?")[1] || "", retry_count: ev.retry_count ?? 0 },
    result: compactWire,
    error_raw: !ev.ok ? (ev.error_message || compactWire || null) : null,
    context: includeBal && ev.balance_details
      ? { mode: ev.mode, demo_noise: false, degraded_fallback: isSoftFallback, retry_count: ev.retry_count ?? 0, kalshi_balance_details: ev.balance_details }
      : { mode: ev.mode, demo_noise: false, degraded_fallback: isSoftFallback, retry_count: ev.retry_count ?? 0 },
  });
});

setGeminiTelemetryHook((ev) => {
  const is402 = !ev.ok && (ev.status_code === 402 || isGeminiPrepayment402Error(ev.error_raw || ev.error_formatted || ""));
  recordTelemetryEvent({
    source: "gemini_ai",
    level: ev.ok ? "ACTION" : ev.status_code === 429 || is402 ? "WARN" : "ERROR",
    user_id: 1,
    action: "GEMINI generateContent",
    target: ev.model_used || ev.attempted_models.join(" -> ") || getPrimaryAiModelName(),
    ok: ev.ok,
    status_code: is402 ? 402 : ev.status_code,
    latency_ms: ev.latency_ms,
    summary: ev.ok
      ? `Gemini OK (${ev.model_used} · ${ev.latency_ms}ms${ev.tokens_used ? ` · ${ev.tokens_used} tok` : ""})`
      : is402
        ? "Gemini IA: Sin créditos (402) · Circuit breaker activo"
        : ev.error_formatted || `Error Gemini (${ev.status_code ?? "ERR"})`,
    input: { attempted_models: ev.attempted_models },
    result: ev.ok ? { model_used: ev.model_used, latency_ms: ev.latency_ms, tokens_used: ev.tokens_used } : undefined,
    error_raw: !ev.ok ? ev.error_raw || ev.error_formatted || null : null,
    context: { gemini_health: getAiModelHealthSnapshot() },
  });
});

setGeminiQuotaExhaustedHook((payload) => {
  const is402 = isGeminiPrepayment402Error(payload.raw_error || payload.message_es || "");
  const kindLabel = is402
    ? "Gemini IA: Sin créditos (402) · Circuit breaker activo"
    : payload.kind === "monthly_spend_cap"
      ? "TOPE DE GASTO MENSUAL EN GOOGLE AI STUDIO (429)"
      : payload.kind === "daily_quota"
        ? "CUOTA DIARIA DE PETICIONES AGOTADA (429)"
        : payload.kind === "budget_cap"
          ? "TOPE DE PRESUPUESTO MENSUAL INTERNO ALCANZADO"
          : "LÍMITE DE CUOTA GEMINI IA ALCANZADO (429)";
  const title = is402 ? "Gemini IA: Sin créditos (402) · Circuit breaker activo" : "🚨 CUOTA GEMINI IA AGOTADA — Kalshi Quant Pro";
  const body = [
    `Estado: ${kindLabel}`,
    `Detalle: ${payload.message_es}`,
    `Peticiones hoy: ${payload.requests_today} / ${payload.daily_req_limit}`,
    `Gasto est. mes: $${payload.estimated_cost_month_usd.toFixed(2)} / $${payload.monthly_budget_usd.toFixed(2)} USD`,
    `El bot sigue operando de forma segura con su motor cuantitativo +EV sin interrumpir tus posiciones.`,
  ].join("\n");

  recordAudit(1, "system@kalshi-quant-pro", "GEMINI_QUOTA_EXHAUSTED", payload.kind, payload.message_es, "internal");
  recordTelemetryEvent({
    source: "gemini_ai",
    level: is402 ? "WARN" : "ERROR",
    user_id: 1,
    action: "GEMINI_QUOTA_ALERT_DISPATCHED",
    target: payload.kind,
    ok: false,
    status_code: is402 ? 402 : 429,
    summary: `${title}: ${payload.message_es}`,
    error_raw: payload.raw_error,
    context: { gemini_quota: getGeminiQuotaSnapshot(), is_prepayment_402: is402 },
  });

  notifyAdminsCriticalAlert({
    title,
    body,
    shortBody: `${kindLabel} · ${payload.message_es}`,
    tags: "rotating_light,warning",
    priority: "5",
    url: "/admin",
  }).catch(() => {});
});

// Express HTTP Telemetry Recorder Middleware (captures every mutating action + every HTTP/API error with full context)
app.use((req, res, next) => {
  const p = req.path || "";
  if (
    p === "/healthz" ||
    p === "/api/healthz" ||
    p === "/styles.css" ||
    p.startsWith("/vendor/") ||
    p.endsWith(".svg") ||
    p.endsWith(".ico") ||
    p === "/manifest.json" ||
    p.startsWith("/.well-known/") ||
    p === "/api/push/subscribe" ||
    p === "/api/telemetry/client" ||
    p.startsWith("/api/admin/telemetry") ||
    p.startsWith("/admin/telemetry/")
  ) {
    next();
    return;
  }

  const tReq0 = Date.now();
  let capturedJson: any = undefined;
  const origJson = res.json.bind(res);
  res.json = ((body: any) => {
    capturedJson = body;
    return origJson(body);
  }) as any;

  res.on("finish", () => {
    const isMutating = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const status = res.statusCode || 200;
    const isBenignAiSkip =
      status < 400 &&
      p === "/api/ai/trade" &&
      capturedJson &&
      typeof capturedJson === "object" &&
      capturedJson.executed === false;
    const isBenignDiagnosticCheck =
      status < 400 &&
      p === "/api/admin/ml/dataset/quality" &&
      capturedJson &&
      typeof capturedJson === "object";
    const jsonFailed =
      capturedJson &&
      typeof capturedJson === "object" &&
      capturedJson.ok === false &&
      !isBenignAiSkip &&
      !isBenignDiagnosticCheck;
    const isError = status >= 400 || Boolean(jsonFailed);

    // Skip high-frequency successful polling GETs (/api/live, /api/copilot/state, /api/candles) and logged-out 401 background tab polls
    if (!isMutating && (!isError || status === 401)) return;

    const uid = verifySession(req.cookies?.kalshi_session);
    const u = uid ? getUserById(uid) : null;
    const durMs = Date.now() - tReq0;
    const errText =
      (capturedJson && typeof capturedJson === "object" && (capturedJson.error || capturedJson.detail)) ||
      (status >= 400 ? `HTTP ${status}` : "");
    const rawErrText =
      (capturedJson && typeof capturedJson === "object" && (capturedJson.raw_error || capturedJson.error || capturedJson.detail)) ||
      null;
    const targetGuess =
      req.body?.ticker ||
      req.body?.series_ticker ||
      req.body?.preset_key ||
      req.body?.tier_key ||
      req.query?.series ||
      "";
    const ok = !isError;
    const summary = isBenignAiSkip
      ? `${req.method} ${p} → FILTRO IA PREVENTIVO (${status} · ${durMs}ms): ${errText}`
      : isBenignDiagnosticCheck
        ? `${req.method} ${p} → DIAGNÓSTICO CALIDAD ML (${status} · ${durMs}ms · pass=${Boolean(capturedJson?.pass)})`
        : ok
          ? `${req.method} ${p} → OK (${status} · ${durMs}ms)${
              capturedJson?.filled !== undefined ? ` · filled=${capturedJson.filled}` : ""
            }`
          : `${req.method} ${p} → FALLÓ (${status} · ${durMs}ms): ${errText}`;

    recordTelemetryEvent({
      source: "api_http",
      level: isBenignAiSkip || isBenignDiagnosticCheck ? "INFO" : ok ? "ACTION" : "ERROR",
      user_id: u?.id ?? uid ?? null,
      user_email: u?.email || (req.body?.email ? String(req.body.email) : "anonymous"),
      action: `${req.method} ${p}`,
      target: String(targetGuess || ""),
      ok,
      status_code: status,
      latency_ms: durMs,
      summary,
      input: {
        ...(req.query && Object.keys(req.query).length ? { query: req.query } : {}),
        ...(req.body && Object.keys(req.body).length ? { body: req.body } : {}),
      },
      result: capturedJson,
      error_raw: !ok && rawErrText ? String(rawErrText) : null,
      context: buildUserTelemetryContextSnapshot(u?.id ?? uid ?? null),
    });
  });

  next();
});

const AUTH_I18N_SCRIPT = `<script>
(function(){
  const D={
    "Iniciar Sesión":"Sign In","Crear Cuenta":"Create Account","Entrar al Panel":"Enter Dashboard","Registrarme":"Sign Up",
    "Verificación 2FA":"2FA Verification","Verificar Código":"Verify Code","← Cambiar cuenta":"← Switch account",
    "¿No tienes cuenta? Regístrate":"Don't have an account? Sign up","¿Ya tienes cuenta? Inicia sesión":"Already have an account? Sign in",
    "Kalshi Quant Pro · Plataforma de Trading":"Kalshi Quant Pro · Trading Platform",
    "Correo o usuario":"Email or username","Contraseña":"Password","Contraseña (mín. 8 caracteres)":"Password (min. 8 chars)",
    "Credenciales incorrectas.":"Invalid credentials.",
    "Código 2FA inválido o expirado.":"Invalid or expired 2FA code.",
    "Cuenta suspendida. Contacta al administrador.":"Account suspended. Contact administrator.",
    "Demasiados intentos fallidos. Espera 15 minutos.":"Too many failed attempts. Wait 15 minutes.",
    "Demasiados registros desde esta red. Espera 15 minutos.":"Too many signups from this network. Wait 15 minutes.",
    "Ese correo ya está registrado o la contraseña es muy corta.":"Email already registered or password too short.",
    "Las cookies parecen bloqueadas en este navegador. Abre el enlace directamente en Chrome o Safari para iniciar sesión.":"Cookies appear blocked in this browser. Open this link directly in Chrome or Safari to sign in.",
    "Ingresa el código de 6 dígitos de tu app Authenticator para":"Enter the 6-digit code from your Authenticator app for",
    "Ver":"Show","Ocultar":"Hide",
    "⚠️ USE BAJO SU PROPIO RIESGO:":"⚠️ USE AT YOUR OWN RISK:",
    "No nos hacemos responsables por el uso de esta web, fallos técnicos ni pérdidas financieras derivadas de su operación.":"We are not responsible for the use of this site, technical failures, or financial losses from trading."
  };
  const origT=new WeakMap(), origP=new WeakMap();
  const origTitle=document.title;
  let lang="es";try{const v=(localStorage.getItem("kalshi_lang")||"").toLowerCase();if(v==="en"||v==="es")lang=v;else{const m=document.cookie.match(/(?:^|;\\s*)kalshi_lang=(en|es)\\b/i);if(m)lang=m[1].toLowerCase();}}catch(_){}
  function apply(){
    document.documentElement.lang=lang;
    if(lang==="en"){
      document.title=origTitle.replace("Iniciar Sesión","Sign In").replace("Crear Cuenta","Create Account").replace("Verificación 2FA","2FA Verification");
    }else{
      document.title=origTitle;
    }
    const btn=document.getElementById("authLangBtn");
    if(btn) btn.textContent=lang==="en"?"🌐 ES":"🌐 EN";
    const pwBtn=document.getElementById("togglePwBtn"), pwInp=document.getElementById("authPasswordInput");
    if(pwBtn&&pwInp){const shown=pwInp.type==="text";pwBtn.textContent=shown?(lang==="en"?"Hide":"Ocultar"):(lang==="en"?"Show":"Ver");}
    const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    let n;
    while((n=w.nextNode())){
      if(n.parentElement && (n.parentElement.tagName==="SCRIPT"||n.parentElement.id==="authLangBtn"||n.parentElement.id==="togglePwBtn")) continue;
      const t=(n.nodeValue||"").trim();
      if(!t) continue;
      if(!origT.has(n)) origT.set(n,n.nodeValue);
      const es=origT.get(n);
      let out=es;
      if(lang==="en"){
        if(D[es.trim()]) out=es.replace(es.trim(),D[es.trim()]);
        else if(es.includes("Ingresa el código de 6 dígitos de tu app Authenticator para")) out=es.replace("Ingresa el código de 6 dígitos de tu app Authenticator para","Enter the 6-digit code from your Authenticator app for");
      }
      n.nodeValue=out;
    }
    document.querySelectorAll("input[placeholder]").forEach(el=>{
      if(!origP.has(el)) origP.set(el,el.placeholder);
      const es=origP.get(el);
      el.placeholder=(lang==="en"&&D[es])?D[es]:es;
    });
  }
  window._toggleAuthLang=function(){
    lang=lang==="en"?"es":"en";
    try{localStorage.setItem("kalshi_lang",lang);}catch(_){}
    document.cookie="kalshi_lang="+lang+"; path=/; max-age=31536000; samesite=lax";
    apply();
  };
  apply();
})();
</script>`;

const ADMIN_I18N_SCRIPT = `<script>
(function(){
  const D={
    "Panel Super Admin & Auditoría":"Super Admin & Audit Panel",
    "👑 Panel Super Admin & Auditoría":"Super Admin & Audit Panel",
    "← Volver a mi Bot":"← Back to my Bot","Salir":"Logout",
    "Email del cliente":"Client email","Contraseña inicial":"Initial password","Plan inicial":"Initial plan",
    "Mensual (30 días)":"Monthly (30 days)","Anual (365 días)":"Annual (365 days)","Prueba (7 días)":"Trial (7 days)",
    "+ Crear Cliente":"+ Create Client","Gestión de Usuarios":"User Management",
    "Usuario":"User","Usuario:":"User:","Suscripción":"Subscription","Acciones":"Actions",
    "Clave":"Password","Suspender":"Suspend","Activar":"Activate","Eliminar":"Delete",
    "Registro de Auditoría del Sistema":"System Audit Log","Filtrar":"Filter",
    "Fecha (Local)":"Date (Local)","Acción":"Action","Objetivo":"Target","Detalle":"Details",
    "Sin eventos de auditoría todavía.":"No audit events yet.",
    "Recuperar / Cambiar Contraseña":"Reset / Change Password","Generar":"Generate","Guardar nueva contraseña":"Save new password",
    "Confirmar Eliminación":"Confirm Deletion","Cancelar":"Cancel","Eliminar definitivamente":"Delete permanently",
    "¿Eliminar definitivamente a este usuario y todos sus datos?":"Permanently delete this user and all their data?",
    "cliente@correo.com":"client@email.com","Mínimo 8 caracteres":"Min. 8 characters","Buscar email, acción o IP...":"Search email, action or IP...",
    "Nueva contraseña (mín. 8)":"New password (min. 8)",
    "Usuario creado correctamente":"User created successfully",
    "No se pudo crear (email duplicado o clave corta)":"Could not create user (duplicate email or short password)",
    "Suscripción actualizada":"Subscription updated",
    "Estado de cuenta actualizado":"Account status updated",
    "Bot detenido":"Bot stopped",
    "Usuario no encontrado":"User not found",
    "Contraseña actualizada correctamente":"Password updated successfully",
    "La contraseña debe tener mínimo 8 caracteres":"Password must be at least 8 characters",
    "No se puede eliminar esta cuenta":"Cannot delete this account",
    "Usuario eliminado definitivamente":"User permanently deleted",
    "No se pudo eliminar el usuario":"Could not delete user",
    "Monitor de Cuota Gemini IA & Alerta Automática al Admin":"Gemini AI Quota Monitor & Auto Admin Alert",
    "CARGANDO...":"LOADING...",
    "Monitorea en vivo RPM, peticiones diarias (RPD), tokens, gasto estimado USD y dispara alerta inmediata (ntfy + Web Push PWA) al Admin en cuanto la cuota de Gemini se agote (429 / tope mensual).":"Monitors live RPM, daily requests (RPD), tokens, estimated USD spend, and triggers an instant alert (ntfy + PWA Web Push) to Admin if Gemini quota is exhausted (429 / monthly cap).",
    "🔍 Verificar Cuota en Vivo":"🔍 Verify Live Quota",
    "🔔 Probar Alerta al Admin":"🔔 Test Admin Alert",
    "Velocidad Actual (RPM)":"Current Rate (RPM)",
    "Cuota Diaria Restante":"Remaining Daily Quota",
    "Presupuesto & Tokens Mes":"Monthly Budget & Tokens",
    "Modelos & Alertas 429":"Models & 429 Alerts",
    "Tope RPM (req/min)":"RPM Cap (req/min)",
    "Cuota Diaria (req/día)":"Daily Quota (req/day)",
    "Presupuesto Mes (USD)":"Monthly Budget (USD)",
    "💾 Guardar Topes de Cuota":"💾 Save Quota Caps",
    "Caja Negra Forense & Retroalimentación IA (Exclusivo Admin)":"Forensic Blackbox & AI Feedback (Admin Only)",
    "Captura cada clic web, llamada HTTP, orden/error crudo de Kalshi V2, cuota de Gemini y snapshot financiero exacto para diagnóstico instantáneo con IA.":"Captures every web click, HTTP call, raw Kalshi V2 order/error, Gemini quota, and exact financial snapshot for instant AI diagnostics.",
    "📋 Copiar Último Error + Contexto IA":"📋 Copy Latest Error + AI Context",
    "📋 Copiar Panorama Completo IA":"📋 Copy Full AI Panorama",
    "⚖️ Equilibrar Shards Kalshi":"⚖️ Rebalance Kalshi Shards",
    "Mueve saldo entre Shard #0 (Macro/Índices) y Shard #2 (Cripto 15m)":"Rebalance funds between Shard #0 (Macro/Indices) and Shard #2 (15m Crypto)",
    "Limpiar":"Clear",
    "Actualizar":"Refresh",
    "Eventos Grabados":"Recorded Events",
    "Errores / Avisos":"Errors / Warnings",
    "Sin errores recientes":"No recent errors",
    "Diagnóstico Saldo Kalshi":"Kalshi Balance Diagnostics",
    "Portafolio / Posiciones":"Portfolio / Positions",
    "Salud Gemini IA":"Gemini AI Health",
    "Sin bloqueos 429":"No 429 cooldowns",
    "Nivel: Todo el Panorama":"Level: Full Panorama",
    "Solo Errores + Avisos":"Errors + Warnings Only",
    "Solo Errores Críticos":"Critical Errors Only",
    "Solo Acciones Ejecutadas":"Executed Actions Only",
    "Fuente: Todas las Capas":"Source: All Layers",
    "Clics & Errores Web UI":"Web UI Clicks & Errors",
    "Rutas Backend HTTP":"Backend HTTP Routes",
    "Kalshi API V2 (Wire)":"Kalshi API V2 (Wire)",
    "Gemini IA (Modelos/429)":"Gemini AI (Models/429)",
    "Motor Bot Autónomo":"Autonomous Bot Engine",
    "Filtrar por ticker, 429, insufficient_balance, orden...":"Filter by ticker, 429, insufficient_balance, order...",
    "Hora":"Time","Capa":"Layer","Estado":"Status","Acción / Ruta":"Action / Route","Resultado / Resumen":"Result / Summary","Inspección IA":"AI Inspect",
    "Cargando telemetría forense en vivo...":"Loading live forensic telemetry..."
  };
  const DYNAMIC_IDS=new Set([
    "gemQuotaBadge","gemQuotaAlertBanner","gemRpmPct","gemRpmVal","gemCacheStat","gemDailyRemPct","gemDailyVal","gemDailySub",
    "gemBudgetRemPct","gemBudgetVal","gemTokensSub","gemModelPair","gemLast429","gemLastAlert","btnTeleAutoRefresh",
    "teleCopyBanner","teleStatTotal","teleStatSources","teleStatErrors","teleStatLastErr","teleStatBalance","teleStatPortfolio",
    "teleStatGemini","teleStatCooldowns"
  ]);
  const origT=new WeakMap(), origP=new WeakMap(), origTitleAttr=new WeakMap();
  const origDocTitle=document.title;
  let lang=window._adminLang||"es";
  function isInsideDynamic(el){
    let cur=el;
    while(cur && cur!==document.body){
      if(cur.id && (DYNAMIC_IDS.has(cur.id) || cur.id==="teleEventsTbody")) return true;
      cur=cur.parentElement;
    }
    return false;
  }
  function apply(){
    window._adminLang=lang;
    document.documentElement.lang=lang;
    document.title=lang==="en"?origDocTitle.replace("Super Admin & Auditoría","Super Admin & Audit"):origDocTitle;
    const btn=document.getElementById("adminLangBtn");
    if(btn) btn.textContent=lang==="en"?"ES":"EN";
    const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    let n;
    while((n=w.nextNode())){
      const p=n.parentElement;
      if(!p || p.tagName==="SCRIPT" || p.tagName==="STYLE" || p.id==="adminLangBtn" || isInsideDynamic(p)) continue;
      const t=(n.nodeValue||"").trim();
      if(!t) continue;
      if(!origT.has(n)) origT.set(n,n.nodeValue);
      const es=origT.get(n);
      let out=es;
      if(lang==="en"){
        if(D[es.trim()]) out=es.replace(es.trim(),D[es.trim()]);
        else out=es.replace("Usuarios registrados:","Registered users:").replace("Bots activos ahora:","Active bots now:").replace("Últimos ","Last ").replace(" eventos registrados en la plataforma"," events recorded on platform").replace(" días"," days").replace("∞ Vitalicio","∞ Lifetime").replace("Vencida","Expired");
      }
      n.nodeValue=out;
    }
    document.querySelectorAll("input[placeholder]").forEach(el=>{
      if(!origP.has(el)) origP.set(el,el.placeholder);
      const es=origP.get(el);
      el.placeholder=(lang==="en"&&D[es])?D[es]:es;
    });
    document.querySelectorAll("[title]").forEach(el=>{
      if(isInsideDynamic(el)) return;
      if(!origTitleAttr.has(el)) origTitleAttr.set(el,el.getAttribute("title")||"");
      const es=origTitleAttr.get(el);
      el.setAttribute("title",(lang==="en"&&D[es])?D[es]:es);
    });
    if(typeof window._refreshAdminDynamicLang==="function") window._refreshAdminDynamicLang();
  }
  window._applyAdminI18n=apply;
  window._toggleAdminLang=function(){
    lang=lang==="en"?"es":"en";
    window._adminLang=lang;
    try{localStorage.setItem("kalshi_lang",lang);}catch(_){}
    document.cookie="kalshi_lang="+lang+"; path=/; max-age=31536000; samesite=lax";
    apply();
  };
  apply();
})();
</script>`;

function authPage(
  title: string,
  action: string,
  btnText: string,
  altLink: string,
  altText: string,
  error = "",
  totpStep?: { email: string; challengeToken: string }
): string {
  const errHtml = error
    ? `<div class="msg-inline msg-tone-err text-xs font-medium">${escHtml(error)}</div>`
    : "";
  const fieldsHtml = totpStep
    ? `<input type="hidden" name="email" value="${escHtml(totpStep.email)}" />
       <input type="hidden" name="totp_challenge" value="${escHtml(totpStep.challengeToken)}" />
       <div class="msg-inline msg-tone-info text-xs">Ingresa el código de 6 dígitos de tu app Authenticator para <strong>${escHtml(totpStep.email)}</strong>.</div>
       <input type="text" name="totp_code" required autofocus inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="000000" class="w-full bg-[#060911] border border-sky-500/40 rounded-lg px-3.5 py-3 text-center font-mono text-xl tracking-[0.35em] text-white outline-none focus:border-emerald-500 transition-colors" />`
    : `<input type="text" name="email" required autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="username" inputmode="email" placeholder="Correo o usuario" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3.5 py-2.5 text-base text-white outline-none focus:border-emerald-500 transition-colors" />
       <div class="relative">
         <input id="authPasswordInput" type="password" name="password" required autocapitalize="none" autocorrect="off" spellcheck="false" autocomplete="${action === "/register" ? "new-password" : "current-password"}" ${action === "/register" ? 'minlength="8" placeholder="Contraseña (mín. 8 caracteres)"' : 'placeholder="Contraseña"'} class="w-full bg-[#060911] border border-white/10 rounded-lg pl-3.5 pr-16 py-2.5 text-base text-white outline-none focus:border-emerald-500 transition-colors" />
         <button type="button" id="togglePwBtn" onclick="(function(){var i=document.getElementById('authPasswordInput'),b=document.getElementById('togglePwBtn');if(!i||!b)return;var show=i.type==='password';i.type=show?'text':'password';var en=document.documentElement.lang==='en';b.textContent=show?(en?'Hide':'Ocultar'):(en?'Show':'Ver');})()" class="absolute right-2 top-1/2 -translate-y-1/2 px-2 py-1 rounded text-[11px] font-medium text-slate-400 hover:text-white cursor-pointer">Ver</button>
       </div>`;
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escHtml(title)} · Kalshi Quant Pro</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="apple-touch-icon" href="/favicon.svg" />
<link rel="manifest" href="/manifest.json" />
<meta name="theme-color" content="#060911" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
<link rel="stylesheet" href="/styles.css" /></head>
<body class="min-h-screen bg-[#060911] text-slate-100 flex items-center justify-center p-4 font-sans antialiased">
  <form method="post" action="${action}" class="w-full max-w-sm rounded-xl border border-white/10 bg-[#0b111e] p-6 space-y-5">
    <div class="flex items-center justify-between">
      <div class="flex items-center gap-2.5">
        <img src="/favicon.svg" alt="Kalshi Quant Pro" class="h-7 w-7 rounded-md shrink-0" />
        <span class="text-xs font-semibold tracking-tight text-slate-300">Kalshi Quant Pro</span>
      </div>
      <button type="button" id="authLangBtn" onclick="_toggleAuthLang()" class="px-2.5 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.08] text-[11px] font-medium text-slate-300 border border-white/10 cursor-pointer">EN</button>
    </div>
    <div class="space-y-1">
      <h1 class="text-xl font-bold tracking-tight text-white">${escHtml(title)}</h1>
      <p class="text-xs text-slate-400">Kalshi Quant Pro · Plataforma de Trading</p>
    </div>
    ${errHtml}
    <div id="cookieWarn" class="hidden msg-inline msg-tone-warn text-xs font-medium">
      Las cookies parecen bloqueadas en este navegador. Abre el enlace directamente en Chrome o Safari para iniciar sesión.
    </div>
    <div class="space-y-3">
      ${fieldsHtml}
    </div>
    <button type="submit" class="w-full bg-emerald-500 hover:bg-emerald-400 text-[#04100b] font-semibold text-sm py-3 rounded-lg transition-colors cursor-pointer">${escHtml(btnText)}</button>
    <p class="text-center text-xs text-slate-400"><a href="${altLink}" class="text-sky-400 hover:text-sky-300 hover:underline">${escHtml(altText)}</a></p>
    <div class="msg-inline msg-tone-warn text-[11px] leading-relaxed">
      <strong>⚠️ USE BAJO SU PROPIO RIESGO:</strong> No nos hacemos responsables por el uso de esta web, fallos técnicos ni pérdidas financieras derivadas de su operación.
    </div>
  </form>
  <script>if(typeof navigator!=="undefined"&&navigator.cookieEnabled===false){var cw=document.getElementById("cookieWarn");if(cw)cw.classList.remove("hidden");}</script>
  ${AUTH_I18N_SCRIPT}
</body></html>`;
}

// ================= AUTH ROUTES =================

const USED_TOTP_CODES = new Map<string, number>();

app.get("/login", (_req, res) => {
  res.status(200).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate"));
});

app.post("/login", async (req, res) => {
  const email = String(req.body?.email || "").trim();
  const emailLower = email.toLowerCase();
  const password = String(req.body?.password || "");
  const ip = clientIp(req) || "unknown";
  const rateKey = `${ip}::${emailLower}`;
  const acctRateKey = `acct::${emailLower}`;
  const nowT = Date.now() / 1000;

  if (LOGIN_FAILS.size >= 500) {
    for (const [k, tsArr] of LOGIN_FAILS.entries()) {
      if (!tsArr.some((ts) => nowT - ts < 900)) LOGIN_FAILS.delete(k);
    }
    while (LOGIN_FAILS.size >= 500) {
      const oldest = LOGIN_FAILS.keys().next().value;
      if (oldest === undefined) break;
      LOGIN_FAILS.delete(oldest);
    }
  }
  const recent = (LOGIN_FAILS.get(rateKey) || []).filter((ts) => nowT - ts < 900);
  const recentAcct = emailLower ? (LOGIN_FAILS.get(acctRateKey) || []).filter((ts) => nowT - ts < 900) : [];
  if (recent.length >= 6 || recentAcct.length >= 8) {
    recordAudit(null, email, "LOGIN_FAIL", "", "Bloqueado por demasiados intentos", ip);
    res.status(429).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Demasiados intentos fallidos. Espera 15 minutos."));
    return;
  }

  const totpChallengeIn = String(req.body?.totp_challenge || "").trim();
  let user: User | null = null;
  if (totpChallengeIn && !password) {
    const candidate = listUsers().find((u) => u.email.toLowerCase() === email.toLowerCase()) || null;
    if (candidate && verifyTotpChallenge(totpChallengeIn, candidate.id, candidate.password_hash, ip)) {
      user = candidate;
    }
  } else {
    user = await authenticateUserAsync(email, password);
  }
  if (!user) {
    recent.push(nowT);
    setBoundedServerMap(LOGIN_FAILS, rateKey, recent, 500);
    if (emailLower) {
      recentAcct.push(nowT);
      setBoundedServerMap(LOGIN_FAILS, acctRateKey, recentAcct, 500);
    }
    recordAudit(null, email, "LOGIN_FAIL", "", totpChallengeIn && !password ? "Challenge 2FA expirado o inválido" : "Credenciales incorrectas", ip);
    res.status(401).send(
      authPage(
        "Iniciar Sesión",
        "/login",
        "Entrar al Panel",
        "/register",
        "¿No tienes cuenta? Regístrate",
        totpChallengeIn && !password ? "La sesión temporal de verificación 2FA expiró. Ingresa tu clave de nuevo." : "Credenciales incorrectas."
      )
    );
    return;
  }
  if (!Number(user.is_active || 0)) {
    res.status(403).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Cuenta suspendida. Contacta al administrador."));
    return;
  }

  const totpState = getUserTotpState(user.id);
  if (totpState.enabled) {
    const totpCode = String(req.body?.totp_code || "").trim();
    const challengeToken = signTotpChallenge(user.id, user.password_hash, ip);
    if (!totpCode) {
      res.status(200).send(
        authPage("Verificación 2FA", "/login", "Verificar Código", "/login", "← Cambiar cuenta", "", {
          email: user.email,
          challengeToken,
        })
      );
      return;
    }
    const totpReplayKey = `${user.id}::${totpCode}`;
    const usedAt = USED_TOTP_CODES.get(totpReplayKey);
    const isReplayed = usedAt !== undefined && nowT - usedAt < 90;
    if (isReplayed || !verifyTotpCode(totpState.secret, totpCode)) {
      recent.push(nowT);
      setBoundedServerMap(LOGIN_FAILS, rateKey, recent, 500);
      if (emailLower) {
        recentAcct.push(nowT);
        setBoundedServerMap(LOGIN_FAILS, acctRateKey, recentAcct, 500);
      }
      recordAudit(user.id, user.email, "LOGIN_2FA_FAIL", "", isReplayed ? "Código 2FA ya utilizado (replay)" : "Código 2FA incorrecto", ip);
      res.status(401).send(
        authPage(
          "Verificación 2FA",
          "/login",
          "Verificar Código",
          "/login",
          "← Cambiar cuenta",
          isReplayed ? "Este código 2FA ya fue usado. Espera el siguiente código." : "Código 2FA inválido o expirado.",
          { email: user.email, challengeToken }
        )
      );
      return;
    }
    if (USED_TOTP_CODES.size >= 500) {
      for (const [k, ts] of USED_TOTP_CODES.entries()) {
        if (nowT - ts >= 90) USED_TOTP_CODES.delete(k);
      }
      while (USED_TOTP_CODES.size >= 500) {
        const oldest = USED_TOTP_CODES.keys().next().value;
        if (oldest === undefined) break;
        USED_TOTP_CODES.delete(oldest);
      }
    }
    USED_TOTP_CODES.set(totpReplayKey, nowT);
  }
  LOGIN_FAILS.delete(rateKey);
  if (emailLower) LOGIN_FAILS.delete(acctRateKey);

  recordAudit(user.id, user.email, "LOGIN_OK", "", `Rol: ${user.role}${totpState.enabled ? " · 2FA" : ""}`, ip);
  setSessionCookie(req, res, user.id);
  res.redirect(303, "/");
});

app.get("/register", (_req, res) => {
  res.status(200).send(authPage("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión"));
});

app.post("/register", async (req, res) => {
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const ip = clientIp(req) || "unknown";
  const nowT = Date.now() / 1000;
  if (REGISTER_ATTEMPTS.size >= 500) {
    for (const [k, tsArr] of REGISTER_ATTEMPTS.entries()) {
      if (!tsArr.some((ts) => nowT - ts < 900)) REGISTER_ATTEMPTS.delete(k);
    }
    while (REGISTER_ATTEMPTS.size >= 500) {
      const oldest = REGISTER_ATTEMPTS.keys().next().value;
      if (oldest === undefined) break;
      REGISTER_ATTEMPTS.delete(oldest);
    }
  }
  const recentRegs = (REGISTER_ATTEMPTS.get(ip) || []).filter((ts) => nowT - ts < 900);
  if (recentRegs.length >= 12) {
    recordAudit(null, email, "REGISTER_BLOCKED", "", "Rate limit excedido", ip);
    res.status(429).send(authPage("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión", "Demasiados registros desde esta red. Espera 15 minutos."));
    return;
  }
  recentRegs.push(nowT);
  setBoundedServerMap(REGISTER_ATTEMPTS, ip, recentRegs, 500);

  const plan = FREE_TRIAL_DAYS > 0 ? "trial" : "pending";
  const user = await createUserAsync(email, password, "user", plan, FREE_TRIAL_DAYS);
  if (!user) {
    res.status(400).send(authPage("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión", "Ese correo ya está registrado o la contraseña es muy corta."));
    return;
  }
  recordAudit(user.id, user.email, "REGISTER", "", `Plan inicial: ${plan}`, ip);
  setSessionCookie(req, res, user.id);
  res.redirect(303, "/");
});

function handleLogout(req: Request, res: Response): void {
  revokeSessionCookie(req.cookies?.kalshi_session);
  const https = isHttps(req);
  res.clearCookie("kalshi_session", {
    path: "/",
    httpOnly: true,
    secure: https,
    sameSite: "lax",
  });
  res.redirect(303, "/login");
}

app.post("/logout", handleLogout);

// ================= ADMIN PANEL =================

const auditTsFormatters = new Map<string, Intl.DateTimeFormat>();

function fmtAuditTs(rawTs: string): string {
  const s = String(rawTs || "").trim();
  if (!s) return "";
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return s.slice(0, 19).replace("T", " ");
  const tzName = (process.env.BOT_TIMEZONE || "America/Chicago").trim();
  try {
    let fmt = auditTsFormatters.get(tzName);
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("sv-SE", {
        timeZone: tzName,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      });
      if (auditTsFormatters.size > 16) auditTsFormatters.clear();
      auditTsFormatters.set(tzName, fmt);
    }
    return fmt.format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  }
}

app.get("/admin", (req, res) => {
  requireAdmin(req);
  const q = String(req.query.q || "");
  const users = listUsers();
  const running = botManager.runningIds();
  const audits = getAuditLogs(150, q);
  const flashOk = String(req.query.flash_ok || "");
  const flashErr = String(req.query.flash_err || "");

  let banner = "";
  if (flashOk) {
    banner = `<div id="adminFlashBanner" class="msg-banner msg-tone-ok flex items-center justify-between gap-3 text-xs font-semibold transition-opacity duration-300"><span class="msg-body-text">${escHtml(flashOk)}</span><button type="button" onclick="this.parentElement.remove()" class="msg-close-btn h-6 w-6 rounded-md text-xs font-bold cursor-pointer">✕</button></div>`;
  } else if (flashErr) {
    banner = `<div id="adminFlashBanner" class="msg-banner msg-tone-err flex items-center justify-between gap-3 text-xs font-semibold transition-opacity duration-300"><span class="msg-body-text">${escHtml(flashErr)}</span><button type="button" onclick="this.parentElement.remove()" class="msg-close-btn h-6 w-6 rounded-md text-xs font-bold cursor-pointer">✕</button></div>`;
  }

  const rowsHtml = users.map((u) => {
    const uid = u.id;
    const subOk = isSubscriptionActive(u);
    const days = subscriptionDaysLeft(u);
    const daysLbl = days === null ? "∞ Vitalicio" : subOk ? `${days} días` : "Vencida";
    const botBadge = running.has(uid)
      ? '<span class="inline-flex items-center gap-1.5 text-[11px] font-mono font-semibold text-emerald-400"><span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>ONLINE</span>'
      : '<span class="inline-flex items-center gap-1.5 text-[11px] font-mono text-slate-500"><span class="h-1.5 w-1.5 rounded-full bg-slate-600"></span>OFF</span>';
    const subBadge = `<span class="text-[11px] font-mono font-medium ${subOk ? "text-emerald-300" : "text-rose-400"}">${escHtml(String(u.plan).toUpperCase())} · ${escHtml(daysLbl)}</span>`;
    const emailAttr = escHtml(u.email);
    let actions = `<button type="button" data-uid="${uid}" data-email="${emailAttr}" onclick="openResetModal(this.dataset.uid, this.dataset.email)" class="px-2.5 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-slate-200 text-[11px] font-medium cursor-pointer">Clave</button>`;
    if (u.role !== "admin") {
      actions += `
        <form method="post" action="/admin/users/${uid}/extend" class="inline"><input type="hidden" name="plan" value="monthly"/><input type="hidden" name="days" value="30"/><button class="px-2 py-1 rounded-md bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/25 text-sky-300 text-[11px] font-medium cursor-pointer">+30d</button></form>
        <form method="post" action="/admin/users/${uid}/extend" class="inline"><input type="hidden" name="plan" value="annual"/><input type="hidden" name="days" value="365"/><button class="px-2 py-1 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/25 text-emerald-300 text-[11px] font-medium cursor-pointer">+365d</button></form>
        <form method="post" action="/admin/users/${uid}/toggle" class="inline"><button class="px-2 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/25 text-amber-300 text-[11px] font-medium cursor-pointer">${u.is_active ? "Suspender" : "Activar"}</button></form>
        <form method="post" action="/admin/users/${uid}/stop-bot" class="inline"><button class="px-2 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-slate-300 text-[11px] font-medium cursor-pointer">Stop Bot</button></form>
        <button type="button" data-uid="${uid}" data-email="${emailAttr}" onclick="openDeleteModal(this.dataset.uid, this.dataset.email)" class="px-2 py-1 rounded-md bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/25 text-rose-300 text-[11px] font-medium cursor-pointer">Eliminar</button>
      `;
    }
    return `<tr class="border-b border-white/[0.06] hover:bg-white/[0.02]"><td class="py-3 pr-3 font-mono text-slate-400 tabular-nums">#${uid}</td><td class="py-3 pr-3 font-semibold text-white">${emailAttr}</td><td class="py-3 pr-3">${subBadge}</td><td class="py-3 pr-3">${botBadge}</td><td class="py-3 flex flex-wrap gap-1.5">${actions}</td></tr>`;
  });

  const auditRows = audits.map((a) => {
    const ts = fmtAuditTs(a.created_at);
    const act = String(a.action || "");
    const actCls = ["FAIL", "DELETE", "KILL", "SUSPEND"].some((k) => act.includes(k))
      ? "text-rose-400"
      : ["OK", "START", "CREATE", "EXTEND"].some((k) => act.includes(k))
        ? "text-emerald-400"
        : "text-sky-400";
    return `<tr class="border-b border-white/[0.05] hover:bg-white/[0.02]"><td class="py-2 pr-3 font-mono text-[11px] text-slate-400 whitespace-nowrap tabular-nums">${ts}</td><td class="py-2 pr-3 font-medium text-slate-200">${escHtml(a.actor_email)}</td><td class="py-2 pr-3 font-mono text-[11px] font-semibold ${actCls}">${escHtml(act)}</td><td class="py-2 pr-3 text-slate-300">${escHtml(a.target)}</td><td class="py-2 pr-3 text-slate-400">${escHtml(a.details)}</td><td class="py-2 font-mono text-[11px] text-slate-500 tabular-nums">${escHtml(a.ip_address)}</td></tr>`;
  });

  const html = `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>Super Admin & Auditoría · Kalshi Quant Pro</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="apple-touch-icon" href="/favicon.svg" />
<link rel="manifest" href="/manifest.json" />
<meta name="theme-color" content="#060911" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
<link rel="stylesheet" href="/styles.css" /></head>
<body class="min-h-screen bg-[#060911] text-slate-100 p-3 sm:p-8 font-sans antialiased">
  <div class="max-w-6xl mx-auto space-y-5">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/10 pb-4">
      <div>
        <h1 class="text-lg sm:text-xl font-bold tracking-tight text-white">Panel Super Admin & Auditoría</h1>
        <p class="text-xs text-slate-400 font-mono tabular-nums mt-0.5">Usuarios registrados: ${users.length} · Bots activos ahora: ${running.size}</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" id="btnGlobalKillAdmin" onclick="triggerGlobalAdminKillSwitch(this)" class="px-3.5 py-2 sm:py-1.5 rounded-lg bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/45 text-xs font-extrabold text-rose-200 cursor-pointer" title="Emergencia: detiene TODOS los bots de todos los usuarios y cancela sus órdenes resting abiertas en Kalshi">🚨 Kill Switch Global</button>
        <a href="/" class="flex-1 sm:flex-none text-center px-3.5 py-2 sm:py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-xs font-bold text-emerald-300">← Volver a mi Bot</a>
        <button type="button" id="adminLangBtn" onclick="_toggleAdminLang()" class="px-3 py-2 sm:py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 border border-white/10 cursor-pointer">EN</button>
        <form method="post" action="/logout" class="inline"><button type="submit" class="px-3.5 py-2 sm:py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/25 text-rose-300 text-xs font-medium cursor-pointer">Salir</button></form>
      </div>
    </div>
    ${banner}
    <form method="post" action="/admin/users/create" class="rounded-[10px] border border-white/[0.08] bg-[#0b111e] p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
      <div><label class="block text-[11px] text-slate-400 mb-1">Email del cliente</label><input name="email" required inputmode="email" autocapitalize="none" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3 py-2.5 sm:py-2 text-sm sm:text-xs text-white outline-none focus:border-sky-400" placeholder="cliente@correo.com"/></div>
      <div><label class="block text-[11px] text-slate-400 mb-1">Contraseña inicial</label><input name="password" required minlength="8" autocapitalize="none" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3 py-2.5 sm:py-2 text-sm sm:text-xs text-white outline-none focus:border-sky-400" placeholder="Mínimo 8 caracteres"/></div>
      <div><label class="block text-[11px] text-slate-400 mb-1">Plan inicial</label>
        <select name="plan" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3 py-2.5 sm:py-2 text-sm sm:text-xs text-white outline-none focus:border-sky-400">
          <option value="monthly">Mensual (30 días)</option>
          <option value="annual">Anual (365 días)</option>
          <option value="trial">Prueba (7 días)</option>
        </select>
      </div>
      <button type="submit" class="bg-emerald-500 hover:bg-emerald-400 text-[#04100b] font-bold text-xs py-2.5 sm:py-2 rounded-lg cursor-pointer">+ Crear Cliente</button>
    </form>

    <div class="rounded-[10px] border border-amber-500/35 bg-[#0b111e] p-3 sm:p-5 space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-white/[0.08] pb-3">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <span id="gemQuotaDot" class="h-2.5 w-2.5 rounded-full bg-emerald-400"></span>
            <h2 class="text-sm sm:text-base font-bold text-white">Monitor de Cuota Gemini IA &amp; Alerta Automática al Admin</h2>
            <span id="gemQuotaBadge" class="px-2 py-0.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 text-[10px] font-mono font-bold text-emerald-300">CARGANDO...</span>
          </div>
          <p class="text-[11px] text-slate-400 mt-0.5">Monitorea en vivo RPM, peticiones diarias (RPD), tokens, gasto estimado USD y dispara alerta inmediata (ntfy + Web Push PWA) al Admin en cuanto la cuota de Gemini se agote (429 / tope mensual).</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" onclick="probeGeminiQuotaAdmin()" class="px-3 py-2 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-sky-200 text-xs font-bold cursor-pointer">🔍 Verificar Cuota en Vivo</button>
          <button type="button" onclick="testGeminiQuotaAlertAdmin()" class="px-3 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-xs font-bold cursor-pointer">🔔 Probar Alerta al Admin</button>
        </div>
      </div>

      <div id="gemQuotaAlertBanner" class="hidden rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2.5 text-xs text-rose-200 font-medium"></div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
        <div class="rounded-lg bg-[#060911] border border-white/[0.08] p-3 space-y-1.5">
          <div class="flex items-center justify-between text-[10px] font-mono uppercase text-slate-400">
            <span>Velocidad Actual (RPM)</span>
            <span id="gemRpmPct" class="text-sky-300">0%</span>
          </div>
          <div id="gemRpmVal" class="text-base font-mono font-bold text-white">-- / -- req/min</div>
          <div class="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
            <div id="gemRpmBar" class="h-full bg-sky-400 transition-all duration-300" style="width:0%"></div>
          </div>
          <div id="gemCacheStat" class="text-[10px] font-mono text-emerald-300 truncate">Ahorro caché hoy: 0 hits</div>
        </div>

        <div class="rounded-lg bg-[#060911] border border-white/[0.08] p-3 space-y-1.5">
          <div class="flex items-center justify-between text-[10px] font-mono uppercase text-slate-400">
            <span>Cuota Diaria Restante</span>
            <span id="gemDailyRemPct" class="text-emerald-300">100% libre</span>
          </div>
          <div id="gemDailyVal" class="text-base font-mono font-bold text-white">-- restantes</div>
          <div class="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
            <div id="gemDailyBar" class="h-full bg-emerald-400 transition-all duration-300" style="width:100%"></div>
          </div>
          <div id="gemDailySub" class="text-[10px] font-mono text-slate-400 truncate">Usadas hoy: 0 · Mes: 0</div>
        </div>

        <div class="rounded-lg bg-[#060911] border border-white/[0.08] p-3 space-y-1.5">
          <div class="flex items-center justify-between text-[10px] font-mono uppercase text-slate-400">
            <span>Presupuesto &amp; Tokens Mes</span>
            <span id="gemBudgetRemPct" class="text-emerald-300">100% libre</span>
          </div>
          <div id="gemBudgetVal" class="text-base font-mono font-bold text-emerald-300">$-- disponibles</div>
          <div class="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
            <div id="gemBudgetBar" class="h-full bg-emerald-400 transition-all duration-300" style="width:100%"></div>
          </div>
          <div id="gemTokensSub" class="text-[10px] font-mono text-slate-400 truncate">Tokens hoy: 0 · Mes: 0</div>
        </div>

        <div class="rounded-lg bg-[#060911] border border-white/[0.08] p-3 space-y-1">
          <div class="text-[10px] font-mono uppercase text-amber-300">Modelos &amp; Alertas 429</div>
          <div id="gemModelPair" class="text-xs font-mono font-bold text-white truncate">--</div>
          <div id="gemLast429" class="text-[10px] font-mono text-slate-400 truncate">Último 429: Ninguno</div>
          <div id="gemLastAlert" class="text-[10px] font-mono text-slate-400 truncate">Alerta Admin: Activa (ntfy + Push)</div>
        </div>
      </div>

      <div class="rounded-lg bg-[#060911] border border-white/[0.07] p-3 flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div class="grid grid-cols-3 gap-2.5 flex-1">
          <div>
            <label class="block text-[10px] font-mono text-slate-400 mb-1">Tope RPM (req/min)</label>
            <input id="inpGemRpmLimit" type="text" inputmode="numeric" class="w-full bg-[#0b111e] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-amber-400" placeholder="15" />
          </div>
          <div>
            <label class="block text-[10px] font-mono text-slate-400 mb-1">Cuota Diaria (req/día)</label>
            <input id="inpGemDailyLimit" type="text" inputmode="numeric" class="w-full bg-[#0b111e] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-amber-400" placeholder="1500" />
          </div>
          <div>
            <label class="block text-[10px] font-mono text-slate-400 mb-1">Presupuesto Mes (USD)</label>
            <input id="inpGemBudgetUsd" type="text" inputmode="decimal" class="w-full bg-[#0b111e] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-amber-400" placeholder="20" />
          </div>
        </div>
        <button type="button" onclick="saveGeminiQuotaLimitsAdmin()" class="px-3.5 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 text-xs font-bold cursor-pointer whitespace-nowrap">💾 Guardar Topes de Cuota</button>
      </div>
    </div>

    <div class="rounded-[10px] border border-sky-500/30 bg-[#0b111e] p-3 sm:p-5 space-y-4">
      <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-white/[0.08] pb-3">
        <div>
          <div class="flex items-center gap-2">
            <span class="h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse"></span>
            <h2 class="text-sm sm:text-base font-bold text-white">Caja Negra Forense &amp; Retroalimentación IA (Exclusivo Admin)</h2>
          </div>
          <p class="text-[11px] text-slate-400 mt-0.5">Captura cada clic web, llamada HTTP, orden/error crudo de Kalshi V2, cuota de Gemini y snapshot financiero exacto para diagnóstico instantáneo con IA.</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" onclick="copyAiFeedbackReport('latest_error')" class="px-3 py-2 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-200 text-xs font-bold cursor-pointer">📋 Copiar Último Error + Contexto IA</button>
          <button type="button" onclick="copyAiFeedbackReport('full_panorama')" class="px-3 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 text-xs font-bold cursor-pointer">📋 Copiar Panorama Completo IA</button>
          <button type="button" onclick="rebalanceKalshiShardsAdmin()" class="px-3 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-xs font-bold cursor-pointer" title="Mueve saldo entre Shard #0 (Macro/Índices) y Shard #2 (Cripto 15m)">⚖️ Equilibrar Shards Kalshi</button>
          <a href="/admin/telemetry/export.json" class="px-3 py-2 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-xs font-semibold">JSON</a>
          <button type="button" id="btnTeleAutoRefresh" onclick="toggleTeleAutoRefresh()" class="px-2.5 py-2 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/15 text-slate-200 text-xs font-mono cursor-pointer">En Vivo: ON</button>
          <button type="button" onclick="clearTelemetryNow()" class="px-2.5 py-2 rounded-lg bg-white/[0.04] hover:bg-rose-500/20 border border-white/10 text-slate-400 hover:text-rose-200 text-xs cursor-pointer">Limpiar</button>
        </div>
      </div>

      <div id="teleCopyBanner" class="hidden rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-200"></div>

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
        <div class="rounded-lg bg-[#060911] border border-white/[0.07] p-2.5">
          <div class="text-[10px] font-mono uppercase text-slate-400">Eventos Grabados</div>
          <div id="teleStatTotal" class="text-base font-mono font-bold text-white mt-0.5">--</div>
          <div id="teleStatSources" class="text-[10px] font-mono text-slate-500 truncate mt-0.5">UI · API · Kalshi · Gemini</div>
        </div>
        <div class="rounded-lg bg-[#060911] border border-rose-500/20 p-2.5">
          <div class="text-[10px] font-mono uppercase text-rose-300">Errores / Avisos</div>
          <div id="teleStatErrors" class="text-base font-mono font-bold text-rose-400 mt-0.5">--</div>
          <div id="teleStatLastErr" class="text-[10px] text-slate-400 truncate mt-0.5">Sin errores recientes</div>
        </div>
        <div class="rounded-lg bg-[#060911] border border-emerald-500/20 p-2.5">
          <div class="text-[10px] font-mono uppercase text-emerald-300">Diagnóstico Saldo Kalshi</div>
          <div id="teleStatBalance" class="text-sm font-mono font-bold text-emerald-300 mt-0.5">--</div>
          <div id="teleStatPortfolio" class="text-[10px] font-mono text-slate-400 truncate mt-0.5">Portafolio / Posiciones</div>
        </div>
        <div class="rounded-lg bg-[#060911] border border-sky-500/20 p-2.5">
          <div class="text-[10px] font-mono uppercase text-sky-300">Salud Gemini IA</div>
          <div id="teleStatGemini" class="text-sm font-mono font-bold text-sky-300 mt-0.5">--</div>
          <div id="teleStatCooldowns" class="text-[10px] font-mono text-slate-400 truncate mt-0.5">Sin bloqueos 429</div>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <select id="teleFilterLevel" onchange="loadTelemetryEvents()" class="bg-[#060911] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-400">
          <option value="ALL">Nivel: Todo el Panorama</option>
          <option value="WARN_ERROR">Solo Errores + Avisos</option>
          <option value="ERROR">Solo Errores Críticos</option>
          <option value="DEMO_NOISE">Solo Ruido Demo (demo_noise)</option>
          <option value="ACTION">Solo Acciones Ejecutadas</option>
        </select>
        <select id="teleFilterSource" onchange="loadTelemetryEvents()" class="bg-[#060911] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white outline-none focus:border-sky-400">
          <option value="all">Fuente: Todas las Capas</option>
          <option value="web_ui">Clics &amp; Errores Web UI</option>
          <option value="api_http">Rutas Backend HTTP</option>
          <option value="kalshi_api">Kalshi API V2 (Wire)</option>
          <option value="gemini_ai">Gemini IA (Modelos/429)</option>
          <option value="bot_engine">Motor Bot Autónomo</option>
        </select>
        <input id="teleFilterSearch" type="text" oninput="debouncedLoadTelemetry()" placeholder="Filtrar por ticker, 429, insufficient_balance, orden..." class="flex-1 min-w-[180px] bg-[#060911] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white outline-none focus:border-sky-400" />
        <button type="button" onclick="loadTelemetryEvents()" class="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-xs font-semibold text-white cursor-pointer">Actualizar</button>
      </div>

      <div class="max-h-[460px] overflow-y-auto overflow-x-auto rounded-lg border border-white/[0.07] bg-[#060911]">
        <table class="w-full min-w-[680px] text-left text-xs">
          <thead class="sticky top-0 bg-[#090f1d] text-slate-400 border-b border-white/[0.08] z-10">
            <tr>
              <th class="py-2 px-2.5">Hora</th>
              <th class="py-2 pr-2">Capa</th>
              <th class="py-2 pr-2">Estado</th>
              <th class="py-2 pr-2">Acción / Ruta</th>
              <th class="py-2 pr-2">Resultado / Resumen</th>
              <th class="py-2 pr-2.5 text-right">Inspección IA</th>
            </tr>
          </thead>
          <tbody id="teleEventsTbody">
            <tr><td colspan="6" class="py-8 text-center text-slate-500 font-mono">Cargando telemetría forense en vivo...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="rounded-[10px] border border-white/[0.08] bg-[#0b111e] p-3 sm:p-4 overflow-x-auto">
      <h2 class="text-sm font-bold text-white mb-3">Gestión de Usuarios</h2>
      <table class="w-full min-w-[600px] text-left text-xs">
        <thead class="text-slate-400 border-b border-white/[0.08]"><tr><th class="py-2 pr-3">ID</th><th class="py-2 pr-3">Usuario</th><th class="py-2 pr-3">Suscripción</th><th class="py-2 pr-3">Bot</th><th class="py-2">Acciones</th></tr></thead>
        <tbody>${rowsHtml.join("")}</tbody>
      </table>
    </div>
    <div class="rounded-[10px] border border-white/[0.08] bg-[#0b111e] p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-sm font-bold text-white">Registro de Auditoría del Sistema</h2>
          <p class="text-[11px] text-slate-400">Últimos ${auditRows.length} eventos registrados en la plataforma</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <form method="get" action="/admin" class="flex gap-1.5">
            <input type="text" name="q" value="${escHtml(q)}" placeholder="Buscar email, acción o IP..." class="bg-[#060911] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white outline-none focus:border-sky-400" />
            <button type="submit" class="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/25 text-sky-300 text-xs font-semibold cursor-pointer">Filtrar</button>
          </form>
          <a href="/admin/audit/export.csv${q ? `?q=${encodeURIComponent(q)}` : ""}" class="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/25 text-emerald-300 text-xs font-semibold">CSV</a>
        </div>
      </div>
      <div class="max-h-96 overflow-y-auto overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="text-slate-400 border-b border-white/[0.08]"><tr><th class="py-2 pr-3">Fecha (Local)</th><th class="py-2 pr-3">Actor</th><th class="py-2 pr-3">Acción</th><th class="py-2 pr-3">Objetivo</th><th class="py-2 pr-3">Detalle</th><th class="py-2">IP</th></tr></thead>
          <tbody>${auditRows.join("") || '<tr><td colspan="6" class="py-6 text-center text-slate-500">Sin eventos de auditoría todavía.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  </div>
  <div id="resetPassModal" class="hidden fixed inset-0 z-50 items-center justify-center bg-black/75 p-4" onclick="if(event.target===this) closeResetModal()">
    <form id="resetPassForm" method="post" class="w-full max-w-sm rounded-xl border border-white/15 bg-[#0b111e] p-5 space-y-4">
      <div class="flex items-center justify-between border-b border-white/[0.08] pb-2.5">
        <h3 class="font-bold text-white text-sm">Recuperar / Cambiar Contraseña</h3>
        <button type="button" onclick="closeResetModal()" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
      </div>
      <p class="text-xs text-slate-400">Usuario: <strong id="resetPassEmail" class="text-white"></strong></p>
      <div class="flex gap-2">
        <input id="resetPassInput" type="text" name="new_password" required minlength="8" placeholder="Nueva contraseña (mín. 8)" class="flex-1 bg-[#060911] border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-white outline-none focus:border-sky-400" />
        <button type="button" onclick="genTempPass()" class="px-3 py-2 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-semibold text-sky-300 cursor-pointer">Generar</button>
      </div>
      <button type="submit" class="w-full py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-[#04100b] font-bold text-xs cursor-pointer">Guardar nueva contraseña</button>
    </form>
  </div>
  <div id="deleteUserModal" class="hidden fixed inset-0 z-50 items-center justify-center bg-black/75 p-4" onclick="if(event.target===this) closeDeleteModal()">
    <form id="deleteUserForm" method="post" class="w-full max-w-sm rounded-xl border border-rose-500/30 bg-[#0b111e] p-5 space-y-4">
      <div class="flex items-center justify-between border-b border-white/[0.08] pb-2.5">
        <h3 class="font-bold text-rose-300 text-sm">Confirmar Eliminación</h3>
        <button type="button" onclick="closeDeleteModal()" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
      </div>
      <p class="text-xs text-slate-300">¿Eliminar definitivamente a este usuario y todos sus datos?</p>
      <p class="text-xs font-mono text-white bg-[#060911] border border-white/10 rounded-lg px-3 py-2" id="deleteUserEmail"></p>
      <div class="flex gap-2 justify-end">
        <button type="button" onclick="closeDeleteModal()" class="px-3.5 py-2 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-semibold text-slate-200 cursor-pointer">Cancelar</button>
        <button type="submit" class="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs cursor-pointer">Eliminar definitivamente</button>
      </div>
    </form>
  </div>
  <script>
    function openResetModal(uid, email) {
      document.getElementById("resetPassForm").action = "/admin/users/" + uid + "/reset-password";
      document.getElementById("resetPassEmail").textContent = email;
      document.getElementById("resetPassInput").value = "";
      const m = document.getElementById("resetPassModal");
      m.classList.remove("hidden"); m.classList.add("flex");
    }
    function closeResetModal() {
      const m = document.getElementById("resetPassModal");
      m.classList.add("hidden"); m.classList.remove("flex");
    }
    function openDeleteModal(uid, email) {
      document.getElementById("deleteUserForm").action = "/admin/users/" + uid + "/delete";
      document.getElementById("deleteUserEmail").textContent = email;
      const m = document.getElementById("deleteUserModal");
      m.classList.remove("hidden"); m.classList.add("flex");
    }
    function closeDeleteModal() {
      const m = document.getElementById("deleteUserModal");
      m.classList.add("hidden"); m.classList.remove("flex");
    }
    function genTempPass() {
      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#";
      const buf = new Uint32Array(12);
      crypto.getRandomValues(buf);
      const out = Array.from(buf, n => chars[n % chars.length]).join("");
      document.getElementById("resetPassInput").value = out;
      navigator.clipboard?.writeText(out);
    }
    (function autoDismissAdminFlash() {
      const fb = document.getElementById("adminFlashBanner");
      if (fb) {
        try {
          const u = new URL(window.location.href);
          u.searchParams.delete("flash_ok");
          u.searchParams.delete("flash_err");
          window.history.replaceState({}, "", u.pathname + u.search);
        } catch {}
        setTimeout(() => { fb.style.opacity = "0"; setTimeout(() => fb.remove(), 320); }, 5000);
      }
    })();

    // ================= ADMIN FORENSIC TELEMETRY & AI EXPORT =================
    window._adminLang = "es";
    try {
      const savedL = (localStorage.getItem("kalshi_lang") || "").toLowerCase();
      if (savedL === "en" || savedL === "es") window._adminLang = savedL;
      else {
        const cm = document.cookie.match(/(?:^|;\s*)kalshi_lang=(en|es)\b/i);
        if (cm) window._adminLang = cm[1].toLowerCase();
      }
    } catch {}
    function _adminTr(es, en) {
      return window._adminLang === "en" ? en : es;
    }

    let _teleTimer = null;
    let _teleAutoOn = true;
    let _teleDebounce = null;
    let _teleExpandedIds = new Set();
    let _teleLastRows = [];
    let _teleLastPayload = null;

    function escTele(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function showTeleBanner(msg, isErr = false) {
      const b = document.getElementById("teleCopyBanner");
      if (!b) return;
      b.textContent = msg;
      b.className = isErr
        ? "rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200"
        : "rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200";
      b.classList.remove("hidden");
      setTimeout(() => b.classList.add("hidden"), 5500);
    }

    async function copyTextReliableAdmin(txt) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(txt);
          return true;
        } catch {}
      }
      const ta = document.createElement("textarea");
      ta.value = txt;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch {}
      document.body.removeChild(ta);
      return ok;
    }

    function fmtTeleLocalTime(iso) {
      const ms = Date.parse(iso || "");
      if (!Number.isFinite(ms)) return String(iso || "").slice(11, 19);
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, "0");
      return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
    }

    function copySingleEventAi(eventId) {
      return copyAiFeedbackReport("single_event", eventId);
    }

    function toggleTeleDetail(id) {
      if (_teleExpandedIds.has(id)) _teleExpandedIds.delete(id);
      else _teleExpandedIds.add(id);
      renderTeleTable(_teleLastRows);
    }

    function renderTeleTable(rows) {
      const tbody = document.getElementById("teleEventsTbody");
      if (!tbody) return;
      if (!Array.isArray(rows) || !rows.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="py-8 text-center text-slate-500">' + escTele(_adminTr("Sin eventos que coincidan con este filtro. Ejecuta cualquier acción en la web y aparecerá aquí al instante.", "No events match this filter. Perform any action on the web app and it will appear here instantly.")) + "</td></tr>";
        return;
      }
      const srcBadgeMap = {
        web_ui: "bg-purple-500/15 border-purple-500/35 text-purple-300",
        api_http: "bg-sky-500/15 border-sky-500/35 text-sky-300",
        kalshi_api: "bg-emerald-500/15 border-emerald-500/35 text-emerald-300",
        gemini_ai: "bg-amber-500/15 border-amber-500/35 text-amber-300",
        bot_engine: "bg-indigo-500/15 border-indigo-500/35 text-indigo-300",
      };
      tbody.innerHTML = rows.map((r) => {
        const isErr = !r.ok || r.level === "ERROR";
        const isWarn = r.level === "WARN";
        const stBadge = isErr
          ? '<span class="px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 font-mono text-[10px] font-bold text-rose-300">ERR' + (r.status_code ? " " + r.status_code : "") + "</span>"
          : isWarn
          ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 font-mono text-[10px] font-bold text-amber-300">WARN' + (r.status_code ? " " + r.status_code : "") + "</span>"
          : '<span class="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 font-mono text-[10px] font-bold text-emerald-300">OK' + (r.latency_ms != null ? " " + r.latency_ms + "ms" : "") + "</span>";
        const srcCls = srcBadgeMap[r.source] || "bg-white/10 border-white/20 text-slate-300";
        const expanded = _teleExpandedIds.has(r.id);
        const rowBg = isErr ? "bg-rose-500/[0.05] hover:bg-rose-500/[0.09]" : "hover:bg-white/[0.03]";
        const mainRow = '<tr class="border-b border-white/[0.05] cursor-pointer ' + rowBg + '" onclick="toggleTeleDetail(' + r.id + ')">' +
          '<td class="py-2 px-2.5 font-mono text-[11px] text-slate-400 whitespace-nowrap tabular-nums">#' + r.id + " · " + escTele(fmtTeleLocalTime(r.created_at)) + "</td>" +
          '<td class="py-2 pr-2 whitespace-nowrap"><span class="px-1.5 py-0.5 rounded border font-mono text-[10px] font-semibold ' + srcCls + '">' + escTele(r.source) + "</span></td>" +
          '<td class="py-2 pr-2 whitespace-nowrap">' + stBadge + "</td>" +
          '<td class="py-2 pr-2 font-mono text-[11px] text-white max-w-[200px] truncate" title="' + escTele(r.action + (r.target ? " · " + r.target : "")) + '">' + escTele(r.action) + (r.target ? ' <span class="text-sky-300">(' + escTele(r.target) + ")</span>" : "") + "</td>" +
          '<td class="py-2 pr-2 text-[11px] ' + (isErr ? "text-rose-200 font-medium" : "text-slate-300") + ' max-w-[280px] truncate" title="' + escTele(r.summary) + '">' + escTele(r.summary) + "</td>" +
          '<td class="py-2 pr-2.5 text-right whitespace-nowrap" onclick="event.stopPropagation()">' +
            '<button type="button" onclick="toggleTeleDetail(' + r.id + ')" class="px-2 py-1 rounded bg-white/[0.05] hover:bg-white/[0.12] border border-white/10 text-[10px] font-mono text-slate-200 cursor-pointer mr-1">' + (expanded ? _adminTr("Ocultar", "Hide") : _adminTr("Ver JSON", "View JSON")) + "</button>" +
            '<button type="button" onclick="copySingleEventAi(' + r.id + ')" class="px-2 py-1 rounded bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/35 text-[10px] font-bold text-sky-200 cursor-pointer">' + _adminTr("Copiar IA", "Copy AI") + "</button>" +
          "</td></tr>";

        if (!expanded) return mainRow;
        const fullJson = JSON.stringify({
          id: r.id,
          created_at: r.created_at,
          source: r.source,
          level: r.level,
          user: r.user_email,
          action: r.action,
          target: r.target,
          ok: r.ok,
          status_code: r.status_code,
          latency_ms: r.latency_ms,
          summary: r.summary,
          error_raw: r.error_raw || null,
          input: r.input ?? null,
          result: r.result ?? null,
          context: r.context ?? null,
        }, null, 2);
        return mainRow + '<tr class="border-b border-sky-500/30 bg-[#04070e]"><td colspan="6" class="p-3">' +
          '<div class="flex items-center justify-between mb-1.5"><span class="font-mono text-[10px] uppercase text-sky-300 font-bold">' + _adminTr("Panorama Completo del Evento #", "Full Event Panorama #") + r.id + " " + _adminTr("(Entrada · Respuesta · Error Crudo · Contexto Saldo/Bot)", "(Input · Response · Raw Error · Bot/Balance Context)") + "</span>" +
          '<button type="button" onclick="copySingleEventAi(' + r.id + ')" class="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-[11px] font-bold text-emerald-200 cursor-pointer">' + _adminTr("📋 Copiar Evento + Contexto alrededor para IA", "📋 Copy Event + Surrounding Context for AI") + "</button></div>" +
          '<pre class="text-[11px] font-mono text-slate-200 overflow-x-auto max-h-72 p-2.5 rounded bg-[#080d19] border border-white/10 whitespace-pre-wrap break-words">' + escTele(fullJson) + "</pre>" +
          "</td></tr>";
      }).join("");
    }

    function renderTelemetrySummaryCards(j) {
      if (!j) return;
      const st = j.stats || {};
      const sys = j.system || {};
      const acct = sys.admin_account_state || {};
      const balDet = acct.kalshi_balance_details || null;
      const gem = sys.gemini_health || {};

      document.getElementById("teleStatTotal").textContent = String(st.total ?? 0);
      const bs = st.by_source || {};
      document.getElementById("teleStatSources").textContent =
        "UI:" + (bs.web_ui?.total || 0) + " · API:" + (bs.api_http?.total || 0) + " · Kalshi:" + (bs.kalshi_api?.total || 0) + " · " + _adminTr("IA:", "AI:") + (bs.gemini_ai?.total || 0);
      document.getElementById("teleStatErrors").textContent = (st.errors ?? 0) + " err / " + (st.warnings ?? 0) + " warn";
      document.getElementById("teleStatLastErr").textContent = st.last_error
        ? "#" + st.last_error.id + " " + st.last_error.action + ": " + st.last_error.summary
        : ((st.demo_noise || 0) > 0
          ? _adminTr("Sin errores LIVE (", "No LIVE errors (") + st.demo_noise + _adminTr(" eventos DEMO silenciados)", " silenced DEMO events)")
          : _adminTr("Sin errores registrados", "No errors recorded"));

      const freeUsd = balDet?.balance_usd != null ? "$" + Number(balDet.balance_usd).toFixed(2) : (acct.balance_cached_usd != null ? "$" + Number(acct.balance_cached_usd).toFixed(2) : "--");
      const shardsArr = Array.isArray(balDet?.shards) ? balDet.shards.filter((s) => Number(s.balance_usd || 0) > 0.005) : [];
      const shardsTxt = shardsArr.length
        ? shardsArr.map((s) => "S#" + s.exchange_index + ":$" + Number(s.balance_usd).toFixed(2)).join(" · ")
        : (balDet?.portfolio_value_usd != null ? _adminTr("Portafolio $", "Portfolio $") + Number(balDet.portfolio_value_usd).toFixed(2) : _adminTr("Modo ", "Mode ") + String(acct.mode || "--").toUpperCase());
      const openCnt = Array.isArray(acct.open_positions) ? acct.open_positions.length : 0;
      document.getElementById("teleStatBalance").textContent = "Total: " + freeUsd;
      document.getElementById("teleStatPortfolio").textContent = shardsTxt + " · Pos:" + openCnt;

      document.getElementById("teleStatGemini").textContent = gem.api_key_configured ? (gem.primary_model || _adminTr("Activo", "Active")) : _adminTr("Sin API Key", "No API Key");
      const cdKeys = Object.entries(gem.cooldowns_remaining_sec || {});
      document.getElementById("teleStatCooldowns").textContent = cdKeys.length
        ? "Cooldown: " + cdKeys.map(([m, s]) => m + " (" + s + "s)").join(", ")
        : _adminTr("Modelos listos (0 bloqueos)", "Models ready (0 cooldowns)");

      renderGeminiQuotaAdmin(gem);
    }

    async function loadTelemetryEvents() {
      try {
        const lvl = document.getElementById("teleFilterLevel")?.value || "ALL";
        const src = document.getElementById("teleFilterSource")?.value || "all";
        const q = document.getElementById("teleFilterSearch")?.value || "";
        const qs = new URLSearchParams({ level: lvl, source: src, q, limit: "150" }).toString();
        const r = await fetch("/api/admin/telemetry?" + qs);
        const j = await r.json();
        if (!j.ok) return;
        _teleLastPayload = j;
        _teleLastRows = j.events || [];
        renderTeleTable(_teleLastRows);
        renderTelemetrySummaryCards(j);
      } catch {}
    }

    let _gemInputsHydrated = false;
    function renderGeminiQuotaAdmin(gem) {
      const q = (gem && gem.quota) || {};
      const st = q.status || (gem && gem.api_key_configured ? "ok" : "no_key");
      const dot = document.getElementById("gemQuotaDot");
      const badge = document.getElementById("gemQuotaBadge");
      const alertBar = document.getElementById("gemQuotaAlertBanner");

      const statusTextEnMap = {
        exhausted: "QUOTA EXHAUSTED (429)",
        rpm_cooldown: "RPM COOLDOWN",
        no_key: "NO API KEY",
        ok: "ACTIVE",
      };
      const statusLabel = window._adminLang === "en"
        ? (statusTextEnMap[st] || q.status_label_es || "ACTIVE")
        : (q.status_label_es || "ACTIVA");

      if (dot && badge) {
        if (st === "exhausted") {
          dot.className = "h-2.5 w-2.5 rounded-full bg-rose-400 animate-ping";
          badge.className = "px-2.5 py-0.5 rounded-full border border-rose-500/50 bg-rose-500/20 text-[10px] font-mono font-bold text-rose-200";
        } else if (st === "rpm_cooldown") {
          dot.className = "h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse";
          badge.className = "px-2.5 py-0.5 rounded-full border border-amber-500/50 bg-amber-500/20 text-[10px] font-mono font-bold text-amber-200";
        } else if (st === "no_key") {
          dot.className = "h-2.5 w-2.5 rounded-full bg-slate-500";
          badge.className = "px-2.5 py-0.5 rounded-full border border-white/20 bg-white/10 text-[10px] font-mono font-bold text-slate-300";
        } else {
          dot.className = "h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse";
          badge.className = "px-2.5 py-0.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 text-[10px] font-mono font-bold text-emerald-300";
        }
        badge.textContent = statusLabel;
      }

      if (alertBar) {
        if (q.exhausted) {
          alertBar.textContent = _adminTr(
            "🚨 ATENCIÓN ADMIN: La cuota de Gemini IA está agotada (" + statusLabel + "). " + (q.last_429_message || "Revisa tu límite en https://ai.studio/spend.") + " El bot continúa protegiendo y operando con su motor cuantitativo +EV.",
            "🚨 ADMIN ALERT: Gemini AI quota is exhausted (" + statusLabel + "). " + (q.last_429_message || "Check your cap at https://ai.studio/spend.") + " The bot continues protecting and trading safely with its +EV quantitative engine."
          );
          alertBar.classList.remove("hidden");
        } else {
          alertBar.classList.add("hidden");
        }
      }

      const rpmNow = Number(q.requests_last_minute || 0);
      const rpmLim = Number(q.rpm_limit || 15);
      const rpmPct = Math.min(100, Number(q.rpm_used_pct || 0));
      document.getElementById("gemRpmPct").textContent = rpmPct + _adminTr("% usado", "% used");
      document.getElementById("gemRpmVal").textContent = rpmNow + " / " + rpmLim + " req/min";
      const rpmBar = document.getElementById("gemRpmBar");
      if (rpmBar) {
        rpmBar.style.width = rpmPct + "%";
        rpmBar.className = "h-full transition-all duration-300 " + (rpmPct >= 90 ? "bg-rose-400" : rpmPct >= 65 ? "bg-amber-400" : "bg-sky-400");
      }
      document.getElementById("gemCacheStat").textContent =
        _adminTr("Ahorro caché hoy: ", "Cache savings today: ") + Number(q.cache_hits_today || 0) + _adminTr(" llamadas ahorradas", " calls saved");

      const remDaily = Number(q.remaining_daily_requests ?? 1500);
      const remDailyPct = Number(q.remaining_daily_pct ?? 100);
      document.getElementById("gemDailyRemPct").textContent = remDailyPct + _adminTr("% libre", "% free");
      document.getElementById("gemDailyVal").textContent = remDaily.toLocaleString() + _adminTr(" req libres", " req free");
      const dBar = document.getElementById("gemDailyBar");
      if (dBar) {
        dBar.style.width = remDailyPct + "%";
        dBar.className = "h-full transition-all duration-300 " + (remDailyPct <= 10 ? "bg-rose-400" : remDailyPct <= 30 ? "bg-amber-400" : "bg-emerald-400");
      }
      document.getElementById("gemDailySub").textContent =
        _adminTr("Usadas hoy: ", "Used today: ") + Number(q.requests_today || 0) + " / " + Number(q.daily_req_limit || 1500) + _adminTr(" · Mes: ", " · Month: ") + Number(q.requests_month || 0);

      const remBud = Number(q.remaining_budget_usd ?? 20);
      const remBudPct = Number(q.remaining_budget_pct ?? 100);
      const usedBud = Number(q.estimated_cost_month_usd || 0);
      const totBud = Number(q.monthly_budget_usd || 20);
      document.getElementById("gemBudgetRemPct").textContent = remBudPct + _adminTr("% libre", "% free");
      document.getElementById("gemBudgetVal").textContent = "$" + remBud.toFixed(2) + " / $" + totBud.toFixed(2);
      const bBar = document.getElementById("gemBudgetBar");
      if (bBar) {
        bBar.style.width = remBudPct + "%";
        bBar.className = "h-full transition-all duration-300 " + (remBudPct <= 10 ? "bg-rose-400" : remBudPct <= 25 ? "bg-amber-400" : "bg-emerald-400");
      }
      const tokTodayK = (Number(q.tokens_today || 0) / 1000).toFixed(1);
      const tokMonthK = (Number(q.tokens_month || 0) / 1000).toFixed(1);
      document.getElementById("gemTokensSub").textContent =
        _adminTr("Gasto mes: ~$","Month spend: ~$") + usedBud.toFixed(3) + " · Tok: " + tokTodayK + _adminTr("k hoy / ", "k today / ") + tokMonthK + _adminTr("k mes", "k mo");

      document.getElementById("gemModelPair").textContent =
        (gem.primary_model || "--") + " → " + (gem.fallback_model || "--");
      document.getElementById("gemLast429").textContent = q.last_429_at
        ? _adminTr("Último 429: ", "Last 429: ") + fmtTeleLocalTime(q.last_429_at) + " · " + (q.last_429_message || "")
        : _adminTr("Último 429: Ninguno registrado", "Last 429: None recorded");
      document.getElementById("gemLastAlert").textContent = q.last_admin_alert_at
        ? _adminTr("Última alerta enviada: ", "Last alert sent: ") + fmtTeleLocalTime(q.last_admin_alert_at)
        : _adminTr("Auto-alerta Admin: Lista (ntfy + Web Push)", "Auto Admin Alert: Ready (ntfy + Web Push)");

      if (!_gemInputsHydrated && q.rpm_limit) {
        _gemInputsHydrated = true;
        const iRpm = document.getElementById("inpGemRpmLimit");
        const iDay = document.getElementById("inpGemDailyLimit");
        const iBud = document.getElementById("inpGemBudgetUsd");
        if (iRpm) iRpm.value = String(q.rpm_limit);
        if (iDay) iDay.value = String(q.daily_req_limit);
        if (iBud) iBud.value = String(q.monthly_budget_usd);
      }
    }

    async function probeGeminiQuotaAdmin() {
      try {
        showTeleBanner(_adminTr("Verificando cuota de Gemini IA en tiempo real...", "Probing live Gemini AI quota..."));
        const r = await fetch("/api/admin/gemini/probe", { method: "POST" });
        const j = await r.json();
        showTeleBanner((j.ok ? "✓ " : "⚠️ ") + (j.message_es || j.error || _adminTr("Resultado recibido", "Result received")), !j.ok);
        loadTelemetryEvents();
      } catch {
        showTeleBanner(_adminTr("Error de red verificando cuota Gemini.", "Network error probing Gemini quota."), true);
      }
    }

    async function saveGeminiQuotaLimitsAdmin() {
      try {
        const rpm_limit = String(document.getElementById("inpGemRpmLimit")?.value ?? "").trim();
        const daily_req_limit = String(document.getElementById("inpGemDailyLimit")?.value ?? "").trim();
        const monthly_budget_usd = String(document.getElementById("inpGemBudgetUsd")?.value ?? "").trim();
        const r = await fetch("/api/admin/gemini/limits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rpm_limit, daily_req_limit, monthly_budget_usd }),
        });
        const j = await r.json();
        if (j.ok) {
          showTeleBanner(_adminTr("✓ Topes de cuota Gemini actualizados (alerta automática activa al agotarse).", "✓ Gemini quota caps updated (auto-alert active on exhaustion)."));
          loadTelemetryEvents();
        } else {
          showTeleBanner(j.error || _adminTr("No se pudieron guardar los topes.", "Could not save quota caps."), true);
        }
      } catch {
        showTeleBanner(_adminTr("Error de red guardando topes de cuota.", "Network error saving quota caps."), true);
      }
    }

    async function testGeminiQuotaAlertAdmin() {
      try {
        showTeleBanner(_adminTr("Enviando notificación de prueba de cuota agotada al Admin (ntfy + Web Push)...", "Sending test quota-exhausted push alert to Admin (ntfy + Web Push)..."));
        const r = await fetch("/api/admin/gemini/test-alert", { method: "POST" });
        const j = await r.json();
        if (j.ok) {
          showTeleBanner("✓ " + j.message);
          loadTelemetryEvents();
        } else {
          showTeleBanner(j.error || _adminTr("No se pudo disparar la alerta.", "Could not dispatch test alert."), true);
        }
      } catch {
        showTeleBanner(_adminTr("Error de red disparando alerta de prueba.", "Network error sending test alert."), true);
      }
    }

    function debouncedLoadTelemetry() {
      if (_teleDebounce) clearTimeout(_teleDebounce);
      _teleDebounce = setTimeout(loadTelemetryEvents, 220);
    }

    function updateTeleAutoRefreshBtnText() {
      const btn = document.getElementById("btnTeleAutoRefresh");
      if (btn) {
        btn.textContent = _teleAutoOn ? _adminTr("En Vivo: ON", "Live: ON") : _adminTr("En Vivo: PAUSA", "Live: PAUSED");
        btn.className = _teleAutoOn
          ? "px-2.5 py-2 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-xs font-mono cursor-pointer"
          : "px-2.5 py-2 rounded-lg bg-white/[0.05] border border-white/15 text-slate-400 text-xs font-mono cursor-pointer";
      }
    }

    function toggleTeleAutoRefresh() {
      _teleAutoOn = !_teleAutoOn;
      updateTeleAutoRefreshBtnText();
    }

    window._refreshAdminDynamicLang = function() {
      updateTeleAutoRefreshBtnText();
      if (_teleLastRows.length || _teleLastPayload) {
        renderTeleTable(_teleLastRows);
        renderTelemetrySummaryCards(_teleLastPayload);
      }
    };

    async function copyAiFeedbackReport(mode = "latest_error", eventId = null) {
      try {
        const params = new URLSearchParams({ mode });
        if (eventId) params.set("event_id", String(eventId));
        const r = await fetch("/api/admin/telemetry/ai-bundle?" + params.toString());
        const j = await r.json();
        if (!j.ok || !j.markdown) {
          showTeleBanner(j.error || _adminTr("No se pudo generar el reporte para IA.", "Could not generate AI feedback report."), true);
          return;
        }
        const ok = await copyTextReliableAdmin(j.markdown);
        if (ok) {
          showTeleBanner(_adminTr("✓ Reporte Forense IA copiado al portapapeles (" + j.included_count + " eventos + snapshot de saldo/APIs). Pégalo directo en el chat con la IA.", "✓ Forensic AI Report copied to clipboard (" + j.included_count + " events + balance/API snapshot). Paste it directly into the AI chat."));
        } else {
          showTeleBanner(_adminTr("No se pudo acceder al portapapeles del navegador; usa el botón JSON.", "Could not access browser clipboard; use the JSON button."), true);
        }
      } catch {
        showTeleBanner(_adminTr("Error de red generando reporte para IA.", "Network error generating AI report."), true);
      }
    }

    async function rebalanceKalshiShardsAdmin() {
      try {
        showTeleBanner(_adminTr("Equilibrando saldo entre Shards #0 (Macro) y #2 (Cripto) en Kalshi V2...", "Rebalancing funds between Shard #0 (Macro) and Shard #2 (Crypto) on Kalshi V2..."));
        const r = await fetch("/api/admin/kalshi/rebalance-shards", { method: "POST" });
        const j = await r.json();
        if (j.ok) {
          showTeleBanner("✓ " + j.message);
          loadTelemetryEvents();
        } else {
          showTeleBanner(j.error || _adminTr("No se pudo transferir entre shards.", "Could not transfer between shards."), true);
          loadTelemetryEvents();
        }
      } catch {
        showTeleBanner(_adminTr("Error de red equilibrando shards.", "Network error rebalancing shards."), true);
      }
    }

    async function triggerGlobalAdminKillSwitch(btn) {
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        const orig = btn.textContent;
        btn.dataset.origLabel = orig;
        btn.textContent = _adminTr("¿CONFIRMAR KILL GLOBAL?", "CONFIRM GLOBAL KILL?");
        btn.className = "px-3.5 py-2 sm:py-1.5 rounded-lg bg-rose-600 text-white text-xs font-extrabold cursor-pointer";
        showTeleBanner(_adminTr("⚠️ Pulsa de nuevo en 5s para detener TODOS los bots y cancelar sus órdenes resting.", "⚠️ Click again within 5s to stop ALL user bots and cancel resting orders."), true);
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = btn.dataset.origLabel || orig;
            btn.className = "px-3.5 py-2 sm:py-1.5 rounded-lg bg-rose-600/20 hover:bg-rose-600/35 border border-rose-500/45 text-xs font-extrabold text-rose-200 cursor-pointer";
          }
        }, 5000);
        return;
      }
      if (btn) {
        btn.dataset.armed = "0";
        btn.disabled = true;
      }
      try {
        const r = await fetch("/api/admin/kill-all", { method: "POST" });
        const j = await r.json();
        showTeleBanner(j.ok ? "🚨 " + j.message : (j.error || "Error en Kill Switch Global"), !j.ok);
        if (j.ok) setTimeout(() => window.location.reload(), 900);
      } catch {
        showTeleBanner(_adminTr("Error de red ejecutando Kill Switch Global.", "Network error executing Global Kill Switch."), true);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function clearTelemetryNow() {
      try {
        const r = await fetch("/api/admin/telemetry/clear", { method: "POST" });
        const j = await r.json();
        if (j.ok) {
          _teleExpandedIds.clear();
          showTeleBanner(_adminTr("Bitácora forense limpiada (" + (j.removed || 0) + " eventos eliminados).", "Forensic log cleared (" + (j.removed || 0) + " events removed)."));
          loadTelemetryEvents();
        }
      } catch {}
    }

    updateTeleAutoRefreshBtnText();
    loadTelemetryEvents();
    _teleTimer = setInterval(() => {
      if (_teleAutoOn && !document.hidden && _teleExpandedIds.size === 0) {
        loadTelemetryEvents();
      }
    }, 4000);
  </script>
  ${ADMIN_I18N_SCRIPT}
</body></html>`;
  res.status(200).send(html);
});

app.post("/admin/users/create", (req, res) => {
  const admin = requireAdmin(req);
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const plan = String(req.body?.plan || "monthly");
  const days = plan === "annual" ? 365 : plan === "trial" ? 7 : 30;
  const created = createUser(email, password, "user", plan, days);
  if (created) {
    recordAudit(admin.id, admin.email, "ADMIN_CREATE_USER", email, `Plan: ${plan} (${days}d)`, clientIp(req));
    res.redirect(303, "/admin?flash_ok=Usuario+creado+correctamente");
  } else {
    res.redirect(303, "/admin?flash_err=No+se+pudo+crear+(email+duplicado+o+clave+corta)");
  }
});

app.post("/admin/users/:uid/extend", (req, res) => {
  const admin = requireAdmin(req);
  const uidParsed = parseStrictInt(req.params.uid, { min: 1, max: 1_000_000_000, label: "ID de usuario" });
  const daysParsed = parseStrictInt(req.body?.days ?? 30, { min: 1, max: 3650, label: "Días de extensión" });
  if (!uidParsed.ok || !daysParsed.ok) {
    res.redirect(303, "/admin?flash_err=Par%C3%A1metros+de+extensi%C3%B3n+inv%C3%A1lidos");
    return;
  }
  const uid = uidParsed.value;
  const days = daysParsed.value;
  const rawPlan = String(req.body?.plan || "monthly").trim();
  const plan = ["monthly", "annual", "trial", "lifetime", "pending"].includes(rawPlan) ? rawPlan : "monthly";
  const u = getUserById(uid);
  if (!u) {
    res.redirect(303, "/admin?flash_err=Usuario+no+encontrado");
    return;
  }
  extendUserSubscription(uid, plan, days);
  recordAudit(admin.id, admin.email, "ADMIN_EXTEND_SUB", u.email, `+${days}d (${plan})`, clientIp(req));
  res.redirect(303, "/admin?flash_ok=Suscripci%C3%B3n+actualizada");
});

app.post("/api/admin/kill-all", async (req, res) => {
  const admin = requireAdmin(req);
  const summary = await botManager.killAllBots(`🚨 Kill Switch Global ejecutado por Super Admin (${admin.email}).`);
  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_GLOBAL_KILL_SWITCH",
    "ALL_USERS",
    `Bots detenidos=${summary.stopped_users.length} (${summary.stopped_users.join(",") || "ninguno"})`,
    clientIp(req)
  );
  res.json({
    ok: true,
    ...summary,
    message: `Kill Switch Global completado: ${summary.stopped_users.length} bot(s) detenido(s) y órdenes resting canceladas.`,
  });
});

app.post("/admin/users/:uid/toggle", (req, res) => {
  const admin = requireAdmin(req);
  const uidParsed = parseStrictInt(req.params.uid, { min: 1, max: 1_000_000_000 });
  if (!uidParsed.ok) {
    res.redirect(303, "/admin?flash_err=ID+de+usuario+inv%C3%A1lido");
    return;
  }
  const uid = uidParsed.value;
  const u = getUserById(uid);
  if (u && u.role !== "admin") {
    const newState = !Boolean(u.is_active);
    setUserActive(uid, newState);
    if (!newState) botManager.getBot(uid).stop("Cuenta suspendida por administrador.");
    recordAudit(admin.id, admin.email, newState ? "ADMIN_ACTIVATE" : "ADMIN_SUSPEND", u.email, "", clientIp(req));
  }
  res.redirect(303, "/admin?flash_ok=Estado+de+cuenta+actualizado");
});

app.post("/admin/users/:uid/stop-bot", (req, res) => {
  const admin = requireAdmin(req);
  const uidParsed = parseStrictInt(req.params.uid, { min: 1, max: 1_000_000_000 });
  if (!uidParsed.ok) {
    res.redirect(303, "/admin?flash_err=ID+de+usuario+inv%C3%A1lido");
    return;
  }
  const uid = uidParsed.value;
  const u = getUserById(uid);
  botManager.getBot(uid).stop("Detenido por administrador.");
  recordAudit(admin.id, admin.email, "ADMIN_STOP_BOT", u ? u.email : `#${uid}`, "", clientIp(req));
  res.redirect(303, "/admin?flash_ok=Bot+detenido");
});

app.post("/admin/users/:uid/reset-password", (req, res) => {
  const admin = requireAdmin(req);
  const uidParsed = parseStrictInt(req.params.uid, { min: 1, max: 1_000_000_000 });
  const newPassword = String(req.body?.new_password || "");
  const u = uidParsed.ok ? getUserById(uidParsed.value) : null;
  if (!u || !uidParsed.ok) {
    res.redirect(303, "/admin?flash_err=Usuario+no+encontrado");
    return;
  }
  if (resetUserPassword(uidParsed.value, newPassword)) {
    recordAudit(admin.id, admin.email, "ADMIN_RESET_PASSWORD", u.email, "Contraseña restablecida por admin", clientIp(req));
    res.redirect(303, "/admin?flash_ok=Contrase%C3%B1a+actualizada+correctamente");
  } else {
    res.redirect(303, "/admin?flash_err=La+contrase%C3%B1a+debe+tener+m%C3%ADnimo+8+caracteres");
  }
});

app.post("/admin/users/:uid/delete", (req, res) => {
  const admin = requireAdmin(req);
  const uidParsed = parseStrictInt(req.params.uid, { min: 1, max: 1_000_000_000 });
  const u = uidParsed.ok ? getUserById(uidParsed.value) : null;
  if (!u || !uidParsed.ok || u.role === "admin") {
    res.redirect(303, "/admin?flash_err=No+se+puede+eliminar+esta+cuenta");
    return;
  }
  const uid = uidParsed.value;
  botManager.getBot(uid).stop("Cuenta eliminada por administrador.");
  if (deleteUserCompletely(uid)) {
    recordAudit(admin.id, admin.email, "ADMIN_DELETE_USER", u.email, `ID #${uid} y datos eliminados`, clientIp(req));
    res.redirect(303, "/admin?flash_ok=Usuario+eliminado+definitivamente");
  } else {
    res.redirect(303, "/admin?flash_err=No+se+pudo+eliminar+el+usuario");
  }
});

function toCsvCell(val: any): string {
  let s = String(val ?? "");
  // Neutralize spreadsheet formula triggers on non-numeric text values
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(?:\.\d+)?$/.test(s)) {
    s = "'" + s;
  }
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

app.get("/admin/audit/export.csv", (req, res) => {
  requireAdmin(req);
  const q = String(req.query.q || "").trim();
  const rows = getAuditLogs(2000, q);
  const cols = ["id", "created_at", "actor_id", "actor_email", "action", "target", "details", "ip_address"];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => toCsvCell((r as any)[c])).join(","));
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="kalshi_audit_logs.csv"');
  res.status(200).send(lines.join("\n"));
});

// ================= MODULAR ADMIN TELEMETRY & LOCAL ML ROUTES =================
app.use(
  createTelemetryRouter({
    verifySession,
    requireAdmin,
    clientIp,
    getAppVersion,
    buildUserTelemetryContextSnapshot,
    buildAdminLiveSystemSnapshot,
    clientTelemetryRateMap: CLIENT_TELEMETRY_RATE,
    setBoundedServerMap,
  })
);

app.use(
  createMlRouter({
    getCurrentUser,
    requireAdmin,
    clientIp,
    hasApiKeys,
  })
);

app.use(
  createSecurityRouter({
    getCurrentUser,
    clientIp,
  })
);

app.use(
  createTradingRouter({
    getCurrentUser,
    requireAdmin,
    clientIp,
    hasApiKeys,
    sanitizeConfigForClient,
    clearCopilotCache: (uid: number) => COPILOT_CACHE.delete(uid),
    validSeriesSet: VALID_15M_SERIES_SET,
  })
);

app.use(
  createCoinbaseRouter({
    getCurrentUser,
    requireAdmin,
    clientIp,
  })
);

app.get("/api/admin/gemini/quota", (req, res) => {
  requireAdmin(req);
  res.json({
    ok: true,
    health: getAiModelHealthSnapshot(),
    quota: getGeminiQuotaSnapshot(),
  });
});

app.post("/api/admin/gemini/probe", async (req, res) => {
  const admin = requireAdmin(req);
  const probe = await probeGeminiQuotaLive();
  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_GEMINI_PROBE",
    probe.model_used || "gemini",
    probe.message_es,
    clientIp(req)
  );
  res.status(probe.ok ? 200 : 429).json(probe);
});

app.post("/api/admin/gemini/limits", (req, res) => {
  const admin = requireAdmin(req);
  let rpmVal: number | undefined;
  let dailyVal: number | undefined;
  let budgetVal: number | undefined;
  if (req.body?.rpm_limit !== undefined && String(req.body.rpm_limit).trim() !== "") {
    const p = parseStrictInt(req.body.rpm_limit, { min: 1, max: 5000, label: "Tope RPM" });
    if (!p.ok) {
      res.status(400).json({ ok: false, error: p.error });
      return;
    }
    rpmVal = p.value;
  }
  if (req.body?.daily_req_limit !== undefined && String(req.body.daily_req_limit).trim() !== "") {
    const p = parseStrictInt(req.body.daily_req_limit, { min: 10, max: 1_000_000, label: "Cuota diaria" });
    if (!p.ok) {
      res.status(400).json({ ok: false, error: p.error });
      return;
    }
    dailyVal = p.value;
  }
  if (req.body?.monthly_budget_usd !== undefined && String(req.body.monthly_budget_usd).trim() !== "") {
    const p = parseStrictFloat(req.body.monthly_budget_usd, { min: 0.5, max: 100_000, decimals: 2, label: "Presupuesto mensual USD" });
    if (!p.ok) {
      res.status(400).json({ ok: false, error: p.error });
      return;
    }
    budgetVal = p.value;
  }
  const quota = updateGeminiQuotaLimits({
    rpm_limit: rpmVal,
    daily_req_limit: dailyVal,
    monthly_budget_usd: budgetVal,
  });
  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_GEMINI_LIMITS",
    "quota",
    `RPM=${quota.rpm_limit}, RPD=${quota.daily_req_limit}, Mes=$${quota.monthly_budget_usd}`,
    clientIp(req)
  );
  res.json({ ok: true, quota });
});

app.post("/api/admin/gemini/test-alert", async (req, res) => {
  const admin = requireAdmin(req);
  const q = getGeminiQuotaSnapshot();
  const dispatched = await notifyAdminsCriticalAlert({
    title: "🔔 PRUEBA: Alerta Cuota Gemini IA — Kalshi Quant Pro",
    body: [
      `Esta es una prueba manual desde el Panel Super Admin.`,
      `Estado actual Gemini: ${q.status_label_es}`,
      `Peticiones hoy: ${q.requests_today} / ${q.daily_req_limit} (${q.remaining_daily_pct}% libre)`,
      `Presupuesto mes: $${q.remaining_budget_usd.toFixed(2)} disponibles de $${q.monthly_budget_usd.toFixed(2)} USD`,
      `Cuando la cuota real se agote (HTTP 429 / tope mensual), recibirás esta alerta automáticamente.`,
    ].join("\n"),
    shortBody: `Prueba OK · Cuota hoy ${q.remaining_daily_pct}% libre · Recibirás alerta automática al agotarse.`,
    tags: "bell,white_check_mark",
    priority: "4",
    url: "/admin",
  });
  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_GEMINI_TEST_ALERT",
    "ntfy+webpush",
    `ntfy=${dispatched.ntfy_sent}, webpush=${dispatched.web_push_sent}`,
    clientIp(req)
  );
  const channels: string[] = [];
  if (dispatched.ntfy_sent > 0) channels.push(`ntfy (${dispatched.topics.join(", ")})`);
  if (dispatched.web_push_sent > 0) channels.push(`Web Push (${dispatched.web_push_sent} disp.)`);
  res.json({
    ok: true,
    dispatched,
    message:
      channels.length > 0
        ? `Alerta enviada al Admin vía ${channels.join(" + ")}.`
        : `Alerta registrada en bitácora Admin (configura tu canal ntfy en Ajustes o activa Alertas ON en el navegador para recibirla en tu celular).`,
  });
});

// ================= DASHBOARD & APIs =================

app.get("/", (req, res) => {
  const uid = verifySession(req.cookies?.kalshi_session);
  const user = uid ? getUserById(uid) : null;
  if (!user || !Number(user.is_active || 0)) {
    res.redirect(303, "/login");
    return;
  }
  const b = botManager.getBot(user.id);
  const cfg = getConfig(user.id);
  const credsSummary = sanitizeCredentialsSummaryForClient(getCredentialsSummary(cfg));
  res.render("index.html", {
    app_version: getAppVersion(),
    asset_v: getAssetVersion(),
    user,
    sub_active: isSubscriptionActive(user),
    sub_days_left: subscriptionDaysLeft(user),
    cfg: sanitizeConfigForClient(cfg),
    creds_summary: credsSummary,
    creds_summary_json: JSON.stringify(credsSummary),
    running: b.running,
    balance: b.lastBalance,
    market_info: b.lastMarketInfo,
    analysis: b.lastAnalysis,
    today_spend: getTodaySpend(cfg.mode, user.id),
    trades: getRecentTrades(60, user.id, cfg.mode),
    logs: getRecentLogs(120, user.id),
    open_positions: Object.entries(b.openPositions),
    allow_live: process.env.ALLOW_LIVE_TRADING === "1",
    plan_monthly_price: (process.env.PLAN_MONTHLY_PRICE || "29").trim(),
    plan_annual_price: (process.env.PLAN_ANNUAL_PRICE || "290").trim(),
    zelle_info: (process.env.ZELLE_INFO || "").trim(),
    zelle_name: (process.env.ZELLE_NAME || "").trim(),
    cashapp_tag: (process.env.CASHAPP_TAG || "").trim().replace(/^\$/, ""),
    pay_whatsapp_url: (process.env.WHATSAPP_PAY_URL || "").trim(),
    presets_cfg: PRESETS_CFG,
    presets_json: STATIC_PRESETS_JSON,
    active_presets_cfg: ACTIVE_PRESETS_CFG,
    active_presets_json: STATIC_ACTIVE_PRESETS_JSON,
    strategy_sl_bounds_json: STATIC_STRATEGY_SL_BOUNDS_JSON,
    admin_personal_preset: user.role === "admin" ? ADMIN_PERSONAL_CONFIG_PRESET : null,
    market_profiles_cfg: MARKET_SPECIALIZED_PROFILES,
    market_profiles_json: STATIC_MARKET_PROFILES_JSON,
    capital_tiers: CAPITAL_TIERS,
    capital_tiers_json: STATIC_CAPITAL_TIERS_JSON,
    active_capital_tier: detectActiveCapitalTier(cfg),
    active_preset_key: detectActivePresetKey(cfg) || "",
    active_profile_label: (() => {
      const k = detectActivePresetKey(cfg);
      if (k && PRESETS_CFG[k]) return PRESETS_CFG[k].short_label || PRESETS_CFG[k].label;
      if (cfg.strategy_mode === "copilot_endgame" || Number(cfg.copilot_endgame_only || 0) === 1) return "Copiloto + 1:30";
      if (cfg.strategy_mode === "copilot_manual") return "Copiloto Manual";
      return cfg.strategy_mode || "Personalizado";
    })(),
    hard_max_order_usd: HARD_MAX_ORDER_USD,
    hard_max_contracts: HARD_MAX_CONTRACTS_PER_ORDER,
    kalshi_15m_catalog: KALSHI_15M_CATALOG,
    kalshi_15m_catalog_json: STATIC_KALSHI_15M_CATALOG_JSON,
    enabled_series_json: JSON.stringify(normalizeEnabledSeries(cfg.enabled_series, cfg.series_ticker)),
    blocked_hours_by_series_json: JSON.stringify(cfg.blocked_hours_by_series || {}),
    custom_presets: listCustomPresets(user.id),
    custom_presets_json: JSON.stringify(listCustomPresets(user.id)),
    totp_enabled: getUserTotpState(user.id).enabled,
    ...(() => {
      const s2Keys: Array<keyof BotConfig> = [
        "sprint2_calibrator_enabled",
        "sprint2_phase_a_maker_enabled",
        "sprint2_phase_d_twap_enabled",
        "sprint2_markout_logging_enabled",
        "sprint2_silence_demo_503_in_live",
        "sprint2_strict_price_floor_enabled",
        "sprint2_eth_stricter_filter_enabled",
        "sprint2_isolate_gemini_exits_enabled",
        "sprint2_staged_exit_enabled",
      ];
      const onCount = s2Keys.reduce((acc, k) => acc + (Number(cfg[k] ?? 0) === 1 ? 1 : 0), 0);
      return { sprint2_on_count: onCount, sprint2_off_count: s2Keys.length - onCount };
    })(),
  });
});

app.get("/api/presets", (req, res) => {
  getCurrentUser(req);
  res.json({
    ok: true,
    keys: PRESET_KEYS,
    active_keys: ACTIVE_PRESET_KEYS,
    presets: PRESETS_CFG,
    active_presets: ACTIVE_PRESETS_CFG,
    sl_bounds: STRATEGY_SL_BOUNDS,
    market_profiles: MARKET_SPECIALIZED_PROFILES,
    capital_tiers: CAPITAL_TIERS,
    capital_tier_keys: CAPITAL_TIER_KEYS,
  });
});

app.post("/api/presets/apply-market", (req, res) => {
  const user = getCurrentUser(req);
  const seriesKey = String(req.body?.series_ticker || "").trim().toUpperCase();
  const spec = MARKET_SPECIALIZED_PROFILES[seriesKey];
  if (!spec) {
    res.status(400).json({ ok: false, error: `Perfil por mercado no encontrado: ${seriesKey}` });
    return;
  }
  const patch: Partial<BotConfig> = {
    series_ticker: spec.series_ticker,
    strategy_mode: spec.strategy_mode,
    prob_model: spec.prob_model,
    min_edge_cents: spec.min_edge_cents,
    max_spread_cents: spec.max_spread_cents,
    min_price_cents: spec.min_price_cents,
    max_price_cents: spec.max_price_cents,
    min_minutes_left: spec.min_minutes_left,
    max_minutes_left: spec.max_minutes_left,
    tp_cents: spec.tp_cents,
    sl_cents: spec.sl_cents,
    min_atr_pct: spec.min_atr_pct,
    max_atr_pct: spec.max_atr_pct,
    max_trades_per_market: spec.max_trades_per_market,
    max_daily_trades_per_series: spec.max_daily_trades_per_series,
    dynamic_trades_by_volatility: 1,
    reentry_cooldown_sec: spec.reentry_cooldown_sec,
    maker_entry: spec.maker_entry,
    kelly_fraction: spec.kelly_fraction,
    trade_start_hour: spec.trade_start_hour,
    trade_end_hour: spec.trade_end_hour,
  };
  saveConfig(patch, user.id);
  COPILOT_CACHE.delete(user.id);
  const b = botManager.getBot(user.id);
  b.lastAnalysis = null;
  b.lastMarketData = {};
  b.activeMarketCache = null;
  logEvent(
    "INFO",
    `Perfil específico por mercado activado: ${spec.label_es} (${spec.series_ticker} · ${spec.prob_model} · Edge +${spec.min_edge_cents}¢ · TP +${spec.tp_cents}¢/SL -${spec.sl_cents}¢ · 1–${spec.max_trades_per_market} tratos/ventana · Tope ${spec.max_daily_trades_per_series}/día).`,
    user.id
  );
  recordAudit(
    user.id,
    user.email,
    "MARKET_PRESET_APPLY",
    spec.series_ticker,
    `${spec.label_es} (WR ${spec.backtest_48h.win_rate_pct}% · EV +$${spec.backtest_48h.ev_per_trade_usd}/trade)`,
    clientIp(req)
  );
  const updatedMarketCfg = getConfig(user.id);
  res.json({
    ok: true,
    series_ticker: spec.series_ticker,
    label_es: spec.label_es,
    label_en: spec.label_en,
    status: spec.status,
    active_preset_key: detectActivePresetKey(updatedMarketCfg),
    config: sanitizeConfigForClient(updatedMarketCfg),
  });
});

app.post("/api/capital-tiers/apply", (req, res) => {
  const user = getCurrentUser(req);
  const tierKey = String(req.body?.tier_key || "").trim();
  const patch = extractCapitalTierPatch(tierKey);
  if (!Object.keys(patch).length) {
    res.status(400).json({ ok: false, error: `Escala de capital desconocida: ${tierKey}` });
    return;
  }
  const tier = CAPITAL_TIERS[tierKey as keyof typeof CAPITAL_TIERS];
  saveConfig(patch, user.id);
  COPILOT_CACHE.delete(user.id);
  const b = botManager.getBot(user.id);
  b.lastAnalysis = null;
  logEvent(
    "INFO",
    `Escala de capital aplicada: ${tier.label_es} (${tier.order_size_pct}% saldo con Kelly · Tope $${tier.max_order_usd}/orden · Pérdida máx. $${tier.max_daily_loss_usd}/día). Estrategia intacta.`,
    user.id
  );
  recordAudit(user.id, user.email, "CAPITAL_TIER_APPLY", tierKey, `${tier.label_es} (${tier.summary_es})`, clientIp(req));
  const updated = getConfig(user.id);
  b.reconcileDailyLimits(updated);
  res.json({
    ok: true,
    tier_key: tierKey,
    label: tier.label_es,
    active_capital_tier: detectActiveCapitalTier(updated),
    config: sanitizeConfigForClient(updated),
  });
});

app.get("/api/custom-presets", (req, res) => {
  const user = getCurrentUser(req);
  res.json({ ok: true, presets: listCustomPresets(user.id) });
});

app.post("/api/custom-presets", (req, res) => {
  const user = getCurrentUser(req);
  const name = String(req.body?.name || "").trim();
  const description = String(req.body?.description || "").trim();
  if (name.length < 2 || name.length > 48) {
    res.status(400).json({ ok: false, error: "El nombre del perfil debe tener entre 2 y 48 caracteres." });
    return;
  }
  const currentCfg = getConfig(user.id);
  const rawSettings =
    req.body?.settings && typeof req.body.settings === "object"
      ? req.body.settings
      : req.body?.params && typeof req.body.params === "object"
      ? req.body.params
      : currentCfg;
  const merged = sanitizeCustomPresetSettings(currentCfg, rawSettings);

  const saved = saveCustomPreset(user.id, name, description, merged);
  logEvent("INFO", `Configuración personalizada guardada: "${saved.name}" (${saved.settings.strategy_mode || currentCfg.strategy_mode} · ${saved.settings.prob_model || currentCfg.prob_model}).`, user.id);
  recordAudit(user.id, user.email, "CUSTOM_PRESET_SAVE", saved.name, `ID #${saved.id}`, clientIp(req));
  res.json({ ok: true, preset: saved, presets: listCustomPresets(user.id) });
});

app.post("/api/custom-presets/:id/apply", (req, res) => {
  const user = getCurrentUser(req);
  const parsedId = parseStrictInt(req.params.id, { label: "ID de perfil", min: 1, max: 1_000_000_000 });
  if (!parsedId.ok) {
    res.status(400).json({ ok: false, error: parsedId.error });
    return;
  }
  const preset = getCustomPresetById(parsedId.value, user.id);
  if (!preset) {
    res.status(404).json({ ok: false, error: "Configuración personalizada no encontrada." });
    return;
  }
  saveConfig({ ...preset.settings, auto_endgame_harvest: 1 }, user.id);
  COPILOT_CACHE.delete(user.id);
  const b = botManager.getBot(user.id);
  b.lastAnalysis = null;
  const updatedCustomCfg = getConfig(user.id);
  b.reconcileDailyLimits(updatedCustomCfg);
  logEvent("INFO", `Perfil personalizado activado: "${preset.name}" (${preset.settings.strategy_mode || ""} · ${preset.settings.prob_model || ""}).`, user.id);
  recordAudit(user.id, user.email, "CUSTOM_PRESET_APPLY", preset.name, `ID #${preset.id}`, clientIp(req));
  res.json({
    ok: true,
    preset,
    active_preset_key: detectActivePresetKey(updatedCustomCfg),
    config: sanitizeConfigForClient(updatedCustomCfg),
  });
});

app.delete("/api/custom-presets/:id", (req, res) => {
  const user = getCurrentUser(req);
  const parsedId = parseStrictInt(req.params.id, { label: "ID de perfil", min: 1, max: 1_000_000_000 });
  if (!parsedId.ok) {
    res.status(400).json({ ok: false, error: parsedId.error });
    return;
  }
  const preset = getCustomPresetById(parsedId.value, user.id);
  if (!preset) {
    res.status(404).json({ ok: false, error: "Configuración personalizada no encontrada." });
    return;
  }
  deleteCustomPreset(preset.id, user.id);
  recordAudit(user.id, user.email, "CUSTOM_PRESET_DELETE", preset.name, `ID #${preset.id}`, clientIp(req));
  res.json({ ok: true, presets: listCustomPresets(user.id) });
});

app.get("/api/config/export", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const customPresets = listCustomPresets(user.id);
  const includePresets = String(req.query.include_presets ?? "1") !== "0";
  const payload = buildExportableConfigPayload(
    cfg,
    includePresets ? customPresets : [],
    {
      label: `Respaldo ${cfg.series_ticker || "KXBTC15M"} · ${cfg.strategy_mode || "custom"}`,
    }
  );
  const dateStamp = new Date().toISOString().slice(0, 10);
  const filename = `kalshi-config-backup-${dateStamp}.json`;
  recordAudit(
    user.id,
    user.email,
    "CONFIG_EXPORT",
    filename,
    `${cfg.strategy_mode} · ${cfg.series_ticker} · presets=${payload.custom_presets.length}`,
    clientIp(req)
  );
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (String(req.query.download ?? "1") !== "0") {
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  }
  res.send(JSON.stringify(payload, null, 2));
});

app.get("/api/config/winning-preset", (req, res) => {
  const user = getCurrentUser(req);
  const payload = buildWinningConfigBackupPayload();
  const filename = "kalshi-config-ganadora-btc-eth-24x7.json";
  recordAudit(
    user.id,
    user.email,
    "CONFIG_WINNING_DOWNLOAD",
    filename,
    "Ganadora BTC/ETH 24/7 (Calibrada LIVE)",
    clientIp(req)
  );
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (String(req.query.download ?? "1") !== "0") {
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  }
  res.send(JSON.stringify(payload, null, 2));
});

app.post("/api/config/import", (req, res) => {
  const user = getCurrentUser(req);
  const currentCfg = getConfig(user.id);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const rawPayload = body.payload !== undefined ? body.payload : body;
  const restoreCustomPresets = body.restore_custom_presets !== false;

  const parsed = parseImportedConfigPayload(rawPayload, currentCfg, {
    isAdmin: user.role === "admin",
    restoreCustomPresets,
  });
  if (!parsed.ok) {
    const errMsg = "error" in parsed ? parsed.error : "Archivo de configuración inválido.";
    const statusCode = errMsg.includes("bloqueada por el Admin global") ? 403 : 400;
    res.status(statusCode).json({ ok: false, error: errMsg });
    return;
  }

  saveConfig(parsed.configPatch, user.id);

  let restoredPresetsCount = 0;
  for (const preset of parsed.customPresets) {
    saveCustomPreset(user.id, preset.name, preset.description, preset.settings);
    restoredPresetsCount += 1;
  }

  COPILOT_CACHE.delete(user.id);
  const b = botManager.getBot(user.id);
  b.lastAnalysis = null;
  const updated = getConfig(user.id);
  b.reconcileDailyLimits(updated);

  const labelSuffix = parsed.sourceLabel ? ` ("${parsed.sourceLabel}")` : "";
  logEvent(
    "INFO",
    `Configuración restaurada desde archivo JSON${labelSuffix}: ${updated.strategy_mode} · ${updated.prob_model} · ${(updated.enabled_series || [updated.series_ticker]).join(",")} · TP +${updated.tp_cents}¢ / SL -${updated.sl_cents}¢ (${parsed.restoredFieldsCount} parámetros, ${restoredPresetsCount} perfiles guardados; claves API y modo ${updated.mode.toUpperCase()} intactos).`,
    user.id
  );
  recordAudit(
    user.id,
    user.email,
    "CONFIG_IMPORT",
    parsed.sourceLabel || "json_file",
    `${updated.strategy_mode} · fields=${parsed.restoredFieldsCount} · presets=${restoredPresetsCount}`,
    clientIp(req)
  );

  res.json({
    ok: true,
    restored_fields_count: parsed.restoredFieldsCount,
    restored_presets_count: restoredPresetsCount,
    source_label: parsed.sourceLabel,
    active_preset_key: detectActivePresetKey(updated),
    active_capital_tier: detectActiveCapitalTier(updated),
    presets: listCustomPresets(user.id),
    config: sanitizeConfigForClient(updated),
  });
});

app.post("/api/presets/apply", (req, res) => {
  const user = getCurrentUser(req);
  const currentCfg = getConfig(user.id);
  if (user.role !== "admin" && String(currentCfg.admin_strategy_override || "").trim()) {
    res.status(403).json({
      ok: false,
      error: `Estrategia bloqueada por el Admin global (${currentCfg.admin_strategy_override}).`,
    });
    return;
  }
  const key = String(req.body?.preset_key || "").trim();
  const preset = PRESETS_CFG[key];
  if (!preset) {
    res.status(400).json({ ok: false, error: `Perfil desconocido: ${key}` });
    return;
  }
  // Strategy-only patch: NEVER overwrites user's capital scale, sizing_mode, order_size_pct/usd, max_order_usd, contracts_per_trade, or daily limits!
  const prevKey = detectActivePresetKey(currentCfg) || currentCfg.strategy_mode || "custom";
  const patch = extractAdaptivePresetPatch(key);
  saveConfig(patch, user.id);
  COPILOT_CACHE.delete(user.id);
  const b = botManager.getBot(user.id);
  b.lastAnalysis = null;
  logEvent(
    "INFO",
    `Estrategia aplicada: ${preset.label} (${preset.strategy_mode} · ${preset.prob_model} · Edge ${preset.min_edge_cents}¢ · TP ${preset.tp_cents}¢ / SL ${preset.sl_cents}¢) — Capital y límites conservados.`,
    user.id
  );
  recordAudit(user.id, user.email, "PRESET_APPLY", key, `${preset.label} (${preset.strategy_mode} · ${preset.prob_model}, capital intacto)`, clientIp(req));
  // Parte 1, tarea 11: cada cambio manual queda en el registro estructurado
  // con método, puntajes y trailing del saliente/entrante (si hay ranking).
  const ranking = b.lastProfileRanking;
  recordProfileSwitch({
    user_id: user.id,
    from_key: prevKey,
    to_key: key,
    regime: getRegime(Date.now()),
    method: "manual",
    applied: true,
    blocked_reason: null,
    scores: {
      backtest: ranking
        ? { candidate: ranking.winner_key, pnl_per_round: ranking.rows.find((r) => r.key === ranking.winner_key)?.pnl_per_round ?? null, rank: null }
        : null,
      rules: b.lastAutoProfileDecision
        ? { candidate: b.lastAutoProfileDecision.recommended_key, score: b.lastAutoProfileDecision.top_candidates?.[0]?.score ?? null, confidence: b.lastAutoProfileDecision.confidence }
        : null,
      gemini: b.lastGeminiRecommendation
        ? { candidate: b.lastGeminiRecommendation.recommended_preset, confidence: b.lastGeminiRecommendation.confidence, calibrated: false }
        : null,
    },
    trailing: {
      outgoing: trailingStatsFromRow(ranking?.rows.find((r) => r.key === prevKey)),
      incoming: trailingStatsFromRow(ranking?.rows.find((r) => r.key === key)),
    },
    veto: null,
    hysteresis: null,
    reason_es: `Cambio manual del operador a ${preset.label}`,
    reason_en: `Manual operator switch to ${preset.label}`,
  });
  const updatedAppliedCfg = getConfig(user.id);
  res.json({
    ok: true,
    preset_key: key,
    active_preset_key: detectActivePresetKey(updatedAppliedCfg) || key,
    label: preset.label,
    config: sanitizeConfigForClient(updatedAppliedCfg),
  });
});

app.post("/api/admin/strategy-override", (req, res) => {
  const admin = requireAdmin(req);
  const scope = String(req.body?.scope || "user").trim().toLowerCase() === "global" ? "global" : "user";
  const rawPreset = String(req.body?.preset_key ?? "").trim();
  const clearOverride = !rawPreset || rawPreset === "clear" || rawPreset === "off" || rawPreset === "none";
  const reasonNote = String(req.body?.reason || "").trim().slice(0, 180);

  if (!clearOverride && !PRESETS_CFG[rawPreset]) {
    throw new HttpError(400, `Perfil de estrategia desconocido para override: ${rawPreset}`);
  }

  let targetUsers: User[];
  if (scope === "global") {
    targetUsers = listUsers().filter((u) => Number(u.is_active || 0) === 1);
  } else {
    const rawTargetId = req.body?.target_user_id;
    const targetId =
      rawTargetId !== undefined && rawTargetId !== null && String(rawTargetId).trim() !== ""
        ? Math.trunc(Number(rawTargetId))
        : admin.id;
    const targetUser = getUserById(targetId);
    if (!targetUser) {
      throw new HttpError(404, `Usuario objetivo no encontrado (#${targetId}).`);
    }
    targetUsers = [targetUser];
  }

  const preset = clearOverride ? null : PRESETS_CFG[rawPreset];
  for (const tu of targetUsers) {
    const prevCfg = getConfig(tu.id);
    const prevKey = detectActivePresetKey(prevCfg) || prevCfg.strategy_mode || "custom";
    const bot = botManager.getBot(tu.id);
    if (clearOverride) {
      saveConfig({ admin_strategy_override: "" }, tu.id);
      bot.recordStrategySwitch({
        from_key: prevKey,
        to_key: prevKey,
        to_label_es: "Control automático liberado",
        to_label_en: "Auto-switch unlocked",
        trigger: "admin_override_clear",
        condition_es: "Override Admin desactivado",
        condition_en: "Admin override cleared",
        reason_es: reasonNote || "El Admin liberó el bloqueo manual de estrategia.",
        reason_en: reasonNote || "Admin released manual strategy lock.",
        confidence: 100,
        score_lead: 0,
      });
      logEvent("INFO", `Override manual Admin liberado (${scope}). Auto-Perfil disponible nuevamente.`, tu.id);
    } else {
      const patch = extractAdaptivePresetPatch(rawPreset);
      saveConfig(
        {
          ...patch,
          admin_strategy_override: rawPreset,
          auto_select_profile: 0,
        },
        tu.id
      );
      COPILOT_CACHE.delete(tu.id);
      bot.lastAnalysis = null;
      bot.recordStrategySwitch({
        from_key: prevKey,
        to_key: rawPreset,
        to_label_es: preset!.label,
        to_label_en: preset!.label_en || preset!.label,
        trigger: "admin_override",
        condition_es: scope === "global" ? "Override Admin Global" : "Override Admin Manual",
        condition_en: scope === "global" ? "Global Admin Override" : "Manual Admin Override",
        reason_es: reasonNote || `Bloqueado manualmente en "${preset!.label}" por el Admin global.`,
        reason_en: reasonNote || `Manually locked to "${preset!.label_en || preset!.label}" by global Admin.`,
        confidence: 100,
        score_lead: 0,
      });
      logEvent(
        "INFO",
        `Override Admin (${scope}) fijó estrategia en "${preset!.label}" (SL -${preset!.sl_cents}¢, Auto-Perfil pausado). ${reasonNote}`.trim(),
        tu.id
      );
    }
  }

  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_STRATEGY_OVERRIDE",
    clearOverride ? "CLEAR" : rawPreset,
    `scope=${scope} users=${targetUsers.length}${reasonNote ? ` · ${reasonNote}` : ""}`,
    clientIp(req)
  );

  res.json({
    ok: true,
    scope,
    cleared: clearOverride,
    preset_key: clearOverride ? "" : rawPreset,
    label: clearOverride ? "" : preset!.label,
    label_en: clearOverride ? "" : (preset!.label_en || preset!.label),
    affected_users: targetUsers.length,
    config: sanitizeConfigForClient(getConfig(targetUsers[0]?.id ?? admin.id)),
  });
});

app.post("/api/admin/apply-personal-config", (req, res) => {
  const admin = requireAdmin(req);
  const rawVariant = String(req.body?.mode_variant || "autonomous").trim().toLowerCase();
  const isCopilotVariant = rawVariant === "copilot_endgame";
  const {
    key: _k,
    name,
    target_bankroll_usd: _tb,
    target_daily_usd: _td,
    shard_split_note_es,
    ...basePatch
  } = ADMIN_PERSONAL_CONFIG_PRESET;
  const patch: Partial<BotConfig> = isCopilotVariant
    ? {
        ...basePatch,
        strategy_mode: "copilot_endgame",
        copilot_endgame_only: 1,
        auto_endgame_harvest: 1,
        midround_gamma_shield_enabled: 1,
        midround_min_minutes: 6.0,
        midround_min_strike_atr: 0.45,
      }
    : {
        ...basePatch,
        strategy_mode: "ai_quant_hybrid",
        copilot_endgame_only: 0,
        auto_endgame_harvest: 1,
        midround_gamma_shield_enabled: 1,
        midround_min_minutes: 6.0,
        midround_min_strike_atr: 0.45,
      };
  saveConfig(patch, admin.id);
  COPILOT_CACHE.delete(admin.id);
  const b = botManager.getBot(admin.id);
  b.lastAnalysis = null;
  b.activeMarketCache = null;
  b.closeOnly = false;
  b.autoCloseOnlyDay = "";
  b.autoCloseOnlySource = "";
  b.dailyProfitHitDay = "";
  b.trailingLockHitDay = "";
  b.pauseReason = "";
  const updatedCfg = getConfig(admin.id);
  b.reconcileDailyLimits(updatedCfg);
  const modeDescEs = isCopilotVariant
    ? "Opción B: Modo Copiloto Manual + Endgame Élite 1:30 (0 entradas Mid-Round autónomas)"
    : "Opción A: IA+Quant Ensemble (74%) Recalibrado (≥6.0m, ≥0.45× ATR, +8¢ EV) + Endgame 1:30";
  logEvent(
    "INFO",
    `👑 Perfil exclusivo Admin "${name}" activado [${modeDescEs}]: 13 mercados Élite (4 pos máx) · 3.9% Kelly ($240 máx) · TP +16¢/SL -16¢ (50%/50%) · 5 Propulsores ON · Candados -$250 / +$220 (70%) / Meta +$480.`,
    admin.id
  );
  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_PERSONAL_CONFIG_APPLY",
    name,
    `${modeDescEs} · 13 mercados Élite · 3.9% Kelly ($240 máx) · Stop -$250 · Candado +$220 (70%) · Meta +$480`,
    clientIp(req)
  );
  res.json({
    ok: true,
    name,
    mode_variant: isCopilotVariant ? "copilot_endgame" : "autonomous",
    shard_split_note_es,
    trailing_lock: b.getTrailingLockSnapshot(updatedCfg),
    streak_sizer: b.getStreakSizerSnapshot(updatedCfg, updatedCfg.series_ticker),
    active_preset_key: detectActivePresetKey(updatedCfg),
    config: sanitizeConfigForClient(updatedCfg),
  });
});

app.post("/api/admin/adaptive-profile", (req, res) => {
  const admin = requireAdmin(req);
  const current = getConfig(admin.id);
  const requested = req.body?.enabled;
  let enabled: boolean;
  if (requested === undefined) {
    enabled = Number(current.admin_adaptive_mode || 0) !== 1;
  } else if (requested === true || requested === 1 || requested === "1" || requested === "true") {
    enabled = true;
  } else if (requested === false || requested === 0 || requested === "0" || requested === "false") {
    enabled = false;
  } else {
    throw new HttpError(400, "El campo enabled debe ser booleano.");
  }
  const bot = botManager.getBot(admin.id);

  if (!enabled) {
    saveConfig({ admin_adaptive_mode: 0, auto_select_profile: 0 }, admin.id);
    bot.lastAnalysis = null;
    botManager.syncAdminDemoShadow(admin.id);
    logEvent("INFO", "Auto Admin desactivado; el worker Demo paralelo se detiene y el bot principal conserva su modo y gestiona sus posiciones.", admin.id);
    recordAudit(admin.id, admin.email, "ADMIN_ADAPTIVE_PROFILE", "OFF", "Perfil adaptativo y worker Demo paralelo desactivados", clientIp(req));
    const disabledCfg = getConfig(admin.id);
    res.json({
      ok: true,
      enabled: false,
      running: bot.running,
      mode: current.mode,
      demo_worker: botManager.getAdminDemoShadowStatus(admin.id),
      active_preset_key: detectActivePresetKey(disabledCfg),
      config: sanitizeConfigForClient(disabledCfg),
    });
    return;
  }

  if (!isSubscriptionActive(admin)) {
    throw new HttpError(402, "Tu suscripción venció o está pendiente. Activa un plan para iniciar el perfil adaptativo.");
  }
  if (!hasApiKeys(current)) {
    throw new HttpError(422, "Configura primero las credenciales de Kalshi del modo seleccionado (Demo o LIVE).");
  }
  if (current.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    throw new HttpError(403, "Trading LIVE bloqueado en el servidor.");
  }

  saveConfig(
    {
      ...ADMIN_AUTO_WINNER_CONFIG_PATCH,
      auto_select_profile: 1,
      admin_adaptive_mode: 1,
      auto_schedule_start: 1,
    },
    admin.id
  );
  COPILOT_CACHE.delete(admin.id);
  bot.lastAnalysis = null;
  bot.activeMarketCache = null;
  if (!bot.running && process.env.NODE_ENV !== "test") {
    botManager.stopDuplicateKeyBots(admin.id, current.mode, current.api_key_id);
    bot.start(true, "👑 Auto Admin iniciado (Quant Pro v3 BTC/ETH · Cobro $1 + Hard SL -18¢ · ATR ≤0.65% · Pre-Endgame + Endgame 1:30 ON · Auto-Cambio ON).");
  }
  botManager.syncAdminDemoShadow(admin.id);

  const updated = getConfig(admin.id);
  logEvent(
    "INFO",
    `👑 Auto Admin ACTIVADO (${updated.mode.toUpperCase()}): Quant Pro v3 aplicada (KXBTC15M + KXETH15M · máx 2 pos · 2.5% Kelly 0.25x · ATR ≤0.65% · SL manual target_break · Smart Maker + Pre-Endgame + Endgame 1:30 ON · Finde Auto OFF · Auto-Cambio ON).`,
    admin.id
  );
  recordAudit(
    admin.id,
    admin.email,
    "ADMIN_ADAPTIVE_PROFILE",
    "ON",
    `Configuración Ganadora BTC/ETH aplicada en modo ${updated.mode}`,
    clientIp(req)
  );
  res.json({
    ok: true,
    enabled: true,
    running: bot.running,
    mode: updated.mode,
    active_preset_key: detectActivePresetKey(updated),
    demo_worker: botManager.getAdminDemoShadowStatus(admin.id),
    config: sanitizeConfigForClient(updated),
  });
});

function buildAutoProfileDecisionFromAnalysis(
  analysis: any,
  balanceUsd: number | null,
  cfg?: Partial<BotConfig> | null
): AutoProfileSelectionResult {
  const yesAsk = analysis?.yes_ask != null ? Number(analysis.yes_ask) : null;
  const noAsk = analysis?.no_ask != null ? Number(analysis.no_ask) : null;
  const yesBid = analysis?.yes_bid != null ? Number(analysis.yes_bid) : null;
  const spreadCents =
    analysis?.spread_cents != null
      ? Number(analysis.spread_cents)
      : yesAsk !== null && yesBid !== null
      ? Math.max(0, yesAsk - yesBid)
      : null;
  const spotPx = Number(analysis?.price ?? analysis?.spot ?? 0);
  const targetPx = analysis?.target_price != null ? Number(analysis.target_price) : null;
  const atrPct = Number(analysis?.atr_pct ?? 0);
  const distAtrRatio =
    targetPx && spotPx > 0 && atrPct > 0
      ? Math.abs(((spotPx - targetPx) / targetPx) * 100) / atrPct
      : null;
  const seriesTicker = String(analysis?.series_ticker || cfg?.series_ticker || "").trim().toUpperCase() || null;
  const isWeekendActive =
    Boolean(Number(cfg?.weekend_auto_schedule || 0) === 1 || cfg?.strategy_mode === "weekend_overreaction") &&
    isInWeekendOverreactionWindow();

  return selectBestProfileForMarket(
    {
      regime: analysis?.regime,
      macro_60m_score: analysis?.macro_60m_score,
      macro_60m_label: analysis?.macro_60m_label,
      atr_pct: analysis?.atr_pct,
      spread_cents: spreadCents,
      rsi: analysis?.rsi,
      bb_pos: analysis?.bb_pos,
      vol_ratio: analysis?.vol_ratio,
      minutes_left: analysis?.minutes_left,
      yes_ask: yesAsk,
      no_ask: noAsk,
      dist_atr_ratio: distAtrRatio,
      ai_available: Boolean((process.env.GEMINI_API_KEY || "").trim()),
      balance_usd: balanceUsd,
      series_ticker: seriesTicker,
      is_weekend: isWeekendActive,
    },
    { excludeDiscarded: true }
  );
}

app.post("/api/presets/auto-select", async (req, res) => {
  const user = getCurrentUser(req);
  const b = botManager.getBot(user.id);
  const cfg = getConfig(user.id);
  const shouldApply = req.body?.apply !== false;
  if (shouldApply && user.role !== "admin" && String(cfg.admin_strategy_override || "").trim()) {
    throw new HttpError(403, `Estrategia bloqueada por el Admin global (${cfg.admin_strategy_override}).`);
  }
  const liveAnalysis = await getLiveAnalysisSnapshot(user.id, cfg, b);
  const recommendation = buildAutoProfileDecisionFromAnalysis(liveAnalysis, b.lastBalance, cfg);
  b.lastAutoProfileDecision = recommendation;

  const prevKey = detectActivePresetKey(cfg);
  let applied = false;
  let changed = false;

  if (shouldApply) {
    const forceSwitch = req.body?.force === true;
    const isExactTieWithCurrent =
      !forceSwitch &&
      Boolean(prevKey) &&
      prevKey !== recommendation.recommended_key &&
      Number(recommendation.score_lead ?? 0) === 0 &&
      (recommendation.top_candidates || []).some((c) => c.key === prevKey);
    const targetKey = isExactTieWithCurrent ? prevKey! : recommendation.recommended_key;
    const patch = extractAdaptivePresetPatch(targetKey);
    if (Object.keys(patch).length > 0) {
      changed = prevKey !== targetKey;
      if (changed) {
        saveConfig(patch, user.id);
        COPILOT_CACHE.delete(user.id);
        b.lastAnalysis = null;
      }
      applied = true;
      logEvent(
        "INFO",
        isExactTieWithCurrent
          ? `Auto-Perfil mantuvo "${prevKey}" por empate exacto (ventaja 0 pts vs "${recommendation.label}").`
          : `Auto-Perfil seleccionó "${recommendation.label}" (${recommendation.market_condition_es} · ${recommendation.confidence}%): ${recommendation.reason_es}`,
        user.id
      );
      recordAudit(
        user.id,
        user.email,
        "AUTO_PROFILE_SELECT",
        targetKey,
        isExactTieWithCurrent
          ? `Mantuvo ${targetKey} por empate exacto (0 pts vs ${recommendation.label})`
          : `${recommendation.label} (${recommendation.market_condition_es} · ${recommendation.confidence}%)`,
        clientIp(req)
      );
      // Parte 1, tarea 11: el cambio manual por reglas queda registrado con
      // método y puntajes (Gemini solo asesora: se registra su candidato).
      if (changed) {
        const ranking = b.lastProfileRanking;
        recordProfileSwitch({
          user_id: user.id,
          from_key: prevKey || "custom",
          to_key: recommendation.recommended_key,
          regime: getRegime(Date.now()),
          method: "rules",
          applied: true,
          blocked_reason: null,
          scores: {
            backtest: ranking
              ? { candidate: ranking.winner_key, pnl_per_round: ranking.rows.find((r) => r.key === ranking.winner_key)?.pnl_per_round ?? null, rank: null }
              : null,
            rules: { candidate: recommendation.recommended_key, score: recommendation.top_candidates?.[0]?.score ?? null, confidence: recommendation.confidence },
            gemini: b.lastGeminiRecommendation
              ? { candidate: b.lastGeminiRecommendation.recommended_preset, confidence: b.lastGeminiRecommendation.confidence, calibrated: false }
              : null,
          },
          trailing: {
            outgoing: trailingStatsFromRow(ranking?.rows.find((r) => r.key === prevKey)),
            incoming: trailingStatsFromRow(ranking?.rows.find((r) => r.key === recommendation.recommended_key)),
          },
          veto: null,
          hysteresis: null,
          reason_es: `Aplicación manual de la recomendación de reglas: ${recommendation.label} (${recommendation.market_condition_es})`,
          reason_en: `Manual apply of rules recommendation: ${recommendation.label}`,
        });
      }
    }
  }

  const updatedCfg = getConfig(user.id);
  res.json({
    ok: true,
    applied,
    changed,
    active_preset_key: detectActivePresetKey(updatedCfg),
    recommendation,
    config: sanitizeConfigForClient(updatedCfg),
  });
});

app.post("/api/bot/auto-profile", async (req, res) => {
  const user = getCurrentUser(req);
  const b = botManager.getBot(user.id);
  const cfg = getConfig(user.id);
  const nextVal =
    req.body?.enabled !== undefined
      ? (req.body.enabled ? 1 : 0)
      : (Number(cfg.auto_select_profile || 0) ? 0 : 1);

  saveConfig({ auto_select_profile: nextVal }, user.id);
  let recommendation: AutoProfileSelectionResult | null = b.lastAutoProfileDecision;

  if (nextVal === 1 && req.body?.apply_now !== false && Object.keys(b.openPositions).length === 0) {
    const freshCfg = getConfig(user.id);
    const liveAnalysis = await getLiveAnalysisSnapshot(user.id, freshCfg, b);
    recommendation = buildAutoProfileDecisionFromAnalysis(liveAnalysis, b.lastBalance, freshCfg);
    b.lastAutoProfileDecision = recommendation;
    const patch = extractAdaptivePresetPatch(recommendation.recommended_key);
    if (Object.keys(patch).length > 0) {
      saveConfig(patch, user.id);
      COPILOT_CACHE.delete(user.id);
      b.lastAnalysis = null;
    }
  }

  logEvent(
    "INFO",
    nextVal === 1
      ? `Auto-Perfil continuo ACTIVADO.${recommendation ? ` Perfil activo: "${recommendation.label}" (${recommendation.market_condition_es}).` : ""}`
      : "Auto-Perfil continuo DESACTIVADO (modo manual).",
    user.id
  );
  recordAudit(
    user.id,
    user.email,
    "AUTO_PROFILE_TOGGLE",
    nextVal === 1 ? "ON" : "OFF",
    recommendation ? `${recommendation.label} (${recommendation.confidence}%)` : "",
    clientIp(req)
  );
  const updatedCfg = getConfig(user.id);
  res.json({
    ok: true,
    auto_select_profile: nextVal,
    active_preset_key: detectActivePresetKey(updatedCfg),
    recommendation,
    config: sanitizeConfigForClient(updatedCfg),
  });
});

const PREVIEW_ANALYSIS_CACHE = new Map<string, { ts: number; data: any }>();

function clearPreviewAnalysisCacheForUser(uid: number): void {
  const prefix = `${uid}::`;
  for (const key of Array.from(PREVIEW_ANALYSIS_CACHE.keys())) {
    if (key.startsWith(prefix)) {
      PREVIEW_ANALYSIS_CACHE.delete(key);
    }
  }
}

async function getLiveAnalysisSnapshot(uid: number, cfg: BotConfig, b: ReturnType<typeof botManager.getBot>) {
  const now = Date.now();
  if (b.running && b.lastAnalysis) {
    const closeMsCandidate =
      b.activeMarketCache?.closeMs && b.activeMarketCache.closeMs > now
        ? b.activeMarketCache.closeMs
        : Date.parse(String(b.lastAnalysis.close_time || b.lastMarketData?.close_time || ""));
    let liveMinutesLeft = Number(b.lastAnalysis.minutes_left ?? b.lastMarketData?.minutes_left ?? 0);
    let liveCloseTime: string | null = b.lastAnalysis.close_time || b.lastMarketData?.close_time || null;
    if (Number.isFinite(closeMsCandidate) && closeMsCandidate > now) {
      liveMinutesLeft = Number(((closeMsCandidate - now) / 60_000).toFixed(2));
      liveCloseTime = new Date(closeMsCandidate).toISOString();
    }
    return {
      ...b.lastAnalysis,
      minutes_left: liveMinutesLeft,
      close_time: liveCloseTime,
      yes_ask: b.lastAnalysis.yes_ask ?? b.lastMarketData?.yes_ask ?? null,
      no_ask: b.lastAnalysis.no_ask ?? b.lastMarketData?.no_ask ?? null,
      yes_bid: b.lastAnalysis.yes_bid ?? b.lastMarketData?.yes_bid ?? null,
      no_bid: b.lastAnalysis.no_bid ?? b.lastMarketData?.no_bid ?? null,
    };
  }
  const series = (cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const cacheKey = `${uid}::${series}::${cfg.strategy_mode}::${cfg.prob_model}::${cfg.min_edge_cents}::${Number(cfg.copilot_endgame_only || 0)}::${Number(cfg.weekend_auto_schedule || 0)}`;
  const cached = PREVIEW_ANALYSIS_CACHE.get(cacheKey);
  if (cached && now - cached.ts < 2000) {
    const cachedCloseMs = Date.parse(String(cached.data?.close_time || ""));
    if (Number.isFinite(cachedCloseMs) && cachedCloseMs > now) {
      return { ...cached.data, minutes_left: Number(((cachedCloseMs - now) / 60_000).toFixed(2)) };
    }
    return cached.data;
  }

  try {
    const cop = COPILOT_CACHE.get(uid)?.data;
    const snap = cop && cop.series === series ? cop : await fetchPublicKalshiSnapshot(series);
    let minutesLeft = 0;
    let closeIso: string | null = null;
    if (snap?.close_time) {
      const closeMs = Date.parse(snap.close_time);
      const remMs = closeMs - now;
      if (Number.isFinite(remMs) && remMs > 0) {
        minutesLeft = Number((remMs / 60_000).toFixed(2));
        closeIso = new Date(closeMs).toISOString();
      }
    }
    if (!closeIso) {
      const dNow = new Date(now);
      const remSec = 900 - ((dNow.getMinutes() % 15) * 60 + dNow.getSeconds());
      minutesLeft = Number((remSec / 60).toFixed(2));
      closeIso = new Date(now + remSec * 1000).toISOString();
    }
    const previewCfg: BotConfig = {
      ...cfg,
      strategy_mode: cfg.strategy_mode === "ai_gemini" || cfg.strategy_mode === "ai_quant_hybrid" ? "pro_context" : cfg.strategy_mode,
    };
    const todaySpend = getTodaySpend(cfg.mode, uid);
    const previewObSummary =
      cop && cop.series === series && cop.book
        ? {
            yes_levels: Array.isArray(cop.book.yes) ? cop.book.yes.map((r: any) => [Number(r.price ?? r[0]), Number(r.count ?? r[1])] as [number, number]) : [],
            no_levels: Array.isArray(cop.book.no) ? cop.book.no.map((r: any) => [Number(r.price ?? r[0]), Number(r.count ?? r[1])] as [number, number]) : [],
            yes_bid: snap?.yes_bid ?? null,
            no_bid: snap?.no_bid ?? null,
          }
        : snap?.ticker && hasApiKeys(cfg)
        ? b.getClient(cfg).getCachedOrderbookSummary(snap.ticker, 15_000)
        : null;
    const analysis = await analyzeMarket({
      series_ticker: series,
      ticker: snap?.ticker || `${series}-LIVE`,
      cfg: previewCfg,
      target_price: snap?.target_price ?? null,
      yes_is_above: snap?.yes_is_above ?? true,
      minutes_left: minutesLeft,
      yes_ask: snap?.yes_ask ?? null,
      no_ask: snap?.no_ask ?? null,
      yes_bid: snap?.yes_bid ?? null,
      no_bid: snap?.no_bid ?? null,
      balance_usd: b.lastBalance ?? 100,
      remaining_daily_usd: Math.max(0, Number(cfg.max_daily_spend_usd || 100) - todaySpend),
      open_position: snap?.ticker ? b.openPositions[snap.ticker] || null : null,
      ob_summary: previewObSummary,
    });
    const out = {
      ...analysis,
      minutes_left: minutesLeft,
      close_time: closeIso,
      yes_ask: snap?.yes_ask ?? null,
      no_ask: snap?.no_ask ?? null,
      yes_bid: snap?.yes_bid ?? null,
      no_bid: snap?.no_bid ?? null,
      preview_mode: !b.running,
    };
    if (PREVIEW_ANALYSIS_CACHE.size >= 150) {
      for (const [k, v] of PREVIEW_ANALYSIS_CACHE.entries()) {
        if (now - v.ts > 30_000) PREVIEW_ANALYSIS_CACHE.delete(k);
      }
      while (PREVIEW_ANALYSIS_CACHE.size >= 150) {
        const oldest = PREVIEW_ANALYSIS_CACHE.keys().next().value;
        if (oldest === undefined) break;
        PREVIEW_ANALYSIS_CACHE.delete(oldest);
      }
    }
    PREVIEW_ANALYSIS_CACHE.delete(cacheKey);
    PREVIEW_ANALYSIS_CACHE.set(cacheKey, { ts: now, data: out });
    return out;
  } catch {
    return b.lastAnalysis || null;
  }
}

app.get("/api/live", async (req, res) => {
  const user = getCurrentUser(req);
  const uid = user.id;
  const b = botManager.getBot(uid);
  const cfg = getConfig(uid);
  const [liveAnalysis, endgameRadar] = await Promise.all([
    getLiveAnalysisSnapshot(uid, cfg, b),
    b.getEndgameRadarLive(cfg),
  ]);
  const autoProfileDecision =
    b.running && b.lastAutoProfileDecision
      ? b.lastAutoProfileDecision
      : liveAnalysis
      ? buildAutoProfileDecisionFromAnalysis(liveAnalysis, b.lastBalance)
      : null;
  const stratCur = cfg.strategy_mode || "pro_context";
  let effMinLeft = Number(cfg.min_minutes_left ?? 2);
  let effMaxLeft = Number(cfg.max_minutes_left ?? 13.8);
  if (stratCur === "smart_15m_automaton") {
    effMinLeft = Math.min(effMinLeft, 1.0);
    effMaxLeft = Math.max(effMaxLeft, 14.5);
  } else if (stratCur === "endgame_safe") {
    effMinLeft = Math.max(0.3, Number(cfg.min_minutes_left ?? 0.45));
    effMaxLeft = Math.min(2.5, Math.max(0.95, Number(cfg.max_minutes_left ?? 1.5)));
  }
  const compoundPlanner = b.getCompoundPlannerSnapshot(cfg);
  const effLocks = compoundPlanner.locks;
  const trailingLock = b.getTrailingLockSnapshot(cfg);
  const macroCalendar = b.getMacroCalendarSnapshot(cfg);
  const streakSizer = b.getStreakSizerSnapshot(cfg, cfg.series_ticker);
  b.pollTelegramCommandsIfDue(cfg);
  res.json({
    running: b.running,
    balance: b.lastBalance,
    market_info: b.lastMarketInfo,
    analysis: liveAnalysis,
    endgame_radar: endgameRadar,
    compound_planner: compoundPlanner,
    trailing_lock: trailingLock,
    macro_calendar: macroCalendar,
    streak_sizer: streakSizer,
    btc_lead: b.lastBtcLeadSnapshot,
    shards_summary: b.peekCachedShardsSummary(cfg),
    twap_60s: b.getLiveTwap60sSnapshot(cfg, liveAnalysis),
    quick_op_mode: b.closeOnly ? "close_only" : isCopilotEndgameOnlyMode(cfg) ? "copilot_endgame" : "autonomous",
    blocked_hours_by_series: cfg.blocked_hours_by_series || {},
    telegram_configured: Boolean(
      (cfg.telegram_bot_token || (uid === 1 ? process.env.TELEGRAM_BOT_TOKEN : "")) &&
        (cfg.telegram_chat_id || (uid === 1 ? process.env.TELEGRAM_CHAT_ID : ""))
    ),
    scale_out_50_enabled: Number(cfg.scale_out_50_enabled ?? 1) ? 1 : 0,
    auto_select_profile: Number(cfg.auto_select_profile || 0),
    // Parte 1, tarea 6/8e/11: modo de jerarquía + última asesoría Gemini +
    // discrepancias entre métodos para la vista de auditoría.
    auto_switch_mode: b.getAutoSwitchMode(),
    gemini_advisor_last: getGeminiAdvisorState().last,
    gemini_hit_rate: geminiHitRate(),
    switch_disagreements: findSwitchDisagreements(5, uid),
    admin_adaptive_mode: user.role === "admin" ? Number(cfg.admin_adaptive_mode || 0) : 0,
    admin_strategy_override: String(cfg.admin_strategy_override || ""),
    admin_demo_worker: user.role === "admin" ? botManager.getAdminDemoShadowStatus(uid) : null,
    active_preset_key: detectActivePresetKey(cfg),
    active_capital_tier: detectActiveCapitalTier(cfg),
    auto_profile_decision: autoProfileDecision,
    auto_switch_history: b.autoSwitchHistory.slice(0, 15),
    today_spend: getTodaySpend(cfg.mode, uid),
    trades: getRecentTrades(60, uid, cfg.mode),
    logs: getRecentLogs(150, uid),
    open_positions: Object.entries(b.openPositions).map(([ticker, v]) => ({ ticker, ...v })),
    quotes_by_ticker: b.quotesByTicker || {},
    market_data: b.lastMarketData,
    allow_live: process.env.ALLOW_LIVE_TRADING === "1",
    sub_active: isSubscriptionActive(user),
    has_api_keys: hasApiKeys(cfg),
    credentials: sanitizeCredentialsSummaryForClient(getCredentialsSummary(cfg)),
    close_only: Boolean(b.closeOnly),
    pause_reason: b.pauseReason || "",
    paused_series: b.getPausedSeriesList(),
    sl_paused_series: b.getPausedSeriesList(),
    schedule_paused: Boolean(b.schedulePaused),
    stopped_by_user: Number(cfg.stopped_by_user || 0),
    auto_schedule_start: Number(cfg.auto_schedule_start ?? 1),
    trade_start_hour: Math.trunc(Number(cfg.trade_start_hour ?? 0)),
    trade_end_hour: Math.trunc(Number(cfg.trade_end_hour ?? 23)),
    bot_timezone: getLocalDateInfo().tzName,
    ws_connected: Boolean(b.wsConnected),
    multi_series_scan: Number(cfg.multi_series_scan || 0),
    enabled_series: normalizeEnabledSeries(cfg.enabled_series, cfg.series_ticker),
    max_total_open_positions: Math.trunc(Number(cfg.max_total_open_positions ?? 6)),
    multi_scan: b.getLiveMultiScan(),
    bottleneck_telemetry: b.getBottleneckTelemetry(),
    automaton_funnel: b.getAutomatonFunnel(),
    totp_enabled: getUserTotpState(uid).enabled,
    series_ticker: cfg.series_ticker,
    mode: cfg.mode,
    tp_cents:
      cfg.strategy_mode === "smart_15m_automaton"
        ? Math.trunc(liveAnalysis?.phase_tp_cents ?? cfg.tp_cents ?? 0)
        : Math.trunc(cfg.tp_cents ?? 0),
    sl_cents:
      cfg.strategy_mode === "smart_15m_automaton"
        ? Math.trunc(liveAnalysis?.phase_sl_cents ?? cfg.sl_cents ?? 0)
        : Math.trunc(cfg.sl_cents ?? 0),
    strategy_mode: cfg.strategy_mode || "pro_context",
    prob_model: cfg.prob_model || "ensemble",
    ai_min_confidence: cfg.ai_min_confidence ?? 65,
    ntfy_configured: Boolean((cfg.ntfy_topic || "").trim() || (uid === 1 && (process.env.NTFY_TOPIC || "").trim())),
    cfg_limits: {
      min_edge_cents: Number(cfg.min_edge_cents ?? 6),
      edge_min_maker_cents: Number(cfg.edge_min_maker_cents ?? 7),
      edge_min_taker_cents: Number(cfg.edge_min_taker_cents ?? 8),
      effective_min_edge_cents: resolveUnifiedMinEdgeCents(cfg, { isMaker: Boolean(Number(cfg.maker_entry || 0)) }),
      maker_entry: Number(cfg.maker_entry ?? 0) ? 1 : 0,
      maker_timeout_sec: Number(cfg.maker_timeout_sec ?? 2.5),
      max_spread_cents: Number(cfg.max_spread_cents ?? 5),
      min_minutes_left: effMinLeft,
      max_minutes_left: effMaxLeft,
      min_atr_pct: Number(cfg.min_atr_pct ?? 0.04),
      max_atr_pct: Number(cfg.max_atr_pct ?? 0.38),
      min_price_cents: Number(cfg.min_price_cents ?? 22),
      max_price_cents: Number(cfg.max_price_cents ?? 78),
      max_trades_per_market: Math.max(1, Math.trunc(Number(cfg.max_trades_per_market ?? 3))),
      max_daily_trades_per_series: Math.max(1, Math.trunc(Number(cfg.max_daily_trades_per_series ?? 18))),
      dynamic_trades_by_volatility: Number(cfg.dynamic_trades_by_volatility ?? 1) ? 1 : 0,
      max_daily_spend_usd: effLocks.auto_scaled ? effLocks.max_daily_spend_usd : Number(cfg.max_daily_spend_usd ?? 100),
      configured_max_daily_spend_usd: Number(cfg.max_daily_spend_usd ?? 100),
      effective_daily_locks: effLocks,
      max_daily_loss_usd: effLocks.max_daily_loss_usd,
      max_daily_profit_usd: effLocks.max_daily_profit_usd,
      contracts_per_trade: Number(cfg.contracts_per_trade ?? 3),
      sizing_mode: cfg.sizing_mode || "pct_balance",
      order_size_pct: Number(cfg.order_size_pct ?? 4),
      order_size_usd: Number(cfg.order_size_usd ?? 100),
      max_order_usd: Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD),
      liquidity_guard_mode: cfg.liquidity_guard_mode || "maker_overflow",
      max_book_impact_cents: Number(cfg.max_book_impact_cents ?? 1),
      manual_pos_sl_mode: cfg.manual_pos_sl_mode || "hold_settlement",
      strike_shield_enabled: Number(cfg.strike_shield_enabled ?? 1) ? 1 : 0,
      auto_endgame_harvest: Number(cfg.auto_endgame_harvest ?? 1) ? 1 : 0,
      endgame_size_mult: Number(cfg.endgame_size_mult ?? 1.5),
      scale_out_50_enabled: Number(cfg.scale_out_50_enabled ?? 1) ? 1 : 0,
      smart_maker_first_enabled: Number(cfg.smart_maker_first_enabled ?? 1) ? 1 : 0,
      btc_lead_lag_enabled: Number(cfg.btc_lead_lag_enabled ?? 1) ? 1 : 0,
      theta_cliff_stop_enabled: Number(cfg.theta_cliff_stop_enabled ?? 1) ? 1 : 0,
      streak_accelerator_enabled: Number(cfg.streak_accelerator_enabled ?? 1) ? 1 : 0,
      runner_smart_harvest_enabled: Number(cfg.runner_smart_harvest_enabled ?? 1) ? 1 : 0,
      midround_gamma_shield_enabled: Number(cfg.midround_gamma_shield_enabled ?? 1) ? 1 : 0,
      midround_min_minutes: Number(cfg.midround_min_minutes ?? 4.0),
      midround_min_strike_atr: Number(cfg.midround_min_strike_atr ?? 0.25),
      copilot_endgame_only: cfg.strategy_mode === "copilot_endgame" || Number(cfg.copilot_endgame_only ?? 0) ? 1 : 0,
      auto_scale_daily_locks: Number(cfg.auto_scale_daily_locks ?? 0) ? 1 : 0,
      pre_endgame_discount_enabled: Number(cfg.pre_endgame_discount_enabled ?? 1) ? 1 : 0,
      winner_endgame_addons_enabled: Number(cfg.winner_endgame_addons_enabled ?? 1) ? 1 : 0,
      elastic_tp_enabled: Number(cfg.elastic_tp_enabled ?? 0) ? 1 : 0,
      endgame_maker_snipe_enabled: Number(cfg.endgame_maker_snipe_enabled ?? 1) ? 1 : 0,
      ml_model_enabled: Number(cfg.ml_model_enabled ?? 0) ? 1 : 0,
      parity_arb_enabled: Number(cfg.parity_arb_enabled ?? 1) ? 1 : 0,
      parity_arb_max_combined_cents: Number(cfg.parity_arb_max_combined_cents ?? 96),
      parity_arb_allocation_pct: Number(cfg.parity_arb_allocation_pct ?? 20),
      overnight_guard_enabled: Number(cfg.overnight_guard_enabled ?? 1) ? 1 : 0,
      sprint2_calibrator_enabled: Number(cfg.sprint2_calibrator_enabled ?? 0) ? 1 : 0,
      sprint2_phase_a_maker_enabled: Number(cfg.sprint2_phase_a_maker_enabled ?? 0) ? 1 : 0,
      sprint2_phase_d_twap_enabled: Number(cfg.sprint2_phase_d_twap_enabled ?? 0) ? 1 : 0,
      sprint2_markout_logging_enabled: Number(cfg.sprint2_markout_logging_enabled ?? 1) ? 1 : 0,
      sprint2_silence_demo_503_in_live: Number(cfg.sprint2_silence_demo_503_in_live ?? 1) ? 1 : 0,
      sprint2_strict_price_floor_enabled: Number(cfg.sprint2_strict_price_floor_enabled ?? 1) ? 1 : 0,
      sprint2_eth_stricter_filter_enabled: Number(cfg.sprint2_eth_stricter_filter_enabled ?? 0) ? 1 : 0,
      sprint2_isolate_gemini_exits_enabled: Number(cfg.sprint2_isolate_gemini_exits_enabled ?? 1) ? 1 : 0,
      sprint2_staged_exit_enabled: Number(cfg.sprint2_staged_exit_enabled ?? 1) ? 1 : 0,
      use_calibrated_prob_live: Number(cfg.use_calibrated_prob_live ?? 0) ? 1 : 0,
      panic_fade_enabled: Number(cfg.panic_fade_enabled ?? 0) ? 1 : 0,
      panic_fade_shadow_enabled: Number(cfg.panic_fade_shadow_enabled ?? 1) ? 1 : 0,
      panic_threshold_cents: Number(cfg.panic_threshold_cents ?? 4),
      panic_window_sec: Number(cfg.panic_window_sec ?? 30),
      panic_min_time_remaining_sec: Number(cfg.panic_min_time_remaining_sec ?? 180),
      cooldown_markets_after_loss: Number(cfg.cooldown_markets_after_loss ?? 3),
      shadow_ofi_vpin_enabled: Number(cfg.shadow_ofi_vpin_enabled ?? 0) ? 1 : 0,
      shadow_as_binary_maker_enabled: Number(cfg.shadow_as_binary_maker_enabled ?? 0) ? 1 : 0,
      shadow_vpin_toxic_threshold: Number(cfg.shadow_vpin_toxic_threshold ?? 0.65),
      shadow_maker_queue_penetration_cents: Number(cfg.shadow_maker_queue_penetration_cents ?? 1),
      hold_to_settlement_shadow_enabled: Number(cfg.hold_to_settlement_shadow_enabled ?? 1) ? 1 : 0,
      ioc_fallback_max_drift_cents: Math.max(0, Math.min(2, Math.trunc(Number(cfg.ioc_fallback_max_drift_cents ?? 0)))),
      hard_max_order_usd: HARD_MAX_ORDER_USD,
      hard_max_contracts: HARD_MAX_CONTRACTS_PER_ORDER,
    },
    quant_shadow_lab: b.getQuantShadowLabSummary(),
    gemini_quota: getGeminiQuotaSnapshot(),
    parity_arb: b.getParityArbSnapshot(cfg),
    overnight_guard: b.getOvernightGuardSnapshot(cfg),
    round_phase_timeline: evaluateRoundPhaseTimeline(
      resolveMonotonicRoundMinutesLeft({
        closeTimeIso: (b.lastMarketData as { close_time?: string | null } | null)?.close_time || null,
        fallbackCloseTimeIso: b.lastAnalysis?.close_time || null,
      }),
      Number(cfg.midround_min_minutes ?? 4.0)
    ),
  });
});

app.post("/api/risk/auto-scale-locks", (req, res) => {
  const user = getCurrentUser(req);
  const current = getConfig(user.id);
  const explicit = req.body?.enabled;
  const nextVal = explicit !== undefined ? (Number(explicit) ? 1 : 0) : Number(current.auto_scale_daily_locks ?? 0) ? 0 : 1;
  saveConfig({ auto_scale_daily_locks: nextVal }, user.id);
  const updated = getConfig(user.id);
  const b = botManager.getBot(user.id);
  b.reconcileDailyLimits(updated);
  res.json({
    ok: true,
    auto_scale_daily_locks: nextVal,
    compound_planner: b.getCompoundPlannerSnapshot(updated),
    trailing_lock: b.getTrailingLockSnapshot(updated),
    config: sanitizeConfigForClient(updated),
  });
});

app.post("/config", (req, res) => {
  const user = getCurrentUser(req);
  const b = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
  const current = getConfig(user.id);

  const reqField = (key: string, fallback: number): number => {
    const parsed = parseConfigNumericField(b, key, fallback);
    if (!parsed.ok) {
      throw new HttpError(422, parsed.error || `Campo inválido: ${key}`);
    }
    return parsed.value;
  };
  const reqFlag = (key: keyof BotConfig, fallback: number): number => {
    const raw = b[key as string];
    if (raw === undefined) return fallback ? 1 : 0;
    if (typeof raw === "boolean") return raw ? 1 : 0;
    const s = String(raw).trim();
    if (s === "1" || s === "true") return 1;
    if (s === "0" || s === "false") return 0;
    throw new HttpError(422, `Valor booleano inválido en ${String(key)}.`);
  };

  const mode = String(b.mode || "").trim();
  if (mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    throw new HttpError(403, "El entorno LIVE (Dinero Real) está bloqueado en el servidor (ALLOW_LIVE_TRADING != 1).");
  }
  const tp_cents = reqField("tp_cents", current.tp_cents ?? 0);
  const sl_cents = reqField("sl_cents", current.sl_cents ?? 0);
  const api_key_id = String(b.api_key_id || "");
  const private_key_pem = String(b.private_key_pem || "");
  const series_ticker = String(b.series_ticker || "");
  const strategy_mode = String(b.strategy_mode || "");
  const side = String(b.side || "no");
  const rsi_overbought = reqField("rsi_overbought", current.rsi_overbought ?? 72);
  const rsi_oversold = reqField("rsi_oversold", current.rsi_oversold ?? 28);
  if (b.min_price_cents === undefined || b.max_price_cents === undefined || b.min_minutes_left === undefined || b.max_minutes_left === undefined || b.contracts_per_trade === undefined || b.max_daily_spend_usd === undefined || b.max_trades_per_market === undefined || b.poll_interval_sec === undefined) {
    throw new HttpError(422, "Faltan parámetros numéricos obligatorios en la configuración.");
  }
  const min_price_cents = reqField("min_price_cents", current.min_price_cents);
  const max_price_cents = reqField("max_price_cents", current.max_price_cents);
  const min_minutes_left = reqField("min_minutes_left", current.min_minutes_left);
  const max_minutes_left = reqField("max_minutes_left", current.max_minutes_left);
  const contracts_per_trade = reqField("contracts_per_trade", current.contracts_per_trade);
  const max_daily_spend_usd = reqField("max_daily_spend_usd", current.max_daily_spend_usd);
  const max_trades_per_market = reqField("max_trades_per_market", current.max_trades_per_market);
  const max_daily_trades_per_series = reqField("max_daily_trades_per_series", current.max_daily_trades_per_series ?? 18);
  const poll_interval_sec = reqField("poll_interval_sec", current.poll_interval_sec);
  const min_edge_cents = reqField("min_edge_cents", current.min_edge_cents ?? 5);
  const max_spread_cents = reqField("max_spread_cents", current.max_spread_cents ?? 6);
  const use_kelly = reqFlag("use_kelly", current.use_kelly ?? 1);
  const kelly_fraction = reqField("kelly_fraction", current.kelly_fraction ?? 0.25);
  const min_atr_pct = reqField("min_atr_pct", current.min_atr_pct ?? 0.04);
  const max_atr_pct = reqField("max_atr_pct", current.max_atr_pct ?? 0.35);
  const max_daily_loss_usd = reqField("max_daily_loss_usd", current.max_daily_loss_usd ?? 20.0);
  const max_daily_profit_usd = reqField("max_daily_profit_usd", current.max_daily_profit_usd ?? 0.0);
  const reentry_cooldown_sec = reqField("reentry_cooldown_sec", current.reentry_cooldown_sec ?? 60);
  const maker_entry = reqFlag("maker_entry", current.maker_entry ?? 0);
  const maker_timeout_sec = reqField("maker_timeout_sec", current.maker_timeout_sec ?? 12);
  const ioc_fallback_max_drift_cents = Math.trunc(reqField("ioc_fallback_max_drift_cents", current.ioc_fallback_max_drift_cents ?? 0));
  const trade_start_hour = reqField("trade_start_hour", current.trade_start_hour ?? 0);
  const trade_end_hour = reqField("trade_end_hour", current.trade_end_hour ?? 23);
  const rawProbModel = String(b.prob_model || "ensemble").trim() as ProbModelKey;
  if (b.prob_model !== undefined && !VALID_PROB_MODELS.has(rawProbModel)) {
    throw new HttpError(422, "Modelo de probabilidad inválido.");
  }
  const prob_model: ProbModelKey = VALID_PROB_MODELS.has(rawProbModel) ? rawProbModel : "ensemble";
  const ai_min_confidence = reqField("ai_min_confidence", current.ai_min_confidence ?? 65);
  const rawSizingMode = String(b.sizing_mode ?? current.sizing_mode ?? "pct_balance").trim();
  if (b.sizing_mode !== undefined && !VALID_SIZING_MODES.has(rawSizingMode as SizingMode)) {
    throw new HttpError(422, "Modo de tamaño inválido.");
  }
  const sizing_mode: SizingMode = VALID_SIZING_MODES.has(rawSizingMode as SizingMode) ? (rawSizingMode as SizingMode) : "pct_balance";
  const order_size_pct = reqField("order_size_pct", current.order_size_pct ?? 4.0);
  const order_size_usd = reqField("order_size_usd", current.order_size_usd ?? 100.0);
  const max_order_usd = reqField("max_order_usd", current.max_order_usd ?? HARD_MAX_ORDER_USD);
  const rawLiqGuard = String(b.liquidity_guard_mode ?? current.liquidity_guard_mode ?? "maker_overflow").trim();
  if (b.liquidity_guard_mode !== undefined && !VALID_LIQUIDITY_GUARD_MODES.has(rawLiqGuard as LiquidityGuardMode)) {
    throw new HttpError(422, "Modo de protección anti-barrido inválido.");
  }
  const liquidity_guard_mode: LiquidityGuardMode = VALID_LIQUIDITY_GUARD_MODES.has(rawLiqGuard as LiquidityGuardMode)
    ? (rawLiqGuard as LiquidityGuardMode)
    : "maker_overflow";
  const max_book_impact_cents = reqField("max_book_impact_cents", current.max_book_impact_cents ?? 1);
  const rawManualSlMode = String(b.manual_pos_sl_mode ?? current.manual_pos_sl_mode ?? "hold_settlement").trim();
  if (b.manual_pos_sl_mode !== undefined && !VALID_MANUAL_POS_SL_MODES.has(rawManualSlMode)) {
    throw new HttpError(422, "Modo de protección SL en órdenes manuales inválido.");
  }
  const manual_pos_sl_mode: "target_break" | "hold_settlement" | "normal_sl" = VALID_MANUAL_POS_SL_MODES.has(rawManualSlMode)
    ? (rawManualSlMode as "target_break" | "hold_settlement" | "normal_sl")
    : "hold_settlement";
  const strike_shield_enabled = reqFlag("strike_shield_enabled", current.strike_shield_enabled ?? 1);
  const midround_gamma_shield_enabled = reqFlag("midround_gamma_shield_enabled", current.midround_gamma_shield_enabled ?? 1);
  const midround_min_minutes = reqField("midround_min_minutes", current.midround_min_minutes ?? 4.0);
  const midround_min_strike_atr = reqField("midround_min_strike_atr", current.midround_min_strike_atr ?? 0.25);
  const parity_arb_enabled = reqFlag("parity_arb_enabled", current.parity_arb_enabled ?? 1);
  const parity_arb_max_combined_cents = Math.trunc(reqField("parity_arb_max_combined_cents", current.parity_arb_max_combined_cents ?? 96));
  const parity_arb_allocation_pct = reqField("parity_arb_allocation_pct", current.parity_arb_allocation_pct ?? 20);
  const overnight_guard_enabled = reqFlag("overnight_guard_enabled", current.overnight_guard_enabled ?? 1);
  const sprint2_calibrator_enabled = reqFlag("sprint2_calibrator_enabled", current.sprint2_calibrator_enabled ?? 0);
  const sprint2_phase_a_maker_enabled = reqFlag("sprint2_phase_a_maker_enabled", current.sprint2_phase_a_maker_enabled ?? 0);
  const sprint2_phase_d_twap_enabled = reqFlag("sprint2_phase_d_twap_enabled", current.sprint2_phase_d_twap_enabled ?? 0);
  const sprint2_markout_logging_enabled = reqFlag("sprint2_markout_logging_enabled", current.sprint2_markout_logging_enabled ?? 1);
  const sprint2_silence_demo_503_in_live = reqFlag("sprint2_silence_demo_503_in_live", current.sprint2_silence_demo_503_in_live ?? 1);
  const sprint2_strict_price_floor_enabled = reqFlag("sprint2_strict_price_floor_enabled", current.sprint2_strict_price_floor_enabled ?? 1);
  const sprint2_eth_stricter_filter_enabled = reqFlag("sprint2_eth_stricter_filter_enabled", current.sprint2_eth_stricter_filter_enabled ?? 0);
  const sprint2_isolate_gemini_exits_enabled = reqFlag("sprint2_isolate_gemini_exits_enabled", current.sprint2_isolate_gemini_exits_enabled ?? 1);
  const sprint2_staged_exit_enabled = reqFlag("sprint2_staged_exit_enabled", current.sprint2_staged_exit_enabled ?? 1);
  const edge_min_maker_cents = reqField("edge_min_maker_cents", current.edge_min_maker_cents ?? 7);
  const edge_min_taker_cents = reqField("edge_min_taker_cents", current.edge_min_taker_cents ?? 8);
  const anti_slippage_min_edge_cents = reqField("anti_slippage_min_edge_cents", current.anti_slippage_min_edge_cents ?? 5);
  const price_floor_maker_cents = Math.trunc(reqField("price_floor_maker_cents", current.price_floor_maker_cents ?? 42));
  const price_floor_taker_cents = Math.trunc(reqField("price_floor_taker_cents", current.price_floor_taker_cents ?? 50));
  const use_calibrated_prob_live = reqFlag("use_calibrated_prob_live", current.use_calibrated_prob_live ?? 0);
  const panic_fade_enabled = reqFlag("panic_fade_enabled", current.panic_fade_enabled ?? 0);
  const panic_fade_shadow_enabled = reqFlag("panic_fade_shadow_enabled", current.panic_fade_shadow_enabled ?? 1);
  const panic_threshold_cents = reqField("panic_threshold_cents", current.panic_threshold_cents ?? 4);
  const panic_window_sec = Math.trunc(reqField("panic_window_sec", current.panic_window_sec ?? 30));
  const panic_min_time_remaining_sec = Math.trunc(reqField("panic_min_time_remaining_sec", current.panic_min_time_remaining_sec ?? 180));
  const cooldown_markets_after_loss = Math.trunc(reqField("cooldown_markets_after_loss", current.cooldown_markets_after_loss ?? 3));
  const shadow_ofi_vpin_enabled = reqFlag("shadow_ofi_vpin_enabled", current.shadow_ofi_vpin_enabled ?? 0);
  const shadow_as_binary_maker_enabled = reqFlag("shadow_as_binary_maker_enabled", current.shadow_as_binary_maker_enabled ?? 0);
  const shadow_vpin_toxic_threshold = reqField("shadow_vpin_toxic_threshold", current.shadow_vpin_toxic_threshold ?? 0.65);
  const shadow_maker_queue_penetration_cents = Math.trunc(
    reqField("shadow_maker_queue_penetration_cents", current.shadow_maker_queue_penetration_cents ?? 1)
  );
  const hold_to_settlement_shadow_enabled = reqFlag(
    "hold_to_settlement_shadow_enabled",
    current.hold_to_settlement_shadow_enabled ?? 1
  );
  const copilot_endgame_only =
    strategy_mode === "copilot_endgame"
      ? 1
      : b.copilot_endgame_only !== undefined
      ? reqFlag("copilot_endgame_only", 0)
      : strategy_mode
      ? 0
      : Number(current.copilot_endgame_only ?? 0)
      ? 1
      : 0;
  const effective_strategy_mode =
    copilot_endgame_only === 1 && strategy_mode !== "copilot_endgame" ? "copilot_endgame" : strategy_mode;
  const auto_select_profile = reqFlag("auto_select_profile", current.auto_select_profile ?? 0);
  const activeAdminLock = String(current.admin_strategy_override || "").trim();
  if (user.role !== "admin" && activeAdminLock) {
    if (effective_strategy_mode !== current.strategy_mode || auto_select_profile === 1) {
      throw new HttpError(403, `Estrategia bloqueada por el Admin global (${activeAdminLock}).`);
    }
  }
  // Endgame 1:30 stays permanently enabled across ALL configurations
  const auto_endgame_harvest = 1;
  const endgame_size_mult = reqField("endgame_size_mult", current.endgame_size_mult ?? 1.5);
  const trailing_lock_activate_usd = reqField("trailing_lock_activate_usd", current.trailing_lock_activate_usd ?? 25);
  const trailing_lock_keep_pct = reqField("trailing_lock_keep_pct", current.trailing_lock_keep_pct ?? 65);

  const multi_series_scan = reqFlag("multi_series_scan", current.multi_series_scan ?? 0);
  const max_total_open_positions = reqField("max_total_open_positions", current.max_total_open_positions ?? 6);

  if (mode !== "demo" && mode !== "live") throw new HttpError(422, "Modo inválido.");
  if (mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    throw new HttpError(403, "El entorno LIVE (Dinero Real) está bloqueado en el servidor (ALLOW_LIVE_TRADING != 1).");
  }
  if (side !== "yes" && side !== "no") throw new HttpError(422, "Lado fijo inválido (usa yes o no).");
  const seriesUpper = series_ticker.toUpperCase().trim();
  const enabled_series = normalizeEnabledSeries(b.enabled_series ?? current.enabled_series, seriesUpper);
  const configValidationErr = validateBotConfigInput({
    series_ticker: seriesUpper,
    enabled_series,
    strategy_mode: effective_strategy_mode,
    min_price_cents,
    max_price_cents,
    min_minutes_left,
    max_minutes_left,
    contracts_per_trade,
    poll_interval_sec,
    max_daily_spend_usd,
    max_trades_per_market,
    kelly_fraction,
    rsi_oversold,
    rsi_overbought,
    trade_start_hour,
    trade_end_hour,
    tp_cents,
    sl_cents,
    min_edge_cents,
    max_spread_cents,
    min_atr_pct,
    max_atr_pct,
    maker_timeout_sec,
    ioc_fallback_max_drift_cents,
    reentry_cooldown_sec,
    max_daily_loss_usd,
    max_daily_profit_usd,
    ai_min_confidence,
    multi_series_scan,
    max_total_open_positions,
    sizing_mode,
    order_size_pct,
    order_size_usd,
    max_order_usd,
    liquidity_guard_mode,
    max_book_impact_cents,
    manual_pos_sl_mode,
    endgame_size_mult,
    midround_min_minutes,
    midround_min_strike_atr,
    max_daily_trades_per_series,
    trailing_lock_activate_usd,
    trailing_lock_keep_pct,
    parity_arb_max_combined_cents,
    parity_arb_allocation_pct,
    edge_min_maker_cents,
    edge_min_taker_cents,
    anti_slippage_min_edge_cents,
    price_floor_maker_cents,
    price_floor_taker_cents,
    panic_threshold_cents,
    panic_window_sec,
    panic_min_time_remaining_sec,
    cooldown_markets_after_loss,
    shadow_vpin_toxic_threshold,
    shadow_maker_queue_penetration_cents,
  });
  if (configValidationErr) {
    throw new HttpError(422, configValidationErr);
  }

  const totpCfgState = getUserTotpState(user.id);
  if (mode === "live" && user.role === "admin" && !totpCfgState.enabled) {
    throw new HttpError(
      403,
      "Seguridad Admin LIVE: debes habilitar 2FA (Authenticator) en Configuración antes de activar o guardar el modo LIVE."
    );
  }
  if (current.mode !== "live" && mode === "live" && totpCfgState.enabled) {
    const codeLive = String(b.totp_code_live || "").trim();
    if (!verifyTotpCode(totpCfgState.secret, codeLive)) {
      throw new HttpError(
        422,
        "Protección 2FA activa: ingresa tu código Authenticator de 6 dígitos en la sección 1 para cambiar a modo LIVE."
      );
    }
  }
  const rawNtfy = String(b.ntfy_topic ?? current.ntfy_topic ?? "").trim();
  const cleanNtfy = rawNtfy === "" ? "" : /^[a-zA-Z0-9_-]{3,64}$/.test(rawNtfy) ? rawNtfy : current.ntfy_topic || "";

  const hasDualBody =
    b.demo_api_key_id !== undefined ||
    b.demo_private_key_pem !== undefined ||
    b.live_api_key_id !== undefined ||
    b.live_private_key_pem !== undefined;

  const demo_api_key_id = b.demo_api_key_id !== undefined ? String(b.demo_api_key_id).trim() : undefined;
  const demo_private_key_pem = b.demo_private_key_pem !== undefined ? String(b.demo_private_key_pem).trim() : undefined;
  const live_api_key_id = b.live_api_key_id !== undefined ? String(b.live_api_key_id).trim() : undefined;
  const live_private_key_pem = b.live_private_key_pem !== undefined ? String(b.live_private_key_pem).trim() : undefined;

  let blocked_hours_by_series: Record<string, number[]> | undefined;
  if (b.blocked_hours_by_series !== undefined) {
    if (typeof b.blocked_hours_by_series === "string") {
      const trimmedHours = b.blocked_hours_by_series.trim();
      if (!trimmedHours) {
        blocked_hours_by_series = {};
      } else {
        let parsedHours: unknown;
        try {
          parsedHours = JSON.parse(trimmedHours);
        } catch {
          throw new HttpError(422, 'Horas bloqueadas por serie: JSON inválido (ej. {"KXBTC15M":[2,3]}).');
        }
        const cleanHours = sanitizeBlockedHoursMap(parsedHours);
        if (!cleanHours) {
          throw new HttpError(422, 'Horas bloqueadas por serie debe ser un objeto JSON válido (ej. {"KXBTC15M":[2,3]}).');
        }
        blocked_hours_by_series = cleanHours;
      }
    } else {
      const cleanHours = sanitizeBlockedHoursMap(b.blocked_hours_by_series);
      if (!cleanHours) {
        throw new HttpError(422, 'Horas bloqueadas por serie debe ser un objeto válido (ej. {"KXBTC15M":[2,3]}).');
      }
      blocked_hours_by_series = cleanHours;
    }
  }

  const scale_out_50_enabled = reqFlag("scale_out_50_enabled", current.scale_out_50_enabled ?? 1);
  const trailing_equity_lock_enabled = reqFlag("trailing_equity_lock_enabled", current.trailing_equity_lock_enabled ?? 1);
  const macro_news_pause_enabled = reqFlag("macro_news_pause_enabled", current.macro_news_pause_enabled ?? 1);

  saveConfig(
    {
      tp_cents,
      sl_cents,
      mode,
      ...(hasDualBody
        ? {
            demo_api_key_id,
            demo_private_key_pem,
            live_api_key_id,
            live_private_key_pem,
          }
        : {
            api_key_id: api_key_id.trim(),
            private_key_pem: private_key_pem.trim(),
          }),
      series_ticker: seriesUpper,
      strategy_mode: effective_strategy_mode,
      side,
      rsi_overbought,
      rsi_oversold,
      min_price_cents,
      max_price_cents,
      min_minutes_left,
      max_minutes_left,
      contracts_per_trade,
      max_daily_spend_usd,
      max_trades_per_market,
      max_daily_trades_per_series,
      dynamic_trades_by_volatility: reqFlag("dynamic_trades_by_volatility", current.dynamic_trades_by_volatility ?? 1),
      poll_interval_sec: Number(Math.max(0.5, Math.min(300, poll_interval_sec)).toFixed(2)),
      min_edge_cents,
      max_spread_cents,
      use_kelly,
      kelly_fraction,
      min_atr_pct,
      max_atr_pct: Math.max(0.0, max_atr_pct),
      max_daily_loss_usd: Math.max(0.0, max_daily_loss_usd),
      max_daily_profit_usd: Math.max(0.0, max_daily_profit_usd),
      reentry_cooldown_sec,
      maker_entry,
      maker_timeout_sec,
      ioc_fallback_max_drift_cents,
      trade_start_hour,
      trade_end_hour,
      auto_schedule_start: reqFlag("auto_schedule_start", current.auto_schedule_start ?? 1),
      prob_model,
      ai_min_confidence,
      ntfy_topic: cleanNtfy,
      auto_select_profile,
      multi_series_scan,
      enabled_series,
      max_total_open_positions,
      sizing_mode,
      order_size_pct,
      order_size_usd,
      max_order_usd,
      liquidity_guard_mode,
      max_book_impact_cents: Math.trunc(max_book_impact_cents),
      manual_pos_sl_mode,
      strike_shield_enabled,
      auto_endgame_harvest,
      endgame_size_mult,
      scale_out_50_enabled,
      trailing_equity_lock_enabled,
      trailing_lock_activate_usd,
      trailing_lock_keep_pct,
      macro_news_pause_enabled,
      ...(blocked_hours_by_series !== undefined ? { blocked_hours_by_series } : {}),
      smart_maker_first_enabled: reqFlag("smart_maker_first_enabled", current.smart_maker_first_enabled ?? 1),
      btc_lead_lag_enabled: reqFlag("btc_lead_lag_enabled", current.btc_lead_lag_enabled ?? 1),
      theta_cliff_stop_enabled: reqFlag("theta_cliff_stop_enabled", current.theta_cliff_stop_enabled ?? 1),
      streak_accelerator_enabled: reqFlag("streak_accelerator_enabled", current.streak_accelerator_enabled ?? 1),
      runner_smart_harvest_enabled: reqFlag("runner_smart_harvest_enabled", current.runner_smart_harvest_enabled ?? 1),
      midround_gamma_shield_enabled,
      midround_min_minutes: Number(midround_min_minutes.toFixed(2)),
      midround_min_strike_atr: Number(midround_min_strike_atr.toFixed(3)),
      copilot_endgame_only,
      auto_scale_daily_locks: reqFlag("auto_scale_daily_locks", current.auto_scale_daily_locks ?? 0),
      pre_endgame_discount_enabled: reqFlag("pre_endgame_discount_enabled", current.pre_endgame_discount_enabled ?? 1),
      winner_endgame_addons_enabled: reqFlag("winner_endgame_addons_enabled", current.winner_endgame_addons_enabled ?? 1),
      elastic_tp_enabled: reqFlag("elastic_tp_enabled", current.elastic_tp_enabled ?? 0),
      endgame_maker_snipe_enabled: reqFlag("endgame_maker_snipe_enabled", current.endgame_maker_snipe_enabled ?? 1),
      ml_model_enabled: reqFlag("ml_model_enabled", current.ml_model_enabled ?? 0),
      parity_arb_enabled,
      parity_arb_max_combined_cents,
      parity_arb_allocation_pct: Number(parity_arb_allocation_pct.toFixed(1)),
      overnight_guard_enabled,
      sprint2_calibrator_enabled,
      sprint2_phase_a_maker_enabled,
      sprint2_phase_d_twap_enabled,
      sprint2_markout_logging_enabled,
      sprint2_silence_demo_503_in_live,
      sprint2_strict_price_floor_enabled,
      sprint2_eth_stricter_filter_enabled,
      sprint2_isolate_gemini_exits_enabled,
      sprint2_staged_exit_enabled,
      edge_min_maker_cents,
      edge_min_taker_cents,
      anti_slippage_min_edge_cents,
      price_floor_maker_cents,
      price_floor_taker_cents,
      use_calibrated_prob_live,
      panic_fade_enabled,
      panic_fade_shadow_enabled,
      panic_threshold_cents,
      panic_window_sec,
      panic_min_time_remaining_sec,
      cooldown_markets_after_loss,
      shadow_ofi_vpin_enabled,
      shadow_as_binary_maker_enabled,
      shadow_vpin_toxic_threshold,
      shadow_maker_queue_penetration_cents,
      hold_to_settlement_shadow_enabled,
      weekend_auto_schedule: (() => {
        // Unchecked checkboxes are not submitted: when the form marks the field as present, absence means OFF.
        if (b.weekend_auto_schedule_present !== undefined) {
          const raw = Array.isArray(b.weekend_auto_schedule) ? b.weekend_auto_schedule[b.weekend_auto_schedule.length - 1] : b.weekend_auto_schedule;
          const s = String(raw ?? "").trim().toLowerCase();
          return s === "1" || s === "true" || s === "on" ? 1 : 0;
        }
        return reqFlag("weekend_auto_schedule", current.weekend_auto_schedule ?? 0);
      })(),
      ...(b.telegram_chat_id !== undefined ? { telegram_chat_id: String(b.telegram_chat_id || "").trim() } : {}),
      ...(b.clear_telegram_token === "1"
        ? { telegram_bot_token: "" }
        : b.telegram_bot_token !== undefined &&
          String(b.telegram_bot_token).trim() !== "" &&
          String(b.telegram_bot_token).trim() !== "********"
        ? { telegram_bot_token: String(b.telegram_bot_token).trim() }
        : {}),
    },
    user.id
  );

  COPILOT_CACHE.delete(user.id);
  clearPreviewAnalysisCacheForUser(user.id);
  const bCfg = botManager.getBot(user.id);
  if (current.mode !== mode) {
    // Use 7-day lookback when switching mode so recent LIVE fills/settlements are imported instead of discarded
    saveConfig({ settlements_since_ts: new Date(Date.now() - 7 * 86400_000).toISOString() }, user.id);
    bCfg.lastSettlementSync = 0;
    bCfg.lastBalance = null;
    bCfg.lastBalanceTs = 0;
    bCfg.lastIdleSync = 0;
    // Never stop the bot on config/mode save — seamlessly switch mode context and keep running unless user stops it
    if (bCfg.running) {
      logEvent("INFO", `Entorno actualizado en caliente (${current.mode.toUpperCase()} -> ${mode.toUpperCase()}) sin cerrar el bot.`, user.id);
    }
  }
  const updatedAfterSave = getConfig(user.id);
  bCfg.reloadConfig(updatedAfterSave);
  if (!trailing_equity_lock_enabled && bCfg.trailingLockHitDay) {
    bCfg.trailingLockHitDay = "";
    bCfg.autoCloseOnlyDay = "";
    bCfg.autoCloseOnlySource = "";
    bCfg.closeOnly = false;
    bCfg.pauseReason = "";
    bCfg.persistRiskState(updatedAfterSave.mode);
  }
  if (!macro_news_pause_enabled && (bCfg.pauseReason || "").includes("Noticias Macro")) {
    bCfg.pauseReason = "";
  }
  if (bCfg.running) {
    botManager.stopDuplicateKeyBots(user.id, updatedAfterSave.mode, updatedAfterSave.api_key_id);
  }
  // Trigger schedule supervisor immediately in non-test runtime so if schedule limits & API keys are satisfied (and user didn't stop it), it auto-starts right away
  if (process.env.NODE_ENV !== "test") {
    try {
      botManager.superviseOnce();
    } catch {}
  }
  const changedSummary: string[] = [];
  if (current.edge_min_maker_cents !== edge_min_maker_cents) changedSummary.push(`edgeMaker:${edge_min_maker_cents}¢`);
  if (current.edge_min_taker_cents !== edge_min_taker_cents) changedSummary.push(`edgeTaker:${edge_min_taker_cents}¢`);
  if (current.anti_slippage_min_edge_cents !== anti_slippage_min_edge_cents) changedSummary.push(`antiSlipEdge:${anti_slippage_min_edge_cents}¢`);
  if (current.price_floor_maker_cents !== price_floor_maker_cents) changedSummary.push(`floorMaker:${price_floor_maker_cents}¢`);
  if (current.price_floor_taker_cents !== price_floor_taker_cents) changedSummary.push(`floorTaker:${price_floor_taker_cents}¢`);
  if (current.max_daily_spend_usd !== max_daily_spend_usd) changedSummary.push(`gastoDia:$${max_daily_spend_usd.toFixed(2)}`);
  if (current.max_daily_loss_usd !== max_daily_loss_usd) changedSummary.push(`lossDia:$${max_daily_loss_usd.toFixed(2)}`);
  if (current.contracts_per_trade !== contracts_per_trade) changedSummary.push(`lote:${contracts_per_trade}ct`);
  if (current.maker_entry !== maker_entry) changedSummary.push(`maker:${maker_entry}`);
  if (current.scale_out_50_enabled !== scale_out_50_enabled) changedSummary.push(`scaleOut50:${scale_out_50_enabled}`);
  if (current.trailing_equity_lock_enabled !== trailing_equity_lock_enabled) changedSummary.push(`trailLock:${trailing_equity_lock_enabled}`);
  if (current.macro_news_pause_enabled !== macro_news_pause_enabled) changedSummary.push(`macroPause:${macro_news_pause_enabled}`);
  if (current.sprint2_phase_a_maker_enabled !== sprint2_phase_a_maker_enabled) changedSummary.push(`s2PhaseA:${sprint2_phase_a_maker_enabled}`);
  if (current.sprint2_phase_d_twap_enabled !== sprint2_phase_d_twap_enabled) changedSummary.push(`s2PhaseD:${sprint2_phase_d_twap_enabled}`);
  if (current.sprint2_calibrator_enabled !== sprint2_calibrator_enabled) changedSummary.push(`s2Calib:${sprint2_calibrator_enabled}`);
  if (current.sprint2_eth_stricter_filter_enabled !== sprint2_eth_stricter_filter_enabled) changedSummary.push(`s2Eth:${sprint2_eth_stricter_filter_enabled}`);
  if (current.use_calibrated_prob_live !== use_calibrated_prob_live) changedSummary.push(`plattLive:${use_calibrated_prob_live}`);
  if (current.panic_fade_enabled !== panic_fade_enabled) changedSummary.push(`panicLive:${panic_fade_enabled}`);
  if (current.panic_fade_shadow_enabled !== panic_fade_shadow_enabled) changedSummary.push(`panicShadow:${panic_fade_shadow_enabled}`);
  if (current.panic_threshold_cents !== panic_threshold_cents) changedSummary.push(`panicThr:${panic_threshold_cents}¢`);
  if (current.panic_window_sec !== panic_window_sec) changedSummary.push(`panicWin:${panic_window_sec}s`);
  if (current.panic_min_time_remaining_sec !== panic_min_time_remaining_sec) changedSummary.push(`panicMinRem:${panic_min_time_remaining_sec}s`);
  if (current.cooldown_markets_after_loss !== cooldown_markets_after_loss) changedSummary.push(`lossCoolMkts:${cooldown_markets_after_loss}`);
  if (current.shadow_ofi_vpin_enabled !== shadow_ofi_vpin_enabled) changedSummary.push(`shadowOfiVpin:${shadow_ofi_vpin_enabled}`);
  if (current.shadow_as_binary_maker_enabled !== shadow_as_binary_maker_enabled) changedSummary.push(`shadowAsMaker:${shadow_as_binary_maker_enabled}`);
  if (current.shadow_vpin_toxic_threshold !== shadow_vpin_toxic_threshold) changedSummary.push(`shadowVpinThr:${shadow_vpin_toxic_threshold}`);
  if (current.shadow_maker_queue_penetration_cents !== shadow_maker_queue_penetration_cents) changedSummary.push(`shadowQueuePen:${shadow_maker_queue_penetration_cents}¢`);
  if (current.hold_to_settlement_shadow_enabled !== hold_to_settlement_shadow_enabled) changedSummary.push(`holdSettleShadow:${hold_to_settlement_shadow_enabled}`);
  recordAudit(
    user.id,
    user.email,
    "CONFIG_SAVE",
    seriesUpper,
    `Modo: ${mode} | Motor: ${effective_strategy_mode} | Prob: ${prob_model} | Base: ${contracts_per_trade} ct | Límite gasto: $${max_daily_spend_usd.toFixed(2)} | Edge M/T/Slip: ${edge_min_maker_cents}/${edge_min_taker_cents}/${anti_slippage_min_edge_cents}¢ | Piso M/T: ${price_floor_maker_cents}/${price_floor_taker_cents}¢${changedSummary.length ? ` | Cambios: ${changedSummary.join(", ")}` : ""}`,
    clientIp(req)
  );
  if (req.headers.accept && String(req.headers.accept).includes("application/json")) {
    res.json({ ok: true, config: sanitizeConfigForClient(updatedAfterSave) });
    return;
  }
  const returnTab = String(b.return_tab || "").trim();
  if (returnTab === "apis") {
    res.redirect(303, "/?flash_ok=Credenciales+y+entorno+actualizados&go_tab=apis");
    return;
  }
  res.redirect(303, "/?flash_ok=Configuraci%C3%B3n+guardada+correctamente&go_tab=config");
});

app.post("/start", (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    throw new HttpError(402, "Tu suscripción venció o está pendiente. Activa un plan mensual o anual para iniciar el bot.");
  }
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    const msg = encodeURIComponent("Primero configura tu API Key ID y Clave Privada PEM en Ajustes.");
    res.redirect(303, `/?flash_err=${msg}&go_tab=ajustes`);
    return;
  }
  if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    throw new HttpError(403, "Trading LIVE bloqueado en el servidor.");
  }
  if (cfg.mode === "live" && user.role === "admin" && !getUserTotpState(user.id).enabled) {
    throw new HttpError(
      403,
      "Seguridad Admin LIVE: debes habilitar 2FA (Authenticator) en Configuración antes de iniciar el bot en LIVE."
    );
  }
  botManager.stopDuplicateKeyBots(user.id, cfg.mode, cfg.api_key_id);
  botManager.getBot(user.id).start();
  recordAudit(user.id, user.email, "BOT_START", "", `Modo: ${cfg.mode} | Estrategia: ${cfg.strategy_mode}`, clientIp(req));
  res.redirect(303, "/?flash_ok=Bot+iniciado+correctamente");
});

app.post("/api/bot/multi-series", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const nextVal =
    req.body?.enabled !== undefined
      ? req.body.enabled
        ? 1
        : 0
      : Number(cfg.multi_series_scan || 0)
        ? 0
        : 1;
  let maxPos = Math.max(1, Math.min(HARD_MAX_SIMULTANEOUS_POSITIONS, Math.trunc(Number(cfg.max_total_open_positions || 6))));
  if (req.body?.max_total_open_positions !== undefined) {
    const mpParsed = parseStrictInt(req.body.max_total_open_positions, {
      min: 1,
      max: HARD_MAX_SIMULTANEOUS_POSITIONS,
      label: "Máximo de posiciones simultáneas",
    });
    if (!mpParsed.ok) {
      res.status(400).json({ ok: false, error: mpParsed.error });
      return;
    }
    maxPos = mpParsed.value;
  }
  const nextEnabledSeries =
    req.body?.enabled_series !== undefined
      ? normalizeEnabledSeries(req.body.enabled_series, cfg.series_ticker)
      : normalizeEnabledSeries(cfg.enabled_series, cfg.series_ticker);

  saveConfig(
    {
      multi_series_scan: nextVal,
      max_total_open_positions: maxPos,
      enabled_series: nextEnabledSeries,
    },
    user.id
  );
  const previewNames = nextEnabledSeries
    .slice(0, 6)
    .map((s) => getKalshi15mSeriesInfo(s).shortLabel)
    .join(", ");
  const extraCnt = Math.max(0, nextEnabledSeries.length - 6);
  const listTxt = extraCnt > 0 ? `${previewNames} +${extraCnt}` : previewNames;
  // Only log to execution feed when on/off toggles or user isn't rapidly clicking individual pills
  if (req.body?.silent_log !== true) {
    logEvent(
      "INFO",
      nextVal === 1
        ? `Operación Multi-Mercado 15m ACTIVA: ${nextEnabledSeries.length} mercados (${listTxt}) · máx ${maxPos} posiciones simultáneas.`
        : `Operación Multi-Mercado DESACTIVADA (operando solo ${cfg.series_ticker} · ${nextEnabledSeries.length} mercados guardados en lista).`,
      user.id
    );
  }
  recordAudit(
    user.id,
    user.email,
    "MULTI_SERIES_TOGGLE",
    nextVal === 1 ? "ON" : "OFF",
    `Series=${nextEnabledSeries.length}, MaxPos=${maxPos}`,
    clientIp(req)
  );
  res.json({
    ok: true,
    multi_series_scan: nextVal,
    enabled_series: nextEnabledSeries,
    max_total_open_positions: maxPos,
    config: sanitizeConfigForClient(getConfig(user.id)),
  });
});

app.post("/stop", (req, res) => {
  const user = getCurrentUser(req);
  botManager.getBot(user.id).stop();
  recordAudit(user.id, user.email, "BOT_STOP", "", "", clientIp(req));
  res.redirect(303, "/?flash_ok=Bot+detenido+correctamente");
});

app.post("/kill", async (req, res) => {
  const user = getCurrentUser(req);
  if (!hasApiKeys(getConfig(user.id))) {
    const msg = encodeURIComponent("Aún no has configurado tus claves API de Kalshi en Ajustes.");
    res.redirect(303, `/?flash_err=${msg}&go_tab=ajustes`);
    return;
  }
  const killRes = await botManager.getBot(user.id).killSwitch();
  recordAudit(user.id, user.email, "KILL_SWITCH", "", killRes.ok ? `Canceladas: ${killRes.cancelled}` : `Error cancelando: ${killRes.error}`, clientIp(req));
  if (!killRes.ok) {
    const errMsg = encodeURIComponent(`Bot detenido, pero falló la cancelación en Kalshi: ${killRes.error || "verifica tus órdenes abiertas"}`);
    res.redirect(303, `/?flash_err=${errMsg}`);
    return;
  }
  res.redirect(303, `/?flash_ok=${encodeURIComponent(`Kill Switch ejecutado (${killRes.cancelled} órdenes canceladas)`)}`);
});

app.post("/logs/clear", (req, res) => {
  const user = getCurrentUser(req);
  clearLogs(user.id);
  res.json({ ok: true });
});

app.post("/trades/clear", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  clearTrades(user.id, cfg.mode);
  const bTr = botManager.getBot(user.id);
  bTr.dailyLossHitDay = "";
  bTr.dailyProfitHitDay = "";
  bTr.dailySpendHitDay = "";
  bTr.trailingLockHitDay = "";
  if (bTr.autoCloseOnlyDay) {
    bTr.closeOnly = false;
    bTr.autoCloseOnlyDay = "";
    bTr.autoCloseOnlySource = "";
  }
  if (
    (bTr.pauseReason || "").includes("Límite") ||
    (bTr.pauseReason || "").includes("Meta diaria") ||
    (bTr.pauseReason || "").includes("Candado")
  ) {
    bTr.pauseReason = "";
  }
  bTr.persistRiskState(cfg.mode);
  res.json({ ok: true });
});

app.post("/api/config/scale-out-toggle", (req, res) => {
  const user = getCurrentUser(req);
  const cur = getConfig(user.id);
  const rawEn = req.body?.enabled;
  const nextVal = rawEn !== undefined
    ? (rawEn === true || rawEn === 1 || rawEn === "1" || String(rawEn).trim().toLowerCase() === "true" ? 1 : 0)
    : Number(cur.scale_out_50_enabled ?? 1) ? 0 : 1;
  saveConfig({ scale_out_50_enabled: nextVal }, user.id);
  logEvent(
    "INFO",
    `Toma Escalonada 50% TP Maker + 50% Runner 100¢: ${nextVal ? "ACTIVADA" : "DESACTIVADA"}.`,
    user.id
  );
  res.json({ ok: true, scale_out_50_enabled: nextVal });
});

app.post("/api/config/trailing-lock", (req, res) => {
  const user = getCurrentUser(req);
  const cur = getConfig(user.id);
  const b = req.body || {};
  const enabled =
    b.enabled !== undefined
      ? Boolean(b.enabled) && String(b.enabled) !== "0" && String(b.enabled) !== "false" ? 1 : 0
      : Number(cur.trailing_equity_lock_enabled ?? 1) ? 0 : 1;
  let activateUsd = Number(cur.trailing_lock_activate_usd ?? 25);
  if (b.activate_usd !== undefined) {
    const actParsed = parseStrictFloat(b.activate_usd, {
      min: 0,
      max: 50_000,
      decimals: 2,
      label: "Activación Candado ($)",
    });
    if (!actParsed.ok) {
      res.status(400).json({ ok: false, error: actParsed.error });
      return;
    }
    activateUsd = actParsed.value;
  }
  let keepPct = Number(cur.trailing_lock_keep_pct ?? 65);
  if (b.keep_pct !== undefined) {
    const keepParsed = parseStrictFloat(b.keep_pct, {
      min: 20,
      max: 95,
      decimals: 1,
      label: "Porcentaje guardado (%)",
    });
    if (!keepParsed.ok) {
      res.status(400).json({ ok: false, error: keepParsed.error });
      return;
    }
    keepPct = keepParsed.value;
  }
  saveConfig(
    {
      trailing_equity_lock_enabled: enabled,
      trailing_lock_activate_usd: activateUsd,
      trailing_lock_keep_pct: keepPct,
    },
    user.id
  );
  const botInst = botManager.getBot(user.id);
  if (!enabled && botInst.trailingLockHitDay) {
    botInst.trailingLockHitDay = "";
    botInst.autoCloseOnlyDay = "";
    botInst.autoCloseOnlySource = "";
    botInst.closeOnly = false;
    botInst.pauseReason = "";
    botInst.persistRiskState();
  } else {
    botInst.reconcileDailyLimits(getConfig(user.id));
  }
  const snap = botInst.getTrailingLockSnapshot(getConfig(user.id));
  logEvent("INFO", `Candado Ganancias Diarias: ${enabled ? `ON (activa +$${activateUsd} · protege ${keepPct}%)` : "OFF"}.`, user.id);
  res.json({ ok: true, trailing_lock: snap });
});

app.post("/api/config/macro-pause-toggle", (req, res) => {
  const user = getCurrentUser(req);
  const cur = getConfig(user.id);
  const rawEn = req.body?.enabled;
  const nextVal = rawEn !== undefined
    ? (rawEn === true || rawEn === 1 || rawEn === "1" || String(rawEn).trim().toLowerCase() === "true" ? 1 : 0)
    : Number(cur.macro_news_pause_enabled ?? 1) ? 0 : 1;
  saveConfig({ macro_news_pause_enabled: nextVal }, user.id);
  const botInst = botManager.getBot(user.id);
  if (!nextVal && (botInst.pauseReason || "").includes("Noticias Macro")) {
    botInst.pauseReason = "";
  }
  const snap = botInst.getMacroCalendarSnapshot(getConfig(user.id));
  logEvent("INFO", `Escudo Noticias Macro EE. UU. (NFP/CPI/FOMC/EIA): ${nextVal ? "ON" : "OFF"}.`, user.id);
  res.json({ ok: true, macro_calendar: snap });
});

app.post("/api/config/toggle-series-hour", (req, res) => {
  const user = getCurrentUser(req);
  const series = String(req.body?.series || "").trim().toUpperCase();
  const hourParsed = parseStrictInt(req.body?.hour, { min: 0, max: 23, label: "Hora (0–23)" });
  if (!series || !VALID_15M_SERIES_SET.has(series) || !hourParsed.ok) {
    res.status(400).json({ ok: false, error: hourParsed.error || "Serie u hora (0–23) inválida." });
    return;
  }
  const hour = hourParsed.value;
  const cur = getConfig(user.id);
  const map: Record<string, number[]> = { ...(cur.blocked_hours_by_series || {}) };
  const list = new Set<number>(Array.isArray(map[series]) ? map[series] : []);
  let blocked: boolean;
  if (list.has(hour)) {
    list.delete(hour);
    blocked = false;
  } else {
    list.add(hour);
    blocked = true;
  }
  if (list.size === 0) {
    delete map[series];
  } else {
    map[series] = Array.from(list).sort((a, b) => a - b);
  }
  saveConfig({ blocked_hours_by_series: map }, user.id);
  logEvent(
    "INFO",
    `Mapa de Calor 24h: hora ${String(hour).padStart(2, "0")}:00 en ${series} ${blocked ? "BLOQUEADA" : "HABILITADA"}.`,
    user.id
  );
  res.json({ ok: true, series, hour, blocked, blocked_hours_by_series: map });
});

app.get("/api/trades/:id/postmortem", async (req, res) => {
  const user = getCurrentUser(req);
  const idParsed = parseStrictInt(req.params.id, { min: 1, max: 1_000_000_000, label: "ID de operación" });
  const clicked = idParsed.ok ? getTradeByIdForUser(idParsed.value, user.id) : null;
  if (!clicked) {
    res.status(404).json({ ok: false, error: "Operación no encontrada." });
    return;
  }
  const ticker = clicked.ticker;
  const series = String(ticker || "").split("-")[0].toUpperCase();
  const sInfo = getKalshi15mSeriesInfo(series);
  const roundLegs = getTradesByTickerForUser(ticker, user.id, clicked.mode);

  const entryLeg = roundLegs.find((r) => !isClosedTradeSide(r.side)) || clicked;
  const exitLegs = roundLegs.filter((r) => isClosedTradeSide(r.side));
  const totalExitPnl = Number(exitLegs.reduce((acc, r) => acc + extractTradePnlUsd(r), 0).toFixed(2));
  const entrySide: "yes" | "no" = String(entryLeg.side || "").toLowerCase().includes("no") ? "no" : "yes";
  const entryPx = Math.max(1, Math.min(99, Math.trunc(Number(entryLeg.price_cents || 50))));
  const entryCt = Math.max(1, Math.trunc(Number(entryLeg.contracts || 1)));
  const entryMs = Date.parse(entryLeg.created_at || clicked.created_at || "");

  // Infer settlement outcome if round settled or exited decisively
  let inferredWonAt100: boolean | null = null;
  for (const xl of exitLegs) {
    const sUp = String(xl.side || "").toUpperCase();
    if (sUp.includes("SETTLE WIN")) inferredWonAt100 = true;
    else if (sUp.includes("SETTLE LOSS")) inferredWonAt100 = false;
  }
  const holdToWinNetUsd = Number((((100 - entryPx - kalshiTakerFeeCents(entryPx)) * entryCt) / 100).toFixed(2));
  const holdToLossNetUsd = Number((((-entryPx - kalshiTakerFeeCents(entryPx)) * entryCt) / 100).toFixed(2));

  // Fetch recent 1m candles if trade occurred within the available history window
  let replayCandles: Array<{ ts: number; open: number; high: number; low: number; close: number }> = [];
  if (Number.isFinite(entryMs) && Date.now() - entryMs <= 24 * 3600_000) {
    try {
      const [, rawCandles] = await fetchCandles1m(series, 240);
      const startSec = Math.floor((entryMs - 16 * 60_000) / 1000);
      const endSec = Math.floor((entryMs + 18 * 60_000) / 1000);
      replayCandles = rawCandles
        .filter((c) => Number(c.ts) >= startSec && Number(c.ts) <= endSec)
        .map((c) => ({ ts: c.ts, open: c.open, high: c.high, low: c.low, close: c.close }));
    } catch {}
  }

  const lastExitLeg = exitLegs.length > 0 ? exitLegs[exitLegs.length - 1] : null;
  const exitMs = lastExitLeg ? Date.parse(lastExitLeg.created_at || "") : null;
  const excursion = computeTradeExcursionMetrics({
    candles: replayCandles,
    entrySide,
    entryTsMs: entryMs,
    exitTsMs: exitMs !== null && Number.isFinite(exitMs) ? exitMs : null,
    realizedPnlUsd: totalExitPnl,
    holdToWinNetUsd,
  });

  res.json({
    ok: true,
    ticker,
    series,
    short_label: sInfo.shortLabel,
    price_decimals: sInfo.priceDecimals ?? 2,
    clicked_trade: clicked,
    entry_leg: entryLeg,
    exit_legs: exitLegs,
    entry_side: entrySide,
    entry_cents: entryPx,
    entry_contracts: entryCt,
    realized_pnl_usd: totalExitPnl,
    inferred_settled_win: inferredWonAt100,
    counterfactual_win_100_usd: holdToWinNetUsd,
    counterfactual_loss_0_usd: holdToLossNetUsd,
    model_probs: entryLeg.model_probs || null,
    predicted_prob_yes: entryLeg.predicted_prob_yes ?? null,
    candles_1m: replayCandles,
    excursion,
  });
});

app.post("/api/alerts/telegram-test", async (req, res) => {
  const user = getCurrentUser(req);
  const cur = getConfig(user.id);
  const rawToken = String(req.body?.telegram_bot_token ?? "").trim();
  const token =
    rawToken && rawToken !== "********"
      ? rawToken
      : String(cur.telegram_bot_token || (user.id === 1 ? process.env.TELEGRAM_BOT_TOKEN || "" : "")).trim();
  const chatId = String(
    req.body?.telegram_chat_id ?? cur.telegram_chat_id ?? (user.id === 1 ? process.env.TELEGRAM_CHAT_ID || "" : "")
  ).trim();

  if (!token || !chatId) {
    res.status(400).json({
      ok: false,
      error: "Ingresa el Bot Token (de @BotFather) y tu Chat ID numérico de Telegram.",
    });
    return;
  }
  if (!/^\d{6,15}:[A-Za-z0-9_-]{20,}$/.test(token)) {
    res.status(400).json({
      ok: false,
      error: "Formato de Token incompleto: debe incluir el ID numérico inicial seguido de ':' (ejemplo: 1234567890:AAH...).",
    });
    return;
  }

  const b = botManager.getBot(user.id);
  const sendRes = await sendTelegramMessage({
    botToken: token,
    chatId,
    htmlText:
      `✅ <b>Kalshi Quant Pro — Telegram Conectado</b>\n` +
      `Modo activo: <b>${cur.mode.toUpperCase()}</b> · Saldo: <b>$${Number(b.lastBalance ?? 0).toFixed(2)} USD</b>\n` +
      `Recibirás cada compra, TP, SL, Liquidación y Candado Diario aquí con botones de control remoto.`,
    withButtons: true,
  });
  if (!sendRes.ok) {
    res.status(400).json({ ok: false, error: `Telegram rechazó el envío: ${sendRes.error}` });
    return;
  }
  saveConfig({ telegram_bot_token: token, telegram_chat_id: chatId }, user.id);
  logEvent("INFO", `Bot de Telegram conectado y verificado (Chat ID ${chatId}).`, user.id);
  res.json({ ok: true, chat_id: chatId });
});

app.get("/api/analytics", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  if (hasApiKeys(cfg)) {
    try {
      const b = botManager.getBot(user.id);
      const client = b.getClient(cfg);
      await b.syncKalshiHistory(client, cfg, false);
    } catch {}
  }
  const summary = getAnalyticsSummary(cfg.mode, user.id);
  const allModeTrades = getAllTradesSnapshot(cfg.mode, user.id);
  const shadowComparison = buildShadowStrategyComparison(
    allModeTrades,
    cfg.mode,
    user.id,
    cfg.strategy_mode
  );
  const markoutSummary = botManager.getBot(user.id).getSprint2MarkoutSummary(25);
  res.json({
    ...summary,
    shadow_comparison: shadowComparison,
    markout_summary: markoutSummary,
    mode: cfg.mode,
    blocked_hours_by_series: cfg.blocked_hours_by_series || {},
    trades: getRecentTrades(60, user.id, cfg.mode),
  });
});

app.post("/api/analytics/what-if", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const allModeTrades = getAllTradesSnapshot(cfg.mode, user.id);
  const sim = simulateWhatIfOnTrades(allModeTrades, cfg.mode, user.id, {
    origin_filter: body.origin_filter,
    series_filter: body.series_filter,
    exclude_losing_series: Boolean(body.exclude_losing_series),
    exclude_losing_hours: Boolean(body.exclude_losing_hours),
    sim_sl_cap_cents: Number(body.sim_sl_cap_cents || 0),
    sim_maker_fees: Boolean(body.sim_maker_fees),
  });
  res.json({ ok: true, ...sim });
});

app.get("/api/analytics/calibration-status", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const b = botManager.getBot(user.id);
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
  const report = b.getSprint2CalibrationReport(forceRefresh);
  res.json({
    ok: true,
    calibrator_enabled: Number(cfg.sprint2_calibrator_enabled ?? 0) === 1,
    phase_a_maker_enabled: Number(cfg.sprint2_phase_a_maker_enabled ?? 0) === 1,
    phase_d_twap_enabled: Number(cfg.sprint2_phase_d_twap_enabled ?? 0) === 1,
    strict_price_floor_enabled: Number(cfg.sprint2_strict_price_floor_enabled ?? 1) === 1,
    eth_stricter_filter_enabled: Number(cfg.sprint2_eth_stricter_filter_enabled ?? 0) === 1,
    isolate_gemini_exits_enabled: Number(cfg.sprint2_isolate_gemini_exits_enabled ?? 1) === 1,
    staged_exit_enabled: Number(cfg.sprint2_staged_exit_enabled ?? 1) === 1,
    report,
  });
});

app.get("/api/analytics/markouts", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const b = botManager.getBot(user.id);
  const limit = Math.max(1, Math.min(200, Number(req.query.limit || 30) || 30));
  res.json({
    ok: true,
    markout_logging_enabled: Number(cfg.sprint2_markout_logging_enabled ?? 1) !== 0,
    summary: b.getSprint2MarkoutSummary(limit),
  });
});

app.get("/api/analytics/platt-calibration", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const b = botManager.getBot(user.id);
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
  const includeMlBackfill = req.query.include_ml !== "0" && req.query.include_ml !== "false";
  const rawFwd = String(req.query.forward_split_ts || "").trim();
  const parsedFwd = rawFwd ? Date.parse(rawFwd) || Number(rawFwd) : NaN;
  const forwardSplitTsMs = Number.isFinite(parsedFwd) && parsedFwd > 0 ? parsedFwd : undefined;
  const report = b.getPlattCalibrationReport(forceRefresh, {
    forwardSplitTsMs,
    includeMlBackfillAux: includeMlBackfill,
  });
  res.json({
    ok: true,
    use_calibrated_prob_live: Number(cfg.use_calibrated_prob_live ?? 0) === 1,
    report,
  });
});

app.get("/api/analytics/panic-fade-shadow", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const b = botManager.getBot(user.id);
  const limit = Math.max(1, Math.min(200, Number(req.query.limit || 30) || 30));
  res.json({
    ok: true,
    config: {
      panic_fade_enabled: Number(cfg.panic_fade_enabled ?? 0) === 1,
      panic_fade_shadow_enabled: Number(cfg.panic_fade_shadow_enabled ?? 1) !== 0,
      panic_threshold_cents: Number(cfg.panic_threshold_cents ?? 4),
      panic_window_sec: Number(cfg.panic_window_sec ?? 30),
      panic_min_time_remaining_sec: Number(cfg.panic_min_time_remaining_sec ?? 180),
      cooldown_markets_after_loss: Number(cfg.cooldown_markets_after_loss ?? 3),
    },
    summary: b.getPanicFadeShadowSummary(limit),
  });
});

app.get("/api/analytics/hold-to-settlement-shadow", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const b = botManager.getBot(user.id);
  const limit = Math.max(1, Math.min(100, Number(req.query.limit || 20) || 20));
  const rawMode = String(req.query.mode || cfg.mode || "live").trim().toLowerCase();
  const mode: "live" | "demo" | "all" =
    rawMode === "all" ? "all" : rawMode === "demo" ? "demo" : "live";
  res.json({
    ok: true,
    mode,
    config: {
      hold_to_settlement_shadow_enabled: Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0,
    },
    summary: b.getHoldToSettlementShadowSummary(mode, limit),
  });
});

app.post("/api/trades/sync", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Configura tu API Key ID y Clave Privada PEM para sincronizar historial desde Kalshi." });
    return;
  }
  try {
    const b = botManager.getBot(user.id);
    const client = b.getClient(cfg);
    const manualResync = Boolean(req.body && req.body.manual_resync);
    const synced = await b.syncKalshiHistory(client, cfg, true, { manualResyncIfEmpty: manualResync });
    const trades = getRecentTrades(60, user.id, cfg.mode);
    const analytics = getAnalyticsSummary(cfg.mode, user.id);
    res.json({ ok: true, synced, imported: synced, total_trades: trades.length, mode: cfg.mode, trades, analytics });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: formatKalshiErrorMessage(e) });
  }
});

app.get("/api/export/trades.csv", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const reqMode = String(req.query.mode || cfg.mode || "demo").trim().toLowerCase();
  const exportMode = reqMode === "live" || reqMode === "demo" ? reqMode : cfg.mode;
  const rows = getAllTradesForCsv(exportMode, 2000, user.id);
  const cols = ["id", "created_at", "mode", "strategy_mode", "ticker", "side", "contracts", "price_cents", "cost_usd", "pnl_usd", "status", "reason", "client_order_id"];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => toCsvCell((r as any)[c])).join(","));
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="kalshi_trades_${exportMode}.csv"`);
  res.status(200).send(lines.join("\n"));
});

app.get("/api/export/logs.csv", (req, res) => {
  const user = getCurrentUser(req);
  const level = String(req.query.level || "").trim().toUpperCase();
  const q = String(req.query.q || "").trim();
  const rows = getFilteredLogs(1000, user.id, level, q);
  const cols = ["id", "created_at", "level", "message"];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => toCsvCell((r as any)[c])).join(","));
  }
  const suffix = level && level !== "ALL" ? `_${level.toLowerCase()}` : "";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="kalshi_logs${suffix}.csv"`);
  res.status(200).send(lines.join("\n"));
});

app.post("/api/alerts/test", async (req, res) => {
  const user = getCurrentUser(req);
  const topicOverride = req.body?.ntfy_topic !== undefined ? String(req.body.ntfy_topic).trim() : undefined;
  if (topicOverride && /^[a-zA-Z0-9_-]{3,64}$/.test(topicOverride)) {
    saveConfig({ ntfy_topic: topicOverride }, user.id);
  }
  const [ntfyRes, wpRes] = await Promise.all([
    topicOverride || (getConfig(user.id).ntfy_topic || "").trim()
      ? sendTestPhoneNotification(user.id, topicOverride)
      : Promise.resolve({ ok: false, error: "" }),
    dispatchUserWebPush(
      user.id,
      "Kalshi Quant Pro — Alerta Web Push",
      "Notificaciones nativas VAPID activas (funcionan incluso con el navegador cerrado).",
      "/"
    ),
  ]);
  if (ntfyRes.ok) {
    res.status(200).json({ ...ntfyRes, web_push_sent: wpRes.sent });
    return;
  }
  if (wpRes.sent > 0) {
    res.status(200).json({ ok: true, topic: "WebPush VAPID", web_push_sent: wpRes.sent });
    return;
  }
  const fallback = await sendTestPhoneNotification(user.id, topicOverride);
  res.status(fallback.ok ? 200 : 400).json(fallback);
});

app.get("/api/push/vapid-key", (_req, res) => {
  res.json({ public_key: getVapidPublicKey() });
});

app.post("/api/push/subscribe", (req, res) => {
  const user = getCurrentUser(req);
  const endpoint = String(req.body?.endpoint || "").trim();
  const keys = req.body?.keys || {};
  if (!(endpoint && keys.p256dh && keys.auth)) {
    throw new HttpError(400, "Suscripción Web Push incompleta");
  }
  savePushSubscription(endpoint, String(keys.p256dh).trim(), String(keys.auth).trim(), user.id);
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", (req, res) => {
  getCurrentUser(req);
  if (req.body?.endpoint) {
    deletePushSubscription(String(req.body.endpoint).trim());
  }
  res.json({ ok: true });
});

const SW_JS = `const CACHE_NAME = 'kalshi-quant-pwa-v2';
const STATIC_ASSETS = ['/favicon.svg', '/manifest.json', '/styles.css'];
const IN_FLIGHT_PUTS = new Map();

function canCacheResponse(reqUrl, resp) {
  if (!resp || resp.status !== 200) return false;
  if (resp.type !== 'basic' && resp.type !== 'cors') return false;
  if (reqUrl.protocol !== 'http:' && reqUrl.protocol !== 'https:') return false;
  if (reqUrl.origin !== self.location.origin) return false;
  const vary = (resp.headers && resp.headers.get('vary')) || '';
  if (vary.trim() === '*') return false;
  return true;
}

function safeCachePut(cacheKey, responseClone) {
  const prev = IN_FLIGHT_PUTS.get(cacheKey) || Promise.resolve();
  const next = prev
    .catch(function() {})
    .then(function() {
      return caches.open(CACHE_NAME);
    })
    .then(function(cache) {
      return cache.put(cacheKey, responseClone);
    })
    .catch(function() {
      // Silently ignore Chrome CacheStorage race/quota/iframe internal errors
    })
    .finally(function() {
      if (IN_FLIGHT_PUTS.get(cacheKey) === next) {
        IN_FLIGHT_PUTS.delete(cacheKey);
      }
    });
  IN_FLIGHT_PUTS.set(cacheKey, next);
  return next;
}

self.addEventListener('install', function(event) {
  self.skipWaiting();
  event.waitUntil(
    Promise.all(
      STATIC_ASSETS.map(function(assetPath) {
        return fetch(assetPath, { cache: 'no-cache' })
          .then(function(resp) {
            const u = new URL(assetPath, self.location.origin);
            if (!canCacheResponse(u, resp)) return;
            return safeCachePut(u.pathname, resp.clone());
          })
          .catch(function() {});
      })
    ).catch(function() {})
  );
});

self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys()
      .then(function(keys) {
        return Promise.all(
          keys.map(function(k) {
            if (k !== CACHE_NAME) return caches.delete(k).catch(function() {});
            return Promise.resolve();
          })
        );
      })
      .catch(function() {})
      .then(function() {
        return self.clients.claim();
      })
  );
});

self.addEventListener('fetch', function(event) {
  if (event.request.method !== 'GET') return;
  let u;
  try {
    u = new URL(event.request.url);
  } catch (_) {
    return;
  }
  if (u.origin !== self.location.origin) return;
  if (u.pathname.startsWith('/api/')) return;
  if (STATIC_ASSETS.includes(u.pathname) || u.pathname.startsWith('/vendor/')) {
    const cacheKey = u.pathname + u.search;
    event.respondWith(
      fetch(event.request)
        .then(function(resp) {
          if (canCacheResponse(u, resp)) {
            const clone = resp.clone();
            event.waitUntil(safeCachePut(cacheKey, clone));
          }
          return resp;
        })
        .catch(function() {
          return caches.match(cacheKey).then(function(hit) {
            return hit || caches.match(event.request);
          });
        })
    );
  }
});

self.addEventListener('push', function(event) {
  let data = { title: 'Kalshi Quant Pro', body: 'Nueva operación ejecutada', url: '/' };
  try { if (event.data) data = Object.assign(data, event.data.json()); } catch (_) {}
  event.waitUntil(self.registration.showNotification(data.title, {
    body: data.body,
    icon: '/favicon.svg',
    badge: '/favicon.svg',
    vibrate: [140, 60, 140],
    data: { url: data.url || '/' }
  }));
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  event.waitUntil(clients.openWindow((event.notification.data && event.notification.data.url) || '/'));
});`;

app.get("/sw.js", (_req, res) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.status(200).send(SW_JS);
});

app.get("/robots.txt", (_req, res) => {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.status(200).send("User-agent: *\nDisallow: /api/\nDisallow: /admin\n");
});

app.post("/api/mode/switch", async (req, res) => {
  const user = getCurrentUser(req);
  const targetMode = String(req.body?.mode || "").trim().toLowerCase();
  if (targetMode !== "demo" && targetMode !== "live") {
    res.status(400).json({ ok: false, error: "Entorno inválido (usa demo o live)." });
    return;
  }
  if (targetMode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    res.status(403).json({ ok: false, error: "El entorno LIVE (Dinero Real) está bloqueado en el servidor." });
    return;
  }
  const current = getConfig(user.id);
  const credsBefore = sanitizeCredentialsSummaryForClient(getCredentialsSummary(current));
  const targetConfigured = targetMode === "live" ? credsBefore.live_configured : credsBefore.demo_configured;

  if (!targetConfigured && req.body?.allow_unconfigured !== true) {
    res.status(400).json({
      ok: false,
      needs_keys: true,
      target_mode: targetMode,
      credentials: credsBefore,
      error:
        targetMode === "live"
          ? "Configura y guarda primero tu API Key ID y Clave PEM de LIVE (Dinero Real) en Configuración & API."
          : "Configura y guarda primero tu API Key ID y Clave PEM de DEMO en Configuración & API.",
    });
    return;
  }

  const totpState = getUserTotpState(user.id);
  if (targetMode === "live" && user.role === "admin" && !totpState.enabled) {
    res.status(403).json({
      ok: false,
      needs_totp_setup: true,
      target_mode: "live",
      error: "Seguridad Admin LIVE: debes habilitar 2FA (Authenticator) en Configuración antes de cambiar a LIVE.",
    });
    return;
  }
  if (current.mode !== "live" && targetMode === "live" && totpState.enabled) {
    const code = String(req.body?.totp_code || "").trim();
    if (!code) {
      res.status(401).json({
        ok: false,
        needs_totp: true,
        target_mode: "live",
        error: "Ingresa tu código Authenticator 2FA de 6 dígitos para cambiar a modo LIVE.",
      });
      return;
    }
    if (!verifyTotpCode(totpState.secret, code)) {
      res.status(401).json({
        ok: false,
        needs_totp: true,
        target_mode: "live",
        error: "Código 2FA inválido o expirado.",
      });
      return;
    }
  }

  saveConfig(
    {
      mode: targetMode,
      settlements_since_ts: new Date(Date.now() - 7 * 86400_000).toISOString(),
    },
    user.id
  );
  COPILOT_CACHE.delete(user.id);
  clearPreviewAnalysisCacheForUser(user.id);
  const b = botManager.getBot(user.id);
  b.lastBalance = null;
  b.lastBalanceTs = 0;
  b.lastSettlementSync = 0;
  b.lastKalshiImportSync = 0;

  const updatedCfg = getConfig(user.id);
  b.reloadConfig(updatedCfg);
  if (b.running) {
    botManager.stopDuplicateKeyBots(user.id, updatedCfg.mode, updatedCfg.api_key_id);
  }
  let freshBalance: number | null = null;
  if (hasApiKeys(updatedCfg)) {
    try {
      const client = b.getClient(updatedCfg);
      freshBalance = await client.getBalance(false);
      if (freshBalance !== null && freshBalance !== undefined) {
        b.lastBalance = freshBalance;
        b.lastBalanceTs = Date.now();
      }
    } catch {}
  }

  logEvent(
    "INFO",
    `Entorno cambiado a ${targetMode.toUpperCase()} (tus credenciales DEMO y LIVE permanecen guardadas de forma independiente).`,
    user.id
  );
  recordAudit(
    user.id,
    user.email,
    "MODE_SWITCH",
    targetMode.toUpperCase(),
    `${current.mode.toUpperCase()} -> ${targetMode.toUpperCase()}`,
    clientIp(req)
  );
  res.json({
    ok: true,
    mode: targetMode,
    balance: freshBalance,
    has_api_keys: hasApiKeys(updatedCfg),
    credentials: sanitizeCredentialsSummaryForClient(getCredentialsSummary(updatedCfg)),
  });
});

app.post("/api/api-keys/clear", (req, res) => {
  const user = getCurrentUser(req);
  const targetMode = String(req.body?.target_mode || "").trim().toLowerCase();
  if (targetMode !== "demo" && targetMode !== "live") {
    res.status(400).json({ ok: false, error: "Indica el entorno a borrar ('demo' o 'live')." });
    return;
  }
  const totpState = getUserTotpState(user.id);
  if (targetMode === "live" && totpState.enabled) {
    const code = String(req.body?.totp_code || "").trim();
    if (!verifyTotpCode(totpState.secret, code)) {
      res.status(401).json({
        ok: false,
        needs_totp: true,
        error: "Ingresa tu código 2FA de 6 dígitos para borrar las credenciales LIVE.",
      });
      return;
    }
  }

  const current = getConfig(user.id);
  saveConfig(
    {},
    user.id,
    targetMode === "live" ? { clearLiveKeys: true } : { clearDemoKeys: true }
  );
  COPILOT_CACHE.delete(user.id);
  const b = botManager.getBot(user.id);
  if (current.mode === targetMode) {
    if (b.running) {
      b.stop(`Credenciales ${targetMode.toUpperCase()} eliminadas por el usuario.`);
    }
    b.lastBalance = null;
    b.lastBalanceTs = 0;
  }
  const updated = getConfig(user.id);
  recordAudit(
    user.id,
    user.email,
    "API_KEYS_CLEAR",
    targetMode.toUpperCase(),
    `Claves ${targetMode.toUpperCase()} borradas`,
    clientIp(req)
  );
  res.json({
    ok: true,
    cleared_mode: targetMode,
    has_api_keys: hasApiKeys(updated),
    credentials: sanitizeCredentialsSummaryForClient(getCredentialsSummary(updated)),
  });
});

app.post("/api/test-connection", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const mode = String(req.body?.mode || cfg.mode || "demo").trim().toLowerCase();
  if (mode !== "demo" && mode !== "live") {
    res.status(400).json({ ok: false, error: "Modo inválido (usa demo o live)." });
    return;
  }
  const storedKeyForMode = mode === "live" ? cfg.live_api_key_id : cfg.demo_api_key_id;
  const storedPemForMode = mode === "live" ? cfg.live_private_key_pem : cfg.demo_private_key_pem;
  const typedKeyId = String(req.body?.api_key_id || "").trim();
  const typedPem = String(req.body?.private_key_pem || "").trim();

  const apiKeyId = typedKeyId || String(storedKeyForMode || "").trim();
  const privateKeyPem = typedPem || String(storedPemForMode || "").trim();
  if (!apiKeyId || !privateKeyPem) {
    res.status(400).json({
      ok: false,
      error: `Ingresa tu API Key ID y Clave Privada PEM de ${mode.toUpperCase()} primero.`,
    });
    return;
  }

  try {
    const client = new KalshiClient(apiKeyId, privateKeyPem, mode);
    const balance = await client.getBalance();

    // Auto-persist validated credentials into their dedicated DEMO or LIVE slot so user never loses them!
    let saved = false;
    if (req.body?.save_if_valid !== false && (typedKeyId || typedPem || !storedKeyForMode || !storedPemForMode)) {
      if (mode === "live") {
        saveConfig({ live_api_key_id: apiKeyId, live_private_key_pem: privateKeyPem }, user.id);
      } else {
        saveConfig({ demo_api_key_id: apiKeyId, demo_private_key_pem: privateKeyPem }, user.id);
      }
      COPILOT_CACHE.delete(user.id);
      if (cfg.mode === mode && balance !== null && balance !== undefined) {
        const b = botManager.getBot(user.id);
        b.lastBalance = balance;
        b.lastBalanceTs = Date.now();
      }
      recordAudit(
        user.id,
        user.email,
        "API_KEYS_VERIFIED_SAVED",
        mode.toUpperCase(),
        `API ${mode.toUpperCase()} verificada y guardada`,
        clientIp(req)
      );
      saved = true;
    }

    const updatedCfg = getConfig(user.id);
    res.json({
      ok: true,
      mode,
      balance,
      saved,
      has_api_keys: hasApiKeys(updatedCfg),
      credentials: sanitizeCredentialsSummaryForClient(getCredentialsSummary(updatedCfg)),
    });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: formatKalshiErrorMessage(e) });
  }
});

// ================= MANUAL TRADING TERMINAL v3.0 =================

function pickActiveMarket(mkts: any[]): any | null {
  const nowMs = Date.now();
  const cands: Array<[number, any]> = [];
  for (const m of mkts || []) {
    const ts = m.close_time || m.expiration_time || "";
    const ms = Date.parse(String(ts));
    if (Number.isFinite(ms) && ms > nowMs) cands.push([ms, m]);
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a[0] - b[0]);
  return cands[0][1];
}

const PUBLIC_KALSHI_BASE = "https://api.elections.kalshi.com";
const PUBLIC_KALSHI_CACHE = new Map<string, { ts: number; data: any }>();
const PUBLIC_KALSHI_INFLIGHT = new Map<string, Promise<any>>();

async function fetchPublicKalshiJson(path: string, timeoutMs = 4000): Promise<any> {
  const res = await fetch(`${PUBLIC_KALSHI_BASE}${path}`, {
    method: "GET",
    headers: { Accept: "application/json", "User-Agent": "KalshiQuantPro/2.1" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw new Error(`Public Kalshi HTTP ${res.status}`);
  }
  return await res.json();
}

async function fetchPublicKalshiSnapshot(series: string): Promise<{
  mkt: any | null;
  ticker: string | null;
  target_price: number | null;
  target_decimals: number;
  yes_is_above: boolean | null;
  close_time: string | null;
  yes_bid: number | null;
  yes_ask: number | null;
  no_bid: number | null;
  no_ask: number | null;
  yes_levels: Array<[number, number]>;
  no_levels: Array<[number, number]>;
  past_results: string[];
  latency_ms: number;
}> {
  const sUp = series.trim().toUpperCase();
  const nowSec = Date.now() / 1000;
  const cached = PUBLIC_KALSHI_CACHE.get(sUp);
  if (cached && nowSec - cached.ts < (cached.data.target_price != null ? 1.5 : 0.8)) return cached.data;
  const pendingPub = PUBLIC_KALSHI_INFLIGHT.get(sUp);
  if (pendingPub) return pendingPub;

  const job = (async () => {
    const t0 = Date.now();
    const pastKey = `pub::${sUp}`;
    const pastCached = PAST_CACHE.get(pastKey);
    const needPast = !(pastCached && nowSec - pastCached.ts < 30.0);

    const [openRes, pastRes] = await Promise.allSettled([
      fetchPublicKalshiJson(`/trade-api/v2/markets?${new URLSearchParams({ series_ticker: sUp, status: "open", limit: "10" }).toString()}`),
      needPast
        ? fetchPublicKalshiJson(`/trade-api/v2/markets?${new URLSearchParams({ series_ticker: sUp, status: "settled", limit: "12" }).toString()}`)
        : Promise.resolve(null),
    ]);

    const openMarkets = openRes.status === "fulfilled" && Array.isArray(openRes.value?.markets) ? openRes.value.markets : [];
    const mkt = pickActiveMarket(openMarkets);
    const ticker: string | null = mkt?.ticker || null;
    const target_price = mkt ? extractTargetPrice(mkt) : null;
    const yes_is_above = mkt ? marketYesIsAbove(mkt) : null;
    const close_time = mkt ? (mkt.close_time || mkt.expiration_time || null) : null;

    let yes_levels: Array<[number, number]> = [];
    let no_levels: Array<[number, number]> = [];
    const mktFallbackQuotes = {
      yes_bid: mkt ? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars") : null,
      no_bid: mkt ? centsFromMarket(mkt, "no_bid", "no_bid_dollars") : null,
      yes_ask: mkt ? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars") : null,
      no_ask: mkt ? centsFromMarket(mkt, "no_ask", "no_ask_dollars") : null,
    };
    let pubObSummary: ReturnType<typeof KalshiClient.parseOrderbookSummary> | null = null;

    if (ticker) {
      try {
        const rawOb = await fetchPublicKalshiJson(`/trade-api/v2/markets/${ticker}/orderbook?depth=5`, 3500);
        pubObSummary = KalshiClient.parseOrderbookSummary(rawOb, 3);
        yes_levels = pubObSummary.yes_levels;
        no_levels = pubObSummary.no_levels;
      } catch {}
    }
    const coherentPub = reconcileCoherentCopilotQuotes({
      obSummary: pubObSummary,
      fallbackQuotes: mktFallbackQuotes,
    });
    const yes_bid = coherentPub.yes_bid;
    const no_bid = coherentPub.no_bid;
    const yes_ask = coherentPub.yes_ask;
    const no_ask = coherentPub.no_ask;

    let past_results: string[] = pastCached ? pastCached.data : [];
    if (needPast && pastRes.status === "fulfilled" && pastRes.value) {
      const settledMkts = [...(pastRes.value?.markets || [])];
      settledMkts.sort((a, b) =>
        String(b.close_time || b.expiration_time || "").localeCompare(String(a.close_time || a.expiration_time || ""))
      );
      const nextPast: string[] = [];
      for (const sm of settledMkts) {
        const rVal = String(sm.result || "").toLowerCase();
        if (rVal === "yes" || rVal === "no") nextPast.push(rVal);
        if (nextPast.length >= 5) break;
      }
      nextPast.reverse();
      past_results = nextPast;
      setBoundedServerMap(PAST_CACHE, pastKey, { ts: nowSec, data: past_results }, 80);
    }

    const target_decimals = extractStrikeDecimals(mkt, target_price, getKalshi15mSeriesInfo(sUp).priceDecimals);
    const snap = {
      mkt,
      ticker,
      target_price,
      target_decimals,
      yes_is_above,
      close_time,
      yes_bid,
      yes_ask,
      no_bid,
      no_ask,
      yes_levels,
      no_levels,
      past_results,
      latency_ms: Math.max(1, Date.now() - t0),
    };
    setBoundedServerMap(PUBLIC_KALSHI_CACHE, sUp, { ts: nowSec, data: snap }, 50);
    return snap;
  })();

  PUBLIC_KALSHI_INFLIGHT.set(sUp, job);
  try {
    return await job;
  } finally {
    if (PUBLIC_KALSHI_INFLIGHT.get(sUp) === job) {
      PUBLIC_KALSHI_INFLIGHT.delete(sUp);
    }
  }
}

app.get("/api/copilot/state", async (req, res) => {
  const user = getCurrentUser(req);
  const uid = user.id;
  const now = Date.now() / 1000;
  const forceFresh = String(req.query.force || "") === "1";
  const cached = COPILOT_CACHE.get(uid);
  if (!forceFresh && cached && now - cached.ts < 0.4) {
    res.json(cached.data);
    return;
  }
  const inflightCopilot = !forceFresh ? COPILOT_INFLIGHT.get(uid) : undefined;
  if (inflightCopilot) {
    const sharedPayload = await inflightCopilot;
    res.json(sharedPayload);
    return;
  }

  const copilotJob = (async () => {
  const cfg = getConfig(uid);
  const botInstPreview = botManager.getBot(uid);
  if (!hasApiKeys(cfg)) {
    try {
      const series = (cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
      const pub = await fetchPublicKalshiSnapshot(series);
      const assetLbl = getKalshi15mSeriesInfo(series).shortLabel;
      const payload = {
        ok: true,
        has_keys: false,
        mode: cfg.mode,
        series,
        asset: assetLbl,
        ticker: pub.ticker,
        target_price: pub.target_price,
        target_decimals: pub.target_decimals,
        yes_is_above: pub.yes_is_above,
        close_time: pub.close_time,
        yes_bid: pub.yes_bid,
        yes_ask: pub.yes_ask,
        no_bid: pub.no_bid,
        no_ask: pub.no_ask,
        book: { yes: pub.yes_levels, no: pub.no_levels },
        orders: [],
        open_positions: Object.entries(botInstPreview.openPositions).map(([t, v]) => ({ ticker: t, ...v })),
        quotes_by_ticker: botInstPreview.quotesByTicker || {},
        past_results: pub.past_results,
        balance: null,
        kalshi_latency_ms: pub.latency_ms,
      };
      setBoundedServerMap(COPILOT_CACHE, uid, { ts: now, data: payload }, 200);
      return payload;
    } catch {
      return { ok: false, has_keys: false, orders: [], open_positions: [], book: { yes: [], no: [] } };
    }
  }

  try {
    const tPos0 = Date.now();
    const botInst = botInstPreview;
    const client = botInst.getClient(cfg);
    const series = (cfg.series_ticker || "KXBTC15M").trim();
    const sUp = series.toUpperCase();
    const pastKey = `${cfg.mode}::${sUp}`;
    const pastCached = PAST_CACHE.get(pastKey);
    const needPast = !(pastCached && now - pastCached.ts < 30.0);

    // Ultra-fast Kalshi manual position sync: when bot is actively running with live WS fill stream, throttle duplicate UI position HTTP calls to 2.5s (instant on ?force=1)
    const posSyncIntervalS = botInst.running && client.isWsConnected() ? 2.5 : 0.5;
    const needFastPosSync = forceFresh || now - (botInst.lastFastPosSync || 0) >= posSyncIntervalS;
    const needBalanceSync = forceFresh || (!botInst.running && (now - (botInst.lastIdleSync || 0) >= 2.0 || botInst.lastBalance === null));

    if (needFastPosSync) botInst.lastFastPosSync = now;
    if (needBalanceSync) botInst.lastIdleSync = now;

    // If activeMarketCache already has the live 15m ticker, fetch orderbook via WS-first fast summary (0ms when WS live, 1-RTT HTTP fallback!)
    const warmTicker =
      !forceFresh &&
      botInst.activeMarketCache &&
      botInst.activeMarketCache.series === sUp &&
      botInst.activeMarketCache.closeMs > Date.now() + 10_000
        ? String(botInst.activeMarketCache.market?.ticker || "")
        : "";

    const noPositionTpOrderIds = new Set<string>();
    const openNoTickers = new Set<string>();
    for (const [tkPos, pObj] of Object.entries(botInst.openPositions)) {
      if (pObj?.side === "no") {
        openNoTickers.add(tkPos);
        if (pObj.tp_order_id) noPositionTpOrderIds.add(pObj.tp_order_id);
      }
    }

    const [mktRes, restingRes, pastRes, balRes, posRes, prefetchedObRes] = await Promise.allSettled([
      botInst.getActiveMarketFast(client, series, forceFresh),
      client.getRestingOrders(undefined, 30, { noPositionTpOrderIds, openNoTickers }),
      needPast
        ? client.request(
            "GET",
            `/trade-api/v2/markets?${new URLSearchParams({ series_ticker: series, status: "settled", limit: "12" }).toString()}`
          )
        : Promise.resolve(null),
      needBalanceSync ? client.getBalance() : Promise.resolve(null),
      needFastPosSync ? client.getOpenPositions("") : Promise.resolve(null),
      warmTicker ? client.getLiveOrderbookSummaryFast(warmTicker, 3) : Promise.resolve(null),
    ]);

    if (needBalanceSync) {
      if (balRes.status === "fulfilled" && balRes.value !== null) {
        botInst.lastBalance = balRes.value;
        botInst.lastBalanceTs = Date.now();
      }
      botInst.syncSettlements(client, cfg).catch(() => {});
    }

    if (needFastPosSync && posRes.status === "fulfilled" && posRes.value !== null) {
      await botInst.syncExternalPositions(client, cfg, posRes.value, true);
    }

    const mkt = mktRes.status === "fulfilled" ? mktRes.value : null;
    const ticker = mkt?.ticker || null;

    let yesLevels: Array<[number, number]> = [];
    let noLevels: Array<[number, number]> = [];
    let yesBid: number | null = null;
    let yesAsk: number | null = null;
    let noBid: number | null = null;
    let noAsk: number | null = null;

    if (ticker) {
      client.ensureWsStream([ticker]);
      botInst.wsConnected = client.isWsConnected();
      let obS: ReturnType<typeof KalshiClient.parseOrderbookSummary>;
      if (warmTicker && warmTicker === ticker && prefetchedObRes.status === "fulfilled" && prefetchedObRes.value?.summary) {
        obS = prefetchedObRes.value.summary;
      } else {
        const fastOb = await client.getLiveOrderbookSummaryFast(ticker, 3);
        obS = fastOb.summary;
      }
      yesLevels = obS.yes_levels;
      noLevels = obS.no_levels;

      const rawBotMd = botInst.lastMarketData || {};
      const botMd = rawBotMd.ticker === ticker ? rawBotMd : {};
      const coherentLive = reconcileCoherentCopilotQuotes({
        obSummary: obS,
        fallbackQuotes: {
          yes_bid: botMd.yes_bid ?? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars"),
          no_bid: botMd.no_bid ?? centsFromMarket(mkt, "no_bid", "no_bid_dollars"),
          yes_ask: botMd.yes_ask ?? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars"),
          no_ask: botMd.no_ask ?? centsFromMarket(mkt, "no_ask", "no_ask_dollars"),
        },
      });
      yesBid = coherentLive.yes_bid;
      noBid = coherentLive.no_bid;
      yesAsk = coherentLive.yes_ask;
      noAsk = coherentLive.no_ask;

      // Keep bot's latest market quotes warm for instant unrealized PnL rendering
      botInst.recordTickerQuote(ticker, yesBid, noBid, yesAsk, noAsk);
      botInst.lastMarketData = {
        ...botInst.lastMarketData,
        ticker,
        close_time: mkt?.close_time || mkt?.expiration_time || botInst.lastMarketData?.close_time || null,
        yes_bid: yesBid,
        yes_ask: yesAsk,
        no_bid: noBid,
        no_ask: noAsk,
      };
    }

    const restingOrders =
      restingRes.status === "fulfilled"
        ? restingRes.value.map((o) => ({
            order_id: o.order_id,
            client_order_id: o.client_order_id,
            ticker: o.ticker,
            side: o.side,
            action: o.action,
            count: o.remaining_count,
            filled_count: o.filled_count,
            price: o.price_cents != null ? o.price_cents : "?",
            exchange_index: o.exchange_index,
          }))
        : [];

    let targetPrice: number | null = null;
    let yesIsAbove: boolean | null = null;
    let closeTime: string | null = null;
    if (mkt) {
      closeTime = mkt.close_time || mkt.expiration_time || null;
      targetPrice = extractTargetPrice(mkt);
      yesIsAbove = marketYesIsAbove(mkt);
    }

    const assetLbl = getKalshi15mSeriesInfo(sUp).shortLabel;

    let pastResults: string[] = pastCached ? pastCached.data : [];
    if (needPast && pastRes.status === "fulfilled" && pastRes.value) {
      const settledMkts = [...(pastRes.value?.markets || [])];
      settledMkts.sort((a, b) =>
        String(b.close_time || b.expiration_time || "").localeCompare(String(a.close_time || a.expiration_time || ""))
      );
      const nextPast: string[] = [];
      for (const sm of settledMkts) {
        const rVal = String(sm.result || "").toLowerCase();
        if (rVal === "yes" || rVal === "no") nextPast.push(rVal);
        if (nextPast.length >= 5) break;
      }
      nextPast.reverse();
      pastResults = nextPast;
      setBoundedServerMap(PAST_CACHE, pastKey, { ts: now, data: pastResults }, 80);
    }

    const targetDecimals = extractStrikeDecimals(mkt, targetPrice, getKalshi15mSeriesInfo(sUp).priceDecimals);
    const payload = {
      ok: true,
      has_keys: true,
      series: sUp,
      balance: botInst.lastBalance,
      ticker,
      asset: assetLbl,
      target_price: targetPrice,
      target_decimals: targetDecimals,
      yes_is_above: yesIsAbove,
      close_time: closeTime,
      past_results: pastResults,
      yes_bid: yesBid,
      yes_ask: yesAsk,
      no_bid: noBid,
      no_ask: noAsk,
      book: { yes: yesLevels, no: noLevels },
      orders: restingOrders,
      open_positions: Object.entries(botInst.openPositions).map(([t, v]) => ({ ticker: t, ...v })),
      quotes_by_ticker: botInst.quotesByTicker || {},
      kalshi_latency_ms: client.lastLatencyMs,
      ws_connected: client.isWsConnected(),
      pos_sync_ms: Date.now() - tPos0,
    };
    if (ticker) {
      setBoundedServerMap(COPILOT_CACHE, uid, { ts: now, data: payload }, 200);
    }
    return payload;
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e), orders: [], open_positions: [], book: { yes: [], no: [] } };
  }
  })();

  if (!forceFresh) {
    COPILOT_INFLIGHT.set(uid, copilotJob);
  }
  try {
    const finalPayload = await copilotJob;
    res.json(finalPayload);
  } finally {
    if (COPILOT_INFLIGHT.get(uid) === copilotJob) {
      COPILOT_INFLIGHT.delete(uid);
    }
  }
});

app.post("/api/manual/order", async (req, res) => {
  const t0 = Date.now();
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

  const body = req.body || {};
  const side = String(body.side || "yes").toLowerCase() as "yes" | "no";
  const action = String(body.action || "buy").toLowerCase() as "buy" | "sell";
  if (side !== "yes" && side !== "no") {
    res.status(400).json({ ok: false, error: "Lado inválido (yes/no)." });
    return;
  }
  if (action !== "buy" && action !== "sell") {
    res.status(400).json({ ok: false, error: "Acción inválida (buy/sell)." });
    return;
  }

  try {
    const orderType = String(body.order_type || "ioc").toLowerCase() as "ioc" | "limit";
    if (orderType !== "ioc" && orderType !== "limit") {
      res.status(400).json({ ok: false, error: "Tipo de orden inválido (ioc/limit)." });
      return;
    }
    const hasUsdInput = body.usd_amount !== undefined && body.usd_amount !== null && !(typeof body.usd_amount === "string" && body.usd_amount.trim() === "");
    let rawUsdAmount: number | null = null;
    if (hasUsdInput) {
      const usdParsed = parseStrictFloat(body.usd_amount, {
        min: 1,
        max: HARD_MAX_ORDER_USD,
        decimals: 2,
        label: "Monto (USD)",
      });
      if (!usdParsed.ok) {
        res.status(400).json({ ok: false, error: usdParsed.error });
        return;
      }
      rawUsdAmount = usdParsed.value;
    }

    let requestedContracts = 1;
    if (!hasUsdInput || body.contracts !== undefined) {
      const ctRaw = body.contracts !== undefined ? body.contracts : 1;
      const ctParsed = parseStrictInt(ctRaw, {
        min: 1,
        max: HARD_MAX_CONTRACTS_PER_ORDER,
        label: "Contratos",
      });
      if (!ctParsed.ok && !hasUsdInput) {
        res.status(400).json({ ok: false, error: ctParsed.error });
        return;
      }
      if (ctParsed.ok) requestedContracts = ctParsed.value;
    }

    const limitCentsRaw = body.limit_cents;
    const hasExplicitPrice = limitCentsRaw !== undefined && limitCentsRaw !== null && !(typeof limitCentsRaw === "string" && limitCentsRaw.trim() === "");
    let explicitLimitCents: number | null = null;
    if (hasExplicitPrice) {
      const pxParsed = parseStrictInt(limitCentsRaw, { min: 1, max: 99, label: "Precio límite (¢)" });
      if (!pxParsed.ok) {
        res.status(400).json({ ok: false, error: pxParsed.error });
        return;
      }
      explicitLimitCents = pxParsed.value;
    }

    let slippageCents = 0;
    if (body.slippage_cents !== undefined && body.slippage_cents !== null && String(body.slippage_cents).trim() !== "") {
      const slpParsed = parseStrictInt(body.slippage_cents, { min: 0, max: 10, label: "Slippage (¢)" });
      if (!slpParsed.ok) {
        res.status(400).json({ ok: false, error: slpParsed.error });
        return;
      }
      slippageCents = slpParsed.value;
    }

    let autoTp = 0;
    if (body.auto_tp_cents !== undefined && body.auto_tp_cents !== null && String(body.auto_tp_cents).trim() !== "") {
      const tpParsed = parseStrictInt(body.auto_tp_cents, { min: 0, max: 80, label: "Auto-TP (¢)" });
      if (!tpParsed.ok) {
        res.status(400).json({ ok: false, error: tpParsed.error });
        return;
      }
      autoTp = tpParsed.value;
    }
    const postOnly = Boolean(body.post_only);

    if (action === "buy") {
      const maxDailyCapPre = Number(cfg.max_daily_spend_usd || 0);
      const todaySpendPre = getTodaySpend(cfg.mode, user.id);
      if (maxDailyCapPre > 0 && todaySpendPre >= maxDailyCapPre) {
        res.status(400).json({
          ok: false,
          error: `Orden bloqueada por límite de gasto diario ($${todaySpendPre.toFixed(2)} / $${maxDailyCapPre.toFixed(2)}).`,
        });
        return;
      }
      const maxDailyLossPre = Math.max(0, Number(cfg.max_daily_loss_usd || 0));
      const realizedLossPre = Math.max(0, -Number(getTodayRealizedPnl(cfg.mode, user.id) || 0));
      if (maxDailyLossPre > 0 && realizedLossPre >= maxDailyLossPre) {
        res.status(400).json({
          ok: false,
          error: `Orden bloqueada por límite de pérdida diaria ($${realizedLossPre.toFixed(2)} / $${maxDailyLossPre.toFixed(2)}).`,
        });
        return;
      }
    }

    const botInst = botManager.getBot(user.id);
    const client = botInst.getClient(cfg);
    const series = (cfg.series_ticker || "KXBTC15M").trim().toUpperCase();

    // Resolve ticker with minimal RTT (reuse passed ticker or warm cache)
    let ticker = String(body.ticker || "").trim();
    let mkt: any = null;
    if (!ticker || !ticker.toUpperCase().startsWith(series)) {
      mkt = await botInst.getActiveMarketFast(client, series, false);
      if (!mkt?.ticker) {
        res.status(404).json({ ok: false, error: "No hay mercado activo disponible." });
        return;
      }
      ticker = String(mkt.ticker);
    }

    const prevPos = botInst.openPositions[ticker];
    if (action === "buy" && prevPos && prevPos.side !== side) {
      res.status(400).json({
        ok: false,
        error: `Ya tienes posición ${prevPos.side.toUpperCase()} abierta en ${ticker}. Ciérrala antes de operar el lado opuesto.`,
      });
      return;
    }

    let price: number | null = null;
    let bal: number | null = null;
    let latestObSummary: OrderbookLevelsLike | null = client.getCachedOrderbookSummary(ticker, 400);

    if (orderType === "limit" && explicitLimitCents !== null) {
      // 1-RTT Fast Path for Limit Maker with explicit price
      price = explicitLimitCents;
      if (action === "buy") {
        bal = await botInst.getBalanceFast(client, false);
      }
    } else if (explicitLimitCents !== null && orderType === "ioc") {
      // 1-RTT Fast Path for IOC when user specified an explicit price cap
      price = explicitLimitCents;
      if (action === "buy") {
        bal = await botInst.getBalanceFast(client, false);
      }
    } else {
      // Reuse live WS L2 stream or <=250ms fresh orderbook micro-cache for 1-RTT IOC execution
      const [fastBook, balFetched] = await Promise.all([
        client.getLiveOrderbookSummaryFast(ticker, 3),
        action === "buy" ? botInst.getBalanceFast(client, false) : Promise.resolve(null),
      ]);
      bal = balFetched;
      const obS = fastBook.summary;
      latestObSummary = obS;
      const rawMd = botInst.lastMarketData || {};
      const botMd = rawMd.ticker === ticker ? rawMd : {};
      const bestYesBid = obS.yes_bid ?? botMd.yes_bid ?? (mkt ? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars") : null);
      const bestNoBid = obS.no_bid ?? botMd.no_bid ?? (mkt ? centsFromMarket(mkt, "no_bid", "no_bid_dollars") : null);

      if (orderType === "limit") {
        const baseBid = side === "yes" ? bestYesBid : bestNoBid;
        if (action === "buy") {
          price = baseBid !== null ? Math.min(99, Math.trunc(baseBid) + 1) : null;
        } else {
          const askPx = side === "yes" ? (bestNoBid !== null ? 100 - bestNoBid : null) : (bestYesBid !== null ? 100 - bestYesBid : null);
          price = askPx !== null ? Math.max(1, Math.trunc(askPx) - 1) : baseBid !== null ? Math.min(99, Math.trunc(baseBid) + 2) : null;
        }
      } else if (action === "buy") {
        if (side === "yes") {
          price = bestNoBid !== null ? 100 - Math.trunc(bestNoBid) : (botMd.yes_ask ?? (mkt ? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars") : null));
        } else {
          price = bestYesBid !== null ? 100 - Math.trunc(bestYesBid) : (botMd.no_ask ?? (mkt ? centsFromMarket(mkt, "no_ask", "no_ask_dollars") : null));
        }
      } else {
        // IOC Sell: hit the exact live best bid of our side (0¢ giveaway)
        price = side === "yes" ? bestYesBid : bestNoBid;
      }
    }

    if (price === null || !Number.isFinite(price) || price < 1 || price > 99) {
      res.status(400).json({ ok: false, error: "Sin precio de mercado en vivo disponible. Intenta de nuevo en unos segundos." });
      return;
    }

    const maxOrderUsdAllowed = Math.min(HARD_MAX_ORDER_USD, Math.max(1, Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD)));
    let contracts = requestedContracts;
    if (rawUsdAmount !== null && Number.isFinite(rawUsdAmount) && rawUsdAmount > 0) {
      const clampedUsd = Math.min(rawUsdAmount, maxOrderUsdAllowed);
      const budgetCents = usdToCentsExact(clampedUsd);
      contracts = Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.floor(budgetCents / price)));
    }

    const estCost = centsToUsdExact(price * contracts);
    if (action === "buy") {
      if (estCost > maxOrderUsdAllowed + 0.01) {
        res.status(400).json({
          ok: false,
          error: `Orden de $${estCost.toFixed(2)} excede tu tope de seguridad por operación ($${maxOrderUsdAllowed.toFixed(2)}). Ajusta tu escala de capital si deseas elevarlo hasta $${HARD_MAX_ORDER_USD}.`,
        });
        return;
      }
      if (bal !== null && estCost > bal * 0.95) {
        res.status(400).json({ ok: false, error: `Saldo insuficiente ($${bal.toFixed(2)}) para esta orden ($${estCost.toFixed(2)}).` });
        return;
      }
      const maxDailyCapManual = Number(cfg.max_daily_spend_usd || 0);
      const todaySpendManual = getTodaySpend(cfg.mode, user.id);
      if (maxDailyCapManual > 0 && todaySpendManual >= maxDailyCapManual) {
        res.status(400).json({
          ok: false,
          error: `Orden bloqueada por límite de gasto diario ($${todaySpendManual.toFixed(2)} / $${maxDailyCapManual.toFixed(2)}).`,
        });
        return;
      }
      const maxDailyLossManual = Math.max(0, Number(cfg.max_daily_loss_usd || 0));
      const realizedLossTodayManual = Math.max(0, -Number(getTodayRealizedPnl(cfg.mode, user.id) || 0));
      if (maxDailyLossManual > 0 && realizedLossTodayManual >= maxDailyLossManual) {
        res.status(400).json({
          ok: false,
          error: `Orden bloqueada por límite de pérdida diaria ($${realizedLossTodayManual.toFixed(2)} / $${maxDailyLossManual.toFixed(2)}).`,
        });
        return;
      }
    }

    const requestedPriceCents = price;
    let orderRes: any = { order_id: "", client_order_id: "", filled: 0, avg_price_cents: price, latency_ms: 0 };
    let filled = 0;
    let makerOverflowOrderId: string | null = null;
    let makerOverflowContracts = 0;
    let makerOverflowPriceCents: number | null = null;

    if (action === "buy" && orderType === "ioc" && !hasExplicitPrice && body.bypass_liquidity_guard !== true) {
      const liqPlan = planLiquidityProtectedOrder({
        desiredContracts: contracts,
        side,
        targetAskCents: price,
        orderbook: latestObSummary,
        guardMode: (cfg.liquidity_guard_mode || "maker_overflow") as LiquidityGuardMode,
        maxBookImpactCents: Math.trunc(Number(cfg.max_book_impact_cents ?? 1)),
      });
      if (liqPlan.iocContracts > 0) {
        orderRes = await client.placeOrderFast({
          ticker,
          side,
          action,
          count: liqPlan.iocContracts,
          priceCents: liqPlan.iocPriceCents,
          orderType: "ioc",
          slippageCents,
        });
        filled = orderRes.filled;
        if (filled > 0) {
          price = orderRes.avg_price_cents || liqPlan.iocPriceCents;
        }
      }
      const remForMaker =
        liqPlan.guardMode === "maker_overflow" && liqPlan.wasProtected ? Math.max(0, contracts - filled) : liqPlan.makerContracts;
      if (remForMaker > 0 && liqPlan.guardMode === "maker_overflow") {
        try {
          const mRes = await client
            .placeOrderFast({
              ticker,
              side,
              action: "buy",
              count: remForMaker,
              priceCents: liqPlan.makerPriceCents,
              orderType: "limit",
              postOnly: true,
            })
            .catch(async () =>
              client.placeOrderFast({
                ticker,
                side,
                action: "buy",
                count: remForMaker,
                priceCents: liqPlan.makerPriceCents,
                orderType: "limit",
                postOnly: false,
              })
            );
          if (mRes.filled > 0) filled += mRes.filled;
          makerOverflowOrderId = mRes.order_id || null;
          makerOverflowContracts = Math.max(0, remForMaker - (mRes.filled || 0));
          makerOverflowPriceCents = liqPlan.makerPriceCents;
          if (!orderRes.order_id && mRes.order_id) {
            orderRes = mRes;
          }
          logEvent(
            "INFO",
            `Protección anti-barrido manual en ${ticker}: ${filled}x IOC + ${makerOverflowContracts}x Limit Maker @ ${liqPlan.makerPriceCents}¢.`,
            user.id
          );
        } catch (mErr: any) {
          logEvent("WARN", `Remanente Limit Maker manual falló: ${formatKalshiErrorMessage(mErr)}`, user.id);
        }
      }
    } else {
      orderRes = await client.placeOrderFast({
        ticker,
        side,
        action,
        count: contracts,
        priceCents: price,
        orderType,
        reduceOnly: action === "sell" && orderType === "ioc",
        postOnly: postOnly && orderType === "limit",
        slippageCents,
      });
      filled = orderRes.filled;
    }

    if (orderType !== "limit" && filled <= 0 && !makerOverflowOrderId) {
      if (action === "buy") {
        recordMlExecutionEvent({
          ticker,
          outcome: "attempted",
          side,
          requested_contracts: contracts,
          requested_price_cents: requestedPriceCents,
          filled_contracts: 0,
          average_fill_price_cents: null,
          order_id: orderRes.order_id || null,
          client_order_id: orderRes.client_order_id || null,
        });
      }
      res.status(400).json({
        ok: false,
        error: `Orden IOC (${action.toUpperCase()}) no llenada en ${ticker} @ ${price}¢.`,
        latency_ms: Date.now() - t0,
        kalshi_ms: orderRes.latency_ms,
      });
      return;
    }
    if (filled > 0) {
      price = orderRes.avg_price_cents || price;
      botInst.lastBalanceTs = 0;
    } else if (action === "buy") {
      recordMlExecutionEvent({
        ticker,
        outcome: "attempted",
        side,
        requested_contracts: contracts,
        requested_price_cents: requestedPriceCents,
        filled_contracts: 0,
        average_fill_price_cents: null,
        order_id: orderRes.order_id || null,
        client_order_id: orderRes.client_order_id || null,
      });
    }

    COPILOT_CACHE.delete(user.id);
    const modeStr = cfg.mode.toLowerCase();
    const modeLbl = modeStr === "live" ? "REAL" : "DEMO";
    const costUsdVal = Number((((filled > 0 ? filled : contracts) * price) / 100).toFixed(2));
    let tpPlaced: number | null = null;
    let pnlUsdOut = 0;

    if (filled > 0 && action === "buy") {
      const logMsg = `COMPRA ${modeLbl} ${filled}x ${side.toUpperCase()} en ${ticker} @ ${price}¢ ($${costUsdVal.toFixed(2)}) · ${orderRes.latency_ms}ms | Manual ${orderType.toUpperCase()}`;
      logEvent("TRADE", logMsg, user.id);
      recordTrade({
        mode: modeStr,
        ticker,
        side,
        price_cents: price,
        contracts: filled,
        cost_usd: costUsdVal,
        reason: `Terminal Manual (${orderType.toUpperCase()} · ${orderRes.latency_ms}ms)`,
        client_order_id: orderRes.client_order_id || orderRes.order_id || "",
        order_id: orderRes.order_id || "",
        ml_execution: {
          requested_contracts: contracts,
          requested_price_cents: requestedPriceCents,
          filled_contracts: filled,
          average_fill_price_cents: makerOverflowOrderId ? null : price,
          order_id: orderRes.order_id || null,
          client_order_id: orderRes.client_order_id || orderRes.order_id || null,
        },
        pnl_usd: 0.0,
        user_id: user.id,
      });

      botInst.clearTickerRecentlyExited(ticker);
      const cur = botInst.openPositions[ticker];
      if (cur && cur.side === side) {
        const oldCt = cur.contracts;
        const oldPx = cur.entry_cents;
        const newCt = oldCt + filled;
        cur.contracts = newCt;
        cur.entry_cents = Math.round((oldCt * oldPx + filled * price) / Math.max(1, newCt));
        cur.trail_armed = false;
        cur.be_armed = false;
      } else {
        botInst.openPositions[ticker] = { side, entry_cents: price, contracts: filled };
      }

      const pMem = botInst.openPositions[ticker];
      const sameSideManualBuy = Boolean(cur && cur.side === side);
      savePosition(modeStr, ticker, pMem.side, pMem.entry_cents, pMem.contracts, {
        user_id: user.id,
        tp_order_id: pMem.tp_order_id || "",
        tp_price: pMem.tp_price || 0,
        trail_armed: Boolean(pMem.trail_armed),
        be_armed: Boolean(pMem.be_armed),
        is_external: Boolean(pMem.external),
        ...(!sameSideManualBuy ? { is_endgame: false, runner_100c: false, scale_out_50: false } : {}),
      });

      if (autoTp > 0) {
        const tpCap = pMem.entry_cents <= 88 ? 95 : 99;
        const tpPrice = Math.min(tpCap, Math.max(pMem.entry_cents + 2, pMem.entry_cents + autoTp));
        const tpResult = await botInst.upsertPositionTp(ticker, tpPrice);
        if (tpResult.ok) {
          tpPlaced = tpResult.tp_price ?? tpPrice;
        }
      } else if (pMem.tp_order_id) {
        await client.cancelOrder(pMem.tp_order_id, { marketTicker: ticker });
        delete pMem.tp_order_id;
        delete pMem.tp_price;
        savePosition(modeStr, ticker, pMem.side, pMem.entry_cents, pMem.contracts, {
          user_id: user.id,
          tp_order_id: "",
          tp_price: 0,
        });
      }
    } else if (filled > 0 && action === "sell") {
      botInst.clearTickerRecentlyExited(ticker);
      const cur = botInst.openPositions[ticker];
      const entryCents = cur && cur.side === side ? cur.entry_cents : price;
      const { feesUsd, netUsd } = calcNetClosePnlUsd(entryCents, price, filled, orderType === "limit", false);
      pnlUsdOut = netUsd;
      if (cur && cur.side === side) {
        if (filled >= cur.contracts) {
          botInst.markTickerRecentlyExited(ticker);
          delete botInst.openPositions[ticker];
          deletePosition(modeStr, ticker, user.id);
        } else {
          cur.contracts -= filled;
          savePosition(modeStr, ticker, cur.side, cur.entry_cents, cur.contracts, {
            user_id: user.id,
            tp_order_id: cur.tp_order_id || "",
            tp_price: cur.tp_price || 0,
            trail_armed: Boolean(cur.trail_armed),
            be_armed: Boolean(cur.be_armed),
            is_external: Boolean(cur.external),
          });
        }
      }
      recordTrade({
        mode: modeStr,
        ticker,
        side: `${side} (SELL)`,
        price_cents: price,
        contracts: filled,
        cost_usd: 0.0,
        reason: `VENTA MANUAL (${orderType.toUpperCase()} · ${orderRes.latency_ms}ms) | Entrada ${entryCents}¢ -> Salida ${price}¢ | Fees ~$${feesUsd.toFixed(2)} | PnL neto ${netUsd >= 0 ? "+" : ""}${netUsd.toFixed(2)} USD`,
        client_order_id: orderRes.client_order_id || orderRes.order_id || "",
        order_id: orderRes.order_id || "",
        pnl_usd: netUsd,
        user_id: user.id,
      });
      logEvent("TRADE", `VENTA ${modeLbl} ${filled}x ${side.toUpperCase()} en ${ticker} @ ${price}¢ | PnL neto ${netUsd >= 0 ? "+" : ""}${netUsd.toFixed(2)} USD (${orderRes.latency_ms}ms)`, user.id);
    } else {
      logEvent("INFO", `Orden Limit Maker (${action.toUpperCase()}) colocada: ${contracts}x ${side.toUpperCase()} en ${ticker} @ ${price}¢ (${orderRes.latency_ms}ms)`, user.id);
    }

    const totalMs = Date.now() - t0;
    recordAudit(user.id, user.email, "MANUAL_ORDER", ticker, `${action.toUpperCase()} ${orderType.toUpperCase()} ${contracts}x ${side.toUpperCase()} @ ${price}¢ (filled=${filled}, tp=${tpPlaced}, ${totalMs}ms)`, clientIp(req));
    res.json({
      ok: true,
      ticker,
      side,
      action,
      order_type: orderType,
      order_id: orderRes.order_id,
      price_cents: price,
      contracts,
      filled,
      maker_overflow_order_id: makerOverflowOrderId,
      maker_overflow_contracts: makerOverflowContracts,
      maker_overflow_price_cents: makerOverflowPriceCents,
      tp_cents: tpPlaced,
      cost_usd: Number(((filled * price) / 100).toFixed(2)),
      pnl_usd: pnlUsdOut,
      latency_ms: totalMs,
      kalshi_ms: orderRes.latency_ms,
    });
  } catch (e: any) {
    await respondManualKalshiError(res, e, user.id, cfg, t0);
  }
});

app.post("/api/manual/amend-order", async (req, res) => {
  const t0 = Date.now();
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Claves API no configuradas." });
    return;
  }
  const body = req.body || {};
  const oid = String(body.order_id || "").trim();
  const ticker = String(body.ticker || "").trim();
  const side = String(body.side || "yes").toLowerCase() as "yes" | "no";
  const action = String(body.action || "buy").toLowerCase() as "buy" | "sell";
  const pxParsed = parseStrictInt(body.price_cents, { min: 1, max: 99, label: "Precio de la orden (¢)" });
  const ctParsed = parseStrictInt(body.contracts ?? 1, {
    min: 1,
    max: HARD_MAX_CONTRACTS_PER_ORDER,
    label: "Contratos",
  });
  const flParsed =
    body.filled_count !== undefined && body.filled_count !== null && String(body.filled_count).trim() !== ""
      ? parseStrictInt(body.filled_count, { min: 0, max: HARD_MAX_CONTRACTS_PER_ORDER, label: "Contratos llenados" })
      : { ok: true, value: 0 };
  const clientOrderId = body.client_order_id ? String(body.client_order_id).trim() : undefined;
  let exchangeIndex: number | null = null;
  if (body.exchange_index !== undefined && body.exchange_index !== null && String(body.exchange_index).trim() !== "") {
    const exParsed = parseStrictInt(body.exchange_index, { min: -1, max: 64, label: "Shard exchange_index" });
    if (!exParsed.ok) {
      res.status(400).json({ ok: false, error: exParsed.error });
      return;
    }
    exchangeIndex = exParsed.value;
  }

  if (!oid || !ticker || (side !== "yes" && side !== "no") || (action !== "buy" && action !== "sell") || !pxParsed.ok || !ctParsed.ok || !flParsed.ok) {
    res.status(400).json({
      ok: false,
      error: (!pxParsed.ok && pxParsed.error) || (!ctParsed.ok && ctParsed.error) || (!flParsed.ok && flParsed.error) || "Parámetros inválidos para actualizar la orden.",
    });
    return;
  }
  const priceCents = pxParsed.value;
  const contracts = ctParsed.value;
  const filledCount = flParsed.value;

  try {
    const b = botManager.getBot(user.id);
    const client = b.getClient(cfg);
    const result = await client.amendOrder(oid, {
      ticker,
      side,
      action,
      priceCents,
      remainingCount: contracts,
      filledCount,
      clientOrderId,
      exchangeIndex,
      fallbackCancelReplace: true,
    });

    // Keep openPositions TP pointer synchronized if amended order was our resting TP
    const pos = b.openPositions[ticker];
    if (pos && pos.tp_order_id === oid) {
      pos.tp_order_id = result.order_id || oid;
      pos.tp_price = result.price_cents;
      savePosition(cfg.mode, ticker, pos.side, pos.entry_cents, pos.contracts, {
        user_id: user.id,
        tp_order_id: pos.tp_order_id,
        tp_price: pos.tp_price,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
      });
    }

    COPILOT_CACHE.delete(user.id);
    const totalMs = Date.now() - t0;
    const modeTag = result.noop ? "NOOP" : result.replaced ? "REPLACE" : "AMEND";
    recordAudit(user.id, user.email, "MANUAL_AMEND_ORDER", ticker, `${oid.slice(0, 10)} -> ${contracts}x @ ${priceCents}¢ (${modeTag}, ${totalMs}ms)`, clientIp(req));
    logEvent("INFO", `Orden actualizada (${modeTag}) en ${ticker}: ${contracts}x ${side.toUpperCase()} @ ${priceCents}¢ (${result.latency_ms}ms)`, user.id);
    res.json({
      ok: true,
      order_id: result.order_id,
      price_cents: result.price_cents,
      contracts: result.remaining_count,
      amended: result.amended,
      replaced: Boolean(result.replaced),
      noop: Boolean(result.noop),
      latency_ms: totalMs,
      kalshi_ms: result.latency_ms,
    });
  } catch (e: any) {
    await respondManualKalshiError(res, e, user.id, cfg, t0);
  }
});

app.post("/api/manual/cancel-order", async (req, res) => {
  const t0 = Date.now();
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const oid = String(req.body?.order_id || "").trim();
  const marketTicker = String(req.body?.market_ticker || req.body?.ticker || "").trim() || undefined;
  let exchangeIndex = -1;
  if (req.body?.exchange_index !== undefined && req.body?.exchange_index !== null && String(req.body?.exchange_index).trim() !== "") {
    const exParsed = parseStrictInt(req.body.exchange_index, { min: -1, max: 64, label: "Shard exchange_index" });
    if (!exParsed.ok) {
      res.status(400).json({ ok: false, error: exParsed.error });
      return;
    }
    exchangeIndex = exParsed.value;
  }

  if (!oid || !hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Orden o claves inválidas." });
    return;
  }
  try {
    const b = botManager.getBot(user.id);
    const client = b.getClient(cfg);
    const cancelRes = await client.cancelOrderFast(oid, { marketTicker, exchangeIndex });
    if (!cancelRes.ok) {
      res.status(400).json({ ok: false, error: cancelRes.error || "No se pudo cancelar la orden en Kalshi.", latency_ms: Date.now() - t0 });
      return;
    }
    for (const [tk, p] of Object.entries(b.openPositions)) {
      if (p.tp_order_id === oid) {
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
    COPILOT_CACHE.delete(user.id);
    const totalMs = Date.now() - t0;
    recordAudit(user.id, user.email, "MANUAL_CANCEL_ORDER", oid, `${marketTicker || ""} (${totalMs}ms)`, clientIp(req));
    logEvent("INFO", `Orden cancelada en Kalshi (${oid.slice(0, 10)}... · ${cancelRes.latency_ms}ms)`, user.id);
    res.json({ ok: true, latency_ms: totalMs, kalshi_ms: cancelRes.latency_ms });
  } catch (e: any) {
    await respondManualKalshiError(res, e, user.id, cfg, t0);
  }
});

app.post("/api/manual/cancel-all", async (req, res) => {
  const t0 = Date.now();
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Claves API no configuradas." });
    return;
  }
  try {
    const b = botManager.getBot(user.id);
    const client = b.getClient(cfg);
    const canceled = await client.cancelAllOrders();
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
    COPILOT_CACHE.delete(user.id);
    const totalMs = Date.now() - t0;
    recordAudit(user.id, user.email, "MANUAL_CANCEL_ALL", "", `${canceled} órdenes canceladas (${totalMs}ms)`, clientIp(req));
    logEvent("INFO", `Canceladas ${canceled} órdenes pendientes (${totalMs}ms)`, user.id);
    res.json({ ok: true, canceled, latency_ms: totalMs });
  } catch (e: any) {
    await respondManualKalshiError(res, e, user.id, cfg, t0);
  }
});

async function buildLiveAiContext(userId: number) {
  const cfg = getConfig(userId);
  const botInst = botManager.getBot(userId);
  const series = (cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const sInfo = getKalshi15mSeriesInfo(series);
  const asset = sInfo.asset;
  const [[, candles], [compositePrice]] = await Promise.all([
    fetchCandles1m(series, 60),
    fetchCompositeSpotForSeries(series),
  ]);

  if (compositePrice && compositePrice > 0 && candles.length > 0) {
    const last = candles[candles.length - 1];
    last.close = compositePrice;
    last.high = Math.max(last.high, compositePrice);
    last.low = Math.min(last.low, compositePrice);
  }

  const closes = candles.map((c) => c.close);
  const spotPrice = compositePrice && compositePrice > 0 ? compositePrice : closes[closes.length - 1];
  const ema5 = ema(closes.slice(-20), 5);
  const ema15 = ema(closes.slice(-30), 15);
  const rsi = rsiCalc(closes, 14);
  const atrPct = atrPctCalc(candles, 14);
  const [, , , bbPos] = bollingerCalc(closes, 20, 2.0);
  const [vwap, volRatio] = vwapAndVolume(candles, 20);
  const c3 = closes.length >= 4 ? closes[closes.length - 4] : closes[0];
  const c15 = closes.length >= 16 ? closes[closes.length - 16] : closes[0];
  const chg3mPct = c3 ? ((spotPrice - c3) / c3) * 100 : 0;
  const chg15mPct = c15 ? ((spotPrice - c15) / c15) * 100 : 0;
  const ctx60m = preRoundContext(candles, closes);

  const atrScale = sInfo.atrScale || 1.0;
  const regime = classifyMarketRegime({
    ema5,
    ema15,
    chg15mPct,
    atrPct,
    minAtrPct: Number(cfg.min_atr_pct ?? 0.04),
    atrScale,
  });

  let ticker = "";
  let targetPrice: number | null = null;
  let yesIsAbove: boolean | null = true;
  let minutesLeft = Math.max(0.5, 15 - ((new Date().getMinutes() % 15) + new Date().getSeconds() / 60));
  let yesBid: number | null = null;
  let yesAsk: number | null = null;
  let noBid: number | null = null;
  let noAsk: number | null = null;
  let marketSource: "kalshi_live" | "spot_preview" = "spot_preview";
  let client: KalshiClient | null = null;

  if (hasApiKeys(cfg)) {
    try {
      client = botInst.getClient(cfg);
      const mkt = await botInst.getActiveMarketFast(client, series, false);
      if (mkt?.ticker) {
        ticker = mkt.ticker;
        targetPrice = extractTargetPrice(mkt);
        yesIsAbove = marketYesIsAbove(mkt);
        const closeMs = Date.parse(String(mkt.close_time || mkt.expiration_time || ""));
        if (Number.isFinite(closeMs)) {
          minutesLeft = Math.max(0.1, (closeMs - Date.now()) / 60000);
        }
        const { summary: obS } = await client.getLiveOrderbookSummaryFast(ticker, 3);
        yesBid = obS.yes_bid ?? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars");
        noBid = obS.no_bid ?? centsFromMarket(mkt, "no_bid", "no_bid_dollars");
        yesAsk = obS.yes_ask ?? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars");
        noAsk = obS.no_ask ?? centsFromMarket(mkt, "no_ask", "no_ask_dollars");
        if (targetPrice && targetPrice > 0 && yesIsAbove !== null) {
          marketSource = "kalshi_live";
        }
      }
    } catch {}
  } else {
    try {
      const pub = await fetchPublicKalshiSnapshot(series);
      if (pub.ticker) {
        ticker = pub.ticker;
        targetPrice = pub.target_price;
        yesIsAbove = pub.yes_is_above;
        const closeMs = Date.parse(String(pub.close_time || ""));
        if (Number.isFinite(closeMs)) {
          minutesLeft = Math.max(0.1, (closeMs - Date.now()) / 60000);
        }
        yesBid = pub.yes_bid;
        noBid = pub.no_bid;
        yesAsk = pub.yes_ask;
        noAsk = pub.no_ask;
        if (targetPrice && targetPrice > 0 && yesIsAbove !== null) {
          marketSource = "kalshi_live";
        }
      }
    } catch {}
  }

  if (marketSource === "spot_preview" && (!targetPrice || targetPrice <= 0)) {
    const refIdx = Math.max(0, candles.length - Math.max(1, Math.round(15 - minutesLeft) + 1));
    targetPrice = candles[refIdx]?.open || candles[0]?.open || spotPrice;
    yesIsAbove = true;
    ticker = `${series}-PREVIEW`;
  }

  const spreadYes = yesAsk !== null && yesBid !== null ? yesAsk - yesBid : 0;
  const spreadNo = noAsk !== null && noBid !== null ? noAsk - noBid : 0;
  const spreadCents = yesBid !== null && noBid !== null ? Math.max(0, spreadYes, spreadNo) : 0;

  const isBasisProne = isBasisProneCategory(sInfo.category);

  const probModels = computeAllProbModels({
    price: spotPrice,
    targetPrice,
    candles,
    minutesLeft,
    yesIsAbove: yesIsAbove !== false,
    ema5,
    ema15,
    vwap,
    rsi,
    atrPct,
    bbPos,
    chg3mPct,
    chg15mPct,
    yesAsk,
    yesBid,
    noAsk,
    noBid,
    activeModel: cfg.prob_model || "ensemble",
    basisProneFeed: isBasisProne,
  });

  const globalMl = getGlobalMlModel();
  if (globalMl && targetPrice && targetPrice > 0) {
    const mlFeatsCtx = extractMlFeatureVector({
      price: spotPrice,
      targetPrice,
      yesIsAbove,
      minutesLeft,
      yesAsk,
      yesBid,
      noAsk,
      noBid,
      spreadCents,
      obiImbalance: 0,
      rsi,
      ema5,
      ema15,
      vwap,
      atrPct,
      bbPos,
      chg3mPct,
      chg15mPct,
      macro60mScore: ctx60m.score,
    });
    const mlProbCtx = predictLocalMlProbYes(globalMl, mlFeatsCtx);
    if (mlProbCtx !== null) {
      const mlConsCtx = blendLocalMlIntoConsensus({
        baseFairProbYes: probModels.fair_prob_yes,
        baseEnsemble: probModels.ensemble,
        mlProbYes: mlProbCtx,
        mlEnabled: Number(cfg.ml_model_enabled ?? 0) === 1,
        blendWeight: globalMl.blend_weight,
        skipBlend:
          cfg.strategy_mode === "endgame_safe" ||
          cfg.strategy_mode === "manual" ||
          cfg.strategy_mode === "copilot_manual",
      });
      probModels.ml_local = mlProbCtx;
      probModels.ml_blend_active = mlConsCtx.blendApplied;
      probModels.ml_blend_weight = mlConsCtx.blendWeight;
      if (mlConsCtx.blendApplied) {
        probModels.ensemble = mlConsCtx.blendedEnsemble;
        probModels.fair_prob_yes = mlConsCtx.blendedFairProbYes;
      }
    }
  }

  const openPosRaw = ticker && botInst.openPositions[ticker] ? botInst.openPositions[ticker] : null;
  const ctx: AiMarketContext = {
    ticker,
    series_ticker: series,
    asset,
    spot_price: spotPrice,
    target_price: targetPrice,
    yes_is_above: yesIsAbove,
    minutes_left: minutesLeft,
    yes_bid: yesBid,
    yes_ask: yesAsk,
    no_bid: noBid,
    no_ask: noAsk,
    spread_cents: spreadCents,
    ema5,
    ema15,
    rsi,
    atr_pct: atrPct,
    bb_pos: bbPos,
    vwap,
    vol_ratio: volRatio,
    chg_3m_pct: chg3mPct,
    chg_15m_pct: chg15mPct,
    regime,
    macro_60m_label: ctx60m.label,
    macro_60m_score: ctx60m.score,
    prob_models: probModels,
    recent_candles: candles.slice(-10).map((c) => ({
      close: c.close,
      high: c.high,
      low: c.low,
      volume: c.volume,
    })),
    open_position: openPosRaw
      ? { side: openPosRaw.side, entry_cents: openPosRaw.entry_cents, contracts: openPosRaw.contracts }
      : null,
  };

  return { ctx, cfg, botInst, marketSource, client };
}

function serializeAiContext(ctx: AiMarketContext) {
  return {
    ticker: ctx.ticker,
    series_ticker: ctx.series_ticker,
    asset: ctx.asset,
    spot_price: ctx.spot_price,
    target_price: ctx.target_price,
    minutes_left: Number(ctx.minutes_left.toFixed(2)),
    yes_ask: ctx.yes_ask,
    no_ask: ctx.no_ask,
    yes_bid: ctx.yes_bid,
    no_bid: ctx.no_bid,
    spread_cents: ctx.spread_cents,
    regime: ctx.regime,
    macro_60m_label: ctx.macro_60m_label,
    macro_60m_score: ctx.macro_60m_score,
    rsi: Number(ctx.rsi.toFixed(1)),
    atr_pct: Number(ctx.atr_pct.toFixed(3)),
    prob_models: ctx.prob_models,
  };
}

app.get("/api/candles", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const botInst = botManager.getBot(user.id);
  const rawSeries = String(req.query.series || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const series = VALID_15M_SERIES_SET.has(rawSeries) ? rawSeries : cfg.series_ticker || "KXBTC15M";
  const limParsed = parseStrictInt(req.query.limit ?? 120, { min: 30, max: 240 });
  const limit = limParsed.ok ? limParsed.value : 120;

  try {
    const sInfo = getKalshi15mSeriesInfo(series);
    const asset = sInfo.asset;
    const baseDecimals = sInfo.priceDecimals;
    const nowMs = Date.now();
    const botCachedEntry = botInst.getCachedActiveMarketEntry(series);
    const copCached = COPILOT_CACHE.get(user.id)?.data || null;
    const warmResolved = resolveAuthoritativeMarketTarget({
      series,
      fallbackDecimals: baseDecimals,
      nowMs,
      botCachedEntry,
      copilotSnapshot: copCached,
    });
    const needKalshiMarketFetch = warmResolved.target_source !== "kalshi_live";

    const [[, candles], [compositeSpot, sourcesCount], liveKalshiFetch] = await Promise.all([
      fetchCandles1m(series, limit),
      fetchCompositeSpotForSeries(series, { forceFresh: true }),
      needKalshiMarketFetch
        ? (async () => {
            let fetchedMarket: any | null = null;
            let publicSnapshot: Awaited<ReturnType<typeof fetchPublicKalshiSnapshot>> | null = null;
            if (hasApiKeys(cfg)) {
              try {
                fetchedMarket = await botInst.getActiveMarketFast(botInst.getClient(cfg), series, false);
              } catch {}
            }
            if (!fetchedMarket || extractTargetPrice(fetchedMarket) == null) {
              try {
                publicSnapshot = await fetchPublicKalshiSnapshot(series);
              } catch {}
            }
            return { fetchedMarket, publicSnapshot };
          })()
        : Promise.resolve({ fetchedMarket: null, publicSnapshot: null }),
    ]);

    const liveWsQuote = brtiStream.getLiveBrtiSpot(series, 4_500);
    const spotSource: "brti_ws" | "brti_rest" = liveWsQuote && liveWsQuote.spot > 0 ? "brti_ws" : "brti_rest";
    const spotTsMs = liveWsQuote?.tsMs || Date.now();

    const authoritative = needKalshiMarketFetch
      ? resolveAuthoritativeMarketTarget({
          series,
          fallbackDecimals: baseDecimals,
          nowMs: Date.now(),
          fetchedMarket: liveKalshiFetch.fetchedMarket,
          publicSnapshot: liveKalshiFetch.publicSnapshot,
          botCachedEntry: botInst.getCachedActiveMarketEntry(series),
          copilotSnapshot: COPILOT_CACHE.get(user.id)?.data || null,
        })
      : warmResolved;

    const priceDecimals = Math.max(baseDecimals, authoritative.target_decimals);
    const rawSpot =
      compositeSpot && compositeSpot > 0
        ? compositeSpot
        : candles.length > 0
          ? candles[candles.length - 1].close
          : 0;
    const rawAtrPct = candles.length >= 2 ? atrPctCalc(candles, 14) : 0.08 * (sInfo.atrScale || 1.0);

    const syncedNowMs = hasApiKeys(cfg) ? botInst.getClient(cfg).getSyncedNowMs() : Date.now();
    const ticker = authoritative.ticker || `${series}-PREVIEW`;
    const closeMs = authoritative.close_time ? Date.parse(authoritative.close_time) : NaN;
    const hasAuthoritativeClose = Number.isFinite(closeMs) && closeMs > 0;
    const minutesLeft =
      hasAuthoritativeClose && closeMs > syncedNowMs
        ? Math.max(0.02, (closeMs - syncedNowMs) / 60_000)
        : hasAuthoritativeClose
          ? 0
          : Math.max(0.5, 15 - ((new Date(syncedNowMs).getMinutes() % 15) + new Date(syncedNowMs).getSeconds() / 60));
    const roundStartSecEst = hasAuthoritativeClose
      ? Math.floor(closeMs / 1000) - 900
      : Math.floor(syncedNowMs / 1000 / 900) * 900;
    // Always use Kalshi's exact official floor_strike — NEVER fabricate a mismatched strike from Coinbase/Binance candle open.
    const targetPrice = authoritative.target_price;

    // Extract latest Kalshi quotes for live prediction parity & basis calibration (0ms from cache/WS)
    const copSnap = COPILOT_CACHE.get(user.id)?.data;
    const pubSnap = liveKalshiFetch.publicSnapshot || PUBLIC_KALSHI_CACHE.get(series)?.data || null;
    const qFromTicker = authoritative.ticker ? botInst.quotesByTicker?.[authoritative.ticker] : null;
    const yesBid =
      qFromTicker?.yes_bid ??
      (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.yes_bid : null) ??
      pubSnap?.yes_bid ??
      null;
    const yesAsk =
      qFromTicker?.yes_ask ??
      (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.yes_ask : null) ??
      pubSnap?.yes_ask ??
      null;
    const noBid =
      qFromTicker?.no_bid ??
      (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.no_bid : null) ??
      pubSnap?.no_bid ??
      null;
    const noAsk =
      qFromTicker?.no_ask ??
      (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.no_ask : null) ??
      pubSnap?.no_ask ??
      null;

    // Calibrate basis-prone futures/yield feeds (e.g. Gold GC=F contango vs Kalshi Spot) before indicators & rendering.
    // Crypto direct USD spot / BRTI feeds are never shifted.
    const basisProne = isBasisProneCategory(sInfo.category);
    const basisCal = estimateChartBasisCalibration({
      series,
      ticker: authoritative.ticker || null,
      category: sInfo.category,
      rawSpot,
      targetPrice,
      yesIsAbove: authoritative.yes_is_above,
      minutesLeft,
      atrPct: rawAtrPct,
      roundStartSec: roundStartSecEst,
      candles,
      yesBid,
      yesAsk,
      noBid,
      noAsk,
      nowMs: syncedNowMs,
    });

    // Yield the event loop before computing 960-tick basis + indicator arrays so UI chart rendering never stalls the 0.5s trading loop
    await new Promise<void>((r) => setImmediate(r));
    const rawTicks1s = brtiStream.getRecentTicks1s(series, 960);
    const shifted = applyChartBasisToSeries(candles, rawTicks1s, basisCal.unitScale, basisCal.basisOffset);
    const spot = basisCal.calibratedSpot && basisCal.calibratedSpot > 0 ? basisCal.calibratedSpot : rawSpot;

    // Bridge trailing Yahoo/REST 1m candle lag cleanly without corrupting stale historical candles
    const chartCandles = bridgeTrailingCandleGap(shifted.candles, spot, syncedNowMs, shifted.ticks1s);
    const closes = chartCandles.map((c) => c.close);
    const ema5Arr = emaSeries(closes, 5);
    const ema15Arr = emaSeries(closes, 15);
    const vwapArr = vwapSeries(chartCandles, 20);
    const rsiArr = rsiSeries(closes, 14);
    const atrPct = chartCandles.length >= 2 ? atrPctCalc(chartCandles, 14) : rawAtrPct;

    const ticks1s = shifted.ticks1s;
    const nowSecTick = Math.floor(syncedNowMs / 1000);
    if (spot > 0 && ticks1s.length > 0) {
      const lastPt = ticks1s[ticks1s.length - 1];
      if (lastPt.time < nowSecTick) {
        ticks1s.push({ time: nowSecTick, value: spot });
      } else if (lastPt.time === nowSecTick) {
        lastPt.value = spot;
      }
    }

    const kalshiRef = buildKalshiReferenceSnapshot({
      series,
      ticker: authoritative.ticker || null,
      syncedNowMs,
      closeTimeIso: authoritative.close_time,
      minutesLeftFallback: hasAuthoritativeClose ? null : minutesLeft,
      targetPrice,
      yesIsAbove: authoritative.yes_is_above,
      fallbackSpotPrice: spot,
      fallbackSpotSource: basisCal.calibrated ? `${spotSource}_calibrated` : spotSource,
      fallbackSpotSourcesCount: sourcesCount,
      fallbackSpotAgeMs: Math.max(0, syncedNowMs - spotTsMs),
      ticksOverride: basisCal.calibrated ? ticks1s : null,
      atrPct,
      book: { yesBid, yesAsk, noBid, noAsk },
    });

    const prediction = computeRealtimePrediction({
      spot: kalshiRef.ref_price ?? spot,
      targetPrice,
      yesIsAbove: authoritative.yes_is_above,
      minutesLeft: kalshiRef.close_time_authoritative ? Math.max(0.02, kalshiRef.minutes_left) : minutesLeft,
      atrPct,
      yesBid,
      yesAsk,
      noBid,
      noAsk,
      basisProneFeed: basisProne,
    });

    const firstTs = chartCandles[0]?.ts || 0;
    const seenMarkerKeys = new Set<string>();
    const recentTrades = getRecentTrades(40, user.id, cfg.mode)
      .filter((t) => String(t.ticker || "").toUpperCase().startsWith(series) && Number(t.price_cents || 0) >= 1)
      .map((t) => {
        const tsSec = Math.floor(Date.parse(t.created_at) / 1000 / 60) * 60;
        return {
          time: tsSec,
          side: t.side,
          price_cents: t.price_cents,
          contracts: t.contracts,
          pnl_usd: t.pnl_usd,
          ticker: t.ticker,
        };
      })
      .filter((m) => Number.isFinite(m.time) && m.time >= firstTs)
      .sort((a, b) => a.time - b.time)
      .filter((m) => {
        const key = `${m.time}::${String(m.side).toLowerCase().includes("yes") ? "yes" : "no"}`;
        if (seenMarkerKeys.has(key)) return false;
        seenMarkerKeys.add(key);
        return true;
      });

    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      series,
      asset,
      label: sInfo.label,
      category: sInfo.category,
      price_decimals: priceDecimals,
      target_decimals: authoritative.target_decimals,
      target_source: authoritative.target_source,
      yes_is_above: authoritative.yes_is_above,
      close_time: authoritative.close_time,
      synced_now_ms: kalshiRef.synced_now_ms,
      round_start_sec: kalshiRef.round_start_sec,
      round_close_sec: kalshiRef.round_close_sec,
      kalshi_ref: kalshiRef,
      spot,
      raw_spot: rawSpot,
      basis_calibrated: basisCal.calibrated,
      basis_offset: basisCal.basisOffset,
      basis_method: basisCal.method,
      spot_source: spotSource,
      spot_ts_ms: spotTsMs,
      sources_count: sourcesCount,
      atr_pct: Number(atrPct.toFixed(4)),
      yes_bid: yesBid,
      yes_ask: yesAsk,
      no_bid: noBid,
      no_ask: noAsk,
      prediction,
      ticker,
      target_price: targetPrice,
      minutes_left: Number((kalshiRef.close_time_authoritative ? kalshiRef.minutes_left : minutesLeft).toFixed(2)),
      ticks_1s: ticks1s,
      candles: chartCandles.map((c, idx) => ({
        time: Number(c.ts || 0),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        ema5: Number((ema5Arr[idx] ?? c.close).toFixed(priceDecimals)),
        ema15: Number((ema15Arr[idx] ?? c.close).toFixed(priceDecimals)),
        vwap: Number((vwapArr[idx] ?? c.close).toFixed(priceDecimals)),
        rsi: Number((rsiArr[idx] ?? 50).toFixed(1)),
      })),
      markers: recentTrades,
    });
  } catch (e: any) {
    res.status(503).json({ ok: false, error: e?.message || String(e) });
  }
});

function buildLiveTickPayload(uid: number, cfg: BotConfig, series: string, rawSpot: number, sources: number, spotSource: "brti_ws" | "brti_rest", tsMs: number) {
  const botInst = botManager.getBot(uid);
  const sInfo = getKalshi15mSeriesInfo(series);
  const syncedNowMs = hasApiKeys(cfg) ? botInst.getClient(cfg).getSyncedNowMs() : Date.now();
  const auth = resolveAuthoritativeMarketTarget({
    series,
    fallbackDecimals: sInfo.priceDecimals,
    nowMs: syncedNowMs,
    botCachedEntry: botInst.getCachedActiveMarketEntry(series),
    copilotSnapshot: COPILOT_CACHE.get(uid)?.data || null,
    publicSnapshot: PUBLIC_KALSHI_CACHE.get(series)?.data || null,
  });
  const closeMs = auth.close_time ? Date.parse(auth.close_time) : NaN;
  const hasAuthoritativeClose = Number.isFinite(closeMs) && closeMs > 0;
  const minutesLeft =
    hasAuthoritativeClose && closeMs > syncedNowMs
      ? Math.max(0.02, (closeMs - syncedNowMs) / 60_000)
      : hasAuthoritativeClose
        ? 0
        : Math.max(0.05, 15 - ((new Date(syncedNowMs).getMinutes() % 15) + new Date(syncedNowMs).getSeconds() / 60));

  const copSnap = COPILOT_CACHE.get(uid)?.data;
  const pubSnap = PUBLIC_KALSHI_CACHE.get(series)?.data || null;
  const qByTk = auth.ticker ? botInst.quotesByTicker?.[auth.ticker] : null;
  const wsOb = auth.ticker && hasApiKeys(cfg) ? botInst.getClient(cfg).getCachedOrderbookSummary(auth.ticker, 10_000) : null;

  const yesBid =
    wsOb?.yes_bid ??
    qByTk?.yes_bid ??
    (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.yes_bid : null) ??
    pubSnap?.yes_bid ??
    null;
  const yesAsk =
    wsOb?.yes_ask ??
    qByTk?.yes_ask ??
    (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.yes_ask : null) ??
    pubSnap?.yes_ask ??
    null;
  const noBid =
    wsOb?.no_bid ??
    qByTk?.no_bid ??
    (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.no_bid : null) ??
    pubSnap?.no_bid ??
    null;
  const noAsk =
    wsOb?.no_ask ??
    qByTk?.no_ask ??
    (copSnap && String(copSnap.series || "").toUpperCase() === series ? copSnap.no_ask : null) ??
    pubSnap?.no_ask ??
    null;

  const lastAn = botInst.lastAnalysis;
  const atrPct =
    lastAn && lastAn.asset === sInfo.asset && Number(lastAn.atr_pct) > 0
      ? Number(lastAn.atr_pct)
      : 0.08 * (sInfo.atrScale || 1.0);

  const basisProne = isBasisProneCategory(sInfo.category);
  const basisCal = estimateChartBasisCalibration({
    series,
    ticker: auth.ticker,
    category: sInfo.category,
    rawSpot,
    targetPrice: auth.target_price,
    yesIsAbove: auth.yes_is_above,
    minutesLeft,
    atrPct,
    yesBid,
    yesAsk,
    noBid,
    noAsk,
    nowMs: syncedNowMs,
  });
  const spot = basisCal.calibratedSpot && basisCal.calibratedSpot > 0 ? basisCal.calibratedSpot : rawSpot;
  const shiftedTicks = basisCal.calibrated
    ? applyChartBasisToSeries([], brtiStream.getRecentTicks1s(series, 960), basisCal.unitScale, basisCal.basisOffset).ticks1s
    : null;

  const kalshiRef = buildKalshiReferenceSnapshot({
    series,
    ticker: auth.ticker,
    syncedNowMs,
    closeTimeIso: auth.close_time,
    minutesLeftFallback: hasAuthoritativeClose ? null : minutesLeft,
    targetPrice: auth.target_price,
    yesIsAbove: auth.yes_is_above,
    fallbackSpotPrice: spot,
    fallbackSpotSource: basisCal.calibrated ? `${spotSource}_calibrated` : spotSource,
    fallbackSpotSourcesCount: sources,
    fallbackSpotAgeMs: Math.max(0, syncedNowMs - tsMs),
    ticksOverride: shiftedTicks,
    atrPct,
    book: { yesBid, yesAsk, noBid, noAsk },
  });

  const prediction = computeRealtimePrediction({
    spot: kalshiRef.ref_price ?? spot,
    targetPrice: auth.target_price,
    yesIsAbove: auth.yes_is_above,
    minutesLeft: kalshiRef.close_time_authoritative ? Math.max(0.02, kalshiRef.minutes_left) : minutesLeft,
    atrPct,
    yesBid,
    yesAsk,
    noBid,
    noAsk,
    basisProneFeed: basisProne,
  });

  return {
    ok: true,
    series,
    asset: sInfo.asset,
    label: sInfo.label,
    category: sInfo.category,
    spot: kalshiRef.ref_price ?? spot,
    raw_spot: rawSpot,
    basis_calibrated: basisCal.calibrated,
    basis_offset: basisCal.basisOffset,
    basis_unit_scale: basisCal.unitScale,
    basis_method: basisCal.method,
    sources,
    spot_source: spotSource,
    ts: tsMs,
    synced_now_ms: kalshiRef.synced_now_ms,
    round_start_sec: kalshiRef.round_start_sec,
    round_close_sec: kalshiRef.round_close_sec,
    kalshi_ref: kalshiRef,
    ticker: auth.ticker,
    target_price: auth.target_price,
    target_decimals: auth.target_decimals,
    target_source: auth.target_source,
    yes_is_above: auth.yes_is_above,
    close_time: auth.close_time,
    yes_bid: yesBid,
    yes_ask: yesAsk,
    no_bid: noBid,
    no_ask: noAsk,
    prediction,
  };
}

// Unified Kalshi BRTI operational reference endpoint (Truth Layer + 1s BRTI series + 15m round bounds)
app.get("/api/kalshi/brti", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const rawSeries = String(req.query.series || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const series = VALID_15M_SERIES_SET.has(rawSeries) ? rawSeries : cfg.series_ticker || "KXBTC15M";
  try {
    const liveWs = brtiStream.getLiveBrtiSpot(series, 4_500);
    const [spot, sources] = liveWs
      ? ([liveWs.spot, liveWs.sources] as [number, number])
      : await fetchCompositeSpotForSeries(series, { forceFresh: true });
    if (!spot || !(spot > 0)) {
      res.status(503).json({ ok: false, error: "brti_spot_unavailable" });
      return;
    }
    const tickPayload = buildLiveTickPayload(
      user.id,
      cfg,
      series,
      spot,
      sources,
      liveWs ? "brti_ws" : "brti_rest",
      liveWs?.tsMs || Date.now()
    );
    // Yield the event loop before computing 960-tick basis + indicator arrays so UI chart rendering never stalls the 0.5s trading loop
    await new Promise<void>((r) => setImmediate(r));
    const rawTicks1s = brtiStream.getRecentTicks1s(series, 960);
    const ticks1s = tickPayload.basis_calibrated
      ? applyChartBasisToSeries([], rawTicks1s, tickPayload.basis_unit_scale || 1, tickPayload.basis_offset || 0).ticks1s
      : rawTicks1s;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ...tickPayload,
      ticks_1s: ticks1s,
      server_time_ms: tickPayload.synced_now_ms,
    });
  } catch (e: any) {
    res.status(503).json({ ok: false, error: e?.message || String(e) });
  }
});

// Ultra-light live spot + prediction tick for the chart (0ms when BRTI WS is live, 250ms REST fallback)
app.get("/api/spot-tick", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const rawSeries = String(req.query.series || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const series = VALID_15M_SERIES_SET.has(rawSeries) ? rawSeries : cfg.series_ticker || "KXBTC15M";
  try {
    const liveWs = brtiStream.getLiveBrtiSpot(series, 4_500);
    const [spot, sources] = liveWs
      ? ([liveWs.spot, liveWs.sources] as [number, number])
      : await fetchCompositeSpotForSeries(series, { forceFresh: true });
    if (!spot || !(spot > 0)) {
      res.status(503).json({ ok: false, error: "spot_unavailable" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(
      buildLiveTickPayload(
        user.id,
        cfg,
        series,
        spot,
        sources,
        liveWs ? "brti_ws" : "brti_rest",
        liveWs?.tsMs || Date.now()
      )
    );
  } catch (e: any) {
    res.status(503).json({ ok: false, error: e?.message || String(e) });
  }
});

// Active SSE chart stream count per user + active cleanup handles for graceful shutdown
const ACTIVE_CHART_STREAMS_BY_USER = new Map<number, number>();
const ACTIVE_CHART_STREAM_CLOSERS = new Set<() => void>();

// Real-time Server-Sent Events stream (250ms BRTI WebSocket + throttled REST fallback, HTTP/3 QUIC hardened)
const CHART_SSE_KEEPALIVE_MS = 8_000;
const CHART_SSE_REST_REFRESH_MS = 2_000;
const CHART_SSE_MAX_LIFETIME_MS = 210_000; // Rotate cleanly before Cloud Run 300s proxy timeout

app.get("/api/stream/chart", (req, res) => {
  const user = getCurrentUser(req);
  const uid = user.id;
  const cfg = getConfig(uid);
  const rawSeries = String(req.query.series || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const series = VALID_15M_SERIES_SET.has(rawSeries) ? rawSeries : cfg.series_ticker || "KXBTC15M";

  const curStreams = ACTIVE_CHART_STREAMS_BY_USER.get(uid) || 0;
  if (curStreams >= 5) {
    res.status(429).json({ ok: false, error: "too_many_streams" });
    return;
  }
  ACTIVE_CHART_STREAMS_BY_USER.set(uid, curStreams + 1);

  // Prevent Node socket idle timeouts and disable Nagle buffering for instant SSE frames
  try {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    req.socket?.setKeepAlive?.(true, 10_000);
    req.socket?.setNoDelay?.(true);
  } catch {}

  // Avoid hop-by-hop `Connection: keep-alive` which is forbidden in HTTP/2 & HTTP/3 (QUIC / Cloud Run GFE)
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  let lastSentSig = "";
  let lastPushMs = 0;
  let cachedCfg = cfg;
  let cachedCfgMs = Date.now();
  let lastKeepaliveMs = Date.now();
  let lastRestFetchMs = 0;
  let lastKnownSpot = 0;
  let lastKnownSources = 1;
  let pendingRest = false;

  const safeWrite = (chunk: string): boolean => {
    if (closed || res.writableEnded || res.destroyed) return false;
    try {
      res.write(chunk);
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    ACTIVE_CHART_STREAM_CLOSERS.delete(cleanup);
    clearInterval(tickTimer);
    clearTimeout(rotateTimer);
    unsubWs();
    const cur = ACTIVE_CHART_STREAMS_BY_USER.get(uid) || 1;
    if (cur <= 1) ACTIVE_CHART_STREAMS_BY_USER.delete(uid);
    else ACTIVE_CHART_STREAMS_BY_USER.set(uid, cur - 1);
    try {
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch {}
  };

  const pushFrame = (spot: number, sources: number, spotSource: "brti_ws" | "brti_rest", tsMs: number, force = false) => {
    if (closed || !(spot > 0)) return;
    lastKnownSpot = spot;
    lastKnownSources = sources;
    const nowMs = Date.now();
    // Cap non-forced SSE frames at ~8 Hz (120ms) and refresh getConfig(uid) every 2s
    // to prevent CPU saturation during volatile BTC bursts while keeping chart real-time.
    if (!force && nowMs - lastPushMs < 120) return;
    if (nowMs - cachedCfgMs >= 2_000) {
      cachedCfg = getConfig(uid);
      cachedCfgMs = nowMs;
    }
    const effectiveTsMs = Number(tsMs) > 0 ? Number(tsMs) : nowMs;
    const payload = buildLiveTickPayload(uid, cachedCfg, series, spot, sources, spotSource, effectiveTsMs);
    const secBucket = Math.floor((payload.synced_now_ms || nowMs) / 1000);
    const sig = `${payload.spot}|${payload.target_price}|${payload.ticker}|${payload.yes_bid}|${payload.yes_ask}|${payload.no_bid}|${payload.no_ask}|${payload.kalshi_ref?.window_phase}|${payload.kalshi_ref?.chop_zone}|${secBucket}`;
    if (!force && sig === lastSentSig) return;
    lastSentSig = sig;
    lastPushMs = nowMs;
    lastKeepaliveMs = nowMs;
    safeWrite(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const emitLatest = async (force = false) => {
    if (closed) return;
    const liveWs = brtiStream.getLiveBrtiSpot(series, 4_500);
    if (liveWs && liveWs.spot > 0) {
      pushFrame(liveWs.spot, liveWs.sources, "brti_ws", liveWs.tsMs, force);
      return;
    }
    const nowMs = Date.now();
    const restElapsed = nowMs - lastRestFetchMs;
    // Re-emit quote/countdown parity between 2s REST refreshes (also prevents 4Hz REST hammering when a Forex feed returns empty)
    if (!force && restElapsed < CHART_SSE_REST_REFRESH_MS) {
      if (lastKnownSpot > 0) {
        pushFrame(lastKnownSpot, lastKnownSources, "brti_rest", nowMs, false);
      }
      return;
    }
    if (pendingRest) return;
    pendingRest = true;
    const shouldForceFresh = force || restElapsed >= CHART_SSE_REST_REFRESH_MS;
    lastRestFetchMs = nowMs;
    try {
      const [spot, sources] = await fetchCompositeSpotForSeries(series, { forceFresh: shouldForceFresh });
      if (!closed && spot && spot > 0) {
        pushFrame(spot, sources, "brti_rest", Date.now(), force);
      }
    } catch {
    } finally {
      pendingRest = false;
    }
  };

  const unsubWs = brtiStream.subscribe(series, (q) => {
    if (!closed && q.spot > 0) {
      pushFrame(q.spot, q.sources, "brti_ws", q.tsMs, false);
    }
  });

  // 250ms sync heartbeat for WS/quote parity + 8s QUIC-safe keepalive comment
  const tickTimer = setInterval(() => {
    if (closed) return;
    void emitLatest(false);
    const nowMs = Date.now();
    if (nowMs - lastKeepaliveMs >= CHART_SSE_KEEPALIVE_MS) {
      lastKeepaliveMs = nowMs;
      safeWrite(`: keepalive ${nowMs}\n\n`);
    }
  }, 250);

  // Graceful rotation before Cloud Run's proxy timeout prevents abrupt QUIC_TOO_MANY_RTOS drops
  const rotateTimer = setTimeout(() => {
    if (closed) return;
    safeWrite(`event: rotate\ndata: {"reason":"rotate"}\n\n`);
    cleanup();
  }, CHART_SSE_MAX_LIFETIME_MS);

  ACTIVE_CHART_STREAM_CLOSERS.add(cleanup);

  req.on("close", cleanup);
  req.on("error", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  // Immediately flush SSE preamble so HTTP/3 QUIC proxies receive body bytes in <1ms even on slow Forex/REST assets
  safeWrite(`retry: 3000\n: connected ${series}\n\n`);

  // Immediately push initial frame
  void emitLatest(true);
});

app.get("/api/prob-models/live", async (req, res) => {
  const user = getCurrentUser(req);
  try {
    const { ctx, cfg, marketSource } = await buildLiveAiContext(user.id);
    res.json({
      ok: true,
      prob_model: cfg.prob_model || "ensemble",
      market_source: marketSource,
      context: serializeAiContext(ctx),
    });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/ai/predict", async (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    res.status(402).json({ ok: false, error: "Cuenta pendiente o suscripción vencida. Activa un plan para usar análisis IA." });
    return;
  }
  let builtCtx: AiMarketContext | null = null;
  let builtSource = "spot_preview";
  try {
    const { ctx, marketSource } = await buildLiveAiContext(user.id);
    builtCtx = ctx;
    builtSource = marketSource;
    const prediction = await runGeminiMarketPrediction(ctx, {
      forceRefresh: Boolean(req.body?.force),
    });
    res.json({
      ok: true,
      market_source: marketSource,
      prediction,
      context: serializeAiContext(ctx),
    });
  } catch (e: any) {
    const status = classifyGeminiHttpStatus(e);
    res.status(status).json({
      ok: false,
      retryable: status === 503 || status === 429 || status === 502,
      model: getPrimaryAiModelName(),
      market_source: builtSource,
      context: builtCtx ? serializeAiContext(builtCtx) : null,
      error: formatGeminiErrorMessage(e),
    });
  }
});

app.post("/api/ai/optimize-profile", async (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    res.status(402).json({ ok: false, error: "Cuenta pendiente o suscripción vencida. Activa un plan para usar optimización IA." });
    return;
  }
  try {
    const { ctx, marketSource } = await buildLiveAiContext(user.id);
    // Parte 1, tarea 8a: el asesor SIEMPRE recibe los números del backtest.
    // Si el panel no los envió (el usuario no corrió un backtest antes), se
    // usan las filas del último ranking cacheado (misma fuente que el
    // ranking); si tampoco hay, Gemini decide solo con el régimen y el
    // prompt lo advierte. Antes, la llamada automática no pasaba las filas.
    let backtestRows = Array.isArray(req.body?.backtest_rows) ? req.body.backtest_rows : undefined;
    let backtestWindow = undefined as
      | { hours: number; usd_per_trade: number; window_start: string | null; window_end: string | null }
      | undefined;
    const cachedRanking = getLastBacktestRanking();
    if ((!backtestRows || backtestRows.length === 0) && cachedRanking) {
      backtestRows = cachedRanking.ranking.rows;
      backtestWindow = {
        hours: cachedRanking.ranking.window.hours,
        usd_per_trade: cachedRanking.ranking.window.usd_per_trade,
        window_start: cachedRanking.ranking.window.window_start,
        window_end: cachedRanking.ranking.window.window_end,
      };
    }
    // Por régimen (30-nov-2026): el asesor recibe los números separados
    // por régimen. El panel puede enviar backtest_by_regime; si no, se
    // deriva del último ranking cacheado (un solo régimen; el otro queda
    // SIN DATOS). Cuando hay números por régimen, el prompt NO lleva la
    // sección mezclada.
    const currentRegime = getRegime(Date.now());
    const bodyByRegime = req.body?.backtest_by_regime;
    let backtestByRegime: { weekday?: any[]; weekend?: any[] } | undefined;
    if (bodyByRegime && (Array.isArray(bodyByRegime.weekday) || Array.isArray(bodyByRegime.weekend))) {
      backtestByRegime = {
        weekday: Array.isArray(bodyByRegime.weekday) ? bodyByRegime.weekday : undefined,
        weekend: Array.isArray(bodyByRegime.weekend) ? bodyByRegime.weekend : undefined,
      };
    } else {
      const cachedByRegime = cachedRankingByRegime();
      if (cachedByRegime.weekday || cachedByRegime.weekend) {
        backtestByRegime = {
          weekday: cachedByRegime.weekday?.rows as any[] | undefined,
          weekend: cachedByRegime.weekend?.rows as any[] | undefined,
        };
      }
    }
    const recommendation = await runGeminiStrategyAdvisor({
      series_ticker: ctx.series_ticker,
      asset: ctx.asset,
      regime: ctx.regime,
      atr_pct: ctx.atr_pct,
      rsi: ctx.rsi,
      spread_cents: ctx.spread_cents,
      macro_60m_label: ctx.macro_60m_label,
      macro_60m_score: ctx.macro_60m_score,
      backtest_rows: backtestRows,
      backtest_window: backtestWindow,
      current_regime: currentRegime,
      backtest_by_regime: backtestByRegime,
    });
    // Parte 1, tareas 8b/8e/11: la recomendación queda REGISTRADA (con sus
    // números citados) en la única fuente que leen las dos pantallas de
    // Gemini; cada CAMBIO de recomendación queda en el audit log.
    const geminiRecord = recordGeminiRecommendation({
      recommended_preset: recommendation.recommended_preset,
      preset_label: recommendation.preset_label,
      confidence: recommendation.confidence,
      market_regime_note: recommendation.market_regime_note,
      reasoning: recommendation.reasoning,
      numbers_used: recommendation.numbers_used || [],
      backtest_window: recommendation.backtest_window,
      regime: recommendation.regime ?? currentRegime,
    });
    if (geminiRecord.changed) {
      recordAudit(
        user.id,
        user.email,
        "GEMINI_ADVISOR_CHANGE",
        recommendation.recommended_preset,
        `Gemini cambió de recomendación: ${geminiRecord.previous_preset} → ${recommendation.recommended_preset} (confianza ${recommendation.confidence}, puntaje sin calibrar)`,
        clientIp(req)
      );
    }
    const botInst = botManager.getBot(user.id);
    botInst.setGeminiRecommendation(recommendation);
    const hitRate = geminiHitRate();
    res.json({
      ok: true,
      market_source: marketSource,
      recommendation,
      // Tarea 8c: la confianza es un puntaje sin calibrar hasta n>=20 medidos.
      confidence_label: geminiConfidenceLabel(recommendation.confidence, hitRate.evaluated).text,
      confidence_calibrated: hitRate.measured,
      gemini_hit_rate: hitRate,
      gemini_changed_recommendation: geminiRecord.changed,
      gemini_previous_preset: geminiRecord.previous_preset,
      context: serializeAiContext(ctx),
    });
  } catch (e: any) {
    const status = classifyGeminiHttpStatus(e);
    let localFallback: AutoProfileSelectionResult | null = null;
    try {
      const b = botManager.getBot(user.id);
      const cfg = getConfig(user.id);
      const liveAnalysis = await getLiveAnalysisSnapshot(user.id, cfg, b);
      if (liveAnalysis) {
        localFallback = buildAutoProfileDecisionFromAnalysis(liveAnalysis, b.lastBalance);
      }
    } catch {}
    res.status(status).json({
      ok: false,
      retryable: status === 503 || status === 429 || status === 502,
      model: getPrimaryAiModelName(),
      local_fallback: localFallback,
      raw_error: e instanceof Error ? e.message : String(e),
      error: formatGeminiErrorMessage(e),
    });
  }
});

app.post("/api/ai/trade", async (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
    return;
  }
  const cfgCheck = getConfig(user.id);
  if (!hasApiKeys(cfgCheck)) {
    res.status(400).json({ ok: false, error: "Primero configura tu API Key ID y Clave Privada PEM en Ajustes." });
    return;
  }
  if (cfgCheck.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    res.status(403).json({ ok: false, error: "Trading LIVE bloqueado por ALLOW_LIVE_TRADING." });
    return;
  }
  if (cfgCheck.mode === "live" && user.role === "admin" && !getUserTotpState(user.id).enabled) {
    res.status(403).json({
      ok: false,
      needs_totp_setup: true,
      error: "Seguridad Admin LIVE: debes habilitar 2FA (Authenticator) en Configuración antes de operar en LIVE.",
    });
    return;
  }

  try {
    const { ctx, cfg, botInst, marketSource, client } = await buildLiveAiContext(user.id);
    if (marketSource !== "kalshi_live" || !client || !ctx.ticker || !ctx.target_price) {
      res.status(400).json({ ok: false, error: "No hay mercado binario activo en Kalshi para ejecutar orden IA." });
      return;
    }

    // Pre-AI fast gate: never spend Gemini quota or 1.2s–3.6s latency when a position is already open, spread, daily limits, or BOTH side prices already block execution!
    const allowStack = req.body?.allow_stack === true;
    const prevPosPre = botInst.openPositions[ctx.ticker];
    if (prevPosPre && Number(prevPosPre.contracts || 0) > 0 && !allowStack) {
      res.json({
        ok: false,
        executed: false,
        prediction: null,
        error: `Ya tienes una posición abierta en ${ctx.ticker} (${prevPosPre.contracts}x ${prevPosPre.side.toUpperCase()} @ ${prevPosPre.entry_cents}¢). Ciérrala antes de ejecutar otra orden IA para evitar duplicar riesgo.`,
      });
      return;
    }
    const minPxCfg = Number(cfg.min_price_cents ?? 22);
    const maxPxCfg = Number(cfg.max_price_cents ?? 78);
    const yesTradablePre =
      (!prevPosPre || prevPosPre.side === "yes") &&
      ctx.yes_ask !== null &&
      ctx.yes_ask >= minPxCfg &&
      ctx.yes_ask <= maxPxCfg;
    const noTradablePre =
      (!prevPosPre || prevPosPre.side === "no") &&
      ctx.no_ask !== null &&
      ctx.no_ask >= minPxCfg &&
      ctx.no_ask <= maxPxCfg;
    if (!yesTradablePre && !noTradablePre) {
      res.json({
        ok: false,
        executed: false,
        prediction: null,
        error: `Precio fuera de tu rango (${minPxCfg}¢–${maxPxCfg}¢): YES Ask ${ctx.yes_ask ?? "--"}¢ · NO Ask ${ctx.no_ask ?? "--"}¢ (llamada IA omitida para ahorrar cuota y latencia).`,
      });
      return;
    }
    if (ctx.spread_cents > Number(cfg.max_spread_cents ?? 6)) {
      res.json({
        ok: false,
        executed: false,
        prediction: null,
        error: `Spread actual (${ctx.spread_cents}¢) supera el máximo permitido (${cfg.max_spread_cents}¢) (llamada IA omitida).`,
      });
      return;
    }
    const maxDailyCapPre = Number(cfg.max_daily_spend_usd || 0);
    const todayLossPre = getTodaySpend(cfg.mode, user.id);
    if (maxDailyCapPre > 0 && todayLossPre >= maxDailyCapPre) {
      res.json({
        ok: false,
        executed: false,
        prediction: null,
        error: `Límite de gasto diario alcanzado ($${todayLossPre.toFixed(2)} / $${maxDailyCapPre.toFixed(2)}).`,
      });
      return;
    }

    // If only ONE side is within the user's configured price bounds, hint quant_candidate so Gemini evaluates the executable side
    const aiTradeCtx: AiMarketContext =
      yesTradablePre && !noTradablePre && !ctx.quant_candidate
        ? {
            ...ctx,
            quant_candidate: {
              side: "yes",
              edge_cents: Number(((ctx.prob_models.ensemble * 100) - (ctx.yes_ask ?? 50)).toFixed(1)),
              confluence_score: 3,
              source: `Rango permitido ${minPxCfg}-${maxPxCfg}c (solo YES elegible)`,
            },
          }
        : !yesTradablePre && noTradablePre && !ctx.quant_candidate
          ? {
              ...ctx,
              quant_candidate: {
                side: "no",
                edge_cents: Number((((1 - ctx.prob_models.ensemble) * 100) - (ctx.no_ask ?? 50)).toFixed(1)),
                confluence_score: 3,
                source: `Rango permitido ${minPxCfg}-${maxPxCfg}c (solo NO elegible)`,
              },
            }
          : ctx;

    const prediction = await runGeminiMarketPrediction(aiTradeCtx, { forceRefresh: Boolean(req.body?.force) });
    const minConf = Math.max(40, Math.min(95, Math.trunc(Number(cfg.ai_min_confidence ?? 65))));

    if (prediction.decision === "wait") {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Gemini recomienda ESPERAR: ${prediction.reasoning}`,
      });
      return;
    }
    if (prediction.confidence < minConf) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Confianza IA (${prediction.confidence}%) por debajo del mínimo configurado (${minConf}%).`,
      });
      return;
    }

    const side = prediction.decision;
    const prevPos = botInst.openPositions[ctx.ticker];
    if (prevPos && Number(prevPos.contracts || 0) > 0 && !allowStack) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Ya existe una posición abierta en ${ctx.ticker} (${prevPos.contracts}x ${prevPos.side.toUpperCase()} @ ${prevPos.entry_cents}¢). Orden IA cancelada para evitar duplicar riesgo.`,
      });
      return;
    }
    if (prevPos && prevPos.side !== side) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Posición opuesta (${prevPos.side.toUpperCase()}) abierta en ${ctx.ticker}. Ciérrala antes de invertir dirección.`,
      });
      return;
    }

    const askPx = side === "yes" ? ctx.yes_ask : ctx.no_ask;
    if (!askPx || askPx < cfg.min_price_cents || askPx > cfg.max_price_cents) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Precio Ask ${side.toUpperCase()} (${askPx ?? "--"}¢) fuera de rango (${cfg.min_price_cents}¢–${cfg.max_price_cents}¢).`,
      });
      return;
    }
    if (ctx.spread_cents > cfg.max_spread_cents) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Spread (${ctx.spread_cents}¢) supera el máximo permitido (${cfg.max_spread_cents}¢).`,
      });
      return;
    }

    const selEdge = side === "yes" ? prediction.edge_yes_cents : prediction.edge_no_cents;
    if (selEdge < Number(cfg.min_edge_cents ?? 5)) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Ventaja IA (${selEdge >= 0 ? "+" : ""}${selEdge.toFixed(1)}¢) menor que Edge mínimo (${cfg.min_edge_cents}¢).`,
      });
      return;
    }

    if (botInst.isTickerOrderInFlight(ctx.ticker)) {
      res.status(409).json({
        ok: false,
        executed: false,
        prediction,
        error: `Ya hay una orden en vuelo para ${ctx.ticker}. Espera a que finalice antes de enviar otra.`,
      });
      return;
    }

    // Refresh live orderbook in parallel with balance right after Gemini returns (strict execution freshness)
    const [freshObFast, bal] = await Promise.all([
      client.getLiveOrderbookSummaryFast(ctx.ticker, 3, { forExecution: true }),
      botInst.getBalanceFast(client, false),
    ]);
    const freshObAiS = freshObFast.summary;
    const liveAskAi = side === "yes" ? freshObAiS.yes_ask : freshObAiS.no_ask;
    const liveBidAi = side === "yes" ? freshObAiS.yes_bid : freshObAiS.no_bid;
    if (freshObFast.source === "http_error" || liveAskAi === null || liveBidAi === null) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Libro de órdenes fresco no disponible en ${ctx.ticker} (${freshObFast.source}). Operación IA abortada por seguridad.`,
      });
      return;
    }
    const fairSideAiCents = (side === "yes" ? prediction.fair_prob_yes : 1 - prediction.fair_prob_yes) * 100;
    const aiGuard = evaluateFreshEntryPrice({
      plannedAsk: askPx,
      liveAsk: liveAskAi,
      liveBid: liveBidAi,
      minPriceCents: Number(cfg.min_price_cents),
      maxPriceCents: Number(cfg.max_price_cents),
      maxSpreadCents: Math.trunc(Number(cfg.max_spread_cents ?? 6)),
      fairSideCents: fairSideAiCents,
      minEdgeCents: Number(cfg.min_edge_cents ?? 5),
      maxDriftCents: 1,
    });
    if (!aiGuard.allowed) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: aiGuard.reason || "Precio se movió durante el análisis IA.",
      });
      return;
    }
    const execAskAi = aiGuard.execAsk;

    const maxDailyCapAi = Number(cfg.max_daily_spend_usd || 0);
    const todayLossAi = getTodaySpend(cfg.mode, user.id);
    const remainingDaily = maxDailyCapAi > 0 ? Math.max(0, maxDailyCapAi - todayLossAi) : 1_000_000;
    const chosenProb = side === "yes" ? prediction.fair_prob_yes : 1 - prediction.fair_prob_yes;
    const aiSizing = computeDynamicPositionSize({
      sizingMode: (cfg.sizing_mode || "pct_balance") as SizingMode,
      orderSizePct: Number(cfg.order_size_pct ?? 4),
      orderSizeUsd: Number(cfg.order_size_usd ?? 100),
      contractsPerTrade: Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(Number(cfg.contracts_per_trade ?? 3)))),
      maxOrderUsd: Math.min(HARD_MAX_ORDER_USD, Math.max(1, Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD))),
      useKelly: Boolean(Number(cfg.use_kelly ?? 1)),
      kellyFraction: Number(cfg.kelly_fraction ?? 0.25),
      fairProb: chosenProb,
      priceCents: execAskAi,
      balanceUsd: bal,
      remainingDailyUsd: remainingDaily,
      aiContractsMult: prediction.suggested_contracts_mult,
    });
    const qty = Math.max(1, aiSizing.contracts);
    const estCost = ((qty * execAskAi) / 100) + (qty * kalshiTakerFeeCents(execAskAi)) / 100;

    if (maxDailyCapAi > 0 && todayLossAi >= maxDailyCapAi) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Límite de gasto diario alcanzado ($${todayLossAi.toFixed(2)} / $${maxDailyCapAi.toFixed(2)}).`,
      });
      return;
    }
    if (bal !== null && estCost > bal * 0.95) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Saldo insuficiente ($${bal.toFixed(2)}) para ${qty}x @ ${execAskAi}¢.`,
      });
      return;
    }

    const liqPlanAi = planLiquidityProtectedOrder({
      desiredContracts: qty,
      side,
      targetAskCents: execAskAi,
      orderbook: freshObAiS,
      guardMode: (cfg.liquidity_guard_mode || "maker_overflow") as LiquidityGuardMode,
      maxBookImpactCents: Math.trunc(Number(cfg.max_book_impact_cents ?? 1)),
    });
    const tOrder = Date.now();
    let orderRes: any = { order_id: "", client_order_id: "", filled: 0, avg_price_cents: execAskAi, latency_ms: 0 };
    let filled = 0;
    let fillPx = execAskAi;
    let costUsd = 0;
    let tpPlaced: number | null = null;

    botInst.markTickerOrderInFlight(ctx.ticker);
    try {
      if (liqPlanAi.iocContracts > 0) {
        orderRes = await client.placeOrderFast({
          ticker: ctx.ticker,
          side,
          action: "buy",
          count: liqPlanAi.iocContracts,
          priceCents: liqPlanAi.iocPriceCents,
          orderType: "ioc",
        });
        filled = orderRes.filled;
      }
      const aiMakerOverflow =
        liqPlanAi.guardMode === "maker_overflow" && liqPlanAi.wasProtected
          ? Math.max(0, qty - filled)
          : liqPlanAi.makerContracts;
      if (aiMakerOverflow > 0 && liqPlanAi.guardMode === "maker_overflow") {
        try {
          let aiMakerPx = liqPlanAi.makerPriceCents;
          const mRes = await client
            .placeOrderFast({
              ticker: ctx.ticker,
              side,
              action: "buy",
              count: aiMakerOverflow,
              priceCents: aiMakerPx,
              orderType: "limit",
              postOnly: true,
              quietPostOnlyCross: true,
            })
            .catch(async (crossErr: any) => {
              const errTxt = String(crossErr?.message || crossErr || "");
              if (/post[_\s-]*only|would[_\s-]*cross/i.test(errTxt) && aiMakerPx > 1) {
                aiMakerPx = Math.max(1, aiMakerPx - 1);
                return client.placeOrderFast({
                  ticker: ctx.ticker,
                  side,
                  action: "buy",
                  count: aiMakerOverflow,
                  priceCents: aiMakerPx,
                  orderType: "limit",
                  postOnly: true,
                  quietPostOnlyCross: true,
                });
              }
              throw crossErr;
            });
          let makerFilled = mRes.filled || 0;
          if (mRes.order_id && makerFilled < aiMakerOverflow) {
            // Bounded wait + guaranteed cancel so overflow Maker orders are never left orphaned on the book
            await new Promise((r) => setTimeout(r, 900));
            await client.cancelOrderFast(mRes.order_id, { marketTicker: ctx.ticker }).catch(() => {});
            await new Promise((r) => setTimeout(r, 45));
            const finalMOrd = await client.getOrder(mRes.order_id, ctx.ticker).catch(() => null);
            const finalMFilled = Math.max(
              makerFilled,
              Number(finalMOrd?.fill_count || finalMOrd?.fill_count_fp || finalMOrd?.filled_count || 0)
            );
            makerFilled = Math.trunc(finalMFilled);
          }
          if (makerFilled > 0) filled += makerFilled;
          logEvent(
            "INFO",
            `IA anti-barrido en ${ctx.ticker}: ${filled}x totales (${makerFilled}/${aiMakerOverflow}x Maker @ ${aiMakerPx}¢; resto cancelado).`,
            user.id
          );
        } catch {
          // Best-effort overflow maker leg
        }
      }
      if (filled <= 0) {
        res.json({
          ok: false,
          executed: false,
          prediction,
          error: `Orden IA IOC no llenada en ${ctx.ticker} @ ${execAskAi}¢ (${orderRes.latency_ms}ms).`,
        });
        return;
      }

      fillPx = orderRes.avg_price_cents || execAskAi;
      costUsd = Number(((filled * fillPx) / 100).toFixed(2));
      botInst.lastBalanceTs = 0;
      COPILOT_CACHE.delete(user.id);

      logEvent(
        "TRADE",
        `IA GEMINI ${cfg.mode.toUpperCase()} ${filled}x ${side.toUpperCase()} en ${ctx.ticker} @ ${fillPx}¢ ($${costUsd.toFixed(2)}) · ${orderRes.latency_ms}ms | Conf ${prediction.confidence}% | ${prediction.reasoning}`,
        user.id
      );
      const pmAi = ctx.prob_models;
      recordTrade({
        mode: cfg.mode,
        ticker: ctx.ticker,
        side,
        price_cents: fillPx,
        contracts: filled,
        cost_usd: costUsd,
        reason: `IA Gemini (${prediction.confidence}% conf · +${selEdge.toFixed(1)}¢ EV · ${orderRes.latency_ms}ms) | ${prediction.reasoning}`,
        client_order_id: orderRes.client_order_id || orderRes.order_id || "",
        order_id: orderRes.order_id || "",
        pnl_usd: 0,
        user_id: user.id,
        predicted_prob_yes: prediction.fair_prob_yes,
        model_probs: pmAi
          ? {
              ensemble: pmAi.ensemble,
              student_t_jumps: pmAi.student_t_jumps,
              parkinson_drift: pmAi.parkinson_drift,
              mean_reversion_ou: pmAi.mean_reversion_ou,
              gbm_classic: pmAi.gbm_classic,
            }
          : undefined,
      });

      const cur = botInst.openPositions[ctx.ticker];
      const sameSideAi = Boolean(cur && cur.side === side);
      if (cur && cur.side === side) {
        const newCt = cur.contracts + filled;
        cur.entry_cents = Math.round((cur.contracts * cur.entry_cents + filled * fillPx) / Math.max(1, newCt));
        cur.contracts = newCt;
      } else {
        botInst.openPositions[ctx.ticker] = { side, entry_cents: fillPx, contracts: filled };
      }
      const pos = botInst.openPositions[ctx.ticker];
      savePosition(
        cfg.mode,
        ctx.ticker,
        pos.side,
        pos.entry_cents,
        pos.contracts,
        sameSideAi
          ? { user_id: user.id }
          : {
              user_id: user.id,
              tp_order_id: "",
              tp_price: 0,
              trail_armed: false,
              be_armed: false,
              is_external: false,
              is_endgame: false,
              runner_100c: false,
              scale_out_50: false,
            }
      );

      // Place resting TP Maker if TP configured or recommended by Gemini
      const tpCfg = Math.trunc(cfg.tp_cents || prediction.recommended_tp_cents || 0);
      if (tpCfg > 0) {
        const tpCap = pos.entry_cents <= 88 ? 95 : 99;
        const tpPx = Math.min(tpCap, Math.max(pos.entry_cents + 2, pos.entry_cents + tpCfg));
        const tpRes = await botInst.upsertPositionTp(ctx.ticker, tpPx);
        if (tpRes.ok) tpPlaced = tpRes.tp_price ?? tpPx;
      }
    } finally {
      botInst.clearTickerOrderInFlight(ctx.ticker);
    }

    recordAudit(
      user.id,
      user.email,
      "AI_GEMINI_TRADE",
      ctx.ticker,
      `${filled}x ${side.toUpperCase()} @ ${fillPx}¢ (${prediction.confidence}% conf · ${orderRes.latency_ms}ms)`,
      clientIp(req)
    );

    res.json({
      ok: true,
      executed: true,
      ticker: ctx.ticker,
      side,
      filled,
      price_cents: fillPx,
      cost_usd: costUsd,
      tp_cents: tpPlaced,
      latency_ms: Date.now() - tOrder,
      kalshi_ms: orderRes.latency_ms,
      prediction,
    });
  } catch (e: any) {
    const status = classifyGeminiHttpStatus(e);
    res.status(status).json({
      ok: false,
      executed: false,
      retryable: status === 503 || status === 429 || status === 502,
      model: getPrimaryAiModelName(),
      error: formatKalshiErrorMessage(formatGeminiErrorMessage(e)),
    });
  }
});

// Por régimen (30-nov-2026): el último ranking cacheado es de UN régimen
// (el del backtest que lo generó). Esta vista separa sus filas por régimen
// sin inventar datos: el régimen sin ranking queda en null ("SIN DATOS") y
// un ranking mezclado ("all") o sin régimen no se atribuye a ningún régimen.
function cachedRankingByRegime(): {
  current_regime: Regime;
  weekday: { rows: unknown[]; window: unknown } | null;
  weekend: { rows: unknown[]; window: unknown } | null;
  note: string;
} {
  const currentRegime = getRegime(Date.now());
  const cached = getLastBacktestRanking();
  const rankingRegime = cached?.ranking.window.regime;
  const entry =
    cached && (rankingRegime === "weekday" || rankingRegime === "weekend")
      ? { rows: cached.ranking.rows, window: cached.ranking.window }
      : null;
  const weekday = rankingRegime === "weekday" ? entry : null;
  const weekend = rankingRegime === "weekend" ? entry : null;
  const note = !cached
    ? "SIN DATOS: no hay backtest cacheado; corre un backtest de 7 días por régimen primero"
    : rankingRegime === "all" || rankingRegime === undefined
      ? "SIN DATOS por régimen: el último backtest es mezclado (all) o sin régimen; corre un backtest con filtro weekday/weekend"
      : `Último backtest: régimen ${rankingRegime} (${cached.ranking.window.hours}h); el otro régimen está SIN DATOS`;
  return { current_regime: currentRegime, weekday, weekend, note };
}

app.post("/api/backtest", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const series = String(req.body?.series_ticker || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  if (!VALID_15M_SERIES_SET.has(series)) {
    res.status(400).json({ ok: false, error: "Serie 15m inválida." });
    return;
  }
  // Parte 1, tarea 3: ventana hasta 7 días (168h) — el ranking por defecto
  // usa 168h; 24h queda como vista rápida (el ranking la marca insuficiente).
  const hoursParsed = parseStrictInt(req.body?.hours ?? 168, { min: 4, max: 168, label: "Horas de backtest" });
  if (!hoursParsed.ok) {
    res.status(400).json({ ok: false, error: hoursParsed.error });
    return;
  }
  const hours = hoursParsed.value;
  // Por régimen (30-nov-2026): filtro all|weekday|weekend, por defecto
  // weekday (días de semana, lunes–viernes, en America/Chicago). Un valor
  // inválido se rechaza, no se asume en silencio.
  const regimeRaw = req.body?.regime;
  if (regimeRaw !== undefined && regimeRaw !== null && String(regimeRaw).trim() !== "") {
    const normalized = String(regimeRaw).trim().toLowerCase();
    if (normalized !== "all" && normalized !== "weekday" && normalized !== "weekend") {
      res.status(400).json({ ok: false, error: "Régimen inválido: usa 'all', 'weekday' o 'weekend'." });
      return;
    }
  }
  const regime: RegimeFilter = parseRegimeFilter(regimeRaw, "weekday");
  let usdPerTrade = 0;
  if (req.body?.usd_per_trade !== undefined && req.body?.usd_per_trade !== null && String(req.body.usd_per_trade).trim() !== "") {
    if (Number(req.body.usd_per_trade) === -1 || String(req.body.usd_per_trade).trim() === "-1") {
      usdPerTrade = -1;
    } else {
      const usdParsed = parseStrictFloat(req.body.usd_per_trade, {
        min: 0,
        max: HARD_MAX_ORDER_USD,
        decimals: 2,
        label: "Monto USD por trato",
      });
      if (!usdParsed.ok) {
        res.status(400).json({ ok: false, error: usdParsed.error });
        return;
      }
      usdPerTrade = usdParsed.value;
    }
  }
  const ctParsed = parseStrictInt(req.body?.contracts ?? 1, {
    min: 0,
    max: HARD_MAX_CONTRACTS_PER_ORDER,
    label: "Contratos de backtest",
  });
  if (!ctParsed.ok) {
    res.status(400).json({ ok: false, error: ctParsed.error });
    return;
  }
  const fixedCt = ctParsed.value;
  // Parte 1, tarea 5: la ventana se puede congelar pasando end_ms (borde
  // derecho en ms); si no se pasa, se congela en el minuto actual.
  const endMsRaw = req.body?.end_ms !== undefined && req.body?.end_ms !== null ? Number(req.body.end_ms) : NaN;
  const endMs = Number.isFinite(endMsRaw) && endMsRaw > 0 ? Math.floor(endMsRaw / 60_000) * 60_000 : undefined;
  const checkStability = req.body?.check_stability === true || String(req.body?.check_stability || "") === "1";
  try {
    const liveBal = botManager.getBot(user.id).lastBalance;
    if (checkStability) {
      // Parte 1, tarea 4: mismo ranking a $25/$50/$100 sobre las mismas
      // velas congeladas; si el ganador cambia: "SIN GANADOR ESTABLE".
      const stabilityResult = await runPresetsBacktestWithStability(series, cfg, hours, liveBal, { endMs, regime });
      const botInst = botManager.getBot(user.id);
      botInst.setProfileRanking(stabilityResult.by_size["$25"].ranking);
      rememberBacktestRanking(stabilityResult.by_size["$25"].ranking, stabilityResult.stability);
      res.json({ ...stabilityResult, usd_per_trade: usdPerTrade });
      return;
    }
    const result = await runPresetsBacktest(series, cfg, hours, fixedCt, usdPerTrade, liveBal, { endMs, regime });
    // El ranking queda cacheado: el asesor Gemini y el auto-switch leen de
    // esta misma fuente (tareas 1 y 6), no de otra corrida distinta.
    const botInst = botManager.getBot(user.id);
    botInst.setProfileRanking(result.ranking);
    rememberBacktestRanking(result.ranking, null);
    res.json(result);
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e?.message || String(e) });
  }
});

// Parte 1, tarea 9: validación fuera de muestra (walk-forward). Elige el
// perfil con los días 1–6 y lo prueba en el día 7, avanzando un día cada
// vez. Solo simulación: no toca el bot en vivo.
// Por régimen (30-nov-2026): entreno y test son del MISMO régimen en
// America/Chicago; el resultado trae veredictos separados en by_regime
// (weekday/weekend) y nunca un solo número mezclado.
app.post("/api/walk-forward", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const series = String(req.body?.series_ticker || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  if (!VALID_15M_SERIES_SET.has(series)) {
    res.status(400).json({ ok: false, error: "Serie 15m inválida." });
    return;
  }
  const hoursParsed = parseStrictInt(req.body?.hours ?? 168, { min: 96, max: 336, label: "Horas de walk-forward" });
  if (!hoursParsed.ok) {
    res.status(400).json({ ok: false, error: hoursParsed.error });
    return;
  }
  const hours = hoursParsed.value;
  const usdParsed = parseStrictFloat(req.body?.usd_per_trade ?? 25, {
    min: 1,
    max: HARD_MAX_ORDER_USD,
    decimals: 2,
    label: "Monto USD por trato",
  });
  if (!usdParsed.ok) {
    res.status(400).json({ ok: false, error: usdParsed.error });
    return;
  }
  try {
    const liveBal = botManager.getBot(user.id).lastBalance;
    const endMs = Math.floor(Date.now() / 60_000) * 60_000;
    const [asset, candles] = await fetchHistory1m(series, hours, { endMs });
    const { configs } = buildPresetSimConfigs(series, cfg, 0, usdParsed.value, liveBal);
    const activeKey = detectActivePresetKey(cfg) || "conservador";
    const result = runWalkForward(candles, configs, {
      seriesTicker: series,
      hours,
      usdPerTrade: usdParsed.value,
      activeKey,
      trainDays: 6,
      testDays: 1,
    });
    res.json({
      ok: true,
      asset,
      series_ticker: series,
      hours,
      usd_per_trade: usdParsed.value,
      window_start: candles.length > 0 ? new Date(candles[0].ts * 1000).toISOString() : null,
      window_end: candles.length > 0 ? new Date(candles[candles.length - 1].ts * 1000).toISOString() : null,
      frozen_at: new Date(endMs).toISOString(),
      ...result,
    });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e?.message || String(e) });
  }
});

// Parte 1, tarea 8e: ÚNICA fuente del estado del asesor Gemini. Las dos
// pantallas (Cerebro IA del Command Center y Recomendación IA de Perfiles
// & IA) leen de aquí y muestran lo mismo.
app.get("/api/ai/advisor-state", async (req, res) => {
  const user = getCurrentUser(req);
  const state = getGeminiAdvisorState();
  const hitRate = state.hit_rate;
  // Por régimen (30-nov-2026): los números del backtest separados por
  // régimen (el régimen sin ranking queda en null = "SIN DATOS"); Gemini
  // nunca recomienda por números mezclados.
  const byRegime = cachedRankingByRegime();
  res.json({
    ok: true,
    last: state.last,
    history: state.history,
    hit_rate: hitRate,
    total_recorded: state.total_recorded,
    confidence_label: state.last
      ? geminiConfidenceLabel(state.last.confidence, hitRate.evaluated).text
      : null,
    confidence_calibrated: hitRate.measured,
    current_regime: byRegime.current_regime,
    backtest_by_regime: {
      weekday: byRegime.weekday,
      weekend: byRegime.weekend,
      note: byRegime.note,
    },
    // Vista de auditoría (tarea 11): cambios de perfil y discrepancias aislados por usuario.
    switch_log: getProfileSwitchLog(15, user.id),
    switch_disagreements: findSwitchDisagreements(15, user.id),
    auto_switch_mode: botManager.getBot(user.id).getAutoSwitchMode(),
  });
});

// Parte 1, tarea 6: modo de auto-cambio. "hierarchy" (por defecto:
// backtest propone, reglas vetan, Gemini asesora) o "rules" (solo reglas,
// mientras se valida el sistema). En memoria; pendiente persistirlo como
// campo en database.ts (lo gestiona otro agente).
app.post("/api/profile-switch-mode", async (req, res) => {
  const admin = requireAdmin(req);
  const mode = String(req.body?.mode || "").trim().toLowerCase();
  if (mode !== "hierarchy" && mode !== "rules") {
    res.status(400).json({ ok: false, error: "Modo inválido: usa 'hierarchy' o 'rules'." });
    return;
  }
  setAutoSwitchMode(mode as AutoSwitchMode);
  const botInst = botManager.getBot(admin.id);
  botInst.setAutoSwitchMode(mode as AutoSwitchMode);
  recordAudit(
    admin.id,
    admin.email,
    "AUTO_SWITCH_MODE",
    mode,
    mode === "rules"
      ? "Auto-cambio restringido a solo reglas (validación del sistema)"
      : "Auto-cambio en jerarquía completa (backtest propone, reglas vetan, Gemini asesora)",
    clientIp(req)
  );
  res.json({ ok: true, auto_switch_mode: mode });
});

function sanitizeAnclaReportValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => sanitizeAnclaReportValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(secret|token|password|private_key|api_key|pem|authorization|cookie)/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeAnclaReportValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

// Read-only admin endpoint for Ancla Fase 2 report (avoids opening Render Web Shell; never returns secrets)
app.get("/api/ancla/report", (req, res) => {
  requireAdmin(req);
  const baseDir = path.resolve(
    (process.env.ANCLA_FASE2_DATA_DIR || "").trim() || "/var/data/ancla-ofi-fase2"
  );
  const reportPath = path.join(baseDir, "ancla-fase2-report.json");
  if (!reportPath.startsWith(baseDir + path.sep)) {
    res.status(400).json({ ok: false, exists: false, report: null, error: "Ruta de reporte inválida." });
    return;
  }
  try {
    if (!fs.existsSync(reportPath)) {
      res.status(404).json({
        ok: false,
        exists: false,
        report: null,
        error: "Aún no existe ancla-fase2-report.json en el disco.",
      });
      return;
    }
    const stat = fs.statSync(reportPath);
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) {
      res.status(413).json({
        ok: false,
        exists: true,
        report: null,
        error: "Archivo de reporte inválido o excede 5 MB.",
      });
      return;
    }
    const raw = fs.readFileSync(reportPath, "utf8");
    const parsed = JSON.parse(raw);
    const sanitized = sanitizeAnclaReportValue(parsed);
    const ageSec = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 1000));
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      exists: true,
      file_mtime_iso: stat.mtime.toISOString(),
      file_age_sec: ageSec,
      report: sanitized,
    });
  } catch (err: any) {
    res.status(500).json({
      ok: false,
      exists: false,
      report: null,
      error: `No se pudo leer ancla-fase2-report.json: ${String(err?.message || "error de lectura").slice(0, 140)}`,
    });
  }
});

// Error handler matching FastAPI exception handler
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    const reqPath = req.path || "";
    const acceptHdr = String(req.headers.accept || "");
    const wantsJson = reqPath.startsWith("/api/") || (acceptHdr.includes("application/json") && !acceptHdr.includes("text/html"));
    if (wantsJson) {
      res.status(err.statusCode).json({ detail: err.message, ok: false, error: err.message });
      return;
    }
    if (err.statusCode === 401) {
      res.redirect(303, "/login");
      return;
    }
    const msg = encodeURIComponent(err.message || "Ocurrió un error inesperado.");
    if (err.statusCode === 402) {
      res.redirect(303, `/?flash_err=${msg}&open_pay=1`);
      return;
    }
    if (reqPath === "/config") {
      res.redirect(303, `/?flash_err=${msg}&go_tab=ajustes`);
      return;
    }
    const target = reqPath.startsWith("/admin") ? "/admin" : "/";
    res.redirect(303, `${target}?flash_err=${msg}`);
    return;
  }
  console.error("[Server Error]", err);
  if (req.path.startsWith("/api/")) {
    res.status(500).json({ ok: false, error: "Internal server error" });
    return;
  }
  res.status(500).send("Error interno del servidor.");
});

export { app };

// Register periodic memory hygiene sweepers across server, market data, and WebSocket streams
registerHousekeepingHook(() => {
  let pruned = 0;
  const nowMs = Date.now();
  const nowSec = Math.trunc(nowMs / 1000);
  for (const [k, v] of API_RATE_BUCKETS.entries()) {
    if (nowMs - v.windowStartMs > 120_000) {
      API_RATE_BUCKETS.delete(k);
      pruned++;
    }
  }
  for (const [k, exp] of REVOKED_SESSION_SIGS.entries()) {
    if (exp < nowSec) {
      REVOKED_SESSION_SIGS.delete(k);
      pruned++;
    }
  }
  for (const [k, tsArr] of LOGIN_FAILS.entries()) {
    if (!tsArr.some((ts) => nowSec - ts < 900)) {
      LOGIN_FAILS.delete(k);
      pruned++;
    }
  }
  for (const [k, tsArr] of REGISTER_ATTEMPTS.entries()) {
    if (!tsArr.some((ts) => nowSec - ts < 900)) {
      REGISTER_ATTEMPTS.delete(k);
      pruned++;
    }
  }
  for (const [k, ts] of USED_TOTP_CODES.entries()) {
    if (nowSec - ts >= 90) {
      USED_TOTP_CODES.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of PREVIEW_ANALYSIS_CACHE.entries()) {
    if (nowMs - v.ts > 60_000) {
      PREVIEW_ANALYSIS_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of COPILOT_CACHE.entries()) {
    if (nowSec - v.ts > 300) {
      COPILOT_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of PUBLIC_KALSHI_CACHE.entries()) {
    if (nowSec - v.ts > 300) {
      PUBLIC_KALSHI_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of PAST_CACHE.entries()) {
    if (nowSec - v.ts > 900) {
      PAST_CACHE.delete(k);
      pruned++;
    }
  }
  for (const [k, v] of CLIENT_TELEMETRY_RATE.entries()) {
    if (nowMs - v.windowStart > 5 * 60_000) {
      CLIENT_TELEMETRY_RATE.delete(k);
      pruned++;
    }
  }
  pruned += pruneExpiredRevokedSessions(nowSec);
  pruned += pruneMarketAnalyzerCaches(nowMs);
  pruned += pruneSharedKalshiCaches(nowMs);
  pruned += pruneDatabaseCaches(false);
  pruned += pruneMlBackfillCaches(false);
  pruned += brtiStream.pruneStaleQuotes(nowMs);
  pruned += pruneOrderbookFlowHistory(nowMs, false);
  pruned += botManager.pruneAllBots(nowSec);
  pruned += coinbaseBotManager.pruneAllBots(nowMs, false);
  return pruned;
});

const PORT = Number(process.env.PORT || 3000);
const server =
  process.env.NODE_ENV !== "test"
    ? app.listen(PORT, "0.0.0.0", () => {
        console.log(`Kalshi Quant Pro server listening on http://0.0.0.0:${PORT}`);
        const bootPersistDiag = getPersistenceDiagnostics();
        if (process.env.NODE_ENV === "production" && !bootPersistDiag.is_separate_mount && !bootPersistDiag.env_configured) {
          console.warn(
            "[Storage Warning] Running in production without a mounted persistent volume (RENDER_DISK_PATH / DATA_DIR / PERSIST_DB_PATH). State may reset on container restarts."
          );
          logEvent(
            "WARN",
            "⚠️ Almacenamiento efímero detectado en producción (sin RENDER_DISK_PATH/DATA_DIR montado). Configura un volumen persistente para conservar posiciones y límites tras reinicios.",
            1
          );
        }
        const runMemoryPressureRelief = (_rssBeforeMb?: number, mode: "soft" | "hard" = "hard"): number => {
          const nowMs = Date.now();
          const nowSec = Math.trunc(nowMs / 1000);
          const aggressive = mode === "hard";
          PREVIEW_ANALYSIS_CACHE.clear();
          COPILOT_CACHE.clear();
          PUBLIC_KALSHI_CACHE.clear();
          CLIENT_TELEMETRY_RATE.clear();
          if (aggressive) {
            PAST_CACHE.clear();
          }
          pruneMarketAnalyzerCaches(nowMs, aggressive);
          pruneSharedKalshiCaches(nowMs, aggressive);
          pruneDatabaseCaches(aggressive);
          pruneMlBackfillCaches(aggressive);
          brtiStream.pruneStaleQuotes(nowMs, aggressive ? 5 * 60_000 : 10 * 60_000);
          pruneOrderbookFlowHistory(nowMs, aggressive);
          botManager.pruneAllBots(nowSec, aggressive);
          coinbaseBotManager.pruneAllBots(nowMs, aggressive);
          const maybeGc = (globalThis as { gc?: () => void }).gc;
          if (typeof maybeGc === "function") {
            try {
              maybeGc();
            } catch {}
          }
          return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
        };
        let adminWsDisconnectedSinceMs = 0;
        startRuntimeMonitor({
          sweepIntervalMs: 2 * 60_000,
          stdoutHeartbeatIntervalMs: 15 * 60_000,
          rssSoftReliefThresholdMb: 250,
          rssWarnThresholdMb: 380,
          lagWarnP95Ms: 250,
          wsDisconnectWarnSec: 60,
          alertCooldownMs: 20 * 60_000,
          onMemoryPressure: runMemoryPressureRelief,
          heartbeatSummary: () => {
            const adminBot = botManager.getBot(1);
            const mlStats = getMlDatasetStats();
            const cbStatus = coinbaseBotManager.getBot(1).getStatus();
            const cbCycle = cbStatus.lastCycleAtIso ? cbStatus.lastCycleAtIso.slice(11, 19) + "Z" : "none";
            return `kalshi=${adminBot.running ? "ON" : "OFF"}(ws=${adminBot.wsConnected ? "UP" : "DOWN"}) ml=${mlStats.labeled_snapshots}ok/${mlStats.pending_snapshots}pend cb=${cbStatus.running ? cbStatus.mode.toUpperCase() : "OFF"}(last=${cbCycle})`;
          },
          healthProbe: () => {
            const adminBot = botManager.getBot(1);
            if (!adminBot.running) {
              adminWsDisconnectedSinceMs = 0;
              return null;
            }
            if (adminBot.wsConnected) {
              adminWsDisconnectedSinceMs = 0;
              return null;
            }
            const nowMs = Date.now();
            if (!adminWsDisconnectedSinceMs) {
              adminWsDisconnectedSinceMs = nowMs;
              return null;
            }
            return {
              wsDisconnectedSec: Math.round((nowMs - adminWsDisconnectedSinceMs) / 1000),
              detail: "Kalshi WS Admin",
            };
          },
          onAlert: (alert) => {
            // notifyAdminsCriticalAlert already writes one WARN logEvent per active admin + push/ntfy
            notifyAdminsCriticalAlert({
              title: alert.title,
              body: alert.message,
              shortBody: alert.message,
              tags: "warning,rotating_light",
              priority: "4",
              url: "/admin",
            }).catch(() => {});
          },
        });
        brtiStream.ensureStarted();
        botManager.startSupervisor(15_000);
        // Auto-resume Coinbase PAPER bots that were running before server restart (NEVER auto-starts LIVE!)
        void coinbaseBotManager.restorePaperBotsOnBoot().catch(() => {});
      })
    : null;

if (server) {
  // Exceed Google Front End / Cloud Run idle keep-alive timeout to prevent abrupt QUIC/H2 resets
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}

let isShuttingDown = false;

async function gracefulShutdown(signal: string, exitCode = 0, emergency = false): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Server] Received ${signal}, stopping bots and flushing state...`);
  stopRuntimeMonitor();
  for (const closeStream of Array.from(ACTIVE_CHART_STREAM_CLOSERS)) {
    try {
      closeStream();
    } catch {}
  }
  brtiStream.stop();
  coinbaseBotManager.shutdownAll(`Servidor reiniciando (${signal}).`, { preserveAutoRunning: true });
  await coinbaseBacktestJobManager.shutdown().catch(() => {});
  botManager.stopSupervisor();
  botManager.stopAllShadowBots(`Servidor reiniciando (${signal}).`);
  if (emergency) {
    try {
      await botManager.killAllBots(`🚨 Apagado de emergencia por ${signal}.`);
    } catch (err) {
      console.error("[Server] Emergency order cancellation failed:", err);
      for (const uid of botManager.runningIds()) {
        botManager.getBot(uid).stop(`Apagado de emergencia por ${signal}.`, true);
      }
    }
  } else {
    for (const uid of botManager.runningIds()) {
      botManager.getBot(uid).stop(`Servidor reiniciando (${signal}).`, false);
    }
  }
  try {
    await botManager.waitForInFlightOrders(2500);
  } catch {}
  flushDbToDisk({ includeMlDataset: true });
  if (server) {
    server.close(() => {
      process.exit(exitCode);
    });
  } else {
    process.exit(exitCode);
  }
  setTimeout(() => {
    flushDbToDisk({ includeMlDataset: true });
    process.exit(exitCode);
  }, 4000).unref();
}

function handleFatalProcessError(kind: string, error: unknown): void {
  console.error(`[Server Fatal] ${kind}; stopping loops and flushing state before exit (keeping resting TP orders intact):`, error);
  void gracefulShutdown(kind, 1, false).catch((shutdownError) => {
    console.error("[Server Fatal] Graceful shutdown failed:", shutdownError);
    try {
      flushDbToDisk({ includeMlDataset: true });
    } finally {
      process.exit(1);
    }
  });
}

process.on("unhandledRejection", (reason) => {
  const errMsg = reason instanceof Error ? reason.stack || reason.message : String(reason || "unhandledRejection");
  console.error("[Server Warning] Unhandled promise rejection captured without killing live bots:", errMsg);
  try {
    recordTelemetryEvent({
      source: "system",
      level: "ERROR",
      user_id: 1,
      action: "UNHANDLED_REJECTION",
      ok: false,
      summary: `Promesa rechazada capturada de forma segura: ${String(reason instanceof Error ? reason.message : reason).slice(0, 240)}`,
      error_raw: errMsg.slice(0, 1500),
    });
  } catch {}
});
process.on("uncaughtException", (err) => handleFatalProcessError("uncaughtException", err));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
