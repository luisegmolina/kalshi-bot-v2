/**
 * Official Kalshi Fee Calculator & Rounding Mechanics (Fase 1 — Verified)
 *
 * Verified directly against official Kalshi documentation:
 * 1. Fee Rounding, Precision & Accumulator:
 *    URL: https://docs.kalshi.com/getting_started/fee_rounding
 *    Sections: "Overview", "Rounding Mechanics", "Fee Accumulator", "Worked Examples"
 *    - Direct Members (individual accounts opened directly on Kalshi app/website,
 *      including API keys created at kalshi.com/account): $0.0001 precision (0.01¢).
 *    - Non-Direct Members (FCM-cleared / indirect): $0.01 precision (1¢).
 *    - Every fill is tracked at 6-decimal dollar precision ($0.000001):
 *        trade_fee      = ceil_6dp(model_fee)
 *        aligned_change = floor_precision(revenue - trade_fee)
 *        rounding_fee   = (revenue - trade_fee) - aligned_change   (>= 0)
 *    - Per-order fee accumulator aggregates rounding_fee across all fills of an order
 *      (maker + taker share one accumulator) and issues rebates in increments of the
 *      account precision ($0.0001 or $0.01), capped so net fee never drops below $0.00.
 *
 * 2. Series Fee Metadata API (`fee_type` & `fee_multiplier`):
 *    URL: https://docs.kalshi.com/api-reference/market/get-series
 *    URL: https://docs.kalshi.com/api-reference/exchange/get-series-fee-changes
 *    Verified live values for KXBTC15M, KXETH15M, KXBTCD:
 *      fee_type = "quadratic", fee_multiplier = 1
 *
 * 3. Fee Schedule Formulas:
 *    URL: https://kalshi.com/docs/kalshi-fee-schedule.pdf
 *    Sections: "General Trading Fees" (Taker: 0.07 * M * C * P * (1 - P)),
 *              "Maker Fees" (Maker: 0.0175 * M * C * P * (1 - P) when fee_type includes maker fees).
 */

export const KALSHI_OFFICIAL_FEE_DOCS = {
  feeRoundingUrl: "https://docs.kalshi.com/getting_started/fee_rounding",
  feeRoundingSections: [
    "Overview",
    "Rounding Mechanics",
    "Fee Accumulator",
    "Worked Examples",
  ],
  seriesApiUrl: "https://docs.kalshi.com/api-reference/market/get-series",
  seriesFeeChangesApiUrl:
    "https://docs.kalshi.com/api-reference/exchange/get-series-fee-changes",
  feeSchedulePdfUrl: "https://kalshi.com/docs/kalshi-fee-schedule.pdf",
  feeScheduleSections: ["General Trading Fees", "Maker Fees"],
} as const;

export type KalshiFeeType =
  | "quadratic"
  | "quadratic_with_maker_fees"
  | "quadratic_with_combo_maker_fees"
  | "flat";

export type KalshiAccountPrecision = "direct" | "non_direct";
export type KalshiLiquidityRole = "taker" | "maker";
export type KalshiOrderAction = "buy" | "sell";

export const MICRO_PER_USD = 1_000_000;
export const DIRECT_PRECISION_MICRO = 100; // $0.0001 (0.01¢)
export const NON_DIRECT_PRECISION_MICRO = 10_000; // $0.01 (1¢)

export const TAKER_QUADRATIC_RATE = 0.07;
export const MAKER_QUADRATIC_RATE = 0.0175;

export interface KalshiSeriesFeeSpec {
  seriesTicker: string;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  flatFeePerContractUsd?: number;
}

export interface KalshiFillFeeInput {
  contracts: number;
  /** Execution price in USD in [0, 1], e.g. 0.50 for 50¢ */
  priceUsd: number;
  role: KalshiLiquidityRole;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  accountPrecision: KalshiAccountPrecision;
  /** Default "buy" (revenue = -contracts * priceUsd). "sell" uses +contracts * priceUsd. */
  action?: KalshiOrderAction;
  /** Optional explicit revenue override in USD (for exact verification of docs worked examples). */
  revenueUsdOverride?: number;
  /** Optional explicit unrounded model fee override in USD (for exact verification of docs worked examples). */
  modelFeeUsdOverride?: number;
  /** Only used when feeType === "flat". */
  flatFeePerContractUsd?: number;
}

