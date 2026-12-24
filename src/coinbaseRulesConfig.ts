import {
  DEFAULT_CRYPTO_REGIME_CONFIG,
  DEFAULT_CRYPTO_SESSION_FILTER_CONFIG,
  type CryptoRegimeConfig,
  type CryptoSessionFilterConfig,
} from "./cryptoRegimeEngine.js";
import {
  DEFAULT_COINBASE_BREAKOUT_CONFIG,
  type CoinbaseBreakoutConfig,
} from "./coinbaseBreakoutStrategy.js";
import {
  DEFAULT_COINBASE_RANGE_MAKER_CONFIG,
  type CoinbaseRangeMakerConfig,
} from "./coinbaseRangeMakerStrategy.js";
import {
  DEFAULT_BACKTEST_VALIDATION_THRESHOLDS,
  DEFAULT_COINBASE_BACKTEST_CONFIG,
  type BacktestValidationThresholds,
  type CoinbaseBacktestConfig,
} from "./coinbaseBacktester.js";
import {
  DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
  type CoinbaseQuantOverlaysConfig,
} from "./coinbaseQuantOverlays.js";

export type CoinbaseRulePresetId =
  | "institutional_default"
  | "pro_profitable"
  | "balanced_active"
  | "active_24x7"
  | "custom";

export interface CoinbaseSessionRules {
  enabled: boolean;
  blockWeekendsUtc: boolean;
  activeUtcStartHour: number;
  activeUtcEndHour: number;
}

export interface CoinbaseRegimeRules {
  trendMinAdx1h: number;
  trendMin4hSlopePct: number;
  rangeMaxAdx1h: number;
  rangeMaxAdx15m: number;
  rangeMaxAbsSlope4hPct: number;
  rangeMaxAbsSlopeSlow4hPct: number;
  rangeMaxAbsMacroSlope1hPct: number;
  rangeMaxAbsMacroDist1hPct: number;
  rangeMaxAtrPct1h: number;
  rangeMaxBbWidthPctile: number;
  rangeMaxVolBurst: number;
  volShockBurstRatio: number;
  volShockAtrPct1h: number;
  confirmBars: number;
  volShockImmediateEntry: boolean;
}

export interface CoinbaseS1Rules {
  donchianPeriod: number;
  compressionLookbackBars: number;
  maxPriorBbWidthPercentile: number;
  breakoutMinBufferAtr: number;
  minRelativeVolume: number;
  minBodyToRangeRatio: number;
  maxAdverseWickRatio: number;
  maxBreakoutBarAtrMult: number;
  maxExtensionFromEmaAtr: number;
  maxSpreadBps: number;
  riskPerTradePct: number;
  maxRoundingRiskOvershoot: number;
  maxEffectiveLeverage: number;
  initialStopAtrMult: number;
  minStructuralStopPct: number;
  maxProfitCapR: number;
  netBreakEvenTriggerR: number;
  trailActivationR: number;
  trailAtrMult: number;
  enablePartialTp: boolean;
  partialTpTriggerR: number;
  partialTpFraction: number;
  cooldownBarsAfterSl: number;
  preferMakerPostOnly: boolean;
  makerTimeoutSec: number;
}

export interface CoinbaseS2Rules {
  allowShort: boolean;
  maxLayers: 1 | 2;
  layer1StdMult: number;
  layer2StdMult: number;
  rsiLongTriggerMax: number;
  rsiShortTriggerMin: number;
  maxTotalRiskPct: number;
  layer1RiskShare: number;
  maxEffectiveLeverage: number;
  minEffectiveRr: number;
  hardStopMode: "atr_primary" | "closer_of_sigma_atr";
  hardStopAtrMult: number;
  hardStopStdMult: number;
  minHardStopPct: number;
  maxSignalBarAtrMult: number;
  maxSpreadBps: number;
  timeStopBars15m: number;
  adverseRegimePolicy: "flatten_or_be" | "flatten_all";
}

export interface CoinbaseSimulationRules {
  inSampleFraction: number;
  marketSlippageBps: number;
  stopSlippageBps: number;
  simulatedBookSpreadBps: number;
  makerQueuePenetrationTicks: number;
  makerAdverseSelectionBps: number;
  assumedHourlyFundingRate: number;
  minOosTrades: number;
  minProfitFactor: number;
  minExpectancyR: number;
  maxDrawdownPct: number;
}

export interface CoinbaseStrategyRulesConfig {
  presetId: CoinbaseRulePresetId;
  sessionFilter: CoinbaseSessionRules;
  regime: CoinbaseRegimeRules;
  s1: CoinbaseS1Rules;
  s2: CoinbaseS2Rules;
  simulation: CoinbaseSimulationRules;
  quantOverlays?: CoinbaseQuantOverlaysConfig;
}

export interface CoinbaseRulePresetSummary {
  id: Exclude<CoinbaseRulePresetId, "custom">;
  name: string;
  tagline: string;
  rules: CoinbaseStrategyRulesConfig;
}

