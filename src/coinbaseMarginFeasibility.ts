import {
  computeCoinbaseOrderFeeUsd,
  DEFAULT_CFM_PRODUCT_SPECS,
  DEFAULT_COINBASE_FEE_MODEL,
  type CfmProductSpec,
  type CryptoAssetSymbol,
} from "./coinbaseBreakoutStrategy.js";
import type { CoinbaseStrategyRulesConfig } from "./coinbaseRulesConfig.js";

export type CfmFeasibilityAssetStatus = "OK_OVERNIGHT" | "SOLO_INTRADAY" | "INSUFICIENTE_MARGEN";
export type CfmOverallFeasibilityStatus = "OK" | "MARGIN_WARNING" | "BLOCKED_INSUFFICIENT_MARGIN";

export interface CfmContractFeasibilityRow {
  asset: CryptoAssetSymbol;
  productId: string;
  displayName: string;
  contractSize: number;
  priceUsd: number;
  notionalPerCtUsd: number;
  intradayMarginRatePct: number;
  overnightMarginRateLongPct: number;
  overnightMarginRateShortPct: number;
  intradayMarginPerCtUsd: number;
  overnightMarginLongPerCtUsd: number;
  overnightMarginShortPerCtUsd: number;
  maxContractsIntraday: number;
  maxContractsOvernightLong: number;
  maxContractsOvernightShort: number;
  fitsIntradayMargin: boolean;
  fitsOvernightLong: boolean;
  fitsOvernightShort: boolean;
  /** Estimated 1-contract risk at stop distance + round-trip fees (S1 taker / S2 maker). */
  estRoundTripFeeS1Usd: number;
  estRoundTripFeeS2Usd: number;
  assumedStopPctS1: number;
  assumedStopPctS2: number;
  est1CtStopRiskS1Usd: number;
  est1CtStopRiskS2Usd: number;
  s1RiskBudgetUsd: number;
  s1MaxAllowedRiskWithRoundingUsd: number;
  s2RiskBudgetUsd: number;
  s2MaxAllowedRiskWithRoundingUsd: number;
  fitsS1RiskRule: boolean;
  fitsS2RiskRule: boolean;
  /** Strategy & Supervisor leverage + directional shield parity checks for 1 minimum contract from flat. */
  fitsS1Leverage: boolean;
  fitsS2Leverage: boolean;
  fitsSupervisorLeverage: boolean;
  fitsMarginUtilization: boolean;
  fitsDirectionalShieldRaw: boolean;
  fitsDirectionalShield1CtFlat: boolean;
  /** Minimum capital required strictly by overnight margin (80% utilization buffer). */
  minCapitalMarginLongUsd: number;
  minCapitalMarginShortUsd: number;
  /** Minimum capital allocated to S1/S2 so 1 contract respects risk% × rounding overshoot. */
  minCapitalS1RiskUsd: number;
  minCapitalS2RiskUsd: number;
  /** Realistic minimum recommended capital to trade 1 contract safely in LIVE (max of margin, risk & leverage). */
  minRealisticLiveCapitalS1Usd: number;
  minRealisticLiveCapitalS2Usd: number;
  /** True only when 1 ct satisfies overnight margin, utilization, risk rule, leverage AND supervisor shield parity. */
  readyForLiveValidationS1: boolean;
  readyForLiveValidationS2: boolean;
  readyForLiveValidationAny: boolean;
  status: CfmFeasibilityAssetStatus;
  reasonEs: string;
}

export interface CfmReadyContractSummary {
  asset: CryptoAssetSymbol;
  productId: string;
  strategies: Array<"S1" | "S2">;
}

export interface CfmMarginFeasibilityReport {
  availableMarginUsd: number;
  marginSource: "cfm_margin" | "accounts_available" | "portfolio_spot" | "effective_balance" | "paper_capital" | "unavailable";
  s1CapitalBasisUsd: number;
  s2CapitalBasisUsd: number;
  s1RiskPct: number;
  s2RiskPct: number;
  s1MaxRoundingOvershoot: number;
  s2MaxRoundingOvershoot: number;
  maxMarginUtilizationPct: number;
  priceSource: "live_book" | "cached_book" | "mixed" | "reference";
  contracts: CfmContractFeasibilityRow[];
  assetsFittingIntraday: CryptoAssetSymbol[];
  assetsFittingOvernightLong: CryptoAssetSymbol[];
  assetsFittingOvernightShort: CryptoAssetSymbol[];
  assetsFittingS1Risk: CryptoAssetSymbol[];
  assetsFittingS2Risk: CryptoAssetSymbol[];
  readyForLiveContracts: CfmReadyContractSummary[];
  readyForLiveAssetsS1: CryptoAssetSymbol[];
  readyForLiveAssetsS2: CryptoAssetSymbol[];
  paperTradesCount: number;
  paperNetPnlUsd: number;
  paperPerformanceWarningEs: string | null;
  recommendedMinLiveCapitalLongOnlyUsd: number;
  recommendedMinLiveCapitalWithShortUsd: number;
  recommendedMinLiveCapitalS1Usd: number;
  recommendedMinLiveCapitalS2Usd: number;
  overallStatus: CfmOverallFeasibilityStatus;
  canOpenAnyLivePositionSafely: boolean;
  headlineEs: string;
  warningMessageEs: string | null;
}