export interface KalshiFillFeeResult {
  contracts: number;
  priceUsd: number;
  role: KalshiLiquidityRole;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  accountPrecision: KalshiAccountPrecision;
  precisionStepUsd: number;
  revenueUsd: number;
  modelFeeUsd: number;
  tradeFeeUsd: number;
  alignedChangeUsd: number;
  roundingFeeUsd: number;
  rebateUsd: number;
  netFeeUsd: number;
  netFeePerContractUsd: number;
  accumulatorCarryUsd: number;
  // Exact integer micro-dollar fields (1e-6 USD)
  revenueMicro: number;
  tradeFeeMicro: number;
  alignedChangeMicro: number;
  roundingFeeMicro: number;
  rebateMicro: number;
  netFeeMicro: number;
  accumulatorCarryMicro: number;
}

export function getPrecisionMicro(accountPrecision: KalshiAccountPrecision): number {
  return accountPrecision === "direct"
    ? DIRECT_PRECISION_MICRO
    : NON_DIRECT_PRECISION_MICRO;
}

export function microToUsd(micro: number): number {
  return Number((micro / MICRO_PER_USD).toFixed(6));
}

/**
 * Ceiling to nearest $0.000001 (1 micro-dollar), resilient to IEEE-754 decimal drift
 * (e.g. 0.07 * 0.3 * 0.7 * 1e6 = 14700.000000000002 -> 14700, not 14701).
 */
export function ceilUsdToMicro(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  const micro = usd * MICRO_PER_USD;
  const nearestInt = Math.round(micro);
  if (Math.abs(micro - nearestInt) <= 1e-9) {
    return nearestInt;
  }
  return Math.ceil(micro);
}

/**
 * Round an exact dollar cashflow to micro-dollars.
 */
export function roundUsdToMicro(usd: number): number {
  if (!Number.isFinite(usd)) return 0;
  return Math.round(usd * MICRO_PER_USD);
}

/**
 * Floor integer micro-dollars toward -Infinity onto the target precision grid
 * ($0.0001 = 100 micro for Direct Members; $0.01 = 10,000 micro for Non-Direct).
 */
export function floorMicroToPrecision(
  valueMicro: number,
  precisionMicro: number
): number {
  return Math.floor(valueMicro / precisionMicro) * precisionMicro;
}

/**
 * Computes raw unrounded model fee in USD according to official Kalshi series fee_type & fee_multiplier.
 */
export function computeRawModelFeeUsd(params: {
  contracts: number;
  priceUsd: number;
  role: KalshiLiquidityRole;
  feeType: KalshiFeeType;
  feeMultiplier: number;
  flatFeePerContractUsd?: number;
}): number {
  const { contracts, priceUsd, role, feeType, feeMultiplier, flatFeePerContractUsd } =
    params;
  if (!Number.isFinite(contracts) || contracts <= 0) return 0;
  if (!Number.isFinite(priceUsd) || priceUsd <= 0 || priceUsd >= 1) return 0;
  if (!Number.isFinite(feeMultiplier) || feeMultiplier <= 0) return 0;

  if (feeType === "flat") {
    const rate = flatFeePerContractUsd ?? 0.01;
    if (role === "maker" && flatFeePerContractUsd === undefined) return 0;
    return Math.max(0, rate * feeMultiplier * contracts);
  }

  if (feeType === "quadratic") {
    if (role === "maker") return 0;
    return TAKER_QUADRATIC_RATE * feeMultiplier * contracts * priceUsd * (1 - priceUsd);
  }

  // quadratic_with_maker_fees | quadratic_with_combo_maker_fees
  const rate = role === "maker" ? MAKER_QUADRATIC_RATE : TAKER_QUADRATIC_RATE;
  return rate * feeMultiplier * contracts * priceUsd * (1 - priceUsd);
}

/**
 * Normalizes an arbitrary API string into a supported KalshiFeeType.
 */
export function normalizeKalshiFeeType(raw: unknown): KalshiFeeType {
  if (
    raw === "quadratic" ||
    raw === "quadratic_with_maker_fees" ||
    raw === "quadratic_with_combo_maker_fees" ||
    raw === "flat"
  ) {
    return raw;
  }
  return "quadratic";
}

/**
 * Per-order stateful fee accumulator implementing Kalshi's official Fee Rounding & Accumulator rules.
 * Both maker and taker fills of the same order share a single accumulator.
 */
export class KalshiOrderFeeAccumulator {
  private readonly precisionMicro: number;
  private readonly accountPrecision: KalshiAccountPrecision;
  private accumulatorMicro = 0;
  private cumulativeTradeFeeMicro = 0;
  private cumulativeRoundingFeeMicro = 0;
  private cumulativeRebateMicro = 0;
  private fillCount = 0;

  constructor(accountPrecision: KalshiAccountPrecision) {
    this.accountPrecision = accountPrecision;
    this.precisionMicro = getPrecisionMicro(accountPrecision);
  }