export const DEFAULT_COINBASE_STRATEGY_RULES: CoinbaseStrategyRulesConfig = {
  presetId: "institutional_default",
  sessionFilter: {
    enabled: DEFAULT_CRYPTO_SESSION_FILTER_CONFIG.enabled,
    blockWeekendsUtc: DEFAULT_CRYPTO_SESSION_FILTER_CONFIG.blockWeekendsUtc,
    activeUtcStartHour: DEFAULT_CRYPTO_SESSION_FILTER_CONFIG.activeUtcStartHour,
    activeUtcEndHour: DEFAULT_CRYPTO_SESSION_FILTER_CONFIG.activeUtcEndHour,
  },
  regime: {
    trendMinAdx1h: DEFAULT_CRYPTO_REGIME_CONFIG.trendMinAdx1h,
    trendMin4hSlopePct: DEFAULT_CRYPTO_REGIME_CONFIG.trendMin4hSlopePct,
    rangeMaxAdx1h: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAdx1h,
    rangeMaxAdx15m: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAdx15m,
    rangeMaxAbsSlope4hPct: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAbsSlope4hPct,
    rangeMaxAbsSlopeSlow4hPct: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAbsSlopeSlow4hPct,
    rangeMaxAbsMacroSlope1hPct: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAbsMacroSlope1hPct,
    rangeMaxAbsMacroDist1hPct: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAbsMacroDist1hPct,
    rangeMaxAtrPct1h: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxAtrPct1h,
    rangeMaxBbWidthPctile: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxBbWidthPctile,
    rangeMaxVolBurst: DEFAULT_CRYPTO_REGIME_CONFIG.rangeMaxVolBurst,
    volShockBurstRatio: DEFAULT_CRYPTO_REGIME_CONFIG.volShockBurstRatio,
    volShockAtrPct1h: DEFAULT_CRYPTO_REGIME_CONFIG.volShockAtrPct1h,
    confirmBars: DEFAULT_CRYPTO_REGIME_CONFIG.confirmBars,
    volShockImmediateEntry: DEFAULT_CRYPTO_REGIME_CONFIG.volShockImmediateEntry,
  },
  s1: {
    donchianPeriod: DEFAULT_COINBASE_BREAKOUT_CONFIG.donchianPeriod,
    compressionLookbackBars: DEFAULT_COINBASE_BREAKOUT_CONFIG.compressionLookbackBars,
    maxPriorBbWidthPercentile: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxPriorBbWidthPercentile,
    breakoutMinBufferAtr: DEFAULT_COINBASE_BREAKOUT_CONFIG.breakoutMinBufferAtr,
    minRelativeVolume: DEFAULT_COINBASE_BREAKOUT_CONFIG.minRelativeVolume,
    minBodyToRangeRatio: DEFAULT_COINBASE_BREAKOUT_CONFIG.minBodyToRangeRatio,
    maxAdverseWickRatio: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxAdverseWickRatio,
    maxBreakoutBarAtrMult: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxBreakoutBarAtrMult,
    maxExtensionFromEmaAtr: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxExtensionFromEmaAtr,
    maxSpreadBps: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxSpreadBps,
    riskPerTradePct: DEFAULT_COINBASE_BREAKOUT_CONFIG.riskPerTradePct,
    maxRoundingRiskOvershoot: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxRoundingRiskOvershoot,
    maxEffectiveLeverage: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxEffectiveLeverage,
    initialStopAtrMult: DEFAULT_COINBASE_BREAKOUT_CONFIG.initialStopAtrMult,
    minStructuralStopPct: DEFAULT_COINBASE_BREAKOUT_CONFIG.minStructuralStopPct,
    maxProfitCapR: DEFAULT_COINBASE_BREAKOUT_CONFIG.maxProfitCapR,
    netBreakEvenTriggerR: DEFAULT_COINBASE_BREAKOUT_CONFIG.netBreakEvenTriggerR,
    trailActivationR: DEFAULT_COINBASE_BREAKOUT_CONFIG.trailActivationR,
    trailAtrMult: DEFAULT_COINBASE_BREAKOUT_CONFIG.trailAtrMult,
    enablePartialTp: DEFAULT_COINBASE_BREAKOUT_CONFIG.enablePartialTp,
    partialTpTriggerR: DEFAULT_COINBASE_BREAKOUT_CONFIG.partialTpTriggerR,
    partialTpFraction: DEFAULT_COINBASE_BREAKOUT_CONFIG.partialTpFraction,
    cooldownBarsAfterSl: DEFAULT_COINBASE_BREAKOUT_CONFIG.cooldownBarsAfterSl,
    preferMakerPostOnly: DEFAULT_COINBASE_BREAKOUT_CONFIG.preferMakerPostOnly,
    makerTimeoutSec: DEFAULT_COINBASE_BREAKOUT_CONFIG.makerTimeoutSec,
  },
  s2: {
    allowShort: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.allowShort,
    maxLayers: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.maxLayers,
    layer1StdMult: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.layer1StdMult,
    layer2StdMult: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.layer2StdMult,
    rsiLongTriggerMax: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.rsiLongTriggerMax,
    rsiShortTriggerMin: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.rsiShortTriggerMin,
    maxTotalRiskPct: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.maxTotalRiskPct,
    layer1RiskShare: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.layer1RiskShare,
    maxEffectiveLeverage: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.maxEffectiveLeverage,
    minEffectiveRr: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.minEffectiveRr,
    hardStopMode: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.hardStopMode,
    hardStopAtrMult: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.hardStopAtrMult,
    hardStopStdMult: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.hardStopStdMult,
    minHardStopPct: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.minHardStopPct,
    maxSignalBarAtrMult: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.maxSignalBarAtrMult,
    maxSpreadBps: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.maxSpreadBps,
    timeStopBars15m: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.timeStopBars15m,
    adverseRegimePolicy: DEFAULT_COINBASE_RANGE_MAKER_CONFIG.adverseRegimePolicy,
  },
  simulation: {
    inSampleFraction: DEFAULT_COINBASE_BACKTEST_CONFIG.inSampleFraction,
    marketSlippageBps: DEFAULT_COINBASE_BACKTEST_CONFIG.marketSlippageBps,
    stopSlippageBps: DEFAULT_COINBASE_BACKTEST_CONFIG.stopSlippageBps,
    simulatedBookSpreadBps: DEFAULT_COINBASE_BACKTEST_CONFIG.simulatedBookSpreadBps,
    makerQueuePenetrationTicks: DEFAULT_COINBASE_BACKTEST_CONFIG.makerQueuePenetrationTicks,
    makerAdverseSelectionBps: DEFAULT_COINBASE_BACKTEST_CONFIG.makerAdverseSelectionBps,
    assumedHourlyFundingRate: DEFAULT_COINBASE_BACKTEST_CONFIG.assumedHourlyFundingRate,
    minOosTrades: DEFAULT_BACKTEST_VALIDATION_THRESHOLDS.minOosTrades,
    minProfitFactor: DEFAULT_BACKTEST_VALIDATION_THRESHOLDS.minProfitFactor,
    minExpectancyR: DEFAULT_BACKTEST_VALIDATION_THRESHOLDS.minExpectancyR,
    maxDrawdownPct: DEFAULT_BACKTEST_VALIDATION_THRESHOLDS.maxDrawdownPct,
  },
  quantOverlays: { ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG },
};