export interface CdpPermissionsSummary {
  hasCredentials: boolean;
  maskedKeyName: string;
  canView: boolean | null;
  canTrade: boolean | null;
  canTransfer: boolean | null;
  canTransferBlocked: boolean;
  permissionsVerified: boolean;
  status: "OK" | "MISSING" | "BLOCKED_TRANSFER" | "MISSING_SCOPES" | "UNVERIFIED";
  statusLabelEs: string;
  detailEs: string;
}

export interface StrategyValidationSummary {
  system: "S1" | "S2";
  presetId: string;
  presetName: string;
  presetHasOosClaim: boolean;
  empiricalOosPassed: boolean;
  empiricalOosLabel: string;
  accountLiveValidated: boolean;
  paperDaysCompleted: number;
  minPaperDaysRequired: number;
  mode: "paper" | "live";
  badgeLabel: string;
  badgeTone: "emerald" | "sky" | "amber";
  presetTagEs: string;
  accountTagEs: string;
  explanationEs: string;
}

export const REFERENCE_CFM_PRICES_USD: Readonly<Record<CryptoAssetSymbol, number>> = {
  BTC: 90_000,
  ETH: 3_000,
  SOL: 150,
};

function round2(v: number): number {
  return Number((Number.isFinite(v) ? v : 0).toFixed(2));
}

/**
 * Pure feasibility analyzer comparing real CFM available margin and risk rules
 * (S1 risk% / S2 risk% with rounding overshoot <= 1.5x) against 1-contract CFM minimums.
 * Never attempts or simulates order dispatch.
 */