  public recordFill(
    input: Omit<KalshiFillFeeInput, "accountPrecision">
  ): KalshiFillFeeResult {
    const action: KalshiOrderAction = input.action ?? "buy";
    const revenueUsd =
      input.revenueUsdOverride !== undefined
        ? input.revenueUsdOverride
        : action === "buy"
          ? -(input.contracts * input.priceUsd)
          : input.contracts * input.priceUsd;

    const modelFeeUsd =
      input.modelFeeUsdOverride !== undefined
        ? input.modelFeeUsdOverride
        : computeRawModelFeeUsd({
            contracts: input.contracts,
            priceUsd: input.priceUsd,
            role: input.role,
            feeType: input.feeType,
            feeMultiplier: input.feeMultiplier,
            flatFeePerContractUsd: input.flatFeePerContractUsd,
          });

    const revenueMicro = roundUsdToMicro(revenueUsd);
    const tradeFeeMicro = ceilUsdToMicro(modelFeeUsd);
    const rawBalanceChangeMicro = revenueMicro - tradeFeeMicro;
    const alignedChangeMicro = floorMicroToPrecision(
      rawBalanceChangeMicro,
      this.precisionMicro
    );
    const roundingFeeMicro = rawBalanceChangeMicro - alignedChangeMicro;

    this.fillCount += 1;
    this.cumulativeTradeFeeMicro += tradeFeeMicro;
    this.cumulativeRoundingFeeMicro += roundingFeeMicro;
    this.accumulatorMicro += roundingFeeMicro;

    const eligibleRebateMicro =
      Math.floor(this.accumulatorMicro / this.precisionMicro) *
      this.precisionMicro;

    // Cap rebate so cumulative order net fee never drops below $0.00
    const cumulativePaidBeforeRebate =
      this.cumulativeTradeFeeMicro +
      this.cumulativeRoundingFeeMicro -
      this.cumulativeRebateMicro;
    const rebateMicro = Math.max(
      0,
      Math.min(eligibleRebateMicro, cumulativePaidBeforeRebate)
    );

    if (rebateMicro > 0) {
      this.accumulatorMicro -= rebateMicro;
      this.cumulativeRebateMicro += rebateMicro;
    }

    const netFeeMicro = tradeFeeMicro + roundingFeeMicro - rebateMicro;
    const contractsSafe = Math.max(1, input.contracts);

    return {
      contracts: input.contracts,
      priceUsd: input.priceUsd,
      role: input.role,
      feeType: input.feeType,
      feeMultiplier: input.feeMultiplier,
      accountPrecision: this.accountPrecision,
      precisionStepUsd: microToUsd(this.precisionMicro),
      revenueUsd: microToUsd(revenueMicro),
      modelFeeUsd,
      tradeFeeUsd: microToUsd(tradeFeeMicro),
      alignedChangeUsd: microToUsd(alignedChangeMicro),
      roundingFeeUsd: microToUsd(roundingFeeMicro),
      rebateUsd: microToUsd(rebateMicro),
      netFeeUsd: microToUsd(netFeeMicro),
      netFeePerContractUsd: microToUsd(netFeeMicro) / contractsSafe,
      accumulatorCarryUsd: microToUsd(this.accumulatorMicro),
      revenueMicro,
      tradeFeeMicro,
      alignedChangeMicro,
      roundingFeeMicro,
      rebateMicro,
      netFeeMicro,
      accumulatorCarryMicro: this.accumulatorMicro,
    };
  }

  public getOrderTotals(): {
    fillCount: number;
    totalTradeFeeUsd: number;
    totalRoundingFeeUsd: number;
    totalRebateUsd: number;
    totalNetFeeUsd: number;
    accumulatorCarryUsd: number;
  } {
    const totalNetFeeMicro =
      this.cumulativeTradeFeeMicro +
      this.cumulativeRoundingFeeMicro -
      this.cumulativeRebateMicro;
    return {
      fillCount: this.fillCount,
      totalTradeFeeUsd: microToUsd(this.cumulativeTradeFeeMicro),
      totalRoundingFeeUsd: microToUsd(this.cumulativeRoundingFeeMicro),
      totalRebateUsd: microToUsd(this.cumulativeRebateMicro),
      totalNetFeeUsd: microToUsd(totalNetFeeMicro),
      accumulatorCarryUsd: microToUsd(this.accumulatorMicro),
    };
  }
}

/**
 * Convenience single-fill calculator (creates a fresh single-order accumulator).
 */
export function calculateKalshiSingleFillFee(
  input: KalshiFillFeeInput
): KalshiFillFeeResult {
  const acc = new KalshiOrderFeeAccumulator(input.accountPrecision);
  return acc.recordFill(input);
}