export function cloneCoinbaseStrategyRules(
  rules: CoinbaseStrategyRulesConfig
): CoinbaseStrategyRulesConfig {
  return {
    presetId: rules.presetId,
    sessionFilter: { ...rules.sessionFilter },
    regime: { ...rules.regime },
    s1: { ...rules.s1 },
    s2: { ...rules.s2 },
    simulation: { ...rules.simulation },
    quantOverlays: {
      ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
      ...(rules.quantOverlays || {}),
    },
  };
}

export const COINBASE_RULE_PRESETS: ReadonlyArray<CoinbaseRulePresetSummary> = [
  {
    id: "institutional_default",
    name: "Institucional (Default)",
    tagline: "Filtros estrictos Lun–Vie 07–22 UTC · Muy selectivo (~10–20 trades/180d).",
    rules: cloneCoinbaseStrategyRules(DEFAULT_COINBASE_STRATEGY_RULES),
  },
  {
    id: "pro_profitable",
    name: "Rentable 24/7 Pro (Validado OOS)",
    tagline: "Calibrado Walk-Forward 90d/120d/180d (+13.1% · PF 2.11 · Max DD 2.45% · 24/7 sin bloqueos).",
    rules: {
      presetId: "pro_profitable",
      sessionFilter: {
        enabled: false,
        blockWeekendsUtc: false,
        activeUtcStartHour: 0,
        activeUtcEndHour: 24,
      },
      regime: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.regime,
        confirmBars: 1,
        trendMinAdx1h: 25,
        trendMin4hSlopePct: 0.08,
      },
      s1: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.s1,
        donchianPeriod: 18,
        compressionLookbackBars: 12,
        maxPriorBbWidthPercentile: 64,
        minRelativeVolume: 1.45,
        minBodyToRangeRatio: 0.42,
        maxAdverseWickRatio: 0.36,
        maxSpreadBps: 15,
        riskPerTradePct: 0.0125,
        maxRoundingRiskOvershoot: 1.5,
        maxEffectiveLeverage: 2.0,
        maxProfitCapR: 2.6,
        netBreakEvenTriggerR: 1.25,
        trailActivationR: 1.55,
        trailAtrMult: 2.2,
        enablePartialTp: false,
        partialTpTriggerR: 1.5,
        partialTpFraction: 0.4,
        cooldownBarsAfterSl: 6,
        preferMakerPostOnly: true,
        makerTimeoutSec: 180,
      },
      s2: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.s2,
        allowShort: false,
        maxLayers: 1,
        layer1StdMult: 2.0,
        maxSpreadBps: 15,
        maxTotalRiskPct: 0.005,
        maxEffectiveLeverage: 1.2,
        minEffectiveRr: 0.65,
        adverseRegimePolicy: "flatten_all",
      },
      simulation: { ...DEFAULT_COINBASE_STRATEGY_RULES.simulation },
      quantOverlays: { ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG },
    },
  },
  {
    id: "balanced_active",
    name: "Balanceado (+Operativo)",
    tagline: "Opera 24/7 con filtros relajados y S2 Long/Short · ~40–90 trades/180d.",
    rules: {
      presetId: "balanced_active",
      sessionFilter: {
        enabled: false,
        blockWeekendsUtc: false,
        activeUtcStartHour: 0,
        activeUtcEndHour: 24,
      },
      regime: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.regime,
        trendMinAdx1h: 18,
        trendMin4hSlopePct: 0.08,
        rangeMaxAdx1h: 24,
        rangeMaxAdx15m: 34,
        rangeMaxAbsSlope4hPct: 0.4,
        rangeMaxAbsSlopeSlow4hPct: 0.35,
        rangeMaxAbsMacroSlope1hPct: 0.35,
        rangeMaxAbsMacroDist1hPct: 5.0,
        rangeMaxAtrPct1h: 1.75,
        rangeMaxBbWidthPctile: 78,
        rangeMaxVolBurst: 1.45,
        confirmBars: 1,
      },
      s1: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.s1,
        donchianPeriod: 16,
        compressionLookbackBars: 10,
        maxPriorBbWidthPercentile: 74,
        breakoutMinBufferAtr: 0.02,
        minRelativeVolume: 1.2,
        minBodyToRangeRatio: 0.32,
        maxAdverseWickRatio: 0.45,
        maxBreakoutBarAtrMult: 2.5,
        maxExtensionFromEmaAtr: 3.4,
        maxSpreadBps: 12,
        riskPerTradePct: 0.0125,
        maxRoundingRiskOvershoot: 1.75,
        cooldownBarsAfterSl: 4,
      },
      s2: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.s2,
        allowShort: true,
        maxLayers: 2,
        layer1StdMult: 1.7,
        layer2StdMult: 2.3,
        rsiLongTriggerMax: 46,
        rsiShortTriggerMin: 54,
        maxTotalRiskPct: 0.012,
        minEffectiveRr: 0.35,
        maxSignalBarAtrMult: 2.6,
        timeStopBars15m: 20,
      },
      simulation: { ...DEFAULT_COINBASE_STRATEGY_RULES.simulation },
      quantOverlays: { ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG },
    },
  },
  {
    id: "active_24x7",
    name: "Activo 24/7 (Alta Frecuencia)",
    tagline: "Donchian rápido + Rango amplio + 24/7 sin bloqueos · Máximo volumen de señales.",
    rules: {
      presetId: "active_24x7",
      sessionFilter: {
        enabled: false,
        blockWeekendsUtc: false,
        activeUtcStartHour: 0,
        activeUtcEndHour: 24,
      },
      regime: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.regime,
        trendMinAdx1h: 14,
        trendMin4hSlopePct: 0.04,
        rangeMaxAdx1h: 28,
        rangeMaxAdx15m: 40,
        rangeMaxAbsSlope4hPct: 0.65,
        rangeMaxAbsSlopeSlow4hPct: 0.55,
        rangeMaxAbsMacroSlope1hPct: 0.55,
        rangeMaxAbsMacroDist1hPct: 8.0,
        rangeMaxAtrPct1h: 2.4,
        rangeMaxBbWidthPctile: 88,
        rangeMaxVolBurst: 1.65,
        volShockBurstRatio: 2.2,
        volShockAtrPct1h: 4.0,
        confirmBars: 1,
      },
      s1: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.s1,
        donchianPeriod: 12,
        compressionLookbackBars: 14,
        maxPriorBbWidthPercentile: 88,
        breakoutMinBufferAtr: 0.0,
        minRelativeVolume: 1.0,
        minBodyToRangeRatio: 0.24,
        maxAdverseWickRatio: 0.55,
        maxBreakoutBarAtrMult: 3.2,
        maxExtensionFromEmaAtr: 4.2,
        maxSpreadBps: 15,
        riskPerTradePct: 0.015,
        maxRoundingRiskOvershoot: 2.2,
        cooldownBarsAfterSl: 2,
      },
      s2: {
        ...DEFAULT_COINBASE_STRATEGY_RULES.s2,
        allowShort: true,
        maxLayers: 2,
        layer1StdMult: 1.45,
        layer2StdMult: 2.0,
        rsiLongTriggerMax: 50,
        rsiShortTriggerMin: 50,
        maxTotalRiskPct: 0.015,
        minEffectiveRr: 0.25,
        maxSignalBarAtrMult: 3.0,
        timeStopBars15m: 24,
      },
      simulation: { ...DEFAULT_COINBASE_STRATEGY_RULES.simulation },
      quantOverlays: { ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG },
    },
  },
];