export function computeCfmMarginFeasibility(params: {
  availableMarginUsd: number | null;
  marginSource?: CfmMarginFeasibilityReport["marginSource"];
  s1CapitalUsd: number;
  s2CapitalUsd: number;
  rules: Pick<CoinbaseStrategyRulesConfig, "s1" | "s2">;
  prices: Partial<Record<CryptoAssetSymbol, number | null | undefined>>;
  products?: Partial<Record<CryptoAssetSymbol, CfmProductSpec>>;
  priceSource?: CfmMarginFeasibilityReport["priceSource"];
  maxMarginUtilizationPct?: number;
  totalCapitalUsd?: number;
  cryptoCapitalUsd?: number;
  maxCryptoLeverage?: number;
  maxDirectionalExposurePct?: number;
  betaWeights?: Partial<Record<CryptoAssetSymbol, number>>;
  assumedStopPctByAssetS1?: Partial<Record<CryptoAssetSymbol, number>>;
  assumedStopPctByAssetS2?: Partial<Record<CryptoAssetSymbol, number>>;
  s2MaxRoundingOvershoot?: number;
  paperTradesCount?: number;
  paperNetPnlUsd?: number;
}): CfmMarginFeasibilityReport {
  const avail =
    params.availableMarginUsd !== null &&
    params.availableMarginUsd !== undefined &&
    Number.isFinite(Number(params.availableMarginUsd))
      ? Math.max(0, Number(params.availableMarginUsd))
      : 0;

  const s1Cap = Math.max(0, Number(params.s1CapitalUsd) || 0);
  const s2Cap = Math.max(0, Number(params.s2CapitalUsd) || 0);
  const s1RiskPct = Math.max(0.001, Number(params.rules?.s1?.riskPerTradePct) || 0.0125);
  const s2RiskPct = Math.max(0.001, Number(params.rules?.s2?.maxTotalRiskPct) || 0.005);
  const s1Overshoot = Math.max(1.0, Number(params.rules?.s1?.maxRoundingRiskOvershoot) || 1.5);
  const s2Overshoot = Math.max(1.0, Number(params.s2MaxRoundingOvershoot) || 1.5);
  const s1MaxLev = Math.max(0.5, Number(params.rules?.s1?.maxEffectiveLeverage) || 2.0);
  const s2MaxLev = Math.max(0.5, Number(params.rules?.s2?.maxEffectiveLeverage) || 1.5);
  const maxMarginUtil = Math.min(0.95, Math.max(0.25, Number(params.maxMarginUtilizationPct) || 0.8));
  const totalCapForShield =
    params.totalCapitalUsd !== undefined && Number.isFinite(Number(params.totalCapitalUsd)) && Number(params.totalCapitalUsd) > 0
      ? Number(params.totalCapitalUsd)
      : avail;
  const cryptoCapForLev =
    params.cryptoCapitalUsd !== undefined && Number.isFinite(Number(params.cryptoCapitalUsd)) && Number(params.cryptoCapitalUsd) > 0
      ? Number(params.cryptoCapitalUsd)
      : s1Cap + s2Cap;
  const maxCryptoLev = Math.max(0.5, Number(params.maxCryptoLeverage) || 2.0);
  const maxDirPct = Math.min(1.0, Math.max(0.1, Number(params.maxDirectionalExposurePct) || 0.65));
  const defaultBetas: Record<CryptoAssetSymbol, number> = { BTC: 1.0, ETH: 1.2, SOL: 1.4 };

  const defaultStopPctS1 = Math.max(0.008, Number(params.rules?.s1?.minStructuralStopPct) || 0.0045);
  const defaultStopPctS2 = Math.max(0.006, Number(params.rules?.s2?.minHardStopPct) || 0.0055);

  const assets: CryptoAssetSymbol[] = ["BTC", "ETH", "SOL"];
  let usedRef = false;
  let usedLive = false;

  const contracts: CfmContractFeasibilityRow[] = assets.map((asset) => {
    const spec = params.products?.[asset] || DEFAULT_CFM_PRODUCT_SPECS[asset];
    const rawPx = Number(params.prices?.[asset] || 0);
    const hasLivePx = Number.isFinite(rawPx) && rawPx > 0;
    if (hasLivePx) usedLive = true;
    else usedRef = true;
    const priceUsd = hasLivePx ? rawPx : REFERENCE_CFM_PRICES_USD[asset];

    const notionalPerCtUsd = round2(priceUsd * spec.contractSize);
    const intradayMarginPerCtUsd = round2(notionalPerCtUsd * spec.intradayMarginRate);
    const overnightMarginLongPerCtUsd = round2(notionalPerCtUsd * spec.overnightMarginRateLong);
    const overnightMarginShortPerCtUsd = round2(notionalPerCtUsd * spec.overnightMarginRateShort);

    const maxContractsIntraday = intradayMarginPerCtUsd > 0 ? Math.floor(avail / intradayMarginPerCtUsd) : 0;
    const maxContractsOvernightLong =
      overnightMarginLongPerCtUsd > 0 ? Math.floor(avail / overnightMarginLongPerCtUsd) : 0;
    const maxContractsOvernightShort =
      overnightMarginShortPerCtUsd > 0 ? Math.floor(avail / overnightMarginShortPerCtUsd) : 0;

    const fitsIntradayMargin = maxContractsIntraday >= 1;
    const fitsOvernightLong = maxContractsOvernightLong >= 1;
    const fitsOvernightShort = maxContractsOvernightShort >= 1;

    // Conservative round-trip CFM fees (S1: taker entry/stop; S2: maker post_only entry + maker/taker exit)
    const feeEntryS1 = computeCoinbaseOrderFeeUsd(notionalPerCtUsd, 1, "taker", DEFAULT_COINBASE_FEE_MODEL, false);
    const feeExitS1 = computeCoinbaseOrderFeeUsd(notionalPerCtUsd, 1, "taker", DEFAULT_COINBASE_FEE_MODEL, false);
    const estRoundTripFeeS1Usd = round2(feeEntryS1 + feeExitS1);

    const feeEntryS2 = computeCoinbaseOrderFeeUsd(notionalPerCtUsd, 1, "maker", DEFAULT_COINBASE_FEE_MODEL, false);
    const feeExitS2 = computeCoinbaseOrderFeeUsd(notionalPerCtUsd, 1, "taker", DEFAULT_COINBASE_FEE_MODEL, false);
    const estRoundTripFeeS2Usd = round2(feeEntryS2 + feeExitS2);

    const assumedStopPctS1 = Math.max(
      0.002,
      Number(params.assumedStopPctByAssetS1?.[asset]) || defaultStopPctS1
    );
    const assumedStopPctS2 = Math.max(
      0.002,
      Number(params.assumedStopPctByAssetS2?.[asset]) || defaultStopPctS2
    );

    const est1CtStopRiskS1Usd = round2(notionalPerCtUsd * assumedStopPctS1 + estRoundTripFeeS1Usd);
    const est1CtStopRiskS2Usd = round2(notionalPerCtUsd * assumedStopPctS2 + estRoundTripFeeS2Usd);

    const s1RiskBudgetUsd = round2(s1Cap * s1RiskPct);
    const s1MaxAllowedRiskWithRoundingUsd = round2(s1RiskBudgetUsd * s1Overshoot);
    const s2RiskBudgetUsd = round2(s2Cap * s2RiskPct);
    const s2MaxAllowedRiskWithRoundingUsd = round2(s2RiskBudgetUsd * s2Overshoot);

    const fitsS1RiskRule =
      s1MaxAllowedRiskWithRoundingUsd > 0 && est1CtStopRiskS1Usd <= s1MaxAllowedRiskWithRoundingUsd + 0.001;
    const fitsS2RiskRule =
      s2MaxAllowedRiskWithRoundingUsd > 0 && est1CtStopRiskS2Usd <= s2MaxAllowedRiskWithRoundingUsd + 0.001;

    // Parity with sizeBreakoutPosition / evaluateRangeMakerQuotes AND PortfolioRiskSupervisor.canOpenCoinbaseEntry()
    const fitsS1Leverage = s1Cap > 0 && notionalPerCtUsd <= s1Cap * s1MaxLev + 0.01;
    const fitsS2Leverage = s2Cap > 0 && notionalPerCtUsd <= s2Cap * s2MaxLev + 0.01;
    const fitsSupervisorLeverage = cryptoCapForLev > 0 && notionalPerCtUsd <= cryptoCapForLev * maxCryptoLev + 0.01;
    const fitsMarginUtilization = avail > 0 && overnightMarginLongPerCtUsd / avail <= maxMarginUtil + 1e-6;
    const beta = Math.max(0.1, Number(params.betaWeights?.[asset] ?? defaultBetas[asset]));
    const maxDirectionalExposureUsd = totalCapForShield * maxDirPct;
    const fitsDirectionalShieldRaw =
      totalCapForShield > 0 && notionalPerCtUsd * beta <= maxDirectionalExposureUsd + 0.01;
    // Matches canOpenCoinbaseEntry() single-contract flat exception: 1 ct from curNet===0 passes shield
    // provided leverage & margin utilization limits are respected.
    const fitsDirectionalShield1CtFlat =
      fitsDirectionalShieldRaw || (fitsSupervisorLeverage && fitsMarginUtilization);

    const minCapitalMarginLongUsd = round2(overnightMarginLongPerCtUsd / maxMarginUtil);
    const minCapitalMarginShortUsd = round2(overnightMarginShortPerCtUsd / maxMarginUtil);
    const minCapitalS1RiskUsd = round2(est1CtStopRiskS1Usd / (s1RiskPct * s1Overshoot));
    const minCapitalS2RiskUsd = round2(est1CtStopRiskS2Usd / (s2RiskPct * s2Overshoot));
    const minCapitalS1LevUsd = round2(notionalPerCtUsd / s1MaxLev);
    const minCapitalS2LevUsd = round2(notionalPerCtUsd / s2MaxLev);

    const minRealisticLiveCapitalS1Usd = round2(
      Math.max(minCapitalMarginLongUsd, minCapitalS1RiskUsd, minCapitalS1LevUsd)
    );
    const minRealisticLiveCapitalS2Usd = round2(
      Math.max(minCapitalMarginLongUsd, minCapitalS2RiskUsd, minCapitalS2LevUsd)
    );

    const readyForLiveValidationS1 =
      fitsOvernightLong &&
      fitsMarginUtilization &&
      fitsS1RiskRule &&
      fitsS1Leverage &&
      fitsSupervisorLeverage &&
      fitsDirectionalShield1CtFlat;
    const readyForLiveValidationS2 =
      fitsOvernightLong &&
      fitsMarginUtilization &&
      fitsS2RiskRule &&
      fitsS2Leverage &&
      fitsSupervisorLeverage &&
      fitsDirectionalShield1CtFlat;
    const readyForLiveValidationAny = readyForLiveValidationS1 || readyForLiveValidationS2;

    let status: CfmFeasibilityAssetStatus = "INSUFICIENTE_MARGEN";
    let reasonEs = "";
    if (fitsOvernightLong) {
      status = "OK_OVERNIGHT";
      if (readyForLiveValidationAny) {
        const strats = [readyForLiveValidationS1 ? "S1" : null, readyForLiveValidationS2 ? "S2" : null].filter(Boolean).join("/");
        const shieldNote = !fitsDirectionalShieldRaw
          ? " (1 ct desde flat; escudo 65% aplica para exposición adicional)"
          : "";
        reasonEs = `LISTO PARA VALIDAR EN LIVE (${strats}): cubre margen overnight${fitsOvernightShort ? " Long/Short" : " Long"}, riesgo SL y tope de apalancamiento${shieldNote}.`;
      } else if (fitsS1RiskRule && (!fitsS1Leverage || !fitsSupervisorLeverage)) {
        reasonEs = `Cubre margen y riesgo SL S1, pero 1 ct ($${notionalPerCtUsd.toFixed(0)}) excede el tope de apalancamiento (${s1MaxLev.toFixed(1)}x S1 = $${(s1Cap * s1MaxLev).toFixed(0)} / ${maxCryptoLev.toFixed(1)}x cripto = $${(cryptoCapForLev * maxCryptoLev).toFixed(0)}).`;
      } else if (fitsS1RiskRule && !fitsMarginUtilization) {
        reasonEs = `Cubre margen overnight, pero 1 ct excede utilización máx de margen (${(maxMarginUtil * 100).toFixed(0)}%).`;
      } else {
        reasonEs = fitsOvernightShort
          ? "Cubre margen overnight Long/Short para 1 ct, pero 1 ct excede el tope de riesgo SL (S1/S2)."
          : `Cubre margen overnight Long (Short requiere $${overnightMarginShortPerCtUsd.toFixed(2)}), pero 1 ct excede el tope de riesgo SL (S1/S2).`;
      }
    } else if (fitsIntradayMargin) {
      status = "SOLO_INTRADAY";
      reasonEs =
        "Alcanza margen intraday ($" +
        intradayMarginPerCtUsd.toFixed(2) +
        "), pero no cubre overnight Long ($" +
        overnightMarginLongPerCtUsd.toFixed(2) +
        "). Riesgo de liquidación al cierre 4pm ET.";
    } else {
      status = "INSUFICIENTE_MARGEN";
      reasonEs =
        "Faltan $" +
        round2(Math.max(0, intradayMarginPerCtUsd - avail)).toFixed(2) +
        " para margen intraday ($" +
        intradayMarginPerCtUsd.toFixed(2) +
        ") y $" +
        round2(Math.max(0, overnightMarginLongPerCtUsd - avail)).toFixed(2) +
        " para overnight Long ($" +
        overnightMarginLongPerCtUsd.toFixed(2) +
        ").";
    }

    return {
      asset,
      productId: spec.productId,
      displayName: spec.displayName,
      contractSize: spec.contractSize,
      priceUsd: round2(priceUsd),
      notionalPerCtUsd,
      intradayMarginRatePct: round2(spec.intradayMarginRate * 100),
      overnightMarginRateLongPct: round2(spec.overnightMarginRateLong * 100),
      overnightMarginRateShortPct: round2(spec.overnightMarginRateShort * 100),
      intradayMarginPerCtUsd,
      overnightMarginLongPerCtUsd,
      overnightMarginShortPerCtUsd,
      maxContractsIntraday,
      maxContractsOvernightLong,
      maxContractsOvernightShort,
      fitsIntradayMargin,
      fitsOvernightLong,
      fitsOvernightShort,
      estRoundTripFeeS1Usd,
      estRoundTripFeeS2Usd,
      assumedStopPctS1: round2(assumedStopPctS1 * 100),
      assumedStopPctS2: round2(assumedStopPctS2 * 100),
      est1CtStopRiskS1Usd,
      est1CtStopRiskS2Usd,
      s1RiskBudgetUsd,
      s1MaxAllowedRiskWithRoundingUsd,
      s2RiskBudgetUsd,
      s2MaxAllowedRiskWithRoundingUsd,
      fitsS1RiskRule,
      fitsS2RiskRule,
      fitsS1Leverage,
      fitsS2Leverage,
      fitsSupervisorLeverage,
      fitsMarginUtilization,
      fitsDirectionalShieldRaw,
      fitsDirectionalShield1CtFlat,
      minCapitalMarginLongUsd,
      minCapitalMarginShortUsd,
      minCapitalS1RiskUsd,
      minCapitalS2RiskUsd,
      minRealisticLiveCapitalS1Usd,
      minRealisticLiveCapitalS2Usd,
      readyForLiveValidationS1,
      readyForLiveValidationS2,
      readyForLiveValidationAny,
      status,
      reasonEs,
    };
  });

  const assetsFittingIntraday = contracts.filter((c) => c.fitsIntradayMargin).map((c) => c.asset);
  const assetsFittingOvernightLong = contracts.filter((c) => c.fitsOvernightLong).map((c) => c.asset);
  const assetsFittingOvernightShort = contracts.filter((c) => c.fitsOvernightShort).map((c) => c.asset);
  const assetsFittingS1Risk = contracts.filter((c) => c.fitsS1RiskRule).map((c) => c.asset);
  const assetsFittingS2Risk = contracts.filter((c) => c.fitsS2RiskRule).map((c) => c.asset);
  const readyForLiveContracts: CfmReadyContractSummary[] = contracts
    .filter((c) => c.readyForLiveValidationAny)
    .map((c) => ({
      asset: c.asset,
      productId: c.productId,
      strategies: [
        ...(c.readyForLiveValidationS1 ? (["S1"] as const) : []),
        ...(c.readyForLiveValidationS2 ? (["S2"] as const) : []),
      ],
    }));
  const readyForLiveAssetsS1 = contracts.filter((c) => c.readyForLiveValidationS1).map((c) => c.asset);
  const readyForLiveAssetsS2 = contracts.filter((c) => c.readyForLiveValidationS2).map((c) => c.asset);

  const paperTradesCount = Math.max(0, Math.floor(Number(params.paperTradesCount) || 0));
  const paperNetPnlUsd = round2(Number(params.paperNetPnlUsd) || 0);
  const paperPerformanceWarningEs =
    paperTradesCount > 0 && paperNetPnlUsd < 0
      ? `Atención: aunque el capital alcance, el historial Paper de S1/S2 sigue negativo (${paperTradesCount} trades, -$${Math.abs(paperNetPnlUsd).toFixed(2)}). Valida consistencia antes de activar LIVE.`
      : null;

  const recommendedMinLiveCapitalLongOnlyUsd = round2(
    Math.min(...contracts.map((c) => c.minCapitalMarginLongUsd))
  );
  const recommendedMinLiveCapitalWithShortUsd = round2(
    Math.min(...contracts.map((c) => c.minCapitalMarginShortUsd))
  );
  const recommendedMinLiveCapitalS1Usd = round2(
    Math.min(...contracts.map((c) => c.minRealisticLiveCapitalS1Usd))
  );
  const recommendedMinLiveCapitalS2Usd = round2(
    Math.min(...contracts.map((c) => c.minRealisticLiveCapitalS2Usd))
  );

  const anyOvernight = assetsFittingOvernightLong.length > 0;
  const anyIntraday = assetsFittingIntraday.length > 0;
  const anyReadyForLive = readyForLiveContracts.length > 0;

  const readyListLabel = readyForLiveContracts
    .map((rc) => `${rc.asset} (${rc.strategies.join("/")})`)
    .join(", ");

  let overallStatus: CfmOverallFeasibilityStatus = "OK";
  let canOpenAnyLivePositionSafely = anyReadyForLive;
  let headlineEs = `LISTO PARA VALIDAR EN LIVE: ${readyListLabel}.`;
  let warningMessageEs: string | null = null;

  if (!anyOvernight) {
    overallStatus = "BLOCKED_INSUFFICIENT_MARGIN";
    canOpenAnyLivePositionSafely = false;
    if (!anyIntraday) {
      headlineEs = `Saldo insuficiente ($${avail.toFixed(2)}) para abrir 1 contrato real en BTC, ETH o SOL.`;
      warningMessageEs =
        `Tu margen disponible CFM ($${avail.toFixed(2)}) no alcanza ni el margen intraday mínimo de 1 contrato en BTC, ETH ni SOL. ` +
        `No se enviarán órdenes reales para evitar rechazos del exchange. Mínimo recomendado para 1 ct overnight: ` +
        `$${recommendedMinLiveCapitalLongOnlyUsd.toFixed(2)} (Long) / $${recommendedMinLiveCapitalWithShortUsd.toFixed(2)} (Short), ` +
        `o ~$${Math.max(recommendedMinLiveCapitalS1Usd, recommendedMinLiveCapitalS2Usd).toFixed(2)} para cumplir las reglas de riesgo S1 (${(s1RiskPct * 100).toFixed(2)}%) / S2 (${(s2RiskPct * 100).toFixed(2)}%) con redondeo ≤ ${s1Overshoot.toFixed(2)}x.`;
    } else {
      headlineEs = `Margen parcial ($${avail.toFixed(2)}): solo intraday (${assetsFittingIntraday.join(", ")}), insuficiente para overnight.`;
      warningMessageEs =
        `Con $${avail.toFixed(2)} únicamente cubres margen intraday en ${assetsFittingIntraday.join(", ")}, ` +
        `pero NO cubres el requisito overnight de las 4:00 PM ET ni las reglas de riesgo S1/S2 (${(s1RiskPct * 100).toFixed(2)}% / ${(s2RiskPct * 100).toFixed(2)}%). ` +
        `Capital mínimo realista en LIVE: $${recommendedMinLiveCapitalLongOnlyUsd.toFixed(2)} solo para margen overnight Long, ` +
        `o ~$${Math.max(recommendedMinLiveCapitalS1Usd, recommendedMinLiveCapitalS2Usd).toFixed(2)} para respetar riesgo y redondeo ≤ ${s1Overshoot.toFixed(2)}x.`;
    }
  } else if (!anyReadyForLive) {
    overallStatus = "MARGIN_WARNING";
    canOpenAnyLivePositionSafely = false;
    headlineEs = `Cubre margen en ${assetsFittingOvernightLong.join(", ")}, pero 1 ct excede el tope de riesgo (${(s1RiskPct * 100).toFixed(2)}%/${(s2RiskPct * 100).toFixed(2)}% × ${s1Overshoot.toFixed(2)}x).`;
    warningMessageEs =
      `Aunque el margen disponible ($${avail.toFixed(2)}) alcanza para 1 contrato overnight en ${assetsFittingOvernightLong.join(", ")}, ` +
      `la pérdida estimada en Stop Loss (incl. comisiones CFM $0.30 ida y vuelta) supera el límite de riesgo por operación ` +
      `(S1 ${(s1RiskPct * 100).toFixed(2)}% o S2 ${(s2RiskPct * 100).toFixed(2)}% × redondeo ≤ ${s1Overshoot.toFixed(2)}x). ` +
      `S1/S2 omitirán esas entradas automáticamente; capital mínimo realista recomendado: S1 ~$${recommendedMinLiveCapitalS1Usd.toFixed(2)}, S2 ~$${recommendedMinLiveCapitalS2Usd.toFixed(2)}.`;
  } else if (readyForLiveContracts.length < 3 || readyForLiveContracts.some((rc) => rc.strategies.length < 2)) {
    overallStatus = "MARGIN_WARNING";
    headlineEs = `LISTO PARA VALIDAR EN LIVE (parcial): ${readyListLabel}.`;
    warningMessageEs =
      `Con $${avail.toFixed(2)} cumplen margen overnight y riesgo SL únicamente: ${readyListLabel}. ` +
      `Los demás contratos/estrategias quedan bloqueados por margen o riesgo hasta aumentar colateral.` +
      (paperPerformanceWarningEs ? ` ${paperPerformanceWarningEs}` : "");
  } else {
    overallStatus = "OK";
    headlineEs = `LISTO PARA VALIDAR EN LIVE: ${readyListLabel}.`;
    warningMessageEs = paperPerformanceWarningEs;
  }

  const resolvedPriceSource: CfmMarginFeasibilityReport["priceSource"] =
    params.priceSource ||
    (usedLive && usedRef ? "mixed" : usedLive ? "live_book" : "reference");

  return {
    availableMarginUsd: round2(avail),
    marginSource: params.marginSource || "unavailable",
    s1CapitalBasisUsd: round2(s1Cap),
    s2CapitalBasisUsd: round2(s2Cap),
    s1RiskPct,
    s2RiskPct,
    s1MaxRoundingOvershoot: s1Overshoot,
    s2MaxRoundingOvershoot: s2Overshoot,
    maxMarginUtilizationPct: round2(maxMarginUtil * 100),
    priceSource: resolvedPriceSource,
    contracts,
    assetsFittingIntraday,
    assetsFittingOvernightLong,
    assetsFittingOvernightShort,
    assetsFittingS1Risk,
    assetsFittingS2Risk,
    readyForLiveContracts,
    readyForLiveAssetsS1,
    readyForLiveAssetsS2,
    paperTradesCount,
    paperNetPnlUsd,
    paperPerformanceWarningEs,
    recommendedMinLiveCapitalLongOnlyUsd,
    recommendedMinLiveCapitalWithShortUsd,
    recommendedMinLiveCapitalS1Usd,
    recommendedMinLiveCapitalS2Usd,
    overallStatus,
    canOpenAnyLivePositionSafely,
    headlineEs,
    warningMessageEs,
  };
}

