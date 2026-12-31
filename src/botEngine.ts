import crypto from "crypto";
import {
  appendHoldToSettlementShadowRecord,
  appendSyncedOrderFill,
  deduplicateTrades,
  deletePosition,
  findOpenEntryBasisForTicker,
  findSyncedTradeByOrderId,
  getBotRuntimeRiskState,
  getAllTradesSnapshot,
  getConfig,
  getHoldToSettlementShadowRecords,
  getLocalDateInfo,
  getMarketTradeCount,
  getOpenPositions,
  getPanicFadeShadowSignals,
  getPendingHoldToSettlementShadowTickers,
  getMlDatasetRecordsReadonly,
  getRecentTrades,
  getSeriesTodayTradeCount,
  getTickerClosedPnl,
  getTodayClosedTradePnlsChronological,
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
  reconcileRecordedTpTradeByOrderId,
  recordActualExitForHoldToSettlementShadow,
  recordMlExecutionEvent,
  recordMlDatasetSnapshot,
  updateMlDatasetDecision,
  recordTrade,
  recordOrConsolidateExitTrade,
  resolveHoldToSettlementOutcomeForAllUsers,
  resolveMlDatasetOutcome,
  saveBotRuntimeRiskState,
  saveConfig,
  savePanicFadeShadowSignals,
  savePosition,
  sendSystemPushAlert,
  type BotConfig,
  type OpenPosition,
} from "./database.js";
import {
  computeHoldToSettlementSummary,
  createHoldToSettlementShadowRecord,
  type HoldToSettlementShadowSummary,
} from "./holdToSettlementShadow.js";
import { resolveMlPhaseBucket } from "./localMlModel.js";
import {
  NOOP_GLOBAL_RISK_GATE,
  type GlobalRiskGate,
  type GlobalRiskGateDecision,
} from "./portfolioRiskSupervisor.js";
import {
  KalshiClient,
  formatKalshiErrorMessage,
  isInsufficientBalanceOrShardError,
  roundKalshiFillCount,
} from "./kalshiClient.js";
import {
  ALL_KALSHI_15M_TICKERS,
  getKalshi15mSeriesInfo,
  HARD_MAX_SIMULTANEOUS_POSITIONS,
  isSupported15mMarketTicker,
  mapWithConcurrency,
  normalizeEnabledSeries,
  seriesFromMarketTicker,
} from "./kalshiSeries.js";
import {
  analyzeMarket,
  atrPctCalc,
  ENDGAME_ELITE_SERIES,
  ENDGAME_MIN_TOP3_BOOK_CONTRACTS,
  evaluateEndgameBlockHarvest,
  fetchCandles1m,
  fetchCompositeSpotForSeries,
  isBasisProneCategory,
  isEndgameEliteSeries,
  kalshiMakerFeeCents,
  kalshiOrderFeeUsd,
  kalshiTakerFeeCents,
  preRoundContext,
  resolveUnifiedMinEdgeCents,
} from "./marketAnalyzer.js";
import { classifyMlBlockingFilter, resolveMlRoundStart, resolveMlSnapshotQuotes, validateMlQuotes } from "./mlDataset.js";
import { ML_BACKFILL_DEFAULTS, runMlOutcomeBackfillForClient } from "./mlBackfill.js";
import {
  calcExitProtectionLevels,
  getSeriesRiskMultiplier,
  HIGH_WHIPSAW_EXTENDED_PAUSE_SERIES,
  MARKET_SPECIALIZED_PROFILES,
  resolveMarketSpecializedConfig,
} from "./presets.js";
import {
  computeSpot2mMovePct,
  computeSpotWindowMovePct,
  evaluateWeekendOverreactionEntry,
  evaluateWeekendOverreactionExit,
  isInWeekendOverreactionWindow,
  maybeRecordWeekendBlockOpen,
  resolveWeekendSlOffsetCents,
  WEEKEND_MAKER_ENTRY_TIMEOUT_SEC,
  WEEKEND_OVERREACTION_ALLOWED_SERIES,
  type WeekendBlockState,
} from "./weekendOverreaction.js";
import {
  CksOfiVpinTracker,
  QuantMakerShadowSimulator,
  computeBoundedBinaryAsQuote,
  type CksOfiVpinSnapshot,
  type ShadowMakerSummary,
} from "./quantShadowLab.js";
import {
  detectActivePresetKey,
  extractAdaptivePresetPatch,
  getActiveProfileRiskMult,
  selectBestProfileForMarket,
  type AutoProfileSelectionResult,
} from "./autoProfileSelector.js";
// Parte 1 (tareas 6/7/11): jerarquía de selección de perfil, histéresis y
// registro de cambios con motivo. Módulos nuevos; no tocan el motor de
// ejecución ni los criterios de entrada de ninguna estrategia.
import {
  decideProfileSwitch,
  resolveAutoSwitchMode,
  type AutoSwitchMode,
} from "./profileHierarchy.js";
import {
  recordProfileSwitch,
  trailingStatsFromRow,
} from "./profileSwitchLog.js";
import { getRegime } from "./regime.js";
import {
  buildStrategyClientOrderPrefix,
  computeMaxSafeSecondLegAsk,
  evaluateOvernightEntryGate,
  evaluateOvernightWindow,
  evaluateParityArbOpportunity,
  type OvernightWindowStatus,
  type ParityArbOpportunity,
  type ParityArbPosition,
} from "./parityArbAndOvernight.js";
import type { ProfileRanking } from "./profileRanking.js";
import type { AiStrategyRecommendation } from "./aiTrader.js";
import {
  canAdminDemoShadowOpenEntry,
  createAdminDemoRuntimeConfig,
  createAdminQuietDemoProfile,
} from "./adminAdaptiveProfile.js";
import {
  buildExitSlippageSchedule,
  computeAdaptiveRoundTradeCap,
  evaluateFreshEntryPrice,
  formatAntiSlippageBlockBreakdown,
  formatSignedCents,
  resolveEntrySideProbability,
} from "./executionOptimizer.js";
import {
  createEmptyFunnelCounters,
  formatFunnelSummaryEs,
  recordFunnelPostAntislipBlock,
  recordFunnelStep,
  type AutomatonFunnelCounters,
} from "./automatonFunnel.js";
import {
  buildPlattOutOfSampleReport,
  extractAutonomousCalibrationSamples,
  type PlattOutOfSampleReport,
} from "./plattCalibration.js";
import {
  PanicFadeShadowTracker,
  type PanicFadeShadowSummary,
} from "./panicFadeShadow.js";
import {
  computeDynamicPositionSize,
  HARD_MAX_CONTRACTS_PER_ORDER,
  HARD_MAX_ORDER_USD,
  planLiquidityProtectedOrder,
  type LiquidityGuardMode,
  type OrderbookLevelsLike,
  type SizingMode,
} from "./positionSizing.js";
import {
  capEntryContractsToTrailingLockBuffer,
  computeCompound400Planner,
  computeTrailingEquityLockState,
  resolveEffectiveDailyRiskLocks,
  type Compound400PlannerSnapshot,
  type EffectiveDailyRiskLocks,
  type TrailingEquityLockSnapshot,
} from "./riskLocks.js";
import { evaluateMacroCalendar, isCategoryPausedByMacro, type MacroCalendarSnapshot } from "./macroCalendar.js";
import { processTelegramUpdatesOnce } from "./telegramAlerts.js";
import {
  applyEndgameSizeMultiplier,
  computeDailyStreakRiskMultiplier,
  computeEndgameQualityBankrollPct,
  computeRoundTripNetEdgeCents,
  computeTwap60sSettlementStatus,
  evaluateBtcLeadLagSignal,
  evaluateElasticTpExpansion,
  evaluateLateGammaProfitLock,
  evaluateMidRoundGammaStrikeGate,
  evaluateRunnerBreakEvenTrigger,
  evaluateRunnerLateHarvest,
  evaluateThetaCliffExit,
  isCopilotEndgameOnlyMode,
  planEndgameMakerSnipe,
  planSmartMakerFirstEntry,
  type BtcLeadSnapshot,
  type StreakSizerSnapshot,
  type Twap60sSettlementSnapshot,
} from "./quantBoosters.js";
import {
  evaluateEvOptimalProfitHarvest,
  evaluateQuantDecisionIntelligence,
  formatPlattQdiTraceLog,
} from "./quantDecisionIntelligence.js";
import {
  buildOutOfSampleCalibrationReport,
  extractCalibrationSamplesFromTrades,
  type OutOfSampleCalibrationReport,
} from "./probabilityCalibrator.js";
import {
  classifySprint2Phase,
  evaluatePhaseAMakerQuote,
  evaluatePhaseDTwap60sEntry,
  evaluateMidRoundPriceFloor,
  evaluateUnifiedOrderPriceFloor,
  formatExitSlippageAuditLog,
  isValidAiPredictionForExecution,
  kalshiRoundedFeeCentsPerContract,
  MicrostructureMarkoutTracker,
  planStagedIlliquidExit,
  resolveHarvestExitPricing,
  resolveSeriesExecutionDifferentiator,
  shouldCancelPhaseAMakerToxicFlow,
  type MarkoutSummary,
  type PhaseAMakerQuotePlan,
  type PhaseDTwapEntryDecision,
} from "./sprint2Engines.js";
import { brtiStream } from "./brtiStream.js";

/**
 * Silences noisy [DEMO] shadow worker 503 / CloudFront polling logs while the primary bot runs in LIVE mode.
 */
export function shouldSuppressDemo503LogInLive(params: {
  isAdminDemoShadow: boolean;
  mainBotMode: string;
  silenceEnabled: boolean;
  level: string;
  msg: string;
}): boolean {
  if (!params.isAdminDemoShadow) return false;
  if (!params.silenceEnabled) return false;
  if (String(params.mainBotMode || "").toLowerCase() !== "live") return false;
  return /\b503\b|cloudfront|service unavailable/i.test(String(params.msg || ""));
}

/**
 * Silences routine [DEMO] shadow-worker INFO/WARN logs while the primary bot runs in LIVE mode
 * so the 150 main operational logs stay clean (real ERROR alerts remain visible).
 */
export function shouldSuppressDemoLogInLive(params: {
  isAdminDemoShadow: boolean;
  mainBotMode: string;
  silenceEnabled: boolean;
  level: string;
  msg: string;
}): boolean {
  if (shouldSuppressDemo503LogInLive(params)) return true;
  if (!params.isAdminDemoShadow) return false;
  if (!params.silenceEnabled) return false;
  if (String(params.mainBotMode || "").toLowerCase() !== "live") return false;
  return String(params.level || "").toUpperCase() !== "ERROR";
}

export function calcNetClosePnlUsd(
  entryCents: number,
  execCents: number,
  filled: number,
  exitIsMaker = false,
  entryIsMaker = false
): { grossUsd: number; feesUsd: number; netUsd: number } {
  const n = Math.max(0, Math.trunc(filled));
  const grossUsd = Number((((execCents - entryCents) * n) / 100).toFixed(2));
  const entryFee = kalshiOrderFeeUsd(entryCents, n, entryIsMaker);
  const exitFee = kalshiOrderFeeUsd(execCents, n, exitIsMaker);
  const feesUsd = Number((entryFee + exitFee).toFixed(2));
  const netUsd = Number((grossUsd - feesUsd).toFixed(2));
  return { grossUsd, feesUsd, netUsd };
}

export interface AutoSwitchHistoryEntry {
  ts: string;
  from_key: string;
  to_key: string;
  to_label_es: string;
  to_label_en: string;
  trigger: "auto_regime" | "endgame_rollover" | "admin_override" | "admin_override_clear";
  condition_es: string;
  condition_en: string;
  reason_es: string;
  reason_en: string;
  confidence: number;
  score_lead: number;
  // Parte 1, tarea 11: método que disparó el cambio y contexto de la jerarquía.
  method?: "backtest" | "rules" | "emergency_rules" | "manual";
  veto_reason?: string | null;
  margin_pct?: number | null;
  backtest_candidate?: string | null;
  rules_candidate?: string | null;
  gemini_candidate?: string | null;
}

/**
 * Evaluates whether Auto-Perfil (`auto_select_profile`) should switch runtime strategy between trades.
 * - Respects manual Admin strategy overrides (`adminOverridePreset`) unconditionally.
 * - Avoids mutating persistent `cfg` into `endgame_safe` when `auto_endgame_harvest` already handles Endgame natively.
 * - Immediately exits `endgame_safe` (0ms hysteresis) on round rollover (`minutesLeft > 3.2`) so a new 15m round is never blinded.
 * - Enforces cooldown (`cooldownMs`, default 15m), confidence (`>=78%`), score-lead hysteresis (`minScoreLead`, default >=4 pts),
 *   and consecutive-tick confirmation (`consecutiveTicks >= 2`) to eliminate flapping.
 */
export function evaluateAutoProfileRuntimeSwitch(params: {
  autoSelectEnabled: boolean;
  openPositionsCount: number;
  currentStrategyMode: string;
  currentPresetKey: string | null;
  autoDecision: AutoProfileSelectionResult;
  minutesLeft: number;
  autoEndgameHarvestEnabled: boolean;
  elapsedSinceLastSwitchMs: number;
  adminOverridePreset?: string | null;
  consecutiveTicks?: number;
  minScoreLead?: number;
  cooldownMs?: number;
}): { shouldSwitch: boolean; targetPresetKey: string; reason: string } {
  const curKey = String(params.currentPresetKey || "");
  const adminLock = String(params.adminOverridePreset || "").trim();
  if (adminLock) {
    return { shouldSwitch: false, targetPresetKey: curKey, reason: "admin_override_locked" };
  }
  if (
    !params.autoSelectEnabled ||
    params.openPositionsCount > 0 ||
    params.currentStrategyMode === "copilot_endgame" ||
    params.currentStrategyMode === "copilot_manual"
  ) {
    return { shouldSwitch: false, targetPresetKey: curKey, reason: "disabled_or_busy" };
  }
  const isCurrentlyEndgame =
    params.currentStrategyMode === "endgame_safe" || curKey === "endgame_safe";
  const newRoundStartedAfterEndgame = isCurrentlyEndgame && params.minutesLeft > 3.2;

  let candidateKey = params.autoDecision.recommended_key;
  if (candidateKey === "endgame_safe" && params.autoEndgameHarvestEnabled) {
    const nonEndgameTop = (params.autoDecision.top_candidates || []).find((c) => c.key !== "endgame_safe");
    if (!isCurrentlyEndgame) {
      return { shouldSwitch: false, targetPresetKey: curKey, reason: "endgame_handled_natively" };
    }
    candidateKey = nonEndgameTop?.key || "ai_hibrido";
  }

  if (newRoundStartedAfterEndgame) {
    const recoveryKey = candidateKey === "endgame_safe" ? "ai_hibrido" : candidateKey;
    return {
      shouldSwitch: recoveryKey !== curKey || isCurrentlyEndgame,
      targetPresetKey: recoveryKey,
      reason: "endgame_rollover",
    };
  }

  const cooldownMs = Math.max(0, Number(params.cooldownMs ?? 900_000));
  if (params.elapsedSinceLastSwitchMs < cooldownMs) {
    return { shouldSwitch: false, targetPresetKey: curKey, reason: "cooldown_active" };
  }

  const top1Score = params.autoDecision.top_candidates?.[0]?.score ?? 0;
  const top2Score = params.autoDecision.top_candidates?.[1]?.score ?? 0;
  const computedLead =
    params.autoDecision.score_lead !== undefined
      ? Number(params.autoDecision.score_lead)
      : Math.max(0, top1Score - top2Score);
  const minScoreLead = Math.max(0, Number(params.minScoreLead ?? 4));
  const consecutiveTicks = Math.max(0, Number(params.consecutiveTicks ?? 2));

  if (candidateKey !== curKey && params.autoDecision.confidence >= 78) {
    if (computedLead < minScoreLead) {
      return { shouldSwitch: false, targetPresetKey: curKey, reason: "hysteresis_lead_too_small" };
    }
    if (consecutiveTicks < 2) {
      return { shouldSwitch: false, targetPresetKey: curKey, reason: "hysteresis_confirm_pending" };
    }
    return { shouldSwitch: true, targetPresetKey: candidateKey, reason: "regime_confirmed" };
  }
  return { shouldSwitch: false, targetPresetKey: curKey, reason: "no_change" };
}

function parseIsoMs(ts?: string | null): number | null {
  if (!ts) return null;
  const ms = Date.parse(String(ts));
  return Number.isFinite(ms) ? ms : null;
}

export function extractTargetPrice(market: any): number | null {
  for (const key of ["floor_strike", "cap_strike", "strike_price"]) {
    const val = market?.[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  const text = `${market?.title || ""} ${market?.subtitle || ""} ${market?.yes_sub_title || ""}`;
  const mTarget = text.match(/Target\s+(?:price|yield|level|rate)\s*:\s*\$?([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?)/i);
  if (mTarget) {
    const n = Number(mTarget[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) return n;
  }
  const m = text.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?)/);
  if (m) {
    const n = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

export function extractStrikeDecimals(market: any, targetPrice: number | null, fallbackDecimals = 2): number {
  let dec = Math.max(0, Math.min(6, Math.trunc(Number(fallbackDecimals) || 0)));
  const rawRound = market?.custom_strike?.round_digits;
  if (rawRound !== undefined && rawRound !== null && String(rawRound).trim() !== "") {
    const rd = Number(rawRound);
    if (Number.isInteger(rd) && rd >= 0 && rd <= 6) {
      dec = Math.max(dec, rd);
    }
  }
  if (targetPrice != null && Number.isFinite(targetPrice) && targetPrice > 0) {
    const s = String(targetPrice);
    const dot = s.indexOf(".");
    if (dot >= 0 && !s.includes("e") && !s.includes("E")) {
      dec = Math.max(dec, Math.min(6, s.length - dot - 1));
    }
  }
  return dec;
}

export interface AuthoritativeMarketTarget {
  ticker: string | null;
  target_price: number | null;
  yes_is_above: boolean | null;
  close_time: string | null;
  target_decimals: number;
  target_source: "kalshi_live" | "kalshi_tbd" | "none";
}

export function resolveAuthoritativeMarketTarget(params: {
  series: string;
  fallbackDecimals: number;
  nowMs?: number;
  botCachedEntry?: { market: any | null; closeMs: number } | null;
  copilotSnapshot?: {
    series?: string | null;
    ticker?: string | null;
    target_price?: number | null;
    yes_is_above?: boolean | null;
    close_time?: string | null;
    target_decimals?: number | null;
  } | null;
  fetchedMarket?: any | null;
  publicSnapshot?: {
    mkt?: any | null;
    ticker?: string | null;
    target_price?: number | null;
    yes_is_above?: boolean | null;
    close_time?: string | null;
    target_decimals?: number | null;
  } | null;
}): AuthoritativeMarketTarget {
  const sUp = String(params.series || "").trim().toUpperCase();
  const nowMs = params.nowMs ?? Date.now();
  const baseDec = Math.max(0, Math.min(6, Math.trunc(Number(params.fallbackDecimals) || 2)));

  const fromMarketObj = (mkt: any): AuthoritativeMarketTarget | null => {
    if (!mkt || !mkt.ticker) return null;
    const tk = String(mkt.ticker).trim();
    if (sUp && !tk.toUpperCase().startsWith(sUp)) return null;
    const closeIso = mkt.close_time || mkt.expiration_time || null;
    const closeMs = parseIsoMs(closeIso);
    if (!closeMs || closeMs <= nowMs + 1_000) return null;
    const tp = extractTargetPrice(mkt);
    return {
      ticker: tk,
      target_price: tp,
      yes_is_above: marketYesIsAbove(mkt),
      close_time: new Date(closeMs).toISOString(),
      target_decimals: extractStrikeDecimals(mkt, tp, baseDec),
      target_source: tp != null ? "kalshi_live" : "kalshi_tbd",
    };
  };

  let bestTbd: AuthoritativeMarketTarget | null = null;
  const consider = (cand: AuthoritativeMarketTarget | null): AuthoritativeMarketTarget | null => {
    if (!cand) return null;
    if (cand.target_price != null && cand.target_price > 0) return cand;
    if (!bestTbd && cand.ticker) bestTbd = cand;
    return null;
  };

  // 1. Freshly fetched market from Kalshi takes highest priority
  const fromFetched = consider(fromMarketObj(params.fetchedMarket));
  if (fromFetched) return fromFetched;

  // 2. Public Kalshi snapshot for this exact series
  if (params.publicSnapshot) {
    const pubFromMkt = consider(fromMarketObj(params.publicSnapshot.mkt));
    if (pubFromMkt) return pubFromMkt;
    const pubCloseMs = parseIsoMs(params.publicSnapshot.close_time);
    const pubTk = params.publicSnapshot.ticker ? String(params.publicSnapshot.ticker).trim() : null;
    if (pubTk && (!sUp || pubTk.toUpperCase().startsWith(sUp)) && pubCloseMs && pubCloseMs > nowMs + 1_000) {
      const pubTp =
        params.publicSnapshot.target_price != null && Number(params.publicSnapshot.target_price) > 0
          ? Number(params.publicSnapshot.target_price)
          : null;
      const pubCand: AuthoritativeMarketTarget = {
        ticker: pubTk,
        target_price: pubTp,
        yes_is_above: params.publicSnapshot.yes_is_above ?? null,
        close_time: new Date(pubCloseMs).toISOString(),
        target_decimals: extractStrikeDecimals(
          params.publicSnapshot.mkt,
          pubTp,
          Math.max(baseDec, Number(params.publicSnapshot.target_decimals || 0))
        ),
        target_source: pubTp != null ? "kalshi_live" : "kalshi_tbd",
      };
      const picked = consider(pubCand);
      if (picked) return picked;
    }
  }

  // 3. Bot's in-memory active market cache for this exact series (0ms, zero extra HTTP calls)
  if (params.botCachedEntry?.market && params.botCachedEntry.closeMs > nowMs + 1_000) {
    const fromBotCache = consider(fromMarketObj(params.botCachedEntry.market));
    if (fromBotCache) return fromBotCache;
  }

  // 4. Copilot cached snapshot if matching this exact series and still open
  if (params.copilotSnapshot) {
    const copSeries = String(params.copilotSnapshot.series || "").trim().toUpperCase();
    const copTk = params.copilotSnapshot.ticker ? String(params.copilotSnapshot.ticker).trim() : null;
    const copCloseMs = parseIsoMs(params.copilotSnapshot.close_time);
    if (copSeries === sUp && copTk && copCloseMs && copCloseMs > nowMs + 1_000) {
      const copTp =
        params.copilotSnapshot.target_price != null && Number(params.copilotSnapshot.target_price) > 0
          ? Number(params.copilotSnapshot.target_price)
          : null;
      const copCand: AuthoritativeMarketTarget = {
        ticker: copTk,
        target_price: copTp,
        yes_is_above: params.copilotSnapshot.yes_is_above ?? null,
        close_time: new Date(copCloseMs).toISOString(),
        target_decimals: extractStrikeDecimals(
          null,
          copTp,
          Math.max(baseDec, Number(params.copilotSnapshot.target_decimals || 0))
        ),
        target_source: copTp != null ? "kalshi_live" : "kalshi_tbd",
      };
      const picked = consider(copCand);
      if (picked) return picked;
    }
  }

  if (bestTbd) return bestTbd;

  return {
    ticker: null,
    target_price: null,
    yes_is_above: null,
    close_time: null,
    target_decimals: baseDec,
    target_source: "none",
  };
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
    if (Number.isFinite(n)) {
      const cents = Math.round(n);
      // A 0 or 100 on a market field means "no resting order on this side",
      // not an executable price: treat it as absent so the caller falls back
      // (live book, complement, or null) instead of trading/collecting a 0¢
      // or 100¢ quote. Only 1..99 are executable Kalshi prices; anything
      // outside that range falls through to the dollars field, then null.
      if (cents >= 1 && cents <= 99) return cents;
    }
  }
  const dval = market?.[dollarsKey];
  if (dval !== undefined && dval !== null) {
    const n = Number(dval);
    if (Number.isFinite(n)) {
      const cents = Math.round(n * 100);
      if (cents >= 1 && cents <= 99) return cents;
    }
  }
  return null;
}

/**
 * Reconciles live orderbook legs over cached `/markets` fallback legs without ever
 * producing a crossed book (e.g. live one-sided yes_bid=99 + stale fallback yes_ask=74 / no_bid=26).
 */
export function reconcileLiveAndMarketQuotes(
  liveOb: { yes_bid: number | null; no_bid: number | null; yes_ask: number | null; no_ask: number | null } | null | undefined,
  fallback: { yes_bid: number | null; no_bid: number | null; yes_ask: number | null; no_ask: number | null }
): { yes_bid: number | null; no_bid: number | null; yes_ask: number | null; no_ask: number | null } {
  const obYesBid = liveOb?.yes_bid ?? null;
  const obNoBid = liveOb?.no_bid ?? null;
  const obYesAsk = liveOb?.yes_ask ?? null;
  const obNoAsk = liveOb?.no_ask ?? null;
  const hasAnyLive = obYesBid !== null || obNoBid !== null || obYesAsk !== null || obNoAsk !== null;

  let yesBid = obYesBid ?? fallback.yes_bid ?? null;
  let noBid = obNoBid ?? fallback.no_bid ?? null;
  let yesAsk = obYesAsk ?? fallback.yes_ask ?? null;
  let noAsk = obNoAsk ?? fallback.no_ask ?? null;

  // If merging a live leg with a stale fallback leg creates a crossed book, drop stale fallback legs
  const isCrossed =
    (yesBid !== null && noBid !== null && yesBid + noBid > 100) ||
    (yesBid !== null && yesAsk !== null && yesBid > yesAsk) ||
    (noBid !== null && noAsk !== null && noBid > noAsk);

  if (isCrossed) {
    if (hasAnyLive) {
      yesBid = obYesBid;
      noBid = obNoBid;
      yesAsk = obYesAsk;
      noAsk = obNoAsk;
    } else {
      yesBid = null;
      noBid = null;
      yesAsk = null;
      noAsk = null;
    }
  }

  if (noBid !== null && yesAsk === null) yesAsk = 100 - noBid;
  if (yesBid !== null && noAsk === null) noAsk = 100 - yesBid;

  // Final defensive check after complement derivation
  if (
    (yesBid !== null && noBid !== null && yesBid + noBid > 100) ||
    (yesBid !== null && yesAsk !== null && yesBid > yesAsk) ||
    (noBid !== null && noAsk !== null && noBid > noAsk)
  ) {
    return { yes_bid: null, no_bid: null, yes_ask: null, no_ask: null };
  }
  return { yes_bid: yesBid, no_bid: noBid, yes_ask: yesAsk, no_ask: noAsk };
}

export const ML_LATE_MAX_SAMPLES_PER_ROUND = 4;
export const ML_LATE_MIN_SPACING_MS = 20_000;
export const SCALE_OUT_50_MIN_CONTRACTS = 10;

/**
 * Only enables 50% Scale-Out + Runner 100¢ when position size is large enough (>= 10 contracts)
 * so small positions collect 100% of full TP instead of splitting half into a low-edge BE leg.
 */
export function shouldUseScaleOut50(params: {
  enabled: boolean;
  isEndgame?: boolean;
  tpCents: number;
  contracts: number;
  entryCents: number;
  minContracts?: number;
}): boolean {
  const minCt = Math.max(2, Math.trunc(params.minContracts ?? SCALE_OUT_50_MIN_CONTRACTS));
  return (
    Boolean(params.enabled) &&
    !params.isEndgame &&
    Math.trunc(params.tpCents || 0) > 0 &&
    Math.trunc(params.contracts || 0) >= minCt &&
    Number(params.entryCents || 0) <= 82
  );
}

/**
 * Throttles repetitive clock-drift logs once offset is stably compensated:
 * - Fires WARN immediately on first detection (>3s).
 * - Fires WARN on a genuine clock jump (>4.0s shift, at most every 15m) or extreme drift (>30s, every 30m),
 *   so steady compensated offsets (e.g. -10s..-14s) never spam WARN every 5 minutes.
 * - Downgrades stable compensated reminders to INFO at most once per 60 minutes.
 */
export function shouldLogClockDriftWarning(params: {
  clockOffsetMs: number;
  lastLoggedOffsetMs: number;
  lastWarnMs: number;
  nowMs?: number;
}): { shouldLog: boolean; level: "WARN" | "INFO" } {
  const nowMs = params.nowMs ?? Date.now();
  const absDrift = Math.abs(params.clockOffsetMs || 0);
  if (absDrift <= 3_000) {
    return { shouldLog: false, level: "INFO" };
  }
  const elapsed = params.lastWarnMs > 0 ? nowMs - params.lastWarnMs : Infinity;
  const shiftMs = Math.abs((params.clockOffsetMs || 0) - (params.lastLoggedOffsetMs || 0));
  if (params.lastWarnMs <= 0) {
    return { shouldLog: true, level: "WARN" };
  }
  if (absDrift > 30_000 && elapsed >= 30 * 60_000) {
    return { shouldLog: true, level: "WARN" };
  }
  if (shiftMs > 4_000 && elapsed >= 15 * 60_000) {
    return { shouldLog: true, level: "WARN" };
  }
  if (elapsed >= 60 * 60_000) {
    return { shouldLog: true, level: "INFO" };
  }
  return { shouldLog: false, level: "INFO" };
}

export const SMART_MAKER_UNFILLED_COOLDOWN_MS = 25_000;

export type BottleneckReasonCode =
  | "paper_only_live"
  | "low_edge"
  | "low_volatility"
  | "strike_chop"
  | "price_band"
  | "spread_or_book"
  | "time_window"
  | "ai_veto"
  | "trend_or_confluence"
  | "risk_or_cooldown"
  | "other";

export interface BottleneckReasonStat {
  code: BottleneckReasonCode;
  label_es: string;
  count: number;
  pct: number;
}

export interface BottleneckTelemetrySnapshot {
  window_minutes: number;
  scans: number;
  entries: number;
  total_rejections: number;
  top_reasons: BottleneckReasonStat[];
  summary_es: string;
  updated_at: string;
}

const BOTTLENECK_LABELS_ES: Record<BottleneckReasonCode, string> = {
  paper_only_live: "Serie solo Paper/Descartada en LIVE",
  low_edge: "Edge insuficiente (< mínimo)",
  low_volatility: "Volatilidad / ATR bajo",
  strike_chop: "Chop / Strike muy pegado",
  price_band: "Precio Ask fuera de rango",
  spread_or_book: "Spread alto o libro vacío",
  time_window: "Ventana de tiempo / Gamma lock",
  ai_veto: "Veto / Confianza IA Gemini",
  trend_or_confluence: "Tendencia / Macro / Confluencia",
  risk_or_cooldown: "Riesgo / Cooldown / Horario",
  other: "Otros filtros",
};

/**
 * Classifies free-form Spanish/English rejection messages into stable bottleneck buckets
 * so operators can immediately diagnose why a 15m window had 0 executions.
 */
export function classifyBottleneckReason(reason: string): BottleneckReasonCode {
  const r = String(reason || "").toLowerCase();
  if (!r) return "other";
  if (r.includes("paper") || r.includes("descartada") || r.includes("paper_only")) {
    return "paper_only_live";
  }
  if (
    r.includes("gemini") ||
    r.includes("confianza ia") ||
    r.includes("ai_") ||
    r.includes("veto ia") ||
    r.includes("ia vetó") ||
    r.includes("ia veto") ||
    r.includes("ia + quant recalibrado") ||
    r.includes("ia + quant en espera") ||
    r.includes("ahorro ia") ||
    r.includes("ai_revalidation")
  ) {
    return "ai_veto";
  }
  if (
    r.includes("volatilidad baja") ||
    r.includes("volatilidad muy baja") ||
    r.includes("mercado muerto") ||
    r.includes("mercado muy quieto") ||
    r.includes("volatilidad extrema")
  ) {
    return "low_volatility";
  }
  if (
    r.includes("spread") ||
    r.includes("orderbook") ||
    r.includes("profundidad") ||
    r.includes("liquidez") ||
    r.includes("cotización") ||
    r.includes("sin ask")
  ) {
    return "spread_or_book";
  }
  if (
    r.includes("esperando +ev") ||
    r.includes("sin ventaja +ev") ||
    r.includes("+ev insuficiente") ||
    r.includes("edge estimado") ||
    r.includes("low_edge")
  ) {
    return "low_edge";
  }
  if (
    r.includes("precio") ||
    r.includes("fuera de rango") ||
    r.includes("caro") ||
    r.includes("#2017") ||
    r.includes("price_band") ||
    r.includes("min_price") ||
    r.includes("max_price") ||
    (r.includes("ask ") && (r.includes(">") || r.includes("<") || r.includes("supera") || r.includes("tope")))
  ) {
    return "price_band";
  }
  if (
    r.includes("chop") ||
    r.includes("lateral") ||
    r.includes("strike") ||
    r.includes("cruces") ||
    r.includes("target") ||
    r.includes("atr") ||
    r.includes("ruido") ||
    r.includes("whipsaw")
  ) {
    return "strike_chop";
  }
  if (
    r.includes("gamma") ||
    r.includes("ventana") ||
    r.includes("minutos") ||
    r.includes("min rest") ||
    r.includes("cierre") ||
    r.includes("temprano") ||
    r.includes("tarde") ||
    r.includes("time_window")
  ) {
    return "time_window";
  }
  if (
    r.includes("edge") ||
    r.includes("+ev") ||
    r.includes("ev ")
  ) {
    return "low_edge";
  }
  if (
    r.includes("confluencia") ||
    r.includes("macro") ||
    r.includes("tendencia") ||
    r.includes("momentum") ||
    r.includes("dirección") ||
    r.includes("rsi") ||
    r.includes("agotamiento")
  ) {
    return "trend_or_confluence";
  }
  if (
    r.includes("cooldown") ||
    r.includes("pausa") ||
    r.includes("sl") ||
    r.includes("límite") ||
    r.includes("limite") ||
    r.includes("diario") ||
    r.includes("balance") ||
    r.includes("horario") ||
    r.includes("overnight") ||
    r.includes("correl") ||
    r.includes("posiciones") ||
    r.includes("risk")
  ) {
    return "risk_or_cooldown";
  }
  return "other";
}

/**
 * Returns true when an ML snapshot comes from an empty/off-session/http_error book,
 * an unquoted illiquid one-sided book (e.g., closed Forex/Commodities/Rates), or a late/mid book
 * already pinned at 99c/1c (effectively decided/settled), which otherwise floods invalid-quote warnings
 * and breaks /api/admin/ml/dataset/quality with HTTP 422.
 */
export function shouldSkipMlPinnedOrClosedBook(
  phase: "early" | "mid" | "late",
  quotes: { yes_bid: number | null; yes_ask: number | null; no_bid: number | null; no_ask: number | null },
  quoteSource: string,
  lastPriceCents?: number | null
): boolean {
  if (quoteSource === "empty" || quoteSource === "http_error") return true;
  if (
    quotes.yes_bid === null &&
    quotes.yes_ask === null &&
    quotes.no_bid === null &&
    quotes.no_ask === null
  ) {
    return true;
  }
  if (phase === "late" || phase === "mid") {
    const pinnedYes = quotes.yes_bid !== null && quotes.yes_bid >= 99 && (quotes.yes_ask === null || quotes.yes_ask >= 99);
    const pinnedNo = quotes.no_bid !== null && quotes.no_bid >= 99 && (quotes.no_ask === null || quotes.no_ask >= 99);
    if (pinnedYes || pinnedNo) return true;
  }
  const quoteEval = validateMlQuotes({
    ...quotes,
    last_price_cents: lastPriceCents ?? null,
    quote_source: quoteSource,
  });
  if (!quoteEval.price_valid && (quoteEval.book_state === "empty" || quoteEval.book_state === "one_sided")) {
    return true;
  }
  return false;
}

/**
 * Guards Mid-Round entries against ultra-thin orderbooks (e.g. Ask=1 ct on HYPE/DOGE) by verifying
 * both Bid exit depth and Ask entry depth before placing an order.
 */
export function evaluateMidRoundBookDepthGuard(params: {
  orderbook: OrderbookLevelsLike | null | undefined;
  side: "yes" | "no";
  contracts: number;
  minExitBookDepth: number;
  minAskEntryDepth?: number;
}): { allowed: boolean; exitBidDepth: number; entryAskDepth: number; reason: string } {
  const ob = params.orderbook;
  if (!ob) return { allowed: true, exitBidDepth: 0, entryAskDepth: 0, reason: "" };
  const yesLv = ob.yes_levels || [];
  const noLv = ob.no_levels || [];
  if (yesLv.length === 0 && noLv.length === 0) {
    return { allowed: true, exitBidDepth: 0, entryAskDepth: 0, reason: "" };
  }
  const sideBidLevels = params.side === "yes" ? yesLv : noLv;
  const oppBidLevels = params.side === "yes" ? noLv : yesLv; // Resting opposite bids supply our Ask liquidity on Kalshi
  const exitBidDepth = sideBidLevels.reduce((sum, lv) => sum + Math.max(0, Math.floor(Number(lv?.[1] || 0))), 0);
  const entryAskDepth = oppBidLevels.reduce((sum, lv) => sum + Math.max(0, Math.floor(Number(lv?.[1] || 0))), 0);

  if (params.minExitBookDepth > 0) {
    const minReqExitDepth = Math.max(params.minExitBookDepth, Math.ceil(params.contracts * 1.5));
    if (exitBidDepth < minReqExitDepth) {
      return {
        allowed: false,
        exitBidDepth,
        entryAskDepth,
        reason: `solo ${exitBidDepth} ct en Bid Top-3 (<${minReqExitDepth} ct requeridos para salir sin barrido)`,
      };
    }
    const minReqAskDepth = Math.max(params.minAskEntryDepth ?? 10, Math.min(params.contracts, params.minExitBookDepth));
    if (entryAskDepth < minReqAskDepth) {
      return {
        allowed: false,
        exitBidDepth,
        entryAskDepth,
        reason: `solo ${entryAskDepth} ct en Ask Top-3 (<${minReqAskDepth} ct requeridos para entrar sin barrer libro)`,
      };
    }
  }
  return { allowed: true, exitBidDepth, entryAskDepth, reason: "" };
}

export function parseFillPriceCents(avgRaw: any, side: string, fallback: number): number {
  try {
    if (avgRaw === undefined || avgRaw === null || String(avgRaw).trim() === "") {
      return Math.max(1, Math.min(99, Math.trunc(fallback)));
    }
    const val = Number(avgRaw);
    if (!Number.isFinite(val) || val <= 0) return Math.max(1, Math.min(99, Math.trunc(fallback)));
    const avgBook = val <= 1.0 ? Math.max(1, Math.min(99, Math.round(val * 100))) : Math.round(val);
    if (avgBook < 1 || avgBook > 99) return Math.max(1, Math.min(99, Math.trunc(fallback)));
    return Math.max(1, Math.min(99, side === "no" ? 100 - avgBook : avgBook));
  } catch {
    return Math.max(1, Math.min(99, Math.trunc(fallback)));
  }
}

export const SERIES_SL_PAUSE_THRESHOLD = 2;
export const SERIES_SL_PAUSE_SEC = 15 * 60; // 15 minutes (1 full 15m round)

export interface SpotStrikeContext {
  ticker?: string;
  spotPrice: number;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  atrPct: number;
  atrScale: number;
  isBasisProne?: boolean;
  hasDelayedBars?: boolean;
  sourceCount?: number;
  updatedMs: number;
}

export interface RecentMakerAttemptRecord {
  ticker: string;
  side: "yes" | "no";
  entry_cents: number;
  tp_cents: number;
  sl_cents: number;
  order_id?: string;
  client_order_id?: string;
  tsMs: number;
}

/**
 * Matches a newly discovered Kalshi position against a bot Maker entry that expired/canceled
 * moments earlier (fixes #11549->#11550 KX5YRRATE15M race where an in-flight Maker fill was
 * misclassified as "Posición manual detectada en Kalshi").
 */
export function matchRecentMakerAttempt(
  attempts: Map<string, RecentMakerAttemptRecord>,
  ticker: string,
  side: "yes" | "no",
  nowMs = Date.now(),
  ttlMs = 25_000
): RecentMakerAttemptRecord | null {
  const rec = attempts.get(ticker);
  if (!rec) return null;
  if (nowMs - rec.tsMs > ttlMs) {
    attempts.delete(ticker);
    return null;
  }
  if (rec.side !== side) return null;
  attempts.delete(ticker);
  return rec;
}

/**
 * Evaluates the "Stop Loss ONLY When Both SL Condition AND Losing 15m Round Hold" rule:
 * 0) UNIVERSAL HARD RULE (Bot, Manual, Endgame):
 *    - NEVER trigger Stop Loss ("SL") when the position is winning in price (`currentBid >= entry_cents`)
 *      or when the configured SL cents drop (`currentBid <= entry_cents - slCents`) is not met.
 *    - NEVER trigger Stop Loss ("SL") when live Spot is winning or tied with the contract's Target/Strike
 *      (`signedWinDistUsd >= 0` for both YES and NO) — regardless of ATR cushion size, minutes left,
 *      or manual/shield settings.
 *    - When `requireVerifiedTargetLoss` is enabled (all live Kalshi checks) and Spot-vs-Target is missing/stale,
 *      HOLD/BLOCK Stop Loss fail-safely until Spot-vs-Target confirms the position is losing the 15m round.
 * 1) Endgame Harvester positions (`pos.is_endgame === true`, `tp=0 / sl=0`):
 *    - Holds through normal book noise to 100c settlement, EXCEPT triggers an Emergency Target-Breach Stop ("SL")
 *      ONLY when BOTH losing the 15m round (`cushionAtr <= -0.30`) AND down by >= SL threshold (`>= 18c` below entry).
 * 2) Strike-Zone Micro-Noise Protection (Bot & Manual `target_break`):
 *    - Holds through up to `0.22x ATR` micro-noise at the Strike (`cushionAtr >= -0.22` while `minutesLeft > 0.6`)
 *      so 1-second ticks barely touching Target never prematurely stop out winning 15m rounds.
 */
/**
 * Computes the minimum Break-Even exit price (in cents) that covers round-trip Kalshi fees
 * (entry Maker or Taker fee + exit Taker fee) plus at least ~0.5c net profit buffer.
 * Fixes #1632 (+2c -> -$0.31 net), #1613 (+3c -> -$0.05 net), and #1756 (+2c -> -$0.10 net).
 */
export const ML_LIQUID_CAPTURE_SERIES: ReadonlySet<string> = new Set(["KXBTC15M", "KXETH15M"]);

/**
 * Filters ML dataset collection strictly to active deep-liquidity crypto benchmarks (`KXBTC15M`, `KXETH15M`)
 * with valid two-sided executable quotes, preventing empty/one-sided illiquid series from polluting RAM and disk.
 */
export function shouldCaptureMlLiquidSnapshot(
  seriesTicker: string,
  quotes: { yes_bid: number | null; yes_ask: number | null; no_bid: number | null; no_ask: number | null },
  quoteSource: string
): boolean {
  const sUp = String(seriesTicker || "").trim().toUpperCase();
  if (!ML_LIQUID_CAPTURE_SERIES.has(sUp)) return false;
  if (!quoteSource || quoteSource === "empty" || quoteSource === "http_error" || quoteSource === "one_sided") {
    return false;
  }
  if (
    quotes.yes_bid === null ||
    quotes.yes_ask === null ||
    quotes.no_bid === null ||
    quotes.no_ask === null ||
    quotes.yes_bid < 1 ||
    quotes.yes_ask > 99 ||
    quotes.no_bid < 1 ||
    quotes.no_ask > 99
  ) {
    return false;
  }
  return true;
}

export function calcFeeAwareBeFloorCents(entryCents: number, entryIsMaker = false): number {
  const e = Math.max(1, Math.min(98, Math.trunc(entryCents)));
  const entryFee = entryIsMaker ? kalshiTakerFeeCents(e) * 0.25 : kalshiTakerFeeCents(e);
  const exitFee = kalshiTakerFeeCents(Math.min(99, e + 4));
  const minFloorDelta = entryIsMaker ? 3 : 4;
  const minDelta = Math.max(minFloorDelta, Math.ceil(entryFee + exitFee + 1.0));
  return Math.min(99, e + minDelta);
}

/**
 * Computes the optimal Shard #0 (FX/Indices/Commodities/Macro) cash target ratio
 * based strictly on enabled series so idle capital is never stranded on unused shards.
 * - Crypto-only (e.g. KXBTC15M, KXETH15M): 0.0 (100% Shard #2)
 * - Non-crypto only: 1.0 (100% Shard #0)
 * - Mixed: 0.55 (55% Shard #0 / 45% Shard #2)
 */
export function computeTargetShard0Ratio(enabledSeries: ReadonlyArray<string>): number {
  const list = Array.isArray(enabledSeries)
    ? enabledSeries.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean)
    : [];
  if (list.length === 0) return 0.0;
  let hasShard0 = false;
  let hasShard2 = false;
  for (const series of list) {
    const cat = getKalshi15mSeriesInfo(series).category;
    if (cat === "crypto") hasShard2 = true;
    else hasShard0 = true;
  }
  if (hasShard2 && !hasShard0) return 0.0;
  if (hasShard0 && !hasShard2) return 1.0;
  return 0.55;
}

/**
 * Prevents adverse-selection upward chasing when a resting Smart Maker order times out unfilled.
 * Blocks IOC taker fallback if the live Ask moved above the planned entry Ask OR jumped >1c
 * above the resting Maker price (eliminates e.g. Maker 68c -> cancel -> IOC Taker 70c + fee).
 */
export function shouldAllowPostMakerIocFallback(params: {
  plannedAsk: number;
  makerPriceCents: number;
  liveAsk: number | null;
  isEndgame: boolean;
}): { allowed: boolean; reason?: string } {
  const { plannedAsk, makerPriceCents, liveAsk, isEndgame } = params;
  if (liveAsk === null || !Number.isFinite(liveAsk) || liveAsk <= 0) {
    return { allowed: false, reason: "Ask fresco inválido tras expirar Smart Maker." };
  }
  if (isEndgame) {
    if (liveAsk > plannedAsk + 1) {
      return { allowed: false, reason: `Ask Endgame subió (${liveAsk}¢ > ${plannedAsk + 1}¢) tras Maker-Snipe.` };
    }
    return { allowed: true };
  }
  if (liveAsk > plannedAsk) {
    return {
      allowed: false,
      reason: `Anti-chase: Ask subió (${liveAsk}¢ > plan ${plannedAsk}¢) tras expirar Smart Maker @ ${makerPriceCents}¢.`,
    };
  }
  return { allowed: true };
}

export function evaluateStrikeShieldDecision(params: {
  pos: Pick<OpenPosition, "side" | "external" | "is_endgame"> & { entry_cents?: number; sl_cents?: number };
  trigger: "TP" | "TRAIL" | "BE" | "SL" | null;
  cfg: Pick<BotConfig, "manual_pos_sl_mode" | "strike_shield_enabled">;
  spotCtx: SpotStrikeContext | null | undefined;
  minutesLeft: number;
  currentBid: number;
  ticker?: string;
  slCents?: number;
  requireVerifiedTargetLoss?: boolean;
  nowMs?: number;
}): {
  overrideTrigger: "TP" | "TRAIL" | "BE" | "SL" | null;
  shielded: boolean;
  shieldReason?: string;
  cushionAtr?: number;
  hasFreshSpot?: boolean;
} {
  const nowMs = params.nowMs ?? Date.now();
  const { pos, cfg, spotCtx, minutesLeft, currentBid, ticker } = params;
  const trigger = params.trigger;
  const tickerMatches = !ticker || !spotCtx?.ticker || spotCtx.ticker === ticker;
  const hasFreshSpot =
    Boolean(spotCtx) &&
    !spotCtx?.hasDelayedBars &&
    tickerMatches &&
    spotCtx!.spotPrice > 0 &&
    spotCtx!.targetPrice != null &&
    spotCtx!.targetPrice > 0 &&
    spotCtx!.yesIsAbove !== null &&
    nowMs - spotCtx!.updatedMs <= 45_000;

  let signedWinDistUsd: number | null = null;
  let cushionAtr = 0;
  let atrScale = 1.0;

  if (hasFreshSpot && spotCtx) {
    atrScale = Math.max(0.2, Number(spotCtx.atrScale || 1.0));
    const rawDiff = spotCtx.spotPrice - spotCtx.targetPrice!;
    const yesSigned = spotCtx.yesIsAbove ? rawDiff : -rawDiff;
    signedWinDistUsd = pos.side === "yes" ? yesSigned : -yesSigned;
    const effAtrPct = Math.max(spotCtx.atrPct || 0, 0.025 * atrScale);
    const atrUsd = (effAtrPct / 100) * spotCtx.spotPrice;
    cushionAtr = atrUsd > 0 ? signedWinDistUsd / atrUsd : 0;
  }

  const isBasisProneSpot =
    Boolean(spotCtx?.isBasisProne) ||
    (Boolean(ticker) && isBasisProneCategory(getKalshi15mSeriesInfo(seriesFromMarketTicker(ticker!)).category));
  const entryCents = Number(pos.entry_cents);
  const hasValidEntry = Number.isFinite(entryCents) && entryCents > 0;
  const isWinningPosition = hasValidEntry && currentBid >= entryCents;
  const effSlCents = Math.max(0, Math.trunc(Number(params.slCents ?? pos.sl_cents ?? 0)));
  const isBotManagedTpSl = !pos.external && !pos.is_endgame && hasValidEntry && effSlCents > 0;

  // Guard against delayed/contangoed feeds AND thin-altcoin single-source lag falsely claiming "winning target"
  // while Kalshi's live institutional book already collapsed past our Stop Loss (fixes #11253/#11679 BRENT +70x ATR -> -36c,
  // #11683 WTI +0.71x ATR -> -30c, #11647 BNB +2.69x ATR -> -35c, #11324 SOL +0.13x ATR -> -44c, #11548 NEAR -> -27c)!
  const hardSlDropExceeded = hasValidEntry && effSlCents > 0 && currentBid <= entryCents - (effSlCents + 2);
  const inTerminalGammaZone = minutesLeft < 4.0;
  const basisFeedContradictedByBook =
    isBasisProneSpot && (currentBid <= 22 || (isBotManagedTpSl && currentBid <= entryCents - effSlCents));
  const bookCollapseBeyondSl = isBotManagedTpSl && currentBid <= entryCents - (effSlCents + 2);
  const bookContradictsFreshSpot =
    isBotManagedTpSl && (currentBid <= entryCents - (effSlCents + 2) || inTerminalGammaZone);
  const absurdBasisCushion =
    hasFreshSpot && (cushionAtr > 12 || (isBotManagedTpSl && cushionAtr > 4.0 && currentBid <= entryCents - effSlCents));
  const singleSourceUnreliable = isBotManagedTpSl && hasFreshSpot && spotCtx?.sourceCount === 1;
  const razorThinLeadUnreliable = isBotManagedTpSl && hasFreshSpot && cushionAtr >= 0 && cushionAtr < 0.65;
  const targetShieldInvalidated =
    hardSlDropExceeded ||
    basisFeedContradictedByBook ||
    bookCollapseBeyondSl ||
    bookContradictsFreshSpot ||
    absurdBasisCushion ||
    singleSourceUnreliable ||
    razorThinLeadUnreliable;
  const isWinningTarget =
    hasFreshSpot && signedWinDistUsd !== null && signedWinDistUsd >= 0 && !targetShieldInvalidated;

  // 0. UNIVERSAL HARD RULES: NEVER activate Stop Loss unless SL price condition is met AND losing the 15m round,
  //    AND NEVER retain a breached Hard Stop Loss (`effSlCents > 0`) when <4.0m left or drop >= `sl_cents + 2¢`!
  if (trigger === "SL" && isWinningPosition) {
    return {
      overrideTrigger: null,
      shielded: true,
      shieldReason: `Posición en ganancia (Bid ${currentBid}¢ >= entrada ${Math.trunc(entryCents)}¢): Stop Loss bloqueado.`,
      cushionAtr,
      hasFreshSpot,
    };
  }
  if (trigger === "SL" && hasValidEntry && effSlCents > 0 && currentBid > entryCents - effSlCents) {
    return {
      overrideTrigger: null,
      shielded: true,
      shieldReason: `Condición de precio SL no cumplida (Bid ${currentBid}¢ > umbral ${Math.trunc(entryCents - effSlCents)}¢): Stop Loss bloqueado.`,
      cushionAtr,
      hasFreshSpot,
    };
  }
  if (trigger === "SL" && effSlCents > 0 && !pos.is_endgame && (hardSlDropExceeded || inTerminalGammaZone)) {
    return {
      overrideTrigger: "SL",
      shielded: false,
      shieldReason: inTerminalGammaZone
        ? `Hard Stop Loss inviolable (<4.0m restantes: ${minutesLeft.toFixed(2)}m): prohibido retener SL en zona gamma.`
        : `Hard Stop Loss inviolable (caída >= SL+2¢: Bid ${currentBid}¢ vs entrada ${Math.trunc(entryCents)}¢).`,
      cushionAtr,
      hasFreshSpot,
    };
  }
  if (trigger === "SL" && isWinningTarget) {
    return {
      overrideTrigger: null,
      shielded: true,
      shieldReason: `Ganando el Target (Spot a favor +${Math.max(0, cushionAtr).toFixed(2)}x ATR sobre Strike): Stop Loss bloqueado.`,
      cushionAtr,
      hasFreshSpot,
    };
  }
  if (
    trigger === "SL" &&
    params.requireVerifiedTargetLoss &&
    !hasFreshSpot &&
    !bookCollapseBeyondSl &&
    !hardSlDropExceeded &&
    !(effSlCents > 0 && inTerminalGammaZone) &&
    currentBid > 8
  ) {
    return {
      overrideTrigger: null,
      shielded: true,
      shieldReason: `Verificando Spot vs Target en vivo antes de ejecutar Stop Loss (protección de ronda 15m activa).`,
      cushionAtr,
      hasFreshSpot,
    };
  }

  // 1. Endgame Harvester positions (tp=0, sl=0): hold to 100c unless BOTH losing the 15m round AND down >= SL threshold!
  //    Pre-Endgame entries (<86c, e.g. #3108 @ 83c -> 18c) get a tighter emergency stop (-0.10x ATR / 14c drop)
  //    so sudden reversals cannot wipe out 80%+ of trade cost before -0.30x ATR confirms.
  if (pos.is_endgame) {
    const isPreEndgameRisk = hasValidEntry && entryCents < 86;
    const endgameSlDrop = isPreEndgameRisk
      ? 14
      : effSlCents > 0
      ? Math.max(15, effSlCents)
      : 18;
    const endgameAtrBreach = isPreEndgameRisk ? -0.10 : -0.30;
    const endgameSlPriceMet = !hasValidEntry || currentBid <= entryCents - endgameSlDrop;
    if (
      !isWinningTarget &&
      !isWinningPosition &&
      endgameSlPriceMet &&
      hasFreshSpot &&
      cushionAtr <= endgameAtrBreach &&
      minutesLeft > 0.30 &&
      currentBid >= 15
    ) {
      return {
        overrideTrigger: "SL",
        shielded: false,
        shieldReason: isPreEndgameRisk
          ? `Emergencia Pre-Endgame: Spot perdió el Target (${cushionAtr.toFixed(2)}x ATR) y cayó >=${endgameSlDrop}¢.`
          : `Emergencia Endgame: Spot perdió el Target (${cushionAtr.toFixed(2)}x ATR) y cumplió caída SL.`,
        cushionAtr,
        hasFreshSpot,
      };
    }
    if (trigger === "SL" || trigger === "BE" || trigger === "TRAIL") {
      return { overrideTrigger: null, shielded: true, cushionAtr, hasFreshSpot };
    }
    return { overrideTrigger: trigger, shielded: false, cushionAtr, hasFreshSpot };
  }

  // 2. Manual user positions opened on Kalshi (`external: true`)
  if (pos.external) {
    const manualMode = cfg.manual_pos_sl_mode || "hold_settlement";
    if (manualMode === "hold_settlement") {
      if (trigger === "SL" || trigger === "BE" || trigger === "TRAIL") {
        return {
          overrideTrigger: null,
          shielded: true,
          shieldReason: "Orden manual en modo Aguantar a Liquidación (SL/BE automático desactivado).",
          cushionAtr,
          hasFreshSpot,
        };
      }
      return { overrideTrigger: trigger, shielded: false, cushionAtr, hasFreshSpot };
    }
    if (manualMode === "target_break" && trigger === "SL") {
      const minLeftForManualShield = effSlCents > 0 ? 4.0 : 0.4;
      if (
        hasFreshSpot &&
        !basisFeedContradictedByBook &&
        !hardSlDropExceeded &&
        cushionAtr >= -0.22 &&
        minutesLeft >= minLeftForManualShield
      ) {
        return {
          overrideTrigger: null,
          shielded: true,
          shieldReason: `Orden manual protegida: Spot sigue en zona del Target (${cushionAtr >= 0 ? "+" : ""}${cushionAtr.toFixed(2)}x ATR); falso SL en libro ignorado.`,
          cushionAtr,
          hasFreshSpot,
        };
      }
    }
    return { overrideTrigger: trigger, shielded: false, cushionAtr, hasFreshSpot };
  }

  // 3. Non-TP/SL positions only (effSlCents === 0) outside final 4m gamma zone:
  // Hard Stop Loss (`effSlCents > 0`) NEVER retains SL once breached on the losing side, <4m left, or beyond SL+2c!
  if (
    trigger === "SL" &&
    !isBotManagedTpSl &&
    Number(cfg.strike_shield_enabled ?? 1) !== 0 &&
    hasFreshSpot &&
    !targetShieldInvalidated &&
    !hardSlDropExceeded &&
    cushionAtr < 0 &&
    cushionAtr >= -0.22 &&
    minutesLeft >= 4.0
  ) {
    return {
      overrideTrigger: null,
      shielded: true,
      shieldReason: `Spot pegado al Target (${cushionAtr.toFixed(2)}x ATR): Stop Loss retenido hasta confirmar pérdida real de la ronda 15m.`,
      cushionAtr,
      hasFreshSpot,
    };
  }

  return { overrideTrigger: trigger, shielded: false, cushionAtr, hasFreshSpot };
}

export function shouldBotManagePosition(
  pos: Pick<OpenPosition, "external">,
  cfg: Pick<BotConfig, "manual_pos_sl_mode">
): boolean {
  return !pos.external || (cfg.manual_pos_sl_mode ?? "hold_settlement") !== "hold_settlement";
}

/**
 * Pure global rapid-SL circuit breaker across ALL series:
 * Prevents multi-market whipsaw cascades (#1799 DOGE -> #1801 INX -> #1802 BRENT: 3 SLs in 2 minutes)
 * by pausing new non-Endgame entries for 5m after 2 distinct SLs within 10m, or 15m after 3 SLs within 20m.
 */
export function evaluateGlobalSlCircuitBreaker(
  recentSlTimestampsSec: number[],
  nowTs: number
): { prunedTimestamps: number[]; cooldownSec: number; recent10m: number; recent20m: number } {
  const pruned = recentSlTimestampsSec.filter((ts) => Number.isFinite(ts) && nowTs - ts <= 1200 && ts <= nowTs + 1);
  const recent10m = pruned.filter((ts) => nowTs - ts <= 600).length;
  const recent20m = pruned.length;
  if (recent20m >= 3) {
    return { prunedTimestamps: pruned, cooldownSec: 900, recent10m, recent20m };
  }
  if (recent10m >= 2) {
    return { prunedTimestamps: pruned, cooldownSec: 300, recent10m, recent20m };
  }
  return { prunedTimestamps: pruned, cooldownSec: 0, recent10m, recent20m };
}

/**
 * Evaluates whether a Stop-Loss trigger should wait for a second consecutive confirmation tick
 * to avoid dumping healthy positions into momentary 1-tick orderbook bid vacuums (e.g., spread >= 12c
 * or within the first 4 seconds after entry while >1.5m remain in the round).
 */
export function shouldHoldStopLossForWickConfirmation(params: {
  pos: Pick<OpenPosition, "opened_at_ms" | "_sl_confirm_ticks" | "_sl_first_seen_ms">;
  spreadCents: number | null;
  minutesLeft: number;
  nowMs?: number;
  currentBidCents?: number | null;
  entryCents?: number | null;
  slCents?: number | null;
}): { hold: boolean; nextConfirmTicks: number; nextFirstSeenMs: number } {
  const nowMs = params.nowMs ?? Date.now();
  const spread = params.spreadCents !== null && Number.isFinite(params.spreadCents) ? Math.max(0, params.spreadCents) : 0;
  const ageMs = params.pos.opened_at_ms ? Math.max(0, nowMs - params.pos.opened_at_ms) : 60_000;
  // Detect violent 1-tick flash-drop stop-hunts that gap >= 6c straight through SL (e.g. 67c -> 37c on -18c SL)
  const flashGapPastSl =
    params.currentBidCents !== undefined &&
    params.currentBidCents !== null &&
    params.entryCents !== undefined &&
    params.entryCents !== null &&
    params.slCents !== undefined &&
    params.slCents !== null &&
    params.slCents > 0 &&
    params.entryCents - params.currentBidCents >= params.slCents + 6;
  // Never delay a Hard Stop Loss inside the final 4.0 minutes of a 15m round (terminal gamma acceleration)
  const needsTwoTickConfirm = params.minutesLeft >= 4.0 && (spread >= 12 || ageMs < 4_000 || flashGapPastSl);
  if (!needsTwoTickConfirm) {
    return { hold: false, nextConfirmTicks: 0, nextFirstSeenMs: 0 };
  }
  const prevTicks = Math.max(0, Math.trunc(params.pos._sl_confirm_ticks || 0));
  const firstSeen = params.pos._sl_first_seen_ms && params.pos._sl_first_seen_ms > 0 ? params.pos._sl_first_seen_ms : nowMs;
  const nextTicks = prevTicks + 1;
  const elapsedMs = Math.max(0, nowMs - firstSeen);
  const minConfirmElapsedMs = flashGapPastSl && spread < 12 && ageMs >= 4_000 ? 2_500 : 1_800;
  if (nextTicks >= 2 && elapsedMs >= minConfirmElapsedMs) {
    return { hold: false, nextConfirmTicks: nextTicks, nextFirstSeenMs: firstSeen };
  }
  return { hold: true, nextConfirmTicks: nextTicks, nextFirstSeenMs: firstSeen };
}

/**
 * Pure evaluator for Break-Even and Trailing-Stop arming/triggering.
 * Strictly requires `prot.trailEnabled && prot.trailArm > 0` before arming or firing `TRAIL`,
 * preventing the `10 <= tp < 15` (`trailArm = 0`, `trailFloor = 0`) zero-threshold liquidation bug.
 */
export function evaluateExitProtectionState(params: {
  tpCents: number;
  slCents: number;
  diffCents: number;
  wasTrailArmed: boolean;
  wasBeArmed: boolean;
}): {
  trailArmed: boolean;
  beArmed: boolean;
  newlyArmedTrail: boolean;
  newlyArmedBe: boolean;
  prot: ReturnType<typeof calcExitProtectionLevels>;
  trigger: "TP" | "TRAIL" | "BE" | "SL" | null;
} {
  const tp = Math.max(0, Math.trunc(params.tpCents || 0));
  const sl = Math.max(0, Math.trunc(params.slCents || 0));
  const diff = Math.trunc(params.diffCents);
  const prot = calcExitProtectionLevels(tp);

  const canUseTrail = prot.enabled && prot.trailEnabled && prot.trailArm > 0;
  const canUseBe = prot.enabled && prot.beArm > 0;

  let trailArmed = canUseTrail && Boolean(params.wasTrailArmed);
  let beArmed = canUseBe && Boolean(params.wasBeArmed);
  let newlyArmedTrail = false;
  let newlyArmedBe = false;

  if (canUseTrail && diff >= prot.trailArm && !trailArmed) {
    trailArmed = true;
    beArmed = true;
    newlyArmedTrail = true;
  } else if (canUseBe && diff >= prot.beArm && !beArmed) {
    beArmed = true;
    newlyArmedBe = true;
  }

  const trailHit = canUseTrail && trailArmed && diff <= prot.trailFloor;
  const beHit = canUseBe && beArmed && !trailArmed && diff <= prot.beFloor;

  let trigger: "TP" | "TRAIL" | "BE" | "SL" | null = null;
  if (tp > 0 && diff >= tp) trigger = "TP";
  else if (trailHit) trigger = "TRAIL";
  else if (beHit) trigger = "BE";
  else if (sl > 0 && diff <= -sl) trigger = "SL";

  return {
    trailArmed,
    beArmed,
    newlyArmedTrail,
    newlyArmedBe,
    prot,
    trigger,
  };
}

/**
 * Prevents premature 1-tick Taker BE/TRAIL exits from canceling a resting Maker TP while Spot is
 * still firmly winning the 15m Strike (fixes #2073 +$0.43 vs +$0.98 Maker TP and #2061 +$0.17 vs +$0.96).
 * - Holds BE while Spot commands >= +0.85x ATR lead with > 2.8m left and a resting Maker TP.
 * - Requires 2 consecutive ticks (>= 4.0s) of sustained pullback before canceling a resting Maker TP
 *   for BE/TRAIL while Spot still leads the Strike by >= +0.45x ATR (> 2.0m left).
 * - Preserves immediate Taker protection whenever Spot loses momentum (< +0.45x ATR) or approaches expiry (<= 2.0m).
 */
export function evaluateProfitProtectionGuard(params: {
  trigger: "BE" | "TRAIL";
  isExternal: boolean;
  isEndgame: boolean;
  isRunner100c: boolean;
  hasRestingTpOrder: boolean;
  entryCents: number;
  currentBid: number;
  entryIsMaker: boolean;
  minutesLeft: number;
  hasFreshSpot: boolean;
  cushionAtr: number;
  prevPullbackTicks?: number;
  firstPullbackMs?: number;
  nowMs?: number;
}): {
  hold: boolean;
  nextTicks: number;
  nextFirstMs: number;
  reason?: string;
} {
  const nowMs = params.nowMs ?? Date.now();
  if (params.isExternal || params.isEndgame || params.isRunner100c) {
    return { hold: false, nextTicks: 0, nextFirstMs: 0 };
  }
  const hasWinnerLead = params.hasFreshSpot && Number.isFinite(params.cushionAtr);

  // 1) Strong-winner BE shield: do not panic-sell Taker for +2..+3c net while Spot still dominates Strike >= +0.85x ATR
  if (
    params.trigger === "BE" &&
    params.hasRestingTpOrder &&
    params.minutesLeft > 2.8 &&
    hasWinnerLead &&
    params.cushionAtr >= 0.85
  ) {
    return {
      hold: true,
      nextTicks: 0,
      nextFirstMs: 0,
      reason: `Escudo Ganador BE: Spot domina el Target (+${params.cushionAtr.toFixed(2)}x ATR); manteniendo TP Maker en reposo.`,
    };
  }

  // 2) 2-tick / 4.0s sustained pullback confirmation while Spot still leads Strike (>= +0.45x ATR) & resting TP exists
  if (
    params.hasRestingTpOrder &&
    params.minutesLeft > 2.0 &&
    hasWinnerLead &&
    params.cushionAtr >= 0.45
  ) {
    const prevTicks = Math.max(0, Math.trunc(params.prevPullbackTicks || 0));
    const firstMs = params.firstPullbackMs && params.firstPullbackMs > 0 ? params.firstPullbackMs : nowMs;
    const nextTicks = prevTicks + 1;
    const elapsedMs = Math.max(0, nowMs - firstMs);
    if (nextTicks < 2 || elapsedMs < 4_000) {
      return {
        hold: true,
        nextTicks,
        nextFirstMs: firstMs,
        reason: `Confirmando retroceso ${params.trigger} (${nextTicks}/2 · +${params.cushionAtr.toFixed(2)}x ATR) antes de cancelar TP Maker.`,
      };
    }
    return { hold: false, nextTicks, nextFirstMs: firstMs };
  }

  // 3) Net-profit floor on TRAIL when Spot is still above Strike (> 0 ATR): avoid selling Taker below fee-aware BE + 3c
  if (params.trigger === "TRAIL" && hasWinnerLead && params.cushionAtr > 0 && params.minutesLeft > 1.5) {
    const minTrailBid = Math.min(99, calcFeeAwareBeFloorCents(params.entryCents, params.entryIsMaker) + 3);
    if (params.currentBid < minTrailBid && params.hasRestingTpOrder) {
      return {
        hold: true,
        nextTicks: 0,
        nextFirstMs: 0,
        reason: `Trailing retenido (Bid ${params.currentBid}¢ < piso neto ${minTrailBid}¢ con Spot a favor +${params.cushionAtr.toFixed(2)}x ATR).`,
      };
    }
  }

  return { hold: false, nextTicks: 0, nextFirstMs: 0 };
}

/**
 * Protects large positions (`contracts > 55`, such as manual 100x–500x positions) from self-inflicted
 * orderbook vacuum crashes during IOC Stop-Loss exits on thin 15m books (e.g. KXNATGAS15M dropping 63¢ -> 13¢):
 * 1. Splits exits > 55 contracts into controlled liquidity waves (35% per wave, 45..90 contracts) when > 1.2m remain,
 *    spacing consecutive partial SL fills by 1,200ms so market makers replenish quotes.
 * 2. Caps IOC slippage on large slices to <= 3¢ (instead of 6¢).
 * 3. Holds once for up to 3.5s if an immediately preceding partial SL wave just vacuumed the book > 16¢ below
 *    the SL target while > 2.0m remain in the round.
 */
export function planSafeStopLossSlice(params: {
  contracts: number;
  entryCents: number;
  slCents: number;
  currentBid: number;
  effSlip: number;
  minutesLeft: number;
  pos: Pick<OpenPosition, "_next_sl_slice_ms" | "_last_sl_fill_ms" | "_sl_vacuum_hold_done">;
  nowMs?: number;
}): {
  hold: boolean;
  sliceContracts: number;
  cappedSlip: number;
  markVacuumHoldDone?: boolean;
} {
  const nowMs = params.nowMs ?? Date.now();
  const total = Math.max(1, Math.trunc(params.contracts));
  const mLeft = Number.isFinite(params.minutesLeft) ? params.minutesLeft : 5.0;

  // Inside the final 1.2m before settlement, exit full size immediately
  if (mLeft <= 1.2) {
    return {
      hold: false,
      sliceContracts: total,
      cappedSlip: total > 40 ? Math.min(params.effSlip, 3) : params.effSlip,
    };
  }

  // Respect brief 1.2s replenishment pause between consecutive partial SL waves (for ALL position sizes!)
  if (params.pos._next_sl_slice_ms && nowMs < params.pos._next_sl_slice_ms) {
    return {
      hold: true,
      sliceContracts: 0,
      cappedSlip: Math.min(params.effSlip, 3),
    };
  }

  // One-time book-vacuum recovery guard: if our own partial SL fill < 6s ago just emptied a thin book
  // (> 16¢ below the intended SL trigger price) while > 2m remain, wait up to 3.5s for MM quotes to return
  const slTriggerPrice = Math.max(2, params.entryCents - Math.max(1, params.slCents));
  const recentlySweptOwnBook =
    Boolean(params.pos._last_sl_fill_ms) && nowMs - Number(params.pos._last_sl_fill_ms) < 6_000;
  if (
    recentlySweptOwnBook &&
    !params.pos._sl_vacuum_hold_done &&
    mLeft > 2.0 &&
    params.currentBid <= slTriggerPrice - 16 &&
    nowMs - Number(params.pos._last_sl_fill_ms) < 3_500
  ) {
    return {
      hold: true,
      sliceContracts: 0,
      cappedSlip: Math.min(params.effSlip, 2),
      markVacuumHoldDone: nowMs - Number(params.pos._last_sl_fill_ms) >= 2_800,
    };
  }

  // Small/medium positions (<=55ct) exit in a single clean shot, but cap slippage at <=3c when already
  // >=10c below the SL trigger price so thin DEMO/altcoin books don't lose an extra 5-6c on emergency sweeps.
  if (total <= 55) {
    const deepBelowSl = params.slCents > 0 && params.currentBid <= slTriggerPrice - 10;
    return {
      hold: false,
      sliceContracts: total,
      cappedSlip: total > 40 || deepBelowSl ? Math.min(params.effSlip, 3) : params.effSlip,
      markVacuumHoldDone: recentlySweptOwnBook && params.currentBid <= slTriggerPrice - 16 ? true : undefined,
    };
  }

  const sliceContracts = Math.min(total, Math.min(90, Math.max(45, Math.ceil(total * 0.35))));
  const cappedSlip = Math.min(params.effSlip, 3);
  return {
    hold: false,
    sliceContracts,
    cappedSlip,
    markVacuumHoldDone: recentlySweptOwnBook && params.currentBid <= slTriggerPrice - 16 ? true : undefined,
  };
}

/**
 * Progressive per-ticker cooldown after an IOC entry returns 0 filled contracts
 * (fixes 81x consecutive 0/17 @ 91c Endgame spam loop in 75 seconds).
 */
export function computeIocNoFillCooldownMs(attemptCount: number, isEndgame: boolean): number {
  const n = Math.max(1, Math.trunc(attemptCount));
  if (n === 1) return isEndgame ? 10_000 : 8_000;
  if (n === 2) return isEndgame ? 22_000 : 18_000;
  return 60_000;
}

/**
 * Filters noisy ML snapshot WARN spam caused by completely unquoted/dead DEMO orderbooks
 * while preserving genuine quote corruption warnings (crossed book, zero spread, primary series).
 */
export function shouldLogMlInvalidSnapshotWarning(params: {
  mode: string;
  quoteSource: string;
  invalidReason: string | null | undefined;
  isPrimarySeries: boolean;
}): boolean {
  const src = String(params.quoteSource || "").toLowerCase();
  const reason = String(params.invalidReason || "").toLowerCase();
  const isDemo = String(params.mode || "").toLowerCase() === "demo";

  // Always log genuine quote corruption/coherence errors regardless of mode
  if (
    reason.includes("crossed") ||
    reason.includes("out_of_range") ||
    reason.includes("zero_spread") ||
    reason.includes("stale")
  ) {
    return true;
  }
  // Suppress completely empty/unquoted books (inactive series / closed markets)
  if (src === "empty") {
    return false;
  }
  // In DEMO mode, non-primary secondary series frequently have 1-sided empty books — suppress routine WARN flood
  if (isDemo && !params.isPrimarySeries && reason.includes("_missing")) {
    return false;
  }
  return true;
}

export interface KnownTpOrderRecord {
  order_id: string;
  ticker: string;
  side: "yes" | "no";
  entry_cents: number;
  tp_price: number;
  contracts: number;
  placed_at_ms: number;
  entry_is_maker?: boolean;
  scale_out_50?: boolean;
}

/**
 * Extracts both YES and NO price in cents (1..99) from any Kalshi V2 fill object.
 * Critical for Kalshi's unified-book Events API where a resting YES sell TP at 85¢
 * can be reported in /portfolio/fills as `side: "no", no_price: 15` (100 - 85 = 15¢).
 */
export function extractFillPricesCents(fl: any): {
  reportedSide: "yes" | "no";
  yesPriceCents: number;
  noPriceCents: number;
  reportedPriceCents: number;
  reportedExactCents: number;
} {
  const rawSide = String(fl?.side || "yes").toLowerCase();
  const reportedSide: "yes" | "no" = rawSide === "no" ? "no" : "yes";
  const parseExactCentsField = (v: any, isDollars = false): number | null => {
    if (v === undefined || v === null || String(v).trim() === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    if (isDollars) {
      if (n <= 0 || n >= 1) return null;
      return Math.max(0.01, Math.min(99.99, n * 100));
    }
    if (n > 0 && n < 1) {
      return Math.max(0.01, Math.min(99.99, n * 100));
    }
    if (n >= 1 && n <= 99) {
      return n;
    }
    return null;
  };

  let yesExact =
    parseExactCentsField(fl?.yes_price_dollars, true) ??
    parseExactCentsField(fl?.yes_price_fixed, true) ??
    parseExactCentsField(fl?.yes_price, false);
  let noExact =
    parseExactCentsField(fl?.no_price_dollars, true) ??
    parseExactCentsField(fl?.no_price_fixed, true) ??
    parseExactCentsField(fl?.no_price, false);

  // Handle integer sub-penny rounding where Kalshi reports yes_price=100, no_price=0 (or vice versa)
  if (yesExact === null && noExact === null) {
    const rawYesInt = fl?.yes_price !== undefined && fl?.yes_price !== null ? Number(fl.yes_price) : NaN;
    const rawNoInt = fl?.no_price !== undefined && fl?.no_price !== null ? Number(fl.no_price) : NaN;
    if (rawYesInt >= 99 && rawNoInt >= 0 && rawNoInt < 1) {
      yesExact = 99;
      noExact = 1;
    } else if (rawNoInt >= 99 && rawYesInt >= 0 && rawYesInt < 1) {
      noExact = 99;
      yesExact = 1;
    }
  }

  const genericExact =
    parseExactCentsField(fl?.price_dollars, true) ??
    parseExactCentsField(fl?.price, false);

  if (yesExact === null && noExact !== null) {
    yesExact = Math.max(0.01, Math.min(99.99, 100 - noExact));
  } else if (noExact === null && yesExact !== null) {
    noExact = Math.max(0.01, Math.min(99.99, 100 - yesExact));
  } else if (yesExact === null && noExact === null) {
    const base = genericExact ?? 50;
    if (reportedSide === "yes") {
      yesExact = base;
      noExact = Math.max(0.01, Math.min(99.99, 100 - base));
    } else {
      noExact = base;
      yesExact = Math.max(0.01, Math.min(99.99, 100 - base));
    }
  }

  const safeYesExact = Math.max(0.01, Math.min(99.99, yesExact ?? 50));
  const safeNoExact = Math.max(0.01, Math.min(99.99, noExact ?? 100 - safeYesExact));
  const safeYes = Math.max(1, Math.min(99, Math.round(safeYesExact)));
  const safeNo = Math.max(1, Math.min(99, Math.round(safeNoExact)));
  return {
    reportedSide,
    yesPriceCents: safeYes,
    noPriceCents: safeNo,
    reportedPriceCents: reportedSide === "yes" ? safeYes : safeNo,
    reportedExactCents: reportedSide === "yes" ? safeYesExact : safeNoExact,
  };
}

export interface PausedSeriesInfo {
  series: string;
  asset: string;
  label: string;
  remaining_s: number;
  until_ts: number;
  sl_streak: number;
}

export interface MultiScanItem {
  series: string;
  asset: string;
  label?: string;
  category?: string;
  status?: "open" | "closed";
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
  sl_paused?: boolean;
  sl_pause_remaining_s?: number;
  sl_streak?: number;
  live_paper_blocked?: boolean;
  block_reason?: string;
}

export interface TickerQuoteSnapshot {
  yes_bid: number | null;
  no_bid: number | null;
  yes_ask: number | null;
  no_ask: number | null;
  updated_ms: number;
}

export interface EndgameRadarItem {
  series: string;
  short_label: string;
  ticker: string;
  close_time: string;
  seconds_left: number;
  side: "yes" | "no";
  ask_cents: number | null;
  bid_cents: number | null;
  spread_cents: number | null;
  cushion_atr: number;
  top3_depth: number;
  net_yield_cents: number;
  recommended_usd: number;
  recommended_contracts: number;
  expected_profit_usd: number;
  book_available_usd?: number;
  max_book_profit_usd?: number;
  status: "ready" | "warming";
  has_open_position: boolean;
  reason: string;
}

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
  lastEndgameRadar: EndgameRadarItem[] = [];
  private lastEndgameRadarSweepMs = 0;
  private endgameRadarInFlight: Promise<EndgameRadarItem[]> | null = null;
  private bottleneckWindowStartMs = Date.now();
  private bottleneckScanTicks = 0;
  private bottleneckEntriesInWindow = 0;
  private bottleneckCounts = new Map<BottleneckReasonCode, number>();
  private automatonFunnel: AutomatonFunnelCounters = createEmptyFunnelCounters();
  private lastBottleneckSummaryLogMs = 0;
  private lastBottleneckSummaryEs = "";
  private lastIdleWakeMs = 0;
  private smartMakerUnfilledCooldownUntil = new Map<string, number>();
  wsConnected = false;
  lastMarketInfo = "Esperando inicio del bot...";
  lastAnalysis: any = null;
  private lastAnalysisUpdatedAtMs = 0;
  lastAutoProfileDecision: AutoProfileSelectionResult | null = null;
  // Parte 1, tareas 6/7/11 — jerarquía de selección de perfil.
  // Ranking vigente del backtest (7 días) y última recomendación de Gemini:
  // el auto-switch solo cambia el perfil cuando el backtest propone, las
  // reglas no vetan y la histéresis lo permite. Sin ranking cacheado no hay
  // cambio (ver decideProfileSwitch). Se alimentan desde server.ts cuando el
  // operador corre un backtest de 7 días o pide recomendación a Gemini.
  lastProfileRanking: ProfileRanking | null = null;
  lastGeminiRecommendation: AiStrategyRecommendation | null = null;
  private autoSwitchModeOverride: AutoSwitchMode | null = null;
  private globalRiskGate: GlobalRiskGate = NOOP_GLOBAL_RISK_GATE;

  setGlobalRiskGate(gate: GlobalRiskGate | null): void {
    this.globalRiskGate = gate || NOOP_GLOBAL_RISK_GATE;
  }

  getGlobalRiskGate(): GlobalRiskGate {
    return this.globalRiskGate;
  }

  setProfileRanking(ranking: ProfileRanking | null): void {
    this.lastProfileRanking = ranking;
  }

  setGeminiRecommendation(rec: AiStrategyRecommendation | null): void {
    this.lastGeminiRecommendation = rec;
  }

  setAutoSwitchMode(mode: AutoSwitchMode): void {
    this.autoSwitchModeOverride = mode;
  }

  getAutoSwitchMode(): AutoSwitchMode {
    return this.autoSwitchModeOverride ?? resolveAutoSwitchMode();
  }

  private lastAutoProfileSwitchTs = 0;
  private pendingAutoProfileKey = "";
  private pendingAutoProfileTicks = 0;
  private lastBlockedProfileSwitchLog: { key: string; tsMs: number } = { key: "", tsMs: 0 };
  autoSwitchHistory: AutoSwitchHistoryEntry[] = [];

  recordStrategySwitch(entry: Omit<AutoSwitchHistoryEntry, "ts">): void {
    this.autoSwitchHistory.unshift({
      ts: new Date().toISOString(),
      ...entry,
    });
    if (this.autoSwitchHistory.length > 25) {
      this.autoSwitchHistory.length = 25;
    }
  }
  lastMarketData: any = {};
  quotesByTicker: Record<string, TickerQuoteSnapshot> = {};
  spotContextBySeries = new Map<string, SpotStrikeContext>();
  spotContextByTicker = new Map<string, SpotStrikeContext>();
  private twapSamplesByTicker = new Map<string, Array<{ tsMs: number; price: number }>>();
  private marketTargetByTicker = new Map<string, { targetPrice: number | null; yesIsAbove: boolean | null }>();
  openPositions: Record<string, OpenPosition> = {};
  private settledOrClosedTickers = new Map<string, number>();
  private recentlyExitedTickers = new Map<string, number>();
  private recentlyOpenedTickers = new Map<string, number>();
  private recentlyAttemptedMakerEntries = new Map<string, RecentMakerAttemptRecord>();
  private pendingBotOrderTickers = new Map<string, number>();
  private knownTpOrders = new Map<string, KnownTpOrderRecord>();
  private marketFetchInFlight = new Map<string, Promise<any | null>>();
  private wsDeferredSyncTimer: NodeJS.Timeout | null = null;
  private lowBalanceCooldownUntil = 0;
  private lastLowBalanceLogMs = 0;
  private lastCloseTs: Record<string, number> = {};
  private lastRoundOutcomeByTicker: Record<string, "WIN" | "SL"> = {};
  private lastBotPosPollMs = 0;
  private readonly adminDemoShadowHistorySinceMs = Date.now() - 24 * 3600_000;
  lastSettlementSync = 0;
  private lastPosSync: Record<string, number> = {};
  private client: KalshiClient | null = null;
  private clientSig = "";
  closeOnly = false;
  private seriesSlStreak = new Map<string, number>();
  private seriesSlPauseUntil = new Map<string, number>();
  private slCountedTickers = new Set<string>();
  private categorySlCooldownUntil = new Map<string, number>();
  lastKalshiImportSync = 0;
  lastFastPosSync = 0;
  lastIdleSync = 0;
  dailyProfitHitDay = "";
  dailyLossHitDay = "";
  dailySpendHitDay = "";
  trailingLockHitDay = "";
  peakTodayPnlByDay: { dayKey: string; peakUsd: number } = { dayKey: "", peakUsd: 0 };
  lastBtcLeadSnapshot: BtcLeadSnapshot | null = null;
  private lastTelegramPollMs = 0;
  readonly isAdminDemoShadow: boolean;
  private lifecycleCallback: (() => void) | null = null;
  private weekendBlockStates = new Map<string, WeekendBlockState>();
  private weekendSlBreachedSinceMs = new Map<string, number>();
  private lastMlResolveMs = 0;
  private lastMlHeartbeatLogMs = 0;
  readonly markoutTracker = new MicrostructureMarkoutTracker(400);
  readonly panicFadeTracker = new PanicFadeShadowTracker(600);
  readonly quantOfiTracker = new CksOfiVpinTracker({ maxTickers: 40, maxTicksPerTicker: 60 });
  readonly quantShadowSim = new QuantMakerShadowSimulator({ maxResting: 40, maxHistory: 240 });
  private panicFadePersistLastMs = 0;
  private sprint2CalibrationCache: { tsMs: number; report: OutOfSampleCalibrationReport } | null = null;
  private plattCalibrationCache: { tsMs: number; forwardTs: number; report: PlattOutOfSampleReport } | null = null;
  /** Lightweight last full-scan analysis per ticker (no candles_tail, no credentials/PEMs) for late sampling. */
  private lastMlAnalysisByTicker = new Map<
    string,
    {
      seriesTicker: string;
      closeIso: string | null;
      targetPrice: number | null;
      yesIsAbove: boolean | null;
      capturedAtMs: number;
      analysis: {
        ml_features: number[];
        prob_models: {
          ensemble: number;
          gbm_classic: number;
          parkinson_drift: number;
          student_t_jumps: number;
          mean_reversion_ou: number;
        };
        price: number;
        decision: string;
        fair_yes_cents: number | null;
        fair_no_cents: number | null;
        ml_filter_reason: string | null;
        reason: string | null;
        ml_filter_blocked: boolean;
        kelly_contracts: number;
        phase_sl_cents: number | null;
        phase_tp_cents: number | null;
        endgame_cushion_atr: number | null;
        spread_cents: number | null;
        day_volatility_pct: number | null;
        day_volatility_sample_minutes: number | null;
        regime: string | null;
        qdi_vol_burst_ratio?: number | null;
        yes_bid: null;
        yes_ask: null;
        no_bid: null;
        no_ask: null;
      };
      cfg: Pick<
        BotConfig,
        | "min_edge_cents"
        | "max_spread_cents"
        | "min_price_cents"
        | "max_price_cents"
        | "sl_cents"
        | "tp_cents"
        | "strike_shield_enabled"
      >;
    }
  >();
  private lastMlLateSampleMs = 0;
  private lastMlLateSampleByRoundMs = new Map<string, number>();
  private lastMlInvalidQuoteLogMs = new Map<string, number>();
  private lastQdiRejectLogMs = new Map<string, number>();
  private lastPostAntiSlipLogMs = new Map<string, number>();
  private weekendPendingPartialExit = new Set<string>();
  private weekendConsecutiveSl = 0;
  private weekendCircuitBreakerDay = "";
  private lastPreEndgameShardRebalanceQuarter = -1;
  private recentGlobalSlTimestamps: number[] = [];
  private globalSlCooldownUntil = 0;
  /** Per-ticker progressive cooldown after IOC entry returns 0 filled contracts (stops 81x/min retry spam). */
  private iocNoFillState = new Map<string, { count: number; cooldownUntilMs: number; updatedAtMs: number }>();
  /** Separate inventory for hedged YES+NO Parity Arbitrage pairs (immune to directional SL/TP). */
  parityArbPositions = new Map<string, ParityArbPosition>();
  private parityArbInFlight = new Set<string>();
  lastParityArbStatus: {
    last_scan_ms: number;
    active_pairs: number;
    allocated_usd: number;
    locked_profit_usd: number;
    last_opportunity: string;
    last_execution: string;
  } = {
    last_scan_ms: 0,
    active_pairs: 0,
    allocated_usd: 0,
    locked_profit_usd: 0,
    last_opportunity: "",
    last_execution: "",
  };
  autoCloseOnlyDay = "";
  autoCloseOnlySource: "" | "daily_profit" | "trailing_lock" = "";
  pauseReason = "";
  schedulePaused = false;
  private lastClockDriftWarnMs = 0;
  private lastClockDriftOffsetMs = 0;
  private lateMlSampleCountByRound = new Map<string, number>();

  constructor(userId = 1, options: { adminDemoShadow?: boolean } = {}) {
    this.userId = Math.trunc(userId);
    this.isAdminDemoShadow = options.adminDemoShadow === true;
    try {
      const cfg = this.getRuntimeConfig();
      this.openPositions = getOpenPositions(cfg.mode, this.userId);
      this.seedKnownTpOrdersFromOpenPositions();
      this.hydrateRiskState(cfg.mode);
      const savedShadow = getPanicFadeShadowSignals(this.userId);
      if (savedShadow.length > 0) {
        (this as { panicFadeTracker: PanicFadeShadowTracker }).panicFadeTracker = new PanicFadeShadowTracker(
          600,
          savedShadow
        );
      }
    } catch {
      this.openPositions = {};
    }
  }

  hydrateRiskState(modeOverride?: string): void {
    if (this.isAdminDemoShadow) return;
    const mode = modeOverride || this.getRuntimeConfig().mode;
    const saved = getBotRuntimeRiskState(this.userId, mode);
    if (!saved) return;
    const { dayKey } = getLocalDateInfo();
    const nowSec = Date.now() / 1000;
    this.closeOnly = Boolean(saved.close_only);
    this.autoCloseOnlyDay = String(saved.auto_close_only_day || "");
    this.autoCloseOnlySource =
      saved.auto_close_only_source === "daily_profit" || saved.auto_close_only_source === "trailing_lock"
        ? saved.auto_close_only_source
        : "";
    this.dailyLossHitDay = String(saved.daily_loss_hit_day || "");
    this.dailyProfitHitDay = String(saved.daily_profit_hit_day || "");
    this.dailySpendHitDay = String(saved.daily_spend_hit_day || "");
    this.trailingLockHitDay = String(saved.trailing_lock_hit_day || "");
    if (saved.peak_today_pnl_by_day && Number.isFinite(saved.peak_today_pnl_by_day[dayKey])) {
      this.peakTodayPnlByDay = { dayKey, peakUsd: Number(saved.peak_today_pnl_by_day[dayKey]) };
    }
    if (Number.isFinite(saved.global_sl_cooldown_until) && saved.global_sl_cooldown_until > nowSec) {
      this.globalSlCooldownUntil = saved.global_sl_cooldown_until;
    }
    if (Array.isArray(saved.recent_global_sl_timestamps)) {
      this.recentGlobalSlTimestamps = saved.recent_global_sl_timestamps.filter(
        (ts) => Number.isFinite(ts) && nowSec - ts < 3600
      );
    }
    this.seriesSlPauseUntil.clear();
    for (const [series, untilTs] of Object.entries(saved.series_sl_pause_until || {})) {
      if (Number.isFinite(untilTs) && untilTs > nowSec) {
        this.seriesSlPauseUntil.set(series, untilTs);
      }
    }
    this.seriesSlStreak.clear();
    for (const [series, streak] of Object.entries(saved.series_sl_streak || {})) {
      if (Number.isFinite(streak) && streak > 0) {
        this.seriesSlStreak.set(series, Math.trunc(streak));
      }
    }
    this.lastRoundOutcomeByTicker = {};
    for (const [tk, rec] of Object.entries(saved.last_round_outcome_by_ticker || {})) {
      if (rec && Number.isFinite(rec.ts) && nowSec - rec.ts < 7200) {
        this.lastRoundOutcomeByTicker[tk] = rec.outcome === "SL" ? "SL" : "WIN";
      }
    }
  }

  persistRiskState(modeOverride?: string): void {
    if (this.isAdminDemoShadow) return;
    try {
      const mode = modeOverride || this.getRuntimeConfig().mode;
      const nowSec = Date.now() / 1000;
      const seriesPauseObj: Record<string, number> = {};
      for (const [series, untilTs] of this.seriesSlPauseUntil.entries()) {
        if (untilTs > nowSec) seriesPauseObj[series] = untilTs;
      }
      const seriesStreakObj: Record<string, number> = {};
      for (const [series, streak] of this.seriesSlStreak.entries()) {
        if (streak > 0) seriesStreakObj[series] = streak;
      }
      const outcomesObj: Record<string, { outcome: "SL" | "WIN_OR_PROTECTED"; ts: number }> = {};
      for (const [tk, out] of Object.entries(this.lastRoundOutcomeByTicker)) {
        outcomesObj[tk] = { outcome: out === "SL" ? "SL" : "WIN_OR_PROTECTED", ts: nowSec };
      }
      saveBotRuntimeRiskState(this.userId, mode, {
        close_only: Boolean(this.closeOnly),
        auto_close_only_day: this.autoCloseOnlyDay || "",
        auto_close_only_source: this.autoCloseOnlySource || "",
        daily_loss_hit_day: this.dailyLossHitDay || "",
        daily_profit_hit_day: this.dailyProfitHitDay || "",
        daily_spend_hit_day: this.dailySpendHitDay || "",
        trailing_lock_hit_day: this.trailingLockHitDay || "",
        peak_today_pnl_by_day: this.peakTodayPnlByDay.dayKey
          ? { [this.peakTodayPnlByDay.dayKey]: this.peakTodayPnlByDay.peakUsd }
          : {},
        global_sl_cooldown_until: this.globalSlCooldownUntil > nowSec ? this.globalSlCooldownUntil : 0,
        recent_global_sl_timestamps: this.recentGlobalSlTimestamps.filter((ts) => nowSec - ts < 3600),
        series_sl_pause_until: seriesPauseObj,
        series_sl_streak: seriesStreakObj,
        last_round_outcome_by_ticker: outcomesObj,
      });
    } catch {
      // Never throw from best-effort risk persistence
    }
  }

  pruneStaleState(nowSec = Date.now() / 1000, aggressive = false): number {
    const nowMs = nowSec * 1000;
    let pruned = 0;
    for (const [tk, ts] of this.pendingBotOrderTickers.entries()) {
      if (nowMs - ts >= 40_000) {
        this.pendingBotOrderTickers.delete(tk);
        pruned++;
      }
    }
    for (const [tk, st] of this.iocNoFillState.entries()) {
      if (nowMs - st.updatedAtMs > 15 * 60_000) {
        this.iocNoFillState.delete(tk);
        pruned++;
      }
    }
    for (const [cat, until] of this.categorySlCooldownUntil.entries()) {
      if (until <= nowSec) {
        this.categorySlCooldownUntil.delete(cat);
        pruned++;
      }
    }
    for (const [series, until] of this.seriesSlPauseUntil.entries()) {
      if (until <= nowSec) {
        this.seriesSlPauseUntil.delete(series);
        pruned++;
      }
    }
    for (const [oid, rec] of this.knownTpOrders.entries()) {
      if (nowMs - rec.placed_at_ms > 2 * 3600_000 && !this.openPositions[rec.ticker]) {
        this.knownTpOrders.delete(oid);
        pruned++;
      }
    }
    for (const [tk, ts] of Object.entries(this.lastCloseTs)) {
      if (nowSec - ts > 6 * 3600) {
        delete this.lastCloseTs[tk];
        pruned++;
      }
    }
    for (const [tk, ts] of Object.entries(this.lastPosSync)) {
      // lastPosSync stores epoch seconds (Date.now() / 1000)
      if (nowSec - ts > 6 * 3600) {
        delete this.lastPosSync[tk];
        pruned++;
      }
    }
    for (const [tk, ts] of this.settledOrClosedTickers.entries()) {
      if (nowMs - ts > (aggressive ? 15 : 30) * 60_000) {
        this.settledOrClosedTickers.delete(tk);
        pruned++;
      }
    }
    for (const [tk, ts] of this.recentlyExitedTickers.entries()) {
      if (nowMs - ts > 2 * 60_000) {
        this.recentlyExitedTickers.delete(tk);
        pruned++;
      }
    }
    for (const [tk, ts] of this.recentlyOpenedTickers.entries()) {
      if (nowMs - ts > 2 * 60_000) {
        this.recentlyOpenedTickers.delete(tk);
        pruned++;
      }
    }
    for (const [tk, rec] of this.recentlyAttemptedMakerEntries.entries()) {
      if (nowMs - rec.tsMs > 2 * 60_000) {
        this.recentlyAttemptedMakerEntries.delete(tk);
        pruned++;
      }
    }
    for (const [tk, untilMs] of this.smartMakerUnfilledCooldownUntil.entries()) {
      if (untilMs <= nowMs) {
        this.smartMakerUnfilledCooldownUntil.delete(tk);
        pruned++;
      }
    }
    const maxQuoteAgeMs = (aggressive ? 5 : 20) * 60_000;
    for (const k of Object.keys(this.quotesByTicker)) {
      if (!this.openPositions[k] && nowMs - (this.quotesByTicker[k]?.updated_ms || 0) > maxQuoteAgeMs) {
        delete this.quotesByTicker[k];
        pruned++;
      }
    }
    const maxSpotAgeMs = (aggressive ? 10 : 30) * 60_000;
    for (const [tk, ctx] of this.spotContextByTicker.entries()) {
      const ctxTs = Number((ctx as { updatedAtMs?: number; tsMs?: number }).updatedAtMs ?? (ctx as { tsMs?: number }).tsMs ?? 0);
      if (!this.openPositions[tk] && ((ctxTs > 0 && nowMs - ctxTs > maxSpotAgeMs) || (aggressive && this.spotContextByTicker.size > 40))) {
        this.spotContextByTicker.delete(tk);
        pruned++;
      }
    }
    while (this.spotContextByTicker.size > (aggressive ? 40 : 80)) {
      const oldest = this.spotContextByTicker.keys().next().value;
      if (oldest === undefined) break;
      if (this.openPositions[oldest]) break;
      this.spotContextByTicker.delete(oldest);
      pruned++;
    }
    const maxTwapAgeMs = (aggressive ? 3 : 10) * 60_000;
    const maxTwapSamplesPerTicker = aggressive ? 60 : 120;
    for (const [tk, arr] of this.twapSamplesByTicker.entries()) {
      const lastTs = arr.length > 0 ? arr[arr.length - 1].tsMs : 0;
      if (!this.openPositions[tk] && (arr.length === 0 || nowMs - lastTs > maxTwapAgeMs)) {
        this.twapSamplesByTicker.delete(tk);
        pruned++;
      } else if (arr.length > maxTwapSamplesPerTicker) {
        const drop = arr.length - maxTwapSamplesPerTicker;
        arr.splice(0, drop);
        pruned += drop;
      }
    }
    while (this.twapSamplesByTicker.size > (aggressive ? 40 : 80)) {
      const oldest = this.twapSamplesByTicker.keys().next().value;
      if (oldest === undefined) break;
      if (this.openPositions[oldest]) break;
      this.twapSamplesByTicker.delete(oldest);
      pruned++;
    }
    while (this.marketTargetByTicker.size > (aggressive ? 40 : 80)) {
      const oldest = this.marketTargetByTicker.keys().next().value;
      if (oldest === undefined) break;
      if (this.openPositions[oldest]) break;
      this.marketTargetByTicker.delete(oldest);
      pruned++;
    }
    if (this.slCountedTickers.size > 160) {
      const excess = this.slCountedTickers.size - 160;
      let dropped = 0;
      for (const tk of Array.from(this.slCountedTickers)) {
        if (dropped >= excess) break;
        this.slCountedTickers.delete(tk);
        dropped++;
        pruned++;
      }
    }
    for (const [tk, ts] of this.weekendSlBreachedSinceMs.entries()) {
      if (nowMs - ts > 3600_000 && !this.openPositions[tk]) {
        this.weekendSlBreachedSinceMs.delete(tk);
        pruned++;
      }
    }
    for (const tk of Array.from(this.weekendBlockStates.keys())) {
      if (!this.openPositions[tk] && (aggressive || this.weekendBlockStates.size > 20)) {
        this.weekendBlockStates.delete(tk);
        pruned++;
      }
    }
    for (const tk of Array.from(this.weekendPendingPartialExit)) {
      if (!this.openPositions[tk]) {
        this.weekendPendingPartialExit.delete(tk);
        pruned++;
      }
    }
    for (const [rid, ts] of this.lastMlLateSampleByRoundMs.entries()) {
      if (nowMs - ts > 3600_000) {
        this.lastMlLateSampleByRoundMs.delete(rid);
        pruned++;
      }
    }
    for (const [tk, ts] of this.lastMlInvalidQuoteLogMs.entries()) {
      if (nowMs - ts > 3600_000) {
        this.lastMlInvalidQuoteLogMs.delete(tk);
        pruned++;
      }
    }
    for (const [tk, ts] of this.lastQdiRejectLogMs.entries()) {
      if (nowMs - ts > 3600_000) {
        this.lastQdiRejectLogMs.delete(tk);
        pruned++;
      }
    }
    for (const [tk, ts] of this.lastPostAntiSlipLogMs.entries()) {
      if (nowMs - ts > 3600_000) {
        this.lastPostAntiSlipLogMs.delete(tk);
        pruned++;
      }
    }
    if (this.lateMlSampleCountByRound.size > (aggressive ? 80 : 200)) {
      const target = aggressive ? 80 : 200;
      while (this.lateMlSampleCountByRound.size > target) {
        const oldest = this.lateMlSampleCountByRound.keys().next().value;
        if (oldest === undefined) break;
        this.lateMlSampleCountByRound.delete(oldest);
        pruned++;
      }
    }
    const mlAnalysisCap = aggressive ? 20 : 60;
    if (this.lastMlAnalysisByTicker.size > mlAnalysisCap) {
      let toDrop = this.lastMlAnalysisByTicker.size - mlAnalysisCap;
      for (const k of this.lastMlAnalysisByTicker.keys()) {
        if (toDrop-- <= 0) break;
        this.lastMlAnalysisByTicker.delete(k);
        pruned++;
      }
    }
    if (aggressive) {
      for (const [k, v] of this.lastMlAnalysisByTicker.entries()) {
        if (!this.openPositions[k] && nowMs - v.capturedAtMs > 10 * 60_000) {
          this.lastMlAnalysisByTicker.delete(k);
          pruned++;
        }
      }
    }
    if (this.sprint2CalibrationCache && (aggressive || nowMs - this.sprint2CalibrationCache.tsMs > 60_000)) {
      this.sprint2CalibrationCache = null;
      pruned++;
    }
    if (this.plattCalibrationCache && (aggressive || nowMs - this.plattCalibrationCache.tsMs > 60_000)) {
      this.plattCalibrationCache = null;
      pruned++;
    }
    if (this.recentGlobalSlTimestamps.length > 0) {
      const before = this.recentGlobalSlTimestamps.length;
      this.recentGlobalSlTimestamps = this.recentGlobalSlTimestamps.filter((ts) => nowSec - ts < 3600);
      pruned += Math.max(0, before - this.recentGlobalSlTimestamps.length);
    }
    const maxActiveMarketAgeMs = (aggressive ? 10 : 30) * 60_000;
    for (const [ser, entry] of this.activeMarketsBySeries.entries()) {
      if (nowMs - entry.ts > maxActiveMarketAgeMs || (entry.closeMs > 0 && nowMs - entry.closeMs > 10 * 60_000)) {
        this.activeMarketsBySeries.delete(ser);
        pruned++;
      }
    }
    while (this.activeMarketsBySeries.size > (aggressive ? 24 : 48)) {
      const oldest = this.activeMarketsBySeries.keys().next().value;
      if (oldest === undefined) break;
      this.activeMarketsBySeries.delete(oldest);
      pruned++;
    }
    while (this.spotContextBySeries.size > (aggressive ? 24 : 48)) {
      const oldest = this.spotContextBySeries.keys().next().value;
      if (oldest === undefined) break;
      this.spotContextBySeries.delete(oldest);
      pruned++;
    }
    const outcomeCap = aggressive ? 80 : 160;
    const outcomeKeys = Object.keys(this.lastRoundOutcomeByTicker);
    if (outcomeKeys.length > outcomeCap) {
      const drop = outcomeKeys.length - outcomeCap;
      for (let i = 0; i < drop; i++) {
        delete this.lastRoundOutcomeByTicker[outcomeKeys[i]];
        pruned++;
      }
    }
    const funnelSeriesKeys = Object.keys(this.automatonFunnel.by_series || {});
    if (funnelSeriesKeys.length > 32) {
      for (let i = 0; i < funnelSeriesKeys.length - 32; i++) {
        delete this.automatonFunnel.by_series[funnelSeriesKeys[i]];
        pruned++;
      }
    }
    const postSlipKeys = Object.keys(this.automatonFunnel.post_antislip_reasons || {});
    if (postSlipKeys.length > 32) {
      for (let i = 0; i < postSlipKeys.length - 32; i++) {
        delete this.automatonFunnel.post_antislip_reasons[postSlipKeys[i]];
        pruned++;
      }
    }
    if (aggressive) {
      pruned += this.markoutTracker.trimTo(120);
      if (this.lastAnalysis && Array.isArray((this.lastAnalysis as any).candles_tail) && (this.lastAnalysis as any).candles_tail.length > 30) {
        (this.lastAnalysis as any).candles_tail = (this.lastAnalysis as any).candles_tail.slice(-30);
        pruned++;
      }
    }
    pruned += this.panicFadeTracker.pruneStaleState(nowMs, aggressive ? 2 * 60_000 : 5 * 60_000);
    pruned += this.quantOfiTracker.pruneStaleState(nowMs, aggressive);
    pruned += this.quantShadowSim.pruneStaleState(nowMs, aggressive);
    if (this.client) {
      pruned += this.client.pruneInstanceCaches(nowMs, aggressive);
    }
    return pruned;
  }

  /**
   * Hot-reloads in-memory strategy/config caches immediately after saving Configuration
   * so strategy_mode, copilot_endgame_only, weekend_auto_schedule, and Sprint 2 flags
   * take effect on the very next tick without restarting the process.
   */
  reloadConfig(updatedCfg: BotConfig): void {
    this.lastAnalysis = null;
    this.lastAutoProfileDecision = null;
    this.activeMarketCache = null;
    this.activeMarketsBySeries.clear();
    this.lastMultiScan = [];
    this.lastMarketData = {};
    this.lastIdleSync = 0;
    this.sprint2CalibrationCache = null;
    this.plattCalibrationCache = null;
    this.lastBottleneckSummaryEs = "";
    this.resetBottleneckWindow(Date.now());
    if (updatedCfg?.mode) {
      this.openPositions = getOpenPositions(updatedCfg.mode, this.userId);
    }
    try {
      this.reconcileDailyLimits(updatedCfg);
    } catch {
      // Best-effort daily limit sync on hot-reload
    }
  }

  private getRuntimeConfig(): BotConfig {
    const cfg = getConfig(this.userId);
    if (!this.isAdminDemoShadow) return cfg;
    return createAdminDemoRuntimeConfig(cfg) || {
      ...cfg,
      mode: "demo",
      api_key_id: "",
      private_key_pem: "",
    };
  }

  private logBotEvent(level: "INFO" | "WARN" | "ERROR", msg: string): void {
    const mainCfg = getConfig(this.userId);
    if (
      shouldSuppressDemoLogInLive({
        isAdminDemoShadow: this.isAdminDemoShadow,
        mainBotMode: mainCfg.mode,
        silenceEnabled: Number(mainCfg.sprint2_silence_demo_503_in_live ?? 1) !== 0,
        level,
        msg,
      })
    ) {
      return;
    }
    const prefix = this.isAdminDemoShadow && !msg.includes("[DEMO]") ? "[DEMO] " : "";
    logEvent(level, `${prefix}${msg}`, this.userId);
  }

  setLifecycleCallback(callback: (() => void) | null): void {
    this.lifecycleCallback = callback;
  }

  private seedKnownTpOrdersFromOpenPositions(): void {
    const nowMs = Date.now();
    for (const [ticker, pos] of Object.entries(this.openPositions || {})) {
      if (pos?.tp_order_id) {
        this.registerKnownTpOrder({
          order_id: pos.tp_order_id,
          ticker,
          side: pos.side,
          entry_cents: Math.trunc(pos.entry_cents || 50),
          tp_price: Math.trunc(pos.tp_price || pos.entry_cents || 50),
          contracts: Math.max(1, Math.trunc(pos._tp_order_contracts || pos.contracts || 1)),
          placed_at_ms: nowMs,
          entry_is_maker: Boolean(pos.entry_is_maker),
          scale_out_50: Boolean(pos.scale_out_50),
        });
      }
    }
  }

  registerKnownTpOrder(rec: KnownTpOrderRecord): void {
    if (!rec?.order_id) return;
    const nowMs = Date.now();
    this.knownTpOrders.set(rec.order_id, {
      ...rec,
      placed_at_ms: rec.placed_at_ms || nowMs,
    });
    for (const [oid, entry] of this.knownTpOrders.entries()) {
      if (nowMs - entry.placed_at_ms > 30 * 60_000) {
        this.knownTpOrders.delete(oid);
      }
    }
  }

  getKnownTpOrder(orderId: string): KnownTpOrderRecord | undefined {
    return orderId ? this.knownTpOrders.get(orderId) : undefined;
  }

  markTickerOrderInFlight(ticker: string): void {
    if (ticker) {
      this.pendingBotOrderTickers.set(ticker, Date.now());
    }
  }

  clearTickerOrderInFlight(ticker: string): void {
    if (ticker) {
      this.pendingBotOrderTickers.delete(ticker);
    }
  }

  isTickerOrderInFlight(ticker: string, nowMs = Date.now()): boolean {
    if (!ticker) return false;
    const ts = this.pendingBotOrderTickers.get(ticker);
    if (ts === undefined) return false;
    if (nowMs - ts >= 40_000) {
      this.pendingBotOrderTickers.delete(ticker);
      return false;
    }
    return true;
  }

  recordIocNoFillAttempt(ticker: string, isEndgame: boolean, nowMs = Date.now()): { count: number; cooldownMs: number } {
    const key = String(ticker || "").toUpperCase();
    if (!key) return { count: 0, cooldownMs: 0 };
    const prev = this.iocNoFillState.get(key);
    const count = prev && nowMs - prev.updatedAtMs < 10 * 60_000 ? prev.count + 1 : 1;
    const cooldownMs = computeIocNoFillCooldownMs(count, isEndgame);
    this.iocNoFillState.set(key, {
      count,
      cooldownUntilMs: nowMs + cooldownMs,
      updatedAtMs: nowMs,
    });
    if (this.iocNoFillState.size > 120) {
      for (const [k, st] of this.iocNoFillState.entries()) {
        if (nowMs - st.updatedAtMs > 15 * 60_000) this.iocNoFillState.delete(k);
      }
    }
    return { count, cooldownMs };
  }

  getIocNoFillCooldownRemainingMs(ticker: string, nowMs = Date.now()): number {
    const key = String(ticker || "").toUpperCase();
    if (!key) return 0;
    const st = this.iocNoFillState.get(key);
    if (!st) return 0;
    if (nowMs >= st.cooldownUntilMs) {
      if (nowMs - st.updatedAtMs > 15 * 60_000) this.iocNoFillState.delete(key);
      return 0;
    }
    return st.cooldownUntilMs - nowMs;
  }

  clearIocNoFillState(ticker: string): void {
    const key = String(ticker || "").toUpperCase();
    if (key) this.iocNoFillState.delete(key);
  }

  hasInFlightOrders(nowMs = Date.now()): boolean {
    for (const [tk, ts] of this.pendingBotOrderTickers.entries()) {
      if (nowMs - ts >= 40_000) {
        this.pendingBotOrderTickers.delete(tk);
      } else {
        return true;
      }
    }
    return false;
  }

  getClient(cfg: BotConfig): KalshiClient {
    const keyHash = crypto
      .createHash("sha256")
      .update(String(cfg.private_key_pem || ""))
      .digest("hex");
    const sig = `${cfg.api_key_id}::${keyHash}::${cfg.mode}`;
    if (!this.client || this.clientSig !== sig) {
      if (this.client) {
        this.client.close().catch(() => {});
      }
      this.client = new KalshiClient(cfg.api_key_id, cfg.private_key_pem, cfg.mode);
      this.client.warmup();
      this.clientSig = sig;
      this.activeMarketCache = null;
      this.activeMarketsBySeries.clear();
      this.marketFetchInFlight.clear();
      this.lastBalanceTs = 0;
    }
    return this.client;
  }

  private wakeLoopNow(): void {
    const nowMs = Date.now();
    const hasOpenPos = Object.keys(this.openPositions).length > 0;
    if (!hasOpenPos && nowMs - this.lastIdleWakeMs < 750) {
      return;
    }
    if (!hasOpenPos) {
      this.lastIdleWakeMs = nowMs;
    }
    this.lastKalshiImportSync = 0;
    this.lastFastPosSync = 0;
    this.lastBotPosPollMs = 0;
    this.lastBalanceTs = 0;
    if (this.loopTimer && this.loopWakeResolver) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
      const wake = this.loopWakeResolver;
      this.loopWakeResolver = null;
      wake();
    }
  }

  recordSmartMakerUnfilledCooldown(ticker: string, nowMs = Date.now(), cooldownMs = SMART_MAKER_UNFILLED_COOLDOWN_MS): void {
    const tk = String(ticker || "").trim();
    if (!tk) return;
    this.smartMakerUnfilledCooldownUntil.set(tk, nowMs + Math.max(1_000, cooldownMs));
    if (this.smartMakerUnfilledCooldownUntil.size > 120) {
      for (const [key, until] of this.smartMakerUnfilledCooldownUntil.entries()) {
        if (until <= nowMs) this.smartMakerUnfilledCooldownUntil.delete(key);
      }
    }
  }

  getSmartMakerCooldownRemainingMs(ticker: string, nowMs = Date.now()): number {
    const tk = String(ticker || "").trim();
    if (!tk) return 0;
    const until = this.smartMakerUnfilledCooldownUntil.get(tk) || 0;
    if (until <= nowMs) {
      if (until > 0) this.smartMakerUnfilledCooldownUntil.delete(tk);
      return 0;
    }
    return until - nowMs;
  }

  private triggerWsFillSync(): void {
    // If the bot itself is mid-entry or mid-exit, defer the WS fill wake by 250ms so
    // openPositions / recentlyExitedTickers finishes updating before syncExternalPositions runs.
    if (this.pendingBotOrderTickers.size > 0) {
      if (!this.wsDeferredSyncTimer) {
        this.wsDeferredSyncTimer = setTimeout(() => {
          this.wsDeferredSyncTimer = null;
          if (this.running) this.wakeLoopNow();
        }, 250);
      }
      return;
    }
    this.wakeLoopNow();
  }

  private lastWsBookWakeMs = 0;

  private triggerWsBookWake(): void {
    if (!this.running || this.pendingBotOrderTickers.size > 0) return;
    const now = Date.now();
    // Throttle event-driven WS L2 wakeups to <= 5x/sec (200ms) so live book ticks wake 0.5s scan immediately without CPU spin
    if (now - this.lastWsBookWakeMs < 200) return;
    this.lastWsBookWakeMs = now;
    if (this.loopTimer && this.loopWakeResolver) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
      const wake = this.loopWakeResolver;
      this.loopWakeResolver = null;
      wake();
    }
  }

  recordTickerQuote(
    ticker: string,
    yesBid: number | null,
    noBid: number | null,
    yesAsk: number | null = null,
    noAsk: number | null = null
  ): void {
    if (!ticker) return;
    const nowMs = Date.now();
    const prev = this.quotesByTicker[ticker];
    const nextQuote = {
      yes_bid: yesBid ?? prev?.yes_bid ?? null,
      no_bid: noBid ?? prev?.no_bid ?? null,
      yes_ask: yesAsk ?? (noBid !== null ? 100 - noBid : prev?.yes_ask ?? null),
      no_ask: noAsk ?? (yesBid !== null ? 100 - yesBid : prev?.no_ask ?? null),
      updated_ms: nowMs,
    };
    this.quotesByTicker[ticker] = nextQuote;
    const midYes =
      nextQuote.yes_bid != null && nextQuote.yes_ask != null
        ? (nextQuote.yes_bid + nextQuote.yes_ask) / 2
        : nextQuote.yes_bid;
    const midNo =
      nextQuote.no_bid != null && nextQuote.no_ask != null
        ? (nextQuote.no_bid + nextQuote.no_ask) / 2
        : nextQuote.no_bid;
    if (midYes != null && midYes > 0) {
      this.markoutTracker.onQuoteTick(ticker, "yes", midYes, nowMs);
    }
    if (midNo != null && midNo > 0) {
      this.markoutTracker.onQuoteTick(ticker, "no", midNo, nowMs);
    }
    try {
      const cfg = this.getRuntimeConfig();
      const series = seriesFromMarketTicker(ticker) || cfg.series_ticker || "KXBTC15M";
      const spotCtx = this.spotContextByTicker.get(ticker) || this.spotContextBySeries.get(series);
      const closeIso =
        this.lastMarketData?.ticker === ticker
          ? (this.lastMarketData as { close_time?: string | null }).close_time || null
          : this.activeMarketCache?.market?.ticker === ticker
          ? String(this.activeMarketCache.market.close_time || this.activeMarketCache.market.expiration_time || "") || null
          : null;
      const closeMs = closeIso ? Date.parse(closeIso) : NaN;
      const timeRemSec = Number.isFinite(closeMs) ? Math.max(0, (closeMs - nowMs) / 1000) : null;
      const res = this.panicFadeTracker.onTick(
        {
          ticker,
          seriesTicker: series,
          tsMs: nowMs,
          yesBid: nextQuote.yes_bid,
          yesAsk: nextQuote.yes_ask,
          noBid: nextQuote.no_bid,
          noAsk: nextQuote.no_ask,
          timeRemainingSec: timeRemSec,
          spotPrice: spotCtx?.spotPrice ?? null,
          targetPrice: spotCtx?.targetPrice ?? null,
          yesIsAbove: spotCtx?.yesIsAbove ?? undefined,
        },
        {
          enabled: Number(cfg.panic_fade_shadow_enabled ?? 1) !== 0,
          panic_threshold_cents: Number(cfg.panic_threshold_cents ?? 4),
          panic_window_sec: Number(cfg.panic_window_sec ?? 30),
          panic_min_time_remaining_sec: Number(cfg.panic_min_time_remaining_sec ?? 180),
          cooldown_markets_after_loss: Number(cfg.cooldown_markets_after_loss ?? 3),
          timeout_sec: Math.max(5, Math.min(60, Math.round(Number(cfg.maker_timeout_sec ?? 20)))),
        }
      );
      if (res.updated && (res.createdSignal || nowMs - this.panicFadePersistLastMs >= 30_000)) {
        this.panicFadePersistLastMs = nowMs;
        savePanicFadeShadowSignals(this.userId, this.panicFadeTracker.getSignalsReadonly());
      }

      // V2.186.0 Quantitative Microstructure Shadow Lab (CKS OFI + VPIN + Bounded Binary A-S Maker)
      // Strictly Shadow-only behind OFF-by-default flags: NEVER places live orders or relaxes 42c/50c floors.
      const shadowOfiOn = Number(cfg.shadow_ofi_vpin_enabled ?? 0) === 1;
      const shadowAsOn = Number(cfg.shadow_as_binary_maker_enabled ?? 0) === 1;
      if (shadowOfiOn || shadowAsOn) {
        const vpinThresh = Number(cfg.shadow_vpin_toxic_threshold ?? 0.65);
        const queuePen = Math.max(0, Math.min(3, Math.trunc(Number(cfg.shadow_maker_queue_penetration_cents ?? 1))));
        const yBid = Number(nextQuote.yes_bid ?? 0);
        const yAsk = Number(nextQuote.yes_ask ?? 0);
        const nBid = Number(nextQuote.no_bid ?? 0);
        const nAsk = Number(nextQuote.no_ask ?? 0);
        const ofiSnap =
          yBid > 0 && yAsk > yBid
            ? this.quantOfiTracker.recordQuote(
                {
                  ticker,
                  tsMs: nowMs,
                  yesBidCents: yBid,
                  yesBidSize: Math.max(1, Number((nextQuote as any).yes_bid_size ?? 25)),
                  yesAskCents: yAsk,
                  yesAskSize: Math.max(1, Number((nextQuote as any).yes_ask_size ?? 25)),
                },
                { vpinToxicThreshold: vpinThresh }
              )
            : null;

        if (shadowAsOn && yBid > 0 && yAsk > 0 && nBid > 0 && nAsk > 0) {
          this.quantShadowSim.onMarketTick({
            ticker,
            yesBidCents: yBid,
            yesAskCents: yAsk,
            noBidCents: nBid,
            noAskCents: nAsk,
            nowMs,
            ofiSnapshot: ofiSnap,
            vpinCancelThreshold: vpinThresh,
          });
          const lastAn = this.lastMlAnalysisByTicker.get(ticker);
          if (lastAn && timeRemSec !== null && timeRemSec >= 120 && timeRemSec <= 860) {
            const pYes = Number(lastAn.analysis?.prob_models?.ensemble ?? NaN);
            if (Number.isFinite(pYes) && pYes > 0.05 && pYes < 0.95) {
              const candSide: "yes" | "no" = pYes >= 0.5 ? "yes" : "no";
              const sideProb = candSide === "yes" ? pYes : 1 - pYes;
              const sideBid = candSide === "yes" ? yBid : nBid;
              const sideAsk = candSide === "yes" ? yAsk : nAsk;
              const plan = computeBoundedBinaryAsQuote({
                side: candSide,
                fairSideProb: sideProb,
                bidCents: sideBid,
                askCents: sideAsk,
                secondsLeft: timeRemSec,
                contracts: Math.max(1, Math.trunc(Number(cfg.contracts_per_trade ?? 3))),
                ofiSnapshot: ofiSnap,
                vpinBlockThreshold: vpinThresh,
                makerMinCents: Math.max(42, Number(cfg.price_floor_maker_cents ?? 42)),
                maxCoreCents: Math.min(66, Math.max(42, Number(cfg.max_price_cents ?? 66))),
                minEdgeMakerCents: Math.max(7, Number(cfg.edge_min_maker_cents ?? 7)),
              });
              if (plan.shouldQuote) {
                this.quantShadowSim.submitShadowQuote({
                  ticker,
                  seriesTicker: series,
                  side: candSide,
                  limitCents: plan.quotePriceCents,
                  contracts: Math.max(1, Math.trunc(Number(cfg.contracts_per_trade ?? 3))),
                  fairSideProb: sideProb,
                  estEdgeCents: plan.netEdgeCents,
                  nowMs,
                  queuePenetrationCents: queuePen,
                });
              }
            }
          }
        }
      }
    } catch {
      // Shadow evaluator must never interrupt live quote processing
    }
  }

  markTickerRecentlyExited(ticker: string): void {
    if (ticker) {
      this.recentlyExitedTickers.set(ticker, Date.now());
      this.recentlyOpenedTickers.delete(ticker);
    }
  }

  clearTickerRecentlyExited(ticker: string): void {
    if (ticker) {
      this.recentlyExitedTickers.delete(ticker);
    }
  }

  markTickerRecentlyOpened(ticker: string): void {
    if (ticker) {
      this.recentlyOpenedTickers.set(ticker, Date.now());
    }
  }

  private async tryReconcileFilledTpOrder(
    client: KalshiClient,
    cfg: BotConfig,
    ticker: string,
    pos: OpenPosition,
    tpOid: string
  ): Promise<{ filled: number; exitCents: number; pnlUsd: number } | null> {
    if (!tpOid) return null;
    const side: "yes" | "no" = pos.side === "no" ? "no" : "yes";
    const entry = Math.trunc(pos.entry_cents || 50);
    const tpFallback = Math.trunc(pos.tp_price || entry);
    let filledM = 0;
    let exitCents = tpFallback;

    try {
      const odI = await client.getOrder(tpOid, ticker);
      const rfI = odI?.fill_count_fp ?? odI?.fill_count ?? odI?.filled_count ?? 0;
      const parsedFilled = roundKalshiFillCount(rfI);
      if (parsedFilled > 0) {
        filledM = parsedFilled;
        exitCents = parseFillPriceCents(odI?.average_fill_price, side, tpFallback);
      }
    } catch {}

    // Fallback: Kalshi V2 Events shard/archive sometimes returns empty/404 on getOrder immediately
    // after a resting TP Maker fills; query recent fills for THIS ticker and normalize unified-book YES/NO price.
    if (filledM <= 0) {
      try {
        const recentFills = await client.getFills(50, ticker);
        let cntSum = 0;
        let weightedExitSum = 0;
        for (const fl of recentFills || []) {
          if (String(fl?.order_id || "").trim() !== tpOid) continue;
          const rawCnt = fl.count_fp != null && Number(fl.count_fp) > 0 ? Number(fl.count_fp) : Number(fl.count ?? 1);
          const c = Math.max(1, Math.round(Number.isFinite(rawCnt) ? rawCnt : 1));
          const px = extractFillPricesCents(fl);
          const sidePx = side === "yes" ? px.yesPriceCents : px.noPriceCents;
          cntSum += c;
          weightedExitSum += c * sidePx;
        }
        if (cntSum > 0) {
          filledM = cntSum;
          exitCents = Math.max(1, Math.min(99, Math.round(weightedExitSum / cntSum)));
        }
      } catch {}
    }

    if (filledM <= 0) return null;

    const diffM = exitCents - entry;
    const { feesUsd: feesM, netUsd: pnlM } = calcNetClosePnlUsd(entry, exitCents, filledM, true, Boolean(pos.entry_is_maker));
    const payM = Number(((exitCents * filledM) / 100).toFixed(2));

    if (!hasTradeRefRecorded(cfg.mode, tpOid, this.userId)) {
      recordTrade({
        mode: cfg.mode,
        ticker,
        side: `${side} (TP)`,
        contracts: filledM,
        price_cents: exitCents,
        cost_usd: 0.0,
        client_order_id: tpOid,
        order_id: tpOid,
        reason: `TAKE PROFIT MAKER ${diffM >= 0 ? "+" : ""}${diffM}¢ | Entrada ${entry}¢ -> Salida ${exitCents}¢ | Cobro $${payM.toFixed(2)} | Fees ~$${feesM.toFixed(2)} | PnL neto ${pnlM >= 0 ? "+" : ""}${pnlM.toFixed(2)} USD`,
        pnl_usd: pnlM,
        user_id: this.userId,
      });
      if (!this.isAdminDemoShadow && Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0) {
        recordActualExitForHoldToSettlementShadow(this.userId, {
          mode: cfg.mode,
          ticker,
          side,
          exitType: "TP",
          exitPriceCents: exitCents,
          closedContracts: filledM,
          pnlUsd: pnlM,
          feesUsd: feesM,
        });
      }
      this.recordSeriesOutcome(ticker, "WIN_OR_PROTECTED");
      logEvent(
        "TRADE",
        `TAKE PROFIT MAKER ${diffM >= 0 ? "+" : ""}${diffM}¢ en ${ticker} (${filledM}x ${side.toUpperCase()} vendido @ ${exitCents}¢ | PnL neto ${pnlM >= 0 ? "+" : ""}${pnlM.toFixed(2)} USD)`,
        this.userId
      );
    }

    // Protect against sub-30ms race (#2821/#2841) where `syncExternalPositions` already decremented `pos.contracts`
    // from `22 -> 11` milliseconds before `tryReconcileFilledTpOrder` sees `filledM = 11` on a `scale_out_50` position!
    const wasScaleOut50 = Boolean(pos.scale_out_50);
    const initialScaleOutTotal = Math.max(
      Math.trunc(pos.contracts || 0),
      Math.trunc(pos._scale_out_initial_contracts || 0)
    );
    const isPartialScaleOutFill = wasScaleOut50 && initialScaleOutTotal > filledM;

    if (!isPartialScaleOutFill && filledM >= Math.trunc(pos.contracts || filledM)) {
      this.markTickerRecentlyExited(ticker);
      delete this.openPositions[ticker];
      deletePosition(cfg.mode, ticker, this.userId);
    } else {
      const curContracts = Math.trunc(pos.contracts || 0);
      // If `syncExternalPositions` already lowered `pos.contracts` to the post-TP1 remainder (e.g. `11`), keep `curContracts` instead of subtracting twice!
      const rem = isPartialScaleOutFill
        ? curContracts > 0 && curContracts <= initialScaleOutTotal - filledM
          ? curContracts
          : Math.max(1, initialScaleOutTotal - filledM)
        : Math.max(1, curContracts - filledM);
      const activateRunner = wasScaleOut50 || Boolean(pos.runner_100c);
      pos.contracts = rem;
      pos._last_bot_exit_ms = Date.now();
      delete pos.tp_order_id;
      delete pos.tp_price;
      delete pos._tp_order_contracts;
      delete pos._scale_out_initial_contracts;
      pos._tp_recorded_fills = 0;
      if (activateRunner) {
        pos.runner_100c = true;
        pos.scale_out_50 = false;
        pos.be_armed = true;
        pos.trail_armed = false;
        pos.tp_cents = 0;
        logEvent(
          "TRADE",
          `🏃 Toma Escalonada 50% completada en ${ticker}: ${rem}x ${side.toUpperCase()} pasan a RUNNER GRATIS -> 100¢ (Break-Even activo).`,
          this.userId
        );
      }
      savePosition(cfg.mode, ticker, side, entry, rem, {
        user_id: this.userId,
        tp_order_id: "",
        tp_price: 0,
        tp_cents: pos.tp_cents,
        sl_cents: pos.sl_cents,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
        runner_100c: Boolean(pos.runner_100c),
        scale_out_50: Boolean(pos.scale_out_50),
      });
    }
    this.lastCloseTs[ticker] = Date.now() / 1000;
    return { filled: filledM, exitCents, pnlUsd: pnlM };
  }

  getCachedActiveMarketEntry(series: string): { ts: number; market: any; closeMs: number } | null {
    const sUp = String(series || "").trim().toUpperCase();
    return sUp ? (this.activeMarketsBySeries.get(sUp) || null) : null;
  }

  async getActiveMarketFast(client: KalshiClient, series: string, force = false): Promise<any | null> {
    const sUp = String(series || "KXBTC15M").trim().toUpperCase();
    const nowMs = Date.now();
    // Deterministic per-series jitter (25s..39s) so 30 simultaneous 15m series never expire cache in lockstep
    let hash = 0;
    for (let i = 0; i < sUp.length; i++) {
      hash = (hash * 31 + sUp.charCodeAt(i)) >>> 0;
    }
    const activeTtlMs = 25_000 + (hash % 15) * 1000;

    const cachedEntry = this.activeMarketsBySeries.get(sUp);
    if (!force && cachedEntry) {
      // Negative cache for closed/out-of-hours markets (45s TTL) so closed markets cost ~0 Kalshi HTTP calls
      if (cachedEntry.market === null && nowMs - cachedEntry.ts < 45_000) {
        return null;
      }
      // Active 15m round market ticker stays constant until close; hold cache down to 2s before close
      // (prevents 30-series HTTP 429 burst at :59:45..:00:00 while still flipping promptly at rollover).
      // If Kalshi hasn't published floor_strike yet ("Target price: TBD" in the first ~1s after rollover),
      // use a short 1.5s TTL so we lock onto the official Kalshi target immediately instead of caching TBD for 35s.
      const hasStrike = cachedEntry.market !== null && extractTargetPrice(cachedEntry.market) !== null;
      const effectiveTtlMs = hasStrike ? activeTtlMs : 1_500;
      if (cachedEntry.market !== null && nowMs - cachedEntry.ts < effectiveTtlMs && cachedEntry.closeMs > nowMs + 2_000) {
        return cachedEntry.market;
      }
    }

    const existing = this.marketFetchInFlight.get(sUp);
    if (existing) {
      return existing;
    }

    const fetchPromise = (async (): Promise<any | null> => {
      try {
        const markets = await client.getOpenMarkets(sUp);
        const fetchNowMs =
          typeof (client as any).getSyncedNowMs === "function" ? (client as any).getSyncedNowMs() : Date.now();
        const cands: Array<[number, any]> = [];
        for (const m of markets || []) {
          const cMs = parseIsoMs(m.close_time || m.expiration_time);
          if (cMs && cMs > fetchNowMs) cands.push([cMs, m]);
        }
        if (!cands.length) {
          this.activeMarketsBySeries.set(sUp, { ts: fetchNowMs, market: null, closeMs: 0 });
          if (this.activeMarketCache?.series === sUp) this.activeMarketCache = null;
          return null;
        }
        cands.sort((a, b) => a[0] - b[0]);
        const [closeMs, market] = cands[0];
        this.activeMarketsBySeries.set(sUp, { ts: fetchNowMs, market, closeMs });
        if (!this.activeMarketCache || this.activeMarketCache.series === sUp) {
          this.activeMarketCache = { series: sUp, ts: fetchNowMs, market, closeMs };
        }
        return market;
      } catch (err) {
        // On transient rate-limit / network error, gracefully fall back to still-valid cached round
        const fallbackNowMs =
          typeof (client as any).getSyncedNowMs === "function" ? (client as any).getSyncedNowMs() : Date.now();
        if (cachedEntry?.market && cachedEntry.closeMs > fallbackNowMs) {
          return cachedEntry.market;
        }
        throw err;
      } finally {
        this.marketFetchInFlight.delete(sUp);
      }
    })();

    this.marketFetchInFlight.set(sUp, fetchPromise);
    return fetchPromise;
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
    const cfg = this.getRuntimeConfig();
    const client = this.getClient(cfg);
    let pos = this.openPositions[ticker];
    if (!pos) {
      await this.syncExternalPositions(client, cfg, undefined, true).catch(() => {});
      pos = this.openPositions[ticker];
    }
    if (!pos) {
      return { ok: false, error: `No hay posición abierta en ${ticker} (puede haberse cerrado o liquidado).` };
    }
    const tpPx = Math.max(2, Math.min(99, Math.trunc(Number(tpPriceCents))));
    if (!Number.isFinite(tpPx) || tpPx < 2 || tpPx > 99) {
      return { ok: false, error: "Precio TP inválido (2 a 99¢)." };
    }

    // For manual/fractional positions, verify exact contracts on Kalshi so rounded-up counts (e.g. 10.12 -> 11) never over-sell!
    if (pos.external && pos._exact_contracts === undefined) {
      const liveExact = await client.getExactPositionCount(ticker);
      if (liveExact === 0) {
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
        return { ok: false, error: `La posición en ${ticker} ya se cerró o liquidó en Kalshi.` };
      }
      if (liveExact !== null && liveExact > 0) {
        pos._exact_contracts = liveExact;
      }
    }

    const exactContracts =
      pos._exact_contracts !== undefined && Number.isFinite(pos._exact_contracts) && pos._exact_contracts >= 0.01
        ? Number(pos._exact_contracts.toFixed(2))
        : undefined;
    const desiredContracts =
      exactContracts !== undefined && exactContracts >= 1
        ? Math.max(1, Math.floor(exactContracts + 1e-6))
        : Math.max(1, Math.trunc(pos.contracts || 1));

    if (pos.tp_order_id && pos.tp_price === tpPx && pos._tp_order_contracts === desiredContracts) {
      return {
        ok: true,
        ticker,
        tp_price: tpPx,
        tp_order_id: pos.tp_order_id,
        amended: false,
        replaced: false,
        noop: true,
        latency_ms: 0,
      };
    }

    const t0 = Date.now();
    try {
      let newOrderId = pos.tp_order_id || "";
      let amended = false;
      let replaced = false;
      let immediateFilled = 0;
      let immediateAvgPx = tpPx;

      const placeFreshTp = async (exactFp?: number) => {
        const res = await client.placeRestingSellOrder(ticker, pos!.side, desiredContracts, tpPx, exactFp);
        newOrderId = res.order_id;
        immediateFilled = res.filled || 0;
        if (res.avg_price_cents) immediateAvgPx = res.avg_price_cents;
      };

      try {
        if (pos.tp_order_id && (!exactContracts || exactContracts % 1 === 0)) {
          const res = await client.amendOrder(pos.tp_order_id, {
            ticker,
            side: pos.side,
            action: "sell",
            priceCents: tpPx,
            remainingCount: desiredContracts,
            fallbackCancelReplace: true,
          });
          newOrderId = res.order_id || pos.tp_order_id;
          amended = Boolean(res.amended);
          replaced = Boolean(res.replaced);
        } else {
          if (pos.tp_order_id) {
            await client.cancelOrder(pos.tp_order_id, { marketTicker: ticker }).catch(() => {});
            replaced = true;
          }
          await placeFreshTp(exactContracts);
        }
      } catch (firstErr: any) {
        // Only cancel the TP order owned by this position; never clear unrelated user orders.
        const trackedTpOrderId = String(pos.tp_order_id || "").trim();
        if (!trackedTpOrderId) throw firstErr;
        const cancelRes = await client.cancelOrderFast(trackedTpOrderId, { marketTicker: ticker });
        if (!cancelRes.ok) throw firstErr;
        const liveExact = await client.getExactPositionCount(ticker);
        if (liveExact === 0) {
          delete this.openPositions[ticker];
          deletePosition(cfg.mode, ticker, this.userId);
          return {
            ok: false,
            error: `La posición en ${ticker} ya se ejecutó o liquidó en Kalshi.`,
            latency_ms: Date.now() - t0,
          };
        }
        const retryExact = liveExact !== null && liveExact > 0 ? liveExact : exactContracts;
        if (retryExact !== undefined) pos._exact_contracts = retryExact;
        replaced = Boolean(pos.tp_order_id);
        amended = false;
        delete pos.tp_order_id;
        await placeFreshTp(retryExact);
      }

      const latencyMs = Date.now() - t0;
      if (immediateFilled >= desiredContracts) {
        const entry = Math.trunc(pos.entry_cents || immediateAvgPx);
        const { feesUsd, netUsd } = calcNetClosePnlUsd(entry, immediateAvgPx, immediateFilled, false, false);
        this.markTickerRecentlyExited(ticker);
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
        recordTrade({
          mode: cfg.mode,
          ticker,
          side: `${pos.side} (TP)`,
          contracts: immediateFilled,
          price_cents: immediateAvgPx,
          cost_usd: 0,
          client_order_id: newOrderId || "",
          order_id: newOrderId || "",
          reason: `TAKE PROFIT INMEDIATO ${immediateAvgPx - entry >= 0 ? "+" : ""}${immediateAvgPx - entry}¢ | Entrada ${entry}¢ -> Salida ${immediateAvgPx}¢ | Fees ~$${feesUsd.toFixed(2)} | PnL neto ${netUsd >= 0 ? "+" : ""}${netUsd.toFixed(2)} USD`,
          pnl_usd: netUsd,
          user_id: this.userId,
        });
        logEvent("TRADE", `TP ejecutado de inmediato en ${ticker}: ${immediateFilled}x ${pos.side.toUpperCase()} @ ${immediateAvgPx}¢ | PnL neto ${netUsd >= 0 ? "+" : ""}${netUsd.toFixed(2)} USD (${latencyMs}ms)`, this.userId);
        return {
          ok: true,
          ticker,
          tp_price: immediateAvgPx,
          tp_order_id: newOrderId || "executed",
          amended: false,
          replaced: false,
          executed_immediately: true,
          latency_ms: latencyMs,
        };
      }

      if (!newOrderId) {
        return { ok: false, error: "Kalshi no devolvió ID de orden TP.", latency_ms: latencyMs };
      }
      pos.tp_order_id = newOrderId;
      pos.tp_price = tpPx;
      pos._tp_order_contracts = desiredContracts;
      this.registerKnownTpOrder({
        order_id: newOrderId,
        ticker,
        side: pos.side,
        entry_cents: Math.trunc(pos.entry_cents || 50),
        tp_price: tpPx,
        contracts: desiredContracts,
        placed_at_ms: Date.now(),
        entry_is_maker: Boolean(pos.entry_is_maker),
        scale_out_50: Boolean(pos.scale_out_50),
      });
      savePosition(cfg.mode, ticker, pos.side, pos.entry_cents, pos.contracts, {
        user_id: this.userId,
        tp_order_id: newOrderId,
        tp_price: tpPx,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
      });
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
      const cleanErr = formatKalshiErrorMessage(e);
      logEvent("WARN", `Error actualizando TP en ${ticker} @ ${tpPx}¢: ${cleanErr}`, this.userId);
      return { ok: false, error: cleanErr, latency_ms: Date.now() - t0 };
    }
  }

  start(persist = true, startLogMsg?: string): void {
    if (this.running) {
      if (persist) {
        saveConfig({ auto_running: 1, stopped_by_user: 0 }, this.userId);
      }
      return;
    }
    const cfg = this.getRuntimeConfig();
    this.openPositions = getOpenPositions(cfg.mode, this.userId);
    this.seedKnownTpOrdersFromOpenPositions();
    this.hydrateRiskState(cfg.mode);
    this.running = true;
    this.pauseReason = "";
    this.schedulePaused = false;
    if (persist) {
      saveConfig({ auto_running: 1, stopped_by_user: 0 }, this.userId);
    }
    this.logBotEvent(
      "INFO",
      startLogMsg || `Bot INICIADO. Posiciones recuperadas: ${Object.keys(this.openPositions).length}.`
    );
    const token = ++this.runToken;
    this.runLoop(token).catch((error: unknown) => {
      if (!this.running || token !== this.runToken) return;
      const message = error instanceof Error ? error.message : String(error);
      logEvent("ERROR", `El ciclo del bot terminó inesperadamente: ${message}`, this.userId);
      this.stop("Bot detenido por un error inesperado del ciclo.", true);
    });
    if (!this.isAdminDemoShadow) this.lifecycleCallback?.();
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
    if (this.wsDeferredSyncTimer) {
      clearTimeout(this.wsDeferredSyncTimer);
      this.wsDeferredSyncTimer = null;
    }
    this.loopWakeResolver = null;
    if (this.client) {
      this.client.close().catch(() => {});
    }
    this.wsConnected = false;
    this.pauseReason = "";
    this.schedulePaused = false;
    this.lastAnalysis = null;
    this.lastAnalysisUpdatedAtMs = 0;
    this.logBotEvent("WARN", reason);
    if (!this.isAdminDemoShadow) this.lifecycleCallback?.();
  }

  pruneExpiredSeriesSlPauses(nowTs = Date.now() / 1000, logResumes = true): string[] {
    const resumed: string[] = [];
    for (const [series, untilTs] of this.seriesSlPauseUntil.entries()) {
      if (nowTs >= untilTs) {
        this.seriesSlPauseUntil.delete(series);
        resumed.push(series);
        if (logResumes) {
          const sInfo = getKalshi15mSeriesInfo(series);
          this.logBotEvent(
            "INFO",
            `▶️ Pausa SL (15m) finalizada en ${series} (${sInfo.shortLabel}): reanudando entradas automáticamente.`
          );
        }
      }
    }
    return resumed;
  }

  getSeriesSlPauseRemainingSec(tickerOrSeries: string, nowTs = Date.now() / 1000): number {
    const series = seriesFromMarketTicker(tickerOrSeries);
    if (!series) return 0;
    const untilTs = this.seriesSlPauseUntil.get(series) || 0;
    if (untilTs <= nowTs) return 0;
    return Math.max(1, Math.ceil(untilTs - nowTs));
  }

  isSeriesSlPaused(tickerOrSeries: string, nowTs = Date.now() / 1000): boolean {
    return this.getSeriesSlPauseRemainingSec(tickerOrSeries, nowTs) > 0;
  }

  getSeriesSlStreak(tickerOrSeries: string): number {
    const series = seriesFromMarketTicker(tickerOrSeries);
    if (!series) return 0;
    return this.seriesSlStreak.get(series) || 0;
  }

  getPausedSeriesList(nowTs = Date.now() / 1000): PausedSeriesInfo[] {
    const out: PausedSeriesInfo[] = [];
    for (const [series, untilTs] of this.seriesSlPauseUntil.entries()) {
      if (untilTs <= nowTs) continue;
      const sInfo = getKalshi15mSeriesInfo(series);
      out.push({
        series,
        asset: sInfo.shortLabel,
        label: sInfo.label,
        remaining_s: Math.max(1, Math.ceil(untilTs - nowTs)),
        until_ts: Math.round(untilTs),
        sl_streak: this.seriesSlStreak.get(series) || 0,
      });
    }
    out.sort((a, b) => a.remaining_s - b.remaining_s || a.series.localeCompare(b.series));
    return out;
  }

  getLiveMultiScan(nowTs = Date.now() / 1000): MultiScanItem[] {
    return (this.lastMultiScan || []).map((item) => {
      const remS = this.getSeriesSlPauseRemainingSec(item.series, nowTs);
      const paused = remS > 0;
      return {
        ...item,
        decision: paused || item.live_paper_blocked ? "wait" : item.decision,
        sl_paused: paused,
        sl_pause_remaining_s: remS,
        sl_streak: this.getSeriesSlStreak(item.series),
      };
    });
  }

  resetBottleneckWindow(nowMs = Date.now()): void {
    this.bottleneckWindowStartMs = nowMs;
    this.bottleneckScanTicks = 0;
    this.bottleneckEntriesInWindow = 0;
    this.bottleneckCounts.clear();
  }

  recordBottleneckReason(code: BottleneckReasonCode, weight = 1): void {
    const prev = this.bottleneckCounts.get(code) || 0;
    this.bottleneckCounts.set(code, prev + Math.max(1, Math.trunc(weight)));
  }

  getBottleneckTelemetry(nowMs = Date.now()): BottleneckTelemetrySnapshot {
    const elapsedMin = Math.max(0, (nowMs - this.bottleneckWindowStartMs) / 60_000);
    let total = 0;
    for (const c of this.bottleneckCounts.values()) total += c;
    const topReasons: BottleneckReasonStat[] = Array.from(this.bottleneckCounts.entries())
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([code, count]) => ({
        code,
        label_es: BOTTLENECK_LABELS_ES[code] || code,
        count,
        pct: total > 0 ? Math.round((count / total) * 100) : 0,
      }));
    const topSummary = topReasons
      .slice(0, 3)
      .map((r) => `${r.label_es} (${r.pct}%)`)
      .join(" · ");
    const summaryEs =
      this.bottleneckEntriesInWindow > 0
        ? `${this.bottleneckEntriesInWindow} entrada(s) en últimos ${elapsedMin.toFixed(1)}m${topSummary ? ` | Filtros: ${topSummary}` : ""}`
        : topSummary
        ? `0 entradas en ${elapsedMin.toFixed(1)}m (${this.bottleneckScanTicks} scans) — Top frenos: ${topSummary}`
        : this.lastBottleneckSummaryEs || `Esperando ciclos de escaneo (${elapsedMin.toFixed(1)}m)`;
    return {
      window_minutes: Number(elapsedMin.toFixed(1)),
      scans: this.bottleneckScanTicks,
      entries: this.bottleneckEntriesInWindow,
      total_rejections: total,
      top_reasons: topReasons,
      summary_es: summaryEs,
      updated_at: new Date(nowMs).toISOString(),
    };
  }

  recordBottleneckScanTick(entriesOpened = 0, nowMs = Date.now(), mode = "demo", strategyMode = ""): void {
    this.bottleneckScanTicks += 1;
    if (entriesOpened > 0) {
      this.bottleneckEntriesInWindow += entriesOpened;
    }
    const elapsedMs = nowMs - this.bottleneckWindowStartMs;
    if (elapsedMs >= 15 * 60_000) {
      const snap = this.getBottleneckTelemetry(nowMs);
      this.lastBottleneckSummaryEs = snap.summary_es;
      if (
        this.bottleneckEntriesInWindow === 0 &&
        this.bottleneckScanTicks >= 5 &&
        snap.top_reasons.length > 0 &&
        nowMs - this.lastBottleneckSummaryLogMs >= 14.5 * 60_000
      ) {
        this.lastBottleneckSummaryLogMs = nowMs;
        if (process.env.NODE_ENV !== "test") {
          const stratSuffix = strategyMode ? ` · ${strategyMode}` : "";
          const funnelLine =
            this.automatonFunnel.scans_total > 0 ? ` | ${formatFunnelSummaryEs(this.automatonFunnel)}` : "";
          this.logBotEvent(
            "INFO",
            `📊 [DIAGNÓSTICO 15M ${String(mode || "demo").toUpperCase()}${stratSuffix}] ${snap.summary_es}${funnelLine}`
          );
        }
      }
      this.resetBottleneckWindow(nowMs);
    }
  }

  getAutomatonFunnel(): AutomatonFunnelCounters {
    return {
      ...this.automatonFunnel,
      post_antislip_reasons: { ...(this.automatonFunnel.post_antislip_reasons || {}) },
      by_series: Object.fromEntries(
        Object.entries(this.automatonFunnel.by_series).map(([k, v]) => [
          k,
          { ...v, post_antislip_reasons: { ...(v.post_antislip_reasons || {}) } },
        ])
      ),
    };
  }

  recordSeriesOutcome(
    tickerOrSeries: string,
    outcome: "WIN_OR_PROTECTED" | "SL",
    nowTs = Date.now() / 1000
  ): { series: string; paused: boolean; streak: number; pauseUntil: number } {
    const cleanRaw = String(tickerOrSeries || "").trim().toUpperCase();
    const isFullRoundTicker = cleanRaw.includes("-");
    if (isFullRoundTicker) {
      this.lastRoundOutcomeByTicker[cleanRaw] = outcome === "SL" ? "SL" : "WIN";
      const keys = Object.keys(this.lastRoundOutcomeByTicker);
      if (keys.length > 240) {
        for (let i = 0; i < 60; i++) {
          delete this.lastRoundOutcomeByTicker[keys[i]];
        }
      }
    }
    const series = seriesFromMarketTicker(tickerOrSeries);
    if (!series) return { series: "", paused: false, streak: 0, pauseUntil: 0 };

    if (outcome === "WIN_OR_PROTECTED") {
      this.seriesSlStreak.delete(series);
      this.persistRiskState();
      const existingUntil = this.seriesSlPauseUntil.get(series) || 0;
      return {
        series,
        paused: existingUntil > nowTs,
        streak: 0,
        pauseUntil: existingUntil > nowTs ? existingUntil : 0,
      };
    }

    // Activate cross-category shock cooldown on any SL so correlated series (e.g. BRENT/WTI, BTC/ETH/DOGE, FX) wait out whipsaws
    const sInfo = getKalshi15mSeriesInfo(series);
    const catCoolSec = sInfo.category === "crypto" ? 90 : 120;
    this.categorySlCooldownUntil.set(
      sInfo.category,
      Math.max(this.categorySlCooldownUntil.get(sInfo.category) || 0, nowTs + catCoolSec)
    );

    // Deduplicate partial IOC Stop-Loss exits on the exact same 15m contract ticker (e.g. 12x + 6x 45ms apart)
    if (isFullRoundTicker) {
      if (this.slCountedTickers.has(cleanRaw)) {
        const existingUntil = this.seriesSlPauseUntil.get(series) || 0;
        return {
          series,
          paused: existingUntil > nowTs,
          streak: this.seriesSlStreak.get(series) || 0,
          pauseUntil: existingUntil > nowTs ? existingUntil : 0,
        };
      }
      this.slCountedTickers.add(cleanRaw);
      if (this.slCountedTickers.size > 240) {
        const firstKey = this.slCountedTickers.values().next().value;
        if (firstKey) this.slCountedTickers.delete(firstKey);
      }
    }

    // Global rapid-SL circuit breaker across ALL series (stops multi-market SL cascades in choppy regimes)
    const cb = evaluateGlobalSlCircuitBreaker([...this.recentGlobalSlTimestamps, nowTs], nowTs);
    this.recentGlobalSlTimestamps = cb.prunedTimestamps;
    if (cb.cooldownSec > 0) {
      const nextGlobalUntil = Math.max(this.globalSlCooldownUntil, nowTs + cb.cooldownSec);
      if (nextGlobalUntil > this.globalSlCooldownUntil + 5) {
        this.globalSlCooldownUntil = nextGlobalUntil;
        const coolMin = Math.round(cb.cooldownSec / 60);
        logEvent(
          "WARN",
          `🛡️ Freno Anti-Racha Global (${coolMin} min): ${cb.recent20m >= 3 ? `${cb.recent20m} Stop Loss en 20m` : `${cb.recent10m} Stop Loss en 10m`}. Nuevas entradas Mid-Round pausadas; posiciones abiertas siguen protegidas.`,
          this.userId
        );
      }
    }

    const nextStreak = (this.seriesSlStreak.get(series) || 0) + 1;
    if (nextStreak >= SERIES_SL_PAUSE_THRESHOLD) {
      const pauseDurationSec = HIGH_WHIPSAW_EXTENDED_PAUSE_SERIES.has(series)
        ? SERIES_SL_PAUSE_SEC * 2 // 30 minutes (1,800s) extended cooldown for high-whipsaw altcoins (NEAR, DOGE, XRP, SOL, HYPE)
        : SERIES_SL_PAUSE_SEC;
      const pauseUntil = nowTs + pauseDurationSec;
      const pauseMinLbl = Math.round(pauseDurationSec / 60);
      this.seriesSlPauseUntil.set(series, pauseUntil);
      this.seriesSlStreak.delete(series);
      this.persistRiskState();
      logEvent(
        "WARN",
        `⏸️ Pausa individual de ${pauseMinLbl} min activada en ${series} (${sInfo.shortLabel}) tras ${SERIES_SL_PAUSE_THRESHOLD} Stop Loss seguidos. Los demás mercados siguen operando.`,
        this.userId
      );
      return { series, paused: true, streak: 0, pauseUntil };
    }

    this.seriesSlStreak.set(series, nextStreak);
    this.persistRiskState();
    return {
      series,
      paused: false,
      streak: nextStreak,
      pauseUntil: this.seriesSlPauseUntil.get(series) || 0,
    };
  }

  unpauseSeries(
    seriesOrAll: string,
    nowTs = Date.now() / 1000
  ): { unpaused: string[]; remaining: PausedSeriesInfo[] } {
    const raw = String(seriesOrAll || "").trim().toUpperCase();
    const unpaused: string[] = [];

    if (raw === "ALL" || raw === "*") {
      for (const [series, untilTs] of this.seriesSlPauseUntil.entries()) {
        if (untilTs > nowTs) unpaused.push(series);
      }
      this.seriesSlPauseUntil.clear();
      this.seriesSlStreak.clear();
      if (unpaused.length > 0) {
        logEvent(
          "INFO",
          `▶️ Reactivación manual: pausa SL eliminada en ${unpaused.length} mercado(s) (${unpaused.join(", ")}).`,
          this.userId
        );
      }
    } else {
      const series = seriesFromMarketTicker(raw);
      if (series) {
        const wasPaused = (this.seriesSlPauseUntil.get(series) || 0) > nowTs;
        this.seriesSlPauseUntil.delete(series);
        this.seriesSlStreak.delete(series);
        if (wasPaused) {
          unpaused.push(series);
          const sInfo = getKalshi15mSeriesInfo(series);
          logEvent(
            "INFO",
            `▶️ Reactivación manual: pausa SL eliminada en ${series} (${sInfo.shortLabel}). Listo para operar nuevamente.`,
            this.userId
          );
        }
      }
    }

    if (unpaused.length > 0 && this.lastMultiScan.length > 0) {
      const unpausedSet = new Set(unpaused);
      this.lastMultiScan = this.lastMultiScan.map((item) =>
        unpausedSet.has(item.series)
          ? { ...item, sl_paused: false, sl_pause_remaining_s: 0, sl_streak: 0 }
          : item
      );
    }

    if (unpaused.length > 0) {
      this.persistRiskState();
    }
    return { unpaused, remaining: this.getPausedSeriesList(nowTs) };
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

  async killSwitch(): Promise<{ ok: boolean; cancelled: number; error?: string }> {
    this.stop("KILL SWITCH activado manualmente.");
    const cfg = this.getRuntimeConfig();
    let lastErr = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const client = this.getClient(cfg);
        const cancelled = await client.cancelAllOrders();
        logEvent("WARN", `KILL SWITCH: órdenes resting canceladas=${cancelled}.`, this.userId);
        return { ok: true, cancelled };
      } catch (e: any) {
        lastErr = e?.message || String(e);
        logEvent("ERROR", `Error en Kill Switch (intento ${attempt}/2): ${lastErr}`, this.userId);
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
    return { ok: false, cancelled: 0, error: lastErr || "Error al cancelar órdenes en Kalshi" };
  }

  async manualBuy(sideRaw: string, contractsRaw?: number) {
    const t0 = Date.now();
    const side = String(sideRaw || "").trim().toLowerCase();
    if (side !== "yes" && side !== "no") {
      return { ok: false, error: "Lado inválido (usa yes o no)." };
    }
    const cfg = this.getRuntimeConfig();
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

    const [obS, bal] = await Promise.all([
      typeof (client as any).getLiveOrderbookSummaryFast === "function"
        ? client.getLiveOrderbookSummaryFast(ticker, 3).then((r) => r.summary)
        : client.getOrderbook(ticker, 3).then((ob) => KalshiClient.parseOrderbookSummary(ob, 3)),
      this.getBalanceFast(client),
    ]);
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
      recordMlExecutionEvent({
        ticker,
        outcome: "attempted",
        side,
        requested_contracts: qty,
        requested_price_cents: askPrice,
        filled_contracts: 0,
        average_fill_price_cents: null,
        order_id: res.order_id || null,
        client_order_id: res.client_order_id || null,
      });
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
      ml_execution: {
        requested_contracts: qty,
        requested_price_cents: askPrice,
        filled_contracts: filled,
        average_fill_price_cents: avgCents,
        order_id: res.order_id || null,
        client_order_id: res.client_order_id || null,
      },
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
    this.clearTickerRecentlyExited(ticker);
    this.openPositions[ticker] = { side: side as "yes" | "no", entry_cents: avgCents, contracts: totalCt };
    savePosition(cfg.mode, ticker, side as "yes" | "no", avgCents, totalCt, {
      user_id: this.userId,
      tp_order_id: "",
      tp_price: 0,
      trail_armed: false,
      be_armed: false,
      is_external: false,
      is_endgame: false,
      runner_100c: false,
      scale_out_50: false,
    });
    logEvent("TRADE", `[${cfg.mode.toUpperCase()}] COMPRA MANUAL ${filled}x ${side.toUpperCase()} en ${ticker} @ ${avgCents}¢ ($${realCost.toFixed(2)}) · ${res.latency_ms}ms`, this.userId);
    return { ok: true, ticker, side, filled, price_cents: avgCents, cost_usd: realCost, latency_ms: Date.now() - t0, kalshi_ms: res.latency_ms };
  }

  async flattenPosition(ticker: string) {
    const t0 = Date.now();
    const cfg = this.getRuntimeConfig();
    const pos = this.openPositions[ticker];
    if (!pos) {
      deletePosition(cfg.mode, ticker, this.userId);
      return { ok: true, filled: 0, already_closed: true, price_cents: 0, pnl_usd: 0, latency_ms: Date.now() - t0 };
    }

    const client = this.getClient(cfg);
    const side = pos.side;
    const entry = Math.trunc(pos.entry_cents);
    let contracts = Math.trunc(pos.contracts);

    // Ultra-fast 0-RTT WS / 1-RTT prep: cancel known TP order (if any) IN PARALLEL with WS-first top-3 orderbook
    const knownTpOid = pos.tp_order_id || "";
    const [, obRes] = await Promise.allSettled([
      knownTpOid ? client.cancelOrder(knownTpOid, { marketTicker: ticker }) : Promise.resolve(false),
      typeof (client as any).getLiveOrderbookSummaryFast === "function"
        ? client.getLiveOrderbookSummaryFast(ticker, 3).then((r) => r.summary)
        : client.getOrderbook(ticker, 3).then((ob) => KalshiClient.parseOrderbookSummary(ob, 3)),
    ]);
    if (knownTpOid) {
      delete pos.tp_order_id;
      delete pos.tp_price;
    }

    const obS =
      obRes.status === "fulfilled" && obRes.value
        ? obRes.value
        : KalshiClient.parseOrderbookSummary({}, 3);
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
        this.settledOrClosedTickers.set(ticker, Date.now());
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
      this.markTickerRecentlyExited(ticker);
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
    const remContracts = Math.max(0, contracts - filled);
    logEvent("TRADE", `CIERRE MANUAL en ${ticker}: ${filled}x ${side.toUpperCase()} @ ${execCents}¢ | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD (${latencyMs}ms)`, this.userId);
    return { ok: true, filled, remaining_contracts: remContracts, price_cents: execCents, pnl_usd: pnlUsd, latency_ms: latencyMs };
  }

  /**
   * 1-Click Partial Scale-Out (`Cerrar 50%`):
   * Sells `Math.floor(contracts * fraction)` immediately via IOC while turning the remaining half
   * into a protected Break-Even Runner toward 100¢ settlement (`$0` exit fee).
   */
  async partialClosePosition(ticker: string, fraction = 0.5) {
    const t0 = Date.now();
    const cfg = this.getRuntimeConfig();
    const client = this.getClient(cfg);
    let pos = this.openPositions[ticker];
    if (!pos) {
      await this.syncExternalPositions(client, cfg, undefined, true).catch(() => {});
      pos = this.openPositions[ticker];
    }
    if (!pos) {
      return { ok: false, error: `No hay posición abierta en ${ticker}.`, latency_ms: Date.now() - t0 };
    }
    const totalContracts = Math.max(1, Math.trunc(pos.contracts));
    if (totalContracts < 2) {
      return this.flattenPosition(ticker);
    }
    const frac = Math.max(0.1, Math.min(0.9, Number(fraction || 0.5)));
    const sliceContracts = Math.max(1, Math.min(totalContracts - 1, Math.floor(totalContracts * frac)));
    const side = pos.side;
    const entry = Math.trunc(pos.entry_cents);

    // Cancel any resting TP order in parallel with WS-first Top-5 book so contracts unlock in <=1 RTT
    const knownTpOid = pos.tp_order_id || "";
    const [, obRes] = await Promise.allSettled([
      knownTpOid ? client.cancelOrder(knownTpOid, { marketTicker: ticker }) : Promise.resolve(false),
      typeof (client as any).getLiveOrderbookSummaryFast === "function"
        ? client.getLiveOrderbookSummaryFast(ticker, 5).then((r) => r.summary)
        : client.getOrderbook(ticker, 5).then((ob) => KalshiClient.parseOrderbookSummary(ob, 5)),
    ]);
    if (knownTpOid) {
      delete pos.tp_order_id;
      delete pos.tp_price;
      delete pos._tp_order_contracts;
      pos._tp_recorded_fills = 0;
    }

    const obS =
      obRes.status === "fulfilled" && obRes.value
        ? obRes.value
        : KalshiClient.parseOrderbookSummary({}, 5);
    let rawBid = side === "yes" ? obS.yes_bid : obS.no_bid;
    const rawAsk = side === "yes" ? obS.yes_ask : obS.no_ask;
    if (rawBid === null && this.lastMarketData?.ticker === ticker) {
      rawBid = side === "yes" ? this.lastMarketData.yes_bid : this.lastMarketData.no_bid;
    }
    if (rawBid === null || rawBid < 1) {
      return { ok: false, error: `Sin compradores en el libro (Bid 0¢) para cerrar 50% en ${ticker}.`, latency_ms: Date.now() - t0 };
    }

    const bidCents = Math.max(1, Math.min(99, Math.trunc(rawBid)));
    const spreadCents = rawAsk !== null ? Math.max(0, rawAsk - bidCents) : null;
    const slipSchedule = buildExitSlippageSchedule("MANUAL", spreadCents);
    let filled = 0;
    let res: any = {};
    let execCents = bidCents;
    let unlockedAll = false;
    let lastErr: string | null = null;

    for (const slip of slipSchedule) {
      try {
        res = await client.sellPosition(ticker, side, sliceContracts, bidCents, slip);
        filled = res.filled;
        execCents = res.avg_price_cents || bidCents;
        if (filled > 0) break;
      } catch (e: any) {
        const msg = e?.message || String(e);
        if (!unlockedAll && /insufficient|lock|position/i.test(msg)) {
          unlockedAll = true;
          await client.cancelTickerOrders(ticker).catch(() => {});
          continue;
        }
        lastErr = msg;
        break;
      }
    }

    if (filled <= 0) {
      return {
        ok: false,
        error: lastErr ? formatKalshiErrorMessage(lastErr) : `Sin liquidez al bid ${bidCents}¢ para cerrar 50%.`,
        latency_ms: Date.now() - t0,
      };
    }

    const diff = execCents - entry;
    const { feesUsd, netUsd: pnlUsd } = calcNetClosePnlUsd(entry, execCents, filled, false, false);
    const payoutUsd = Number(((execCents * filled) / 100).toFixed(2));
    this.lastBalanceTs = 0;

    const remaining = Math.max(0, totalContracts - filled);
    if (remaining <= 0) {
      this.markTickerRecentlyExited(ticker);
      delete this.openPositions[ticker];
      deletePosition(cfg.mode, ticker, this.userId);
    } else {
      pos.contracts = remaining;
      pos.runner_100c = true;
      pos.scale_out_50 = false;
      pos.be_armed = diff >= 2 ? true : Boolean(pos.be_armed);
      pos.tp_cents = 0;
      pos._last_bot_exit_ms = Date.now();
      if (pos._exact_contracts !== undefined) {
        pos._exact_contracts = Math.max(0.01, Number((pos._exact_contracts - filled).toFixed(2)));
      }
      savePosition(cfg.mode, ticker, side, entry, remaining, {
        user_id: this.userId,
        tp_order_id: "",
        tp_price: 0,
        tp_cents: 0,
        sl_cents: pos.sl_cents,
        trail_armed: false,
        be_armed: Boolean(pos.be_armed),
        is_external: Boolean(pos.external),
        is_endgame: Boolean(pos.is_endgame),
        runner_100c: true,
        scale_out_50: false,
      });
    }

    recordTrade({
      mode: cfg.mode,
      ticker,
      side: `${side} (CLOSE 50%)`,
      contracts: filled,
      price_cents: execCents,
      cost_usd: 0,
      client_order_id: res.client_order_id || "",
      order_id: res.order_id || "",
      reason: `CIERRE PARCIAL 50% ${diff >= 0 ? "+" : ""}${diff}¢ | Entrada ${entry}¢ -> Salida ${execCents}¢ | Cobro $${payoutUsd.toFixed(2)} | Fees ~$${feesUsd.toFixed(2)} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD | Restan ${remaining}x -> 100¢`,
      pnl_usd: pnlUsd,
      user_id: this.userId,
    });
    const latencyMs = Date.now() - t0;
    logEvent(
      "TRADE",
      `CIERRE PARCIAL 50% en ${ticker}: vendido ${filled}x ${side.toUpperCase()} @ ${execCents}¢ (PnL ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD) · Restan ${remaining}x RUNNER -> 100¢ (${latencyMs}ms)`,
      this.userId
    );
    return {
      ok: true,
      ticker,
      side,
      filled,
      remaining_contracts: remaining,
      price_cents: execCents,
      pnl_usd: pnlUsd,
      latency_ms: latencyMs,
    };
  }

  /**
   * 1-Click Atomic Position Reversal (`⇄ Invertir`, Feature #4):
   * Closes the current open side via IOC and immediately opens the same contract size on the opposite side.
   */
  async reversePosition(ticker: string) {
    const t0 = Date.now();
    const cfg = this.getRuntimeConfig();
    if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      return { ok: false, error: "Modo LIVE bloqueado por ALLOW_LIVE_TRADING.", latency_ms: Date.now() - t0 };
    }
    const client = this.getClient(cfg);
    let pos = this.openPositions[ticker];
    if (!pos) {
      await this.syncExternalPositions(client, cfg, undefined, true).catch(() => {});
      pos = this.openPositions[ticker];
    }
    if (!pos) {
      return { ok: false, error: `No hay posición abierta en ${ticker} para invertir.`, latency_ms: Date.now() - t0 };
    }
    const prevSide: "yes" | "no" = pos.side;
    const oppSide: "yes" | "no" = prevSide === "yes" ? "no" : "yes";
    const targetContracts = Math.max(1, Math.trunc(pos.contracts));

    let closeRes: any = await this.flattenPosition(ticker);
    if (!closeRes.ok) {
      return {
        ok: false,
        error: `No se pudo cerrar la pata ${prevSide.toUpperCase()} antes de invertir: ${closeRes.error || "sin liquidez"}`,
        latency_ms: Date.now() - t0,
      };
    }
    let closedFilledTotal = Math.max(0, Math.trunc(Number(closeRes.filled || 0)));
    let closePnlTotal = Number(closeRes.pnl_usd || 0);
    // If Pass 1 only partially filled (#4672: 1/48 filled at top Bid), attempt one immediate second sweep;
    // NEVER open the opposite side while any contracts of `prevSide` remain open on Kalshi's unified book!
    if (this.openPositions[ticker] && Number(closeRes.remaining_contracts || 0) > 0) {
      const closePass2: any = await this.flattenPosition(ticker);
      if (closePass2.ok && Number(closePass2.filled || 0) > 0) {
        closedFilledTotal += Math.trunc(Number(closePass2.filled));
        closePnlTotal = Number((closePnlTotal + Number(closePass2.pnl_usd || 0)).toFixed(2));
        closeRes = closePass2;
      }
    }
    const localStillOpen = this.openPositions[ticker];
    const remoteRem =
      !localStillOpen && typeof (client as any).getPositionCount === "function"
        ? await client.getPositionCount(ticker).catch(() => 0)
        : localStillOpen
        ? localStillOpen.contracts
        : 0;
    if (localStillOpen || (remoteRem !== null && remoteRem > 0)) {
      const remOpen = localStillOpen ? localStillOpen.contracts : remoteRem;
      return {
        ok: false,
        error: `Cierre parcial (${closedFilledTotal}/${targetContracts} ct) por liquidez limitada en el libro; aún quedan ${remOpen}x ${prevSide.toUpperCase()} abiertos. Cierra el resto antes de invertir para no mezclar posiciones.`,
        closed_filled: closedFilledTotal,
        remaining_open: remOpen,
        close_pnl_usd: closePnlTotal,
        latency_ms: Date.now() - t0,
      };
    }

    const [{ summary: obS }, bal] = await Promise.all([
      client.getLiveOrderbookSummaryFast(ticker, 5),
      this.getBalanceFast(client, true).catch(() => this.lastBalance),
    ]);
    const oppAsk = oppSide === "yes" ? obS.yes_ask : obS.no_ask;
    if (oppAsk === null || oppAsk < 2 || oppAsk > 98) {
      return {
        ok: false,
        error: `Cerrada ${prevSide.toUpperCase()} con éxito, pero no hay Ask válido para abrir ${oppSide.toUpperCase()} en ${ticker}.`,
        closed_filled: closeRes.filled,
        close_pnl_usd: closeRes.pnl_usd,
        latency_ms: Date.now() - t0,
      };
    }

    const unitUsd = (oppAsk + kalshiTakerFeeCents(oppAsk) + 0.5) / 100;
    const maxAff = bal !== null && bal > 0 ? Math.max(1, Math.floor((bal * 0.92) / Math.max(0.02, unitUsd))) : targetContracts;
    const buyQty = Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, targetContracts, maxAff));

    this.markTickerOrderInFlight(ticker);
    try {
      const buyRes = await client.placeLimitOrder(ticker, oppSide, buyQty, oppAsk, 1);
      if (buyRes.filled <= 0) {
        return {
          ok: false,
          error: `Cerrada ${prevSide.toUpperCase()}, pero la orden inversa ${oppSide.toUpperCase()} @ ${oppAsk}¢ no se llenó.`,
          closed_filled: closeRes.filled,
          close_pnl_usd: closeRes.pnl_usd,
          latency_ms: Date.now() - t0,
        };
      }
      const execPx = buyRes.avg_price_cents || oppAsk;
      const costUsd = Number(((execPx * buyRes.filled) / 100).toFixed(2));
      const tpCfg = Math.max(0, Math.trunc(cfg.tp_cents || 0));
      const slCfg = Math.max(0, Math.trunc(cfg.sl_cents || 0));
      const useScale50 = shouldUseScaleOut50({
        enabled: Number(cfg.scale_out_50_enabled ?? 1) !== 0,
        tpCents: tpCfg,
        contracts: buyRes.filled,
        entryCents: execPx,
      });

      this.clearTickerRecentlyExited(ticker);
      this.openPositions[ticker] = {
        side: oppSide,
        entry_cents: execPx,
        contracts: buyRes.filled,
        opened_at_ms: Date.now(),
        tp_cents: tpCfg,
        sl_cents: slCfg,
        scale_out_50: useScale50,
      };
      savePosition(cfg.mode, ticker, oppSide, execPx, buyRes.filled, {
        user_id: this.userId,
        tp_cents: tpCfg,
        sl_cents: slCfg,
        scale_out_50: useScale50,
      });

      if (tpCfg > 0) {
        const tpCap = execPx <= 88 ? 95 : 99;
        const tpTarget = Math.min(tpCap, Math.max(execPx + 2, execPx + tpCfg));
        const tpQty = useScale50 ? Math.max(1, Math.ceil(buyRes.filled * 0.5)) : buyRes.filled;
        try {
          const tpR = await client.placeRestingSellOrder(ticker, oppSide, tpQty, tpTarget);
          if (tpR.order_id) {
            this.openPositions[ticker].tp_order_id = tpR.order_id;
            this.openPositions[ticker].tp_price = tpTarget;
            this.openPositions[ticker]._tp_order_contracts = tpQty;
            this.registerKnownTpOrder({
              order_id: tpR.order_id,
              ticker,
              side: oppSide,
              entry_cents: execPx,
              tp_price: tpTarget,
              contracts: tpQty,
              placed_at_ms: Date.now(),
              entry_is_maker: false,
              scale_out_50: useScale50,
            });
            savePosition(cfg.mode, ticker, oppSide, execPx, buyRes.filled, {
              user_id: this.userId,
              tp_order_id: tpR.order_id,
              tp_price: tpTarget,
              tp_cents: tpCfg,
              sl_cents: slCfg,
              scale_out_50: useScale50,
              tp_order_contracts: tpQty,
            });
          }
        } catch {}
      }

      recordTrade({
        mode: cfg.mode,
        ticker,
        side: oppSide,
        contracts: buyRes.filled,
        price_cents: execPx,
        cost_usd: costUsd,
        client_order_id: buyRes.client_order_id || "",
        order_id: buyRes.order_id || "",
        reason: `INVERSIÓN RÁPIDA ⇄ (${prevSide.toUpperCase()} -> ${oppSide.toUpperCase()} @ ${execPx}¢)`,
        user_id: this.userId,
      });
      const latencyMs = Date.now() - t0;
      logEvent(
        "TRADE",
        `⇄ POSICIÓN INVERTIDA en ${ticker}: cerrada ${prevSide.toUpperCase()} -> abierta ${buyRes.filled}x ${oppSide.toUpperCase()} @ ${execPx}¢ (${latencyMs}ms)`,
        this.userId
      );
      return {
        ok: true,
        ticker,
        closed_side: prevSide,
        opened_side: oppSide,
        closed_filled: closedFilledTotal || targetContracts,
        opened_filled: buyRes.filled,
        open_price_cents: execPx,
        close_pnl_usd: closePnlTotal,
        latency_ms: latencyMs,
      };
    } catch (e: any) {
      return { ok: false, error: formatKalshiErrorMessage(e), latency_ms: Date.now() - t0 };
    } finally {
      this.clearTickerOrderInFlight(ticker);
    }
  }

  getEffectiveDailyLocks(cfgInput?: BotConfig): EffectiveDailyRiskLocks {
    const cfg = cfgInput || this.getRuntimeConfig();
    return resolveEffectiveDailyRiskLocks(cfg, this.lastBalance);
  }

  getCompoundPlannerSnapshot(cfgInput?: BotConfig): Compound400PlannerSnapshot {
    const cfg = cfgInput || this.getRuntimeConfig();
    const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
    const u = getUserById(this.userId);
    return computeCompound400Planner({
      balanceUsd: this.lastBalance,
      todayPnlUsd: todayPnl,
      isAdmin: u?.role === "admin",
      cfg,
    });
  }

  getTrailingLockSnapshot(cfgInput?: BotConfig): TrailingEquityLockSnapshot {
    const cfg = cfgInput || this.getRuntimeConfig();
    const effLocks = this.getEffectiveDailyLocks(cfg);
    const { dayKey } = getLocalDateInfo();
    if (this.peakTodayPnlByDay.dayKey !== dayKey) {
      this.peakTodayPnlByDay = { dayKey, peakUsd: 0 };
    }
    const recent = getRecentTrades(250, this.userId, cfg.mode);
    const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
    if (todayPnl > this.peakTodayPnlByDay.peakUsd) {
      this.peakTodayPnlByDay.peakUsd = todayPnl;
    }
    const snap = computeTrailingEquityLockState({
      enabled: Number(cfg.trailing_equity_lock_enabled ?? 1) !== 0,
      activateAtUsd: effLocks.trailing_lock_activate_usd,
      keepPct: effLocks.trailing_lock_keep_pct,
      balanceUsd: this.lastBalance,
      trades: recent,
      storedPeakTodayUsd: this.peakTodayPnlByDay.peakUsd,
      currentPnlOverrideUsd: todayPnl,
    });
    const prevPeak = this.peakTodayPnlByDay.peakUsd;
    if (snap.peak_pnl_usd > this.peakTodayPnlByDay.peakUsd) {
      this.peakTodayPnlByDay.peakUsd = snap.peak_pnl_usd;
    }
    if (this.peakTodayPnlByDay.peakUsd > prevPeak + 0.001) {
      this.persistRiskState(cfg.mode);
    }
    return snap;
  }

  getMacroCalendarSnapshot(cfgInput?: BotConfig): MacroCalendarSnapshot {
    const cfg = cfgInput || this.getRuntimeConfig();
    return evaluateMacroCalendar(new Date(), Number(cfg.macro_news_pause_enabled ?? 1) !== 0);
  }

  getStreakSizerSnapshot(cfgInput?: BotConfig, series?: string): StreakSizerSnapshot {
    const cfg = cfgInput || this.getRuntimeConfig();
    const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
    const closedPnls = getTodayClosedTradePnlsChronological(cfg.mode, this.userId);
    return computeDailyStreakRiskMultiplier({
      enabled: Number(cfg.streak_accelerator_enabled ?? 1) !== 0,
      series,
      todayPnlUsd: todayPnl,
      balanceUsd: this.lastBalance,
      todayClosedPnlsChronological: closedPnls,
    });
  }

  private extractBtcLeadFromAnalysis(an: any): BtcLeadSnapshot | null {
    const spotPrice = Number(an?.price || 0);
    if (!Number.isFinite(spotPrice) || spotPrice <= 0) return null;
    const tail = Array.isArray(an?.candles_tail) ? an.candles_tail : [];
    const prevClose =
      tail.length >= 2
        ? Number(tail[tail.length - 2]?.close || 0)
        : tail.length === 1
        ? Number(tail[0]?.open || 0)
        : 0;
    const chg3mPct = Number(an?.chg_3m_pct ?? 0);
    const chg1mPct =
      prevClose > 0
        ? Number((((spotPrice - prevClose) / prevClose) * 100).toFixed(3))
        : Number((chg3mPct / 2).toFixed(3));
    return {
      spotPrice,
      chg1mPct,
      chg3mPct,
      volRatio: Number(an?.vol_ratio ?? 1),
      emaBullish: Number(an?.ema5 ?? spotPrice) >= Number(an?.ema15 ?? spotPrice),
      updatedMs: Date.now(),
    };
  }

  pollTelegramCommandsIfDue(cfgInput?: BotConfig): void {
    if (process.env.NODE_ENV === "test") return;
    const now = Date.now();
    if (now - this.lastTelegramPollMs < 4_500) return;
    const cfg = cfgInput || this.getRuntimeConfig();
    const token = String(cfg.telegram_bot_token || (this.userId === 1 ? process.env.TELEGRAM_BOT_TOKEN || "" : "")).trim();
    const chatId = String(cfg.telegram_chat_id || (this.userId === 1 ? process.env.TELEGRAM_CHAT_ID || "" : "")).trim();
    if (!token || !chatId) return;
    this.lastTelegramPollMs = now;
    processTelegramUpdatesOnce({
      userId: this.userId,
      botToken: token,
      authorizedChatId: chatId,
      getStatusSummaryHtml: () => {
        const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
        const lockS = this.getTrailingLockSnapshot(cfg);
        const openCnt = Object.keys(this.openPositions).length;
        return (
          `🤖 <b>Kalshi Quant Pro (${cfg.mode.toUpperCase()})</b>\n` +
          `💰 Saldo: <b>$${Number(this.lastBalance ?? 0).toFixed(2)} USD</b>\n` +
          `📈 PnL Hoy: <b>${todayPnl >= 0 ? "+" : ""}$${todayPnl.toFixed(2)} USD</b> (Pico +$${lockS.peak_pnl_usd.toFixed(2)})\n` +
          `🛡️ Candado: <i>${lockS.label_es}</i>\n` +
          `📊 Posiciones abiertas: <b>${openCnt}</b> · Estado: <b>${this.closeOnly ? "SOLO CERRAR" : this.running ? "ACTIVO" : "DETENIDO"}</b>`
        );
      },
      setCloseOnly: (nextCloseOnly: boolean) => {
        this.closeOnly = nextCloseOnly;
        if (!nextCloseOnly) {
          this.autoCloseOnlyDay = "";
          this.autoCloseOnlySource = "";
          this.dailyProfitHitDay = "";
          this.trailingLockHitDay = "";
          this.pauseReason = "";
        }
        logEvent(
          "INFO",
          `Telegram comando remoto: modo ${nextCloseOnly ? "SOLO CERRAR activado" : "OPERACIÓN NORMAL reanudado"}.`,
          this.userId
        );
        return nextCloseOnly
          ? "⏸ <b>Modo SOLO CERRAR activado</b> desde Telegram. No se abrirán nuevas entradas; se siguen gestionando tus posiciones abiertas."
          : "▶️ <b>Operación normal reanudada</b> desde Telegram.";
      },
    }).catch(() => {});
  }

  /**
   * Evaluates all 9 Elite Zero-Contango Endgame Series (`ENDGAME_ELITE_SERIES`) for the Live 1:30 Radar.
   * Returns opportunities in their final <= 2.75m (`165s`) window with >= 1.8x ATR cushion, sorted Ready-first.
   */
  async getEndgameRadarLive(cfgInput?: BotConfig): Promise<EndgameRadarItem[]> {
    const nowMs = Date.now();
    // Prune expired items in memory immediately
    const freshMem = this.lastEndgameRadar
      .map((item) => {
        const cMs = Date.parse(item.close_time || "");
        const remS = Number.isFinite(cMs) ? Math.max(0, Math.round((cMs - nowMs) / 1000)) : item.seconds_left;
        return {
          ...item,
          seconds_left: remS,
          has_open_position: Boolean(this.openPositions[item.ticker]),
        };
      })
      .filter((item) => item.seconds_left >= 28 && item.seconds_left <= 175);
    this.lastEndgameRadar = freshMem;

    const cfg = cfgInput || this.getRuntimeConfig();
    const hasKeys =
      cfg.mode === "live"
        ? Boolean((cfg.live_api_key_id || cfg.api_key_id) && (cfg.live_private_key_pem || cfg.private_key_pem))
        : Boolean((cfg.demo_api_key_id || cfg.api_key_id) && (cfg.demo_private_key_pem || cfg.private_key_pem));
    if (!hasKeys || process.env.NODE_ENV === "test") {
      return this.lastEndgameRadar;
    }

    // Check if the current 15-minute wall-clock block is within its final ~3.1 minutes (or first 10s rollover)
    const secInQuarter = Math.floor(nowMs / 1000) % 900;
    const remQuarterSec = 900 - secInQuarter;
    if (remQuarterSec > 190 && this.lastEndgameRadar.length === 0) {
      return [];
    }
    if (nowMs - this.lastEndgameRadarSweepMs < 2_500) {
      return this.lastEndgameRadar;
    }
    if (this.endgameRadarInFlight) {
      return this.endgameRadarInFlight;
    }

    this.endgameRadarInFlight = (async () => {
      try {
        this.lastEndgameRadarSweepMs = Date.now();
        const client = this.getClient(cfg);
        const bal = this.lastBalance ?? (await this.getBalanceFast(client, false).catch(() => null));
        const eliteList = Array.from(ENDGAME_ELITE_SERIES);
        const results = await mapWithConcurrency(eliteList, 4, async (sCode) => {
          const mkt = await this.getActiveMarketFast(client, sCode, false);
          if (!mkt?.ticker) return null;
          const cMs = parseIsoMs(mkt.close_time || mkt.expiration_time);
          if (!cMs) return null;
          const mLeft = (cMs - Date.now()) / 60_000;
          if (mLeft < 0.45 || mLeft > 2.85) return null;

          const tk = String(mkt.ticker);
          const tPrice = extractTargetPrice(mkt);
          const yAbove = marketYesIsAbove(mkt);
          if (!tPrice || tPrice <= 0 || yAbove === null) return null;

          const [{ summary: obS }, [, candles], [compSpot, compSpotSources]] = await Promise.all([
            client.getLiveOrderbookSummaryFast(tk, 5),
            fetchCandles1m(sCode, 25),
            fetchCompositeSpotForSeries(sCode),
          ]);
          const lastBar = candles.length > 0 ? candles[candles.length - 1] : null;
          const prevBar = candles.length >= 2 ? candles[candles.length - 2] : null;
          const spot = compSpot && compSpot > 0 ? compSpot : lastBar?.close || 0;
          if (spot <= 0) return null;

          const lastBarTs = Number(lastBar?.ts || 0);
          const hasDelayedBars = lastBarTs > 1_000_000_000 && Math.floor(Date.now() / 1000) - lastBarTs > 240;
          if (hasDelayedBars) return null;

          const sInfo = getKalshi15mSeriesInfo(sCode);
          const atrScale = sInfo.atrScale || 1.0;
          const atrPct = candles.length >= 5 ? atrPctCalc(candles, 14) : 0.06 * atrScale;
          const effAtrPct = Math.max(atrPct, 0.025 * atrScale);
          const atrUsd = (effAtrPct / 100) * spot;
          const distUsd = Math.abs(spot - tPrice);
          const cushionAtr = atrUsd > 0 ? Number((distUsd / atrUsd).toFixed(2)) : 0;
          if (cushionAtr < 1.8) return null;

          const c3 = candles.length >= 4 ? candles[candles.length - 4].close : candles[0]?.close || spot;
          const chg3m = c3 > 0 ? ((spot - c3) / c3) * 100 : 0;
          const aboveTarget = spot > tPrice;
          const winSide: "yes" | "no" = yAbove ? (aboveTarget ? "yes" : "no") : aboveTarget ? "no" : "yes";

          let yBid = obS.yes_bid ?? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars");
          let nBid = obS.no_bid ?? centsFromMarket(mkt, "no_bid", "no_bid_dollars");
          let yAsk = obS.yes_ask ?? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars");
          let nAsk = obS.no_ask ?? centsFromMarket(mkt, "no_ask", "no_ask_dollars");
          if (nBid !== null && yAsk === null) yAsk = 100 - nBid;
          if (yBid !== null && nAsk === null) nAsk = 100 - yBid;

          const askPx = winSide === "yes" ? yAsk : nAsk;
          const bidPx = winSide === "yes" ? yBid : nBid;
          const spYes = yAsk !== null && yBid !== null ? Math.max(0, yAsk - yBid) : 0;
          const spNo = nAsk !== null && nBid !== null ? Math.max(0, nAsk - nBid) : 0;
          const spreadPx = askPx !== null && bidPx !== null ? Math.max(0, askPx - bidPx) : null;

          const depthPlan =
            askPx !== null
              ? planLiquidityProtectedOrder({
                  desiredContracts: 500,
                  side: winSide,
                  targetAskCents: askPx,
                  orderbook: obS,
                  guardMode: "cap_to_book",
                  maxBookImpactCents: 0,
                })
              : null;
          const top3Depth = depthPlan?.hasOrderbookData ? depthPlan.availableAtAsk : 0;

          const endgameEval = evaluateEndgameBlockHarvest({
            seriesTicker: sCode,
            strictGoldenRules: true,
            hasDelayedBars,
            spotSourcesCount: compSpotSources,
            price: spot,
            targetPrice: tPrice,
            yesIsAbove: yAbove,
            minutesLeft: mLeft,
            atrPct,
            atrScale,
            chg3mPct: chg3m,
            yesAsk: yAsk,
            noAsk: nAsk,
            spreadYes: spYes,
            spreadNo: spNo,
            maxSpread: 4,
            fairProbYes: winSide === "yes" ? 0.95 : 0.05,
            prevCandleClose: prevBar?.close ?? null,
          });

          const isReady = Boolean(endgameEval.side) && top3Depth >= ENDGAME_MIN_TOP3_BOOK_CONTRACTS;
          const effAsk = askPx ?? 91;
          const netYield = Number((100 - effAsk - kalshiTakerFeeCents(effAsk)).toFixed(2));
          const effBal = bal !== null && bal > 0 ? bal : 300;
          const recUsd = Number(Math.max(5, Math.min(HARD_MAX_ORDER_USD, effBal * 0.12)).toFixed(2));
          const recCt = Math.max(1, Math.min(top3Depth > 0 ? top3Depth : 9999, Math.floor(recUsd / (effAsk / 100))));
          const estProfit = Number(((recCt * Math.max(0, netYield)) / 100).toFixed(2));

          let statusReason = endgameEval.reason;
          if (endgameEval.side && top3Depth < ENDGAME_MIN_TOP3_BOOK_CONTRACTS) {
            statusReason = `Profundidad Top 3 baja (${top3Depth}/${ENDGAME_MIN_TOP3_BOOK_CONTRACTS} ct @ ${effAsk}¢); esperando liquidez.`;
          }

          const item: EndgameRadarItem = {
            series: sCode,
            short_label: sInfo.shortLabel,
            ticker: tk,
            close_time: new Date(cMs).toISOString(),
            seconds_left: Math.max(0, Math.round(mLeft * 60)),
            side: winSide,
            ask_cents: askPx,
            bid_cents: bidPx,
            spread_cents: spreadPx,
            cushion_atr: cushionAtr,
            top3_depth: top3Depth,
            net_yield_cents: netYield,
            recommended_usd: Number(((recCt * effAsk) / 100).toFixed(2)),
            recommended_contracts: recCt,
            expected_profit_usd: estProfit,
            book_available_usd: Number(((top3Depth * effAsk) / 100).toFixed(2)),
            max_book_profit_usd: Number(((top3Depth * Math.max(0, netYield)) / 100).toFixed(2)),
            status: isReady ? "ready" : "warming",
            has_open_position: Boolean(this.openPositions[tk]),
            reason: statusReason,
          };
          return item;
        });

        const validItems: EndgameRadarItem[] = [];
        for (const r of results) {
          if (r.status === "fulfilled" && r.value) {
            validItems.push(r.value);
          }
        }
        validItems.sort((a, b) => {
          if (a.status !== b.status) return a.status === "ready" ? -1 : 1;
          if (a.has_open_position !== b.has_open_position) return a.has_open_position ? 1 : -1;
          return b.cushion_atr - a.cushion_atr;
        });
        this.lastEndgameRadar = validItems;
        return validItems;
      } catch {
        return this.lastEndgameRadar;
      } finally {
        this.endgameRadarInFlight = null;
      }
    })();

    return this.endgameRadarInFlight;
  }

  /**
   * 1-Click Endgame 1:30 Sniper (`POST /api/endgame/snipe`):
   * Verifies all 4 Golden Rules live on the wire and executes a pure 0¢-sweep IOC sized at 12% (<= 15% cap) of balance.
   */
  async snipeEndgameOpportunity(tickerInput: string, customUsd?: number) {
    const t0 = Date.now();
    const cfg = this.getRuntimeConfig();
    if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
      return {
        ok: false,
        error: "Modo LIVE bloqueado por ALLOW_LIVE_TRADING.",
        latency_ms: Date.now() - t0,
      };
    }
    const cleanTicker = String(tickerInput || "").trim().toUpperCase();
    const series = seriesFromMarketTicker(cleanTicker);
    if (!cleanTicker || !series || !isEndgameEliteSeries(series)) {
      return {
        ok: false,
        error: `Regla de Oro #1: ${series || cleanTicker} no pertenece a los 9 mercados profundos sin contango.`,
        latency_ms: Date.now() - t0,
      };
    }
    if (this.openPositions[cleanTicker]) {
      return {
        ok: false,
        error: `Ya tienes una posición abierta en ${cleanTicker}.`,
        latency_ms: Date.now() - t0,
      };
    }

    const client = this.getClient(cfg);
    const [mkt, { summary: obS }, bal, [, candles], [compSpot, compSpotSources]] = await Promise.all([
      client.getMarket(cleanTicker).catch(() => null),
      client.getLiveOrderbookSummaryFast(cleanTicker, 5),
      this.getBalanceFast(client, true).catch(() => this.lastBalance),
      fetchCandles1m(series, 25),
      fetchCompositeSpotForSeries(series, { forceFresh: true }),
    ]);

    const mktObj = mkt?.market || mkt;
    const closeMs = mktObj ? parseIsoMs(mktObj.close_time || mktObj.expiration_time) : null;
    const mLeft = closeMs ? (closeMs - Date.now()) / 60_000 : 0;
    const tPrice = mktObj ? extractTargetPrice(mktObj) : null;
    const yAbove = mktObj ? marketYesIsAbove(mktObj) : null;
    const lastBar = candles.length > 0 ? candles[candles.length - 1] : null;
    const prevBar = candles.length >= 2 ? candles[candles.length - 2] : null;
    const spot = compSpot && compSpot > 0 ? compSpot : lastBar?.close || 0;
    const lastBarTs = Number(lastBar?.ts || 0);
    const hasDelayedBars = lastBarTs > 1_000_000_000 && Math.floor(Date.now() / 1000) - lastBarTs > 240;

    const sInfo = getKalshi15mSeriesInfo(series);
    const atrScale = sInfo.atrScale || 1.0;
    const atrPct = candles.length >= 5 ? atrPctCalc(candles, 14) : 0.06 * atrScale;
    const c3 = candles.length >= 4 ? candles[candles.length - 4].close : candles[0]?.close || spot;
    const chg3m = c3 > 0 ? ((spot - c3) / c3) * 100 : 0;

    const spYes = obS.yes_ask !== null && obS.yes_bid !== null ? Math.max(0, obS.yes_ask - obS.yes_bid) : 0;
    const spNo = obS.no_ask !== null && obS.no_bid !== null ? Math.max(0, obS.no_ask - obS.no_bid) : 0;

    const endgameEval = evaluateEndgameBlockHarvest({
      seriesTicker: series,
      strictGoldenRules: true,
      hasDelayedBars,
      spotSourcesCount: compSpotSources,
      price: spot,
      targetPrice: tPrice,
      yesIsAbove: yAbove,
      minutesLeft: mLeft,
      atrPct,
      atrScale,
      chg3mPct: chg3m,
      yesAsk: obS.yes_ask,
      noAsk: obS.no_ask,
      spreadYes: spYes,
      spreadNo: spNo,
      maxSpread: 4,
      fairProbYes: 0.5,
      prevCandleClose: prevBar?.close ?? null,
    });

    if (!endgameEval.side || endgameEval.ask === null) {
      return {
        ok: false,
        error: endgameEval.reason || "La oportunidad aún no cumple las 4 Reglas de Oro del cierre 1:30.",
        latency_ms: Date.now() - t0,
      };
    }

    const side = endgameEval.side;
    const askPx = endgameEval.ask;
    const hasExplicitCustomUsd = customUsd !== undefined && Number.isFinite(customUsd) && customUsd > 0;
    const maxPctUsd = bal !== null && bal > 0 ? Number((bal * 0.15).toFixed(2)) : HARD_MAX_ORDER_USD;
    const explicitMaxUsd = bal !== null && bal > 0 ? Number((bal * 0.92).toFixed(2)) : HARD_MAX_ORDER_USD;
    const default12PctUsd = bal !== null && bal > 0 ? Number((bal * 0.12).toFixed(2)) : 36;
    const requestedUsd = hasExplicitCustomUsd ? Number(customUsd) : default12PctUsd;
    const cappedUsd = Math.max(
      1,
      Math.min(HARD_MAX_ORDER_USD, hasExplicitCustomUsd ? explicitMaxUsd : maxPctUsd, requestedUsd)
    );
    const unitWithFeeUsd = (askPx + kalshiTakerFeeCents(askPx) + 0.5) / 100;
    const maxAffordable = bal !== null && bal > 0 ? Math.floor((bal * 0.92) / Math.max(0.02, unitWithFeeUsd)) : 9999;
    const desiredCt = Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, maxAffordable, Math.floor(cappedUsd / (askPx / 100))));

    const liqPlan = planLiquidityProtectedOrder({
      desiredContracts: desiredCt,
      side,
      targetAskCents: askPx,
      orderbook: obS,
      guardMode: "cap_to_book",
      maxBookImpactCents: 0,
    });

    if (!liqPlan.hasOrderbookData || liqPlan.availableAtAsk < ENDGAME_MIN_TOP3_BOOK_CONTRACTS || liqPlan.iocContracts < 1) {
      return {
        ok: false,
        error: `Regla de Oro #3: profundidad insuficiente en Libro Top 3 (${liqPlan.availableAtAsk}/${ENDGAME_MIN_TOP3_BOOK_CONTRACTS} ct @ ${askPx}¢).`,
        latency_ms: Date.now() - t0,
      };
    }

    this.markTickerOrderInFlight(cleanTicker);
    try {
      const res = await client.placeLimitOrder(cleanTicker, side, liqPlan.iocContracts, askPx, 0);
      if (res.filled <= 0) {
        recordMlExecutionEvent({
          ticker: cleanTicker,
          outcome: "attempted",
          side,
          requested_contracts: liqPlan.iocContracts,
          requested_price_cents: askPx,
          filled_contracts: 0,
          average_fill_price_cents: null,
          order_id: res.order_id || null,
          client_order_id: res.client_order_id || null,
        });
        return {
          ok: false,
          error: `Orden IOC 0¢-sweep no llenada en ${cleanTicker} @ ${askPx}¢.`,
          latency_ms: Date.now() - t0,
        };
      }
      const avgPx = res.avg_price_cents || askPx;
      const realCost = Number(((avgPx * res.filled) / 100).toFixed(2));
      const netYield = Number((100 - avgPx - kalshiTakerFeeCents(avgPx)).toFixed(2));
      const estNetUsd = Number(((res.filled * netYield) / 100).toFixed(2));
      this.lastBalanceTs = 0;
      this.clearTickerRecentlyExited(cleanTicker);
      this.openPositions[cleanTicker] = {
        side,
        entry_cents: avgPx,
        contracts: res.filled,
        opened_at_ms: Date.now(),
        tp_cents: 0,
        sl_cents: 0,
        is_endgame: true,
      };
      savePosition(cfg.mode, cleanTicker, side, avgPx, res.filled, {
        user_id: this.userId,
        tp_cents: 0,
        sl_cents: 0,
        is_endgame: true,
      });
      recordTrade({
        mode: cfg.mode,
        ticker: cleanTicker,
        side,
        contracts: res.filled,
        price_cents: avgPx,
        cost_usd: realCost,
        client_order_id: res.client_order_id || "",
        order_id: res.order_id || "",
        ml_execution: {
          requested_contracts: liqPlan.iocContracts,
          requested_price_cents: askPx,
          filled_contracts: res.filled,
          average_fill_price_cents: avgPx,
          order_id: res.order_id || null,
          client_order_id: res.client_order_id || null,
        },
        reason: `RADAR CIERRE SEGURO 1:30 [1-CLIC] -> ${side.toUpperCase()} @ ${avgPx}¢ -> Cobro 100¢ (+${netYield.toFixed(1)}¢ netos · $0 fee salida) | Ventaja +${endgameEval.cushionAtr.toFixed(1)}x ATR`,
        user_id: this.userId,
      });
      const latencyMs = Date.now() - t0;
      logEvent(
        "TRADE",
        `🎯 RADAR 1:30 EJECUTADO en ${cleanTicker}: ${res.filled}x ${side.toUpperCase()} @ ${avgPx}¢ ($${realCost.toFixed(2)} · Ganancia est. +$${estNetUsd.toFixed(2)} a 100¢ · ${latencyMs}ms)`,
        this.userId
      );
      return {
        ok: true,
        ticker: cleanTicker,
        side,
        filled: res.filled,
        price_cents: avgPx,
        cost_usd: realCost,
        expected_profit_usd: estNetUsd,
        latency_ms: latencyMs,
      };
    } catch (e: any) {
      return { ok: false, error: formatKalshiErrorMessage(e), latency_ms: Date.now() - t0 };
    } finally {
      this.clearTickerOrderInFlight(cleanTicker);
    }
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
    const allowedPrefixes = Array.from(new Set([...ALL_KALSHI_15M_TICKERS, seriesUp]));
    // Re-evaluate timestamps AFTER awaiting getOpenPositions("") so any bot entry/exit that completed
    // while the HTTP snapshot was in flight is NEVER re-imported as a phantom manual position.
    const nowMsSync = Date.now();
    this.pruneExpiredParityArbPositions(nowMsSync);
    const activeExtList = extList.filter((rp) => {
      const tk = String(rp.ticker || "").trim();
      if (!tk) return false;
      if (this.parityArbPositions.has(tk) || this.parityArbInFlight.has(tk)) return false;
      if (this.isTickerOrderInFlight(tk, nowMsSync)) return false;
      const closedAt = this.settledOrClosedTickers.get(tk);
      if (closedAt && nowMsSync - closedAt < 30 * 60_000) return false;
      const exitedAt = this.recentlyExitedTickers.get(tk);
      if (exitedAt && nowMsSync - exitedAt < 20_000) return false;
      return true;
    });
    const localSnapshotForDiff: Record<string, OpenPosition> = {};
    for (const [tk, p] of Object.entries(this.openPositions)) {
      if (!this.isTickerOrderInFlight(tk, nowMsSync)) {
        localSnapshotForDiff[tk] = p;
      }
    }
    const diff = reconcileKalshiPositions(localSnapshotForDiff, activeExtList, allowedPrefixes);
    let changed = false;

    // 1. Immediately clear positions closed manually on Kalshi (or filled via TP Maker)
    for (const removedTk of diff.removed) {
      if (this.isTickerOrderInFlight(removedTk)) continue;
      const oldP = this.openPositions[removedTk];
      if (!oldP) continue;
      let reconciledTp = false;
      if (oldP.tp_order_id) {
        const tpResult = await this.tryReconcileFilledTpOrder(client, cfg, removedTk, oldP, oldP.tp_order_id);
        reconciledTp = Boolean(tpResult);
      }
      // Guard against stale getOpenPositions("") responses initiated milliseconds BEFORE the bot opened removedTk
      const openedAt = this.recentlyOpenedTickers.get(removedTk);
      if (!reconciledTp && openedAt && Date.now() - openedAt < 12_000) {
        continue;
      }
      if (!reconciledTp && this.openPositions[removedTk]) {
        delete this.openPositions[removedTk];
        deletePosition(cfg.mode, removedTk, this.userId);
      }
      changed = true;
    }

    // 2. Immediately add newly opened Kalshi positions (adopting in-flight expired bot Maker fills as bot-managed!)
    for (const ep of diff.added) {
      const checkNow = Date.now();
      if (this.isTickerOrderInFlight(ep.ticker, checkNow) || this.openPositions[ep.ticker]) continue;
      const exitedAt = this.recentlyExitedTickers.get(ep.ticker);
      if (exitedAt && checkNow - exitedAt < 20_000) continue;
      const openedByBotAt = this.recentlyOpenedTickers.get(ep.ticker);
      if (openedByBotAt && checkNow - openedByBotAt < 12_000) continue;
      const matchedMaker = matchRecentMakerAttempt(this.recentlyAttemptedMakerEntries, ep.ticker, ep.side, checkNow);
      if (matchedMaker) {
        const adoptedEntry = ep.entry_cents > 0 ? ep.entry_cents : matchedMaker.entry_cents;
        // Cap SL tightly on high-entry (>=68c) adopted in-flight Maker fills with TP=0 (#3106/#3076 fix)
        const adoptedSlCents =
          matchedMaker.tp_cents === 0 && adoptedEntry >= 68 && matchedMaker.sl_cents > 0
            ? Math.min(matchedMaker.sl_cents, 15)
            : matchedMaker.sl_cents;
        const adoptedScaleOut = shouldUseScaleOut50({
          enabled: Number(cfg.scale_out_50_enabled ?? 1) !== 0,
          isEndgame: false,
          tpCents: matchedMaker.tp_cents,
          contracts: ep.contracts,
          entryCents: adoptedEntry,
        });
        this.openPositions[ep.ticker] = {
          side: ep.side,
          entry_cents: adoptedEntry,
          contracts: ep.contracts,
          opened_at_ms: checkNow,
          tp_cents: matchedMaker.tp_cents,
          sl_cents: adoptedSlCents,
          scale_out_50: adoptedScaleOut,
          entry_is_maker: true,
          external: false,
          ...(ep.exact_contracts !== undefined ? { _exact_contracts: ep.exact_contracts } : {}),
        };
        savePosition(cfg.mode, ep.ticker, ep.side, adoptedEntry, ep.contracts, {
          user_id: this.userId,
          is_external: false,
          tp_cents: matchedMaker.tp_cents,
          sl_cents: adoptedSlCents,
          scale_out_50: adoptedScaleOut,
          entry_is_maker: true,
        });
        if (
          !hasMatchingPrimaryTradeNearby({
            mode: cfg.mode,
            ticker: ep.ticker,
            side: ep.side,
            isSell: false,
            priceCents: adoptedEntry,
            createdMs: checkNow,
            userId: this.userId,
          })
        ) {
          recordTrade({
            mode: cfg.mode,
            ticker: ep.ticker,
            side: ep.side,
            contracts: ep.contracts,
            price_cents: adoptedEntry,
            cost_usd: Number(((ep.contracts * adoptedEntry) / 100).toFixed(2)),
            ...(matchedMaker.order_id ? { order_id: matchedMaker.order_id } : {}),
            ...(matchedMaker.client_order_id ? { client_order_id: matchedMaker.client_order_id } : {}),
            reason: `Orden Smart Maker llenada en vuelo y adoptada por el bot (TP +${matchedMaker.tp_cents}¢ / SL -${matchedMaker.sl_cents}¢)`,
            status: "executed",
            user_id: this.userId,
          });
        }
        logEvent(
          "INFO",
          `🔄 Orden Maker llenada en vuelo adoptada por el bot: ${ep.contracts}x ${ep.side.toUpperCase()} en ${ep.ticker} @ ${adoptedEntry}¢ (TP +${matchedMaker.tp_cents}¢ / SL -${matchedMaker.sl_cents}¢ activos).`,
          this.userId
        );
        changed = true;
        continue;
      }
      this.openPositions[ep.ticker] = {
        side: ep.side,
        entry_cents: ep.entry_cents,
        contracts: ep.contracts,
        external: true,
        ...(ep.exact_contracts !== undefined ? { _exact_contracts: ep.exact_contracts } : {}),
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
      if (this.isTickerOrderInFlight(ep.ticker)) continue;
      const cur = this.openPositions[ep.ticker];
      if (!cur) continue;
      const sameSide = cur.side === ep.side;
      // Ignore lagging Kalshi /positions replica bounce upward within 3s of a partial bot exit (#2420/#2422)
      if (
        sameSide &&
        ep.contracts > cur.contracts &&
        cur._last_bot_exit_ms &&
        Date.now() - cur._last_bot_exit_ms < 3_000
      ) {
        continue;
      }
      const prevContracts = cur.contracts;
      const prevEntry = cur.entry_cents;
      if (sameSide && cur.scale_out_50 && ep.contracts > 0 && ep.contracts < prevContracts) {
        // Remember pre-sync initial contracts so `tryReconcileFilledTpOrder` knows TP1 was a 50% scale-out and NEVER deletes the remaining Runner!
        cur._scale_out_initial_contracts = Math.max(prevContracts, cur._scale_out_initial_contracts || 0);
      }
      cur.side = ep.side;
      cur.contracts = ep.contracts;
      if (ep.exact_contracts !== undefined) {
        cur._exact_contracts = ep.exact_contracts;
      }
      if (!sameSide) {
        cur.entry_cents = ep.entry_cents;
        cur.trail_armed = false;
        cur.be_armed = false;
        cur.runner_100c = false;
        cur.scale_out_50 = false;
        delete cur.tp_order_id;
        delete cur.tp_price;
        delete cur._tp_order_contracts;
        delete cur._scale_out_initial_contracts;
      } else if (ep.entry_cents > 0 && cur.external) {
        cur.entry_cents = ep.entry_cents;
        // If manual scale-in shifted average entry by >=3¢, reset BE/TRAIL flags for the new cost basis
        if (ep.contracts > prevContracts && Math.abs(ep.entry_cents - prevEntry) >= 3) {
          cur.trail_armed = false;
          cur.be_armed = false;
        }
      }
      // If `scale_out_50` TP1 order filled on Kalshi (dropping `prevContracts -> ep.contracts`), reconcile TP1 immediately so Runner 100¢ arms right now!
      if (sameSide && cur.scale_out_50 && cur.tp_order_id && ep.contracts > 0 && ep.contracts < prevContracts) {
        const reconciledScaleOut = await this.tryReconcileFilledTpOrder(client, cfg, ep.ticker, cur, cur.tp_order_id).catch(() => null);
        if (reconciledScaleOut) {
          changed = true;
          continue;
        }
      }
      savePosition(cfg.mode, ep.ticker, cur.side, cur.entry_cents || ep.entry_cents, cur.contracts, {
        user_id: this.userId,
        tp_order_id: cur.tp_order_id || "",
        tp_price: cur.tp_price || 0,
        tp_cents: cur.tp_cents,
        sl_cents: cur.sl_cents,
        trail_armed: Boolean(cur.trail_armed),
        be_armed: Boolean(cur.be_armed),
        is_external: Boolean(cur.external),
        is_endgame: Boolean(cur.is_endgame),
        runner_100c: Boolean(cur.runner_100c),
        scale_out_50: Boolean(cur.scale_out_50),
        tp_order_contracts: cur._tp_order_contracts,
        scale_out_initial_contracts: cur._scale_out_initial_contracts,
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

  async syncKalshiHistory(
    client: KalshiClient,
    cfg: BotConfig,
    force = false,
    opts: { manualResyncIfEmpty?: boolean } = {}
  ): Promise<number> {
    const nowTs = Date.now() / 1000;
    if (!force && nowTs - this.lastSettlementSync < 15) return 0;
    this.lastSettlementSync = nowTs;

    let sinceMs = this.isAdminDemoShadow
      ? this.adminDemoShadowHistorySinceMs
      : parseIsoMs(cfg.settlements_since_ts);
    if (opts.manualResyncIfEmpty && getRecentTrades(1, this.userId, cfg.mode).length === 0) {
      // Explicit user click on "Sincronizar Kalshi" while local table is empty (e.g. right after "Limpiar"):
      // re-import clean last-24h Kalshi fills & settlements on demand without disturbing background sync behavior.
      const oneDayAgoIso = new Date(Date.now() - 24 * 3600_000).toISOString();
      const oneDayAgoMs = Date.parse(oneDayAgoIso);
      if (sinceMs === null || sinceMs > oneDayAgoMs) {
        sinceMs = oneDayAgoMs;
        if (!this.isAdminDemoShadow) saveConfig({ settlements_since_ts: oneDayAgoIso }, this.userId);
      }
    } else if (sinceMs === null) {
      // Default to 7-day lookback instead of discarding prior LIVE trades on first sync / restart
      const sevenDaysAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
      sinceMs = Date.parse(sevenDaysAgo);
      if (!this.isAdminDemoShadow) saveConfig({ settlements_since_ts: sevenDaysAgo }, this.userId);
    }

    const series = (cfg.series_ticker || "KXBTC15M").toUpperCase();
    const allowedHistorySeries = Array.from(new Set([...ALL_KALSHI_15M_TICKERS, series]));
    const [fillsRes, settlesRes] = await Promise.allSettled([
      client.getFills(80),
      client.getSettlements(50),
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
      weightedExactCentsSum: number;
      weightedYesCentsSum: number;
      weightedNoCentsSum: number;
      fillIds: string[];
      createdIso: string;
      createdMs: number | null;
    }

    const fillGroups = new Map<string, AggFillGroup>();
    for (const fl of fills) {
      const tk = String(fl.ticker || fl.market_ticker || "").trim();
      if (!tk || !isSupported15mMarketTicker(tk, allowedHistorySeries)) continue;

      const fillIso = String(fl.created_time || fl.ts || "").trim();
      const fillMs = parseIsoMs(fillIso);
      if (fillMs !== null && fillMs <= sinceMs) continue;

      const fillId = String(fl.trade_id || fl.fill_id || "").trim();
      const orderId = String(fl.order_id || "").trim();
      const clientOid = String(fl.client_order_id || "").trim();

      // Skip individual fills already recorded anywhere (client_order_id, order_id, or fill_ids),
      // EXCEPT allow knownTp orders to aggregate all fills so partial TP Maker snapshots (#1006/#1010) self-heal!
      const isKnownTpOrder = Boolean(orderId && this.knownTpOrders.has(orderId));
      if (!isKnownTpOrder && fillId && hasTradeRefRecorded(cfg.mode, fillId, this.userId)) continue;
      if (!isKnownTpOrder && clientOid && hasTradeRefRecorded(cfg.mode, clientOid, this.userId)) continue;

      const action = String(fl.action || "buy").toLowerCase();
      const isSell = action === "sell";
      const rawCnt = fl.count_fp != null && Number(fl.count_fp) > 0 ? Number(fl.count_fp) : Number(fl.count ?? 1);
      const cnt = Math.max(1, Math.round(Number.isFinite(rawCnt) ? rawCnt : 1));

      const pxNorm = extractFillPricesCents(fl);
      const side = pxNorm.reportedSide;
      const pxCents = pxNorm.reportedPriceCents;
      const exactPxCents = pxNorm.reportedExactCents;
      const effectiveFillId = fillId || `fill_${tk}_${fillIso}_${cnt}_${pxCents}`;
      const groupKey = orderId ? `oid::${orderId}::${side}::${isSell ? "S" : "B"}` : `fid::${effectiveFillId}`;

      const prev = fillGroups.get(groupKey);
      if (prev) {
        prev.totalContracts += cnt;
        prev.weightedCentsSum += cnt * pxCents;
        prev.weightedExactCentsSum += cnt * exactPxCents;
        prev.weightedYesCentsSum += cnt * pxNorm.yesPriceCents;
        prev.weightedNoCentsSum += cnt * pxNorm.noPriceCents;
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
          weightedExactCentsSum: cnt * exactPxCents,
          weightedYesCentsSum: cnt * pxNorm.yesPriceCents,
          weightedNoCentsSum: cnt * pxNorm.noPriceCents,
          fillIds: [effectiveFillId],
          createdIso: fillIso,
          createdMs: fillMs,
        });
      }
    }

    // Sort aggregated fill groups oldest-first (Kalshi /portfolio/fills returns newest-first!) so BUY entries
    // are always recorded into tradesList BEFORE closing SELL fills, ensuring exact realized PnL calculation!
    const orderedFillGroups = Array.from(fillGroups.values()).sort((a, b) => {
      const ma = a.createdMs ?? 0;
      const mb = b.createdMs ?? 0;
      if (ma !== mb) return ma - mb;
      if (a.isSell !== b.isSell) return a.isSell ? 1 : -1;
      return 0;
    });

    for (const grp of orderedFillGroups) {
      const avgPxCents = Math.max(1, Math.min(99, Math.round(grp.weightedCentsSum / Math.max(1, grp.totalContracts))));
      const avgExactPxCents = Math.max(0.01, Math.min(99.99, grp.weightedExactCentsSum / Math.max(1, grp.totalContracts)));
      const avgYesCents = Math.max(1, Math.min(99, Math.round(grp.weightedYesCentsSum / Math.max(1, grp.totalContracts))));
      const avgNoCents = Math.max(1, Math.min(99, Math.round(grp.weightedNoCentsSum / Math.max(1, grp.totalContracts))));

      // If order_id belongs to a bot-placed resting TP Maker order, reconcile it on the
      // ORIGINAL position side with real Maker PnL (fixes Kalshi V2 unified-book `no (SELL)` inversion
      // AND upgrades partial 1x/3x TP Maker snapshots like #1006/#1010 once all fills settle).
      const knownTp = grp.orderId ? this.knownTpOrders.get(grp.orderId) : undefined;
      if (knownTp) {
        const exitPx = knownTp.side === "yes" ? avgYesCents : avgNoCents;
        const diffTp = exitPx - knownTp.entry_cents;
        const activePosPre = this.openPositions[grp.ticker];
        const entryWasMaker = Boolean(knownTp.entry_is_maker ?? activePosPre?.entry_is_maker);
        const { feesUsd: feesTp, netUsd: pnlTp } = calcNetClosePnlUsd(
          knownTp.entry_cents,
          exitPx,
          grp.totalContracts,
          true,
          entryWasMaker
        );
        const payTp = Number(((exitPx * grp.totalContracts) / 100).toFixed(2));
        const activePos = this.openPositions[grp.ticker];
        const initialScaleTotal = activePos
          ? Math.max(activePos.contracts, activePos._scale_out_initial_contracts || 0)
          : 0;
        const isPartialScaleOutSync = Boolean(
          activePos &&
            activePos.tp_order_id === grp.orderId &&
            (Boolean(activePos.scale_out_50 || knownTp.scale_out_50) && initialScaleTotal > grp.totalContracts)
        );
        const tpLabelSync = isPartialScaleOutSync || knownTp.scale_out_50 ? "TAKE PROFIT 50% MAKER" : "TAKE PROFIT MAKER";
        const tpReason = `${tpLabelSync} ${diffTp >= 0 ? "+" : ""}${diffTp}¢ | Entrada ${knownTp.entry_cents}¢ -> Salida ${exitPx}¢ | Cobro $${payTp.toFixed(2)} | Fees ~$${feesTp.toFixed(2)} | PnL neto ${pnlTp >= 0 ? "+" : ""}${pnlTp.toFixed(2)} USD`;
        if (hasTradeRefRecorded(cfg.mode, grp.orderId, this.userId)) {
          if (
            reconcileRecordedTpTradeByOrderId({
              mode: cfg.mode,
              orderId: grp.orderId,
              totalContracts: grp.totalContracts,
              exitCents: exitPx,
              pnlUsd: pnlTp,
              reason: tpReason,
              fillIds: grp.fillIds,
              userId: this.userId,
            })
          ) {
            syncedCount++;
          }
          continue;
        }
        recordTrade({
          mode: cfg.mode,
          ticker: grp.ticker,
          side: isPartialScaleOutSync || knownTp.scale_out_50 ? `${knownTp.side} (TP 50%)` : `${knownTp.side} (TP)`,
          contracts: grp.totalContracts,
          price_cents: exitPx,
          cost_usd: 0.0,
          client_order_id: grp.orderId,
          order_id: grp.orderId,
          fill_ids: grp.fillIds,
          reason: tpReason,
          status: "filled",
          pnl_usd: pnlTp,
          user_id: this.userId,
          created_at: grp.createdIso || undefined,
        });
        this.recordSeriesOutcome(grp.ticker, "WIN_OR_PROTECTED");
        if (activePos && activePos.tp_order_id === grp.orderId) {
          if (!isPartialScaleOutSync && grp.totalContracts >= activePos.contracts) {
            this.markTickerRecentlyExited(grp.ticker);
            delete this.openPositions[grp.ticker];
            deletePosition(cfg.mode, grp.ticker, this.userId);
            this.lastCloseTs[grp.ticker] = Date.now() / 1000;
          } else {
            const remSync =
              isPartialScaleOutSync && activePos.contracts > 0 && activePos.contracts <= initialScaleTotal - grp.totalContracts
                ? activePos.contracts
                : Math.max(1, (isPartialScaleOutSync ? initialScaleTotal : activePos.contracts) - grp.totalContracts);
            const armRunner = Boolean(activePos.scale_out_50 || knownTp.scale_out_50 || activePos.runner_100c);
            activePos.contracts = remSync;
            activePos._last_bot_exit_ms = Date.now();
            delete activePos.tp_order_id;
            delete activePos.tp_price;
            delete activePos._tp_order_contracts;
            delete activePos._scale_out_initial_contracts;
            activePos._tp_recorded_fills = 0;
            if (armRunner) {
              activePos.runner_100c = true;
              activePos.scale_out_50 = false;
              activePos.be_armed = true;
              activePos.trail_armed = false;
              activePos.tp_cents = 0;
            }
            savePosition(cfg.mode, grp.ticker, activePos.side, activePos.entry_cents, remSync, {
              user_id: this.userId,
              tp_order_id: "",
              tp_price: 0,
              tp_cents: activePos.tp_cents,
              sl_cents: activePos.sl_cents,
              trail_armed: Boolean(activePos.trail_armed),
              be_armed: Boolean(activePos.be_armed),
              is_external: Boolean(activePos.external),
              is_endgame: Boolean(activePos.is_endgame),
              runner_100c: Boolean(activePos.runner_100c),
              scale_out_50: Boolean(activePos.scale_out_50),
              entry_is_maker: Boolean(activePos.entry_is_maker),
            });
            this.lastCloseTs[grp.ticker] = Date.now() / 1000;
          }
        }
        logEvent(
          "TRADE",
          `${tpLabelSync} ${diffTp >= 0 ? "+" : ""}${diffTp}¢ en ${grp.ticker} (${grp.totalContracts}x ${knownTp.side.toUpperCase()} vendido @ ${exitPx}¢ | PnL neto ${pnlTp >= 0 ? "+" : ""}${pnlTp.toFixed(2)} USD)`,
          this.userId
        );
        syncedCount++;
        continue;
      }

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

      const costUsd = grp.isSell ? 0.0 : Number(((grp.totalContracts * avgExactPxCents) / 100).toFixed(2));
      const isHistorical = grp.createdMs !== null && Date.now() - grp.createdMs > 90_000;
      const primaryRef = grp.clientOrderId || grp.orderId || grp.fillIds[0];

      let recordSide = grp.isSell ? `${grp.side} (SELL)` : grp.side;
      let recordPxCents = avgPxCents;
      let recordPnlUsd = 0.0;
      let recordReason = `Sincronizado Kalshi ${cfg.mode.toUpperCase()} (${grp.isSell ? "Venta" : "Compra"} · ${grp.isMaker ? "Maker" : "Taker"})`;

      let skipPhantomOpeningSell = false;
      if (grp.isSell) {
        const basis = findOpenEntryBasisForTicker(cfg.mode, grp.ticker, this.userId);
        const fallbackPos = this.openPositions[grp.ticker];
        const origSide = basis?.side ?? fallbackPos?.side;
        const origEntry = basis?.avgEntryCents ?? (fallbackPos ? Math.trunc(fallbackPos.entry_cents) : 0);
        const entryIsMaker = basis?.entryIsMaker ?? Boolean(fallbackPos?.entry_is_maker);
        if (origSide && origEntry >= 1 && origEntry <= 99) {
          const exitPx = origSide === "yes" ? avgYesCents : avgNoCents;
          const closedQty = basis ? Math.min(grp.totalContracts, basis.remainingContracts) : grp.totalContracts;
          const diffSell = exitPx - origEntry;
          if (
            fallbackPos &&
            fallbackPos.side === origSide &&
            grp.side !== origSide &&
            Math.abs(diffSell) <= 1 &&
            fallbackPos.opened_at_ms &&
            Math.abs((grp.createdMs ?? Date.now()) - fallbackPos.opened_at_ms) < 25_000
          ) {
            skipPhantomOpeningSell = true;
          } else {
            const { netUsd } = calcNetClosePnlUsd(origEntry, exitPx, closedQty, grp.isMaker, entryIsMaker);
            recordSide = `${origSide} (SELL)`;
            recordPxCents = exitPx;
            recordPnlUsd = netUsd;
            recordReason = `Sincronizado Kalshi ${cfg.mode.toUpperCase()} (Venta · ${grp.isMaker ? "Maker" : "Taker"} · ${diffSell >= 0 ? "+" : ""}${diffSell}¢: ${origEntry}¢ -> ${exitPx}¢ | PnL neto ${netUsd >= 0 ? "+" : ""}${netUsd.toFixed(2)} USD)`;
          }
        }
      }
      if (skipPhantomOpeningSell) continue;

      recordTrade({
        mode: cfg.mode,
        ticker: grp.ticker,
        side: recordSide,
        contracts: grp.totalContracts,
        price_cents: recordPxCents,
        cost_usd: costUsd,
        client_order_id: primaryRef,
        order_id: grp.orderId || undefined,
        fill_ids: grp.fillIds,
        reason: recordReason,
        status: "filled",
        pnl_usd: recordPnlUsd,
        user_id: this.userId,
        created_at: grp.createdIso || undefined,
        silent: isHistorical,
      });
      syncedCount++;
    }

    // 2. Sync market settlements (win/loss expiration payouts)
    let historicalSettleCount = 0;
    for (const st of settlements) {
      const tk = String(st.ticker || "");
      if (!isSupported15mMarketTicker(tk, allowedHistorySeries) || hasSettlementRecorded(cfg.mode, tk, this.userId)) {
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
      const rawMarketResultPre = String(st.market_result || st.result || "").trim().toLowerCase();
      if (!this.isAdminDemoShadow && (rawMarketResultPre === "yes" || rawMarketResultPre === "no")) {
        resolveHoldToSettlementOutcomeForAllUsers(tk, rawMarketResultPre === "yes" ? 1 : 0, {
          settledAt: stIso || undefined,
          resolutionSource: "kalshi_settlement",
          userId: this.userId,
        });
      }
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
      const useTotalRoundAccounting = pairedF >= 0.5 && Math.abs(prevClosedPnl) < 0.01;
      const displayPayoutUsd = useTotalRoundAccounting
        ? Number((totalPayoutCents / 100).toFixed(2))
        : Number((revenueCents / 100).toFixed(2));
      const effCostUsd =
        pairedF < 0.01
          ? Number((costCents / 100).toFixed(2))
          : useTotalRoundAccounting
          ? Number(((costCents / 100) + feeUsd).toFixed(2))
          : Math.max(0, Number(((revenueCents / 100) - pnlUsd).toFixed(2)));
      const won = pairedF >= 0.5 && Math.abs(pnlUsd) >= 0.01 ? pnlUsd > 0 : revenueCents > 0;
      const tag = won ? "SETTLE WIN" : "SETTLE LOSS";
      const isHistorical = Date.now() - stMs > 120_000;

      recordTrade({
        mode: cfg.mode,
        ticker: tk,
        side: `${side} (${tag})`,
        contracts: cnt,
        price_cents: won ? 100 : 0,
        cost_usd: 0.0,
        reason: `LIQUIDACIÓN KALSHI (${won ? "GANADA" : "PERDIDA"}) | Cobro $${displayPayoutUsd.toFixed(2)} | Costo $${effCostUsd.toFixed(2)} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD`,
        pnl_usd: pnlUsd,
        user_id: this.userId,
        created_at: stIso || undefined,
        silent: isHistorical,
        fee_usd: feeUsd,
        fee_source: "exchange",
      });
      syncedCount++;
      this.settledOrClosedTickers.set(tk, Date.now());
      const rawMarketResult = String(st.market_result || st.result || "").trim().toLowerCase();
      const mlOutcomeYes: 0 | 1 | null =
        rawMarketResult === "yes"
          ? 1
          : rawMarketResult === "no"
          ? 0
          : (side === "yes" && won) || (side === "no" && !won)
          ? 1
          : 0;
      if (mlOutcomeYes !== null) {
        resolveMlDatasetOutcome(tk, mlOutcomeYes, "kalshi_settlement");
        if (!this.isAdminDemoShadow && Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0) {
          recordActualExitForHoldToSettlementShadow(this.userId, {
            mode: cfg.mode,
            ticker: tk,
            side,
            exitType: "SETTLE",
            exitPriceCents: won ? 100 : 0,
            closedContracts: cnt,
            pnlUsd,
            feesUsd: feeUsd,
            closedAt: stIso || undefined,
            forceClose: true,
          });
          resolveHoldToSettlementOutcomeForAllUsers(tk, mlOutcomeYes, {
            settledAt: stIso || undefined,
            resolutionSource: "kalshi_settlement",
            alsoCloseUnclosedAsSettle: true,
            userId: this.userId,
          });
        }
        const settledShadow = this.panicFadeTracker.resolveSettlement(
          tk,
          mlOutcomeYes,
          Number(cfg.cooldown_markets_after_loss ?? 3),
          Date.now()
        );
        if (settledShadow > 0) {
          savePanicFadeShadowSignals(this.userId, this.panicFadeTracker.getSignalsReadonly());
        }
        this.quantShadowSim.resolveTicker(tk, mlOutcomeYes);
      }
      if (this.openPositions[tk]) {
        delete this.openPositions[tk];
        deletePosition(cfg.mode, tk, this.userId);
      }
      if (!isHistorical && (won || pnlUsd >= 0)) {
        this.recordSeriesOutcome(tk, "WIN_OR_PROTECTED");
      }
      if (isHistorical) {
        historicalSettleCount++;
      } else {
        logEvent("TRADE", `${tag} en ${tk}: ${cnt}x ${side.toUpperCase()} | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD`, this.userId);
      }
    }
    if (historicalSettleCount > 0) {
      logEvent(
        "INFO",
        `Historial Kalshi sincronizado: ${historicalSettleCount} liquidación(es) previas importadas sin alertas repetidas.`,
        this.userId
      );
    }

    deduplicateTrades(this.userId, cfg.mode);
    return syncedCount;
  }

  async syncSettlements(client: KalshiClient, cfg: BotConfig): Promise<void> {
    await this.syncKalshiHistory(client, cfg, false);
  }

  private captureMlSnapshotFromAnalysis(
    seriesTicker: string,
    ticker: string,
    closeIso: string | null,
    targetPrice: number | null,
    yesIsAbove: boolean | null,
    minutesLeft: number,
    analysis: any,
    cfg: Pick<
      BotConfig,
      | "min_edge_cents"
      | "max_spread_cents"
      | "min_price_cents"
      | "max_price_cents"
      | "sl_cents"
      | "tp_cents"
      | "strike_shield_enabled"
    >,
    orderbook?: OrderbookLevelsLike | null,
    extra?: { lastPriceCents?: number | null; obSource?: string | null }
  ): void {
    // Never let the parallel Admin Demo Shadow worker write Kalshi Demo orderbooks into the LIVE ML dataset
    if (this.isAdminDemoShadow) return;
    if (!ML_LIQUID_CAPTURE_SERIES.has(String(seriesTicker || "").trim().toUpperCase())) return;
    const capturedAtMs = Date.now();
    const closeMs = closeIso ? parseIsoMs(closeIso) : null;
    const secondsLeft = closeMs !== null ? (closeMs - capturedAtMs) / 1000 : minutesLeft * 60;
    const phase = resolveMlPhaseBucket(secondsLeft / 60);
    if (!phase) return;
    if (!ticker || !targetPrice || targetPrice <= 0 || yesIsAbove === null) return;
    const feats = analysis?.ml_features;
    const pm = analysis?.prob_models;
    const spotPx = Number(analysis?.price ?? 0);
    if (!Array.isArray(feats) || feats.length !== 14 || !pm || spotPx <= 0) return;
    // Quotes: live orderbook first (freshest executable prices), analysis
    // passthrough second (it already fell back to the market object's bid/ask
    // fields), complement derivation last (yes_ask = 100 - no_bid, the
    // exchange's own binary identity).
    const {
      quotes,
      quote_source: resolvedQuoteSource,
      coherence_repairs: coherenceRepairs,
    } = resolveMlSnapshotQuotes(analysis, orderbook);
    const quoteSource =
      resolvedQuoteSource === "empty" && extra?.obSource === "http_error"
        ? "http_error"
        : resolvedQuoteSource;
    if (
      !shouldCaptureMlLiquidSnapshot(seriesTicker, quotes, quoteSource) ||
      shouldSkipMlPinnedOrClosedBook(phase, quotes, quoteSource, extra?.lastPriceCents ?? null)
    ) {
      return;
    }
    if (phase === "late") {
      const prevLateCount = this.lateMlSampleCountByRound.get(ticker) || 0;
      if (prevLateCount >= ML_LATE_MAX_SAMPLES_PER_ROUND) {
        return;
      }
      this.lateMlSampleCountByRound.set(ticker, prevLateCount + 1);
      if (this.lateMlSampleCountByRound.size > 500) {
        const oldestTk = this.lateMlSampleCountByRound.keys().next().value;
        if (oldestTk !== undefined) this.lateMlSampleCountByRound.delete(oldestTk);
      }
    }
    // Cache only the lightweight analysis + numeric risk fields needed by the late
    // sampler (strips candles_tail and never retains credentials/PEMs in memory).
    this.lastMlAnalysisByTicker.set(ticker, {
      seriesTicker,
      closeIso,
      targetPrice,
      yesIsAbove,
      capturedAtMs: Date.now(),
      analysis: {
        ml_features: [...feats],
        prob_models: {
          ensemble: Number(pm.ensemble ?? 0.5),
          gbm_classic: Number(pm.gbm_classic ?? 0.5),
          parkinson_drift: Number(pm.parkinson_drift ?? 0.5),
          student_t_jumps: Number(pm.student_t_jumps ?? 0.5),
          mean_reversion_ou: Number(pm.mean_reversion_ou ?? 0.5),
        },
        price: spotPx,
        decision: String(analysis?.decision || "wait"),
        fair_yes_cents: Number.isFinite(analysis?.fair_yes_cents) ? Number(analysis.fair_yes_cents) : null,
        fair_no_cents: Number.isFinite(analysis?.fair_no_cents) ? Number(analysis.fair_no_cents) : null,
        ml_filter_reason: analysis?.ml_filter_reason ? String(analysis.ml_filter_reason) : null,
        reason: analysis?.reason ? String(analysis.reason) : null,
        ml_filter_blocked: Boolean(analysis?.ml_filter_blocked),
        kelly_contracts: Math.max(0, Math.trunc(Number(analysis?.kelly_contracts ?? 0))),
        phase_sl_cents: Number.isFinite(analysis?.phase_sl_cents) ? Number(analysis.phase_sl_cents) : null,
        phase_tp_cents: Number.isFinite(analysis?.phase_tp_cents) ? Number(analysis.phase_tp_cents) : null,
        endgame_cushion_atr: Number.isFinite(analysis?.endgame_cushion_atr) ? Number(analysis.endgame_cushion_atr) : null,
        spread_cents: Number.isFinite(analysis?.spread_cents) ? Number(analysis.spread_cents) : null,
        day_volatility_pct: Number.isFinite(analysis?.day_volatility_pct) ? Number(analysis.day_volatility_pct) : null,
        day_volatility_sample_minutes: Number.isFinite(analysis?.day_volatility_sample_minutes)
          ? Number(analysis.day_volatility_sample_minutes)
          : null,
        regime: typeof analysis?.regime === "string" ? analysis.regime : null,
        qdi_vol_burst_ratio: Number.isFinite(analysis?.quant_decision?.ivRv?.volBurstRatio)
          ? Number(analysis.quant_decision.ivRv.volBurstRatio)
          : null,
        yes_bid: null,
        yes_ask: null,
        no_bid: null,
        no_ask: null,
      },
      cfg: {
        min_edge_cents: Number(cfg.min_edge_cents ?? 0),
        max_spread_cents: Number(cfg.max_spread_cents ?? 0),
        min_price_cents: Number(cfg.min_price_cents ?? 0),
        max_price_cents: Number(cfg.max_price_cents ?? 0),
        sl_cents: Number(cfg.sl_cents ?? 0),
        tp_cents: Number(cfg.tp_cents ?? 0),
        strike_shield_enabled: Number(cfg.strike_shield_enabled ?? 0),
      },
    });
    if (this.lastMlAnalysisByTicker.size > 100) {
      const oldestKey = this.lastMlAnalysisByTicker.keys().next().value;
      if (oldestKey) this.lastMlAnalysisByTicker.delete(oldestKey);
    }
    const decision = String(analysis?.decision || "wait");
    const executablePrice =
      decision === "yes"
        ? quotes.yes_ask
        : decision === "no"
        ? quotes.no_ask
        : null;
    const fairYesCents = Number.isFinite(analysis?.fair_yes_cents) ? Number(analysis.fair_yes_cents) : null;
    const fairNoCents = Number.isFinite(analysis?.fair_no_cents) ? Number(analysis.fair_no_cents) : null;
    const netEvYes =
      fairYesCents !== null && quotes.yes_ask !== null
        ? Number((fairYesCents - quotes.yes_ask - kalshiTakerFeeCents(quotes.yes_ask)).toFixed(2))
        : null;
    const netEvNo =
      fairNoCents !== null && quotes.no_ask !== null
        ? Number((fairNoCents - quotes.no_ask - kalshiTakerFeeCents(quotes.no_ask)).toFixed(2))
        : null;
    const yesBidDepth = orderbook?.yes_levels?.[0]?.[1] ?? null;
    const noBidDepth = orderbook?.no_levels?.[0]?.[1] ?? null;
    const yesAskDepth = orderbook?.no_levels?.[0]?.[1] ?? null;
    const noAskDepth = orderbook?.yes_levels?.[0]?.[1] ?? null;
    const blockingFilter =
      decision === "wait"
        ? String(analysis?.ml_filter_reason || analysis?.reason || "wait_without_reason")
        : analysis?.ml_filter_blocked
        ? String(analysis?.ml_filter_reason || "ml_ev_filter")
        : null;
    const storedSnapshot = recordMlDatasetSnapshot({
      ticker,
      series_ticker: seriesTicker,
      round_id: ticker,
      phase_bucket: phase,
      close_time: closeIso || null,
      captured_at: new Date(capturedAtMs).toISOString(),
      target_price: targetPrice,
      yes_is_above: yesIsAbove,
      spot_price: spotPx,
      features: feats,
      model_probs: {
        ensemble: Number(pm.ensemble ?? 0.5),
        gbm_classic: Number(pm.gbm_classic ?? 0.5),
        parkinson_drift: Number(pm.parkinson_drift ?? 0.5),
        student_t_jumps: Number(pm.student_t_jumps ?? 0.5),
        mean_reversion_ou: Number(pm.mean_reversion_ou ?? 0.5),
      },
      bot_decision: decision,
      decision_evaluation: {
        decision,
        blocking_filter: blockingFilter,
        blocking_filter_category: classifyMlBlockingFilter(blockingFilter, Boolean(analysis?.ml_filter_blocked)),
        net_ev_yes_cents: netEvYes,
        net_ev_no_cents: netEvNo,
        executable_price_cents: executablePrice,
        requested_contracts: Math.max(0, Math.trunc(Number(analysis?.kelly_contracts ?? 0))),
        min_edge_cents: Number(cfg.min_edge_cents ?? 0),
        max_spread_cents: Number(cfg.max_spread_cents ?? 0),
        min_price_cents: Number(cfg.min_price_cents ?? 0),
        max_price_cents: Number(cfg.max_price_cents ?? 0),
        stop_loss_cents: Number(analysis?.phase_sl_cents ?? cfg.sl_cents ?? 0),
        target_cents: Number(analysis?.phase_tp_cents ?? cfg.tp_cents ?? 0),
        minutes_left: Number((secondsLeft / 60).toFixed(4)),
        strike_shield_enabled: Number(cfg.strike_shield_enabled ?? 0) === 1,
        strike_shield_cushion_atr: Number.isFinite(analysis?.endgame_cushion_atr)
          ? Number(analysis.endgame_cushion_atr)
          : null,
        ml_filter_blocked: Boolean(analysis?.ml_filter_blocked),
      },
      seconds_left: Number(secondsLeft.toFixed(3)),
      quotes,
      last_price_cents: extra?.lastPriceCents ?? null,
      quote_source: quoteSource,
      spread_cents:
        decision === "yes" && quotes.yes_bid !== null && quotes.yes_ask !== null
          ? quotes.yes_ask - quotes.yes_bid
          : decision === "no" && quotes.no_bid !== null && quotes.no_ask !== null
          ? quotes.no_ask - quotes.no_bid
          : Number.isFinite(analysis?.spread_cents)
          ? Number(analysis.spread_cents)
          : null,
      executable_price_cents: executablePrice,
      executable_yes_cents: quotes.yes_ask,
      executable_no_cents: quotes.no_ask,
      top_yes_bid_depth: yesBidDepth,
      top_yes_ask_depth: yesAskDepth,
      top_no_bid_depth: noBidDepth,
      top_no_ask_depth: noAskDepth,
      recent_trade_flow: null,
      fair_yes_cents: fairYesCents,
      fair_no_cents: fairNoCents,
      net_ev_yes_cents: netEvYes,
      net_ev_no_cents: netEvNo,
      day_volatility_pct: Number.isFinite(analysis?.day_volatility_pct) ? Number(analysis.day_volatility_pct) : null,
      day_volatility_sample_minutes: Number.isFinite(analysis?.day_volatility_sample_minutes)
        ? Number(analysis.day_volatility_sample_minutes)
        : null,
      regime: typeof analysis?.regime === "string" ? analysis.regime : null,
    });
    // Per-cause invalid-price log (throttled: at most once per 10 min per
    // ticker + reason, so a dead book cannot flood the log every tick). The
    // hourly ERROR counter in recordMlDatasetSnapshot stays as the hard gate.
    const runtimeSnapCfg = this.getRuntimeConfig();
    if (
      storedSnapshot.inserted &&
      !storedSnapshot.record.price_valid &&
      shouldLogMlInvalidSnapshotWarning({
        mode: runtimeSnapCfg.mode,
        quoteSource,
        invalidReason: storedSnapshot.record.invalid_reason,
        isPrimarySeries: String(seriesTicker || "").toUpperCase() === String(runtimeSnapCfg.series_ticker || "KXBTC15M").toUpperCase(),
      })
    ) {
      const logKey = `${ticker}:${storedSnapshot.record.invalid_reason || "invalid"}`;
      const lastLog = this.lastMlInvalidQuoteLogMs.get(logKey) || 0;
      if (Date.now() - lastLog >= 600_000) {
        this.lastMlInvalidQuoteLogMs.set(logKey, Date.now());
        if (this.lastMlInvalidQuoteLogMs.size > 500) {
          const oldestKey = this.lastMlInvalidQuoteLogMs.keys().next().value;
          if (oldestKey !== undefined) this.lastMlInvalidQuoteLogMs.delete(oldestKey);
        }
        const repairsNote =
          coherenceRepairs.length > 0
            ? ` [coherencia: ${coherenceRepairs
                .map((r) => `${r.leg} ${r.discarded_value}->${r.repaired_value ?? "null"}`)
                .join(", ")}]`
            : "";
        logEvent(
          "WARN",
          `ML snapshot inválido ${ticker} (${phase}, fuente ${quoteSource}): ${storedSnapshot.record.invalid_reason}${repairsNote}`,
          this.userId
        );
      }
    }
  }

  private async resolvePendingMlSnapshots(client: KalshiClient): Promise<void> {
    if (this.isAdminDemoShadow) return;
    const nowMs = Date.now();
    if (nowMs - this.lastMlResolveMs < 30_000) return;
    this.lastMlResolveMs = nowMs;
    try {
      const stats = await runMlOutcomeBackfillForClient(client, {
        limit: ML_BACKFILL_DEFAULTS.limit,
        maxProbes: ML_BACKFILL_DEFAULTS.maxProbes,
        maxResolutions: ML_BACKFILL_DEFAULTS.maxResolutions,
      });
      if (stats.recovered_stale_lock) {
        logEvent(
          "WARN",
          "ML backfill: se liberó un bloqueo colgado (>90s) de una pasada anterior y se reanudó el etiquetado.",
          this.userId
        );
      }
      if (stats.resolved > 0) {
        this.lastMlHeartbeatLogMs = nowMs;
        logEvent(
          "INFO",
          `ML backfill: ${stats.resolved} tickers etiquetados (${stats.resolved_tickers.join(", ")}); pendientes restantes ${stats.pending_remaining}; sin liquidar aún ${stats.skipped_not_settled.length}.`,
          this.userId
        );
      }
      if (stats.skipped_not_found && stats.skipped_not_found.length > 0) {
        this.lastMlHeartbeatLogMs = nowMs;
        logEvent(
          "INFO",
          `ML backfill: ${stats.skipped_not_found.length} ticker(s) marcados como no encontrados en Kalshi (HTTP 404 permanente): ${stats.skipped_not_found.join(", ")}.`,
          this.userId
        );
      }
      if (stats.timed_out) {
        this.lastMlHeartbeatLogMs = nowMs;
        logEvent(
          "WARN",
          `ML backfill: pasada truncada por timeout (${stats.probed} sondeados, ${stats.pending_remaining} pendientes); se reintentará en el próximo ciclo.`,
          this.userId
        );
      }
      if (stats.errors.length > 0) {
        this.lastMlHeartbeatLogMs = nowMs;
        const sampleErrs = stats.errors
          .slice(0, 2)
          .map((e) => `${e.ticker}: ${String(e.error || "").slice(0, 80)}`)
          .join(" | ");
        logEvent(
          "WARN",
          `ML backfill: ${stats.errors.length} tickers con error consultando liquidación Kalshi (${sampleErrs}); se reintentará.`,
          this.userId
        );
      } else if (
        stats.resolved === 0 &&
        stats.pending_remaining > 0 &&
        nowMs - this.lastMlHeartbeatLogMs >= 30 * 60_000
      ) {
        this.lastMlHeartbeatLogMs = nowMs;
        logEvent(
          "INFO",
          `ML backfill activo (sin cierres liquidados aún): ${stats.probed} sondeados, ${stats.skipped_not_settled.length} sin liquidar, ${stats.skipped_future_close} abiertos, ${stats.pending_remaining} pendientes.`,
          this.userId
        );
      }
      // Also resolve official $1/$0 market outcomes for pending Hold-to-Settlement Shadow pairs
      // (especially trades exited early via SL/TRAIL/HARVEST whose ticker may not have an open ML snapshot)
      const pendingH2sTickers = getPendingHoldToSettlementShadowTickers(this.userId, 6);
      let h2sErrCount = 0;
      let firstH2sErr = "";
      for (const h2sTk of pendingH2sTickers) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          const resp = await Promise.race([
            client.getMarket(h2sTk),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("h2s_probe_timeout_8000ms")), 8_000);
              if (timer && typeof (timer as any).unref === "function") (timer as any).unref();
            }),
          ]);
          const mkt = resp?.market || resp || null;
          const resStr = String(mkt?.result || "").trim().toLowerCase();
          if (resStr === "yes" || resStr === "no") {
            resolveHoldToSettlementOutcomeForAllUsers(h2sTk, resStr === "yes" ? 1 : 0, {
              resolutionSource: "kalshi_market_result",
              userId: this.userId,
            });
          }
        } catch (h2sErr: any) {
          h2sErrCount++;
          if (!firstH2sErr) {
            firstH2sErr = `${h2sTk}: ${String(h2sErr?.message || h2sErr || "error").slice(0, 80)}`;
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      if (h2sErrCount > 0) {
        logEvent(
          "WARN",
          `ML backfill (H2S Shadow): ${h2sErrCount} error(es) sondeando cierre (${firstH2sErr}); se reintentará.`,
          this.userId
        );
      }
    } catch (err: any) {
      const detail = String(err?.message || err || "error desconocido").slice(0, 180);
      logEvent("WARN", `ML backfill: fallo la pasada de etiquetado (${detail}); se reintentará.`, this.userId);
    }
  }

  /**
   * Lightweight late sampler: the full multi-series scan (analyzeMarket with
   * candle + spot fetches per series) takes far longer than the 90 s late
   * window to revisit every series, which is why only 2.68% of closed rounds
   * had a late snapshot. This sweep runs every 5 s, checks only the cached
   * active market per series (no HTTP on cache hit), and for rounds inside
   * their final 90 s reuses the last full-scan analysis while refreshing the
   * quotes from the live orderbook (WS/cache, ~0 ms). It never trades and
   * never blocks the tick — it only records dataset rows. The 5 s DB dedup
   * (ML_LATE_SNAPSHOT_INTERVAL_MS) bounds storage to ~18 late rows per round.
   */
  private async sampleMlLateSnapshots(
    client: KalshiClient,
    cfg: BotConfig,
    enabledSeriesList: string[]
  ): Promise<void> {
    if (process.env.NODE_ENV === "test" || this.isAdminDemoShadow) return;
    const nowMs = Date.now();
    if (nowMs - this.lastMlLateSampleMs < 5_000) return;
    this.lastMlLateSampleMs = nowMs;
    if (this.lastMlLateSampleByRoundMs.size > 500) {
      for (const [roundId, sampledMs] of this.lastMlLateSampleByRoundMs) {
        if (nowMs - sampledMs > 30 * 60_000) this.lastMlLateSampleByRoundMs.delete(roundId);
      }
    }
    for (const sCode of enabledSeriesList) {
      try {
        const mkt = await this.getActiveMarketFast(client, sCode, false);
        if (!mkt?.ticker) continue;
        const closeMs = parseIsoMs(mkt.close_time || mkt.expiration_time);
        if (!closeMs) continue;
        const secondsLeft = (closeMs - Date.now()) / 1000;
        if (!(secondsLeft > 0 && secondsLeft <= 90)) continue;
        const tk = String(mkt.ticker);
        const lastSample = this.lastMlLateSampleByRoundMs.get(tk) || 0;
        if (nowMs - lastSample < ML_LATE_MIN_SPACING_MS) continue;
        if ((this.lateMlSampleCountByRound.get(tk) || 0) >= ML_LATE_MAX_SAMPLES_PER_ROUND) continue;
        const cached = this.lastMlAnalysisByTicker.get(tk);
        if (!cached) continue;
        client.ensureWsStream([tk], () => this.triggerWsFillSync());
        const { summary: obS, source: obSource } = await client.getLiveOrderbookSummaryFast(tk, 3);
        this.lastMlLateSampleByRoundMs.set(tk, Date.now());
        if (obSource === "http_error") continue;
        // Strip stale early/mid quotes from cached.analysis so late snapshots
        // never mix a live late bid with a minutes-old opposite leg (which can
        // silently pass validation as a synthetic wide spread when uncrossed).
        const lateAnalysisFreshQuotesOnly = {
          ...cached.analysis,
          yes_bid: null,
          yes_ask: null,
          no_bid: null,
          no_ask: null,
        };
        this.captureMlSnapshotFromAnalysis(
          cached.seriesTicker,
          tk,
          cached.closeIso,
          cached.targetPrice,
          cached.yesIsAbove,
          secondsLeft / 60,
          lateAnalysisFreshQuotesOnly,
          cached.cfg,
          obS,
          {
            lastPriceCents: centsFromMarket(mkt, "last_price", "last_price_dollars"),
            obSource,
          }
        );
      } catch {
        // Best-effort collector: a failed late sample never breaks the tick.
      }
    }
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
    const nowMs = nowSec * 1000;
    if (this.settledOrClosedTickers.size > 80) {
      for (const [tk, tsMs] of this.settledOrClosedTickers.entries()) {
        if (nowMs - tsMs > 30 * 60_000) this.settledOrClosedTickers.delete(tk);
      }
    }
    if (this.recentlyExitedTickers.size > 40) {
      for (const [tk, tsMs] of this.recentlyExitedTickers.entries()) {
        if (nowMs - tsMs > 60_000) this.recentlyExitedTickers.delete(tk);
      }
    }
    if (this.recentlyOpenedTickers.size > 40) {
      for (const [tk, tsMs] of this.recentlyOpenedTickers.entries()) {
        if (nowMs - tsMs > 60_000) this.recentlyOpenedTickers.delete(tk);
      }
    }
    if (this.recentlyAttemptedMakerEntries.size > 20) {
      for (const [tk, rec] of this.recentlyAttemptedMakerEntries.entries()) {
        if (nowMs - rec.tsMs > 45_000) this.recentlyAttemptedMakerEntries.delete(tk);
      }
    }
    const quoteKeys = Object.keys(this.quotesByTicker);
    if (quoteKeys.length > 80) {
      for (const k of quoteKeys) {
        if (!this.openPositions[k] && nowMs - (this.quotesByTicker[k]?.updated_ms || 0) > 20 * 60_000) {
          delete this.quotesByTicker[k];
        }
      }
    }
    if (this.knownTpOrders.size > 40) {
      for (const [oid, entry] of this.knownTpOrders.entries()) {
        if (nowMs - entry.placed_at_ms > 2 * 3600_000) {
          this.knownTpOrders.delete(oid);
        }
      }
    }
    if (this.weekendBlockStates.size > 40) {
      for (const tk of Array.from(this.weekendBlockStates.keys())) {
        if (!this.openPositions[tk] && this.weekendBlockStates.size > 20) {
          this.weekendBlockStates.delete(tk);
        }
      }
    }
    if (this.weekendSlBreachedSinceMs.size > 20) {
      for (const [tk, tsMs] of this.weekendSlBreachedSinceMs.entries()) {
        if (!this.openPositions[tk] && nowMs - tsMs > 30 * 60_000) {
          this.weekendSlBreachedSinceMs.delete(tk);
        }
      }
    }
    if (this.weekendPendingPartialExit.size > 20) {
      for (const tk of Array.from(this.weekendPendingPartialExit)) {
        if (!this.openPositions[tk]) this.weekendPendingPartialExit.delete(tk);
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

      const cfg = this.getRuntimeConfig();
      const rawIntervalSec = Number(cfg.poll_interval_sec ?? 0.5);
      const intervalSec = Number.isFinite(rawIntervalSec) && rawIntervalSec > 0 ? Math.max(0.5, rawIntervalSec) : 0.5;
      let waitMs = Math.round(intervalSec * 1000);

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
        const isTransientNet =
          /\b(?:429|500|502|503|504)\b/.test(errStr) ||
          /too_many_requests|service unavailable|bad gateway|gateway timeout|cloudfront|econnreset|etimedout|fetch failed/i.test(
            errStr
          );
        errors++;
        const mainCfgForSilence = getConfig(this.userId);
        const suppressDemoLog = shouldSuppressDemoLogInLive({
          isAdminDemoShadow: this.isAdminDemoShadow,
          mainBotMode: mainCfgForSilence.mode,
          silenceEnabled: Number(mainCfgForSilence.sprint2_silence_demo_503_in_live ?? 1) !== 0,
          level: isTransientNet && errors <= 2 ? "INFO" : "ERROR",
          msg: errStr,
        });
        if (!suppressDemoLog) {
          if (isTransientNet && errors <= 2) {
            this.logBotEvent("INFO", `⚠️ Micro-corte temporal de red (${errors}): ${errStr.slice(0, 140)} · reintentando automáticamente...`);
          } else if (errors <= 5 || errors % 5 === 0) {
            this.logBotEvent("ERROR", `Error temporal en ciclo (${errors}): ${errStr}`);
          }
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
        } else if (isTransientNet) {
          waitMs = 3_000 + Math.floor(Math.random() * 1_500);
        }
      }

      if (!this.running || token !== this.runToken) break;
      const hasOpenPos = Object.keys(this.openPositions).length > 0;
      // When any position is open (bot or manual Kalshi), tighten protection cycle to <=450ms to capture exact prices;
      // when idle with no open positions, enforce at least 1s cadence so scans never spin uncontrolled.
      if (errors === 0 && hasOpenPos) {
        waitMs = Math.min(waitMs, 450);
      } else if (errors === 0 && this.schedulePaused && !hasOpenPos) {
        // Gentle standby cadence outside schedule hours while no positions are open
        waitMs = Math.min(Math.max(waitMs, 5_000), 10_000);
      } else if (errors === 0 && !hasOpenPos) {
        waitMs = Math.max(1_000, waitMs);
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
      excludeTickers?: ReadonlySet<string>;
    } = {}
  ): Promise<void> {
    const posTickers = Object.keys(this.openPositions).filter(
      (tk) => !opts.excludeTickers?.has(tk) && !this.parityArbPositions.has(tk)
    );
    if (!posTickers.length) return;

    if (currentTicker && (currentYesBid != null || currentNoBid != null)) {
      this.recordTickerQuote(currentTicker, currentYesBid ?? null, currentNoBid ?? null);
    }

    // Fetch quotes for any non-active-ticker open positions with capped concurrency (<=4) to respect Kalshi 20 req/s
    const extraQuotes = new Map<string, { yesBid: number | null; noBid: number | null; spreadCents: number | null }>();
    const needFetchTickers = posTickers.filter(
      (tk) => tk !== currentTicker || (currentYesBid == null && currentNoBid == null)
    );
    if (needFetchTickers.length > 0) {
      await mapWithConcurrency(needFetchTickers, 4, async (tk) => {
        const { summary: obS } = await client.getLiveOrderbookSummaryFast(tk, 3);
        if (obS.yes_bid !== null || obS.no_bid !== null) {
          const sp =
            obS.yes_ask !== null && obS.yes_bid !== null ? Math.max(0, obS.yes_ask - obS.yes_bid) : null;
          this.recordTickerQuote(tk, obS.yes_bid, obS.no_bid, obS.yes_ask, obS.no_ask);
          extraQuotes.set(tk, { yesBid: obS.yes_bid, noBid: obS.no_bid, spreadCents: sp });
          return;
        }
        const pm = await client.getMarket(tk);
        const mobj = pm?.market || pm || {};
        const st = String(mobj.status || "").toLowerCase();
        if (["closed", "settled", "finalized", "determined"].includes(st)) {
          this.settledOrClosedTickers.set(tk, Date.now());
          delete this.openPositions[tk];
          deletePosition(cfg.mode, tk, this.userId);
          logEvent("INFO", `Posición expirada/cerrada limpiada: ${tk}`, this.userId);
          return;
        }
        const yb = centsFromMarket(mobj, "yes_bid", "yes_bid_dollars");
        const nb = centsFromMarket(mobj, "no_bid", "no_bid_dollars");
        const ya = centsFromMarket(mobj, "yes_ask", "yes_ask_dollars");
        const na = centsFromMarket(mobj, "no_ask", "no_ask_dollars");
        this.recordTickerQuote(tk, yb, nb, ya, na);
        extraQuotes.set(tk, {
          yesBid: yb,
          noBid: nb,
          spreadCents: ya !== null && yb !== null ? Math.max(0, ya - yb) : null,
        });
      });
    }

    // Ensure fresh Spot-vs-Target context is available for every open position (exact per-ticker Target!)
    const nowSpotCheck = Date.now();
    const staleSpotTickers = posTickers.filter((tk) => {
      const sKey = seriesFromMarketTicker(tk);
      if (!sKey) return false;
      const ctx = this.spotContextByTicker.get(tk) || this.spotContextBySeries.get(sKey);
      return !ctx || ctx.ticker !== tk || nowSpotCheck - ctx.updatedMs > 4_000;
    });
    if (staleSpotTickers.length > 0) {
      await mapWithConcurrency(staleSpotTickers, 2, async (tk) => {
        await this.refreshSpotContextForTicker(client, cfg, tk);
      });
    }

    for (const positionTicker of Object.keys(this.openPositions)) {
      const q = extraQuotes.get(positionTicker);
      const yesBid = q ? q.yesBid : (currentYesBid ?? null);
      const noBid = q ? q.noBid : (currentNoBid ?? null);
      const spreadCents = q ? q.spreadCents : (opts.currentSpreadCents ?? null);

      // v2.168 Leak #1 Fix: Automatically arm resting TP Maker (1.75% fee) & 50% Scale-Out on newly imported
      // external manual positions (e.g. bought on Kalshi official mobile/web app) so they never pay 7% Taker IOC!
      const extPos = this.openPositions[positionTicker];
      if (!extPos || !shouldBotManagePosition(extPos, cfg)) {
        continue;
      }
      if (
        extPos.external &&
        !extPos.tp_order_id &&
        !extPos._external_tp_attempted &&
        !extPos.is_endgame &&
        !extPos.runner_100c &&
        typeof (client as any).placeRestingSellOrder === "function"
      ) {
        extPos._external_tp_attempted = true;
        const tpCfgExt = Math.max(0, Math.trunc(extPos.tp_cents ?? cfg.tp_cents ?? 0));
        const entryExt = Math.trunc(extPos.entry_cents || 0);
        const sideBidExt = extPos.side === "yes" ? yesBid : noBid;
        const sKeyExt = seriesFromMarketTicker(positionTicker);
        const cEntryExt = sKeyExt ? this.activeMarketsBySeries.get(sKeyExt) : undefined;
        const mLeftExt =
          positionTicker === currentTicker && this.lastMarketData?.minutes_left != null
            ? Number(this.lastMarketData.minutes_left)
            : cEntryExt && cEntryExt.closeMs > Date.now()
            ? (cEntryExt.closeMs - Date.now()) / 60_000
            : 10.0;
        const totalIntExt =
          extPos._exact_contracts !== undefined && Number.isFinite(extPos._exact_contracts) && extPos._exact_contracts >= 1
            ? Math.floor(extPos._exact_contracts + 1e-6)
            : Math.trunc(extPos.contracts || 0);
        if (entryExt >= 86 || (entryExt >= 78 && mLeftExt <= 3.5)) {
          // Manual late-round Endgame / Pre-Endgame buy (e.g. 78c..98c in final <=3.5m, or >=86c anytime): ride to 100c ($0 exit fee)!
          extPos.is_endgame = true;
          extPos.tp_cents = 0;
          savePosition(cfg.mode, positionTicker, extPos.side, entryExt, extPos.contracts, {
            user_id: this.userId,
            tp_cents: 0,
            sl_cents: extPos.sl_cents,
            is_external: true,
            is_endgame: true,
            external_tp_attempted: true,
          });
        } else if (tpCfgExt > 0 && entryExt >= 5 && entryExt <= 85 && totalIntExt >= 1) {
          const tpTargetExt = Math.min(95, Math.max(entryExt + tpCfgExt, (sideBidExt ?? entryExt) + 2));
          const useScale50Ext = shouldUseScaleOut50({
            enabled: Number(cfg.scale_out_50_enabled ?? 1) !== 0,
            tpCents: tpCfgExt,
            contracts: totalIntExt,
            entryCents: entryExt,
          });
          const tpQtyExt = useScale50Ext ? Math.max(1, Math.ceil(totalIntExt * 0.5)) : totalIntExt;
          try {
            const tpResExt = await client.placeRestingSellOrder(positionTicker, extPos.side, tpQtyExt, tpTargetExt);
            if (tpResExt?.order_id) {
              extPos.tp_order_id = tpResExt.order_id;
              extPos.tp_price = tpTargetExt;
              extPos.tp_cents = tpCfgExt;
              extPos.scale_out_50 = useScale50Ext;
              extPos._tp_order_contracts = tpQtyExt;
              if (useScale50Ext) {
                extPos._scale_out_initial_contracts = extPos.contracts;
              }
              this.registerKnownTpOrder({
                order_id: tpResExt.order_id,
                ticker: positionTicker,
                side: extPos.side,
                entry_cents: entryExt,
                tp_price: tpTargetExt,
                contracts: tpQtyExt,
                placed_at_ms: Date.now(),
                entry_is_maker: Boolean(extPos.entry_is_maker),
                scale_out_50: useScale50Ext,
              });
              savePosition(cfg.mode, positionTicker, extPos.side, entryExt, extPos.contracts, {
                user_id: this.userId,
                tp_order_id: tpResExt.order_id,
                tp_price: tpTargetExt,
                tp_cents: tpCfgExt,
                sl_cents: extPos.sl_cents,
                is_external: true,
                scale_out_50: useScale50Ext,
                tp_order_contracts: tpQtyExt,
                scale_out_initial_contracts: useScale50Ext ? extPos.contracts : undefined,
                external_tp_attempted: true,
              });
              logEvent(
                "INFO",
                `🎯 TP Maker automático (${useScale50Ext ? `50% = ${tpQtyExt}/${extPos.contracts}x` : `${tpQtyExt}x`}) colocado sobre posición manual en ${positionTicker} @ ${tpTargetExt}¢ (1.75% fee).`,
                this.userId
              );
            }
          } catch {
            savePosition(cfg.mode, positionTicker, extPos.side, entryExt, extPos.contracts, {
              user_id: this.userId,
              tp_cents: extPos.tp_cents,
              sl_cents: extPos.sl_cents,
              is_external: true,
              external_tp_attempted: true,
            });
          }
        }
      }

      await this.checkTpSl(client, cfg, positionTicker, yesBid, noBid, {
        prefetchedTpOrder: opts.prefetchedTpOrders?.[positionTicker],
        positionsJustSynced: Boolean(opts.positionsJustSynced),
        spreadCents,
      });
    }
  }

  /**
   * Immediately re-evaluates daily loss, daily spend, and daily profit pause flags when the user updates
   * limits in Settings (`POST /config`) or switches mode, clearing stale pause banners in 0ms without Stop+Start.
   */
  reconcileDailyLimits(cfgOverride?: BotConfig): void {
    const cfg = cfgOverride || this.getRuntimeConfig();
    const effLocks = this.getEffectiveDailyLocks(cfg);
    const { dayKey: localDayKey } = getLocalDateInfo();
    const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
    const todaySpend = getTodaySpend(cfg.mode, this.userId);

    const maxProfit = effLocks.max_daily_profit_usd;
    const profitStillBreached = maxProfit > 0 && todayPnl >= Math.abs(maxProfit);
    const trailingNow = this.getTrailingLockSnapshot(cfg);
    if (!trailingNow.triggered && this.trailingLockHitDay) {
      this.trailingLockHitDay = "";
    }
    if (!profitStillBreached && this.dailyProfitHitDay) {
      this.dailyProfitHitDay = "";
    }
    if (this.closeOnly && this.autoCloseOnlyDay) {
      const stillAutoLocked =
        this.autoCloseOnlyDay === localDayKey && (profitStillBreached || trailingNow.triggered);
      if (!stillAutoLocked) {
        this.closeOnly = false;
        this.autoCloseOnlyDay = "";
        this.autoCloseOnlySource = "";
        this.dailyProfitHitDay = "";
        this.trailingLockHitDay = "";
        if (
          (this.pauseReason || "").includes("Meta diaria") ||
          (this.pauseReason || "").includes("Candado") ||
          (this.pauseReason || "").includes("Suelo")
        ) {
          this.pauseReason = "";
        }
      }
    } else if (
      !this.closeOnly &&
      ((this.pauseReason || "").includes("Meta diaria") || (this.pauseReason || "").includes("Candado Disparado"))
    ) {
      if (!profitStillBreached && !trailingNow.triggered) {
        this.pauseReason = "";
      }
    }

    const maxLoss = effLocks.max_daily_loss_usd;
    const lossStillBreached = maxLoss > 0 && todayPnl <= -Math.abs(maxLoss);
    if (!lossStillBreached) {
      if (this.dailyLossHitDay) this.dailyLossHitDay = "";
      if ((this.pauseReason || "").includes("Límite pérdida diaria")) {
        this.pauseReason = "";
        logEvent(
          "INFO",
          `▶️ Límite de pérdida diaria actualizado ($${Math.abs(maxLoss).toFixed(0)} USD): pausa liberada automáticamente.`,
          this.userId
        );
      }
    }

    const maxSpend = effLocks.max_daily_spend_usd;
    const spendStillBreached = maxSpend > 0 && todaySpend >= maxSpend;
    if (!spendStillBreached) {
      if (this.dailySpendHitDay) this.dailySpendHitDay = "";
      if ((this.pauseReason || "").includes("Límite gasto diario")) {
        this.pauseReason = "";
        logEvent(
          "INFO",
          `▶️ Límite de gasto diario actualizado ($${maxSpend.toFixed(0)} USD): pausa liberada automáticamente.`,
          this.userId
        );
      }
    }

    this.persistRiskState(cfg.mode);

    if (this.loopWakeResolver) {
      const wake = this.loopWakeResolver;
      if (this.loopTimer) {
        clearTimeout(this.loopTimer);
        this.loopTimer = null;
      }
      this.loopWakeResolver = null;
      wake();
    }
  }

  /**
   * Dedicated state machine for "Reversión Fin de Semana" (`weekend_overreaction`):
   * - Operates strictly on KXBTC15M & KXETH15M.
   * - Micro-detail #1: Always cancels resting TP order and awaits confirmation before sending IOC SL/Time-Stop (`reduce_only: true`).
   * - Micro-detail #2: Expires unfilled `post_only` Maker entry orders in 10–15s (`maker_timeout_sec`) so no entry hangs for a 2nd hit.
   * - Micro-detail #3: On partial IOC SL/Time-Stop fill, marks `weekendPendingPartialExit` so the very next tick retries at `new_best_bid - 2c` until `position == 0`.
   */
  private async runWeekendOverreactionCycle(
    cfg: BotConfig,
    client: KalshiClient,
    localDayKey: string,
    opts?: { allowEntries?: boolean }
  ): Promise<Set<string>> {
    const allowEntries = opts?.allowEntries !== false;
    const managedTickers = new Set<string>();
    const weekendSlOffset = resolveWeekendSlOffsetCents(cfg.sl_cents);
    if (this.weekendCircuitBreakerDay && this.weekendCircuitBreakerDay !== localDayKey) {
      this.weekendCircuitBreakerDay = "";
      this.weekendConsecutiveSl = 0;
    }

    const enabled = normalizeEnabledSeries(cfg.enabled_series, cfg.series_ticker);
    const targetSeries = enabled.filter((s) => WEEKEND_OVERREACTION_ALLOWED_SERIES.has(s));
    const seriesList = targetSeries.length > 0 ? targetSeries : ["KXBTC15M", "KXETH15M"];

    if (this.lastBalance === null || Date.now() - this.lastBalanceTs > 15_000) {
      try {
        const bal = await client.getBalance();
        if (Number.isFinite(bal)) {
          this.lastBalance = bal;
          this.lastBalanceTs = Date.now();
        }
      } catch {
        // Keep last cached balance on transient fetch error
      }
    }

    const nowMs = Date.now();
    const todayNetPnl = getTodayRealizedPnl(cfg.mode, this.userId);
    const accountBalance = Math.max(0, Number(this.lastBalance ?? 500));

    for (const s of seriesList) {
      let markets: any[] = [];
      try {
        markets = await client.getOpenMarkets(s);
      } catch {
        continue;
      }
      const mkt = Array.isArray(markets) && markets.length > 0 ? markets[0] : null;
      const ticker = String(mkt?.ticker || "").trim();
      if (!ticker) continue;

      const closeMs = mkt?.close_time ? Date.parse(String(mkt.close_time)) : NaN;
      const secondsToExpiry = Number.isFinite(closeMs) ? Math.max(0, (closeMs - nowMs) / 1000) : 0;
      if (secondsToExpiry <= 0) continue;

      const targetPrice = extractTargetPrice(mkt);
      const yesIsAbove = marketYesIsAbove(mkt);

      let obResp: any;
      try {
        obResp = await client.getLiveOrderbookSummaryFast(ticker, 5);
      } catch {
        continue;
      }
      const ob = obResp?.summary ?? obResp;
      const yesBid = Number(ob?.yes_bid ?? 0);
      const yesAsk = Number(ob?.yes_ask ?? 0);
      const noBid = Number(ob?.no_bid ?? 0);
      const noAsk = Number(ob?.no_ask ?? 0);
      if ((yesBid <= 0 && noBid <= 0) || (yesAsk <= 0 && noAsk <= 0)) {
        continue;
      }
      this.recordTickerQuote(ticker, yesBid > 0 ? yesBid : null, noBid > 0 ? noBid : null, yesAsk > 0 ? yesAsk : null, noAsk > 0 ? noAsk : null);
      const yesTopSize = Number(ob?.yes_bid_size ?? ob?.yes_levels?.[0]?.[1] ?? ob?.yes_bids?.[0]?.[1] ?? 0);
      const noTopSize = Number(ob?.no_bid_size ?? ob?.no_levels?.[0]?.[1] ?? ob?.no_bids?.[0]?.[1] ?? 0);
      const yesTopDepthUsd = yesTopSize * (yesBid / 100);
      const noTopDepthUsd = noTopSize * (noBid / 100);

      // 1. Manage ONLY positions opened by weekend_overreaction (never touch manual/external user positions)
      const pos = this.openPositions[ticker];
      if (pos && pos.contracts > 0) {
        if (pos.external || !pos.entry_is_maker) {
          continue;
        }
        managedTickers.add(ticker);
        const currentBid = pos.side === "yes" ? yesBid : noBid;
        if (!Number.isFinite(currentBid) || currentBid <= 0) {
          continue;
        }
        let winningTarget: boolean | null = null;
        if (targetPrice && targetPrice > 0) {
          const rawSpotCtx = this.spotContextByTicker.get(ticker) || this.spotContextBySeries.get(s);
          const spotCtx = rawSpotCtx && Date.now() - rawSpotCtx.updatedMs <= 25_000 ? rawSpotCtx : null;
          let spotVal: number | null = spotCtx?.spotPrice ?? null;
          if (!spotVal || !Number.isFinite(spotVal)) {
            const [compPrice] = await fetchCompositeSpotForSeries(s).catch(() => [null, 0] as const);
            if (compPrice && Number.isFinite(compPrice) && compPrice > 0) spotVal = compPrice;
          }
          if (spotVal && Number.isFinite(spotVal) && spotVal > 0) {
            const yesWin = yesIsAbove ? spotVal >= targetPrice : spotVal < targetPrice;
            winningTarget = pos.side === "yes" ? yesWin : !yesWin;
          }
        }
        const exitDec = evaluateWeekendOverreactionExit({
          entryPriceCents: pos.entry_cents,
          currentBidCents: currentBid,
          secondsToExpiry,
          nowMs,
          slBreachedSinceMs: this.weekendSlBreachedSinceMs.get(ticker) ?? null,
          slOffsetCents: resolveWeekendSlOffsetCents(pos.sl_cents || weekendSlOffset),
          pendingPartialExit: this.weekendPendingPartialExit.has(ticker),
          winningTarget,
        });

        if (exitDec.slBreachedSinceMs !== null) {
          this.weekendSlBreachedSinceMs.set(ticker, exitDec.slBreachedSinceMs);
        } else {
          this.weekendSlBreachedSinceMs.delete(ticker);
        }

        if (exitDec.action === "exit_sl_ioc" || exitDec.action === "exit_time_stop_ioc") {
          // Micro-detail #1: Cancel resting TP order and await confirmation BEFORE sending IOC reduce_only exit
          const tpOrderId = String(pos.tp_order_id || "").trim();
          if (tpOrderId) {
            const cancelRes = await client.cancelOrderFast(tpOrderId, { marketTicker: ticker });
            if (cancelRes.notFound) {
              const reconciled = await this.tryReconcileFilledTpOrder(client, cfg, ticker, pos, tpOrderId);
              if (reconciled) {
                this.weekendPendingPartialExit.delete(ticker);
                this.weekendSlBreachedSinceMs.delete(ticker);
                continue;
              }
              const remCount = await client.getPositionCount(ticker).catch(() => -1);
              if (remCount === 0) {
                this.markTickerRecentlyExited(ticker);
                delete this.openPositions[ticker];
                deletePosition(cfg.mode, ticker, this.userId);
                this.lastCloseTs[ticker] = Date.now() / 1000;
                this.weekendPendingPartialExit.delete(ticker);
                this.weekendSlBreachedSinceMs.delete(ticker);
                continue;
              }
            } else if (!cancelRes.ok) {
              this.logBotEvent("WARN", `⚠️ [Rev. Finde] No se pudo cancelar TP ${tpOrderId} antes de salir: ${cancelRes.error || "error temporal"}`);
              continue; // Keep tp_order_id and retry next tick once TP contracts are freed
            }
            pos.tp_order_id = "";
            delete pos.tp_price;
            this.knownTpOrders.delete(tpOrderId);
          }

          const exitTag = exitDec.action === "exit_sl_ioc" ? "SL" : "TIME_STOP";
          const rawLimitCents = exitDec.limitPriceCents ?? Math.max(1, Math.round(currentBid) - 2);
          const stagedExitEnabled = Number(cfg.sprint2_staged_exit_enabled ?? 1) === 1;
          const prevRetries = Math.max(0, Math.trunc(pos._exit_retries ?? 0));
          if (!pos._exit_target_bid_cents) {
            pos._exit_target_bid_cents = Math.max(1, Math.round(currentBid));
          }
          const targetBid = pos._exit_target_bid_cents;
          const weekendDepthCts = Math.max(0, Math.trunc(pos.side === "yes" ? yesTopSize : noTopSize));
          const weekendSpread =
            pos.side === "yes"
              ? yesAsk > 0 && yesBid > 0
                ? Math.max(0, yesAsk - yesBid)
                : null
              : noAsk > 0 && noBid > 0
              ? Math.max(0, noAsk - noBid)
              : null;
          const stagedPlan = planStagedIlliquidExit({
            enabled: stagedExitEnabled,
            trigger: exitTag === "SL" ? "SL" : "TIME_STOP",
            contracts: Math.max(1, Math.round(pos.contracts)),
            targetBidCents: targetBid,
            currentBidCents: Math.round(currentBid),
            l2BidDepthContracts: weekendDepthCts,
            spreadCents: weekendSpread,
            retryAttempt: prevRetries,
            minutesLeft: secondsToExpiry / 60,
          });
          if (stagedExitEnabled && stagedPlan.action === "hold") {
            pos._next_sl_slice_ms = Date.now() + stagedPlan.backoffMs;
            if (nowMs / 1000 - (pos._last_exit_warn_ts || 0) >= 6) {
              pos._last_exit_warn_ts = nowMs / 1000;
              this.logBotEvent("WARN", `🛡️ [Rev. Finde] ${stagedPlan.reasonEs} (${ticker})`);
            }
            continue;
          }
          const limitCents = stagedExitEnabled ? stagedPlan.limitPriceCents : rawLimitCents;
          this.markTickerOrderInFlight(ticker);
          try {
            const sellRes = await client.sellPosition(
              ticker,
              pos.side,
              Math.max(1, Math.round(pos.contracts)),
              limitCents,
              0
            );
            const filled = roundKalshiFillCount(Number((sellRes as any)?.filled ?? (sellRes as any)?.fill_count ?? (sellRes as any)?.raw?.order?.fill_count ?? 0));
            const execCents = Math.max(
              1,
              Math.min(99, Math.round(Number((sellRes as any)?.avg_price_cents || limitCents)))
            );
            const remaining = Math.max(0, roundKalshiFillCount(pos.contracts - filled));
            const closedSideLabel = `${pos.side} (${exitTag})`;

            if (filled > 0) {
              if (stagedExitEnabled) {
                this.logBotEvent(
                  "INFO",
                  formatExitSlippageAuditLog({
                    trigger: `RevFinde-${exitTag}`,
                    ticker,
                    targetBidCents: targetBid,
                    limitCents,
                    execCents,
                    attempt: prevRetries,
                    maxRetries: stagedPlan.maxRetries,
                    l2BidDepthContracts: weekendDepthCts,
                  })
                );
              }
              const { feesUsd, netUsd } = calcNetClosePnlUsd(pos.entry_cents, execCents, filled, false, true);
              recordTrade({
                mode: cfg.mode,
                ticker,
                side: closedSideLabel,
                contracts: filled,
                price_cents: execCents,
                cost_usd: 0,
                pnl_usd: netUsd,
                order_id: String((sellRes as any)?.order_id || ""),
                status: exitDec.action === "exit_sl_ioc" ? "STOP_LOSS" : "TIME_STOP",
                strategy_mode: "weekend_overreaction",
                reason: `[weekend_overreaction] ${exitDec.reason} | PnL ${netUsd >= 0 ? "+" : ""}${netUsd.toFixed(2)} USD (fees ~$${feesUsd.toFixed(2)})`,
                user_id: this.userId,
              });
            }

            if (remaining > 0) {
              // Micro-detail #3: Partial/0 IOC fill -> update remaining count, apply bounded backoff, and retry safely
              pos.contracts = remaining;
              pos._exit_retries = prevRetries + 1;
              pos._next_sl_slice_ms = Date.now() + stagedPlan.backoffMs;
              savePosition(cfg.mode, ticker, pos.side, pos.entry_cents, remaining, {
                user_id: this.userId,
                tp_order_id: "",
                tp_price: pos.tp_price,
                tp_cents: pos.tp_cents,
                sl_cents: resolveWeekendSlOffsetCents(pos.sl_cents || weekendSlOffset),
                entry_is_maker: true,
              });
              this.weekendPendingPartialExit.add(ticker);
              this.logBotEvent(
                "WARN",
                `⚡ [Rev. Finde] Salida IOC parcial (${filled}/${filled + remaining}) en ${ticker} @ ${execCents}¢ (obj=${targetBid}¢, lim=${limitCents}¢, L2=${weekendDepthCts}ct, retry=${prevRetries + 1}/${stagedPlan.maxRetries}) → backoff ${stagedPlan.backoffMs}ms.`
              );
            } else {
              delete pos._exit_retries;
              delete pos._exit_target_bid_cents;
              this.markTickerRecentlyExited(ticker);
              delete this.openPositions[ticker];
              deletePosition(cfg.mode, ticker, this.userId);
              this.lastCloseTs[ticker] = Date.now() / 1000;
              this.weekendPendingPartialExit.delete(ticker);
              this.weekendSlBreachedSinceMs.delete(ticker);
              if (exitDec.action === "exit_sl_ioc") {
                this.weekendConsecutiveSl += 1;
                this.recordSeriesOutcome(ticker, "SL");
              } else {
                this.recordSeriesOutcome(ticker, execCents >= pos.entry_cents ? "WIN_OR_PROTECTED" : "SL");
              }
              this.logBotEvent("INFO", `🛑 [Rev. Finde] ${exitDec.reason} (${ticker} cerrado completamente @ ${execCents}¢).`);
            }
          } catch (err) {
            pos._exit_retries = prevRetries + 1;
            this.weekendPendingPartialExit.add(ticker);
            this.logBotEvent("ERROR", `❌ [Rev. Finde] Error al enviar salida IOC en ${ticker}: ${formatKalshiErrorMessage(err)}`);
          } finally {
            this.clearTickerOrderInFlight(ticker);
          }
        }
        continue;
      }

      if (this.closeOnly || !allowEntries) continue;

      // 2. Record P_open at ~840s (14:00 left)
      let blockState = this.weekendBlockStates.get(ticker) ?? {
        ticker,
        pOpenYesCents: null,
        pOpenRecordedAtSec: null,
        entered: false,
      };
      blockState = maybeRecordWeekendBlockOpen(blockState, secondsToExpiry, yesBid, yesAsk);
      this.weekendBlockStates.set(ticker, blockState);

      // 3. Evaluate overreaction entry with 2m + 6m spot quiet, 1m ATR, Macro 60m bias & Target distance confirmation
      let spotMove2mPct: number | null = null;
      let spotMove6mPct: number | null = null;
      let spotPrice: number | null = null;
      let atrPct: number | null = null;
      let macro60mScore: number | null = null;
      try {
        const [, candles] = await fetchCandles1m(s, 60);
        spotMove2mPct = computeSpot2mMovePct(candles);
        spotMove6mPct = computeSpotWindowMovePct(candles, 6);
        const lastClose = Number(candles?.[candles.length - 1]?.close);
        if (Number.isFinite(lastClose) && lastClose > 0) spotPrice = lastClose;
        if (Array.isArray(candles) && candles.length >= 15) {
          const computedAtr = atrPctCalc(candles, 14);
          if (Number.isFinite(computedAtr) && computedAtr > 0) atrPct = computedAtr;
        }
        if (Array.isArray(candles) && candles.length >= 30) {
          const closes = candles.map((c) => Number(c.close)).filter((n) => Number.isFinite(n) && n > 0);
          if (closes.length >= 30) {
            const ctx60m = preRoundContext(candles, closes, 1.0);
            macro60mScore =
              ctx60m.bias === "no" ? -ctx60m.score : ctx60m.bias === "yes" ? ctx60m.score : 0;
          }
        }
      } catch {
        spotMove2mPct = null;
        spotMove6mPct = null;
        atrPct = null;
        macro60mScore = null;
      }

      const entryDec = evaluateWeekendOverreactionEntry({
        seriesTicker: s,
        ticker,
        secondsToExpiry,
        yesBid,
        yesAsk,
        noBid,
        noAsk,
        yesTopDepthUsd,
        noTopDepthUsd,
        spotMove2mPct,
        spotMove6mPct,
        atrPct,
        macro60mScore,
        spotPrice,
        targetPrice,
        yesIsAbove,
        slOffsetCents: weekendSlOffset,
        blockState,
        consecutiveStopLosses: this.weekendConsecutiveSl,
        todayNetPnlUsd: todayNetPnl,
        accountBalanceUsd: accountBalance,
        riskPctOfBalance: Number(cfg.order_size_pct || 2),
        maxOrderUsd: Number(cfg.max_order_usd || 15),
        strictPriceFloorEnabled: true,
      });

      this.lastMarketInfo = `[Rev. Finde ${s}] ${entryDec.reason}`;

      if (entryDec.circuitBreakerTripped) {
        const firstTripToday = this.weekendCircuitBreakerDay !== localDayKey;
        this.weekendCircuitBreakerDay = localDayKey;
        this.pauseReason = entryDec.reason;
        if (firstTripToday) {
          this.logBotEvent("WARN", `🛑 [Rev. Finde] ${entryDec.reason}`);
        }
        return managedTickers;
      }

      if (!entryDec.ok || !entryDec.side || !entryDec.entryPriceCents || !entryDec.contracts) {
        continue;
      }

      // Unified global pre-order price-floor guard (always active on weekend_overreaction: rejects 30¢/36¢)
      const weekendFloorCheck = evaluateUnifiedOrderPriceFloor({
        enabled: true,
        source: "weekend_overreaction",
        isMakerPostOnly: true,
        priceCents: entryDec.entryPriceCents,
        makerMinCents: Number(cfg.price_floor_maker_cents ?? 42),
        takerMinCents: Number(cfg.price_floor_taker_cents ?? 50),
        maxCoreCents: 66,
      });
      if (!weekendFloorCheck.allowed) {
        this.logBotEvent("INFO", `🛡️ ${weekendFloorCheck.reasonEs} [${ticker}]`);
        continue;
      }

      // 4. Place Maker post_only entry and enforce strict 10-15s timeout (Micro-detail #2)
      const makerTimeoutSec = Math.max(10, Math.min(15, Number(cfg.maker_timeout_sec || WEEKEND_MAKER_ENTRY_TIMEOUT_SEC)));
      this.markTickerOrderInFlight(ticker);
      try {
        const res = await client.placeOrderFast({
          ticker,
          side: entryDec.side,
          action: "buy",
          count: entryDec.contracts,
          priceCents: entryDec.entryPriceCents,
          orderType: "limit",
          postOnly: true,
          quietPostOnlyCross: true,
        });
        const orderId = String(res?.order_id || "").trim();
        let filled = roundKalshiFillCount(Number((res as any)?.filled ?? (res as any)?.fill_count ?? (res as any)?.raw?.order?.fill_count ?? 0));

        // Poll up to makerTimeoutSec (10-15s), then cancel any unfilled remainder immediately
        const pollStepMs = process.env.NODE_ENV === "test" ? 25 : 1000;
        const deadline = Date.now() + (process.env.NODE_ENV === "test" ? 60 : makerTimeoutSec * 1000);
        while (orderId && filled < entryDec.contracts && Date.now() < deadline && this.running) {
          await new Promise((r) => setTimeout(r, pollStepMs));
          try {
            const ord = await client.getOrder(orderId, ticker);
            const f = roundKalshiFillCount(Number(ord?.fill_count_fp ?? ord?.fill_count ?? ord?.filled_count ?? 0));
            if (f > filled) filled = f;
            const st = String(ord?.status || "").toLowerCase();
            if (st === "executed" || st === "canceled" || st === "cancelled") break;
          } catch {
            break;
          }
        }

        if (orderId && filled < entryDec.contracts) {
          await client.cancelOrderFast(orderId, { marketTicker: ticker }).catch(() => {});
          // Final authoritative fill check after cancel so a fill during cancel RTT is never orphaned!
          try {
            const finalOrd = await client.getOrder(orderId, ticker);
            const finalF = roundKalshiFillCount(Number(finalOrd?.fill_count_fp ?? finalOrd?.fill_count ?? finalOrd?.filled_count ?? filled));
            if (finalF > filled) filled = finalF;
          } catch {}
        }

        if (filled >= 1) {
          blockState.entered = true;
          this.weekendBlockStates.set(ticker, blockState);
          managedTickers.add(ticker);
          this.markTickerRecentlyOpened(ticker);
          const tpCents = entryDec.tpPriceCents ?? Math.min(95, entryDec.entryPriceCents + 18);

          // Place passive resting Maker TP (+18c)
          let tpOrderId = "";
          try {
            const tpRes = await client.placeRestingSellOrder(ticker, entryDec.side, filled, tpCents);
            tpOrderId = String(tpRes?.order_id || "").trim();
          } catch (tpErr) {
            this.logBotEvent("WARN", `⚠️ [Rev. Finde] TP Maker @ ${tpCents}¢ no colocado en ${ticker}: ${formatKalshiErrorMessage(tpErr)}`);
          }

          if (tpOrderId) {
            this.registerKnownTpOrder({
              order_id: tpOrderId,
              ticker,
              side: entryDec.side,
              entry_cents: entryDec.entryPriceCents,
              tp_price: tpCents,
              contracts: filled,
              placed_at_ms: Date.now(),
              entry_is_maker: true,
              scale_out_50: false,
            });
          }

          const newPos: OpenPosition = {
            side: entryDec.side,
            entry_cents: entryDec.entryPriceCents,
            contracts: filled,
            opened_at_ms: Date.now(),
            tp_order_id: tpOrderId,
            tp_price: tpCents,
            tp_cents: Math.max(1, tpCents - entryDec.entryPriceCents),
            sl_cents: weekendSlOffset,
            entry_is_maker: true,
          };
          this.openPositions[ticker] = newPos;
          savePosition(cfg.mode, ticker, newPos.side, newPos.entry_cents, newPos.contracts, {
            user_id: this.userId,
            tp_order_id: tpOrderId,
            tp_price: tpCents,
            tp_cents: newPos.tp_cents,
            sl_cents: newPos.sl_cents,
            entry_is_maker: true,
          });
          recordTrade({
            mode: cfg.mode,
            ticker,
            side: entryDec.side,
            contracts: filled,
            price_cents: entryDec.entryPriceCents,
            ml_execution: {
              requested_contracts: entryDec.contracts,
              requested_price_cents: entryDec.entryPriceCents,
              filled_contracts: filled,
              average_fill_price_cents: entryDec.entryPriceCents,
              order_id: orderId || null,
            },
            cost_usd: Math.round((filled * (entryDec.entryPriceCents / 100)) * 100) / 100,
            order_id: orderId,
            status: "FILLED",
            strategy_mode: "weekend_overreaction",
            reason: `[weekend_overreaction] ${entryDec.reason}`,
            user_id: this.userId,
          });
          this.logBotEvent(
            "INFO",
            `🌊 [Rev. Finde] Entrada Maker llena: ${filled} ct ${entryDec.side.toUpperCase()} @ ${entryDec.entryPriceCents}¢ en ${ticker} | TP pasivo @ ${tpCents}¢ | SL -${newPos.sl_cents}¢.`
          );
        } else {
          recordMlExecutionEvent({
            ticker,
            outcome: "attempted",
            side: entryDec.side,
            requested_contracts: entryDec.contracts,
            requested_price_cents: entryDec.entryPriceCents,
            filled_contracts: 0,
            average_fill_price_cents: null,
            order_id: orderId || null,
          });
          this.logBotEvent(
            "INFO",
            `⏱️ [Rev. Finde] Orden Maker @ ${entryDec.entryPriceCents}¢ en ${ticker} expirada tras ${makerTimeoutSec}s sin fill (cancelada para evitar 2do golpe).`
          );
        }
      } catch (err) {
        const errTxt = String((err as any)?.message || err || "");
        if (!/post[_\s-]*only|would[_\s-]*cross/i.test(errTxt)) {
          this.logBotEvent("WARN", `⚠️ [Rev. Finde] Error al colocar entrada Maker en ${ticker}: ${formatKalshiErrorMessage(err)}`);
        }
      } finally {
        this.clearTickerOrderInFlight(ticker);
      }
    }
    return managedTickers;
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
    const adminAdaptiveEnabled =
      Number(cfg.admin_adaptive_mode || 0) === 1 && getUserById(this.userId)?.role === "admin";

    // 1. Evaluate daily limit rollovers AND live limit increases immediately
    const effLocksRollover = this.getEffectiveDailyLocks(cfg);
    let riskMutatedOnRollover = false;
    if (this.closeOnly && this.autoCloseOnlyDay) {
      if (this.autoCloseOnlyDay !== localDayKey) {
        this.closeOnly = false;
        this.autoCloseOnlyDay = "";
        this.autoCloseOnlySource = "";
        this.dailyProfitHitDay = "";
        this.trailingLockHitDay = "";
        riskMutatedOnRollover = true;
        logEvent("INFO", "🌅 Nuevo día local: modo Solo Cerrar automático reiniciado.", this.userId);
      } else {
        const mpChk = effLocksRollover.max_daily_profit_usd;
        const profitActive = mpChk > 0 && getTodayRealizedPnl(cfg.mode, this.userId) >= Math.abs(mpChk);
        const trailSnapChk = this.getTrailingLockSnapshot(cfg);
        if (!profitActive && !trailSnapChk.triggered) {
          this.closeOnly = false;
          this.autoCloseOnlyDay = "";
          this.autoCloseOnlySource = "";
          this.dailyProfitHitDay = "";
          this.trailingLockHitDay = "";
          riskMutatedOnRollover = true;
          logEvent("INFO", "▶️ Meta/Candado diario ajustado o desactivado: modo Solo Cerrar liberado automáticamente.", this.userId);
        }
      }
    }
    if (this.dailyLossHitDay) {
      const mlChk = effLocksRollover.max_daily_loss_usd;
      if (this.dailyLossHitDay !== localDayKey) {
        this.dailyLossHitDay = "";
        riskMutatedOnRollover = true;
        logEvent("INFO", "🌅 Nuevo día local: límite de pérdida diaria reiniciado automáticamente.", this.userId);
      } else if (mlChk <= 0 || getTodayRealizedPnl(cfg.mode, this.userId) > -Math.abs(mlChk)) {
        this.dailyLossHitDay = "";
        riskMutatedOnRollover = true;
        logEvent("INFO", "▶️ Límite de pérdida diaria ampliado: reanudando operación automáticamente.", this.userId);
      }
    }
    if (this.dailySpendHitDay) {
      const msChk = effLocksRollover.max_daily_spend_usd;
      if (this.dailySpendHitDay !== localDayKey) {
        this.dailySpendHitDay = "";
        riskMutatedOnRollover = true;
        logEvent("INFO", "🌅 Nuevo día local: límite de gasto diario reiniciado automáticamente.", this.userId);
      } else if (msChk <= 0 || getTodaySpend(cfg.mode, this.userId) < msChk) {
        this.dailySpendHitDay = "";
        riskMutatedOnRollover = true;
        logEvent("INFO", "▶️ Límite de gasto diario ampliado: reanudando operación automáticamente.", this.userId);
      }
    }
    if (riskMutatedOnRollover) {
      this.persistRiskState(cfg.mode);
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

    const persistedStrategyMode = String(cfg.strategy_mode || "smart_15m_automaton");
    const weekendAutoActive = Number(cfg.weekend_auto_schedule ?? 0) === 1 && isInWeekendOverreactionWindow();
    let weekendOverlayActive = false;
    if (cfg.strategy_mode === "weekend_overreaction" || weekendAutoActive) {
      await this.syncExternalPositions(client, cfg, undefined, false);
      this.syncSettlements(client, cfg).catch(() => {});
      // Parallel Demo shadow worker manages its existing Demo positions ONLY during active weekend window
      // (never duplicates LIVE weekend entries on the same schedule).
      const weekendManaged = await this.runWeekendOverreactionCycle(cfg, client, localDayKey, {
        allowEntries: !this.isAdminDemoShadow,
      });
      await this.manageSavedPositions(client, cfg, undefined, undefined, undefined, {
        positionsJustSynced: true,
        excludeTickers: weekendManaged,
      });
      // Always keep Endgame 1:30 active even during weekend_overreaction / weekend_auto_schedule!
      // Route the remainder of the tick strictly in Endgame-only overlay mode (0 Mid-Round entries, 100% Endgame 1:30).
      if (this.closeOnly || this.isAdminDemoShadow) {
        return;
      }
      weekendOverlayActive = true;
      cfg = {
        ...cfg,
        strategy_mode: "copilot_endgame",
        copilot_endgame_only: 1,
        auto_endgame_harvest: 1,
        _weekend_overlay_active: true,
        _base_strategy_mode: persistedStrategyMode,
      } as BotConfig;
    }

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

    // Reuse warm cached balance (8s TTL) and primary 15m market (30s TTL) -> 0 RTT on normal ticks!
    const primarySeries = (series || "KXBTC15M").trim().toUpperCase();
    const multiScanEnabled = Number(cfg.multi_series_scan || 0) === 1;
    const enabledSeriesList = multiScanEnabled
      ? normalizeEnabledSeries(cfg.enabled_series, primarySeries)
      : [primarySeries];
    const maxTotalPos = Math.max(
      1,
      Math.min(HARD_MAX_SIMULTANEOUS_POSITIONS, Math.trunc(Number(cfg.max_total_open_positions ?? 6)))
    );

    const [initialBalance, market] = await Promise.all([
      this.getBalanceFast(client, false),
      this.getActiveMarketFast(client, primarySeries, false),
    ]);
    let balance = initialBalance;

    const nowMs =
      typeof (client as any).getSyncedNowMs === "function" ? (client as any).getSyncedNowMs() : Date.now();
    const clockOffsetMs =
      typeof (client as any).getClockOffsetMs === "function" ? Number((client as any).getClockOffsetMs() || 0) : 0;
    const driftLog = shouldLogClockDriftWarning({
      clockOffsetMs,
      lastLoggedOffsetMs: this.lastClockDriftOffsetMs,
      lastWarnMs: this.lastClockDriftWarnMs,
      nowMs: Date.now(),
    });
    if (driftLog.shouldLog) {
      this.lastClockDriftWarnMs = Date.now();
      this.lastClockDriftOffsetMs = clockOffsetMs;
      logEvent(
        driftLog.level,
        `⏱️ Desfase de reloj detectado vs Kalshi (${clockOffsetMs > 0 ? "+" : ""}${Math.round(clockOffsetMs)}ms). Compensando automáticamente ventanas 15m y firmas.`,
        this.userId
      );
    }
    const closeMs = market?.ticker
      ? parseIsoMs(market.close_time || market.expiration_time) || (this.activeMarketCache?.closeMs ?? 0)
      : 0;
    const primaryIsOpen = Boolean(market?.ticker && closeMs > nowMs);

    if (primaryIsOpen) {
      this.activeMarketCache = { series: primarySeries, ts: nowMs, market, closeMs };
    } else if (this.activeMarketCache?.series === primarySeries) {
      this.activeMarketCache = null;
    }

    // If single-market mode and primary market is closed, still protect any open positions and return
    if (!primaryIsOpen && !multiScanEnabled) {
      this.lastMarketInfo = `Sin mercados abiertos para ${primarySeries} (esperando siguiente ronda).`;
      if (!this.closeOnly && !this.dailyLossHitDay && !this.dailySpendHitDay) {
        this.pauseReason = "";
      }
      const extPosIdle = await client.getOpenPositions("").catch(() => undefined);
      await this.syncExternalPositions(client, cfg, extPosIdle, false);
      this.syncSettlements(client, cfg).catch(() => {});
      this.resolvePendingMlSnapshots(client).catch((err) => {
        logEvent("WARN", `ML backfill: error inesperado (${String(err?.message || err).slice(0, 140)}).`, this.userId);
      });
      await this.manageSavedPositions(client, cfg);
      return;
    }

    const minutesLeft = primaryIsOpen ? (closeMs - nowMs) / 60_000 : 0;
    const ticker = primaryIsOpen ? String(market.ticker || "") : "";

    let yesAsk = primaryIsOpen ? centsFromMarket(market, "yes_ask", "yes_ask_dollars") : null;
    let noAsk = primaryIsOpen ? centsFromMarket(market, "no_ask", "no_ask_dollars") : null;
    let yesBid = primaryIsOpen ? centsFromMarket(market, "yes_bid", "yes_bid_dollars") : null;
    let noBid = primaryIsOpen ? centsFromMarket(market, "no_bid", "no_bid_dollars") : null;

    if (primaryIsOpen) {
      client.ensureWsStream(
        [ticker, ...Object.keys(this.openPositions)],
        () => this.triggerWsFillSync(),
        () => this.triggerWsBookWake()
      );
    } else if (Object.keys(this.openPositions).length > 0) {
      client.ensureWsStream(
        Object.keys(this.openPositions),
        () => this.triggerWsFillSync(),
        () => this.triggerWsBookWake()
      );
    }
    this.wsConnected = client.isWsConnected();

    // 1-RTT Parallel Hot Batch: WS/HTTP orderbook + live open positions + resting TP order checks ALL AT ONCE
    // When WS fill stream is live and no positions are open, throttle idle /portfolio/positions polling to 4s (0ms wake on any WS fill!)
    const tpCheckEntries = Object.entries(this.openPositions).filter(([, p]) => Boolean(p?.tp_order_id));
    const hasLocalOpenPos = Object.keys(this.openPositions).length > 0;
    const needOpenPosHttp =
      hasLocalOpenPos || !this.wsConnected || Date.now() - this.lastBotPosPollMs >= 4_000;
    if (needOpenPosHttp) {
      this.lastBotPosPollMs = Date.now();
    }
    const [obFastRes, extPosRes, ...tpResList] = await Promise.allSettled([
      primaryIsOpen ? client.getLiveOrderbookSummaryFast(ticker, 3) : Promise.resolve(null),
      needOpenPosHttp ? client.getOpenPositions("") : Promise.resolve(null),
      ...tpCheckEntries.map(([tk, p]) => client.getOrder(p.tp_order_id!, tk)),
    ]);
    const obFetchedAtMs = Date.now();
    this.wsConnected = client.isWsConnected();

    const prefetchedTpOrders: Record<string, any> = {};
    tpCheckEntries.forEach(([tk], idx) => {
      const r = tpResList[idx];
      prefetchedTpOrders[tk] = r && r.status === "fulfilled" && r.value ? r.value : {};
    });

    let latestObSummary: OrderbookLevelsLike | null = null;
    let primaryObSource: string | null = null;
    if (primaryIsOpen && obFastRes.status === "fulfilled" && obFastRes.value?.summary) {
      const obS = obFastRes.value.summary;
      primaryObSource = obFastRes.value.source || null;
      latestObSummary = obS;
      const merged = reconcileLiveAndMarketQuotes(obS, {
        yes_bid: yesBid,
        no_bid: noBid,
        yes_ask: yesAsk,
        no_ask: noAsk,
      });
      yesBid = merged.yes_bid;
      noBid = merged.no_bid;
      yesAsk = merged.yes_ask;
      noAsk = merged.no_ask;
    } else {
      const merged = reconcileLiveAndMarketQuotes(null, {
        yes_bid: yesBid,
        no_bid: noBid,
        yes_ask: yesAsk,
        no_ask: noAsk,
      });
      yesBid = merged.yes_bid;
      noBid = merged.no_bid;
      yesAsk = merged.yes_ask;
      noAsk = merged.no_ask;
    }

    let curSpreadCents: number | null = null;
    if (primaryIsOpen) {
      const closeIso = new Date(closeMs).toISOString();
      curSpreadCents = yesAsk !== null && yesBid !== null ? Math.max(0, yesAsk - yesBid) : null;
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
      this.recordTickerQuote(ticker, yesBid, noBid, yesAsk, noAsk);
    } else {
      this.lastMarketInfo = `${primarySeries} cerrado temporalmente · Escaneando ${enabledSeriesList.length} mercados 15m seleccionados.`;
    }

    const prefetchedPos = extPosRes.status === "fulfilled" ? extPosRes.value : undefined;
    const positionsJustSynced = Array.isArray(prefetchedPos);
    await this.syncExternalPositions(client, cfg, prefetchedPos, true);
    this.syncSettlements(client, cfg).catch(() => {});
    this.resolvePendingMlSnapshots(client).catch((err) => {
      logEvent("WARN", `ML backfill: error inesperado (${String(err?.message || err).slice(0, 140)}).`, this.userId);
    });

    await this.manageSavedPositions(
      client,
      cfg,
      primaryIsOpen ? ticker : undefined,
      primaryIsOpen ? yesBid : undefined,
      primaryIsOpen ? noBid : undefined,
      {
        prefetchedTpOrders,
        positionsJustSynced,
        currentSpreadCents: curSpreadCents,
      }
    );

    const effLocksTick = this.getEffectiveDailyLocks(cfg);
    const todaySpend = getTodaySpend(cfg.mode, this.userId);
    const maxDailyCapTick = effLocksTick.max_daily_spend_usd;
    const remainingDaily = maxDailyCapTick > 0 ? Math.max(0, maxDailyCapTick - todaySpend) : 1_000_000;

    // v2.168 Execution Upgrade #3: Preventive Shard Auto-Rebalance at Minute ~3:00 (2.4m..3.6m)
    // Ensures Shard #0 (55% Macro/FX) and Shard #2 (45% Crypto) are pre-funded BEFORE the 1:30 Endgame burst!
    if (primaryIsOpen && multiScanEnabled && process.env.NODE_ENV !== "test") {
      this.runPreEndgameShardRebalanceCheck(client, cfg, minutesLeft).catch(() => {});
    }

    let primaryAnalysis: any = null;
    if (primaryIsOpen) {
      const targetPrice = extractTargetPrice(market);
      const closeIso = new Date(closeMs).toISOString();
      const stratPre = cfg.strategy_mode || "ai_quant_hybrid";
      const copilotEndgamePre = isCopilotEndgameOnlyMode(cfg);
      let preMinL = Number(cfg.min_minutes_left);
      let preMaxL = Number(cfg.max_minutes_left);
      if (stratPre === "endgame_safe") {
        preMinL = Math.max(0.3, Number(cfg.min_minutes_left ?? 0.4));
        preMaxL = Math.min(3.0, Math.max(0.95, Number(cfg.max_minutes_left ?? 2.8)));
      }
      // Endgame 1:30 stays permanently active across ALL configurations
      preMinL = Math.min(preMinL, 0.4);
      const midRoundGammaBlockedPre =
        !copilotEndgamePre &&
        stratPre !== "endgame_safe" &&
        Number(cfg.midround_gamma_shield_enabled ?? 1) !== 0 &&
        minutesLeft < Math.max(2.0, Math.min(12.0, Number(cfg.midround_min_minutes ?? 4.0)));
      const nowSecPre = Date.now() / 1000;
      const openKeysPre = Object.keys(this.openPositions);
      const maxPosPre = multiScanEnabled ? maxTotalPos : 1;
      const primarySeriesAlreadyOpen =
        Boolean(this.openPositions[ticker]) ||
        openKeysPre.some((tkOpen) => tkOpen.toUpperCase().startsWith(`${primarySeries}-`));
      const primaryTradesCountPre = getMarketTradeCount(cfg.mode, ticker, this.userId);
      const primaryTodayTradesPre = getSeriesTodayTradeCount(cfg.mode, primarySeries, this.userId);
      const maxDailySeriesPre = Math.max(1, Math.trunc(Number(cfg.max_daily_trades_per_series ?? 18)));
      const primaryCanEnterPre =
        stratPre !== "copilot_manual" &&
        !copilotEndgamePre &&
        !midRoundGammaBlockedPre &&
        !this.closeOnly &&
        openKeysPre.length < maxPosPre &&
        !primarySeriesAlreadyOpen &&
        !this.isSeriesSlPaused(primarySeries, nowSecPre) &&
        Date.now() >= this.lowBalanceCooldownUntil &&
        (balance === null || balance >= 0.6) &&
        minutesLeft >= preMinL &&
        minutesLeft <= preMaxL &&
        this.lastRoundOutcomeByTicker[ticker.toUpperCase()] !== "SL" &&
        primaryTodayTradesPre < maxDailySeriesPre &&
        primaryTradesCountPre < Math.max(1, Math.trunc(Number(cfg.max_trades_per_market || 1))) &&
        nowSecPre - (this.lastCloseTs[ticker] || 0) >= Math.min(Math.max(0, Math.trunc(Number(cfg.reentry_cooldown_sec ?? 45))), 24);

      primaryAnalysis = await analyzeMarket({
        series_ticker: primarySeries,
        ticker,
        cfg,
        target_price: targetPrice,
        yes_is_above: marketYesIsAbove(market),
        minutes_left: minutesLeft,
        close_time: closeIso || null,
        synced_now_ms: client.getSyncedNowMs(),
        yes_ask: yesAsk,
        no_ask: noAsk,
        yes_bid: yesBid,
        no_bid: noBid,
        balance_usd: balance,
        remaining_daily_usd: remainingDaily,
        open_position: this.openPositions[ticker] || null,
        ob_summary: latestObSummary,
        skip_ai: !primaryCanEnterPre,
      });
      if (primaryAnalysis && Number(primaryAnalysis.price) > 0) {
        this.setSpotContext(primarySeries, ticker, {
          ticker,
          spotPrice: Number(primaryAnalysis.price),
          targetPrice,
          yesIsAbove: marketYesIsAbove(market),
          atrPct: Number(primaryAnalysis.atr_pct ?? 0.08),
          atrScale: getKalshi15mSeriesInfo(primarySeries).atrScale || 1.0,
          sourceCount: Number((primaryAnalysis as any).spot_sources_count ?? 0) || undefined,
          updatedMs: Date.now(),
        });
      }
      const liveMinutesLeftAfterAnalysis = Number(Math.max(0, (closeMs - Date.now()) / 60_000).toFixed(2));
      this.lastAnalysis = {
        ...primaryAnalysis,
        minutes_left: liveMinutesLeftAfterAnalysis,
        close_time: closeIso,
        yes_ask: yesAsk,
        no_ask: noAsk,
        yes_bid: yesBid,
        no_bid: noBid,
      };
      this.lastAnalysisUpdatedAtMs = Date.now();

      // Evaluate optimal strategy profile with 15m hysteresis so Auto-Perfil never thrashes every 3 minutes
      const spreadCents =
        yesAsk !== null && yesBid !== null ? Math.max(0, yesAsk - yesBid) : (primaryAnalysis?.spread_cents ?? null);
      const spotPx = Number(primaryAnalysis?.price ?? 0);
      const atrPctVal = Number(primaryAnalysis?.atr_pct ?? 0);
      const distAtrRatio =
        targetPrice && spotPx > 0 && atrPctVal > 0
          ? Math.abs(((spotPx - targetPrice) / targetPrice) * 100) / atrPctVal
          : null;
      const autoDecision = selectBestProfileForMarket(
        {
          regime: primaryAnalysis?.regime,
          macro_60m_score: primaryAnalysis?.macro_60m_score,
          macro_60m_label: primaryAnalysis?.macro_60m_label,
          atr_pct: primaryAnalysis?.atr_pct,
          spread_cents: spreadCents,
          rsi: primaryAnalysis?.rsi,
          bb_pos: primaryAnalysis?.bb_pos,
          vol_ratio: primaryAnalysis?.vol_ratio,
          minutes_left: minutesLeft,
          yes_ask: yesAsk,
          no_ask: noAsk,
          dist_atr_ratio: distAtrRatio,
          ai_available: Boolean((process.env.GEMINI_API_KEY || "").trim()),
          balance_usd: balance,
          series_ticker: primarySeries,
          is_weekend: weekendOverlayActive,
        },
        { excludeDiscarded: true }
      );
      this.lastAutoProfileDecision = autoDecision;

      const currentKey = detectActivePresetKey(cfg);
      if (autoDecision.recommended_key && autoDecision.recommended_key !== currentKey) {
        if (this.pendingAutoProfileKey === autoDecision.recommended_key) {
          this.pendingAutoProfileTicks = Math.min(20, this.pendingAutoProfileTicks + 1);
        } else {
          this.pendingAutoProfileKey = autoDecision.recommended_key;
          this.pendingAutoProfileTicks = 1;
        }
      } else {
        this.pendingAutoProfileKey = "";
        this.pendingAutoProfileTicks = 0;
      }

      const autoSelectEnabled =
        !this.isAdminDemoShadow && Number(cfg.auto_select_profile || 0) === 1 && !isCopilotEndgameOnlyMode(cfg);
      const openPositionsCount = Object.keys(this.openPositions).length;
      const switchEval = evaluateAutoProfileRuntimeSwitch({
        autoSelectEnabled,
        openPositionsCount,
        currentStrategyMode: cfg.strategy_mode || "ai_quant_hybrid",
        currentPresetKey: currentKey,
        autoDecision,
        minutesLeft,
        autoEndgameHarvestEnabled: Number(cfg.auto_endgame_harvest ?? 1) === 1,
        elapsedSinceLastSwitchMs: Date.now() - this.lastAutoProfileSwitchTs,
        adminOverridePreset: cfg.admin_strategy_override || "",
        consecutiveTicks: this.pendingAutoProfileTicks,
      });

      // Parte 1, tareas 6/7: la jerarquía es la autoridad final del cambio.
      // En modo `hierarchy`, además del candidato de reglas y emergencias defensivas
      // (spread >= 8c o flash-crash ATR), evaluamos al ganador del backtest 7d cuando
      // difiere del perfil activo — evitando el deadlock donde reglas != backtest.
      const autoSwitchMode = this.getAutoSwitchMode();
      const maxSafeAtrForSeries =
        primarySeries === "KXBTC15M" || primarySeries === "KXETH15M" ? 0.65 : 0.42;
      const isEmergencyDefenseNeeded =
        autoSelectEnabled &&
        openPositionsCount === 0 &&
        currentKey !== "conservador" &&
        autoDecision.recommended_key === "conservador" &&
        ((spreadCents !== null && spreadCents >= 8) || atrPctVal > maxSafeAtrForSeries);
      const backtestProposalKey =
        autoSwitchMode === "hierarchy" &&
        autoSelectEnabled &&
        openPositionsCount === 0 &&
        this.lastProfileRanking?.verdict === "WINNER" &&
        this.lastProfileRanking.winner_key &&
        this.lastProfileRanking.winner_key !== currentKey
          ? this.lastProfileRanking.winner_key
          : null;

      let effectiveTargetKey = switchEval.targetPresetKey;
      let shouldRunHierarchy = switchEval.shouldSwitch && switchEval.reason !== "endgame_rollover";
      if (!shouldRunHierarchy && switchEval.reason !== "endgame_rollover") {
        if (isEmergencyDefenseNeeded) {
          effectiveTargetKey = "conservador";
          shouldRunHierarchy = true;
        } else if (backtestProposalKey) {
          effectiveTargetKey = backtestProposalKey;
          shouldRunHierarchy = true;
        }
      } else if (shouldRunHierarchy && autoSwitchMode === "hierarchy" && backtestProposalKey && !isEmergencyDefenseNeeded) {
        // In hierarchy mode, the 7d backtest is the authoritative proposer (rules veto, never propose solo).
        effectiveTargetKey = backtestProposalKey;
      }

      let hierarchyDecision: ReturnType<typeof decideProfileSwitch> | null = null;
      let hierarchyAllows = switchEval.shouldSwitch && switchEval.reason === "endgame_rollover";
      if (shouldRunHierarchy) {
        hierarchyDecision = decideProfileSwitch({
          mode: autoSwitchMode,
          autoSelectEnabled,
          openPositionsCount,
          adminOverridePreset: cfg.admin_strategy_override || "",
          currentKey,
          candidateKey: effectiveTargetKey,
          ranking: this.lastProfileRanking,
          rules: {
            recommended_key: autoDecision.recommended_key,
            confidence: autoDecision.confidence,
            score_lead: Number(autoDecision.score_lead ?? 0),
          },
          gemini: this.lastGeminiRecommendation
            ? {
                recommended_preset: this.lastGeminiRecommendation.recommended_preset,
                confidence: this.lastGeminiRecommendation.confidence,
              }
            : null,
          regime: {
            regime: autoDecision.metrics.regime,
            macro_60m_score: autoDecision.metrics.macro_60m_score,
            minutes_left: minutesLeft,
            is_weekend: weekendOverlayActive,
            spread_cents: spreadCents,
            atr_pct: atrPctVal > 0 ? atrPctVal : null,
            series_ticker: primarySeries,
          },
          elapsedSinceLastSwitchMs: Date.now() - this.lastAutoProfileSwitchTs,
          consecutiveTicks: this.pendingAutoProfileTicks,
          isEndgameRollover: false,
        });
        hierarchyAllows = hierarchyDecision.allowed;
        if (hierarchyAllows && hierarchyDecision.targetKey) {
          effectiveTargetKey = hierarchyDecision.targetKey;
        }
        if (!hierarchyAllows) {
          // Reset tick counter and deduplicate identical blocked audit entries (30m cooldown)
          // so the 100-entry profile audit log is never flooded every 1s tick.
          this.pendingAutoProfileTicks = 0;
          const nowBlockMs = Date.now();
          const fromAuditKey = currentKey || cfg.strategy_mode || "custom";
          const blockDedupKey = `${fromAuditKey}|${effectiveTargetKey}|${hierarchyDecision.reason}`;
          const shouldLogBlocked =
            !this.isAdminDemoShadow &&
            (this.lastBlockedProfileSwitchLog.key !== blockDedupKey ||
              nowBlockMs - this.lastBlockedProfileSwitchLog.tsMs >= 30 * 60_000);
          if (shouldLogBlocked) {
            this.lastBlockedProfileSwitchLog = { key: blockDedupKey, tsMs: nowBlockMs };
            recordProfileSwitch({
              user_id: this.userId,
              from_key: fromAuditKey,
              to_key: effectiveTargetKey,
              regime: getRegime(nowBlockMs),
              method: "backtest",
              applied: false,
              blocked_reason: hierarchyDecision.reason,
              scores: {
                backtest: this.lastProfileRanking
                  ? {
                      candidate: this.lastProfileRanking.winner_key,
                      pnl_per_round:
                        this.lastProfileRanking.rows.find((r) => r.key === this.lastProfileRanking!.winner_key)?.pnl_per_round ?? null,
                      rank: null,
                    }
                  : null,
                rules: {
                  candidate: autoDecision.recommended_key,
                  score: autoDecision.top_candidates?.[0]?.score ?? null,
                  confidence: autoDecision.confidence,
                },
                gemini: this.lastGeminiRecommendation
                  ? {
                      candidate: this.lastGeminiRecommendation.recommended_preset,
                      confidence: this.lastGeminiRecommendation.confidence,
                      calibrated: false,
                    }
                  : null,
              },
              trailing: {
                outgoing: trailingStatsFromRow(this.lastProfileRanking?.rows.find((r) => r.key === currentKey)),
                incoming: trailingStatsFromRow(this.lastProfileRanking?.rows.find((r) => r.key === effectiveTargetKey)),
              },
              veto: hierarchyDecision.veto,
              hysteresis: {
                elapsed_since_last_switch_ms: nowBlockMs - this.lastAutoProfileSwitchTs,
                min_time_ms: 4 * 3600_000,
                margin_pct: hierarchyDecision.margin_pct,
              },
              reason_es: hierarchyDecision.reason,
              reason_en: hierarchyDecision.reason,
            });
          }
        }
      }
      if (hierarchyAllows && effectiveTargetKey && !this.isAdminDemoShadow) {
        const patch = extractAdaptivePresetPatch(effectiveTargetKey);
        if (Object.keys(patch).length > 0) {
          const elapsedBeforeSwitchMs = Date.now() - this.lastAutoProfileSwitchTs;
          if (!this.isAdminDemoShadow) saveConfig(patch, this.userId);
          Object.assign(cfg, patch);
          this.lastAutoProfileSwitchTs = Date.now();
          this.pendingAutoProfileKey = "";
          this.pendingAutoProfileTicks = 0;
          const switchedLabelEs =
            effectiveTargetKey === autoDecision.recommended_key
              ? autoDecision.label
              : effectiveTargetKey;
          const switchedLabelEn =
            effectiveTargetKey === autoDecision.recommended_key
              ? (autoDecision.label_en || autoDecision.label)
              : effectiveTargetKey;
          this.recordStrategySwitch({
            from_key: currentKey || cfg.strategy_mode || "custom",
            to_key: effectiveTargetKey,
            to_label_es: switchedLabelEs,
            to_label_en: switchedLabelEn,
            trigger: switchEval.reason === "endgame_rollover" ? "endgame_rollover" : "auto_regime",
            condition_es: autoDecision.market_condition_es,
            condition_en: autoDecision.market_condition_en,
            reason_es: autoDecision.reason_es,
            reason_en: autoDecision.reason_en,
            confidence: autoDecision.confidence,
            score_lead: Number(autoDecision.score_lead ?? 0),
            method:
              hierarchyDecision?.method === "backtest"
                ? "backtest"
                : hierarchyDecision?.method === "emergency_rules"
                ? "emergency_rules"
                : "rules",
            veto_reason: hierarchyDecision?.veto?.reason ?? null,
            margin_pct: hierarchyDecision?.margin_pct ?? null,
            backtest_candidate: this.lastProfileRanking?.winner_key ?? null,
            rules_candidate: autoDecision.recommended_key,
            gemini_candidate: this.lastGeminiRecommendation?.recommended_preset ?? null,
          });
          // Registro estructurado (tarea 11): método, puntajes de los tres
          // métodos, trailing del saliente y del entrante, veto.
          recordProfileSwitch({
            user_id: this.userId,
            from_key: currentKey || cfg.strategy_mode || "custom",
            to_key: effectiveTargetKey,
            regime: getRegime(Date.now()),
            method:
              hierarchyDecision?.method === "backtest"
                ? "backtest"
                : hierarchyDecision?.method === "emergency_rules"
                ? "emergency_rules"
                : "rules",
            applied: true,
            blocked_reason: null,
            scores: {
              backtest: this.lastProfileRanking
                ? {
                    candidate: this.lastProfileRanking.winner_key,
                    pnl_per_round:
                      this.lastProfileRanking.rows.find((r) => r.key === this.lastProfileRanking!.winner_key)?.pnl_per_round ?? null,
                    rank: null,
                  }
                : null,
              rules: {
                candidate: autoDecision.recommended_key,
                score: autoDecision.top_candidates?.[0]?.score ?? null,
                confidence: autoDecision.confidence,
              },
              gemini: this.lastGeminiRecommendation
                ? {
                    candidate: this.lastGeminiRecommendation.recommended_preset,
                    confidence: this.lastGeminiRecommendation.confidence,
                    calibrated: false,
                  }
                : null,
            },
            trailing: {
              outgoing: trailingStatsFromRow(this.lastProfileRanking?.rows.find((r) => r.key === currentKey)),
              incoming: trailingStatsFromRow(this.lastProfileRanking?.rows.find((r) => r.key === effectiveTargetKey)),
            },
            veto: hierarchyDecision?.veto ?? null,
            hysteresis: {
              elapsed_since_last_switch_ms: elapsedBeforeSwitchMs,
              min_time_ms: 4 * 3600_000,
              margin_pct: hierarchyDecision?.margin_pct ?? null,
            },
            reason_es: hierarchyDecision?.reason || autoDecision.reason_es,
            reason_en: hierarchyDecision?.reason || autoDecision.reason_en,
          });
          logEvent(
            "INFO",
            `Auto-Perfil adaptó estrategia a "${switchedLabelEs}" (${autoDecision.market_condition_es} · ${autoDecision.confidence}% · +${Number(autoDecision.score_lead ?? 0)}pts): ${hierarchyDecision?.reason || autoDecision.reason_es}`,
            this.userId
          );
        }
      }
    }

    if (cfg.strategy_mode === "copilot_manual") {
      // Even in Copilot Manual, keep Endgame 1:30 always active (0 Mid-Round autonomous entries)
      this.pauseReason = "";
      cfg = {
        ...cfg,
        strategy_mode: "copilot_endgame",
        copilot_endgame_only: 1,
        auto_endgame_harvest: 1,
      };
    }
    void weekendOverlayActive;
    if (this.closeOnly) {
      if (this.autoCloseOnlyDay) {
        if (this.autoCloseOnlySource === "trailing_lock") {
          const lockLbl = this.getTrailingLockSnapshot(cfg).label_es;
          this.pauseReason = `${lockLbl} · Reanuda mañana o pulsa Auto A.`;
        } else {
          const todayPnlCur = getTodayRealizedPnl(cfg.mode, this.userId);
          this.pauseReason = `Meta diaria alcanzada (+$${todayPnlCur.toFixed(2)} / +$${effLocksTick.max_daily_profit_usd.toFixed(0)}). Reanuda automáticamente mañana.`;
        }
      } else {
        this.pauseReason = "Modo Solo Cerrar activo (manual).";
      }
      return;
    }

    const nowTs = Date.now() / 1000;
    // Per-series 15-minute SL pauses never block the whole system; just prune expired ones here.
    this.pruneExpiredSeriesSlPauses(nowTs, true);
    this.pollTelegramCommandsIfDue(cfg);

    // Feature #6: Dynamic Daily Trailing Equity Lock ("Candado de Ganancias Diarias")
    const trailingSnap = this.getTrailingLockSnapshot(cfg);
    if (trailingSnap.triggered) {
      this.pauseReason = `${trailingSnap.label_es} · Reanuda mañana o pulsa Auto A.`;
      this.autoCloseOnlyDay = localDayKey;
      this.autoCloseOnlySource = "trailing_lock";
      this.closeOnly = true;
      if (this.trailingLockHitDay !== localDayKey) {
        this.trailingLockHitDay = localDayKey;
        logEvent("TRADE", `${trailingSnap.label_es} -> pasando a modo Solo Cerrar por hoy.`, this.userId);
        sendSystemPushAlert("🔒 Candado de Ganancia Diaria Activado", trailingSnap.label_es, this.userId);
      }
      this.persistRiskState(cfg.mode);
      return;
    }

    // Feature #7: Automated High-Impact US Macro News Calendar Pause (NFP / CPI / FOMC / Thursday 08:30 ET)
    const macroSnap = this.getMacroCalendarSnapshot(cfg);
    if (macroSnap.active_pause && macroSnap.active_pause.categories === "all") {
      this.pauseReason = `📰 Escudo Noticias Macro (${macroSnap.active_pause.title_es}): reanuda en ${macroSnap.active_pause.resume_in_sec}s.`;
      return;
    }

    const maxLoss = effLocksTick.max_daily_loss_usd;
    const maxProfit = effLocksTick.max_daily_profit_usd;
    if (maxLoss > 0 || maxProfit > 0) {
      const todayPnl = getTodayRealizedPnl(cfg.mode, this.userId);
      if (maxProfit > 0 && todayPnl >= Math.abs(maxProfit)) {
        this.pauseReason = `Meta diaria alcanzada (+$${todayPnl.toFixed(2)} / +$${maxProfit.toFixed(0)}). Reanuda automáticamente mañana.`;
        this.autoCloseOnlyDay = localDayKey;
        this.autoCloseOnlySource = "daily_profit";
        this.closeOnly = true;
        if (this.dailyProfitHitDay !== localDayKey) {
          this.dailyProfitHitDay = localDayKey;
          logEvent("TRADE", `🎯 Meta de ganancia diaria alcanzada (+$${todayPnl.toFixed(2)} >= +$${maxProfit.toFixed(2)}): pausa temporal hasta mañana.`, this.userId);
        }
        this.persistRiskState(cfg.mode);
        return;
      }
      if (maxLoss > 0 && todayPnl <= -Math.abs(maxLoss)) {
        const autoScaleNote = effLocksTick.auto_scaled ? " (Auto-Escala 4.5% saldo)" : "";
        this.pauseReason = `Límite pérdida diaria ($${todayPnl.toFixed(2)} / -$${Math.abs(maxLoss).toFixed(2)}${autoScaleNote}). Reanuda mañana.`;
        if (this.dailyLossHitDay !== localDayKey) {
          this.dailyLossHitDay = localDayKey;
          logEvent("WARN", `🛑 Límite de pérdida diaria alcanzado ($${todayPnl.toFixed(2)} <= -$${Math.abs(maxLoss).toFixed(2)}${autoScaleNote}): pausa temporal hasta mañana.`, this.userId);
          this.persistRiskState(cfg.mode);
        }
        return;
      }
    }

    const maxSpendCfg = effLocksTick.max_daily_spend_usd;
    if (maxSpendCfg > 0 && todaySpend >= maxSpendCfg) {
      this.pauseReason = `Límite gasto diario ($${todaySpend.toFixed(2)}/$${maxSpendCfg.toFixed(0)}). Reanuda mañana.`;
      if (this.dailySpendHitDay !== localDayKey) {
        this.dailySpendHitDay = localDayKey;
        logEvent("WARN", `🛑 Límite de gasto diario alcanzado ($${todaySpend.toFixed(2)}/$${maxSpendCfg.toFixed(2)}): pausa temporal hasta mañana.`, this.userId);
        this.persistRiskState(cfg.mode);
      }
      return;
    }

    this.pauseReason = "";

    const stratCur = cfg.strategy_mode || "ai_quant_hybrid";
    const computeWindowBounds = () => {
      let minL = Number(cfg.min_minutes_left);
      let maxL = Number(cfg.max_minutes_left);
      if (stratCur === "endgame_safe") {
        minL = Math.max(0.3, Number(cfg.min_minutes_left ?? 0.4));
        maxL = Math.min(3.0, Math.max(0.95, Number(cfg.max_minutes_left ?? 2.8)));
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
      marketCfg?: BotConfig;
      btcEdgeDiscount?: number;
      adminQuietDemo?: boolean;
    }

    const buildScanItem = (
      sCode: string,
      tkCode: string,
      mLeft: number,
      yA: number | null,
      nA: number | null,
      spC: number | null,
      an: any,
      status: "open" | "closed" = "open"
    ): MultiScanItem => {
      const sInfo = getKalshi15mSeriesInfo(sCode);
      const eY = Number(an?.edge_yes_cents ?? 0);
      const eN = Number(an?.edge_no_cents ?? 0);
      const bestSide: "yes" | "no" = eY >= eN ? "yes" : "no";
      const slPauseRemS = this.getSeriesSlPauseRemainingSec(sCode, nowTs);
      const slPaused = slPauseRemS > 0;
      const slStreak = this.getSeriesSlStreak(sCode);
      const specStatus = MARKET_SPECIALIZED_PROFILES[sCode]?.status;
      const isEndgameItem = Boolean(an?.is_endgame_harvest);
      const livePaperBlocked =
        status === "open" &&
        multiScanEnabled &&
        sCode !== primarySeries &&
        !isEndgameItem &&
        (specStatus === "discarded" || (cfg.mode === "live" && specStatus === "paper"));
      const blockReason = slPaused
        ? `Pausa post-SL (${slPauseRemS}s)`
        : livePaperBlocked
        ? specStatus === "discarded"
          ? "Descartada (EV negativo)"
          : "Solo Paper/Demo en LIVE (mid-round bloqueado)"
        : status === "open" && an?.decision !== "yes" && an?.decision !== "no"
        ? String(an?.reason || "").slice(0, 120)
        : undefined;
      return {
        series: sCode,
        asset: sInfo.shortLabel || String(an?.asset || sCode.replace(/^KX|15M$/g, "")),
        label: sInfo.label,
        category: sInfo.category,
        status,
        ticker: tkCode,
        minutes_left: Number(Math.max(0, mLeft).toFixed(2)),
        yes_ask: yA,
        no_ask: nA,
        spread_cents: spC,
        decision:
          !slPaused && !livePaperBlocked && status === "open" && (an?.decision === "yes" || an?.decision === "no")
            ? an.decision
            : "wait",
        best_side: bestSide,
        best_edge_cents: status === "open" ? Number(Math.max(eY, eN).toFixed(1)) : 0,
        confluence_score: Number(an?.confluence_score ?? 0),
        regime: status === "open" ? String(an?.regime || "--") : "CERRADO",
        target_usd: Number(an?.sizing_target_usd ?? 0),
        has_open_position: Boolean(tkCode && this.openPositions[tkCode]),
        sl_paused: slPaused,
        sl_pause_remaining_s: slPauseRemS,
        sl_streak: slStreak,
        live_paper_blocked: livePaperBlocked,
        block_reason: blockReason || undefined,
      };
    };

    const candidates: EntryCandidate[] = [];
    const scanSummary: MultiScanItem[] = [];

    if (primaryIsOpen && primaryAnalysis) {
      if (primarySeries === "KXBTC15M") {
        const btcSnap = this.extractBtcLeadFromAnalysis(primaryAnalysis);
        if (btcSnap) this.lastBtcLeadSnapshot = btcSnap;
      }
      if (!multiScanEnabled || enabledSeriesList.includes(primarySeries)) {
        const primarySpecCfg = multiScanEnabled
          ? resolveMarketSpecializedConfig(cfg, primarySeries, { respectUserConfig: true })
          : null;
        let primaryMarketCfg = primarySpecCfg || undefined;
        let primaryQuietDemo = false;
        if (primarySpecCfg) {
          const primarySeriesInSchedule = isWithinTradingSchedule(
            curHour,
            Math.max(0, Math.min(23, Math.trunc(Number(primarySpecCfg.trade_start_hour ?? 0)))),
            Math.max(0, Math.min(23, Math.trunc(Number(primarySpecCfg.trade_end_hour ?? 23))))
          );
          primaryQuietDemo = adminAdaptiveEnabled && cfg.mode === "demo" && !primarySeriesInSchedule;
          if (primaryQuietDemo) {
            primaryMarketCfg = createAdminQuietDemoProfile(primarySpecCfg);
          } else if (!primarySeriesInSchedule && (primaryAnalysis.decision === "yes" || primaryAnalysis.decision === "no")) {
            primaryAnalysis.decision = "wait";
            primaryAnalysis.reason = `Fuera de horario óptimo de ${primarySeries} (${primarySpecCfg.trade_start_hour}:00–${primarySpecCfg.trade_end_hour}:59).`;
          }
        }
        this.captureMlSnapshotFromAnalysis(
          primarySeries,
          ticker,
          new Date(closeMs).toISOString(),
          extractTargetPrice(market),
          marketYesIsAbove(market),
          minutesLeft,
          primaryAnalysis,
          primaryMarketCfg || cfg,
          latestObSummary,
          {
            lastPriceCents: centsFromMarket(market, "last_price", "last_price_dollars"),
            obSource: primaryObSource,
          }
        );
        scanSummary.push(buildScanItem(primarySeries, ticker, minutesLeft, yesAsk, noAsk, curSpreadCents, primaryAnalysis, "open"));
        const primaryEdge =
          primaryAnalysis.decision === "yes"
            ? Number(primaryAnalysis.edge_yes_cents ?? 0)
            : Number(primaryAnalysis.edge_no_cents ?? 0);
        candidates.push({
          series: primarySeries,
          ticker,
          minutesLeft,
          yesAsk,
          noAsk,
          yesBid,
          noBid,
          obFetchedAtMs,
          obSummary: latestObSummary,
          analysis: primaryAnalysis,
          edgeScore: primaryEdge + Number(primaryAnalysis.confluence_score ?? 0) * 0.4,
          marketCfg: primaryMarketCfg,
          adminQuietDemo: primaryQuietDemo,
        });
      }
    } else if (!multiScanEnabled || enabledSeriesList.includes(primarySeries)) {
      scanSummary.push(buildScanItem(primarySeries, "", 0, null, null, null, null, "closed"));
    }

    // Multi-Market Simultaneous Scanner across all user-selected 15m series (concurrency <= 4 + WebSocket L2)
    if (multiScanEnabled) {
      const otherSeries = enabledSeriesList.filter((s) => s !== primarySeries);
      const fastScanCfg: BotConfig = {
        ...cfg,
        strategy_mode: isCopilotEndgameOnlyMode(cfg)
          ? "copilot_endgame"
          : cfg.strategy_mode === "ai_gemini"
          ? "pro_context"
          : cfg.strategy_mode,
      };
      const wsSubscribeBatch = new Set<string>(Object.keys(this.openPositions));
      if (primaryIsOpen && ticker) wsSubscribeBatch.add(ticker);
      // Pre-subscribe cached active tickers BEFORE launching the multi-series scan
      // so WS orderbook snapshots arrive ahead of orderbook reads instead of after.
      const preScanNowMs = Date.now();
      for (const sCode of otherSeries) {
        const cachedMkt = this.getCachedActiveMarketEntry(sCode);
        if (cachedMkt?.market?.ticker && cachedMkt.closeMs > preScanNowMs) {
          wsSubscribeBatch.add(String(cachedMkt.market.ticker));
        }
      }
      if (wsSubscribeBatch.size > 0) {
        client.ensureWsStream(Array.from(wsSubscribeBatch), () => this.triggerWsFillSync());
        this.wsConnected = client.isWsConnected();
      }

      const otherResults = await mapWithConcurrency(otherSeries, 4, async (sCode) => {
        const mkt = await this.getActiveMarketFast(client, sCode, false);
        if (!mkt?.ticker) {
          return { sCode, closed: true as const };
        }
        const cMs = parseIsoMs(mkt.close_time || mkt.expiration_time);
        if (!cMs || cMs <= Date.now()) {
          return { sCode, closed: true as const };
        }
        const tk = String(mkt.ticker);
        const mLeft = (cMs - Date.now()) / 60_000;
        if (!wsSubscribeBatch.has(tk)) {
          wsSubscribeBatch.add(tk);
          client.ensureWsStream([tk], () => this.triggerWsFillSync());
        }
        const { summary: obS, source: obSource } = await client.getLiveOrderbookSummaryFast(tk, 3);
        const fetchedMs = Date.now();
        const mergedMulti = reconcileLiveAndMarketQuotes(obS, {
          yes_bid: centsFromMarket(mkt, "yes_bid", "yes_bid_dollars"),
          no_bid: centsFromMarket(mkt, "no_bid", "no_bid_dollars"),
          yes_ask: centsFromMarket(mkt, "yes_ask", "yes_ask_dollars"),
          no_ask: centsFromMarket(mkt, "no_ask", "no_ask_dollars"),
        });
        const yBid = mergedMulti.yes_bid;
        const nBid = mergedMulti.no_bid;
        const yAsk = mergedMulti.yes_ask;
        const nAsk = mergedMulti.no_ask;
        const sp = yAsk !== null && yBid !== null ? Math.max(0, yAsk - yBid) : null;
        this.recordTickerQuote(tk, yBid, nBid, yAsk, nAsk);

        const baseSeriesSpecCfg = resolveMarketSpecializedConfig(fastScanCfg, sCode, { respectUserConfig: true });
        const seriesInSchedule = isWithinTradingSchedule(
          curHour,
          Math.max(0, Math.min(23, Math.trunc(Number(baseSeriesSpecCfg.trade_start_hour ?? 0)))),
          Math.max(0, Math.min(23, Math.trunc(Number(baseSeriesSpecCfg.trade_end_hour ?? 23))))
        );
        const adminQuietDemo = adminAdaptiveEnabled && cfg.mode === "demo" && !seriesInSchedule;
        const seriesSpecCfg = adminQuietDemo ? createAdminQuietDemoProfile(baseSeriesSpecCfg) : baseSeriesSpecCfg;
        const tPriceCand = extractTargetPrice(mkt);
        const yAboveCand = marketYesIsAbove(mkt);
        const an = await analyzeMarket({
          series_ticker: sCode,
          ticker: tk,
          cfg: seriesSpecCfg,
          target_price: tPriceCand,
          yes_is_above: yAboveCand,
          minutes_left: mLeft,
          close_time: String(mkt?.close_time || mkt?.expiration_time || "") || null,
          synced_now_ms: client.getSyncedNowMs(),
          yes_ask: yAsk,
          no_ask: nAsk,
          yes_bid: yBid,
          no_bid: nBid,
          balance_usd: balance,
          remaining_daily_usd: remainingDaily,
          open_position: this.openPositions[tk] || null,
          ob_summary: obS,
          skip_ai: true,
          allow_stage1_decision_without_ai: seriesSpecCfg.strategy_mode === "ai_quant_hybrid",
        });
        if (Number(an?.price) > 0) {
          this.setSpotContext(sCode, tk, {
            ticker: tk,
            spotPrice: Number(an.price),
            targetPrice: tPriceCand,
            yesIsAbove: yAboveCand,
            atrPct: Number(an.atr_pct ?? 0.08),
            atrScale: getKalshi15mSeriesInfo(sCode).atrScale || 1.0,
            sourceCount: Number((an as any).spot_sources_count ?? 0) || undefined,
            updatedMs: Date.now(),
          });
        }
        if (!seriesInSchedule && !adminQuietDemo && (an.decision === "yes" || an.decision === "no")) {
          an.decision = "wait";
          an.reason = `Fuera de horario óptimo de ${sCode} (${baseSeriesSpecCfg.trade_start_hour}:00–${baseSeriesSpecCfg.trade_end_hour}:59).`;
        }
        this.captureMlSnapshotFromAnalysis(
          sCode,
          tk,
          String(mkt?.close_time || mkt?.expiration_time || "") || null,
          tPriceCand,
          yAboveCand,
          mLeft,
          an,
          seriesSpecCfg,
          obS,
          {
            lastPriceCents: centsFromMarket(mkt, "last_price", "last_price_dollars"),
            obSource,
          }
        );
        return {
          closed: false as const,
          sCode,
          mkt,
          tk,
          mLeft,
          yAsk,
          nAsk,
          yBid,
          nBid,
          sp,
          fetchedMs,
          obS,
          an,
          seriesSpecCfg,
          adminQuietDemo,
        };
      });

      if (wsSubscribeBatch.size > 0) {
        client.ensureWsStream(Array.from(wsSubscribeBatch), () => this.triggerWsFillSync());
        this.wsConnected = client.isWsConnected();
      }

      for (const r of otherResults) {
        if (r.status === "fulfilled" && r.value) {
          if (r.value.closed) {
            scanSummary.push(buildScanItem(r.value.sCode, "", 0, null, null, null, null, "closed"));
          } else {
            const v = r.value;
            if (v.sCode === "KXBTC15M") {
              const btcSnap = this.extractBtcLeadFromAnalysis(v.an);
              if (btcSnap) this.lastBtcLeadSnapshot = btcSnap;
            }
            scanSummary.push(buildScanItem(v.sCode, v.tk, v.mLeft, v.yAsk, v.nAsk, v.sp, v.an, "open"));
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
              edgeScore: decEdge + Number(v.an.confluence_score ?? 0) * 0.4,
              marketCfg: v.seriesSpecCfg,
              adminQuietDemo: v.adminQuietDemo,
            });
          }
        }
      }
      scanSummary.sort((a, b) => {
        if (a.status !== b.status) return a.status === "open" ? -1 : 1;
        return b.best_edge_cents - a.best_edge_cents;
      });
    }
    // ML late sampler (fire-and-forget): refreshes late snapshots every 5 s
    // in the final 90 s of each round using the cached analyses above. The
    // full scan above is too slow to revisit every series inside that window.
    if (multiScanEnabled) {
      this.sampleMlLateSnapshots(client, cfg, enabledSeriesList).catch(() => {});
    }
    // Idea #2: BTC -> Altcoins Lead-Lag Filter & Impulse Sniper
    const btcLeadEnabled = Number(cfg.btc_lead_lag_enabled ?? 1) !== 0;
    const hasAltCryptoSignal =
      btcLeadEnabled &&
      candidates.some(
        (c) =>
          c.series !== "KXBTC15M" &&
          getKalshi15mSeriesInfo(c.series).category === "crypto" &&
          (c.analysis?.decision === "yes" || c.analysis?.decision === "no") &&
          !c.analysis?.is_endgame_harvest
      );
    if (
      hasAltCryptoSignal &&
      (!this.lastBtcLeadSnapshot || Date.now() - this.lastBtcLeadSnapshot.updatedMs > 18_000)
    ) {
      try {
        const [[btcSpot], [, btcCandles]] = await Promise.all([
          fetchCompositeSpotForSeries("KXBTC15M"),
          fetchCandles1m("KXBTC15M", 16),
        ]);
        const effBtcSpot = btcSpot && btcSpot > 0 ? btcSpot : btcCandles[btcCandles.length - 1]?.close || 0;
        if (effBtcSpot > 0 && btcCandles.length >= 4) {
          const prev1 = btcCandles[btcCandles.length - 2]?.close || effBtcSpot;
          const prev3 = btcCandles[btcCandles.length - 4]?.close || prev1;
          const vols = btcCandles.slice(-10).map((b) => Number(b.volume || 0));
          const avgVol = vols.reduce((s, x) => s + x, 0) / Math.max(1, vols.length);
          const curVol = Number(btcCandles[btcCandles.length - 1]?.volume || 0);
          const recent5 = btcCandles.slice(-5).reduce((s, b) => s + b.close, 0) / Math.min(5, btcCandles.length);
          const recent15 = btcCandles.slice(-15).reduce((s, b) => s + b.close, 0) / Math.min(15, btcCandles.length);
          this.lastBtcLeadSnapshot = {
            spotPrice: effBtcSpot,
            chg1mPct: prev1 > 0 ? Number((((effBtcSpot - prev1) / prev1) * 100).toFixed(3)) : 0,
            chg3mPct: prev3 > 0 ? Number((((effBtcSpot - prev3) / prev3) * 100).toFixed(3)) : 0,
            volRatio: avgVol > 0 ? Number((curVol / avgVol).toFixed(2)) : 1,
            emaBullish: recent5 >= recent15,
            updatedMs: Date.now(),
          };
        }
      } catch {}
    }
    if (btcLeadEnabled && this.lastBtcLeadSnapshot) {
      for (const c of candidates) {
        const cCat = getKalshi15mSeriesInfo(c.series).category;
        if (cCat !== "crypto" || c.series === "KXBTC15M" || c.analysis?.is_endgame_harvest) continue;
        const cDec = c.analysis?.decision;
        if (cDec !== "yes" && cDec !== "no") continue;
        const askSide = cDec === "yes" ? c.yesAsk : c.noAsk;
        const bidSide = cDec === "yes" ? c.yesBid : c.noBid;
        const spSide = askSide !== null && bidSide !== null ? Math.max(0, askSide - bidSide) : null;
        const leadEval = evaluateBtcLeadLagSignal({
          enabled: true,
          series: c.series,
          category: cCat,
          isEndgame: false,
          decision: cDec,
          yesIsAbove: c.analysis?.yes_is_above ?? true,
          askCents: askSide,
          spreadCents: spSide,
          btcSnap: this.lastBtcLeadSnapshot,
        });
        if (leadEval.blocked) {
          c.analysis.decision = "wait";
          c.analysis.reason = leadEval.reasonEs;
          updateMlDatasetDecision(c.ticker, "wait", leadEval.reasonEs);
          const scanRow = scanSummary.find((s) => s.series === c.series);
          if (scanRow) scanRow.decision = "wait";
        } else if (leadEval.action === "boost") {
          c.edgeScore += leadEval.edgeScoreBonus;
          c.btcEdgeDiscount = leadEval.edgeDiscountCents;
          c.analysis.reason = `${c.analysis.reason || ""} | ${leadEval.reasonEs}`;
        }
      }
    }

    this.lastMultiScan = scanSummary;
    this.getEndgameRadarLive(cfg).catch(() => {});

    // PRIORITY LEVEL 1: Intra-Market Parity Arbitrage (YES + NO <= 96c, risk-free net profit after fees)
    // Runs across ALL phases of the 15m round (including Phase 3 13:00–15:00 & Overnight 00:00–06:00 ET)
    // with dedicated capital allocation (default 20% of balance) and separate `arb_` inventory.
    const parityArbEnabled = Number(cfg.parity_arb_enabled ?? 1) !== 0;
    this.pruneExpiredParityArbPositions(Date.now());
    if (parityArbEnabled && !this.closeOnly && Date.now() >= this.lowBalanceCooldownUntil && candidates.length > 0) {
      const currentArbAllocatedUsd = Array.from(this.parityArbPositions.values()).reduce(
        (acc, p) => acc + p.total_cost_usd,
        0
      );
      const parityOpps: Array<{ opp: ParityArbOpportunity; closeIso: string | null }> = [];
      for (const c of candidates) {
        if (this.parityArbPositions.has(c.ticker) || this.parityArbInFlight.has(c.ticker) || this.openPositions[c.ticker]) {
          continue;
        }
        const opp = evaluateParityArbOpportunity({
          enabled: true,
          ticker: c.ticker,
          minutesLeft: c.minutesLeft,
          yesAskCents: c.yesAsk,
          noAskCents: c.noAsk,
          orderbook: c.obSummary,
          balanceUsd: balance,
          allocationPct: Number(cfg.parity_arb_allocation_pct ?? 20),
          currentlyAllocatedArbUsd: currentArbAllocatedUsd,
          maxOrderUsd: Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD),
          remainingDailyUsd: remainingDaily,
          maxCombinedCents: Number(cfg.parity_arb_max_combined_cents ?? 96),
          minNetProfitCents: 1.0,
          minBookContracts: 2,
        });
        if (opp.eligible) {
          const mktMeta = this.activeMarketsBySeries.get(c.series)?.market;
          const closeIso = mktMeta ? String(mktMeta.close_time || mktMeta.expiration_time || "") || null : null;
          parityOpps.push({ opp, closeIso });
        }
      }
      this.lastParityArbStatus.last_scan_ms = Date.now();
      this.lastParityArbStatus.active_pairs = this.parityArbPositions.size;
      this.lastParityArbStatus.allocated_usd = Number(currentArbAllocatedUsd.toFixed(2));
      if (parityOpps.length > 0) {
        parityOpps.sort((a, b) => b.opp.netProfitCentsPerCt - a.opp.netProfitCentsPerCt);
        const bestArb = parityOpps[0];
        this.lastParityArbStatus.last_opportunity = `${bestArb.opp.ticker}: ${bestArb.opp.reason}`;
        const arbRes = await this.executeParityArbPair(client, cfg, bestArb.opp, bestArb.closeIso);
        if (arbRes.executed && balance !== null) {
          balance = Math.max(0, balance - arbRes.totalCostUsd);
        }
      }
    }

    const overnightGuardEnabled = Number(cfg.overnight_guard_enabled ?? 1) !== 0;

    const maxAllowedPositions = multiScanEnabled ? maxTotalPos : 1;
    const currentOpenCount = Object.keys(this.openPositions).length;
    const markMlEntryBlocks = (reason: string, allowedTickers: ReadonlySet<string> = new Set()): void => {
      for (const candidate of candidates) {
        const decision = candidate.analysis?.decision;
        if (
          (decision === "yes" || decision === "no") &&
          !allowedTickers.has(candidate.ticker)
        ) {
          updateMlDatasetDecision(candidate.ticker, "wait", reason);
        }
      }
    };
    const hasPotentialDoubleDip =
      Number(cfg.winner_endgame_addons_enabled ?? 1) !== 0 &&
      candidates.some((c) => Boolean(c.analysis?.is_endgame_harvest) && Boolean(this.openPositions[c.ticker]));
    if (currentOpenCount >= maxAllowedPositions && !hasPotentialDoubleDip) {
      markMlEntryBlocks("max_open_positions");
      return;
    }

    // Respect low-balance cooldown so we never hammer Kalshi with insufficient_balance when cash is deployed
    if (Date.now() < this.lowBalanceCooldownUntil) {
      markMlEntryBlocks("low_balance_cooldown");
      return;
    }

    const copilotEndgameActive = isCopilotEndgameOnlyMode(cfg) || cfg.strategy_mode === "copilot_manual";
    const rejectCandidate = (code: BottleneckReasonCode): false => {
      this.recordBottleneckReason(code);
      return false;
    };
    // Filter actionable candidates passing all execution & risk gates, sorted by highest net +EV score
    const eligible = candidates
      .filter((c) => {
        const effC = c.marketCfg || cfg;
        const dec = c.analysis?.decision;
        const isEndgameCand = Boolean(c.analysis?.is_endgame_harvest);
        const isPreEndgameCand = Boolean(c.analysis?.is_pre_endgame_discount);
        if (dec !== "yes" && dec !== "no") {
          return rejectCandidate(classifyBottleneckReason(String(c.analysis?.reason || "")));
        }
        if (this.isAdminDemoShadow) {
          const scheduleCfg = resolveMarketSpecializedConfig(cfg, c.series, { respectUserConfig: true });
          if (
            !canAdminDemoShadowOpenEntry(
              adminAdaptiveEnabled,
              cfg.mode,
              curHour,
              scheduleCfg.trade_start_hour,
              scheduleCfg.trade_end_hour
            )
          ) {
            return rejectCandidate("risk_or_cooldown");
          }
        }
        // v2.165 Opción B: In "Copiloto Manual + Endgame Élite 1:30" mode, NEVER open autonomous mid-round trades!
        if (copilotEndgameActive && !isEndgameCand) return rejectCandidate("risk_or_cooldown");
        // Block secondary Multi-15m mid-round entries on empirically discarded negative-EV markets (e.g. KXZEC15M)
        // AND in LIVE mode also block "paper"-only series (e.g. KXNEAR15M, KXHYPE15M, KXSOL15M, KXINX15M) from draining real funds!
        if (multiScanEnabled && c.series !== primarySeries && !isEndgameCand) {
          const specStatus = MARKET_SPECIALIZED_PROFILES[c.series]?.status;
          if (specStatus === "discarded") return rejectCandidate("paper_only_live");
          if (cfg.mode === "live" && specStatus === "paper") return rejectCandidate("paper_only_live");
        }
        // Global rapid-SL circuit breaker pauses new mid-round entries across ALL series during whipsaw storms
        if (!isEndgameCand && this.globalSlCooldownUntil > nowTs) return rejectCandidate("risk_or_cooldown");
        if (this.isSeriesSlPaused(c.series, nowTs)) return rejectCandidate("risk_or_cooldown");
        if (this.getIocNoFillCooldownRemainingMs(c.ticker) > 0) return rejectCandidate("risk_or_cooldown");
        const sInfoCand = getKalshi15mSeriesInfo(c.series);
        if ((this.categorySlCooldownUntil.get(sInfoCand.category) || 0) > nowTs) return rejectCandidate("risk_or_cooldown");
        // Feature #7: Category-specific Macro News Shield (e.g. EIA Oil/NatGas @ 10:30 ET pauses ONLY commodities)
        if (isCategoryPausedByMacro(sInfoCand.category, macroSnap).paused) return rejectCandidate("risk_or_cooldown");
        // Feature #8: Per-Series 1-Click Blocked Hours from Profitability Heatmap
        const blockedHoursForSeries = cfg.blocked_hours_by_series?.[c.series];
        if (Array.isArray(blockedHoursForSeries) && blockedHoursForSeries.includes(curHour)) {
          return rejectCandidate("risk_or_cooldown");
        }
        const cMinL = isEndgameCand ? 0.65 : c.marketCfg ? Number(c.marketCfg.min_minutes_left ?? effMinLeft) : effMinLeft;
        const cMaxL = isEndgameCand
          ? isPreEndgameCand
            ? 2.65
            : 1.92
          : c.marketCfg
          ? Number(c.marketCfg.max_minutes_left ?? effMaxLeft)
          : effMaxLeft;
        if (c.minutesLeft < cMinL || c.minutesLeft > cMaxL) return rejectCandidate("time_window");

        if (c.adminQuietDemo) {
          if (cfg.mode !== "demo" || isEndgameCand || Object.keys(this.openPositions).length > 0) {
            return rejectCandidate("risk_or_cooldown");
          }
          const quietEdge = dec === "yes" ? Number(c.analysis?.edge_yes_cents ?? 0) : Number(c.analysis?.edge_no_cents ?? 0);
          const quietAsk = dec === "yes" ? c.yesAsk : c.noAsk;
          const quietBid = dec === "yes" ? c.yesBid : c.noBid;
          const quietAtr = Number(c.analysis?.atr_pct ?? 0);
          const quietDailyPnl = getTodayRealizedPnl(cfg.mode, this.userId);
          const quietLossLimit = Math.min(
            Number(effC.max_daily_loss_usd ?? 15),
            Number(effC.max_daily_spend_usd ?? 30)
          );
          if (
            getTodaySpend(cfg.mode, this.userId) >= quietLossLimit ||
            (Number(effC.max_daily_profit_usd ?? 0) > 0 && quietDailyPnl >= Number(effC.max_daily_profit_usd)) ||
            quietAsk === null ||
            quietBid === null ||
            quietAsk < quietBid ||
            quietAsk - quietBid > Number(effC.max_spread_cents ?? 3) ||
            quietEdge < Number(effC.min_edge_cents ?? 9) ||
            quietAtr < Number(effC.min_atr_pct ?? 0.05) ||
            quietAtr > Number(effC.max_atr_pct ?? 0.28)
          ) {
            return rejectCandidate("risk_or_cooldown");
          }
        }

        // v2.168 Alpha Engine #2: "Winner Double-Dip" — allow 1x Endgame 1:30 add-on onto an already-winning risk-free Runner!
        const existingPosOnTicker = this.openPositions[c.ticker];
        const canDoubleDip = this.canWinnerDoubleDipOnPosition({
          pos: existingPosOnTicker,
          side: dec,
          isEndgameCand,
          isPreEndgameCand,
          cushionAtr: Number(c.analysis?.endgame_cushion_atr ?? 0),
          cfg: effC,
        });
        if (existingPosOnTicker && !canDoubleDip) return rejectCandidate("risk_or_cooldown");
        if (!canDoubleDip && Object.keys(this.openPositions).length >= maxAllowedPositions) {
          return rejectCandidate("risk_or_cooldown");
        }
        // Also avoid opening multiple simultaneous contracts on the exact same underlying series
        const alreadyHasSeriesOpen = Object.keys(this.openPositions).some(
          (tkOpen) => tkOpen !== c.ticker && tkOpen.toUpperCase().startsWith(`${c.series}-`)
        );
        if (alreadyHasSeriesOpen) return rejectCandidate("risk_or_cooldown");
        if (!existingPosOnTicker && Object.keys(this.openPositions).some((tkOpen) => tkOpen.toUpperCase().startsWith(`${c.series}-`))) {
          return rejectCandidate("risk_or_cooldown");
        }
        const curTradesInRound = getMarketTradeCount(cfg.mode, c.ticker, this.userId);
        const todayTradesInSeries = getSeriesTodayTradeCount(cfg.mode, c.series, this.userId);
        if (isEndgameCand) {
          // 4 Golden Rules Endgame Gate:
          // 1) Elite zero-contango major benchmarks ONLY (blocks Gold GC=F, commodities, rates, and thin altcoins)
          if (!isEndgameEliteSeries(c.series)) return rejectCandidate("paper_only_live");
          if (this.lastRoundOutcomeByTicker[c.ticker.toUpperCase()] === "SL") return rejectCandidate("risk_or_cooldown");
          if (curTradesInRound >= (canDoubleDip ? 3 : 2)) return rejectCandidate("risk_or_cooldown");
          const maxDailyEndgame = Number(effC.max_daily_trades_per_series ?? cfg.max_daily_trades_per_series ?? 18);
          if (todayTradesInSeries >= maxDailyEndgame) return rejectCandidate("risk_or_cooldown");
          // 2) Orderbook price 89c..94c (or 80c..88c for Pre-Endgame 2:30 >=3.2x ATR) & tight spread <= 4c
          const minEndAsk = isPreEndgameCand ? 80 : 89;
          const maxEndAsk = isPreEndgameCand ? 88 : 94;
          const aPxEnd = dec === "yes" ? c.yesAsk : c.noAsk;
          const bPxEnd = dec === "yes" ? c.yesBid : c.noBid;
          if (aPxEnd === null || bPxEnd === null || aPxEnd < minEndAsk || aPxEnd > maxEndAsk) {
            return rejectCandidate("price_band");
          }
          if (aPxEnd < bPxEnd || aPxEnd - bPxEnd > 4) return rejectCandidate("spread_or_book");
          // 3) Pre-screen Top-3 book depth at exact Ask (0c impact) when orderbook snapshot is present
          if (c.obSummary) {
            const preDepth = planLiquidityProtectedOrder({
              desiredContracts: ENDGAME_MIN_TOP3_BOOK_CONTRACTS,
              side: dec,
              targetAskCents: aPxEnd,
              orderbook: c.obSummary,
              guardMode: "cap_to_book",
              maxBookImpactCents: 0,
            });
            if (preDepth.hasOrderbookData && preDepth.availableAtAsk < ENDGAME_MIN_TOP3_BOOK_CONTRACTS) {
              return rejectCandidate("spread_or_book");
            }
          }
          return true;
        }
        // Mid-Round Late-Gamma & Strike-Cushion Shield (recalibrated default >= 4.0m & >= 0.25x ATR)
        const midRoundGammaCheck = evaluateMidRoundGammaStrikeGate({
          enabled: Number(effC.midround_gamma_shield_enabled ?? cfg.midround_gamma_shield_enabled ?? 1) !== 0,
          isEndgame: false,
          strategyMode: effC.strategy_mode || stratCur,
          minutesLeft: c.minutesLeft,
          minMidRoundMinutes: Number(effC.midround_min_minutes ?? cfg.midround_min_minutes ?? 4.0),
          price: Number.isFinite(Number(c.analysis?.price)) ? Number(c.analysis.price) : null,
          targetPrice: Number.isFinite(Number(c.analysis?.target_price)) ? Number(c.analysis.target_price) : null,
          atrPct: Number(c.analysis?.atr_pct ?? 0),
          minStrikeAtr: Number(effC.midround_min_strike_atr ?? cfg.midround_min_strike_atr ?? 0.25),
        });
        if (!midRoundGammaCheck.allowed) {
          return rejectCandidate(classifyBottleneckReason(midRoundGammaCheck.reasonEs || "strike_chop"));
        }
        // Per-market independent 15m round trade budget scaled dynamically by live market volatility + daily cap + post-SL round lock
        const adaptiveCap = computeAdaptiveRoundTradeCap({
          configuredMaxTrades: Number(effC.max_trades_per_market ?? 3),
          atrPct: Number(c.analysis?.atr_pct ?? 0),
          atrScale: sInfoCand.atrScale,
          minutesLeft: c.minutesLeft,
          lastRoundOutcome: this.lastRoundOutcomeByTicker[c.ticker.toUpperCase()] || null,
          currentTradesInRound: curTradesInRound,
          todaySeriesTrades: todayTradesInSeries,
          maxDailyTradesPerSeries: Number(effC.max_daily_trades_per_series ?? cfg.max_daily_trades_per_series ?? 18),
          strategyMode: effC.strategy_mode || stratCur,
          configuredCooldownSec: Math.max(0, Math.trunc(Number(effC.reentry_cooldown_sec ?? cooldownS))),
          dynamicByVolatility: (effC.dynamic_trades_by_volatility ?? cfg.dynamic_trades_by_volatility ?? 1) !== 0,
        });
        if (adaptiveCap.blockedByDailyCap || adaptiveCap.blockedByRoundSl) return rejectCandidate("risk_or_cooldown");
        if (curTradesInRound >= adaptiveCap.effectiveMaxTrades) return rejectCandidate("risk_or_cooldown");
        // Intra-round re-entry discipline: allow Trade #2 after a winning exit while >= 4.5m remain and Ask <= 66c
        if (curTradesInRound >= 1) {
          if (multiScanEnabled && curTradesInRound >= 2) return rejectCandidate("risk_or_cooldown");
          if (c.minutesLeft < 4.5) return rejectCandidate("time_window");
          const minReentryWaitSec = Math.max(40, adaptiveCap.effectiveCooldownSec);
          if (nowTs - (this.lastCloseTs[c.ticker] || 0) < minReentryWaitSec) return rejectCandidate("risk_or_cooldown");
        } else if (adaptiveCap.effectiveCooldownSec > 0 && nowTs - (this.lastCloseTs[c.ticker] || 0) < adaptiveCap.effectiveCooldownSec) {
          return rejectCandidate("risk_or_cooldown");
        }
        const candEdge =
          dec === "yes" ? Number(c.analysis?.edge_yes_cents ?? 0) : Number(c.analysis?.edge_no_cents ?? 0);
        const effExtraEdge = Math.max(0, adaptiveCap.extraMinEdgeCents - Number(c.btcEdgeDiscount || 0));
        if (effExtraEdge > 0 && candEdge < Number(effC.min_edge_cents ?? 6) + effExtraEdge) {
          return rejectCandidate("low_edge");
        }
        const aPx = dec === "yes" ? c.yesAsk : c.noAsk;
        const bPx = dec === "yes" ? c.yesBid : c.noBid;
        if (aPx === null || bPx === null || aPx < effC.min_price_cents || aPx > effC.max_price_cents) {
          return rejectCandidate("price_band");
        }
        if (curTradesInRound >= 1 && aPx > 66) return rejectCandidate("price_band");
        if (aPx < bPx || aPx - bPx > Math.trunc(Number(effC.max_spread_cents ?? 6))) {
          return rejectCandidate("spread_or_book");
        }
        // 24/7 Overnight Guard (00:00–06:00 America/New_York): pauses pure Momentum, enforces >=15ct L2 depth,
        // tighter spread, and +1.5c extra edge while reserving priority for Parity Arb & Endgame 1:30.
        const overnightCheck = evaluateOvernightEntryGate({
          enabled: overnightGuardEnabled,
          strategyMode: effC.strategy_mode || stratCur,
          isEndgame: false,
          isParityArb: false,
          isWeekendOverreaction: (effC.strategy_mode || stratCur) === "weekend_overreaction",
          assetCategory: sInfoCand.category,
          candEdgeCents: candEdge,
          configuredMinEdgeCents: Number(effC.min_edge_cents ?? 6),
          spreadCents: aPx - bPx,
          configuredMaxSpreadCents: Math.trunc(Number(effC.max_spread_cents ?? 6)),
          side: dec,
          askCents: aPx,
          orderbook: c.obSummary,
        });
        if (!overnightCheck.allowed) return rejectCandidate("risk_or_cooldown");
        return true;
      })
      .sort((a, b) => b.edgeScore - a.edgeScore);

    const eligibleTickers = new Set(eligible.map((candidate) => candidate.ticker));
    markMlEntryBlocks("downstream_entry_risk_gate", eligibleTickers);

    const diagStratLabel = weekendOverlayActive
      ? `${persistedStrategyMode}+weekend_endgame`
      : stratCur;

    if (!eligible.length) {
      this.recordBottleneckScanTick(0, Date.now(), cfg.mode, diagStratLabel);
      return;
    }

    // Zero-blocking pre-entry balance path: only block if balance was never loaded; otherwise refresh asynchronously in background
    if (balance === null) {
      const freshBal = await this.getBalanceFast(client, true);
      if (freshBal !== null) balance = freshBal;
    } else if (Date.now() - this.lastBalanceTs > 12_000) {
      this.getBalanceFast(client, true).catch(() => {});
    }

    const slotsAvailable = Math.max(0, maxAllowedPositions - Object.keys(this.openPositions).length);
    const hasEndgameEligible = eligible.some((e) => Boolean(e.analysis?.is_endgame_harvest));
    const maxEntriesThisTick = multiScanEnabled
      ? hasEndgameEligible
        ? Math.min(Math.max(slotsAvailable, 1), 4)
        : Math.min(slotsAvailable, 2)
      : 1;
    let runningCashBalance = balance;

    // Correlation & Portfolio Risk Guard:
    // 1) Track open exposure by (assetCategory, side) so correlated crypto altcoins never stack 3-4 identical directional bets at once.
    // 2) Deduct worst-case SL risk of open positions from remaining daily loss budget so correlated stops cannot exceed daily loss cap.
    const openByCatSide = new Map<string, number>();
    const openByCatTotal = new Map<string, number>();
    const categoriesEnteredThisTick = new Set<string>();
    const cfgSlCents = Math.max(8, Math.trunc(Number(cfg.sl_cents || 20)));
    let openWorstCaseSlUsd = 0;
    for (const [openTk, openPos] of Object.entries(this.openPositions)) {
      const sPrefix = openTk.split("-")[0].toUpperCase();
      const cat = getKalshi15mSeriesInfo(sPrefix).category;
      const csKey = `${cat}::${openPos.side}`;
      openByCatSide.set(csKey, (openByCatSide.get(csKey) || 0) + 1);
      openByCatTotal.set(cat, (openByCatTotal.get(cat) || 0) + 1);
      const slRiskPerCt = Math.min(openPos.entry_cents, cfgSlCents + 3) / 100;
      openWorstCaseSlUsd += openPos.contracts * slRiskPerCt;
    }

    // Separate gross daily notional spend budget from net daily loss budget so a winning trade
    // never deducts gross notional from `max_daily_loss_usd` and locks out the rest of the day!
    const effDailyLossLimit = Math.max(0, Number(effLocksTick.max_daily_loss_usd || 0));
    const realizedLossToday = Math.max(0, -Number(getTodayRealizedPnl(cfg.mode, this.userId) || 0));
    let remainingLossBudget =
      effDailyLossLimit > 0 ? Math.max(0, effDailyLossLimit - realizedLossToday - openWorstCaseSlUsd) : 1_000_000;
    let runningRemainingDaily =
      maxSpendCfg > 0 ? Math.max(0, maxSpendCfg - todaySpend) : remainingDaily;

    let enteredCount = 0;
    let aiValidationsThisTick = 0;
    const markRemainingEligible = (startIndex: number, reason: string): void => {
      for (const candidate of eligible.slice(startIndex)) {
        updateMlDatasetDecision(candidate.ticker, "wait", reason);
      }
    };
    for (let eligibleIndex = 0; eligibleIndex < eligible.length; eligibleIndex++) {
      const chosen = eligible[eligibleIndex];
      if (enteredCount >= maxEntriesThisTick) {
        markRemainingEligible(eligibleIndex, "per_tick_entry_limit");
        break;
      }
      const isAddingDoubleDip = Boolean(this.openPositions[chosen.ticker]);
      if (!isAddingDoubleDip && Object.keys(this.openPositions).length >= maxAllowedPositions) {
        markRemainingEligible(eligibleIndex, "max_open_positions");
        break;
      }
      if (runningCashBalance !== null && runningCashBalance < 0.6) {
        markRemainingEligible(eligibleIndex, "low_balance");
        break;
      }
      if ((maxSpendCfg > 0 && runningRemainingDaily < 1.0) || (effDailyLossLimit > 0 && remainingLossBudget < 0.5)) {
        markRemainingEligible(eligibleIndex, "daily_risk_budget");
        break;
      }

      const isEndgameChosen = Boolean(chosen.analysis?.is_endgame_harvest);
      const candCat = getKalshi15mSeriesInfo(chosen.series).category;
      const candSide: "yes" | "no" = chosen.analysis.decision;
      const csKey = `${candCat}::${candSide}`;
      const existingSameDirInCat = openByCatSide.get(csKey) || 0;
      const existingTotalInCat = openByCatTotal.get(candCat) || 0;
      // v2.168 Leak #2 Fix: Mid-round entries obey strict per-category correlation caps, whereas independent
      // >=2.5x ATR Endgame 1:30 closes at :00/:15/:30/:45 can harvest multiple Elite series simultaneously!
      if (!isEndgameChosen) {
        const maxSameDirForCat = candCat === "crypto" ? 1 : 2;
        if (existingSameDirInCat >= maxSameDirForCat) {
          updateMlDatasetDecision(chosen.ticker, "wait", "correlated_portfolio_limit");
          continue;
        }
        if (candCat === "crypto" && existingTotalInCat >= 2) {
          updateMlDatasetDecision(chosen.ticker, "wait", "correlated_portfolio_limit");
          continue;
        }
        if (multiScanEnabled && categoriesEnteredThisTick.has(candCat)) {
          updateMlDatasetDecision(chosen.ticker, "wait", "per_tick_category_limit");
          continue;
        }
      }

      // If user runs AI-Hybrid or AI-Gemini and this is a secondary multi-market candidate (which used fast pro_context during scan),
      // run real-time Gemini AI validation on at most 1 top candidate per tick while preserving chosen.marketCfg guardrails!
      if (
        multiScanEnabled &&
        chosen.series !== primarySeries &&
        !chosen.analysis?.is_endgame_harvest &&
        (stratCur === "ai_quant_hybrid" || stratCur === "ai_gemini")
      ) {
        if (aiValidationsThisTick >= 1) {
          updateMlDatasetDecision(chosen.ticker, "wait", "ai_validation_limit");
          continue;
        }
        aiValidationsThisTick++;
        // Refresh quote right before Gemini analysis if stale (>300ms) so AI evaluates live Ask
        if (Date.now() - chosen.obFetchedAtMs > 300) {
          try {
            const { summary: preAiOb } = await client.getLiveOrderbookSummaryFast(chosen.ticker, 3);
            chosen.obSummary = preAiOb;
            chosen.obFetchedAtMs = Date.now();
            if (preAiOb.yes_ask !== null) chosen.yesAsk = preAiOb.yes_ask;
            if (preAiOb.no_ask !== null) chosen.noAsk = preAiOb.no_ask;
            if (preAiOb.yes_bid !== null) chosen.yesBid = preAiOb.yes_bid;
            if (preAiOb.no_bid !== null) chosen.noBid = preAiOb.no_bid;
          } catch {}
        }
        const mktCached = this.activeMarketsBySeries.get(chosen.series)?.market || null;
        const aiVerifyCfg: BotConfig = chosen.marketCfg
          ? { ...chosen.marketCfg, strategy_mode: stratCur }
          : cfg;
        const aiVerified = await analyzeMarket({
          series_ticker: chosen.series,
          ticker: chosen.ticker,
          cfg: aiVerifyCfg,
          target_price: mktCached ? extractTargetPrice(mktCached) : chosen.analysis?.target_price ?? null,
          yes_is_above: mktCached ? marketYesIsAbove(mktCached) : true,
          minutes_left: chosen.minutesLeft,
          yes_ask: chosen.yesAsk,
          no_ask: chosen.noAsk,
          yes_bid: chosen.yesBid,
          no_bid: chosen.noBid,
          balance_usd: runningCashBalance,
          remaining_daily_usd: runningRemainingDaily,
          open_position: null,
        });
        if (aiVerified.decision !== candSide) {
          this.recordBottleneckReason("ai_veto");
          updateMlDatasetDecision(chosen.ticker, "wait", "ai_revalidation_block");
          continue;
        }
        chosen.analysis = aiVerified;
      }

      const spentUsd = await this.executeCandidateEntry({
        client,
        cfg: chosen.marketCfg || cfg,
        chosen,
        primarySeries,
        multiScanEnabled,
        stratCur: chosen.marketCfg?.strategy_mode || stratCur,
        availableBalanceUsd: runningCashBalance,
        remainingDailyUsd: runningRemainingDaily,
        maxSpendCfg,
        todaySpend,
      });

      if (spentUsd === -1) {
        // Low balance intercepted cleanly; stop opening further entries this tick
        this.recordBottleneckReason("risk_or_cooldown");
        markRemainingEligible(eligibleIndex, "low_balance_entry_intercept");
        break;
      }
      if (spentUsd > 0) {
        enteredCount++;
        categoriesEnteredThisTick.add(candCat);
        openByCatSide.set(csKey, existingSameDirInCat + 1);
        openByCatTotal.set(candCat, existingTotalInCat + 1);
        if (runningCashBalance !== null) {
          runningCashBalance = Math.max(0, runningCashBalance - spentUsd * 1.03);
        }
        if (maxSpendCfg > 0) {
          runningRemainingDaily = Math.max(0, runningRemainingDaily - spentUsd);
        }
        if (effDailyLossLimit > 0) {
          remainingLossBudget = Math.max(0, remainingLossBudget - spentUsd * 0.45);
        }
      }
    }
    this.recordBottleneckScanTick(enteredCount, Date.now(), cfg.mode, diagStratLabel);
  }

  private pruneExpiredParityArbPositions(nowMs = Date.now()): void {
    for (const [tk, pos] of this.parityArbPositions.entries()) {
      const closeMs = pos.close_time ? Date.parse(pos.close_time) : NaN;
      const expiredByClose = Number.isFinite(closeMs) && nowMs - closeMs > 25_000;
      const expiredByAge = nowMs - pos.opened_at_ms > 16 * 60_000;
      if (expiredByClose || expiredByAge) {
        this.parityArbPositions.delete(tk);
      }
    }
    let allocated = 0;
    let lockedProfit = 0;
    for (const p of this.parityArbPositions.values()) {
      allocated += p.total_cost_usd;
      lockedProfit += p.locked_net_profit_usd;
    }
    this.lastParityArbStatus.active_pairs = this.parityArbPositions.size;
    this.lastParityArbStatus.allocated_usd = Number(allocated.toFixed(2));
    this.lastParityArbStatus.locked_profit_usd = Number(lockedProfit.toFixed(2));
  }

  getParityArbSnapshot(cfg: BotConfig) {
    this.pruneExpiredParityArbPositions(Date.now());
    return {
      enabled: Number(cfg.parity_arb_enabled ?? 1) !== 0,
      max_combined_cents: Number(cfg.parity_arb_max_combined_cents ?? 96),
      allocation_pct: Number(cfg.parity_arb_allocation_pct ?? 20),
      active_pairs: this.parityArbPositions.size,
      allocated_usd: this.lastParityArbStatus.allocated_usd,
      locked_profit_usd: this.lastParityArbStatus.locked_profit_usd,
      last_scan_ms: this.lastParityArbStatus.last_scan_ms,
      last_opportunity: this.lastParityArbStatus.last_opportunity,
      last_execution: this.lastParityArbStatus.last_execution,
      positions: Array.from(this.parityArbPositions.values()),
    };
  }

  getOvernightGuardSnapshot(cfg: BotConfig, nowMs = Date.now()): OvernightWindowStatus {
    return evaluateOvernightWindow(Number(cfg.overnight_guard_enabled ?? 1) !== 0, nowMs);
  }

  getSprint2CalibrationReport(forceRefresh = false): OutOfSampleCalibrationReport {
    const nowMs = Date.now();
    if (!forceRefresh && this.sprint2CalibrationCache && nowMs - this.sprint2CalibrationCache.tsMs < 60_000) {
      return this.sprint2CalibrationCache.report;
    }
    const liveTrades = getAllTradesSnapshot("live", this.userId).slice(-500);
    const samples = extractCalibrationSamplesFromTrades(liveTrades);
    const report = buildOutOfSampleCalibrationReport(samples, {
      minSamples: 30,
      trainRatio: 0.7,
      permutationIterations: 500,
    });
    this.sprint2CalibrationCache = { tsMs: nowMs, report };
    return report;
  }

  getPlattCalibrationReport(
    forceRefresh = false,
    opts: { forwardSplitTsMs?: number; includeMlBackfillAux?: boolean } = {}
  ): PlattOutOfSampleReport {
    const nowMs = Date.now();
    const fwdTs = Number.isFinite(opts.forwardSplitTsMs) ? Number(opts.forwardSplitTsMs) : 0;
    if (
      !forceRefresh &&
      this.plattCalibrationCache &&
      this.plattCalibrationCache.forwardTs === fwdTs &&
      nowMs - this.plattCalibrationCache.tsMs < 60_000
    ) {
      return this.plattCalibrationCache.report;
    }
    const liveTrades = getAllTradesSnapshot("live", this.userId);
    const mlSnaps = getMlDatasetRecordsReadonly();
    const extraction = extractAutonomousCalibrationSamples(liveTrades, mlSnaps, {
      includeMlBackfillAux: opts.includeMlBackfillAux !== false,
      mode: "live",
    });
    let report: PlattOutOfSampleReport;
    if (fwdTs > 0) {
      const mainCombined = extraction.combinedSamples.filter((s) => s.tsMs < fwdTs);
      const fwdSamples = extraction.combinedSamples.filter((s) => s.tsMs >= fwdTs);
      report = buildPlattOutOfSampleReport(
        {
          ...extraction,
          combinedSamples: mainCombined,
        },
        {
          trainRatio: 0.7,
          forwardSamples: fwdSamples,
          bootstrapIterations: 400,
        }
      );
    } else {
      report = buildPlattOutOfSampleReport(extraction, {
        trainRatio: 0.7,
        bootstrapIterations: 400,
      });
    }
    this.plattCalibrationCache = { tsMs: nowMs, forwardTs: fwdTs, report };
    return report;
  }

  getPanicFadeShadowSummary(recentLimit = 30): PanicFadeShadowSummary {
    return this.panicFadeTracker.getSummary(recentLimit);
  }

  getQuantShadowLabSummary(): {
    ofi_vpin_enabled: boolean;
    as_binary_maker_enabled: boolean;
    vpin_toxic_threshold: number;
    maker_queue_penetration_cents: number;
    tracked_ofi_tickers: number;
    simulator: ShadowMakerSummary;
    sample_ofi: CksOfiVpinSnapshot | null;
  } {
    const cfg = getConfig(this.userId);
    const activeTk = this.lastMarketData?.ticker || "";
    const vpinThresh = Number(cfg.shadow_vpin_toxic_threshold ?? 0.65);
    return {
      ofi_vpin_enabled: Number(cfg.shadow_ofi_vpin_enabled ?? 0) === 1,
      as_binary_maker_enabled: Number(cfg.shadow_as_binary_maker_enabled ?? 0) === 1,
      vpin_toxic_threshold: vpinThresh,
      maker_queue_penetration_cents: Math.max(0, Math.min(3, Math.trunc(Number(cfg.shadow_maker_queue_penetration_cents ?? 1)))),
      tracked_ofi_tickers: this.quantOfiTracker.size(),
      simulator: this.quantShadowSim.getSummary(),
      sample_ofi: activeTk ? this.quantOfiTracker.getSnapshot(activeTk, { vpinToxicThreshold: vpinThresh }) : null,
    };
  }

  getSprint2MarkoutSummary(recentLimit = 30): MarkoutSummary {
    return this.markoutTracker.getSummary(recentLimit);
  }

  getHoldToSettlementShadowSummary(
    mode: "live" | "demo" | "all" = "all",
    recentLimit = 20
  ): HoldToSettlementShadowSummary {
    const records = getHoldToSettlementShadowRecords(this.userId);
    return computeHoldToSettlementSummary(records, { mode, recentLimit });
  }

  applySprint2CalibratedProbYes(cfg: BotConfig, rawProbYes: number): number {
    // Strictly gated behind use_calibrated_prob_live (default 0 / OFF).
    // Legacy sprint2_calibrator_enabled MUST NOT silently mutate live probabilities (it collapsed NO fair prob ~50% in anti-slippage).
    const liveEnabled = Number(cfg.use_calibrated_prob_live ?? 0) === 1;
    if (!liveEnabled) return rawProbYes;
    const plattReport = this.getPlattCalibrationReport(false);
    if (plattReport.status === "ready" && plattReport.platt) {
      const clamped = Math.max(1e-4, Math.min(1 - 1e-4, rawProbYes));
      const z = plattReport.platt.a * Math.log(clamped / (1 - clamped)) + plattReport.platt.b;
      return Math.max(1e-4, Math.min(1 - 1e-4, 1 / (1 + Math.exp(-z))));
    }
    return rawProbYes;
  }

  evaluateSprint2PhaseAGate(params: {
    cfg: BotConfig;
    minutesLeft: number;
    side: "yes" | "no";
    bidCents: number | null;
    askCents: number | null;
    rawProbYes: number;
    confluenceCount: number;
    obiAligned?: boolean;
    leadLagAligned?: boolean;
    inventoryNetContracts?: number;
    contracts: number;
  }): PhaseAMakerQuotePlan {
    const calProbYes = this.applySprint2CalibratedProbYes(params.cfg, params.rawProbYes);
    const fairSideProb = params.side === "yes" ? calProbYes : 1 - calProbYes;
    return evaluatePhaseAMakerQuote({
      enabled: Number(params.cfg.sprint2_phase_a_maker_enabled ?? 0) === 1,
      minutesLeft: params.minutesLeft,
      side: params.side,
      bidCents: params.bidCents,
      askCents: params.askCents,
      fairSideProb,
      confluenceCount: params.confluenceCount,
      obiAligned: params.obiAligned,
      leadLagAligned: params.leadLagAligned,
      inventoryNetContracts: params.inventoryNetContracts,
      contracts: params.contracts,
      minEdgeMakerCents: 7,
      minPriceCents: 42,
      maxPriceCents: 66,
    });
  }

  evaluateSprint2PhaseDGate(params: {
    cfg: BotConfig;
    secondsLeft: number;
    targetPrice: number;
    currentSpot: number;
    yesIsAbove?: boolean | null;
    lockedSamples: ReadonlyArray<number>;
    sigma1sPct?: number;
    yesAskCents: number | null;
    noAskCents: number | null;
    contracts: number;
    phase?: "phase_c_preclose" | "phase_d_twap";
  }): PhaseDTwapEntryDecision {
    return evaluatePhaseDTwap60sEntry({
      enabled: Number(params.cfg.sprint2_phase_d_twap_enabled ?? 0) === 1,
      secondsLeft: params.secondsLeft,
      lockedSamples: params.lockedSamples,
      currentSpot: params.currentSpot,
      targetPrice: params.targetPrice,
      yesIsAbove: params.yesIsAbove,
      sigma1sPct: params.sigma1sPct,
      yesAskCents: params.yesAskCents,
      noAskCents: params.noAskCents,
      contracts: params.contracts,
      minNetEdgeCents: 2.5,
      maxAskCents: 95,
      phase: params.phase,
    });
  }

  /**
   * Executes an atomic 2-leg Parity Arbitrage pair (YES + NO < $1.00):
   * 1. Acquires per-ticker mutex so no concurrent tick can double-fire.
   * 2. Sends Leg 1 IOC FIRST on the LESS liquid side (`arb_` prefix).
   * 3. Sends Leg 2 IOC ONLY for the exact filled quantity of Leg 1, bounded by `maxSafeLeg2`.
   * 4. If Leg 2 misses or partially fills, immediately unwinds the unhedged excess to neutralize legging risk.
   * 5. Records the matched pair in `parityArbPositions` (separate from directional `openPositions`).
   */
  async executeParityArbPair(
    client: KalshiClient,
    cfg: BotConfig,
    opp: ParityArbOpportunity,
    closeTimeIso: string | null = null
  ): Promise<{
    executed: boolean;
    matchedContracts: number;
    unhedgedContracts: number;
    unwoundContracts: number;
    totalCostUsd: number;
    lockedNetProfitUsd: number;
    leg1ClientOrderId: string;
    leg2ClientOrderId: string;
    reason: string;
  }> {
    const emptyRes = (reason: string) => ({
      executed: false,
      matchedContracts: 0,
      unhedgedContracts: 0,
      unwoundContracts: 0,
      totalCostUsd: 0,
      lockedNetProfitUsd: 0,
      leg1ClientOrderId: "",
      leg2ClientOrderId: "",
      reason,
    });

    if (!opp.eligible || opp.plannedContracts < 1) return emptyRes(opp.reason || "not_eligible");
    if (
      this.parityArbInFlight.has(opp.ticker) ||
      this.parityArbPositions.has(opp.ticker) ||
      this.openPositions[opp.ticker]
    ) {
      return emptyRes("mutex_or_position_exists");
    }

    this.parityArbInFlight.add(opp.ticker);
    this.markTickerOrderInFlight(opp.ticker);
    try {
      const arbPrefix = buildStrategyClientOrderPrefix("arb");
      const leg1Res = await client.placeLimitOrder(
        opp.ticker,
        opp.firstLegSide,
        opp.plannedContracts,
        opp.firstLegAskCents,
        0,
        arbPrefix
      );
      const leg1Filled = Math.max(0, Math.trunc(Number(leg1Res?.filled || 0)));
      const leg1Price = Math.max(1, Math.min(99, Math.trunc(Number(leg1Res?.avg_price_cents || opp.firstLegAskCents))));
      const leg1Cid = String(leg1Res?.client_order_id || `${arbPrefix}leg1`);

      if (leg1Filled <= 0) {
        logEvent(
          "INFO",
          `[ARB PARIDAD] Pata 1 (${opp.firstLegSide.toUpperCase()} @ ${opp.firstLegAskCents}¢) sin fill IOC en ${opp.ticker} — abortado sin riesgo.`,
          this.userId
        );
        return {
          ...emptyRes("leg1_no_fill"),
          leg1ClientOrderId: leg1Cid,
        };
      }

      // Leg 2: ONLY exact `leg1Filled` quantity, bounded strictly to guaranteed net-profitable ceiling
      const maxSafeLeg2 = computeMaxSafeSecondLegAsk(leg1Price, 0.25);
      const leg2Slip = Math.max(0, Math.min(2, maxSafeLeg2 - opp.secondLegAskCents));
      let leg2Filled = 0;
      let leg2Price = opp.secondLegAskCents;
      let leg2Cid = `${arbPrefix}leg2`;
      try {
        const leg2Res = await client.placeLimitOrder(
          opp.ticker,
          opp.secondLegSide,
          leg1Filled,
          opp.secondLegAskCents,
          leg2Slip,
          arbPrefix
        );
        leg2Filled = Math.max(0, Math.trunc(Number(leg2Res?.filled || 0)));
        leg2Price = Math.max(1, Math.min(99, Math.trunc(Number(leg2Res?.avg_price_cents || opp.secondLegAskCents))));
        leg2Cid = String(leg2Res?.client_order_id || leg2Cid);
      } catch (e2: any) {
        logEvent(
          "WARN",
          `[ARB PARIDAD] Error en Pata 2 (${opp.secondLegSide.toUpperCase()}) en ${opp.ticker}: ${e2?.message || e2}. Iniciando unwind inmediato.`,
          this.userId
        );
      }

      const matchedContracts = Math.min(leg1Filled, leg2Filled);
      const unhedgedContracts = Math.max(0, leg1Filled - matchedContracts);
      let unwoundContracts = 0;

      // Anti-Legging Risk Unwind: immediately flatten any unmatched Leg 1 excess
      if (unhedgedContracts > 0) {
        try {
          const unwindRes = await client.sellPosition(
            opp.ticker,
            opp.firstLegSide,
            unhedgedContracts,
            Math.max(1, leg1Price - 2),
            2
          );
          unwoundContracts = Math.max(0, Math.trunc(Number(unwindRes?.filled || 0)));
          logEvent(
            "WARN",
            `[ARB PARIDAD] Legging parcial en ${opp.ticker}: pareados=${matchedContracts}ct, excedente=${unhedgedContracts}ct, unwind=${unwoundContracts}ct (${opp.firstLegSide.toUpperCase()}).`,
            this.userId
          );
        } catch (unwindErr: any) {
          logEvent(
            "WARN",
            `[ARB PARIDAD] Falló unwind automático de ${unhedgedContracts}ct en ${opp.ticker}: ${unwindErr?.message || unwindErr}`,
            this.userId
          );
        }
      }

      if (matchedContracts <= 0) {
        return {
          executed: false,
          matchedContracts: 0,
          unhedgedContracts,
          unwoundContracts,
          totalCostUsd: 0,
          lockedNetProfitUsd: 0,
          leg1ClientOrderId: leg1Cid,
          leg2ClientOrderId: leg2Cid,
          reason: unwoundContracts >= unhedgedContracts ? "leg2_missed_unwound" : "leg2_missed_partial_unwind",
        };
      }

      const yesEntry = opp.firstLegSide === "yes" ? leg1Price : leg2Price;
      const noEntry = opp.firstLegSide === "no" ? leg1Price : leg2Price;
      const combined = yesEntry + noEntry;
      const feesPerCt = Number((kalshiTakerFeeCents(yesEntry) + kalshiTakerFeeCents(noEntry)).toFixed(3));
      const netProfitPerCt = Number((100 - combined - feesPerCt).toFixed(3));
      const totalCostUsd = Number(((matchedContracts * (combined + feesPerCt)) / 100).toFixed(2));
      const lockedNetProfitUsd = Number(((matchedContracts * netProfitPerCt) / 100).toFixed(2));

      const arbPos: ParityArbPosition = {
        ticker: opp.ticker,
        contracts: matchedContracts,
        yes_entry_cents: yesEntry,
        no_entry_cents: noEntry,
        combined_cents: combined,
        fees_cents_per_ct: feesPerCt,
        locked_net_profit_usd: lockedNetProfitUsd,
        total_cost_usd: totalCostUsd,
        leg1_client_order_id: leg1Cid,
        leg2_client_order_id: leg2Cid,
        opened_at_ms: Date.now(),
        close_time: closeTimeIso,
      };
      this.parityArbPositions.set(opp.ticker, arbPos);
      this.pruneExpiredParityArbPositions(Date.now());
      this.lastParityArbStatus.last_execution = `${opp.ticker} ×${matchedContracts}ct YES(${yesEntry}¢)+NO(${noEntry}¢)=${combined}¢ → +$${lockedNetProfitUsd.toFixed(2)} neto`;

      const leg1CostUsd = Number(((matchedContracts * leg1Price) / 100).toFixed(2));
      const leg2CostUsd = Number(((matchedContracts * leg2Price) / 100).toFixed(2));
      recordTrade({
        mode: cfg.mode,
        ticker: opp.ticker,
        side: `${opp.firstLegSide} (ARB)`,
        contracts: matchedContracts,
        price_cents: leg1Price,
        cost_usd: leg1CostUsd,
        client_order_id: leg1Cid,
        reason: `[ARB PARIDAD Pata 1/2] YES ${yesEntry}¢ + NO ${noEntry}¢ = ${combined}¢ | Neto garantizado +${netProfitPerCt.toFixed(2)}¢/ct (+$${lockedNetProfitUsd.toFixed(2)})`,
        status: "filled",
        pnl_usd: 0,
        user_id: this.userId,
      });
      recordTrade({
        mode: cfg.mode,
        ticker: opp.ticker,
        side: `${opp.secondLegSide} (ARB)`,
        contracts: matchedContracts,
        price_cents: leg2Price,
        cost_usd: leg2CostUsd,
        client_order_id: leg2Cid,
        reason: `[ARB PARIDAD Pata 2/2] Par bloqueado a $1.00 | Costo $${totalCostUsd.toFixed(2)} | Ganancia fija +$${lockedNetProfitUsd.toFixed(2)}`,
        status: "filled",
        pnl_usd: 0,
        user_id: this.userId,
      });
      logEvent(
        "TRADE",
        `⚖️ [ARB PARIDAD YES+NO] ${opp.ticker} ×${matchedContracts}ct | YES ${yesEntry}¢ + NO ${noEntry}¢ = ${combined}¢ (fees ${feesPerCt.toFixed(2)}¢) | Ganancia fija al cierre: +$${lockedNetProfitUsd.toFixed(2)}`,
        this.userId
      );

      return {
        executed: true,
        matchedContracts,
        unhedgedContracts,
        unwoundContracts,
        totalCostUsd,
        lockedNetProfitUsd,
        leg1ClientOrderId: leg1Cid,
        leg2ClientOrderId: leg2Cid,
        reason: "parity_arb_locked",
      };
    } finally {
      this.parityArbInFlight.delete(opp.ticker);
      this.clearTickerOrderInFlight(opp.ticker);
    }
  }

  private async executeCandidateEntry(params: {
    client: KalshiClient;
    cfg: BotConfig;
    chosen: {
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
      marketCfg?: BotConfig;
    };
    primarySeries: string;
    multiScanEnabled: boolean;
    stratCur: string;
    availableBalanceUsd: number | null;
    remainingDailyUsd: number;
    maxSpendCfg: number;
    todaySpend: number;
  }): Promise<number> {
    const {
      client,
      cfg,
      chosen,
      primarySeries,
      multiScanEnabled,
      stratCur,
      availableBalanceUsd,
      remainingDailyUsd,
      maxSpendCfg,
      todaySpend,
    } = params;

    const execTicker = chosen.ticker;
    const execAnalysis = chosen.analysis;
    const decision: "yes" | "no" = execAnalysis.decision;

    let askPrice = (decision === "yes" ? chosen.yesAsk : chosen.noAsk)!;
    const bidPrice = (decision === "yes" ? chosen.yesBid : chosen.noBid)!;
    let execObSummary: OrderbookLevelsLike | null = chosen.obSummary;

    const aiPred = execAnalysis.ai_prediction;
    const isEndgameEntry = Boolean(execAnalysis?.is_endgame_harvest) || stratCur === "endgame_safe";
    const isPreEndgameEntry = Boolean(execAnalysis?.is_pre_endgame_discount);
    const endgameMinAskGuard = isPreEndgameEntry ? 76 : 89;
    const endgameMaxAskGuard = isPreEndgameEntry ? 92 : 94;
    const endgameMinEdgeGuard = isPreEndgameEntry ? 6.5 : 5.3;
    const endgameMult = Math.max(0.5, Math.min(4.0, Number(cfg.endgame_size_mult ?? 1.5)));
    const isolateGeminiExits = Number(cfg.sprint2_isolate_gemini_exits_enabled ?? 0) === 1;
    const validAiPred = !isolateGeminiExits && isValidAiPredictionForExecution(aiPred);
    const aiMult = isEndgameEntry
      ? endgameMult
      : validAiPred &&
          typeof aiPred.suggested_contracts_mult === "number" &&
          (stratCur === "ai_quant_hybrid" || stratCur === "ai_gemini")
        ? Math.max(0.5, Math.min(1.5, aiPred.suggested_contracts_mult))
        : 1;
    const rawFairSideProb = resolveEntrySideProbability({
      side: decision,
      fairYesCents: execAnalysis?.fair_yes_cents,
      fairNoCents: execAnalysis?.fair_no_cents,
      probModelsFairYes: execAnalysis?.prob_models?.fair_prob_yes,
      probModelsEnsemble: execAnalysis?.prob_models?.ensemble,
    });
    const useLiveCalibratedProb = Number(cfg.use_calibrated_prob_live ?? 0) === 1;
    const rawProbYesForCal = decision === "yes" ? rawFairSideProb : 1 - rawFairSideProb;
    const calProbYes = useLiveCalibratedProb
      ? this.applySprint2CalibratedProbYes(cfg, rawProbYesForCal)
      : rawProbYesForCal;
    const fairSideProb = useLiveCalibratedProb
      ? decision === "yes"
        ? calProbYes
        : 1 - calProbYes
      : rawFairSideProb;

    // Sprint 2 S7 Phase D (01:00 -> 00:00) TWAP-60s: strictly SHADOW observer while 0 real markouts exist (never blocks/alters LIVE Endgame)
    const isSprint2PhaseDWindow =
      Number(cfg.sprint2_phase_d_twap_enabled ?? 0) === 1 &&
      isEndgameEntry &&
      chosen.minutesLeft <= 1.0 &&
      chosen.minutesLeft > 0;
    if (isSprint2PhaseDWindow) {
      const targetPxD = Number(execAnalysis?.target_price ?? 0);
      const liveProxyD = brtiStream.getLiveBrtiProxy(chosen.series);
      const curSpotD = Number(liveProxyD?.spot ?? execAnalysis?.price ?? 0);
      const ticks1sD = brtiStream.getRecentTicks1s(chosen.series, 60).map((t) => t.value);
      if (targetPxD > 0 && curSpotD > 0 && ticks1sD.length >= 10) {
        const phaseDPlan = this.evaluateSprint2PhaseDGate({
          cfg,
          secondsLeft: Math.max(1, Math.round(chosen.minutesLeft * 60)),
          targetPrice: targetPxD,
          currentSpot: curSpotD,
          yesIsAbove: execAnalysis?.yes_is_above ?? true,
          lockedSamples: ticks1sD,
          yesAskCents: chosen.yesAsk,
          noAskCents: chosen.noAsk,
          contracts: 1,
          phase: "phase_d_twap",
        });
        logEvent(
          "INFO",
          `[S7 SHADOW] Fase D TWAP-60s evaluó ${execTicker} (sin alterar LIVE): ${phaseDPlan.shouldEnter && phaseDPlan.side === decision ? "APROBADO" : "OMITIDO"} — ${phaseDPlan.reasonEs}`,
          this.userId
        );
      }
    }

    let res: any = {};
    let orderObj: any = {};
    let filled = 0;

    let freshBid = bidPrice;
    const obAgeMs = Date.now() - chosen.obFetchedAtMs;
    const wsLiveForEntry = client.isWsConnected();
    // When WebSocket L2 is connected, getLiveOrderbookSummaryFast reads memory in ~0.01ms (0 network RTT!);
    // when on HTTP fallback, avoid a duplicate pre-order HTTP RTT unless quote is >550ms old.
    if (isEndgameEntry && !isEndgameEliteSeries(chosen.series)) {
      return 0;
    }
    if (isCopilotEndgameOnlyMode(cfg) && !isEndgameEntry) {
      return 0;
    }
    const mktCfg =
      chosen.marketCfg ||
      (multiScanEnabled ? resolveMarketSpecializedConfig(cfg, chosen.series, { respectUserConfig: true }) : cfg);
    // Sprint 2 v2.174.0 (20/12/2026 audit): Hard Mid-Round price floor (42c Maker post_only / 50c Taker, core <=66c)
    // and KXETH15M vs KXBTC15M shadow/demo differentiator (flag-gated, OFF by default).
    const ethDiff = resolveSeriesExecutionDifferentiator(
      chosen.series,
      Number(cfg.sprint2_eth_stricter_filter_enabled ?? 0) === 1
    );
    const preSpread = askPrice > 0 && bidPrice > 0 ? askPrice - bidPrice : 0;
    const isSmartMakerFirstPlanned =
      !isEndgameEntry &&
      Number(cfg.smart_maker_first_enabled ?? 1) !== 0 &&
      bidPrice >= 1 &&
      preSpread >= 1 &&
      preSpread <= 6 &&
      chosen.minutesLeft >= 2.6;
    const plannedIsMakerPostOnly =
      !isEndgameEntry &&
      (Number(cfg.maker_entry || 0) === 1 ||
        isSmartMakerFirstPlanned ||
        (Number(cfg.sprint2_phase_a_maker_enabled ?? 0) === 1 &&
          chosen.minutesLeft > 11.0 &&
          chosen.minutesLeft <= 14.2));
    const plannedMakerLimitPx =
      preSpread >= 2 ? Math.min(askPrice - 1, bidPrice + 1) : bidPrice;
    const plannedEvalPriceCents = plannedIsMakerPostOnly ? plannedMakerLimitPx : askPrice;

    const trackFunnel = chosen.series === "KXBTC15M" || chosen.series === "KXETH15M";
    if (trackFunnel) {
      recordFunnelStep(this.automatonFunnel, chosen.series, "scan");
      recordFunnelStep(this.automatonFunnel, chosen.series, "time_gamma");
      recordFunnelStep(this.automatonFunnel, chosen.series, "chop_strike");
    }

    const strictFloorCheck = evaluateUnifiedOrderPriceFloor({
      enabled: Number(cfg.sprint2_strict_price_floor_enabled ?? 1) === 1,
      source: isEndgameEntry
        ? "endgame"
        : Number(cfg.sprint2_phase_a_maker_enabled ?? 0) === 1 &&
          chosen.minutesLeft > 11.0 &&
          chosen.minutesLeft <= 14.2
        ? "phase_a_maker"
        : "mid_round",
      isMakerPostOnly: plannedIsMakerPostOnly,
      priceCents: plannedEvalPriceCents,
      makerMinCents: Number(cfg.price_floor_maker_cents ?? 42),
      takerMinCents: Number(cfg.price_floor_taker_cents ?? 50),
      maxCoreCents: 66,
    });
    if (!strictFloorCheck.allowed) {
      logEvent("INFO", `Sprint 2 ${strictFloorCheck.reasonEs} [${execTicker}]`, this.userId);
      return 0;
    }
    if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "price_band");

    const baseConfiguredEdgeCents = resolveUnifiedMinEdgeCents(
      {
        ...cfg,
        min_edge_cents: Number(mktCfg.min_edge_cents ?? cfg.min_edge_cents ?? 5),
      },
      { isMaker: plannedIsMakerPostOnly }
    );
    const plannedIsMakerApplied = Boolean(plannedIsMakerPostOnly && plannedMakerLimitPx < askPrice);
    const plannedSideFeeCents = plannedIsMakerApplied
      ? kalshiMakerFeeCents(plannedEvalPriceCents)
      : kalshiTakerFeeCents(plannedEvalPriceCents);
    const rawInitialEdgeFromAnalysis =
      decision === "yes"
        ? Number(execAnalysis?.edge_yes_cents ?? NaN)
        : Number(execAnalysis?.edge_no_cents ?? NaN);
    // Keep initial edge and fresh edge strictly aligned to the exact same side probability & Maker/Taker fee.
    const initialSideEdgeCents = useLiveCalibratedProb
      ? Number((fairSideProb * 100 - plannedEvalPriceCents - plannedSideFeeCents).toFixed(1))
      : Number.isFinite(rawInitialEdgeFromAnalysis)
      ? rawInitialEdgeFromAnalysis
      : Number((fairSideProb * 100 - plannedEvalPriceCents - plannedSideFeeCents).toFixed(1));
    if (!isEndgameEntry && useLiveCalibratedProb && initialSideEdgeCents < baseConfiguredEdgeCents) {
      logEvent(
        "INFO",
        `Calibración Platt OOS en vivo descartó ${execTicker} (${decision.toUpperCase()}): edge_inicial=${formatSignedCents(initialSideEdgeCents, 1)} < mín ${formatSignedCents(baseConfiguredEdgeCents, 1)} (prob_usada=${(fairSideProb * 100).toFixed(1)}%).`,
        this.userId
      );
      return 0;
    }
    if (!isEndgameEntry && ethDiff.extraMinEdgeCents > 0) {
      const preEdgeEth = initialSideEdgeCents;
      const reqEdgeEth = baseConfiguredEdgeCents + ethDiff.extraMinEdgeCents;
      if (preSpread > ethDiff.maxSpreadCents || preEdgeEth < reqEdgeEth) {
        if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "eth_stricter");
        logEvent(
          "INFO",
          `Sprint 2 ${ethDiff.noteEs} Bloqueada entrada ${execTicker}: spread=${preSpread}¢ (máx ${ethDiff.maxSpreadCents}¢), edge=${preEdgeEth.toFixed(1)}¢ (mín ${reqEdgeEth.toFixed(1)}¢).`,
          this.userId
        );
        return 0;
      }
    }
    if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "min_edge");

    let guardFreshEdgeCents: number | null = null;
    // Refresh orderbook immediately for Endgame if Top-3 book depth wasn't loaded yet, if series requires Exit-Book-Depth verification, or if quote is stale (>550ms)
    const specExitBookFloor = !isEndgameEntry ? Number(MARKET_SPECIALIZED_PROFILES[chosen.series]?.min_exit_book_depth || 0) : 0;
    const needFreshBookPreEntry =
      wsLiveForEntry ||
      obAgeMs > 550 ||
      specExitBookFloor > 0 ||
      (isEndgameEntry && (!execObSummary || (!execObSummary.yes_levels?.length && !execObSummary.no_levels?.length)));
    if (needFreshBookPreEntry) {
      const { summary: freshS, source: freshObSrc } = await client.getLiveOrderbookSummaryFast(execTicker, 3, {
        forExecution: true,
      });
      if (freshObSrc === "http_error") {
        logEvent("WARN", `Entrada abortada en ${execTicker}: libro de órdenes fresco no disponible (http_error).`, this.userId);
        return 0;
      }
      execObSummary = freshS;
      const liveAsk = decision === "yes" ? freshS.yes_ask : freshS.no_ask;
      const liveBid = decision === "yes" ? freshS.yes_bid : freshS.no_bid;
      const liveSpread = liveAsk !== null && liveBid !== null ? liveAsk - liveBid : preSpread;
      const liveSmartMakerEligible =
        !isEndgameEntry &&
        Number(cfg.smart_maker_first_enabled ?? 1) !== 0 &&
        liveBid !== null &&
        liveBid >= 1 &&
        liveSpread >= 1 &&
        liveSpread <= 6 &&
        chosen.minutesLeft >= 2.6;
      const effectiveIsMakerPostOnly =
        !isEndgameEntry &&
        (Number(cfg.maker_entry || 0) === 1 ||
          liveSmartMakerEligible ||
          (Number(cfg.sprint2_phase_a_maker_enabled ?? 0) === 1 &&
            chosen.minutesLeft > 11.0 &&
            chosen.minutesLeft <= 14.2));
      const fairSideCents = isEndgameEntry ? 100 : fairSideProb * 100;
      const effMinEdgeGuard = isEndgameEntry
        ? endgameMinEdgeGuard
        : Math.max(
            0,
            Number(
              cfg.anti_slippage_min_edge_cents ??
                (effectiveIsMakerPostOnly
                  ? cfg.edge_min_maker_cents ?? mktCfg.min_edge_cents ?? 7
                  : cfg.edge_min_taker_cents ?? mktCfg.min_edge_cents ?? 8)
            )
          );
      const preEntryEdgeCents = initialSideEdgeCents;
      // Allow +2c drift when excess edge >= +2c (+3c when >= +5c) so valid Mid-Round entries aren't aborted
      // during 1-2s Gemini latency while evaluateFreshEntryPrice still enforces freshEdge >= effMinEdgeGuard!
      const adaptiveMaxDriftCents = isEndgameEntry
        ? 1
        : preEntryEdgeCents >= effMinEdgeGuard + 5
        ? 3
        : preEntryEdgeCents >= effMinEdgeGuard + 2
        ? 2
        : 1;
      const guard = evaluateFreshEntryPrice({
        plannedAsk: askPrice,
        liveAsk,
        liveBid,
        minPriceCents: isEndgameEntry
          ? endgameMinAskGuard
          : effectiveIsMakerPostOnly
          ? Number(cfg.price_floor_maker_cents ?? mktCfg.min_price_cents ?? cfg.min_price_cents ?? 42)
          : Number(mktCfg.min_price_cents ?? cfg.min_price_cents ?? 50),
        maxPriceCents: isEndgameEntry ? endgameMaxAskGuard : Number(mktCfg.max_price_cents ?? cfg.max_price_cents),
        maxSpreadCents: isEndgameEntry ? 4 : Math.trunc(Number(mktCfg.max_spread_cents ?? cfg.max_spread_cents ?? 6)),
        fairSideCents,
        minEdgeCents: effMinEdgeGuard,
        maxDriftCents: adaptiveMaxDriftCents,
        maxDropCents: isEndgameEntry ? 3 : 5,
        isMakerPostOnly: effectiveIsMakerPostOnly,
      });
      if (!guard.allowed) {
        if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "anti_slippage_blocked");
        const breakdown = formatAntiSlippageBlockBreakdown({
          edgeInicialCents: preEntryEdgeCents,
          probUsada: fairSideCents / 100,
          lado: decision,
          askFrescoCents: liveAsk,
          evalPriceCents: guard.evalPriceCents,
          feeCents: guard.feeCents,
          edgeFrescoCents: guard.freshEdgeCents,
          isMaker: guard.isMakerApplied,
        });
        logEvent(
          "INFO",
          `Protección anti-slippage en ${execTicker} (${decision.toUpperCase()}): ${guard.reason} [${breakdown}]`,
          this.userId
        );
        return 0;
      }
      askPrice = guard.execAsk;
      guardFreshEdgeCents = guard.freshEdgeCents;
      if (liveBid !== null) freshBid = liveBid;
    }
    if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "anti_slippage");

    // Golden Rule #4 + v2.168 Upgrade #1: Dynamic Quality Bankroll Sizing (10% conservative -> 12% standard -> 16%–18% A+ >=3.3x ATR)
    // Pre-Endgame 2:30 carries 2+ minutes of unhedged gamma risk without SL, so cap it conservatively (5% Forex/basis-prone, 7% crypto).
    const hasPositiveBalance = availableBalanceUsd !== null && Number.isFinite(availableBalanceUsd) && availableBalanceUsd > 0;
    const isBasisProneSeries = getKalshi15mSeriesInfo(chosen.series).category !== "crypto";
    const endgameQualityPlan = computeEndgameQualityBankrollPct({
      cushionAtr: Number(execAnalysis?.endgame_cushion_atr ?? 2.6),
      askCents: askPrice,
    });
    const scaledEndgamePlan = applyEndgameSizeMultiplier(endgameQualityPlan, cfg.endgame_size_mult, {
      isPreEndgame: isPreEndgameEntry,
      isBasisProne: isBasisProneSeries,
      baseOrderSizePct: Number(cfg.order_size_pct ?? 4),
    });
    const effectiveEndgameMaxCapPct = scaledEndgamePlan.maxCapPct;
    const effectiveEndgameOrderPct = scaledEndgamePlan.orderSizePct;
    const endgameMaxPctCapUsd = hasPositiveBalance
      ? Number((availableBalanceUsd! * (effectiveEndgameMaxCapPct / 100)).toFixed(2))
      : HARD_MAX_ORDER_USD;
    const configuredMaxOrderUsd = Math.min(HARD_MAX_ORDER_USD, Math.max(1, Number(cfg.max_order_usd ?? HARD_MAX_ORDER_USD)));
    const streakSnap = !isEndgameEntry ? this.getStreakSizerSnapshot(cfg, chosen.series) : null;
    const baseProfileSeriesMult = Number(
      (getActiveProfileRiskMult(cfg) * getSeriesRiskMultiplier(chosen.series)).toFixed(2)
    );
    const effectiveMaxOrderUsd = isEndgameEntry
      ? Math.max(1, Math.min(configuredMaxOrderUsd, endgameMaxPctCapUsd))
      : configuredMaxOrderUsd;
    const overnightSizingWin = evaluateOvernightWindow(Number(cfg.overnight_guard_enabled ?? 1) !== 0);
    const overnightSizeMult = isEndgameEntry ? 1.0 : overnightSizingWin.sizeMult;

    // Quant Decision Intelligence (5-layer institutional gate & dynamic sizing):
    // IV/RV volatility surface + Spot micro-orderflow + Chicago session profile + Meta-Labeling tier.
    const liveSideEdgeCents =
      guardFreshEdgeCents !== null
        ? guardFreshEdgeCents
        : Number(
            (
              fairSideProb * 100 -
              plannedEvalPriceCents -
              (plannedIsMakerApplied ? kalshiMakerFeeCents(plannedEvalPriceCents) : kalshiTakerFeeCents(askPrice))
            ).toFixed(2)
          );
    const qdiEval = evaluateQuantDecisionIntelligence({
      enabled: true,
      isEndgame: isEndgameEntry,
      isWeekendOverreaction: stratCur === "weekend_overreaction",
      side: decision,
      spotPrice: Number(execAnalysis?.price ?? 0) || null,
      targetPrice: Number(execAnalysis?.target_price ?? 0) || null,
      yesIsAbove: execAnalysis?.yes_is_above ?? null,
      minutesLeft: chosen.minutesLeft,
      yesBid: decision === "yes" ? freshBid : chosen.yesBid,
      yesAsk: decision === "yes" ? askPrice : chosen.yesAsk,
      noBid: decision === "no" ? freshBid : chosen.noBid,
      noAsk: decision === "no" ? askPrice : chosen.noAsk,
      fairSideProb,
      edgeCents: liveSideEdgeCents,
      minEdgeCents: resolveUnifiedMinEdgeCents(
        {
          ...cfg,
          min_edge_cents: Number(mktCfg.min_edge_cents ?? cfg.min_edge_cents ?? 5),
        },
        { isMaker: plannedIsMakerPostOnly }
      ),
      candles: Array.isArray(execAnalysis?.candles_tail) ? execAnalysis.candles_tail : null,
      atrPct: Number.isFinite(execAnalysis?.atr_pct) ? Number(execAnalysis.atr_pct) : null,
      obiImbalance: Number.isFinite(execAnalysis?.orderbook_flow?.obi)
        ? Number(execAnalysis.orderbook_flow.obi)
        : null,
      overnightGuardAlreadyApplied: overnightSizingWin.active,
    });
    const recordPostSlipBlock = (reasonKey: string): void => {
      if (trackFunnel) recordFunnelPostAntislipBlock(this.automatonFunnel, chosen.series, reasonKey);
    };
    const logPostSlipOnce = (dedupeKey: string, msg: string, cooldownMs = 30_000): void => {
      const nowLogMs = Date.now();
      const prev = this.lastPostAntiSlipLogMs.get(dedupeKey) || 0;
      if (nowLogMs - prev >= cooldownMs) {
        this.lastPostAntiSlipLogMs.set(dedupeKey, nowLogMs);
        logEvent("INFO", msg, this.userId);
      }
    };
    // Persist deduplicated QDI High-IV calibration shadow telemetry (30-bar RV, raw vs fair IV/RV, edge,
    // and auto-resolved settlement outcome) for both TRUE_HIGH_IV blocks and LAGGED_BOOK_EV rescues.
    if (
      qdiEval.applied &&
      qdiEval.highIvShadow?.triggered &&
      !this.isAdminDemoShadow &&
      Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0
    ) {
      const hivAction = qdiEval.highIvShadow.action === "allowed_lagged_ev" ? "allowed_lagged_ev" : "blocked";
      const hivClass = qdiEval.highIvShadow.classification;
      const closeTimeIso =
        this.openPositions[execTicker]?.close_time ||
        (typeof execAnalysis?.close_time === "string" ? execAnalysis.close_time : null) ||
        new Date(Date.now() + Math.max(1, chosen.minutesLeft) * 60_000).toISOString();
      appendHoldToSettlementShadowRecord(
        this.userId,
        createHoldToSettlementShadowRecord({
          recordKind: "qdi_high_iv_shadow",
          mode: cfg.mode === "live" ? "live" : "demo",
          ticker: execTicker,
          side: decision,
          entryPriceCents: plannedEvalPriceCents,
          contracts: Math.max(1, Math.trunc(Number(cfg.contracts_per_trade || 3))),
          entryExecType: plannedIsMakerApplied ? "maker" : "taker",
          closeTime: closeTimeIso,
          ivRvRatio: qdiEval.ivRv.ivRvRatio ?? null,
          fairIvRvRatio: qdiEval.ivRv.fairIvRvRatio ?? null,
          rvSampleBars: qdiEval.ivRv.rvSampleBars ?? null,
          edgeCents: liveSideEdgeCents,
          qdiHighIvClass: hivClass,
          qdiHighIvAction: hivAction,
          pRaw: Number.isFinite(rawFairSideProb) ? rawFairSideProb : null,
          pUsed: Number.isFinite(fairSideProb) ? fairSideProb : null,
          orderId: `qdi-hiv-${execTicker}-${decision}-${hivClass}-${hivAction}`,
        })
      );
    }
    if (qdiEval.applied && !qdiEval.allowed) {
      const qdiReasonKey =
        qdiEval.ivRv.regime === "ADVERSE_HIGH_IV" &&
        qdiEval.ivRv.ivRvRatio !== null &&
        qdiEval.ivRv.ivRvRatio > 2.0 &&
        /sobreprecio extremo|C_REDUCE en entrada alta/i.test(qdiEval.reasonEs)
          ? "qdi_high_iv_gate"
          : liveSideEdgeCents < qdiEval.requiredMinEdgeCents
          ? "qdi_edge_gate"
          : "qdi_quality_gate";
      recordPostSlipBlock(qdiReasonKey);
      const nowQdiMs = Date.now();
      const lastLog = this.lastQdiRejectLogMs.get(execTicker) || 0;
      if (nowQdiMs - lastLog >= 15_000) {
        this.lastQdiRejectLogMs.set(execTicker, nowQdiMs);
        logEvent(
          "INFO",
          formatPlattQdiTraceLog({
            ticker: execTicker,
            side: decision,
            pRaw: rawFairSideProb,
            pUsed: fairSideProb,
            plattLive: useLiveCalibratedProb,
            edgeFinalCents: liveSideEdgeCents,
            qdi: qdiEval,
            gateReasonCode: qdiReasonKey,
          }),
          this.userId
        );
      }
      return 0;
    }
    const qdiSizeMult = !isEndgameEntry && qdiEval.applied ? qdiEval.sizeMultiplier : 1.0;

    const sizingBase = computeDynamicPositionSize({
      sizingMode: isEndgameEntry && hasPositiveBalance ? "pct_balance" : ((cfg.sizing_mode || "pct_balance") as SizingMode),
      orderSizePct: isEndgameEntry && hasPositiveBalance ? effectiveEndgameOrderPct : Number(cfg.order_size_pct ?? 4),
      orderSizeUsd: Number(cfg.order_size_usd ?? 100),
      contractsPerTrade: Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(Number(cfg.contracts_per_trade || 3)))),
      maxOrderUsd: effectiveMaxOrderUsd,
      useKelly: isEndgameEntry ? false : Boolean(Number(cfg.use_kelly ?? 1)),
      kellyFraction: Number(mktCfg.kelly_fraction ?? cfg.kelly_fraction ?? 0.25),
      fairProb: fairSideProb,
      priceCents: askPrice,
      balanceUsd: availableBalanceUsd,
      remainingDailyUsd,
      aiContractsMult: isEndgameEntry ? (hasPositiveBalance ? 1.0 : scaledEndgamePlan.multApplied) : aiMult,
      profileRiskMult: isEndgameEntry
        ? 1.0
        : Number((baseProfileSeriesMult * (streakSnap?.risk_mult ?? 1.0) * overnightSizeMult * qdiSizeMult).toFixed(2)),
    });
    // Idea #4 House-Money Guard: when Streak Accelerator is in 1.25x boost mode, cap any extra contracts
    // strictly to <= 30% of today's realized profit so base principal is NEVER increased!
    let sizing = sizingBase;
    if (!isEndgameEntry && streakSnap && streakSnap.mode === "boost" && streakSnap.max_extra_house_money_usd > 0) {
      const sizing1x = computeDynamicPositionSize({
        sizingMode: (cfg.sizing_mode || "pct_balance") as SizingMode,
        orderSizePct: Number(cfg.order_size_pct ?? 4),
        orderSizeUsd: Number(cfg.order_size_usd ?? 100),
        contractsPerTrade: Math.max(1, Math.min(HARD_MAX_CONTRACTS_PER_ORDER, Math.trunc(Number(cfg.contracts_per_trade || 3)))),
        maxOrderUsd: effectiveMaxOrderUsd,
        useKelly: Boolean(Number(cfg.use_kelly ?? 1)),
        kellyFraction: Number(mktCfg.kelly_fraction ?? cfg.kelly_fraction ?? 0.25),
        fairProb: fairSideProb,
        priceCents: askPrice,
        balanceUsd: availableBalanceUsd,
        remainingDailyUsd,
        aiContractsMult: aiMult,
        profileRiskMult: Number((baseProfileSeriesMult * overnightSizeMult * qdiSizeMult).toFixed(2)),
      });
      const extraHouseContractsCap = Math.max(
        0,
        Math.floor(streakSnap.max_extra_house_money_usd / Math.max(0.02, askPrice / 100))
      );
      const cappedContracts = Math.min(sizingBase.contracts, sizing1x.contracts + extraHouseContractsCap);
      if (cappedContracts < sizingBase.contracts) {
        sizing = { ...sizingBase, contracts: cappedContracts };
      }
    }

    // Strict fee-inclusive cash ceiling so Kalshi HTTP 400 insufficient_balance NEVER fires
    const unitWithFeeUsd = (askPrice + kalshiTakerFeeCents(askPrice) + 0.5) / 100;
    const maxAffordableByCash =
      availableBalanceUsd !== null
        ? Math.max(0, Math.floor((availableBalanceUsd * 0.92) / Math.max(0.02, unitWithFeeUsd)))
        : sizing.contracts;
    let contracts = Math.min(sizing.contracts, maxAffordableByCash);

    // Protect an armed Daily Trailing Equity Lock floor so a single losing trade can NEVER gap-crash
    // a green day through the profit floor into red (fixes +$48.47 peak -> -$50.84 wipeout).
    const activeTrailingSnap = this.getTrailingLockSnapshot(cfg);
    if (contracts >= 1 && activeTrailingSnap.armed) {
      const configuredSlCents = Math.max(12, Math.trunc(Number(mktCfg.sl_cents ?? cfg.sl_cents ?? 18)));
      const unitWorstLossUsd = isEndgameEntry
        ? unitWithFeeUsd
        : Math.min(unitWithFeeUsd, (configuredSlCents + kalshiTakerFeeCents(askPrice) * 2) / 100);
      const lockCap = capEntryContractsToTrailingLockBuffer({
        lockSnapshot: activeTrailingSnap,
        desiredContracts: contracts,
        maxLossPerContractUsd: unitWorstLossUsd,
        isEndgame: isEndgameEntry,
      });
      if (lockCap.capped) {
        if (lockCap.contracts < 1) {
          recordPostSlipBlock("trailing_equity_lock");
          logEvent(
            "INFO",
            `Candado Diario armado (colchón $${activeTrailingSnap.buffer_to_floor_usd.toFixed(2)}): entrada en ${execTicker} omitida para proteger suelo +$${activeTrailingSnap.floor_usd.toFixed(2)}.`,
            this.userId
          );
          return 0;
        }
        contracts = lockCap.contracts;
      }
    }

    if (contracts < 1 || (maxSpendCfg > 0 && todaySpend >= maxSpendCfg)) {
      const spendReached = maxSpendCfg > 0 && todaySpend >= maxSpendCfg;
      const cashShort = availableBalanceUsd !== null && availableBalanceUsd < unitWithFeeUsd;
      const reasonKey = spendReached ? "daily_spend_cap" : cashShort ? "insufficient_balance" : "sizing_zero_contracts";
      recordPostSlipBlock(reasonKey);
      if (cashShort) {
        this.lowBalanceCooldownUntil = Date.now() + 20_000;
      }
      logPostSlipOnce(
        `${execTicker}:${reasonKey}`,
        spendReached
          ? `Entrada post anti-slip omitida en ${execTicker}: tope de gasto diario alcanzado ($${todaySpend.toFixed(2)} / $${maxSpendCfg.toFixed(2)}).`
          : cashShort
          ? `Entrada post anti-slip omitida en ${execTicker}: saldo libre insuficiente ($${Number(availableBalanceUsd ?? 0).toFixed(2)} < $${unitWithFeeUsd.toFixed(2)}/ct).`
          : `Entrada post anti-slip omitida en ${execTicker}: tamaño calculado = 0 contratos (sizing=${sizing.contracts}, cashCap=${maxAffordableByCash}, ask=${askPrice}¢).`
      );
      return 0;
    }

    // Anti-Air-Pocket Liquidity Gate (Bid exit depth + Ask entry depth on thin-book altcoins like HYPE/DOGE/NEAR):
    if (specExitBookFloor > 0 && execObSummary) {
      const depthGuard = evaluateMidRoundBookDepthGuard({
        orderbook: execObSummary,
        side: decision,
        contracts,
        minExitBookDepth: specExitBookFloor,
        minAskEntryDepth: 10,
      });
      if (!depthGuard.allowed) {
        recordPostSlipBlock("midround_book_depth");
        logEvent(
          "INFO",
          `Protección anti-hueco de liquidez en ${execTicker} (${decision.toUpperCase()}): ${depthGuard.reason}; entrada omitida.`,
          this.userId
        );
        return 0;
      }
    }

    // Optional Global Portfolio Risk Gate (no-op by default; NEVER blocks Endgame 1:30, exits, Hard SL, or Target Shield; fail-open on error).
    if (!isEndgameEntry && this.globalRiskGate !== NOOP_GLOBAL_RISK_GATE) {
      let gateDecision: GlobalRiskGateDecision = { allowed: true, code: "OK" };
      try {
        gateDecision = await this.globalRiskGate.canOpenKalshiEntry({
          userId: this.userId,
          mode: cfg.mode,
          seriesTicker: chosen.series,
          marketTicker: execTicker,
          side: decision,
          yesIsAbove: execAnalysis?.yes_is_above ?? true,
          contracts,
          priceCents: askPrice,
          maxLossUsd: Number(((contracts * (askPrice + kalshiTakerFeeCents(askPrice))) / 100).toFixed(2)),
        });
      } catch {
        gateDecision = { allowed: true, code: "OK" };
      }
      if (!gateDecision.allowed) {
        recordPostSlipBlock("portfolio_risk_supervisor");
        logEvent(
          "INFO",
          `🛡️ Supervisor Global bloqueó entrada nueva en ${execTicker}: ${gateDecision.reason || gateDecision.code}`,
          this.userId
        );
        return 0;
      }
    }

    const handleInsufficientBalance = async (err: any): Promise<boolean> => {
      if (!isInsufficientBalanceOrShardError(err)) {
        return false;
      }
      const realBal = await client.getBalance(true).catch(() => 0);
      this.lastBalance = realBal ?? 0;
      this.lastBalanceTs = Date.now();
      this.lowBalanceCooldownUntil = Date.now() + 25_000;
      if (Date.now() - this.lastLowBalanceLogMs >= 60_000) {
        this.lastLowBalanceLogMs = Date.now();
        logEvent(
          "INFO",
          `Capital disponible en Kalshi ($${Number(this.lastBalance || 0).toFixed(2)}) comprometido o pendiente de reparto entre Shards; esperando liquidez libre.`,
          this.userId
        );
      }
      return true;
    };

    // Lock ticker while placing buy + saving openPositions + placing resting TP Maker so
    // concurrent WS fill sync never misclassifies the bot's own entry as a manual position.
    this.markTickerOrderInFlight(execTicker);
    let entryMostlyMaker = false;
    let smartMakerWeightedSumCents = 0;
    let smartMakerFilledCount = 0;
    const entryAuxiliaryOrderRefs = new Set<string>();
    const trackEntryOrderRef = (o?: { order_id?: string | null; client_order_id?: string | null } | null): void => {
      const oid = String(o?.order_id || "").trim();
      const cid = String(o?.client_order_id || "").trim();
      if (oid) entryAuxiliaryOrderRefs.add(oid);
      if (cid) entryAuxiliaryOrderRefs.add(cid);
    };
    try {
      try {
        const sprint2PhaseAEnabled = Number(cfg.sprint2_phase_a_maker_enabled ?? 0) === 1;
        const isSprint2PhaseAWindow =
          sprint2PhaseAEnabled && !isEndgameEntry && chosen.minutesLeft > 11.0 && chosen.minutesLeft <= 14.2;
        // S6 Fase A Maker-Only operates strictly in SHADOW mode until real markout is validated (0 live interference)
        if (isSprint2PhaseAWindow) {
          const phaseAShadowPlan = this.evaluateSprint2PhaseAGate({
            cfg,
            minutesLeft: chosen.minutesLeft,
            side: decision,
            bidCents: freshBid,
            askCents: askPrice,
            rawProbYes: rawProbYesForCal,
            confluenceCount: Number(execAnalysis?.confluence_count ?? 2),
            obiAligned: Boolean(execAnalysis?.l2_imbalance_aligned),
            leadLagAligned: Boolean(execAnalysis?.lead_lag_aligned),
            inventoryNetContracts:
              this.openPositions[execTicker]?.side === decision ? this.openPositions[execTicker].contracts : 0,
            contracts,
          });
          logEvent(
            "INFO",
            `[S6 SHADOW] Fase A Maker-Only evaluó ${execTicker} (${chosen.minutesLeft.toFixed(1)}m · sin órdenes reales): ${phaseAShadowPlan.shouldQuote ? `cotizaría @ ${phaseAShadowPlan.quotePriceCents}¢` : "OMITIDO"} — ${phaseAShadowPlan.reasonEs}`,
            this.userId
          );
        }
        const useMaker = !isEndgameEntry && Boolean(Number(cfg.maker_entry || 0)) && askPrice - freshBid >= 2;
        if (useMaker) {
          const makerPx = Math.min(askPrice - 1, freshBid + 1);
          const makerTimeout = isSprint2PhaseAWindow
            ? Math.max(3, Math.min(10, Math.trunc(Number(cfg.maker_timeout_sec || 6))))
            : Math.max(4, Math.min(30, Math.trunc(Number(cfg.maker_timeout_sec || 10))));
          const phaseAPlaceSpot =
            isSprint2PhaseAWindow || sprint2PhaseAEnabled
              ? Number(brtiStream.getLiveBrtiProxy(chosen.series)?.spot ?? execAnalysis?.price ?? 0)
              : 0;
          const phaseAPlaceMs = Date.now();
          res = await client.placeRestingBuyOrder(execTicker, decision, contracts, makerPx);
          const mOid = res.order_id;
          filled = res.filled || 0;
          const deadline = Date.now() + makerTimeout * 1000;
          while (mOid && filled < contracts && Date.now() < deadline && this.running) {
            await new Promise((r) => setTimeout(r, 250));
            if ((isSprint2PhaseAWindow || sprint2PhaseAEnabled) && phaseAPlaceSpot > 0) {
              const liveSpotA = Number(brtiStream.getLiveBrtiProxy(chosen.series)?.spot ?? 0);
              if (liveSpotA > 0) {
                const toxic = shouldCancelPhaseAMakerToxicFlow({
                  side: decision,
                  yesIsAbove: execAnalysis?.yes_is_above ?? true,
                  spotAtPlace: phaseAPlaceSpot,
                  currentSpot: liveSpotA,
                  elapsedMs: Date.now() - phaseAPlaceMs,
                });
                if (toxic.cancel) {
                  logEvent("INFO", `🛡️ ${toxic.reasonEs} [${execTicker}]`, this.userId);
                  break;
                }
              }
            }
            orderObj = await client.getOrder(mOid, execTicker);
            const rawF = orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? 0;
            filled = Math.trunc(Number(rawF || 0));
            const stM = String(orderObj.status || "").toLowerCase();
            if (filled >= contracts || stM === "executed" || stM === "canceled") break;
          }
          if (mOid && filled < contracts) {
            await client.cancelOrderFast(mOid, { marketTicker: execTicker, exchangeIndex: res.exchange_index ?? -1 }).catch(() => {});
            // Brief settle pause after cancel so any in-flight maker fill is captured before declaring 0 fills
            if (process.env.NODE_ENV !== "test") {
              await new Promise((r) => setTimeout(r, 45));
            }
            try {
              const finalMOrd = await client.getOrder(mOid, execTicker);
              const rawFinalM = finalMOrd?.fill_count_fp ?? finalMOrd?.fill_count ?? finalMOrd?.filled_count ?? filled;
              filled = Math.max(filled, roundKalshiFillCount(rawFinalM));
            } catch {}
          }
          if (filled <= 0) {
            // Remember this expired Maker attempt for 25s so any late-arriving Kalshi fill is adopted as a bot position (never "manual")
            const plannedTp = Math.max(0, Math.trunc(Number(execAnalysis?.phase_tp_cents ?? mktCfg.tp_cents ?? cfg.tp_cents ?? 15)));
            const plannedSl = Math.max(0, Math.trunc(Number(execAnalysis?.phase_sl_cents ?? mktCfg.sl_cents ?? cfg.sl_cents ?? 15)));
            this.recentlyAttemptedMakerEntries.set(execTicker, {
              ticker: execTicker,
              side: decision,
              entry_cents: makerPx,
              tp_cents: plannedTp,
              sl_cents: plannedSl,
              order_id: mOid || undefined,
              client_order_id: res?.client_order_id || undefined,
              tsMs: Date.now(),
            });
            recordPostSlipBlock("legacy_maker_expired");
            logEvent("INFO", `Entrada Maker expirada (0/${contracts}) en ${execTicker} @ ${makerPx}¢ tras ${makerTimeout}s.`, this.userId);
            return 0;
          }
          askPrice = makerPx;
          entryMostlyMaker = true;
        } else {
          // Idea #1 (Mid-Round Smart Maker 1.5s) + v2.168 Upgrade #2 (Endgame Maker-Snipe 1.2s on 3–4¢ spreads when >=65s left)
          let endgameDepthVerifiedForSnipe = true;
          if (isEndgameEntry && execObSummary) {
            const preEndLiq = planLiquidityProtectedOrder({
              desiredContracts: contracts,
              side: decision,
              targetAskCents: askPrice,
              orderbook: execObSummary,
              guardMode: "cap_to_book",
              maxBookImpactCents: 0,
            });
            if (
              !preEndLiq.hasOrderbookData ||
              preEndLiq.availableAtAsk < Math.max(ENDGAME_MIN_TOP3_BOOK_CONTRACTS, Math.min(contracts, ENDGAME_MIN_TOP3_BOOK_CONTRACTS))
            ) {
              endgameDepthVerifiedForSnipe = false;
            }
          }
          const endgameMakerSnipePlan = isEndgameEntry
            ? planEndgameMakerSnipe({
                enabled:
                  endgameDepthVerifiedForSnipe &&
                  Number(cfg.endgame_maker_snipe_enabled ?? 1) !== 0 &&
                  typeof (client as any).placeOrderFast === "function" &&
                  typeof (client as any).getOrder === "function",
                askCents: askPrice,
                bidCents: freshBid,
                minutesLeft: chosen.minutesLeft,
                waitMsOverride: process.env.NODE_ENV === "test" ? 60 : 1_200,
              })
            : null;
          const smCooldownRemMs = this.getSmartMakerCooldownRemainingMs(execTicker);
          if (smCooldownRemMs > 0) {
            recordPostSlipBlock("smart_maker_cooldown");
            logPostSlipOnce(
              `${execTicker}:smart_maker_cooldown`,
              `Smart Maker cooldown activo en ${execTicker} (${decision.toUpperCase()}): faltan ${Math.ceil(smCooldownRemMs / 1000)}s tras intento previo sin fill.`,
              15_000
            );
            return 0;
          }
          const smartMakerPlan = endgameMakerSnipePlan?.shouldTryMakerSnipe
            ? {
                shouldTryMakerFirst: true,
                makerPriceCents: endgameMakerSnipePlan.makerPriceCents,
                waitMs: endgameMakerSnipePlan.waitMs,
                feeSavingsPerContractCents: endgameMakerSnipePlan.extraProfitPerContractCents,
              }
            : planSmartMakerFirstEntry({
                enabled:
                  Number(cfg.smart_maker_first_enabled ?? 1) !== 0 &&
                  typeof (client as any).placeOrderFast === "function" &&
                  typeof (client as any).getOrder === "function",
                legacyMakerEntry: false,
                isEndgame: isEndgameEntry,
                askCents: askPrice,
                bidCents: freshBid,
                minutesLeft: chosen.minutesLeft,
                waitMsOverride:
                  process.env.NODE_ENV === "test"
                    ? 80
                    : Number(cfg.maker_timeout_sec) > 0 && Number(cfg.maker_timeout_sec) <= 5
                    ? Math.round(Number(cfg.maker_timeout_sec) * 1000)
                    : 2_500,
              });
          let remainingAfterSmartMaker = contracts;
          if (smartMakerPlan.shouldTryMakerFirst) {
            try {
              const smPx = smartMakerPlan.makerPriceCents;
              const preSmOpenPos = this.openPositions[execTicker];
              const preSmartMakerPosContracts =
                preSmOpenPos && preSmOpenPos.side === decision
                  ? Math.max(0, roundKalshiFillCount(preSmOpenPos.contracts || 0))
                  : 0;
              const smRes = await client.placeOrderFast({
                ticker: execTicker,
                side: decision,
                action: "buy",
                count: contracts,
                priceCents: smPx,
                orderType: "limit",
                postOnly: true,
                quietPostOnlyCross: true,
              });
              if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "smart_maker_sent");
              let smFilled = Math.max(0, roundKalshiFillCount(smRes.filled || 0));
              let blockIocFallbackAfterSm = false;
              const smOid = smRes.order_id;
              trackEntryOrderRef(smRes);
              if (smOid && smFilled < contracts) {
                const smDeadline = Date.now() + smartMakerPlan.waitMs;
                const stepMs = Math.max(25, Math.min(500, Math.floor(smartMakerPlan.waitMs / 3)));
                while (smFilled < contracts && Date.now() < smDeadline) {
                  await new Promise((r) => setTimeout(r, stepMs));
                  try {
                    const smOrd = await client.getOrder(smOid, execTicker);
                    const rawSmF = smOrd?.fill_count_fp ?? smOrd?.fill_count ?? smOrd?.filled_count ?? smFilled;
                    smFilled = Math.max(smFilled, roundKalshiFillCount(rawSmF));
                    const stSm = String(smOrd?.status || "").toLowerCase();
                    if (smFilled >= contracts || stSm === "executed" || stSm === "canceled" || stSm === "cancelled") break;
                  } catch {
                    break;
                  }
                }
                if (smFilled < contracts) {
                  let smCancelledOk = false;
                  let smCancelNotFound = false;
                  for (let cTry = 1; cTry <= 2; cTry++) {
                    try {
                      const cRes = await client.cancelOrderFast(smOid, { marketTicker: execTicker });
                      if (cRes?.ok) {
                        smCancelledOk = true;
                        if (cRes.reducedBy !== undefined && Number.isFinite(cRes.reducedBy)) {
                          const inferredFilled = Math.max(0, contracts - roundKalshiFillCount(cRes.reducedBy));
                          smFilled = Math.max(smFilled, inferredFilled);
                        }
                        break;
                      }
                      if (cRes?.notFound) {
                        // On Kalshi v2, HTTP 404 on DELETE commonly means the Maker order JUST filled completely
                        // milliseconds before DELETE arrived. Never assume 0 fills — require authoritative getOrder confirmation.
                        smCancelNotFound = true;
                        break;
                      }
                      logEvent("WARN", `⚠️ Smart Maker cancel no confirmado (${cTry}/2) en ${execTicker} (${smOid}): ${cRes?.error || "error temporal"}`, this.userId);
                    } catch (cErr: any) {
                      logEvent("WARN", `⚠️ Smart Maker cancel fallo (${cTry}/2) en ${execTicker} (${smOid}): ${formatKalshiErrorMessage(cErr)}`, this.userId);
                    }
                  }
                  // Brief settle pause after cancel so any in-flight maker fill is captured before IOC fallback sizing
                  if (process.env.NODE_ENV !== "test") {
                    await new Promise((r) => setTimeout(r, 45));
                  }
                  const verifyAttempts = smCancelNotFound ? 2 : 1;
                  for (let vTry = 1; vTry <= verifyAttempts; vTry++) {
                    try {
                      const finalOrd = await client.getOrder(smOid, execTicker);
                      if (finalOrd) {
                        const rawFinalF = finalOrd?.fill_count_fp ?? finalOrd?.fill_count ?? finalOrd?.filled_count ?? smFilled;
                        smFilled = Math.max(smFilled, roundKalshiFillCount(rawFinalF));
                        const finalSt = String(finalOrd?.status || "").toLowerCase();
                        if (finalSt === "canceled" || finalSt === "cancelled" || finalSt === "executed") {
                          smCancelledOk = true;
                          break;
                        }
                      }
                    } catch {}
                    if (vTry < verifyAttempts && process.env.NODE_ENV !== "test") {
                      await new Promise((r) => setTimeout(r, 60));
                    }
                  }
                  // Reconcile against live WebSocket position updates credited while Smart Maker rested
                  const postSmOpenPos = this.openPositions[execTicker];
                  if (postSmOpenPos && postSmOpenPos.side === decision) {
                    const wsPosDelta = Math.max(
                      0,
                      roundKalshiFillCount(postSmOpenPos.contracts || 0) - preSmartMakerPosContracts
                    );
                    if (wsPosDelta > smFilled) {
                      smFilled = Math.min(contracts, wsPosDelta);
                    }
                  }
                  if (!smCancelledOk && smFilled < contracts) {
                    const plannedSmTp = Math.max(0, Math.trunc(Number(execAnalysis?.phase_tp_cents ?? mktCfg.tp_cents ?? cfg.tp_cents ?? 15)));
                    const plannedSmSl = Math.max(0, Math.trunc(Number(execAnalysis?.phase_sl_cents ?? mktCfg.sl_cents ?? cfg.sl_cents ?? 15)));
                    this.recentlyAttemptedMakerEntries.set(execTicker, {
                      ticker: execTicker,
                      side: decision,
                      entry_cents: smPx,
                      tp_cents: plannedSmTp,
                      sl_cents: plannedSmSl,
                      order_id: smOid || undefined,
                      client_order_id: smRes?.client_order_id || undefined,
                      tsMs: Date.now(),
                    });
                    logEvent(
                      "WARN",
                      `🛡️ Smart Maker ${smCancelNotFound ? "recibió 404 en DELETE sin confirmación terminal de getOrder" : "no confirmó cancelación"} (${smOid}) en ${execTicker}: se bloquea fallback IOC para evitar doble exposición.`,
                      this.userId
                    );
                    blockIocFallbackAfterSm = true;
                    remainingAfterSmartMaker = 0;
                  }
                }
              }
              if (smFilled > 0) {
                smartMakerFilledCount = Math.min(contracts, smFilled);
                smartMakerWeightedSumCents = smartMakerFilledCount * smPx;
                remainingAfterSmartMaker = blockIocFallbackAfterSm ? 0 : Math.max(0, contracts - smartMakerFilledCount);
                if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "smart_maker_filled");
                res = smRes;
                orderObj = smRes.response?.order || smRes.response || {};
                const smTimeoutLabel = `${(Math.max(100, Number(smartMakerPlan.waitMs || 2500)) / 1000).toFixed(1)}s`;
                logEvent(
                  "INFO",
                  `✨ ${isEndgameEntry ? "Endgame Maker-Snipe 1.2s" : `Smart Maker ${smTimeoutLabel}`} llenó ${smartMakerFilledCount}/${contracts}x ${decision.toUpperCase()} en ${execTicker} @ ${smPx}¢ (ahorro ~+${smartMakerPlan.feeSavingsPerContractCents.toFixed(1)}¢/ct · 1.75% fee).`,
                  this.userId
                );
              } else if (trackFunnel) {
                recordFunnelStep(this.automatonFunnel, chosen.series, "smart_maker_expired");
              }
              if (remainingAfterSmartMaker > 0 && typeof client.getLiveOrderbookSummaryFast === "function") {
                const { summary: postMakerOb, source: postMakerSrc } = await client.getLiveOrderbookSummaryFast(
                  execTicker,
                  3,
                  { forExecution: true }
                );
                if (postMakerSrc === "http_error") {
                  if (smartMakerFilledCount > 0) {
                    filled = smartMakerFilledCount;
                    askPrice = smPx;
                    entryMostlyMaker = true;
                    remainingAfterSmartMaker = 0;
                  } else {
                    this.recordSmartMakerUnfilledCooldown(execTicker);
                    recordPostSlipBlock("smart_maker_post_book_error");
                    logEvent("WARN", `Respaldo IOC tras Smart Maker abortado en ${execTicker}: libro fresco no disponible.`, this.userId);
                    return 0;
                  }
                } else {
                execObSummary = postMakerOb;
                const liveA = decision === "yes" ? postMakerOb.yes_ask : postMakerOb.no_ask;
                const liveB = decision === "yes" ? postMakerOb.yes_bid : postMakerOb.no_bid;
                const antiChaseGuard = shouldAllowPostMakerIocFallback({
                  plannedAsk: askPrice,
                  makerPriceCents: smPx,
                  liveAsk: liveA,
                  isEndgame: isEndgameEntry,
                });
                const cfgIocDriftCents = Math.max(
                  0,
                  Math.min(2, Math.trunc(Number(cfg.ioc_fallback_max_drift_cents ?? 0)))
                );
                const postGuard = antiChaseGuard.allowed
                  ? evaluateFreshEntryPrice({
                      plannedAsk: askPrice,
                      liveAsk: liveA,
                      liveBid: liveB,
                      minPriceCents: isEndgameEntry ? endgameMinAskGuard : Number(mktCfg.min_price_cents ?? cfg.min_price_cents),
                      maxPriceCents: isEndgameEntry ? endgameMaxAskGuard : Number(mktCfg.max_price_cents ?? cfg.max_price_cents),
                      maxSpreadCents: isEndgameEntry ? 4 : Math.trunc(Number(mktCfg.max_spread_cents ?? cfg.max_spread_cents ?? 6)),
                      fairSideCents: isEndgameEntry ? 100 : fairSideProb * 100,
                      minEdgeCents: isEndgameEntry
                        ? endgameMinEdgeGuard
                        : Math.max(
                            0,
                            Number(
                              cfg.anti_slippage_min_edge_cents ??
                                cfg.edge_min_taker_cents ??
                                mktCfg.min_edge_cents ??
                                5
                            )
                          ),
                      maxDriftCents: smartMakerFilledCount === 0 && !isEndgameEntry ? cfgIocDriftCents : 1,
                      maxDropCents: isEndgameEntry ? 3 : 5,
                    })
                  : { allowed: false, execAsk: askPrice, reason: antiChaseGuard.reason || "Anti-chase activo." };
                const takerFallbackFloor = evaluateUnifiedOrderPriceFloor({
                  enabled: Number(cfg.sprint2_strict_price_floor_enabled ?? 1) === 1,
                  source: isEndgameEntry ? "endgame" : "taker_fallback",
                  isMakerPostOnly: false,
                  priceCents: liveA ?? askPrice,
                  makerMinCents: Number(cfg.price_floor_maker_cents ?? 42),
                  takerMinCents: Number(cfg.price_floor_taker_cents ?? 50),
                  maxCoreCents: 66,
                });
                if (!postGuard.allowed || !takerFallbackFloor.allowed) {
                  const blockMsg = !takerFallbackFloor.allowed
                    ? takerFallbackFloor.reasonEs
                    : postGuard.reason;
                  if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "ioc_fallback_aborted_drift");
                  if (smartMakerFilledCount > 0) {
                    filled = smartMakerFilledCount;
                    askPrice = smPx;
                    entryMostlyMaker = true;
                    remainingAfterSmartMaker = 0;
                  } else {
                    recordPostSlipBlock(!takerFallbackFloor.allowed ? "ioc_fallback_price_floor" : "ioc_fallback_aborted_drift");
                    this.recordSmartMakerUnfilledCooldown(execTicker);
                    const postBreakdown =
                      "feeCents" in postGuard
                        ? ` [${formatAntiSlippageBlockBreakdown({
                            edgeInicialCents: initialSideEdgeCents,
                            probUsada: (isEndgameEntry ? 100 : fairSideProb * 100) / 100,
                            lado: decision,
                            askFrescoCents: liveA,
                            evalPriceCents: postGuard.evalPriceCents,
                            feeCents: postGuard.feeCents,
                            edgeFrescoCents: postGuard.freshEdgeCents,
                            isMaker: postGuard.isMakerApplied,
                          })}]`
                        : "";
                    logEvent(
                      "INFO",
                      `Respaldo IOC tras Smart Maker cancelado en ${execTicker}: ${blockMsg}${postBreakdown}`,
                      this.userId
                    );
                    return 0;
                  }
                } else {
                  const liveSpreadAfterMaker =
                    liveA !== null && liveB !== null ? Math.max(0, liveA - liveB) : 2;
                  const plannedTpForRt = Math.max(0, Math.trunc(Number(mktCfg.tp_cents ?? cfg.tp_cents ?? 0)));
                  const rtEdgeEval = !isEndgameEntry
                    ? computeRoundTripNetEdgeCents({
                        fairProbSide: fairSideProb,
                        entryAskCents: postGuard.execAsk,
                        spreadCents: liveSpreadAfterMaker,
                        tpCents: plannedTpForRt,
                        // Hold-to-Settlement (tp=0) has $0 exit fee; resting TP Limit orders execute as Maker (1.75% fee)
                        exitAtSettlement: plannedTpForRt === 0,
                        exitIsMaker: plannedTpForRt > 0,
                        minNetEdgeCents: 2.0,
                      })
                    : null;
                  if (rtEdgeEval && !rtEdgeEval.allowsTakerConversion) {
                    if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "ioc_fallback_aborted_drift");
                    if (smartMakerFilledCount > 0) {
                      filled = smartMakerFilledCount;
                      askPrice = smPx;
                      entryMostlyMaker = true;
                      remainingAfterSmartMaker = 0;
                    } else {
                      recordPostSlipBlock("ioc_fallback_rt_edge");
                      this.recordSmartMakerUnfilledCooldown(execTicker);
                      logEvent(
                        "INFO",
                        `Smart Maker 2.5s expiró en ${execTicker}: conversión Taker IOC omitida por Edge Neto ida/vuelta insuficiente (${formatSignedCents(rtEdgeEval.netEdgeCents, 2)} < +2.00¢ tras costos ${rtEdgeEval.roundTripCostCents.toFixed(2)}¢).`,
                        this.userId
                      );
                      return 0;
                    }
                  } else {
                    if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "ioc_fallback_approved");
                    askPrice = postGuard.execAsk;
                  }
                }
                }
              } else if (remainingAfterSmartMaker === 0) {
                if (smartMakerFilledCount === 0) {
                  recordPostSlipBlock("smart_maker_unconfirmed_cancel");
                  this.recordSmartMakerUnfilledCooldown(execTicker);
                  return 0;
                }
                filled = smartMakerFilledCount;
                askPrice = smPx;
                entryMostlyMaker = true;
              }
            } catch (smErr: any) {
              const smTxt = String(smErr?.message || smErr || "");
              if (!/post[_\s-]*only|would[_\s-]*cross/i.test(smTxt) && (await handleInsufficientBalance(smErr))) {
                recordPostSlipBlock("insufficient_balance");
                return -1;
              }
            }
          }

          if (remainingAfterSmartMaker > 0) {
          const effLiqGuardMode: LiquidityGuardMode = isEndgameEntry
            ? "cap_to_book"
            : ((cfg.liquidity_guard_mode || "maker_overflow") as LiquidityGuardMode);
          const liqPlan = planLiquidityProtectedOrder({
            desiredContracts: remainingAfterSmartMaker,
            side: decision,
            targetAskCents: askPrice,
            orderbook: execObSummary,
            guardMode: effLiqGuardMode,
            maxBookImpactCents: isEndgameEntry ? 0 : Math.trunc(Number(cfg.max_book_impact_cents ?? 1)),
          });

          // Golden Rule #3: Require deep Top-3 orderbook liquidity (>= 35 contracts resting at exact Ask 89..94c) on Endgame IOC!
          if (
            isEndgameEntry &&
            (!liqPlan.hasOrderbookData || liqPlan.availableAtAsk < Math.max(ENDGAME_MIN_TOP3_BOOK_CONTRACTS, Math.min(remainingAfterSmartMaker, ENDGAME_MIN_TOP3_BOOK_CONTRACTS)))
          ) {
            recordPostSlipBlock("endgame_top3_depth");
            logEvent(
              "INFO",
              `Regla de Oro Endgame en ${execTicker}: profundidad insuficiente en Libro Top 3 (${liqPlan.availableAtAsk} ct < ${ENDGAME_MIN_TOP3_BOOK_CONTRACTS} ct mín. @ ${askPrice}¢); entrada omitida para no barrer el libro.`,
              this.userId
            );
            return 0;
          }

          if (liqPlan.iocContracts <= 0 && liqPlan.makerContracts <= 0 && smartMakerFilledCount <= 0) {
            recordPostSlipBlock("liquidity_guard_zero");
            logEvent(
              "INFO",
              `Protección anti-barrido pausó entrada en ${execTicker}: liquidez insuficiente en Ask ${askPrice}¢ (libro=${liqPlan.availableAtAsk} ct).`,
              this.userId
            );
            return 0;
          }

          let iocLegFilled = 0;
          if (liqPlan.iocContracts > 0) {
            res = await client.placeLimitOrder(execTicker, decision, liqPlan.iocContracts, liqPlan.iocPriceCents, 0);
            trackEntryOrderRef(res);
            const rawResp = res.response || {};
            orderObj = rawResp.order || rawResp;
            iocLegFilled = res.filled;
            askPrice = liqPlan.iocPriceCents;
          }
          filled = smartMakerFilledCount + iocLegFilled;

          // Calculate remaining cash AFTER Smart Maker + IOC legs before placing any Maker overflow order!
          const smSpentUsd =
            smartMakerFilledCount > 0
              ? ((smartMakerWeightedSumCents / smartMakerFilledCount) / 100) * smartMakerFilledCount * 1.018
              : 0;
          const iocSpentUsd = iocLegFilled > 0 ? ((askPrice + kalshiTakerFeeCents(askPrice)) / 100) * iocLegFilled : 0;
          const cashLeftForMaker =
            availableBalanceUsd !== null ? Math.max(0, availableBalanceUsd * 0.92 - smSpentUsd - iocSpentUsd) : HARD_MAX_ORDER_USD;
          const maxMakerAffordable = Math.max(
            0,
            Math.floor(cashLeftForMaker / Math.max(0.02, (liqPlan.makerPriceCents + 1) / 100))
          );
          const rawOverflow =
            liqPlan.guardMode === "maker_overflow" && liqPlan.wasProtected
              ? Math.max(0, remainingAfterSmartMaker - iocLegFilled)
              : liqPlan.makerContracts;
          const overflowContracts = Math.min(rawOverflow, maxMakerAffordable);

          if (overflowContracts > 0 && liqPlan.guardMode === "maker_overflow") {
            try {
              let usedMakerPx = liqPlan.makerPriceCents;
              const makerRes = await client
                .placeOrderFast({
                  ticker: execTicker,
                  side: decision,
                  action: "buy",
                  count: overflowContracts,
                  priceCents: usedMakerPx,
                  orderType: "limit",
                  postOnly: true,
                  quietPostOnlyCross: true,
                })
                .catch(async (crossErr: any) => {
                  const errTxt = String(crossErr?.message || crossErr || "");
                  if (/post[_\s-]*only|would[_\s-]*cross/i.test(errTxt) && usedMakerPx > 1) {
                    usedMakerPx = Math.max(1, usedMakerPx - 1);
                    return client.placeOrderFast({
                      ticker: execTicker,
                      side: decision,
                      action: "buy",
                      count: overflowContracts,
                      priceCents: usedMakerPx,
                      orderType: "limit",
                      postOnly: true,
                      quietPostOnlyCross: true,
                    });
                  }
                  throw crossErr;
                });
              trackEntryOrderRef(makerRes);
              let makerFilledTotal = makerRes.filled || 0;
              const remMaker = Math.max(0, overflowContracts - makerFilledTotal);
              if (remMaker > 0 && makerRes.order_id) {
                // Settle Maker overflow within 900ms and cancel any unfilled remainder so NO orphan resting BUY order
                // remains on the book to get adversely filled if the market reverses toward SL!
                await new Promise((r) => setTimeout(r, 900));
                let needFinalMakerFillCheck = false;
                try {
                  const mOrd = await client.getOrder(makerRes.order_id, execTicker);
                  const rawMF = mOrd?.fill_count_fp ?? mOrd?.fill_count ?? mOrd?.filled_count ?? makerFilledTotal;
                  makerFilledTotal = Math.max(makerFilledTotal, roundKalshiFillCount(rawMF));
                  const stMaker = String(mOrd?.status || "").toLowerCase();
                  if (stMaker === "resting" || makerFilledTotal < overflowContracts) {
                    await client.cancelOrderFast(makerRes.order_id, { marketTicker: execTicker }).catch(() => {});
                    needFinalMakerFillCheck = true;
                  }
                } catch {
                  await client.cancelOrderFast(makerRes.order_id, { marketTicker: execTicker }).catch(() => {});
                  needFinalMakerFillCheck = true;
                }
                if (needFinalMakerFillCheck) {
                  if (process.env.NODE_ENV !== "test") {
                    await new Promise((r) => setTimeout(r, 45));
                  }
                  try {
                    const postCancelOrd = await client.getOrder(makerRes.order_id, execTicker);
                    const rawPostMF = postCancelOrd?.fill_count_fp ?? postCancelOrd?.fill_count ?? postCancelOrd?.filled_count ?? makerFilledTotal;
                    makerFilledTotal = Math.max(makerFilledTotal, roundKalshiFillCount(rawPostMF));
                  } catch {}
                }
              }
              if (makerFilledTotal > 0) {
                filled += makerFilledTotal;
              }
              logEvent(
                "INFO",
                `Protección anti-barrido en ${execTicker}: ${filled}x llenados (${makerFilledTotal}x vía Limit Maker @ ${usedMakerPx}¢ · profundidad Ask=${liqPlan.availableAtAsk} ct).`,
                this.userId
              );
            } catch (mErr: any) {
              const rawMErr = String(mErr?.message || mErr || "");
              if (!/post[_\s-]*only|would[_\s-]*cross/i.test(rawMErr) && !(await handleInsufficientBalance(mErr))) {
                logEvent("WARN", `Remanente Limit Maker no colocado (${overflowContracts}x @ ${liqPlan.makerPriceCents}¢): ${formatKalshiErrorMessage(mErr)}`, this.userId);
              }
            }
          } else if (liqPlan.wasProtected && liqPlan.guardMode === "cap_to_book") {
            logEvent(
              "INFO",
              `Protección anti-barrido recortó orden en ${execTicker} de ${contracts}x a ${liqPlan.iocContracts}x según liquidez del libro (${liqPlan.availableWithinImpact} ct).`,
              this.userId
            );
          }

          if (filled <= 0) {
            recordMlExecutionEvent({
              ticker: execTicker,
              outcome: "attempted",
              side: decision,
              requested_contracts: liqPlan.iocContracts || contracts,
              requested_price_cents: askPrice,
              filled_contracts: 0,
              average_fill_price_cents: null,
              order_id: res?.order_id || null,
              client_order_id: res?.client_order_id || null,
            });
            delete this.quotesByTicker[execTicker];
            const noFillBackoff = this.recordIocNoFillAttempt(execTicker, isEndgameEntry);
            recordPostSlipBlock("ioc_unfilled");
            logEvent(
              "WARN",
              `Orden IOC no llenada (0/${liqPlan.iocContracts || contracts}) en ${execTicker} @ ${askPrice}¢ (${res.latency_ms || 0}ms · pausa ${Math.round(noFillBackoff.cooldownMs / 1000)}s, intento #${noFillBackoff.count})`,
              this.userId
            );
            return 0;
          }
          this.clearIocNoFillState(execTicker);
          }
        }
      } catch (entryErr: any) {
        if (await handleInsufficientBalance(entryErr)) {
          recordPostSlipBlock("insufficient_balance");
          return -1;
        }
        recordPostSlipBlock("order_exception");
        throw entryErr;
      }

      const iocAvgCents = parseFillPriceCents(orderObj.average_fill_price, decision, res.avg_price_cents || askPrice);
      const nonSmartMakerFilled = Math.max(0, filled - smartMakerFilledCount);
      const avgPriceCents =
        smartMakerFilledCount > 0 && filled > 0
          ? Math.max(
              1,
              Math.min(
                99,
                Math.round((smartMakerWeightedSumCents + nonSmartMakerFilled * iocAvgCents) / filled)
              )
            )
          : iocAvgCents;
      if (smartMakerFilledCount > nonSmartMakerFilled) {
        entryMostlyMaker = true;
      }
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
            ...(pm.ml_local != null ? { ml_local: Number(pm.ml_local) } : {}),
          }
        : undefined;
      const predProbYes = Number(
        (validAiPred ? aiPred?.fair_prob_yes : undefined) ??
          pm?.fair_prob_yes ??
          (Number(execAnalysis?.fair_yes_cents ?? 50) / 100)
      );

      const makerTag = entryMostlyMaker ? "[Maker 1.75%] " : "";
      const streakTag =
        streakSnap && streakSnap.mode !== "normal" ? `[${streakSnap.mode === "boost" ? "Impulso 1.25x" : "Escudo 0.55x"}] ` : "";
      const qdiTag = qdiEval.applied ? `[${qdiEval.summaryTag}] ` : "";
      const multiTag = multiScanEnabled && chosen.series !== primarySeries ? `[MULTI ${chosen.series}] ` : "";
      trackEntryOrderRef(res);
      this.clearTickerRecentlyExited(execTicker);
      this.markTickerRecentlyOpened(execTicker);
      const isAutomaton = cfg.strategy_mode === "smart_15m_automaton";
      const isAiStrat = cfg.strategy_mode === "ai_quant_hybrid" || cfg.strategy_mode === "ai_gemini";
      let tpCfg = isEndgameEntry
        ? 0
        : isAutomaton
          ? Math.trunc(execAnalysis.phase_tp_cents ?? cfg.tp_cents ?? 0)
          : Math.trunc(cfg.tp_cents ?? 0);
      let slCfg = isEndgameEntry
        ? 0
        : isAutomaton
          ? Math.trunc(execAnalysis.phase_sl_cents ?? cfg.sl_cents ?? 0)
          : Math.trunc(cfg.sl_cents ?? 0);
      if (!isEndgameEntry && isAiStrat && validAiPred && aiPred) {
        if (tpCfg > 0 && aiPred.recommended_tp_cents >= 8 && aiPred.recommended_tp_cents <= 30) {
          tpCfg = Math.round((tpCfg + aiPred.recommended_tp_cents) / 2);
        }
        if (slCfg > 0 && aiPred.recommended_sl_cents >= 8 && aiPred.recommended_sl_cents <= 30) {
          // Never allow AI to widen SL loss beyond the user's configured sl_cents
          slCfg = Math.min(slCfg, Math.max(8, slCfg - 2, Math.round((slCfg + aiPred.recommended_sl_cents) / 2)));
        }
      }
      const useScaleOut50 = shouldUseScaleOut50({
        enabled: Number(cfg.scale_out_50_enabled ?? 1) !== 0,
        isEndgame: isEndgameEntry,
        tpCents: tpCfg,
        contracts: filled,
        entryCents: avgPriceCents,
      });
      const tpOrderQty = useScaleOut50 ? Math.max(1, Math.ceil(filled * 0.5)) : filled;

      const existingRunnerPos = this.openPositions[execTicker];
      const isDoubleDipMerge = Boolean(
        existingRunnerPos &&
          isEndgameEntry &&
          existingRunnerPos.side === decision &&
          !existingRunnerPos.is_endgame
      );

      let placedTpOrderId = "";
      let placedTpTarget = 0;
      let placedTpLatencyMs = 0;
      let tpPlacementError: string | null = null;

      if (isDoubleDipMerge && existingRunnerPos) {
        const mergedContracts = existingRunnerPos.contracts + filled;
        const mergedEntryCents = Math.max(
          1,
          Math.min(
            99,
            Math.round((existingRunnerPos.contracts * existingRunnerPos.entry_cents + filled * avgPriceCents) / mergedContracts)
          )
        );
        const keepTpOrder = Boolean(existingRunnerPos.tp_order_id);
        this.openPositions[execTicker] = {
          ...existingRunnerPos,
          entry_cents: mergedEntryCents,
          contracts: mergedContracts,
          is_endgame: !keepTpOrder,
          runner_100c: Boolean(existingRunnerPos.runner_100c),
          be_armed: true,
          entry_is_maker: Boolean(existingRunnerPos.entry_is_maker && entryMostlyMaker),
          _endgame_addon_done: true,
        };
      } else {
        const activeEntryForClose = this.activeMarketsBySeries.get(chosen.series);
        const resolvedEntryCloseIso =
          activeEntryForClose &&
          (!activeEntryForClose.market?.ticker || activeEntryForClose.market.ticker === execTicker) &&
          Number.isFinite(activeEntryForClose.closeMs)
            ? new Date(activeEntryForClose.closeMs).toISOString()
            : resolveMlRoundStart({
                ticker: execTicker,
                captured_at: new Date().toISOString(),
                seconds_left: Math.round(chosen.minutesLeft * 60),
              }).close_time || undefined;
        this.openPositions[execTicker] = {
          side: decision,
          entry_cents: avgPriceCents,
          contracts: filled,
          opened_at_ms: Date.now(),
          ...(resolvedEntryCloseIso ? { close_time: resolvedEntryCloseIso } : {}),
          tp_cents: tpCfg,
          sl_cents: slCfg,
          is_endgame: isEndgameEntry,
          scale_out_50: useScaleOut50,
          entry_is_maker: entryMostlyMaker,
        };
        // Hot-path latency optimization: send resting TP Maker IMMEDIATELY after buy fill
        // before synchronous SQLite persistence (recordTrade/savePosition) so TP rests on Kalshi's book in 0ms local delay!
        if (tpCfg > 0) {
          // Cap resting TP Maker target at 95c (instead of 99c dead liquidity) when entry < 92c so Maker exits fill cleanly
          const tpCap = avgPriceCents <= 88 ? 95 : 99;
          const tpTarget = Math.min(tpCap, Math.max(avgPriceCents + 2, avgPriceCents + tpCfg));
          try {
            const tpRes = await client.placeRestingSellOrder(execTicker, decision, tpOrderQty, tpTarget);
            if (tpRes.order_id) {
              placedTpOrderId = tpRes.order_id;
              placedTpTarget = tpTarget;
              placedTpLatencyMs = tpRes.latency_ms || 0;
              this.openPositions[execTicker].tp_order_id = tpRes.order_id;
              this.openPositions[execTicker].tp_price = tpTarget;
              this.openPositions[execTicker]._tp_order_contracts = tpOrderQty;
              if (useScaleOut50) {
                this.openPositions[execTicker]._scale_out_initial_contracts = filled;
              }
              this.registerKnownTpOrder({
                order_id: tpRes.order_id,
                ticker: execTicker,
                side: decision,
                entry_cents: avgPriceCents,
                tp_price: tpTarget,
                contracts: tpOrderQty,
                placed_at_ms: Date.now(),
                entry_is_maker: entryMostlyMaker,
                scale_out_50: useScaleOut50,
              });
            }
          } catch (tpErr: any) {
            tpPlacementError = tpErr?.message || String(tpErr);
          }
        }
      }

      if (trackFunnel) recordFunnelStep(this.automatonFunnel, chosen.series, "order_sent");
      // Single consolidated DB persistence after hot-path order execution (saves 1 full DB write + zero I/O delay before TP!)
      recordTrade({
        mode: cfg.mode,
        ticker: execTicker,
        side: decision,
        contracts: filled,
        price_cents: avgPriceCents,
        cost_usd: realCost,
        client_order_id: res.client_order_id || "",
        order_id: res.order_id || "",
        ...(entryAuxiliaryOrderRefs.size > 0 ? { fill_ids: Array.from(entryAuxiliaryOrderRefs) } : {}),
        reason: `${multiTag}${makerTag}${streakTag}${qdiTag}${execAnalysis.reason || ""}`,
        user_id: this.userId,
        predicted_prob_yes: predProbYes,
        model_probs: modelProbs,
        ml_execution: {
          requested_contracts: contracts,
          requested_price_cents: askPrice,
          filled_contracts: filled,
          average_fill_price_cents: avgPriceCents,
          order_id: res.order_id || null,
          client_order_id: res.client_order_id || null,
        },
      });
      const entryFeeSnapshot = kalshiRoundedFeeCentsPerContract(avgPriceCents, filled, entryMostlyMaker);
      if (Number(cfg.sprint2_markout_logging_enabled ?? 1) !== 0) {
        this.markoutTracker.recordFill({
          orderId: res.order_id || res.client_order_id || `${execTicker}-${Date.now()}`,
          ticker: execTicker,
          side: decision,
          phase: classifySprint2Phase(chosen.minutesLeft),
          isMaker: entryMostlyMaker,
          entryCents: avgPriceCents,
          contracts: filled,
          actualFeeUsd: entryFeeSnapshot.totalRoundedFeeUsd,
        });
      }
      if (!this.isAdminDemoShadow && Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0) {
        appendHoldToSettlementShadowRecord(
          this.userId,
          createHoldToSettlementShadowRecord({
            recordKind: "trade",
            mode: cfg.mode === "live" ? "live" : "demo",
            ticker: execTicker,
            side: decision,
            entryPriceCents: avgPriceCents,
            contracts: filled,
            entryExecType: entryMostlyMaker ? "maker" : "taker",
            entryFeeUsd: entryFeeSnapshot.totalRoundedFeeUsd,
            closeTime: this.openPositions[execTicker]?.close_time || null,
            ivRvRatio: qdiEval?.ivRv?.ivRvRatio ?? null,
            fairIvRvRatio: qdiEval?.ivRv?.fairIvRvRatio ?? null,
            rvSampleBars: qdiEval?.ivRv?.rvSampleBars ?? null,
            edgeCents: liveSideEdgeCents,
            qdiHighIvClass: qdiEval?.ivRv?.highIvClassification ?? null,
            pRaw: Number.isFinite(rawFairSideProb) ? rawFairSideProb : null,
            pUsed: Number.isFinite(fairSideProb) ? fairSideProb : null,
            orderId: res.order_id || null,
            clientOrderId: res.client_order_id || null,
          })
        );
      }
      if (isDoubleDipMerge && existingRunnerPos) {
        const mergedPos = this.openPositions[execTicker];
        const keepTpOrder = Boolean(existingRunnerPos.tp_order_id);
        savePosition(cfg.mode, execTicker, decision, mergedPos.entry_cents, mergedPos.contracts, {
          user_id: this.userId,
          tp_order_id: existingRunnerPos.tp_order_id || "",
          tp_price: existingRunnerPos.tp_price || 0,
          tp_cents: keepTpOrder ? existingRunnerPos.tp_cents : 0,
          sl_cents: keepTpOrder ? existingRunnerPos.sl_cents : 0,
          trail_armed: Boolean(existingRunnerPos.trail_armed),
          be_armed: true,
          is_external: Boolean(existingRunnerPos.external),
          is_endgame: !keepTpOrder,
          runner_100c: Boolean(existingRunnerPos.runner_100c),
          scale_out_50: Boolean(existingRunnerPos.scale_out_50),
          entry_is_maker: Boolean(existingRunnerPos.entry_is_maker && entryMostlyMaker),
          tp_order_contracts: existingRunnerPos._tp_order_contracts,
          endgame_addon_done: true,
        });
        logEvent(
          "TRADE",
          `🔥 WINNER DOUBLE-DIP 1:30 en ${execTicker}: sumados +${filled}x ${decision.toUpperCase()} @ ${avgPriceCents}¢ sobre Runner gratis (${existingRunnerPos.contracts}x -> ${mergedPos.contracts}x promedio ${mergedPos.entry_cents}¢ -> 100¢).`,
          this.userId
        );
      } else {
        savePosition(cfg.mode, execTicker, decision, avgPriceCents, filled, {
          user_id: this.userId,
          close_time: this.openPositions[execTicker]?.close_time,
          ...(placedTpOrderId
            ? {
                tp_order_id: placedTpOrderId,
                tp_price: placedTpTarget,
                tp_order_contracts: tpOrderQty,
                scale_out_initial_contracts: useScaleOut50 ? filled : undefined,
              }
            : {
                tp_order_id: "",
                tp_price: 0,
              }),
          tp_cents: tpCfg,
          sl_cents: slCfg,
          trail_armed: false,
          be_armed: false,
          is_external: false,
          is_endgame: isEndgameEntry,
          runner_100c: false,
          scale_out_50: useScaleOut50,
          entry_is_maker: entryMostlyMaker,
        });
        if (placedTpOrderId) {
          const scaleLabel = useScaleOut50 ? `TP1 Escalonado 50% (${tpOrderQty}/${filled}x)` : `TP Maker (${tpOrderQty}x)`;
          logEvent("INFO", `${scaleLabel} colocado en libro: ${decision.toUpperCase()} en ${execTicker} @ ${placedTpTarget}¢ (${placedTpLatencyMs}ms)`, this.userId);
        } else if (tpPlacementError) {
          logEvent("WARN", `No se pudo colocar TP Maker en ${execTicker}: ${tpPlacementError}`, this.userId);
        }
      }
      logEvent("TRADE", `[${cfg.mode.toUpperCase()}] COMPRA REAL ${filled}x ${decision.toUpperCase()} en ${execTicker} @ ${avgPriceCents}¢ ($${realCost.toFixed(2)}) · ${res.latency_ms}ms | ${multiTag}${qdiTag}${execAnalysis.reason || ""}`, this.userId);
      if (qdiEval.applied) {
        logEvent(
          "INFO",
          formatPlattQdiTraceLog({
            ticker: execTicker,
            side: decision,
            pRaw: rawFairSideProb,
            pUsed: fairSideProb,
            plattLive: useLiveCalibratedProb,
            edgeFinalCents: liveSideEdgeCents,
            qdi: qdiEval,
          }),
          this.userId
        );
      }
      return realCost;
    } finally {
      this.clearTickerOrderInFlight(execTicker);
    }
  }

  private setSpotContext(seriesKey: string, ticker: string, ctx: SpotStrikeContext): void {
    const isBasisProne =
      ctx.isBasisProne !== undefined
        ? ctx.isBasisProne
        : Boolean(seriesKey && isBasisProneCategory(getKalshi15mSeriesInfo(seriesKey).category));
    const entry: SpotStrikeContext = { ...ctx, ticker, isBasisProne };
    if (seriesKey) {
      this.spotContextBySeries.set(seriesKey, entry);
    }
    if (ticker) {
      this.spotContextByTicker.set(ticker, entry);
      if (ctx.targetPrice != null && ctx.targetPrice > 0 && ctx.yesIsAbove !== null) {
        this.marketTargetByTicker.set(ticker, { targetPrice: ctx.targetPrice, yesIsAbove: ctx.yesIsAbove });
      }
      if (this.spotContextByTicker.size > 200) {
        const oldestKey = this.spotContextByTicker.keys().next().value;
        if (oldestKey) this.spotContextByTicker.delete(oldestKey);
      }
      if (this.marketTargetByTicker.size > 200) {
        const oldestKey = this.marketTargetByTicker.keys().next().value;
        if (oldestKey) this.marketTargetByTicker.delete(oldestKey);
      }
      if (Number.isFinite(ctx.spotPrice) && ctx.spotPrice > 0) {
        const nowMs = ctx.updatedMs || Date.now();
        const arr = this.twapSamplesByTicker.get(ticker) || [];
        if (arr.length === 0 || nowMs - arr[arr.length - 1].tsMs >= 450) {
          arr.push({ tsMs: nowMs, price: ctx.spotPrice });
        }
        const cutoffMs = nowMs - 90_000;
        while (arr.length > 0 && arr[0].tsMs < cutoffMs) {
          arr.shift();
        }
        this.twapSamplesByTicker.set(ticker, arr);
        if (this.twapSamplesByTicker.size > 120) {
          const oldestTk = this.twapSamplesByTicker.keys().next().value;
          if (oldestTk) this.twapSamplesByTicker.delete(oldestTk);
        }
      }
    }
  }

  canWinnerDoubleDipOnPosition(params: {
    pos: OpenPosition | undefined;
    side: "yes" | "no";
    isEndgameCand: boolean;
    isPreEndgameCand: boolean;
    cushionAtr: number;
    cfg: BotConfig;
  }): boolean {
    const { pos, side, isEndgameCand, isPreEndgameCand, cushionAtr, cfg } = params;
    if (!pos) return false;
    if (Number(cfg.winner_endgame_addons_enabled ?? 1) === 0) return false;
    if (!isEndgameCand || isPreEndgameCand) return false;
    if (pos.side !== side) return false;
    if (pos.is_endgame || pos._endgame_addon_done) return false;
    if (!pos.runner_100c && !pos.be_armed) return false;
    if (cushionAtr < 2.8) return false;
    return true;
  }

  /**
   * v2.168 Execution Upgrade #3: Preventive Shard Auto-Rebalance at Minute ~3:00 (`2.4m..3.6m`).
   * Runs at most once per 15-minute block when no positions are open and Shard #0 / Shard #2 skew exceeds 72%/35%,
   * ensuring 55% Shard #0 (FX/Indices) / 45% Shard #2 (Crypto) liquidity BEFORE the 1:30 Endgame window opens!
   */
  async runPreEndgameShardRebalanceCheck(
    client: KalshiClient,
    cfg: BotConfig,
    minutesLeft: number,
    nowMs = Date.now()
  ): Promise<{ rebalanced: boolean; transferred_usd: number; from_shard?: number; to_shard?: number }> {
    if (Number(cfg.multi_series_scan || 0) !== 1) {
      return { rebalanced: false, transferred_usd: 0 };
    }
    if (minutesLeft < 2.35 || minutesLeft > 3.65 || Object.keys(this.openPositions).length > 0) {
      return { rebalanced: false, transferred_usd: 0 };
    }
    if (typeof (client as any).transferBetweenShards !== "function") {
      return { rebalanced: false, transferred_usd: 0 };
    }
    const quarterBucket = Math.floor(nowMs / 900_000);
    if (this.lastPreEndgameShardRebalanceQuarter === quarterBucket) {
      return { rebalanced: false, transferred_usd: 0 };
    }
    const shards = client.lastBalanceDetails?.shards;
    if (!Array.isArray(shards) || shards.length === 0) {
      return { rebalanced: false, transferred_usd: 0 };
    }
    const s0 = Number(shards.find((s) => s.exchange_index === 0)?.balance_usd ?? 0);
    const s2 = Number(shards.find((s) => s.exchange_index === 2)?.balance_usd ?? 0);
    const tot = s0 + s2;
    if (tot < 25) {
      return { rebalanced: false, transferred_usd: 0 };
    }
    const enabledSeriesList =
      Array.isArray(cfg.enabled_series) && cfg.enabled_series.length > 0
        ? cfg.enabled_series
        : [String(cfg.series_ticker || "KXBTC15M")];
    const targetS0Ratio = computeTargetShard0Ratio(enabledSeriesList);
    const s0Ratio = s0 / tot;
    // Skip only when already close to the enabled-series target (prevents stranding 60.7% in Shard #0 when crypto-only!)
    if (
      targetS0Ratio === 0
        ? s0 < 5
        : targetS0Ratio === 1
        ? s2 < 5
        : s0Ratio >= 0.35 && s0Ratio <= 0.72
    ) {
      this.lastPreEndgameShardRebalanceQuarter = quarterBucket;
      return { rebalanced: false, transferred_usd: 0 };
    }
    const targetS0 = Number((tot * targetS0Ratio).toFixed(2));
    const deltaToS0 = Number((targetS0 - s0).toFixed(2));
    if (Math.abs(deltaToS0) < 5) {
      this.lastPreEndgameShardRebalanceQuarter = quarterBucket;
      return { rebalanced: false, transferred_usd: 0 };
    }
    this.lastPreEndgameShardRebalanceQuarter = quarterBucket;
    const fromShard = deltaToS0 > 0 ? 2 : 0;
    const toShard = deltaToS0 > 0 ? 0 : 2;
    const transferAmt = Number(Math.abs(deltaToS0).toFixed(2));
    const tx = await client.transferBetweenShards(fromShard, toShard, transferAmt);
    if (tx.ok) {
      logEvent(
        "INFO",
        `⚖️ Pre-Endgame Auto-Rebalanceo (min ${minutesLeft.toFixed(1)}): movidos $${transferAmt.toFixed(2)} USD de Shard #${fromShard} -> Shard #${toShard} (objetivo ${(targetS0Ratio * 100).toFixed(0)}%/${((1 - targetS0Ratio) * 100).toFixed(0)}% según series activas).`,
        this.userId
      );
      return { rebalanced: true, transferred_usd: tx.transferred_usd, from_shard: fromShard, to_shard: toShard };
    }
    return { rebalanced: false, transferred_usd: 0 };
  }

  peekCachedShardsSummary(cfg: BotConfig): {
    has_shards: boolean;
    shard_0_macro_usd: number;
    shard_2_crypto_usd: number;
  } | null {
    try {
      const hasKeys =
        cfg.mode === "live"
          ? Boolean((cfg.live_api_key_id || cfg.api_key_id) && (cfg.live_private_key_pem || cfg.private_key_pem))
          : Boolean((cfg.demo_api_key_id || cfg.api_key_id) && (cfg.demo_private_key_pem || cfg.private_key_pem));
      if (!hasKeys) return null;
      const client = this.getClient(cfg);
      const shards = client.lastBalanceDetails?.shards;
      if (!Array.isArray(shards) || shards.length === 0) return null;
      const s0 = Number((shards.find((s) => s.exchange_index === 0)?.balance_usd ?? 0).toFixed(2));
      const s2 = Number((shards.find((s) => s.exchange_index === 2)?.balance_usd ?? 0).toFixed(2));
      return { has_shards: true, shard_0_macro_usd: s0, shard_2_crypto_usd: s2 };
    } catch {
      return null;
    }
  }

  getLiveTwap60sSnapshot(cfg: BotConfig, liveAnalysis?: any): Twap60sSettlementSnapshot | null {
    try {
      const series = String(cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
      const sInfo = getKalshi15mSeriesInfo(series);
      if (sInfo.category !== "crypto") return null;
      const an = liveAnalysis || this.lastAnalysis;
      const closeIso = an?.close_time || this.lastMarketData?.close_time || null;
      const closeMs = closeIso ? parseIsoMs(closeIso) : this.activeMarketCache?.series === series ? this.activeMarketCache.closeMs : null;
      if (!closeMs) return null;
      const tk = String(an?.ticker || this.lastMarketData?.ticker || this.activeMarketCache?.market?.ticker || "").trim();
      const spotCtx = (tk && this.spotContextByTicker.get(tk)) || this.spotContextBySeries.get(series);
      const currentSpot = Number(an?.price || spotCtx?.spotPrice || 0);
      const targetPrice = Number(an?.target_price || spotCtx?.targetPrice || 0);
      const yesIsAbove = an?.yes_is_above !== undefined ? an.yes_is_above : spotCtx?.yesIsAbove ?? true;
      const samples = tk ? this.twapSamplesByTicker.get(tk) || [] : [];
      return computeTwap60sSettlementStatus({
        seriesTicker: series,
        category: sInfo.category,
        samples,
        closeTimeMs: closeMs,
        currentSpot,
        targetPrice,
        yesIsAbove,
      });
    } catch {
      return null;
    }
  }

  private async refreshSpotContextForTicker(
    client: KalshiClient,
    cfg: BotConfig,
    tk: string,
    forceFreshSpot = false
  ): Promise<SpotStrikeContext | null> {
    try {
      const sKey = seriesFromMarketTicker(tk);
      if (!sKey) return null;
      let targetInfo = this.marketTargetByTicker.get(tk);
      if (!targetInfo || !targetInfo.targetPrice || targetInfo.yesIsAbove === null) {
        const cachedSeriesMkt = this.activeMarketsBySeries.get(sKey)?.market;
        let mktObj = cachedSeriesMkt && cachedSeriesMkt.ticker === tk ? cachedSeriesMkt : null;
        if (!mktObj && typeof (client as any).getMarket === "function") {
          mktObj = (await client.getMarket(tk).catch(() => null))?.market || null;
        }
        if (!mktObj && typeof (client as any).getOpenMarkets === "function") {
          const activeMkt = await this.getActiveMarketFast(client, sKey, false).catch(() => null);
          if (activeMkt && activeMkt.ticker === tk) mktObj = activeMkt;
        }
        const tPrice = mktObj ? extractTargetPrice(mktObj) : null;
        const yAbove = mktObj ? marketYesIsAbove(mktObj) : null;
        if (tPrice && yAbove !== null) {
          targetInfo = { targetPrice: tPrice, yesIsAbove: yAbove };
          this.marketTargetByTicker.set(tk, targetInfo);
        }
      }
      if (!targetInfo || !targetInfo.targetPrice || targetInfo.yesIsAbove === null) return null;

      // Fast, candle-resilient Spot verification: directly fetch live composite Spot (bypassing 9s SWR cache when pre-SL)
      // so a 1m candle endpoint hiccup NEVER blinds Stop-Loss Target verification!
      const sInfo = getKalshi15mSeriesInfo(sKey);
      const atrScale = sInfo.atrScale || 1.0;
      const [spotPx, spotSources] = await fetchCompositeSpotForSeries(sKey, { forceFresh: forceFreshSpot });
      let resolvedSpot = spotPx && spotPx > 0 ? spotPx : 0;
      const prevCtx = this.spotContextByTicker.get(tk) || this.spotContextBySeries.get(sKey);
      let resolvedAtr = prevCtx?.atrPct || 0;
      let hasDelayedBars = Boolean(prevCtx?.hasDelayedBars);

      // Always verify 1m bar freshness on non-24/7 categories (CME Commodities/FX/Indices/Rates) so closed/holiday
      // frozen Yahoo quotes (e.g. Black Friday CL=F #5023) are NEVER treated as live real-time Spot!
      if (sInfo.category !== "crypto" || resolvedSpot <= 0 || resolvedAtr <= 0) {
        try {
          const [, candles] = await fetchCandles1m(sKey, 30);
          if (candles.length > 0) {
            const lastBarTs = Number(candles[candles.length - 1]?.ts || 0);
            hasDelayedBars = lastBarTs > 1_000_000_000 && Math.floor(Date.now() / 1000) - lastBarTs > 240;
            if (resolvedSpot <= 0) resolvedSpot = candles[candles.length - 1].close;
            if (resolvedAtr <= 0) resolvedAtr = atrPctCalc(candles, 14);
          }
        } catch {
          void cfg;
        }
      }

      if (resolvedSpot > 0) {
        const ctx: SpotStrikeContext = {
          ticker: tk,
          spotPrice: resolvedSpot,
          targetPrice: targetInfo.targetPrice,
          yesIsAbove: targetInfo.yesIsAbove,
          atrPct: resolvedAtr > 0 ? resolvedAtr : Number((0.08 * atrScale).toFixed(4)),
          atrScale,
          hasDelayedBars,
          sourceCount: spotSources > 0 ? spotSources : prevCtx?.sourceCount,
          updatedMs: Date.now(),
        };
        this.setSpotContext(sKey, tk, ctx);
        return ctx;
      }
    } catch {}
    return null;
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
    if (!pos || !shouldBotManagePosition(pos, cfg)) return;
    const isAuto = cfg.strategy_mode === "smart_15m_automaton" && !pos.external;
    let tp = Math.trunc(pos.tp_cents ?? cfg.tp_cents ?? 0);
    let sl = Math.trunc(pos.sl_cents ?? cfg.sl_cents ?? 0);
    if (tp > 0 && pos.tp_price && pos.tp_price > pos.entry_cents) {
      tp = Math.max(tp, Math.trunc(pos.tp_price - pos.entry_cents));
    }
    if (isAuto && ticker === this.lastMarketData?.ticker && this.lastMarketData?.minutes_left != null) {
      const mLeft = Number(this.lastMarketData.minutes_left);
      const baseTp = Math.trunc(cfg.tp_cents || 0);
      const baseSl = Math.trunc(cfg.sl_cents || 0);
      if (mLeft <= 2.5) {
        tp = baseTp > 0 ? Math.min(baseTp, 9) : 0;
        sl = baseSl > 0 ? Math.min(baseSl, 9) : 0;
      } else if (mLeft > 13.8) {
        tp = baseTp > 0 ? Math.min(baseTp, 12) : 0;
        sl = baseSl > 0 ? Math.min(baseSl, 10) : 0;
      } else {
        tp = baseTp > 0 ? baseTp : 0;
        sl = baseSl > 0 ? baseSl : 0;
      }
    }

    const { side, entry_cents: entry } = pos;
    let contracts = Math.trunc(pos.contracts);
    const tpOid = pos.tp_order_id;
    let tpCheckFailed = false;
    if (tpOid) {
      try {
        // Reuse parallel prefetched TP order (0 extra RTT!) when available
        const ordData =
          opts.prefetchedTpOrder !== undefined
            ? opts.prefetchedTpOrder
            : await client.getOrder(tpOid, ticker);
        const rawF = ordData.fill_count_fp ?? ordData.fill_count ?? ordData.filled_count ?? 0;
        const filledM = Math.trunc(Number(rawF || 0));
        const rawRem = ordData.remaining_count_fp ?? ordData.remaining_count;
        const remM = rawRem !== undefined && rawRem !== null ? Math.max(0, Math.trunc(Number(rawRem))) : null;
        const statusM = String(ordData.status || "").toLowerCase();
        const prevRecorded = Math.max(0, Math.trunc(pos._tp_recorded_fills || 0));
        const newFilled = Math.max(0, filledM - prevRecorded);
        const tpOrderDone =
          statusM === "executed" ||
          statusM === "canceled" ||
          (filledM > 0 && statusM !== "resting" && (remM === 0 || (remM === null && filledM >= contracts)));
        if (newFilled > 0 && tpOrderDone) {
          const tpFallback = Math.trunc(pos.tp_price || entry + tp);
          const tpExec = parseFillPriceCents(ordData.average_fill_price, side, tpFallback);
          const diffM = tpExec - entry;
          const { feesUsd: feesM, netUsd: pnlM } = calcNetClosePnlUsd(entry, tpExec, newFilled, true, Boolean(pos.entry_is_maker));
          const payoutM = Number(((tpExec * newFilled) / 100).toFixed(2));
          pos._tp_recorded_fills = filledM;
          const remainingPositionContracts = Math.max(0, contracts - filledM);
          const fullyExited = statusM !== "canceled" && remainingPositionContracts <= 0;
          const wasScaleOut50 = Boolean(pos.scale_out_50) && !fullyExited;
          if (fullyExited) {
            this.markTickerRecentlyExited(ticker);
            delete this.openPositions[ticker];
            deletePosition(cfg.mode, ticker, this.userId);
          } else {
            const nextContracts = remainingPositionContracts > 0 ? remainingPositionContracts : Math.max(1, contracts - newFilled);
            pos.contracts = nextContracts;
            pos._last_bot_exit_ms = Date.now();
            delete pos.tp_order_id;
            delete pos.tp_price;
            delete pos._tp_order_contracts;
            pos._tp_recorded_fills = 0;
            if (wasScaleOut50) {
              pos.runner_100c = true;
              pos.scale_out_50 = false;
              pos.be_armed = true;
              pos.tp_cents = 0;
            }
            savePosition(cfg.mode, ticker, side, entry, nextContracts, {
              user_id: this.userId,
              tp_order_id: "",
              tp_price: 0,
              tp_cents: pos.tp_cents,
              sl_cents: pos.sl_cents,
              trail_armed: Boolean(pos.trail_armed),
              be_armed: Boolean(pos.be_armed),
              is_external: Boolean(pos.external),
              runner_100c: Boolean(pos.runner_100c),
              scale_out_50: Boolean(pos.scale_out_50),
            });
          }
          const tpLabel = wasScaleOut50 ? "TAKE PROFIT 50% MAKER" : "TAKE PROFIT MAKER";
          const runnerNote = wasScaleOut50 ? ` | Restan ${pos.contracts}x RUNNER -> 100¢ (BE Activo)` : "";
          recordTrade({
            mode: cfg.mode,
            ticker,
            side: wasScaleOut50 ? `${side} (TP 50%)` : `${side} (TP)`,
            contracts: newFilled,
            price_cents: tpExec,
            cost_usd: 0.0,
            client_order_id: tpOid,
            order_id: tpOid,
            reason: `${tpLabel} ${diffM >= 0 ? "+" : ""}${diffM}¢ | Entrada ${entry}¢ -> Salida ${tpExec}¢ | Cobro $${payoutM.toFixed(2)} | Fees ~$${feesM.toFixed(2)} | PnL neto ${pnlM >= 0 ? "+" : ""}${pnlM.toFixed(2)} USD${runnerNote}`,
            pnl_usd: pnlM,
            user_id: this.userId,
          });
          if (!this.isAdminDemoShadow && Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0) {
            recordActualExitForHoldToSettlementShadow(this.userId, {
              mode: cfg.mode,
              ticker,
              side,
              exitType: "TP",
              exitPriceCents: tpExec,
              closedContracts: newFilled,
              pnlUsd: pnlM,
              feesUsd: feesM,
            });
          }
          this.lastCloseTs[ticker] = Date.now() / 1000;
          this.recordSeriesOutcome(ticker, "WIN_OR_PROTECTED");
          logEvent(
            "TRADE",
            `${tpLabel} ${diffM >= 0 ? "+" : ""}${diffM}¢ en ${ticker} (${newFilled}x ${side.toUpperCase()} vendido @ ${tpExec}¢ | PnL neto ${pnlM >= 0 ? "+" : ""}${pnlM.toFixed(2)} USD${runnerNote})`,
            this.userId
          );
          return;
        } else if (statusM === "canceled" && filledM === 0) {
          delete pos.tp_order_id;
          delete pos.tp_price;
          savePosition(cfg.mode, ticker, side, entry, contracts, {
            user_id: this.userId,
            tp_order_id: "",
            tp_price: 0,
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
          const reconciled = await this.tryReconcileFilledTpOrder(client, cfg, ticker, pos, pos.tp_order_id);
          if (reconciled) return;
          await client.cancelOrderFast(pos.tp_order_id, { marketTicker: ticker });
          delete pos.tp_order_id;
        }
        this.markTickerRecentlyExited(ticker);
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
        this.lastCloseTs[ticker] = nowTs;
        logEvent("INFO", `Posición ${ticker} cerrada en Kalshi: removida del panel.`, this.userId);
        return;
      }
    }

    if (tp <= 0 && sl <= 0 && !pos.is_endgame) return;

    const rawBid = side === "yes" ? yesBid : noBid;
    if (rawBid === null || rawBid <= 1 || rawBid >= 99) return;
    let currentBid = Math.trunc(rawBid);
    const diff = currentBid - entry;

    const syncedNowForExitMs =
      typeof (client as any).getSyncedNowMs === "function" ? (client as any).getSyncedNowMs() : Date.now();
    const posCloseMs = pos.close_time ? Date.parse(pos.close_time) : NaN;
    const mLeftCur = Number.isFinite(posCloseMs)
      ? Math.max(0, (posCloseMs - syncedNowForExitMs) / 60_000)
      : ticker === this.lastMarketData?.ticker && this.lastMarketData?.minutes_left != null
      ? Number(this.lastMarketData.minutes_left)
      : (() => {
          const sKeyM = seriesFromMarketTicker(ticker);
          const cEntry = sKeyM ? this.activeMarketsBySeries.get(sKeyM) : undefined;
          const entryMatchesTicker = !cEntry?.market?.ticker || cEntry.market.ticker === ticker;
          if (cEntry && entryMatchesTicker && cEntry.closeMs > syncedNowForExitMs) {
            return (cEntry.closeMs - syncedNowForExitMs) / 60_000;
          }
          const tickerResolved = resolveMlRoundStart({
            ticker,
            captured_at: new Date(syncedNowForExitMs).toISOString(),
          });
          const tickerCloseMs = tickerResolved.close_time ? Date.parse(tickerResolved.close_time) : NaN;
          if (Number.isFinite(tickerCloseMs)) {
            pos.close_time = tickerResolved.close_time!;
            return Math.max(0, (tickerCloseMs - syncedNowForExitMs) / 60_000);
          }
          return 5.0;
        })();

    const isProtectedManual = Boolean(pos.external) && (cfg.manual_pos_sl_mode || "hold_settlement") === "hold_settlement";
    const effTpForProt = pos.runner_100c ? 0 : tp;
    const protEval = evaluateExitProtectionState({
      tpCents: effTpForProt,
      slCents: sl,
      diffCents: diff,
      wasTrailArmed: isProtectedManual || pos.is_endgame || pos.runner_100c ? false : Boolean(pos.trail_armed),
      wasBeArmed: isProtectedManual || pos.is_endgame ? false : Boolean(pos.be_armed),
    });
    // Runner 100¢ mode: rides free to 100¢ settlement ($0 exit fee), with full Break-Even safety net
    // across 0¢..+3¢ (never bypassed by a 2¢ gap-down after TP1 50% already banked profit!).
    const runnerBeInitial = evaluateRunnerBreakEvenTrigger({
      isRunner100c: Boolean(pos.runner_100c),
      beArmed: Boolean(pos.be_armed),
      hasExistingTrigger: Boolean(protEval.trigger),
      diffCents: diff,
    });
    if (runnerBeInitial.shouldTriggerBe) {
      protEval.trigger = "BE";
    }
    const prot = protEval.prot;
    // Clear stale/invalid trail_armed if TP < 15¢ or protected manual/endgame/runner_100c mode disables trailing protection
    if ((!prot.trailEnabled || isProtectedManual || pos.is_endgame || pos.runner_100c) && pos.trail_armed) {
      pos.trail_armed = false;
    }
    if (!isProtectedManual && !pos.is_endgame && !pos.runner_100c && protEval.newlyArmedTrail) {
      pos.trail_armed = true;
      pos.be_armed = true;
      savePosition(cfg.mode, ticker, side, entry, contracts, {
        user_id: this.userId,
        tp_order_id: pos.tp_order_id || "",
        tp_price: pos.tp_price || 0,
        trail_armed: true,
        be_armed: true,
        is_external: Boolean(pos.external),
        is_endgame: Boolean(pos.is_endgame),
      });
      logEvent("INFO", `Trailing Stop activado en ${ticker} (+${diff}¢): asegurando piso en +${prot.trailFloor}¢ (${entry + prot.trailFloor}¢).`, this.userId);
    } else if (!isProtectedManual && !pos.is_endgame && protEval.newlyArmedBe) {
      pos.be_armed = true;
      savePosition(cfg.mode, ticker, side, entry, contracts, {
        user_id: this.userId,
        tp_order_id: pos.tp_order_id || "",
        tp_price: pos.tp_price || 0,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: true,
        is_external: Boolean(pos.external),
        is_endgame: Boolean(pos.is_endgame),
      });
      logEvent("INFO", `Break-Even activado en ${ticker} (+${diff}¢): protegiendo piso neto en +${prot.beFloor}¢ (${entry + prot.beFloor}¢).`, this.userId);
    }

    const seriesKeyForShield = seriesFromMarketTicker(ticker);
    let spotCtxForShield: SpotStrikeContext | null =
      this.spotContextByTicker.get(ticker) ||
      (seriesKeyForShield ? this.spotContextBySeries.get(seriesKeyForShield) || null : null);
    const hasLiveMarketEndpoints =
      typeof (client as any).getMarket === "function" || typeof (client as any).getOpenMarkets === "function";
    // CRITICAL PRE-SL / THETA / RUNNER-HARVEST VERIFICATION: force a fresh (<1.8s)
    // Spot-vs-Target reading for THIS exact contract ticker so exits always reflect real Spot vs Strike!
    const mayTriggerTheta =
      !protEval.trigger &&
      !pos.is_endgame &&
      !pos.runner_100c &&
      !isProtectedManual &&
      Number(cfg.theta_cliff_stop_enabled ?? 1) !== 0 &&
      mLeftCur >= 1.15 &&
      mLeftCur <= 3.05 &&
      currentBid <= entry - 7 &&
      currentBid >= 20;
    const mayTriggerRunnerHarvest =
      !protEval.trigger &&
      Boolean(pos.runner_100c) &&
      Number(cfg.runner_smart_harvest_enabled ?? 1) !== 0 &&
      mLeftCur >= 0.30 &&
      mLeftCur <= 2.40 &&
      currentBid >= 88;
    const mayTriggerElasticTp =
      !protEval.trigger &&
      !pos.is_endgame &&
      !pos.runner_100c &&
      !isProtectedManual &&
      !pos._elastic_tp_expanded &&
      Boolean(pos.tp_order_id && pos.tp_price) &&
      Number(cfg.elastic_tp_enabled ?? 0) === 1 &&
      mLeftCur >= 4.0 &&
      pos.tp_price! - currentBid >= 1 &&
      pos.tp_price! - currentBid <= 5;
    const mayTriggerLateProfitLock =
      !protEval.trigger &&
      !pos.is_endgame &&
      !pos.runner_100c &&
      !isProtectedManual &&
      Number(cfg.theta_cliff_stop_enabled ?? 1) !== 0 &&
      mLeftCur >= 0.45 &&
      mLeftCur <= 2.50 &&
      diff >= 6;
    const mayTriggerRunnerGapBe =
      !protEval.trigger &&
      Boolean(pos.runner_100c) &&
      Boolean(pos.be_armed) &&
      diff < 0 &&
      diff >= -4;
    const mayTriggerEvProfitHarvest =
      !protEval.trigger &&
      !pos.is_endgame &&
      !pos.runner_100c &&
      !isProtectedManual &&
      tp <= 0 &&
      mLeftCur >= 2.5 &&
      currentBid >= 88 &&
      diff >= 20;
    if (
      (protEval.trigger === "SL" ||
        protEval.trigger === "BE" ||
        protEval.trigger === "TRAIL" ||
        pos.is_endgame ||
        mayTriggerTheta ||
        mayTriggerRunnerHarvest ||
        mayTriggerElasticTp ||
        mayTriggerLateProfitLock ||
        mayTriggerRunnerGapBe ||
        mayTriggerEvProfitHarvest) &&
      (!spotCtxForShield ||
        (spotCtxForShield.ticker && spotCtxForShield.ticker !== ticker) ||
        Date.now() - spotCtxForShield.updatedMs > 1_800)
    ) {
      const refreshedCtx = await this.refreshSpotContextForTicker(client, cfg, ticker, true);
      if (refreshedCtx) {
        spotCtxForShield = refreshedCtx;
      }
    }
    const shieldEval = evaluateStrikeShieldDecision({
      pos,
      trigger: protEval.trigger,
      cfg,
      spotCtx: spotCtxForShield,
      minutesLeft: mLeftCur,
      currentBid,
      ticker,
      slCents: sl,
      requireVerifiedTargetLoss: hasLiveMarketEndpoints,
    });
    if (shieldEval.shielded && shieldEval.shieldReason && protEval.trigger === "SL") {
      delete pos._sl_target_loss_ticks;
      delete pos._sl_target_loss_ms;
      if (nowTs - (pos._last_shield_log_ts || 0) >= 25) {
        pos._last_shield_log_ts = nowTs;
        logEvent("INFO", `🛡️ ${ticker}: ${shieldEval.shieldReason}`, this.userId);
      }
    }
    let trigger: "TP" | "TRAIL" | "BE" | "SL" | "THETA" | "HARVEST" | null = shieldEval.overrideTrigger;

    // v2.168 Alpha Engine #3: Elastic TP1 Maker (+8c TP expansion + immediate Trail/BE floor on explosive breakouts)
    if (!trigger && mayTriggerElasticTp && pos.tp_order_id && pos.tp_price) {
      const liveVolR =
        ticker === this.lastMarketData?.ticker && this.lastAnalysis?.vol_ratio != null
          ? Number(this.lastAnalysis.vol_ratio)
          : null;
      const elasticEval = evaluateElasticTpExpansion({
        enabled: true,
        isEndgame: Boolean(pos.is_endgame),
        isRunner100c: Boolean(pos.runner_100c),
        isProtectedManual,
        alreadyExpanded: Boolean(pos._elastic_tp_expanded),
        hasTpOrder: true,
        entryCents: entry,
        tpPriceCents: pos.tp_price,
        currentBidCents: currentBid,
        minutesLeft: mLeftCur,
        hasFreshSpot: Boolean(shieldEval.hasFreshSpot),
        cushionAtr: shieldEval.cushionAtr ?? 0,
        volRatio: liveVolR,
      });
      if (elasticEval.shouldExpand) {
        pos._elastic_tp_expanded = true;
        const tpQtyCur = Math.max(
          1,
          Math.trunc(pos._tp_order_contracts || (pos.scale_out_50 ? Math.ceil(contracts * 0.5) : contracts))
        );
        try {
          let nextTpOid = pos.tp_order_id;
          if (typeof (client as any).amendOrder === "function") {
            const amR = await client.amendOrder(pos.tp_order_id, {
              ticker,
              side,
              action: "sell",
              priceCents: elasticEval.newTpPriceCents,
              remainingCount: tpQtyCur,
              fallbackCancelReplace: true,
            });
            if (amR?.order_id) nextTpOid = amR.order_id;
          } else if (typeof (client as any).placeRestingSellOrder === "function") {
            if (typeof (client as any).cancelOrderFast === "function") {
              await client.cancelOrderFast(pos.tp_order_id, { marketTicker: ticker }).catch(() => {});
            }
            const repR = await client.placeRestingSellOrder(ticker, side, tpQtyCur, elasticEval.newTpPriceCents);
            if (repR?.order_id) nextTpOid = repR.order_id;
          }
          pos.tp_order_id = nextTpOid;
          pos.tp_price = elasticEval.newTpPriceCents;
          pos.tp_cents = elasticEval.newTpCents;
          pos.trail_armed = true;
          pos.be_armed = true;
          this.registerKnownTpOrder({
            order_id: nextTpOid,
            ticker,
            side,
            entry_cents: entry,
            tp_price: elasticEval.newTpPriceCents,
            contracts: tpQtyCur,
            placed_at_ms: Date.now(),
            entry_is_maker: Boolean(pos.entry_is_maker),
            scale_out_50: Boolean(pos.scale_out_50),
          });
          savePosition(cfg.mode, ticker, side, entry, contracts, {
            user_id: this.userId,
            tp_order_id: nextTpOid,
            tp_price: elasticEval.newTpPriceCents,
            tp_cents: elasticEval.newTpCents,
            sl_cents: pos.sl_cents,
            trail_armed: true,
            be_armed: true,
            is_external: Boolean(pos.external),
            scale_out_50: Boolean(pos.scale_out_50),
            entry_is_maker: Boolean(pos.entry_is_maker),
            tp_order_contracts: tpQtyCur,
            scale_out_initial_contracts: pos._scale_out_initial_contracts,
            elastic_tp_expanded: true,
          });
          logEvent("TRADE", `${ticker}: ${elasticEval.reasonEs}`, this.userId);
        } catch {
          // Keep existing resting TP intact if Kalshi amend transiently fails
        }
      }
    }

    // Idea #5: Smart Late Harvest for 50% Runner 100¢ when Bid >= 88¢ in final <= 2.4m and cushion shrinks < 1.30x ATR
    if (!trigger && pos.runner_100c) {
      const harvestEval = evaluateRunnerLateHarvest({
        enabled: Number(cfg.runner_smart_harvest_enabled ?? 1) !== 0,
        isRunner100c: true,
        minutesLeft: mLeftCur,
        currentBid,
        entryCents: entry,
        hasFreshSpot: Boolean(shieldEval.hasFreshSpot),
        cushionAtr: shieldEval.cushionAtr ?? 99,
      });
      if (harvestEval.shouldHarvest) {
        trigger = "HARVEST";
        logEvent("INFO", `🌾 ${ticker}: ${harvestEval.reasonEs}`, this.userId);
      }
    }

    // Runner 100¢ gap-down Break-Even fallback: if Runner gapped to -4¢..-1¢ AND fresh Spot lost the Strike,
    // fire BE immediately instead of riding a previously-winning Runner down to full -16¢ SL!
    if (!trigger && pos.runner_100c && pos.be_armed) {
      const runnerGapBe = evaluateRunnerBreakEvenTrigger({
        isRunner100c: true,
        beArmed: true,
        hasExistingTrigger: false,
        diffCents: diff,
        hasFreshSpot: Boolean(shieldEval.hasFreshSpot),
        cushionAtr: shieldEval.cushionAtr,
      });
      if (runnerGapBe.shouldTriggerBe) {
        trigger = "BE";
        logEvent("INFO", `🛡️ ${ticker}: ${runnerGapBe.reasonEs}`, this.userId);
      }
    }

    // Idea #3: 3:00 Theta Cliff Stop — salvage 20¢..50¢ before final-minute gamma collapse when losing Strike <= -0.25x ATR
    // Plus Late-Round Fragile-Strike Profit Lock (`0.45m..2.50m`): lock +6¢+ net gains when Strike cushion < 0.45x ATR.
    if (!trigger && !pos.runner_100c) {
      const liveChg3m =
        ticker === this.lastMarketData?.ticker && this.lastAnalysis?.chg_3m_pct != null
          ? Number(this.lastAnalysis.chg_3m_pct)
          : null;
      const isBasisSeriesTheta = Boolean(
        spotCtxForShield?.isBasisProne ||
          (seriesKeyForShield && isBasisProneCategory(getKalshi15mSeriesInfo(seriesKeyForShield).category))
      );
      const thetaEval = evaluateThetaCliffExit({
        enabled: Number(cfg.theta_cliff_stop_enabled ?? 1) !== 0,
        isEndgame: Boolean(pos.is_endgame),
        isRunner100c: false,
        isProtectedManual,
        isBasisProne: isBasisSeriesTheta,
        minutesLeft: mLeftCur,
        entryCents: entry,
        currentBid,
        slCents: sl,
        hasFreshSpot: Boolean(shieldEval.hasFreshSpot),
        cushionAtr: shieldEval.cushionAtr ?? 0,
        spotChg3mPct: liveChg3m,
        yesIsAbove: spotCtxForShield?.yesIsAbove ?? null,
        side,
        prevThetaTicks: pos._theta_loss_ticks,
        firstThetaSeenMs: pos._theta_first_seen_ms,
      });
      pos._theta_loss_ticks = thetaEval.nextThetaTicks;
      pos._theta_first_seen_ms = thetaEval.nextFirstSeenMs;
      if (thetaEval.triggerTheta) {
        trigger = "THETA";
        logEvent("INFO", `⏳ ${ticker}: ${thetaEval.reasonEs}`, this.userId);
      } else {
        const lateLockEval = evaluateLateGammaProfitLock({
          enabled: Number(cfg.theta_cliff_stop_enabled ?? 1) !== 0,
          isEndgame: Boolean(pos.is_endgame),
          isRunner100c: false,
          isProtectedManual,
          isBasisProne: isBasisSeriesTheta,
          minutesLeft: mLeftCur,
          entryCents: entry,
          currentBid,
          hasFreshSpot: Boolean(shieldEval.hasFreshSpot),
          cushionAtr: shieldEval.cushionAtr ?? 99,
          prevLockTicks: pos._late_lock_ticks,
          firstLockSeenMs: pos._late_lock_first_ms,
        });
        pos._late_lock_ticks = lateLockEval.nextLockTicks;
        pos._late_lock_first_ms = lateLockEval.nextFirstSeenMs;
        if (lateLockEval.triggerLock) {
          trigger = "TRAIL";
          logEvent("INFO", `🔒 ${ticker}: ${lateLockEval.reasonEs}`, this.userId);
        } else if (tp <= 0 && mLeftCur >= 2.5 && currentBid >= 88 && diff >= 20) {
          // Layer 5: EV-Optimal Mid-Round Profit Harvest (Hold EV vs Exit EV)
          // For Hold-to-Settlement positions sitting on >= +20c profit at Bid >= 88c with >= 2.5m left.
          // Strictly require <= 15s fresh analysis so multi-series rotation never uses stale probabilities!
          const nowEvMs = Date.now();
          const maxEvAnalysisAgeMs = 15_000;
          const cachedEntry = this.lastMlAnalysisByTicker.get(ticker);
          const cachedTickerAn =
            cachedEntry && nowEvMs - cachedEntry.capturedAtMs <= maxEvAnalysisAgeMs
              ? cachedEntry.analysis
              : null;
          const liveAn =
            ticker === this.lastMarketData?.ticker &&
            this.lastAnalysis &&
            nowEvMs - this.lastAnalysisUpdatedAtMs <= maxEvAnalysisAgeMs
              ? this.lastAnalysis
              : null;
          const calibratedFairYes =
            liveAn?.fair_yes_cents != null && Number.isFinite(Number(liveAn.fair_yes_cents))
              ? Number(liveAn.fair_yes_cents) / 100
              : cachedTickerAn?.fair_yes_cents != null && Number.isFinite(Number(cachedTickerAn.fair_yes_cents))
              ? Number(cachedTickerAn.fair_yes_cents) / 100
              : null;
          const ensembleYes =
            calibratedFairYes !== null && calibratedFairYes >= 0.01 && calibratedFairYes <= 0.995
              ? calibratedFairYes
              : liveAn?.prob_models?.ensemble != null && Number.isFinite(Number(liveAn.prob_models.ensemble))
              ? Number(liveAn.prob_models.ensemble)
              : cachedTickerAn?.prob_models?.ensemble != null && Number.isFinite(Number(cachedTickerAn.prob_models.ensemble))
              ? Number(cachedTickerAn.prob_models.ensemble)
              : null;
          const liveFairSideProb =
            ensembleYes !== null ? (side === "yes" ? ensembleYes : 1 - ensembleYes) : null;
          const liveVolBurst =
            liveAn?.quant_decision?.ivRv?.volBurstRatio != null &&
            Number.isFinite(Number(liveAn.quant_decision.ivRv.volBurstRatio))
              ? Number(liveAn.quant_decision.ivRv.volBurstRatio)
              : cachedTickerAn?.qdi_vol_burst_ratio != null && Number.isFinite(Number(cachedTickerAn.qdi_vol_burst_ratio))
              ? Number(cachedTickerAn.qdi_vol_burst_ratio)
              : 1.0;
          const evHarvest = evaluateEvOptimalProfitHarvest({
            enabled: true,
            isEndgame: Boolean(pos.is_endgame),
            isRunner100c: false,
            isProtectedManual,
            tpCents: tp,
            minutesLeft: mLeftCur,
            entryCents: entry,
            currentBidCents: currentBid,
            fairSideProb: liveFairSideProb,
            volBurstRatio: liveVolBurst,
          });
          if (evHarvest.shouldHarvest) {
            trigger = "HARVEST";
            logEvent("INFO", `🎯 ${ticker}: ${evHarvest.reasonEs}`, this.userId);
          }
        }
      }
    } else if (trigger) {
      delete pos._theta_loss_ticks;
      delete pos._theta_first_seen_ms;
      delete pos._late_lock_ticks;
      delete pos._late_lock_first_ms;
    }

    if (!trigger || ((trigger === "SL" || trigger === "BE") && currentBid <= 2)) {
      if (trigger !== "SL") {
        delete pos._sl_confirm_ticks;
        delete pos._sl_first_seen_ms;
        delete pos._sl_target_loss_ticks;
        delete pos._sl_target_loss_ms;
      }
      if (trigger !== "BE" && trigger !== "TRAIL") {
        delete pos._prot_pullback_ticks;
        delete pos._prot_pullback_ms;
      }
      return;
    }

    // Winner-preserving BE/TRAIL guard: prevents single-tick 4c noise from canceling a resting Maker TP
    // while Spot is still firmly winning the 15m Strike (#2073, #2061).
    if (trigger === "BE" || trigger === "TRAIL") {
      const protGuard = evaluateProfitProtectionGuard({
        trigger,
        isExternal: Boolean(pos.external),
        isEndgame: Boolean(pos.is_endgame),
        isRunner100c: Boolean(pos.runner_100c),
        hasRestingTpOrder: Boolean(pos.tp_order_id && pos.tp_price),
        entryCents: entry,
        currentBid,
        entryIsMaker: Boolean(pos.entry_is_maker),
        minutesLeft: mLeftCur,
        hasFreshSpot: Boolean(shieldEval.hasFreshSpot),
        cushionAtr: shieldEval.cushionAtr ?? 0,
        prevPullbackTicks: pos._prot_pullback_ticks,
        firstPullbackMs: pos._prot_pullback_ms,
      });
      pos._prot_pullback_ticks = protGuard.nextTicks;
      pos._prot_pullback_ms = protGuard.nextFirstMs;
      if (protGuard.hold) {
        return;
      }
    } else {
      delete pos._prot_pullback_ticks;
      delete pos._prot_pullback_ms;
    }

    // Tight 2-Tick SL Confirmation ONLY for exact-SL borderline Strike touches (`-0.12 < cushionAtr`, loss <= sl+1c, AND >= 4.0m left):
    // Inside the final 4.0 minutes (`mLeftCur < 4.0`) or once Spot breaks <= -0.12x ATR or loss > sl+1c, fire Hard SL IMMEDIATELY!
    if (
      trigger === "SL" &&
      shieldEval.hasFreshSpot &&
      shieldEval.cushionAtr !== undefined &&
      shieldEval.cushionAtr > -0.12 &&
      (sl <= 0 || currentBid >= entry - (sl + 1)) &&
      mLeftCur >= 4.0
    ) {
      const nowConfMs = Date.now();
      const prevLossTicks = Math.max(0, Math.trunc(pos._sl_target_loss_ticks || 0));
      const firstLossMs = pos._sl_target_loss_ms && pos._sl_target_loss_ms > 0 ? pos._sl_target_loss_ms : nowConfMs;
      const nextLossTicks = prevLossTicks + 1;
      pos._sl_target_loss_ticks = nextLossTicks;
      pos._sl_target_loss_ms = firstLossMs;
      if (nextLossTicks < 2 || nowConfMs - firstLossMs < 1_800) {
        return;
      }
    } else if (trigger !== "SL") {
      delete pos._sl_target_loss_ticks;
      delete pos._sl_target_loss_ms;
    }

    // If trigger === "TP" and a resting TP Maker order is already active at <= currentBid + 1¢,
    // NEVER cancel the 1.75%-fee Maker order to fire a 7.0%-fee Taker IOC (fixes #1916 race condition)!
    if (trigger === "TP" && pos.tp_order_id && pos.tp_price && pos.tp_price <= currentBid + 1) {
      await this.tryReconcileFilledTpOrder(client, cfg, ticker, pos, pos.tp_order_id).catch(() => {});
      return;
    }

    // Hard Fee-Aware Break-Even Profit Floor: NEVER allow a non-Runner Break-Even ("BE") exit to sell in a net fee loss
    // (fixes #831-#833 thin-book BE sweeps AND #1632/#1613/#1756 where +2c..+3c Taker BEs lost money to 7% fees!).
    // Exception: `runner_100c` already banked +16¢..+18¢ profit on TP1 50%, so exiting at entry-4¢..entry+3¢
    // locks net-positive round PnL instead of letting a gap-down bleed to full -16¢ SL!
    const beProfitFloorCents = pos.external
      ? Math.min(99, entry + 2)
      : calcFeeAwareBeFloorCents(entry, Boolean(pos.entry_is_maker));
    if (trigger === "BE" && !pos.runner_100c && currentBid < beProfitFloorCents) {
      pos.be_armed = false;
      savePosition(cfg.mode, ticker, side, entry, contracts, {
        user_id: this.userId,
        tp_order_id: pos.tp_order_id || "",
        tp_price: pos.tp_price || 0,
        trail_armed: Boolean(pos.trail_armed),
        be_armed: false,
        is_external: Boolean(pos.external),
      });
      logEvent(
        "INFO",
        `Break-Even desarmado en ${ticker} (Bid ${currentBid}¢ cayó bajo piso neto post-fees ${beProfitFloorCents}¢); manteniendo protección TP/SL sin malvender en pérdida.`,
        this.userId
      );
      return;
    }

    if (trigger === "SL") {
      const qSnap = this.quotesByTicker[ticker];
      const sideAsk = side === "yes" ? (qSnap?.yes_ask ?? null) : (qSnap?.no_ask ?? null);
      const effSpread =
        sideAsk !== null
          ? Math.max(0, sideAsk - currentBid)
          : opts.spreadCents != null
          ? Math.max(0, Number(opts.spreadCents))
          : null;
      const wickGuard = shouldHoldStopLossForWickConfirmation({
        pos,
        spreadCents: effSpread,
        minutesLeft: mLeftCur,
        currentBidCents: currentBid,
        entryCents: entry,
        slCents: sl,
      });
      pos._sl_confirm_ticks = wickGuard.nextConfirmTicks;
      pos._sl_first_seen_ms = wickGuard.nextFirstSeenMs;
      if (wickGuard.hold) {
        if (wickGuard.nextConfirmTicks === 1 && sl > 0 && entry - currentBid >= sl + 6) {
          logEvent(
            "INFO",
            `🛡️ Anti-Mecha SL en ${ticker}: caída súbita ${entry}¢→${currentBid}¢ (-${entry - currentBid}¢ vs SL -${sl}¢, ${mLeftCur.toFixed(1)}m restantes) — confirmando 2.5s antes de liquidar.`,
            this.userId
          );
        }
        return;
      }
    } else {
      delete pos._sl_confirm_ticks;
      delete pos._sl_first_seen_ms;
    }

    // Respect 1.0s cooldown after a 0-fill IOC exit attempt (#4530-#4536) so stale quotes refresh before retrying
    if (pos._next_sl_slice_ms && Date.now() < pos._next_sl_slice_ms && mLeftCur > 1.0) {
      return;
    }

    const slRetries = Math.trunc(pos._sl_retries || 0);
    const slipSchedule = buildExitSlippageSchedule(trigger, opts.spreadCents);
    let effSlip = slipSchedule[Math.min(slRetries, slipSchedule.length - 1)];
    let orderContracts = contracts;

    const stagedExitEnabled = Number(cfg.sprint2_staged_exit_enabled ?? 1) === 1;
    const slTriggerAnchor = trigger === "SL" && sl > 0 ? Math.max(2, entry - sl) : null;
    if (!pos._exit_target_bid_cents) {
      pos._exit_target_bid_cents =
        slTriggerAnchor !== null
          ? Math.max(slTriggerAnchor, Math.max(1, Math.round(currentBid)))
          : Math.max(1, Math.round(currentBid));
    }
    let targetBidForExit = pos._exit_target_bid_cents;
    let l2BidDepthForExit: number | null = null;
    let liveL2BidForExit: number | null = null;
    const shouldFetchFreshExitL2 =
      trigger === "HARVEST" ||
      (stagedExitEnabled && (trigger === "SL" || trigger === "TRAIL" || trigger === "BE" || trigger === "THETA"));
    if (shouldFetchFreshExitL2) {
      try {
        const fastOb = await client.getLiveOrderbookSummaryFast(ticker, 3, { forExecution: true });
        const lvls = side === "yes" ? fastOb?.summary?.yes_levels : fastOb?.summary?.no_levels;
        if (Array.isArray(lvls)) {
          l2BidDepthForExit = lvls.reduce((acc, row) => acc + Math.max(0, Math.trunc(Number(row?.[1] ?? 0))), 0);
        }
        const topBid = side === "yes" ? fastOb?.summary?.yes_bid : fastOb?.summary?.no_bid;
        if (topBid != null && Number.isFinite(Number(topBid)) && Number(topBid) >= 1 && Number(topBid) <= 99) {
          liveL2BidForExit = Math.round(Number(topBid));
        }
      } catch {}
    }

    if (trigger === "HARVEST") {
      const harvestPlan = resolveHarvestExitPricing({
        currentBidCents: currentBid,
        liveL2BidCents: liveL2BidForExit,
        l2BidDepthContracts: l2BidDepthForExit,
        prevTargetBidCents: pos._exit_target_bid_cents,
        isRunner100c: Boolean(pos.runner_100c),
        retryAttempt: slRetries,
      });
      pos._exit_target_bid_cents = harvestPlan.targetBidCents;
      targetBidForExit = harvestPlan.targetBidCents;
      currentBid = harvestPlan.effectiveBidCents;
      if (!harvestPlan.shouldSend) {
        pos._next_sl_slice_ms = Date.now() + 1_500;
        if (nowTs - (pos._last_exit_warn_ts || 0) >= 8) {
          pos._last_exit_warn_ts = nowTs;
          logEvent("WARN", `${harvestPlan.reasonEs} [${ticker}]`, this.userId);
        }
        return;
      }
      effSlip = harvestPlan.effectiveSlipCents;
    } else if (trigger === "SL" && liveL2BidForExit !== null) {
      // Refresh SL exit price against live L2 top bid so stale cached quotes don't misfire or miss bounce recoveries
      currentBid = liveL2BidForExit;
    }

    if (trigger === "SL" || trigger === "THETA" || trigger === "BE" || trigger === "TRAIL") {
      const exitSlice = planSafeStopLossSlice({
        contracts,
        entryCents: entry,
        slCents: trigger === "SL" ? sl : 0,
        currentBid,
        effSlip,
        minutesLeft: mLeftCur,
        pos,
      });
      if (trigger === "SL" && exitSlice.markVacuumHoldDone) {
        pos._sl_vacuum_hold_done = true;
      }
      if (exitSlice.hold) {
        return;
      }
      orderContracts = exitSlice.sliceContracts;
      effSlip = exitSlice.cappedSlip;
    }

    const stagedExitPlan = stagedExitEnabled && (trigger === "SL" || trigger === "TRAIL" || trigger === "BE" || trigger === "THETA")
      ? planStagedIlliquidExit({
          enabled: true,
          trigger,
          contracts: orderContracts,
          targetBidCents: targetBidForExit,
          currentBidCents: currentBid,
          l2BidDepthContracts: l2BidDepthForExit,
          spreadCents: opts.spreadCents,
          retryAttempt: slRetries,
          minutesLeft: mLeftCur,
          slTriggerPriceCents: slTriggerAnchor,
        })
      : null;
    if (stagedExitPlan && stagedExitPlan.action === "hold") {
      pos._next_sl_slice_ms = Date.now() + stagedExitPlan.backoffMs;
      if (trigger === "SL" && !stagedExitPlan.retryCapReached) {
        pos._sl_retries = slRetries + 1;
      }
      if (nowTs - (pos._last_exit_warn_ts || 0) >= 6) {
        pos._last_exit_warn_ts = nowTs;
        logEvent("WARN", `🛡️ ${stagedExitPlan.reasonEs} [${ticker}]`, this.userId);
      }
      return;
    }
    if (stagedExitPlan) {
      effSlip = Math.min(effSlip, stagedExitPlan.effectiveSlipCents);
    }

    if (trigger === "BE") {
      // Strictly clamp non-Runner BE IOC limit price to >= beProfitFloorCents so Kalshi can NEVER fill BE in a net loss.
      // For `runner_100c` (TP1 50% already banked +16¢..+18¢), allow <=1¢ slip to guarantee clean exit on gap-downs.
      effSlip = pos.runner_100c
        ? Math.min(effSlip, 1)
        : Math.min(effSlip, Math.max(0, currentBid - beProfitFloorCents));
    }

    this.markTickerOrderInFlight(ticker);
    try {
      if (pos.tp_order_id) {
        const prevTpOid = pos.tp_order_id;
        const cancelRes = await client.cancelOrderFast(prevTpOid, { marketTicker: ticker });
        if (cancelRes.notFound) {
          // 404 not_found means the resting TP Maker order already filled or vanished moments earlier.
          // Reconcile the Maker fill (and verify position count) instead of firing a duplicate IOC sell!
          const reconciled = await this.tryReconcileFilledTpOrder(client, cfg, ticker, pos, prevTpOid);
          if (reconciled) {
            return;
          }
          const remCount = await client.getPositionCount(ticker).catch(() => -1);
          if (remCount === 0) {
            this.markTickerRecentlyExited(ticker);
            delete this.openPositions[ticker];
            deletePosition(cfg.mode, ticker, this.userId);
            this.lastCloseTs[ticker] = Date.now() / 1000;
            logEvent("INFO", `TP Maker ${prevTpOid} ya ejecutado en ${ticker} (posición en 0); venta redundante evitada.`, this.userId);
            return;
          }
        } else if (!cancelRes.ok) {
          // Transient cancel error (429/503/timeout): retain pos.tp_order_id so the next tick retries canceling TP cleanly
          // instead of dropping the reference and getting permanently stuck with insufficient_position!
          pos._sl_retries = slRetries + 1;
          if (nowTs - (pos._last_exit_warn_ts || 0) >= 6) {
            pos._last_exit_warn_ts = nowTs;
            logEvent("WARN", `⚠️ Cancelación de TP ${prevTpOid} falló temporalmente antes de ${trigger} en ${ticker}: ${cancelRes.error || "reintentando próximo tick"}`, this.userId);
          }
          return;
        }
        delete pos.tp_order_id;
        delete pos.tp_price;
        this.knownTpOrders.delete(prevTpOid);
      }

      let res: any = {};
      try {
        res = await client.sellPosition(ticker, side, orderContracts, currentBid, effSlip);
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
      const rawFilled =
        orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? orderObj.taker_fill_count ?? res.filled ?? 0;
      const filled = roundKalshiFillCount(rawFilled);
      if (filled <= 0) {
        // Evict stale cached quote on 0-fill and space next IOC retry with staged backoff
        delete this.quotesByTicker[ticker];
        pos._next_sl_slice_ms = Date.now() + (stagedExitPlan ? stagedExitPlan.backoffMs : 1_000);
        if ((pos._last_bot_exit_ms && Date.now() - pos._last_bot_exit_ms < 8_000) || slRetries >= 1) {
          const liveRem = await client.getPositionCount(ticker).catch(() => null);
          if (liveRem === 0) {
            this.markTickerRecentlyExited(ticker);
            delete this.openPositions[ticker];
            deletePosition(cfg.mode, ticker, this.userId);
            this.lastCloseTs[ticker] = Date.now() / 1000;
            return;
          }
        }
        if (trigger === "SL" || trigger === "TRAIL" || trigger === "BE" || trigger === "THETA" || trigger === "HARVEST") {
          pos._sl_retries = slRetries + 1;
        }
        if (nowTs - (pos._last_exit_warn_ts || 0) >= 8) {
          pos._last_exit_warn_ts = nowTs;
          const retryLimitLabel = stagedExitPlan ? `${slRetries + 1}/${stagedExitPlan.maxRetries}` : `${slRetries + 1}`;
          const l2Label = l2BidDepthForExit != null ? `${l2BidDepthForExit}ct` : "N/D";
          logEvent(
            "WARN",
            `${trigger} no llenado (0/${orderContracts}) [${retryLimitLabel}] en ${ticker} | obj=${targetBidForExit}¢ · bid=${currentBid}¢ · slip=${effSlip}¢ · L2=${l2Label} | backoff=${stagedExitPlan ? stagedExitPlan.backoffMs : 1000}ms`,
            this.userId
          );
        }
        return;
      }

      delete pos._sl_retries;
      delete pos._exit_target_bid_cents;
      delete pos._last_exit_warn_ts;

      if (filled >= contracts) {
        this.markTickerRecentlyExited(ticker);
        delete this.openPositions[ticker];
        deletePosition(cfg.mode, ticker, this.userId);
      } else {
        const fillNowMs = Date.now();
        pos._last_bot_exit_ms = fillNowMs;
        pos.contracts = contracts - filled;
        if (trigger === "SL" || (contracts > 55 && (trigger === "BE" || trigger === "TRAIL"))) {
          if (trigger === "SL") pos._last_sl_fill_ms = fillNowMs;
          pos._next_sl_slice_ms = fillNowMs + 1_200;
        }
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
      if (stagedExitPlan) {
        logEvent(
          "INFO",
          formatExitSlippageAuditLog({
            trigger,
            ticker,
            targetBidCents: targetBidForExit,
            limitCents: Math.max(1, currentBid - effSlip),
            execCents,
            attempt: slRetries,
            maxRetries: stagedExitPlan.maxRetries,
            l2BidDepthContracts: l2BidDepthForExit ?? 0,
          }),
          this.userId
        );
      }
      const realDiff = execCents - entry;
      const { feesUsd, netUsd: pnlUsd } = calcNetClosePnlUsd(entry, execCents, filled, false, Boolean(pos.entry_is_maker));
      const payoutUsd = Number(((execCents * filled) / 100).toFixed(2));
      const trigLabel =
        trigger === "TP"
          ? "TAKE PROFIT"
          : trigger === "HARVEST"
          ? "COSECHA RUNNER"
          : trigger === "TRAIL"
          ? "TRAILING STOP"
          : trigger === "BE"
          ? "BREAK-EVEN"
          : trigger === "THETA"
          ? "THETA STOP 3M"
          : "STOP LOSS";
      recordOrConsolidateExitTrade({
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
        entry_cents: entry,
        trig_label: trigLabel,
        fees_usd: feesUsd,
      });
      if (!this.isAdminDemoShadow && Number(cfg.hold_to_settlement_shadow_enabled ?? 1) !== 0) {
        recordActualExitForHoldToSettlementShadow(this.userId, {
          mode: cfg.mode,
          ticker,
          side,
          exitType: trigger,
          exitPriceCents: execCents,
          closedContracts: filled,
          pnlUsd,
          feesUsd,
        });
      }
      this.lastCloseTs[ticker] = Date.now() / 1000;
      if (trigger === "SL") {
        this.recordSeriesOutcome(ticker, "SL");
      } else if (pnlUsd < 0) {
        // If a THETA/BE/TRAIL exit closed in a controlled net loss, lock re-entry on THIS 15m round ticker
        // without falsely incrementing the 2-SL series pause streak (unless loss exceeded full SL)!
        this.lastRoundOutcomeByTicker[ticker.toUpperCase()] = "SL";
        if (trigger === "THETA" && sl > 0 && realDiff <= -sl) {
          this.recordSeriesOutcome(ticker, "SL");
        }
      } else {
        this.recordSeriesOutcome(ticker, "WIN_OR_PROTECTED");
      }
      logEvent(
        trigger === "SL" || trigger === "THETA" ? "WARN" : "TRADE",
        `${trigLabel} ${realDiff >= 0 ? "+" : ""}${realDiff}¢ en ${ticker} (${filled}x ${side.toUpperCase()} vendido @ ${execCents}¢ | PnL neto ${pnlUsd >= 0 ? "+" : ""}${pnlUsd.toFixed(2)} USD)`,
        this.userId
      );
    } finally {
      this.clearTickerOrderInFlight(ticker);
    }
  }
}

class BotManager {
  private bots = new Map<number, TradingBot>();
  private adminDemoShadowBots = new Map<number, TradingBot>();
  private adminDemoShadowBlockReasons = new Map<number, string>();
  private supervisorTimer: NodeJS.Timeout | null = null;
  private globalRiskGateFactory: ((userId: number) => GlobalRiskGate) | null = null;

  setGlobalRiskGateFactory(factory: ((userId: number) => GlobalRiskGate) | null): void {
    this.globalRiskGateFactory = factory;
    for (const [uid, b] of this.bots.entries()) {
      b.setGlobalRiskGate(factory ? factory(uid) : null);
    }
  }

  getBot(userId: number): TradingBot {
    const uid = Math.trunc(userId);
    let b = this.bots.get(uid);
    if (!b) {
      b = new TradingBot(uid);
      if (this.globalRiskGateFactory) {
        b.setGlobalRiskGate(this.globalRiskGateFactory(uid));
      }
      b.setLifecycleCallback(() => this.syncAdminDemoShadow(uid));
      this.bots.set(uid, b);
    }
    return b;
  }

  getAdminDemoShadowStatus(userId: number) {
    const uid = Math.trunc(userId);
    const cfg = getConfig(uid);
    const user = getUserById(uid);
    const enabled = Number(cfg.admin_adaptive_mode || 0) === 1 && user?.role === "admin";
    const shadow = this.adminDemoShadowBots.get(uid);
    return {
      enabled,
      running: Boolean(shadow?.running),
      mode: "demo",
      reason: this.adminDemoShadowBlockReasons.get(uid) || "",
      open_positions: Object.keys(getOpenPositions("demo", uid)).length,
      today_pnl_usd: getTodayRealizedPnl("demo", uid),
      demo_credentials_configured: Boolean(
        String(cfg.demo_api_key_id || "").trim() && String(cfg.demo_private_key_pem || "").trim()
      ),
    };
  }

  syncAdminDemoShadow(userId: number): void {
    const uid = Math.trunc(userId);
    const cfg = getConfig(uid);
    const user = getUserById(uid);
    const mainBot = this.bots.get(uid);
    const enabled = Number(cfg.admin_adaptive_mode || 0) === 1 && user?.role === "admin";
    let reason = "";
    if (!enabled) reason = "Perfil Admin desactivado.";
    else if (!mainBot?.running) reason = "El bot principal LIVE no está activo.";
    else if (cfg.mode !== "live") reason = "El perfil paralelo Demo solo se ejecuta junto al bot principal LIVE.";
    else if (!user || !isSubscriptionActive(user)) reason = "Suscripción inactiva.";
    else if (!String(cfg.demo_api_key_id || "").trim() || !String(cfg.demo_private_key_pem || "").trim()) {
      reason = "Configura credenciales Demo para iniciar las pruebas paralelas.";
    }

    const demoKey = String(cfg.demo_api_key_id || "").trim();
    if (!reason) {
      for (const [otherId, otherBot] of this.bots.entries()) {
        if (otherId === uid || !otherBot.running) continue;
        const otherCfg = getConfig(otherId);
        const otherDemoKey = String(otherCfg.demo_api_key_id || (otherCfg.mode === "demo" ? otherCfg.api_key_id : "") || "").trim();
        if (otherCfg.mode === "demo" && otherDemoKey && otherDemoKey === demoKey) {
          reason = "La misma API Demo ya está siendo usada por otro bot activo.";
          break;
        }
      }
    }

    const shadow = this.adminDemoShadowBots.get(uid);
    if (reason) {
      this.adminDemoShadowBlockReasons.set(uid, reason);
      if (shadow?.running) shadow.stop(`Worker Demo paralelo detenido: ${reason}`, false);
      return;
    }

    this.adminDemoShadowBlockReasons.delete(uid);
    let worker = shadow;
    if (!worker) {
      worker = new TradingBot(uid, { adminDemoShadow: true });
      this.adminDemoShadowBots.set(uid, worker);
    }
    if (!worker.running) {
      worker.start(false, "🧪 Worker Demo paralelo iniciado: solo abre operaciones en horarios fuera del perfil especializado; gestiona sus posiciones Demo de forma independiente.");
    }
  }

  runningIds(): Set<number> {
    const out = new Set<number>();
    for (const [uid, b] of this.bots.entries()) {
      if (b.running) out.add(uid);
    }
    return out;
  }

  /**
   * Prevents two user accounts (e.g., `admin` #1 and `luis` #5) from simultaneously running two autonomous bots
   * on the exact same `(mode, api_key_id)` Kalshi account, eliminating HTTP 429 bursts and double position risk.
   */
  stopDuplicateKeyBots(activeUserId: number, mode?: string, apiKeyId?: string): number[] {
    const targetCfg = getConfig(activeUserId);
    const targetMode = String(mode || targetCfg.mode || "").trim().toLowerCase();
    const resolveEffectiveKey = (c: BotConfig, m: string) =>
      String(
        m === "live"
          ? c.live_api_key_id || c.api_key_id || ""
          : c.demo_api_key_id || c.api_key_id || ""
      ).trim();
    const targetKey = String(apiKeyId || resolveEffectiveKey(targetCfg, targetMode)).trim();
    if (!targetKey || !targetMode) return [];

    const activeUser = getUserById(activeUserId);
    const activeLabel = activeUser?.email || `#${activeUserId}`;
    const stoppedIds: number[] = [];

    for (const [uid, b] of this.bots.entries()) {
      if (uid === Math.trunc(activeUserId) || !b.running) continue;
      const otherCfg = getConfig(uid);
      const otherMode = String(otherCfg.mode || "").trim().toLowerCase();
      if (otherMode === targetMode && resolveEffectiveKey(otherCfg, otherMode) === targetKey) {
        b.stop(
          `Bot detenido automáticamente para evitar doble ejecución y errores 429: la misma API Key ${targetMode.toUpperCase()} pasó a estar activa en el usuario "${activeLabel}".`,
          true
        );
        stoppedIds.push(uid);
      }
    }
    return stoppedIds;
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
    const activeKeySlots = new Set<string>();

    // First record all currently running (mode, api_key_id) slots so supervisor never starts a duplicate bot on the same key
    for (const u of users) {
      const bRun = this.bots.get(u.id);
      if (bRun?.running) {
        const cRun = getConfig(u.id);
        const kRun = String(cRun.api_key_id || "").trim();
        if (kRun) activeKeySlots.add(`${String(cRun.mode || "").toLowerCase()}::${kRun}`);
      }
    }

    // Prioritize non-default / dedicated user accounts (higher user id first when restoring after restart) if both had auto_running=1 on the same key
    const orderedUsers = [...users].sort((a, b) => b.id - a.id);

    for (const u of orderedUsers) {
      if (!isSubscriptionActive(u)) continue;
      const cfg = getConfig(u.id);
      const b = this.getBot(u.id);
      if (b.running) continue;
      if (Number(cfg.stopped_by_user || 0) === 1) continue;

      const cleanKey = String(cfg.api_key_id || "").trim();
      const hasKeys = Boolean(cleanKey && (cfg.private_key_pem || "").trim());
      const keySlot = cleanKey ? `${String(cfg.mode || "").toLowerCase()}::${cleanKey}` : "";
      if (keySlot && activeKeySlots.has(keySlot)) {
        continue;
      }
      const modeAllowed = cfg.mode !== "live" || process.env.ALLOW_LIVE_TRADING === "1";

      // 1. Restore bots that were left running before process restart / deploy
      if (Number(cfg.auto_running || 0) === 1 && hasKeys) {
        if (keySlot) activeKeySlots.add(keySlot);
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
          if (keySlot) activeKeySlots.add(keySlot);
          b.start(true, `⏰ Límites de horario cumplidos (${hs}:00–${he}:59): bot arrancado automáticamente.`);
          started++;
        }
      }
    }
    for (const u of users) this.syncAdminDemoShadow(u.id);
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

  stopAllShadowBots(reason = "Servidor reiniciando."): number {
    let stopped = 0;
    for (const shadow of this.adminDemoShadowBots.values()) {
      if (shadow.running) {
        shadow.stop(reason, false);
        stopped++;
      }
    }
    return stopped;
  }

  async waitForInFlightOrders(timeoutMs = 2500): Promise<void> {
    const deadline = Date.now() + Math.max(100, timeoutMs);
    while (Date.now() < deadline) {
      let anyInFlight = false;
      for (const b of this.bots.values()) {
        if (b.hasInFlightOrders()) {
          anyInFlight = true;
          break;
        }
      }
      if (!anyInFlight) {
        for (const s of this.adminDemoShadowBots.values()) {
          if (s.hasInFlightOrders()) {
            anyInFlight = true;
            break;
          }
        }
      }
      if (!anyInFlight) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  pruneAllBots(nowSec = Date.now() / 1000, aggressive = false): number {
    let pruned = 0;
    for (const b of this.bots.values()) {
      pruned += b.pruneStaleState(nowSec, aggressive);
    }
    for (const s of this.adminDemoShadowBots.values()) {
      pruned += s.pruneStaleState(nowSec, aggressive);
    }
    return pruned;
  }

  /**
   * Emergency Global Admin Kill-Switch: stops every user's autonomous bot, disables auto-restart until manually
   * resumed, and cancels resting Kalshi orders on every active bot account.
   */
  async killAllBots(reason = "🚨 Kill Switch Global ejecutado por Super Admin."): Promise<{
    stopped_users: number[];
    canceled_users: number[];
  }> {
    const stoppedUsers: number[] = [];
    const canceledUsers: number[] = [];
    const users = listUsers();
    const candidateIds = new Set<number>([
      ...users.map((u) => u.id),
      ...Array.from(this.bots.keys()),
    ]);
    for (const uid of candidateIds) {
      const b = this.bots.get(uid);
      const cfg = getConfig(uid);
      const wasActive = Boolean(b?.running) || Number(cfg.auto_running || 0) === 1;
      if (!wasActive) continue;
      const botInst = this.getBot(uid);
      const wasRunning = botInst.running;
      try {
        await botInst.killSwitch();
        canceledUsers.push(uid);
      } catch {
        botInst.stop(reason, true);
      }
      if (wasRunning || wasActive) {
        saveConfig({ auto_running: 0, stopped_by_user: 1 }, uid);
        logEvent("WARN", reason, uid);
        stoppedUsers.push(uid);
      }
    }
    return { stopped_users: stoppedUsers, canceled_users: canceledUsers };
  }

  resetForTest(): void {
    this.stopSupervisor();
    for (const b of this.bots.values()) {
      b.stop("Test cleanup", false);
    }
    for (const b of this.adminDemoShadowBots.values()) {
      b.stop("Test cleanup", false);
    }
    this.bots.clear();
    this.adminDemoShadowBots.clear();
    this.adminDemoShadowBlockReasons.clear();
  }
}

export interface KalshiRemotePosition {
  ticker: string;
  side: "yes" | "no";
  contracts: number;
  exact_contracts?: number;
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