function clampNum(raw: unknown, fallback: number, min: number, max: number, decimals = 6): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  const factor = Math.pow(10, decimals);
  return Math.round(clamped * factor) / factor;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  return fallback;
}

export function getPresetRulesById(id: string): CoinbaseStrategyRulesConfig | null {
  const found = COINBASE_RULE_PRESETS.find((p) => p.id === id);
  return found ? cloneCoinbaseStrategyRules(found.rules) : null;
}

export function sanitizeCoinbaseStrategyRules(
  raw: unknown,
  base: CoinbaseStrategyRulesConfig = DEFAULT_COINBASE_STRATEGY_RULES
): CoinbaseStrategyRulesConfig {
  const src = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const b = cloneCoinbaseStrategyRules(base);

  const sf = src.sessionFilter && typeof src.sessionFilter === "object" ? src.sessionFilter : {};
  const rg = src.regime && typeof src.regime === "object" ? src.regime : {};
  const s1 = src.s1 && typeof src.s1 === "object" ? src.s1 : {};
  const s2 = src.s2 && typeof src.s2 === "object" ? src.s2 : {};
  const sim = src.simulation && typeof src.simulation === "object" ? src.simulation : {};
  const qo = src.quantOverlays && typeof src.quantOverlays === "object" ? src.quantOverlays : {};
  const baseQo: CoinbaseQuantOverlaysConfig = {
    ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
    ...(b.quantOverlays || {}),
  };

  const presetCandidate = String(src.presetId || b.presetId);
  const presetId: CoinbaseRulePresetId =
    presetCandidate === "institutional_default" ||
    presetCandidate === "pro_profitable" ||
    presetCandidate === "balanced_active" ||
    presetCandidate === "active_24x7" ||
    presetCandidate === "custom"
      ? presetCandidate
      : "custom";

  const layer1StdMult = clampNum(s2.layer1StdMult, b.s2.layer1StdMult, 0.8, 3.5, 2);
  const layer2StdMult = Math.max(
    layer1StdMult + 0.1,
    clampNum(s2.layer2StdMult, b.s2.layer2StdMult, 1.0, 4.5, 2)
  );
  const hardStopStdMult = Math.max(
    layer2StdMult + 0.1,
    clampNum(s2.hardStopStdMult, b.s2.hardStopStdMult, 1.5, 5.5, 2)
  );

  const hardStopMode: "atr_primary" | "closer_of_sigma_atr" =
    s2.hardStopMode === "closer_of_sigma_atr"
      ? "closer_of_sigma_atr"
      : s2.hardStopMode === "atr_primary"
      ? "atr_primary"
      : b.s2.hardStopMode;

  const adverseRegimePolicy: "flatten_or_be" | "flatten_all" =
    s2.adverseRegimePolicy === "flatten_all"
      ? "flatten_all"
      : s2.adverseRegimePolicy === "flatten_or_be"
      ? "flatten_or_be"
      : b.s2.adverseRegimePolicy;

  const maxLayersRaw = clampInt(s2.maxLayers, b.s2.maxLayers, 1, 2);
  const maxLayers: 1 | 2 = maxLayersRaw === 2 ? 2 : 1;

  return {
    presetId,
    sessionFilter: {
      enabled: clampBool(sf.enabled, b.sessionFilter.enabled),
      blockWeekendsUtc: clampBool(sf.blockWeekendsUtc, b.sessionFilter.blockWeekendsUtc),
      activeUtcStartHour: clampInt(sf.activeUtcStartHour, b.sessionFilter.activeUtcStartHour, 0, 23),
      activeUtcEndHour: clampInt(sf.activeUtcEndHour, b.sessionFilter.activeUtcEndHour, 1, 24),
    },
    regime: {
      trendMinAdx1h: clampNum(rg.trendMinAdx1h, b.regime.trendMinAdx1h, 5, 50, 1),
      trendMin4hSlopePct: clampNum(rg.trendMin4hSlopePct, b.regime.trendMin4hSlopePct, 0, 2.0, 3),
      rangeMaxAdx1h: clampNum(rg.rangeMaxAdx1h, b.regime.rangeMaxAdx1h, 10, 60, 1),
      rangeMaxAdx15m: clampNum(rg.rangeMaxAdx15m, b.regime.rangeMaxAdx15m, 10, 70, 1),
      rangeMaxAbsSlope4hPct: clampNum(rg.rangeMaxAbsSlope4hPct, b.regime.rangeMaxAbsSlope4hPct, 0.05, 3.0, 3),
      rangeMaxAbsSlopeSlow4hPct: clampNum(
        rg.rangeMaxAbsSlopeSlow4hPct,
        b.regime.rangeMaxAbsSlopeSlow4hPct,
        0.05,
        3.0,
        3
      ),
      rangeMaxAbsMacroSlope1hPct: clampNum(
        rg.rangeMaxAbsMacroSlope1hPct,
        b.regime.rangeMaxAbsMacroSlope1hPct,
        0.05,
        3.0,
        3
      ),
      rangeMaxAbsMacroDist1hPct: clampNum(
        rg.rangeMaxAbsMacroDist1hPct,
        b.regime.rangeMaxAbsMacroDist1hPct,
        0.5,
        20.0,
        2
      ),
      rangeMaxAtrPct1h: clampNum(rg.rangeMaxAtrPct1h, b.regime.rangeMaxAtrPct1h, 0.3, 6.0, 2),
      rangeMaxBbWidthPctile: clampNum(rg.rangeMaxBbWidthPctile, b.regime.rangeMaxBbWidthPctile, 20, 100, 1),
      rangeMaxVolBurst: clampNum(rg.rangeMaxVolBurst, b.regime.rangeMaxVolBurst, 0.8, 3.0, 2),
      volShockBurstRatio: clampNum(rg.volShockBurstRatio, b.regime.volShockBurstRatio, 1.2, 5.0, 2),
      volShockAtrPct1h: clampNum(rg.volShockAtrPct1h, b.regime.volShockAtrPct1h, 1.0, 12.0, 2),
      confirmBars: clampInt(rg.confirmBars, b.regime.confirmBars, 1, 6),
      volShockImmediateEntry: clampBool(rg.volShockImmediateEntry, b.regime.volShockImmediateEntry),
    },
    s1: {
      donchianPeriod: clampInt(s1.donchianPeriod, b.s1.donchianPeriod, 5, 60),
      compressionLookbackBars: clampInt(s1.compressionLookbackBars, b.s1.compressionLookbackBars, 2, 30),
      maxPriorBbWidthPercentile: clampNum(
        s1.maxPriorBbWidthPercentile,
        b.s1.maxPriorBbWidthPercentile,
        15,
        100,
        1
      ),
      breakoutMinBufferAtr: clampNum(s1.breakoutMinBufferAtr, b.s1.breakoutMinBufferAtr, 0, 0.5, 3),
      minRelativeVolume: clampNum(s1.minRelativeVolume, b.s1.minRelativeVolume, 0.5, 4.0, 2),
      minBodyToRangeRatio: clampNum(s1.minBodyToRangeRatio, b.s1.minBodyToRangeRatio, 0.05, 0.9, 2),
      maxAdverseWickRatio: clampNum(s1.maxAdverseWickRatio, b.s1.maxAdverseWickRatio, 0.1, 0.9, 2),
      maxBreakoutBarAtrMult: clampNum(s1.maxBreakoutBarAtrMult, b.s1.maxBreakoutBarAtrMult, 0.8, 6.0, 2),
      maxExtensionFromEmaAtr: clampNum(s1.maxExtensionFromEmaAtr, b.s1.maxExtensionFromEmaAtr, 1.0, 8.0, 2),
      maxSpreadBps: clampNum(s1.maxSpreadBps, b.s1.maxSpreadBps, 1.0, 50.0, 1),
      riskPerTradePct: clampNum(s1.riskPerTradePct, b.s1.riskPerTradePct, 0.002, 0.05, 4),
      maxRoundingRiskOvershoot: clampNum(
        s1.maxRoundingRiskOvershoot,
        b.s1.maxRoundingRiskOvershoot,
        1.0,
        4.0,
        2
      ),
      maxEffectiveLeverage: clampNum(s1.maxEffectiveLeverage, b.s1.maxEffectiveLeverage, 0.5, 5.0, 2),
      initialStopAtrMult: clampNum(s1.initialStopAtrMult, b.s1.initialStopAtrMult, 0.5, 4.5, 2),
      minStructuralStopPct: clampNum(s1.minStructuralStopPct, b.s1.minStructuralStopPct, 0.001, 0.03, 4),
      maxProfitCapR: clampNum(s1.maxProfitCapR, b.s1.maxProfitCapR, 0, 10.0, 2),
      netBreakEvenTriggerR: clampNum(s1.netBreakEvenTriggerR, b.s1.netBreakEvenTriggerR, 0.3, 5.0, 2),
      trailActivationR: Math.max(
        clampNum(s1.netBreakEvenTriggerR, b.s1.netBreakEvenTriggerR, 0.3, 5.0, 2),
        clampNum(s1.trailActivationR, b.s1.trailActivationR, 0.5, 6.0, 2)
      ),
      trailAtrMult: clampNum(s1.trailAtrMult, b.s1.trailAtrMult, 0.5, 5.0, 2),
      enablePartialTp: clampBool(s1.enablePartialTp, b.s1.enablePartialTp),
      partialTpTriggerR: clampNum(s1.partialTpTriggerR, b.s1.partialTpTriggerR, 0.5, 4.0, 2),
      partialTpFraction: clampNum(s1.partialTpFraction, b.s1.partialTpFraction, 0.1, 0.8, 2),
      cooldownBarsAfterSl: clampInt(s1.cooldownBarsAfterSl, b.s1.cooldownBarsAfterSl, 0, 48),
      preferMakerPostOnly: clampBool(s1.preferMakerPostOnly, b.s1.preferMakerPostOnly),
      makerTimeoutSec: clampInt(s1.makerTimeoutSec, b.s1.makerTimeoutSec, 30, 900),
    },
    s2: {
      allowShort: clampBool(s2.allowShort, b.s2.allowShort),
      maxLayers,
      layer1StdMult,
      layer2StdMult,
      rsiLongTriggerMax: clampNum(s2.rsiLongTriggerMax, b.s2.rsiLongTriggerMax, 15, 70, 1),
      rsiShortTriggerMin: clampNum(s2.rsiShortTriggerMin, b.s2.rsiShortTriggerMin, 30, 85, 1),
      maxTotalRiskPct: clampNum(s2.maxTotalRiskPct, b.s2.maxTotalRiskPct, 0.002, 0.05, 4),
      layer1RiskShare: clampNum(s2.layer1RiskShare, b.s2.layer1RiskShare, 0.2, 0.8, 2),
      maxEffectiveLeverage: clampNum(s2.maxEffectiveLeverage, b.s2.maxEffectiveLeverage, 0.5, 4.0, 2),
      minEffectiveRr: clampNum(s2.minEffectiveRr, b.s2.minEffectiveRr, 0.1, 3.0, 2),
      hardStopMode,
      hardStopAtrMult: clampNum(s2.hardStopAtrMult, b.s2.hardStopAtrMult, 0.8, 5.0, 2),
      hardStopStdMult,
      minHardStopPct: clampNum(s2.minHardStopPct, b.s2.minHardStopPct, 0.001, 0.03, 4),
      maxSignalBarAtrMult: clampNum(s2.maxSignalBarAtrMult, b.s2.maxSignalBarAtrMult, 1.0, 6.0, 2),
      maxSpreadBps: clampNum(s2.maxSpreadBps, b.s2.maxSpreadBps, 1.0, 50.0, 1),
      timeStopBars15m: clampInt(s2.timeStopBars15m, b.s2.timeStopBars15m, 2, 96),
      adverseRegimePolicy,
    },
    simulation: {
      inSampleFraction: clampNum(sim.inSampleFraction, b.simulation.inSampleFraction, 0.5, 0.85, 2),
      marketSlippageBps: clampNum(sim.marketSlippageBps, b.simulation.marketSlippageBps, 0, 30, 1),
      stopSlippageBps: clampNum(sim.stopSlippageBps, b.simulation.stopSlippageBps, 0, 50, 1),
      simulatedBookSpreadBps: clampNum(sim.simulatedBookSpreadBps, b.simulation.simulatedBookSpreadBps, 0.5, 30, 1),
      makerQueuePenetrationTicks: clampInt(
        sim.makerQueuePenetrationTicks,
        b.simulation.makerQueuePenetrationTicks,
        0,
        5
      ),
      makerAdverseSelectionBps: clampNum(
        sim.makerAdverseSelectionBps,
        b.simulation.makerAdverseSelectionBps,
        0,
        20,
        1
      ),
      assumedHourlyFundingRate: clampNum(
        sim.assumedHourlyFundingRate,
        b.simulation.assumedHourlyFundingRate,
        -0.0005,
        0.0005,
        6
      ),
      minOosTrades: clampInt(sim.minOosTrades, b.simulation.minOosTrades, 5, 200),
      minProfitFactor: clampNum(sim.minProfitFactor, b.simulation.minProfitFactor, 1.0, 4.0, 2),
      minExpectancyR: clampNum(sim.minExpectancyR, b.simulation.minExpectancyR, 0, 2.0, 3),
      maxDrawdownPct: clampNum(sim.maxDrawdownPct, b.simulation.maxDrawdownPct, 2, 50, 1),
    },
    quantOverlays: {
      volTargetEnabled: clampBool(qo.volTargetEnabled, baseQo.volTargetEnabled),
      targetAnnualVolPct: clampNum(qo.targetAnnualVolPct, baseQo.targetAnnualVolPct, 15, 150, 1),
      ewmaLambda: clampNum(qo.ewmaLambda, baseQo.ewmaLambda, 0.8, 0.99, 3),
      volMinScale: clampNum(qo.volMinScale, baseQo.volMinScale, 0.2, 1.0, 2),
      fundingGuardEnabled: clampBool(qo.fundingGuardEnabled, baseQo.fundingGuardEnabled),
      fundingThrottleHourlyRate: clampNum(
        qo.fundingThrottleHourlyRate,
        baseQo.fundingThrottleHourlyRate,
        0.00002,
        0.001,
        6
      ),
      fundingBlockHourlyRate: Math.max(
        clampNum(qo.fundingThrottleHourlyRate, baseQo.fundingThrottleHourlyRate, 0.00002, 0.001, 6),
        clampNum(qo.fundingBlockHourlyRate, baseQo.fundingBlockHourlyRate, 0.00005, 0.002, 6)
      ),
      fundingMaxSkewTicks: clampInt(qo.fundingMaxSkewTicks, baseQo.fundingMaxSkewTicks, 0, 5),
      drawdownThrottleEnabled: clampBool(qo.drawdownThrottleEnabled, baseQo.drawdownThrottleEnabled),
      drawdownSoftTriggerFraction: clampNum(
        qo.drawdownSoftTriggerFraction,
        baseQo.drawdownSoftTriggerFraction,
        0.2,
        0.9,
        2
      ),
      drawdownThrottleScale: clampNum(qo.drawdownThrottleScale, baseQo.drawdownThrottleScale, 0.2, 0.9, 2),
    },
  };
}