/**
 * Builds a strictly read-only, informative summary of CDP API key permissions.
 * Never returns raw key names or private PEM material.
 */
export function buildCdpPermissionsSummary(params: {
  hasCredentials: boolean;
  maskedKeyName: string;
  permissionsVerified: boolean;
  canTransferBlocked: boolean;
  liveCanView: boolean | null;
  liveCanTrade: boolean | null;
  liveCanTransfer: boolean | null;
}): CdpPermissionsSummary {
  if (!params.hasCredentials) {
    return {
      hasCredentials: false,
      maskedKeyName: "",
      canView: null,
      canTrade: null,
      canTransfer: null,
      canTransferBlocked: false,
      permissionsVerified: false,
      status: "MISSING",
      statusLabelEs: "Sin llave CDP",
      detailEs: "Configura una llave CDP ECDSA (P-256) con View + Trade y sin permiso Transfer.",
    };
  }

  const canView =
    typeof params.liveCanView === "boolean"
      ? params.liveCanView
      : params.permissionsVerified
        ? true
        : null;
  const canTrade =
    typeof params.liveCanTrade === "boolean"
      ? params.liveCanTrade
      : params.permissionsVerified
        ? true
        : null;
  const canTransfer =
    typeof params.liveCanTransfer === "boolean"
      ? params.liveCanTransfer
      : params.canTransferBlocked
        ? true
        : params.permissionsVerified
          ? false
          : null;

  if (canTransfer === true || params.canTransferBlocked) {
    return {
      hasCredentials: true,
      maskedKeyName: params.maskedKeyName,
      canView,
      canTrade,
      canTransfer: true,
      canTransferBlocked: true,
      permissionsVerified: false,
      status: "BLOCKED_TRANSFER",
      statusLabelEs: "BLOQUEADA (can_transfer=true)",
      detailEs: "La llave tiene permiso de retiro/transferencia habilitado; el servidor bloquea LIVE por seguridad.",
    };
  }

  if (canView === false || canTrade === false) {
    return {
      hasCredentials: true,
      maskedKeyName: params.maskedKeyName,
      canView,
      canTrade,
      canTransfer,
      canTransferBlocked: false,
      permissionsVerified: false,
      status: "MISSING_SCOPES",
      statusLabelEs: "Permisos incompletos",
      detailEs: `Se requiere View=true y Trade=true (actual: View=${String(canView)}, Trade=${String(canTrade)}).`,
    };
  }

  if (canView === true && canTrade === true && canTransfer === false) {
    return {
      hasCredentials: true,
      maskedKeyName: params.maskedKeyName,
      canView: true,
      canTrade: true,
      canTransfer: false,
      canTransferBlocked: false,
      permissionsVerified: true,
      status: "OK",
      statusLabelEs: "OK · View + Trade (sin Transfer)",
      detailEs: "Verificación de solo lectura correcta: can_view=true, can_trade=true, can_transfer=false.",
    };
  }

  return {
    hasCredentials: true,
    maskedKeyName: params.maskedKeyName,
    canView,
    canTrade,
    canTransfer,
    canTransferBlocked: params.canTransferBlocked,
    permissionsVerified: params.permissionsVerified,
    status: "UNVERIFIED",
    statusLabelEs: "Pendiente de verificar",
    detailEs: "Pulsa \"Leer saldo\" para refrescar los permisos de la llave CDP.",
  };
}

/**
 * Resolves consistent validation state separating theoretical Preset OOS backtest claims
 * from actual account LIVE/PAPER history validation.
 */
export function buildStrategyValidationSummary(params: {
  system: "S1" | "S2";
  presetId: string;
  presetName: string;
  empiricalOosPassed: boolean;
  empiricalOosLabel?: string | null;
  accountLiveValidated: boolean;
  paperDaysCompleted: number;
  minPaperDaysRequired: number;
  mode: "paper" | "live";
}): StrategyValidationSummary {
  const presetHasOosClaim =
    params.presetId === "pro_profitable" ||
    /validado\s+oos/i.test(params.presetName || "");
  const empiricalOosLabel =
    String(params.empiricalOosLabel || "").trim() || (params.empiricalOosPassed ? "VALIDADO" : "NO VALIDADO");

  let badgeLabel = "CUENTA: NO VALIDADO";
  let badgeTone: StrategyValidationSummary["badgeTone"] = "amber";
  let accountTagEs = "Cuenta: Sin validar en real";

  if (params.accountLiveValidated) {
    badgeLabel = "CUENTA: VALIDADO LIVE";
    badgeTone = "emerald";
    accountTagEs = "Cuenta: Validado en LIVE";
  } else if (params.mode === "paper" && params.paperDaysCompleted >= params.minPaperDaysRequired) {
    badgeLabel = "PAPER OK · SIN VALIDAR LIVE";
    badgeTone = "sky";
    accountTagEs = `Cuenta: Paper completo (${params.paperDaysCompleted}/${params.minPaperDaysRequired}d) · falta validar LIVE`;
  } else if (params.mode === "paper") {
    badgeLabel = "EN PAPER · SIN VALIDAR";
    badgeTone = "amber";
    accountTagEs = `Cuenta: Paper ${params.paperDaysCompleted}/${params.minPaperDaysRequired}d`;
  } else {
    badgeLabel = "CUENTA: NO VALIDADO";
    badgeTone = "amber";
    accountTagEs = "Cuenta: Sin validar en LIVE";
  }

  const presetTagEs = presetHasOosClaim
    ? "Preset teórico OOS: OK (backtest)"
    : params.empiricalOosPassed
      ? "Auditoría empírica OOS: OK"
      : "Auditoría empírica OOS: NO VALIDADO";

  const explanationEs = presetHasOosClaim
    ? params.accountLiveValidated
      ? "Tanto el backtest OOS del preset como la validación de tu cuenta están confirmados."
      : `El preset "${params.presetName}" pasó su backtest OOS teórico; sin embargo, el historial real de esta cuenta aún no está validado para LIVE.`
    : params.accountLiveValidated
      ? "Tu cuenta tiene validación LIVE registrada para este sistema."
      : "Ni el backtest empírico por defecto ni el historial real de esta cuenta han aprobado el gate de validación LIVE.";

  return {
    system: params.system,
    presetId: params.presetId,
    presetName: params.presetName,
    presetHasOosClaim,
    empiricalOosPassed: params.empiricalOosPassed,
    empiricalOosLabel,
    accountLiveValidated: params.accountLiveValidated,
    paperDaysCompleted: params.paperDaysCompleted,
    minPaperDaysRequired: params.minPaperDaysRequired,
    mode: params.mode,
    badgeLabel,
    badgeTone,
    presetTagEs,
    accountTagEs,
    explanationEs,
  };
}