export function buildStrategyConfigsFromRules(rules: CoinbaseStrategyRulesConfig): {
  sessionFilter: Partial<CryptoSessionFilterConfig>;
  regimeConfig: Partial<CryptoRegimeConfig>;
  s1Config: Partial<CoinbaseBreakoutConfig>;
  s2Config: Partial<CoinbaseRangeMakerConfig>;
  quantOverlays: CoinbaseQuantOverlaysConfig;
  validationThresholds: Partial<BacktestValidationThresholds>;
  backtestOverrides: Partial<CoinbaseBacktestConfig>;
} {
  const r = sanitizeCoinbaseStrategyRules(rules);
  const sessionFilter: Partial<CryptoSessionFilterConfig> = { ...r.sessionFilter };
  const regimeConfig: Partial<CryptoRegimeConfig> = { ...r.regime };
  const s1Config: Partial<CoinbaseBreakoutConfig> = {
    ...r.s1,
    sessionFilter,
  };
  const s2Config: Partial<CoinbaseRangeMakerConfig> = {
    ...r.s2,
    sessionFilter,
  };
  const validationThresholds: Partial<BacktestValidationThresholds> = {
    minOosTrades: r.simulation.minOosTrades,
    minProfitFactor: r.simulation.minProfitFactor,
    minExpectancyR: r.simulation.minExpectancyR,
    maxDrawdownPct: r.simulation.maxDrawdownPct,
  };
  const backtestOverrides: Partial<CoinbaseBacktestConfig> = {
    inSampleFraction: r.simulation.inSampleFraction,
    marketSlippageBps: r.simulation.marketSlippageBps,
    stopSlippageBps: r.simulation.stopSlippageBps,
    simulatedBookSpreadBps: r.simulation.simulatedBookSpreadBps,
    makerQueuePenetrationTicks: r.simulation.makerQueuePenetrationTicks,
    makerAdverseSelectionBps: r.simulation.makerAdverseSelectionBps,
    assumedHourlyFundingRate: r.simulation.assumedHourlyFundingRate,
    sessionFilter,
    regimeConfig,
    s1Config,
    s2Config,
    validationThresholds,
  };
  const quantOverlays: CoinbaseQuantOverlaysConfig = {
    ...DEFAULT_COINBASE_QUANT_OVERLAYS_CONFIG,
    ...(r.quantOverlays || {}),
  };
  return {
    sessionFilter,
    regimeConfig,
    s1Config,
    s2Config,
    quantOverlays,
    validationThresholds,
    backtestOverrides,
  };
}

export const COINBASE_EXPORT_SCHEMA = "coinbase-quant-config-v1" as const;

export interface CoinbaseExportPortfolioAllocation {
  s1Pct: number;
  s2Pct: number;
  s3Pct: number;
  dailyLossLimitPct?: number;
  weeklyLossLimitPct?: number;
  maxDirectionalExposurePct?: number;
  maxCryptoLeverage?: number;
  maxMarginUtilizationPct?: number;
}

export interface CoinbaseExportSystemToggles {
  s1_enabled: boolean;
  s1_btc_enabled?: boolean;
  s1_eth_enabled?: boolean;
  s1_sol_enabled?: boolean;
  s2_enabled: boolean;
  s2_allow_short: boolean;
  spot_post_only_enabled?: boolean;
  max_order_notional_usd?: number;
}

export interface CoinbaseExportBundle {
  schema: typeof COINBASE_EXPORT_SCHEMA;
  exportedAtIso: string;
  name?: string;
  note?: string;
  strategy_rules: CoinbaseStrategyRulesConfig;
  portfolio_allocation?: CoinbaseExportPortfolioAllocation;
  system_toggles?: CoinbaseExportSystemToggles;
}

export interface CoinbaseImportValidationResult {
  ok: boolean;
  error?: string;
  bundle?: {
    name?: string;
    note?: string;
    strategy_rules: CoinbaseStrategyRulesConfig;
    portfolio_allocation?: CoinbaseExportPortfolioAllocation;
    system_toggles?: CoinbaseExportSystemToggles;
  };
}

const SECRET_OR_FORBIDDEN_CONFIG_KEYS = new Set([
  "cdp_key_name",
  "cdp_private_key_pem",
  "cdp_permissions_verified",
  "cdp_can_transfer_blocked",
  "keyName",
  "privateKeyPem",
  "apiKey",
  "apiSecret",
  "__proto__",
  "constructor",
  "prototype",
]);

function stripDangerousAndSecretKeys(val: unknown, depth = 0): unknown {
  if (!val || typeof val !== "object" || depth > 8) return val;
  if (Array.isArray(val)) return val.map((item) => stripDangerousAndSecretKeys(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(val as Record<string, unknown>)) {
    if (SECRET_OR_FORBIDDEN_CONFIG_KEYS.has(k)) continue;
    out[k] = stripDangerousAndSecretKeys((val as Record<string, unknown>)[k], depth + 1);
  }
  return out;
}

export function buildCoinbaseConfigExportPayload(params: {
  rules: CoinbaseStrategyRulesConfig;
  coinbaseConfig?: {
    s1_enabled?: boolean;
    s2_enabled?: boolean;
    s2_allow_short?: boolean;
    spot_post_only_enabled?: boolean;
    max_order_notional_usd?: number;
  };
  budget?: {
    s1Pct?: number;
    s2Pct?: number;
    s3Pct?: number;
    dailyLossLimitPct?: number;
    weeklyLossLimitPct?: number;
    maxDirectionalExposurePct?: number;
    maxCryptoLeverage?: number;
    maxMarginUtilizationPct?: number;
  };
  name?: string;
  note?: string;
}): CoinbaseExportBundle {
  const cleanRules = sanitizeCoinbaseStrategyRules(params.rules);
  const bundle: CoinbaseExportBundle = {
    schema: COINBASE_EXPORT_SCHEMA,
    exportedAtIso: new Date().toISOString(),
    ...(params.name ? { name: String(params.name).slice(0, 120) } : {}),
    ...(params.note ? { note: String(params.note).slice(0, 400) } : {}),
    strategy_rules: cleanRules,
  };

  if (params.budget) {
    const s1 = clampInt(params.budget.s1Pct, 45, 0, 100);
    const s2 = clampInt(params.budget.s2Pct, 30, 0, 100);
    const s3 = clampInt(params.budget.s3Pct, 25, 0, 100);
    if (s1 + s2 + s3 === 100) {
      bundle.portfolio_allocation = {
        s1Pct: s1,
        s2Pct: s2,
        s3Pct: s3,
        dailyLossLimitPct: clampNum(params.budget.dailyLossLimitPct, 3, 0.5, 20, 2),
        weeklyLossLimitPct: clampNum(params.budget.weeklyLossLimitPct, 7, 1, 35, 2),
        maxDirectionalExposurePct: clampNum(params.budget.maxDirectionalExposurePct, 65, 15, 100, 1),
        maxCryptoLeverage: clampNum(params.budget.maxCryptoLeverage, 2.0, 1, 5, 2),
        maxMarginUtilizationPct: clampNum(params.budget.maxMarginUtilizationPct, 80, 20, 95, 1),
      };
    }
  }

  if (params.coinbaseConfig) {
    bundle.system_toggles = {
      s1_enabled: params.coinbaseConfig.s1_enabled !== false,
      s2_enabled: params.coinbaseConfig.s2_enabled !== false,
      s2_allow_short: Boolean(params.coinbaseConfig.s2_allow_short),
      spot_post_only_enabled: Boolean(params.coinbaseConfig.spot_post_only_enabled),
      max_order_notional_usd: clampNum(params.coinbaseConfig.max_order_notional_usd, 3500, 50, 100_000, 0),
    };
  }

  return bundle;
}

export function parseCoinbaseConfigImportPayload(
  rawInput: unknown,
  fallbackRules: CoinbaseStrategyRulesConfig = DEFAULT_COINBASE_STRATEGY_RULES
): CoinbaseImportValidationResult {
  let parsedObj: any = rawInput;
  if (typeof rawInput === "string") {
    if (rawInput.length > 120_000) {
      return { ok: false, error: "El archivo JSON excede el límite permitido (120 KB)." };
    }
    try {
      parsedObj = JSON.parse(rawInput);
    } catch {
      return { ok: false, error: "JSON malformado o inválido." };
    }
  }

  if (!parsedObj || typeof parsedObj !== "object" || Array.isArray(parsedObj)) {
    return { ok: false, error: "El payload importado debe ser un objeto JSON válido." };
  }

  const serializedLen = JSON.stringify(parsedObj).length;
  if (serializedLen > 120_000) {
    return { ok: false, error: "El objeto JSON excede el tamaño máximo de 120 KB." };
  }

  const cleanObj = stripDangerousAndSecretKeys(parsedObj) as Record<string, any>;

  if (cleanObj.schema !== undefined && cleanObj.schema !== COINBASE_EXPORT_SCHEMA) {
    return {
      ok: false,
      error: `Esquema no compatible (${String(cleanObj.schema)}). Se esperaba "${COINBASE_EXPORT_SCHEMA}".`,
    };
  }

  let rulesCandidate: unknown = null;
  if (cleanObj.strategy_rules && typeof cleanObj.strategy_rules === "object") {
    rulesCandidate = cleanObj.strategy_rules;
  } else if (cleanObj.rules && typeof cleanObj.rules === "object") {
    rulesCandidate = cleanObj.rules;
  } else if (cleanObj.s1 && cleanObj.s2 && typeof cleanObj.s1 === "object" && typeof cleanObj.s2 === "object") {
    rulesCandidate = cleanObj;
  }

  if (!rulesCandidate || typeof rulesCandidate !== "object") {
    return {
      ok: false,
      error: "No se encontró el bloque 'strategy_rules' (ni 's1'/'s2') en el archivo importado.",
    };
  }

  const presetCandidate = String((rulesCandidate as Record<string, any>).presetId || "");
  const baseForImport =
    (presetCandidate && getPresetRulesById(presetCandidate)) || fallbackRules;
  const sanitizedRules = sanitizeCoinbaseStrategyRules(rulesCandidate, baseForImport);

  let portfolioAllocation: CoinbaseExportPortfolioAllocation | undefined;
  if (cleanObj.portfolio_allocation && typeof cleanObj.portfolio_allocation === "object") {
    const pa = cleanObj.portfolio_allocation as Record<string, any>;
    const s1Pct = clampInt(pa.s1Pct, -1, 0, 100);
    const s2Pct = clampInt(pa.s2Pct, -1, 0, 100);
    const s3Pct = clampInt(pa.s3Pct, -1, 0, 100);
    if (s1Pct < 0 || s2Pct < 0 || s3Pct < 0 || s1Pct + s2Pct + s3Pct !== 100) {
      return {
        ok: false,
        error: "La asignación 'portfolio_allocation' (s1Pct + s2Pct + s3Pct) debe sumar exactamente 100%.",
      };
    }
    portfolioAllocation = {
      s1Pct,
      s2Pct,
      s3Pct,
      ...(pa.dailyLossLimitPct !== undefined
        ? { dailyLossLimitPct: clampNum(pa.dailyLossLimitPct, 3, 0.5, 20, 2) }
        : {}),
      ...(pa.weeklyLossLimitPct !== undefined
        ? { weeklyLossLimitPct: clampNum(pa.weeklyLossLimitPct, 7, 1, 35, 2) }
        : {}),
      ...(pa.maxDirectionalExposurePct !== undefined
        ? { maxDirectionalExposurePct: clampNum(pa.maxDirectionalExposurePct, 65, 15, 100, 1) }
        : {}),
      ...(pa.maxCryptoLeverage !== undefined
        ? { maxCryptoLeverage: clampNum(pa.maxCryptoLeverage, 2.0, 1, 5, 2) }
        : {}),
      ...(pa.maxMarginUtilizationPct !== undefined
        ? { maxMarginUtilizationPct: clampNum(pa.maxMarginUtilizationPct, 80, 20, 95, 1) }
        : {}),
    };
  }

  let systemToggles: CoinbaseExportSystemToggles | undefined;
  if (cleanObj.system_toggles && typeof cleanObj.system_toggles === "object") {
    const st = cleanObj.system_toggles as Record<string, any>;
    systemToggles = {
      s1_enabled: typeof st.s1_enabled === "boolean" ? st.s1_enabled : true,
      s2_enabled: typeof st.s2_enabled === "boolean" ? st.s2_enabled : true,
      s2_allow_short:
        typeof st.s2_allow_short === "boolean" ? st.s2_allow_short : sanitizedRules.s2.allowShort,
      ...(typeof st.spot_post_only_enabled === "boolean"
        ? { spot_post_only_enabled: st.spot_post_only_enabled }
        : {}),
      ...(st.max_order_notional_usd !== undefined
        ? { max_order_notional_usd: clampNum(st.max_order_notional_usd, 3500, 50, 100_000, 0) }
        : {}),
    };
    sanitizedRules.s2.allowShort = systemToggles.s2_allow_short;
  }

  return {
    ok: true,
    bundle: {
      ...(typeof cleanObj.name === "string" ? { name: cleanObj.name.slice(0, 120) } : {}),
      ...(typeof cleanObj.note === "string" ? { note: cleanObj.note.slice(0, 400) } : {}),
      strategy_rules: sanitizedRules,
      ...(portfolioAllocation ? { portfolio_allocation: portfolioAllocation } : {}),
      ...(systemToggles ? { system_toggles: systemToggles } : {}),
    },
  };
}
