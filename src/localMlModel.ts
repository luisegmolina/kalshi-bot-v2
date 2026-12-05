import {
  getMlChicagoCalendar,
  selectLatestValidLateSnapshotPerRound,
  splitMlRecordsByRoundAndDay,
  type MlBookState,
  type MlImputationSource,
} from "./mlDataset.js";

/**
 * Free Local ML Engine for Kalshi 15-Minute Binary Markets.
 *
 * - Zero paid APIs, zero native/heavy dependencies, < 1ms pure arithmetic inference.
 * - Supports 1-click server-side walk-forward L2 Logistic Regression (`logistic_v1`)
 *   and Google Colab LightGBM/XGBoost decision-tree exports (`gbdt_v1`).
 * - Strict schema & DAG validation on imported JSON artifacts (never uses eval).
 */

export const ML_FEATURE_NAMES = [
  "strike_dist_atr",
  "minutes_left",
  "yes_mid_prob",
  "spread_cents",
  "obi_imbalance",
  "rsi_14",
  "ema_gap_pct",
  "vwap_dist_pct",
  "atr_pct",
  "bb_pos",
  "chg_3m_pct",
  "chg_15m_pct",
  "macro_60m_score",
  "is_weekend",
] as const;

export type MlFeatureName = (typeof ML_FEATURE_NAMES)[number];
export type MlPhaseBucket = "early" | "mid" | "late";
export type MlModelKind = "logistic_v1" | "gbdt_v1";
export type MlModelSource = "web" | "colab";
export type MlResolutionSource = "kalshi_settlement" | "spot_close" | "kalshi_not_found";

export interface MlModelProbsSnapshot {
  ensemble: number;
  gbm_classic: number;
  parkinson_drift: number;
  student_t_jumps: number;
  mean_reversion_ou: number;
}

export interface MlDatasetRecord {
  id: number;
  ticker: string;
  series_ticker: string;
  round_id?: string;
  round_sequence?: number;
  round_started_at?: string | null;
  /** True when round_start could not be reconstructed from any source (explicit, not silent). */
  round_start_unknown?: boolean;
  captured_at: string;
  close_time: string | null;
  phase_bucket: MlPhaseBucket;
  target_price: number;
  yes_is_above: boolean;
  spot_price: number;
  features: number[];
  model_probs: MlModelProbsSnapshot;
  bot_decision: string;
  decision_evaluation?: MlDecisionEvaluation | null;
  seconds_left?: number | null;
  spot_strike_distance?: number | null;
  yes_bid?: number | null;
  yes_ask?: number | null;
  no_bid?: number | null;
  no_ask?: number | null;
  last_price_cents?: number | null;
  yes_ask_implied_prob?: number | null;
  no_ask_implied_prob?: number | null;
  yes_mid_prob?: number | null;
  no_mid_prob?: number | null;
  yes_spread_cents?: number | null;
  no_spread_cents?: number | null;
  spread_cents?: number | null;
  executable_price_cents?: number | null;
  executable_yes_cents?: number | null;
  executable_no_cents?: number | null;
  top_yes_bid_depth?: number | null;
  top_yes_ask_depth?: number | null;
  top_no_bid_depth?: number | null;
  top_no_ask_depth?: number | null;
  recent_trade_flow?: number | null;
  fair_yes_cents?: number | null;
  fair_no_cents?: number | null;
  net_ev_yes_cents?: number | null;
  net_ev_no_cents?: number | null;
  day_of_week?: number | null;
  chicago_session?: string | null;
  day_volatility_pct?: number | null;
  day_volatility_sample_minutes?: number | null;
  regime?: string | null;
  book_state?: MlBookState | null;
  quotes_imputed?: boolean;
  imputation_source?: MlImputationSource;
  price_valid?: boolean;
  invalid_reason?: string | null;
  /** Where the snapshot quotes came from: orderbook | analysis | mixed | complement | empty | http_error. */
  quote_source?: string | null;
  linked_trade_ids?: number[];
  execution_events?: Array<{
    snapshot_id?: number;
    round_id?: string;
    occurred_at: string;
    outcome: "attempted" | "filled" | "settled";
    side: string;
    requested_contracts: number;
    requested_price_cents: number | null;
    filled_contracts: number;
    average_fill_price_cents: number | null;
    order_id: string | null;
    client_order_id: string | null;
    fee_usd: number | null;
    fee_source?: "exchange" | "fee_schedule_estimate" | null;
    pnl_usd: number | null;
    resolution_source?: MlResolutionSource | null;
  }>;
  outcome_yes: 0 | 1 | null;
  resolved_at: string | null;
  resolution_source: MlResolutionSource | null;
}

export interface MlDecisionEvaluation {
  decision: string;
  blocking_filter: string | null;
  blocking_filter_category?: "ev" | "price" | "size" | "stop" | "target_shield" | "minutes" | "other" | null;
  net_ev_yes_cents: number | null;
  net_ev_no_cents: number | null;
  executable_price_cents: number | null;
  requested_contracts: number;
  min_edge_cents: number;
  max_spread_cents: number;
  min_price_cents: number;
  max_price_cents: number;
  stop_loss_cents: number;
  target_cents: number;
  minutes_left: number;
  strike_shield_enabled: boolean;
  strike_shield_cushion_atr: number | null;
  ml_filter_blocked: boolean;
}

export interface GbdtTreeNode {
  /** Feature index `0..13`, or `-1` when this node is a leaf. */
  f: number;
  /** Split threshold (used when `f >= 0`). */
  t: number;
  /** Left child index (`value <= t`), strictly `> currentIdx`. */
  l: number;
  /** Right child index (`value > t`), strictly `> currentIdx`. */
  r: number;
  /** Leaf logit contribution (used when `f === -1`). */
  v: number;
}

export interface GbdtTree {
  nodes: GbdtTreeNode[];
}

export interface MlFeatureImportanceItem {
  name: MlFeatureName;
  weight: number;
}

export interface LocalMlModelArtifact {
  id: string;
  version: string;
  kind: MlModelKind;
  source: MlModelSource;
  trained_at: string;
  feature_names: MlFeatureName[];
  blend_weight: number;
  train_samples: number;
  val_samples: number;
  val_brier: number;
  baseline_brier: number;
  val_accuracy: number;
  val_logloss: number;
  notes?: string;
  // logistic_v1 parameters
  means?: number[];
  stds?: number[];
  weights?: number[];
  bias?: number;
  // gbdt_v1 parameters
  base_score?: number;
  learning_rate?: number;
  trees?: GbdtTree[];
}

export interface MlPublicModelSummary {
  id: string;
  version: string;
  kind: MlModelKind;
  source: MlModelSource;
  trained_at: string;
  blend_weight: number;
  train_samples: number;
  val_samples: number;
  total_samples: number;
  val_brier: number;
  baseline_brier: number;
  brier_skill_pct: number;
  val_accuracy: number;
  val_logloss: number;
  maturity_warning: boolean;
  tree_count: number;
  notes: string;
  top_features: MlFeatureImportanceItem[];
}

export interface MlDatasetStats {
  total_snapshots: number;
  labeled_snapshots: number;
  pending_snapshots: number;
  unique_tickers: number;
  labeled_yes_rate: number | null;
  series_counts: Record<string, number>;
  min_samples_to_train: number;
  recommended_samples: number;
  ready_to_train: boolean;
  last_captured_at: string | null;
  last_resolved_at: string | null;
}

export interface MlFeatureExtractionInput {
  price: number;
  targetPrice: number | null;
  yesIsAbove: boolean | null;
  minutesLeft: number;
  yesAsk: number | null;
  yesBid: number | null;
  noAsk: number | null;
  noBid: number | null;
  spreadCents: number;
  obiImbalance: number;
  rsi: number;
  ema5: number;
  ema15: number;
  vwap: number;
  atrPct: number;
  bbPos: number;
  chg3mPct: number;
  chg15mPct: number;
  macro60mScore: number;
  nowMs?: number;
}

export const ML_MIN_SAMPLES_TO_TRAIN = 40;
export const ML_RECOMMENDED_SAMPLES = 200;
export const ML_MAX_DATASET_RECORDS = 5_000;
export const ML_LATE_SNAPSHOT_INTERVAL_MS = 5_000;
export const ML_MAX_ARTIFACT_BYTES = 512_000;
export const ML_DEFAULT_BLEND_WEIGHT = 0.2;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function clampProb(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(0.01, Math.min(0.99, p));
}

function roundNum(v: number, decimals = 4): number {
  if (!Number.isFinite(v)) return 0;
  const f = Math.pow(10, decimals);
  const r = Math.round(v * f) / f;
  return r === 0 ? 0 : r;
}

function sigmoid(z: number): number {
  if (!Number.isFinite(z)) return 0.5;
  if (z >= 25) return 1 / (1 + Math.exp(-25));
  if (z <= -25) return 1 / (1 + Math.exp(25));
  return 1 / (1 + Math.exp(-z));
}

/**
 * Resolves the phase bucket for automatic 15-minute round snapshot capture.
 * The buckets tile the whole round with no gaps: late covers the final 90 s,
 * mid covers 1.5–8 min left, early covers 8–15 min left. Returns null only
 * outside a round (negative, over 15 min, or non-finite) — the old 1.5–3.5 min
 * hole (and the >13.5 min hole) dropped every snapshot taken in those windows.
 */
export function resolveMlPhaseBucket(minutesLeft: number): MlPhaseBucket | null {
  if (!Number.isFinite(minutesLeft)) return null;
  if (minutesLeft >= 8.0 && minutesLeft <= 15) return "early";
  if (minutesLeft > 1.5 && minutesLeft < 8.0) return "mid";
  if (minutesLeft >= 0 && minutesLeft <= 1.5) return "late";
  return null;
}

/**
 * Extracts the canonical 14-feature numeric vector in `ML_FEATURE_NAMES` order.
 * Every element is guaranteed finite and bounded so inference and training remain numerically stable.
 */
export function extractMlFeatureVector(input: MlFeatureExtractionInput): number[] {
  const price = Number.isFinite(input.price) && input.price > 0 ? input.price : 0;
  const target =
    input.targetPrice !== null && Number.isFinite(input.targetPrice) && input.targetPrice > 0
      ? input.targetPrice
      : 0;
  const atrPct = clamp(Number(input.atrPct || 0), 0.005, 3.0);

  let strikeDistAtr = 0;
  if (price > 0 && target > 0) {
    const rawSignedPct = ((price - target) / target) * 100;
    const orientedPct = input.yesIsAbove === false ? -rawSignedPct : rawSignedPct;
    strikeDistAtr = clamp(orientedPct / Math.max(atrPct, 0.01), -6, 6);
  }

  const minutesLeft = clamp(Number(input.minutesLeft || 0), 0, 15);

  let yesMidProb = 0.5;
  if (
    input.yesAsk !== null &&
    input.yesBid !== null &&
    Number.isFinite(input.yesAsk) &&
    Number.isFinite(input.yesBid) &&
    input.yesAsk >= input.yesBid &&
    input.yesBid >= 1 &&
    input.yesAsk <= 99
  ) {
    yesMidProb = clampProb(((input.yesAsk + input.yesBid) / 2) / 100);
  } else if (
    input.yesAsk !== null &&
    input.noAsk !== null &&
    Number.isFinite(input.yesAsk) &&
    Number.isFinite(input.noAsk) &&
    input.yesAsk > 0 &&
    input.noAsk > 0
  ) {
    yesMidProb = clampProb(input.yesAsk / (input.yesAsk + input.noAsk));
  } else if (input.yesAsk !== null && Number.isFinite(input.yesAsk)) {
    yesMidProb = clampProb(input.yesAsk / 100);
  }

  const spreadCents = clamp(Number(input.spreadCents || 0), 0, 30);
  const obiImbalance = clamp(Number(input.obiImbalance || 0), -1, 1);
  const rsiNorm = clamp((Number(input.rsi ?? 50) - 50) / 50, -1, 1);
  const emaGapPct =
    input.ema15 > 0 && Number.isFinite(input.ema5)
      ? clamp(((input.ema5 - input.ema15) / input.ema15) * 100, -2, 2)
      : 0;
  const vwapDistPct =
    input.vwap > 0 && price > 0 ? clamp(((price - input.vwap) / input.vwap) * 100, -2, 2) : 0;
  const atrBounded = clamp(Number(input.atrPct || 0), 0, 2);
  const bbPosNorm = clamp((Number(input.bbPos ?? 50) - 50) / 50, -1.5, 1.5);
  const chg3mPct = clamp(Number(input.chg3mPct || 0), -3, 3);
  const chg15mPct = clamp(Number(input.chg15mPct || 0), -6, 6);
  const macroScoreNorm = clamp(Number(input.macro60mScore || 0) / 100, -1, 1);

  const nowVal = input.nowMs ?? Date.now();
  const isWeekend = getMlChicagoCalendar(Number.isFinite(nowVal) ? nowVal : Date.now()).is_weekend ? 1 : 0;

  return [
    roundNum(strikeDistAtr, 4),
    roundNum(minutesLeft, 3),
    roundNum(yesMidProb, 4),
    roundNum(spreadCents, 2),
    roundNum(obiImbalance, 4),
    roundNum(rsiNorm, 4),
    roundNum(emaGapPct, 4),
    roundNum(vwapDistPct, 4),
    roundNum(atrBounded, 4),
    roundNum(bbPosNorm, 4),
    roundNum(chg3mPct, 4),
    roundNum(chg15mPct, 4),
    roundNum(macroScoreNorm, 4),
    isWeekend,
  ];
}

function hasForbiddenKeys(val: unknown, depth = 0): boolean {
  if (depth > 8 || val === null || typeof val !== "object") return false;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (hasForbiddenKeys(val[i], depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return true;
    }
    if (hasForbiddenKeys((val as Record<string, unknown>)[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

function sanitizeSafeText(raw: unknown, maxLen: number, fallback: string): string {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

export interface ValidateModelResult {
  ok: boolean;
  artifact?: LocalMlModelArtifact;
  error?: string;
}

/**
 * Strictly validates an untrusted JSON model artifact (`logistic_v1` or `gbdt_v1`).
 * Enforces byte size caps, exact feature alignment, finite bounds, and acyclic tree topology.
 */
export function validateLocalMlModelArtifact(
  rawInput: unknown,
  maxBytes = ML_MAX_ARTIFACT_BYTES
): ValidateModelResult {
  let obj: unknown = rawInput;
  if (typeof rawInput === "string") {
    if (Buffer.byteLength(rawInput, "utf8") > maxBytes) {
      return { ok: false, error: `Archivo de modelo demasiado grande (máximo ${Math.round(maxBytes / 1024)} KB).` };
    }
    try {
      obj = JSON.parse(rawInput);
    } catch {
      return { ok: false, error: "JSON inválido: no se pudo interpretar el archivo del modelo." };
    }
  } else if (rawInput && typeof rawInput === "object") {
    try {
      const serialized = JSON.stringify(rawInput);
      if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
        return { ok: false, error: `Modelo demasiado grande (máximo ${Math.round(maxBytes / 1024)} KB).` };
      }
    } catch {
      return { ok: false, error: "Estructura JSON no serializable." };
    }
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, error: "El artefacto del modelo debe ser un objeto JSON válido." };
  }
  if (hasForbiddenKeys(obj)) {
    return { ok: false, error: "El archivo contiene claves no permitidas por seguridad." };
  }

  const m = obj as Record<string, unknown>;
  const kind = String(m.kind || "");
  if (kind !== "logistic_v1" && kind !== "gbdt_v1") {
    return { ok: false, error: "Tipo de modelo no soportado (requiere kind='logistic_v1' o 'gbdt_v1')." };
  }

  if (!Array.isArray(m.feature_names) || m.feature_names.length !== ML_FEATURE_NAMES.length) {
    return { ok: false, error: `El modelo debe declarar exactamente ${ML_FEATURE_NAMES.length} features estándar.` };
  }
  for (let i = 0; i < ML_FEATURE_NAMES.length; i++) {
    if (m.feature_names[i] !== ML_FEATURE_NAMES[i]) {
      return {
        ok: false,
        error: `Desalineación de feature en índice ${i}: esperado '${ML_FEATURE_NAMES[i]}', recibido '${String(m.feature_names[i])}'.`,
      };
    }
  }

  const blendWeight = m.blend_weight === undefined ? ML_DEFAULT_BLEND_WEIGHT : Number(m.blend_weight);
  if (!Number.isFinite(blendWeight) || blendWeight < 0.05 || blendWeight > 0.5) {
    return { ok: false, error: "blend_weight debe estar entre 0.05 y 0.50." };
  }

  const trainSamples = Math.trunc(Number(m.train_samples ?? 0));
  const valSamples = Math.trunc(Number(m.val_samples ?? 0));
  if (!Number.isFinite(trainSamples) || trainSamples < 10 || trainSamples > 10_000_000) {
    return { ok: false, error: "train_samples inválido (mínimo 10 muestras)." };
  }
  if (!Number.isFinite(valSamples) || valSamples < 5 || valSamples > 10_000_000) {
    return { ok: false, error: "val_samples inválido (mínimo 5 muestras de validación)." };
  }

  const valBrier = Number(m.val_brier ?? 0.25);
  const baselineBrier = Number(m.baseline_brier ?? 0.25);
  const valAccuracy = Number(m.val_accuracy ?? 0.5);
  const valLogloss = Number(m.val_logloss ?? 0.693);
  if (
    !Number.isFinite(valBrier) || valBrier < 0 || valBrier > 1 ||
    !Number.isFinite(baselineBrier) || baselineBrier < 0 || baselineBrier > 1 ||
    !Number.isFinite(valAccuracy) || valAccuracy < 0 || valAccuracy > 1 ||
    !Number.isFinite(valLogloss) || valLogloss < 0 || valLogloss > 20
  ) {
    return { ok: false, error: "Métricas de validación (Brier/Accuracy/LogLoss) fuera de rango finito." };
  }

  const source: MlModelSource = m.source === "web" ? "web" : "colab";
  const trainedAtRaw = sanitizeSafeText(m.trained_at, 40, new Date().toISOString());
  const trainedAt = Number.isFinite(Date.parse(trainedAtRaw)) ? trainedAtRaw : new Date().toISOString();

  const baseArtifact: LocalMlModelArtifact = {
    id: sanitizeSafeText(m.id, 64, `ml_${Date.now()}`),
    version: sanitizeSafeText(m.version, 32, "1.0.0"),
    kind,
    source,
    trained_at: trainedAt,
    feature_names: [...ML_FEATURE_NAMES],
    blend_weight: roundNum(blendWeight, 3),
    train_samples: trainSamples,
    val_samples: valSamples,
    val_brier: roundNum(valBrier, 5),
    baseline_brier: roundNum(baselineBrier, 5),
    val_accuracy: roundNum(valAccuracy, 4),
    val_logloss: roundNum(valLogloss, 5),
    notes: sanitizeSafeText(m.notes, 180, ""),
  };

  if (kind === "logistic_v1") {
    const means = m.means;
    const stds = m.stds;
    const weights = m.weights;
    const bias = Number(m.bias);
    if (
      !Array.isArray(means) || means.length !== ML_FEATURE_NAMES.length ||
      !Array.isArray(stds) || stds.length !== ML_FEATURE_NAMES.length ||
      !Array.isArray(weights) || weights.length !== ML_FEATURE_NAMES.length ||
      !Number.isFinite(bias) || Math.abs(bias) > 50
    ) {
      return { ok: false, error: "Parámetros logistic_v1 inválidos (means/stds/weights/bias)." };
    }
    const cleanMeans: number[] = [];
    const cleanStds: number[] = [];
    const cleanWeights: number[] = [];
    for (let i = 0; i < ML_FEATURE_NAMES.length; i++) {
      const mu = Number(means[i]);
      const sd = Number(stds[i]);
      const w = Number(weights[i]);
      if (!Number.isFinite(mu) || Math.abs(mu) > 1000) {
        return { ok: false, error: `means[${i}] fuera de límite finito.` };
      }
      if (!Number.isFinite(sd) || sd <= 0 || sd > 1000) {
        return { ok: false, error: `stds[${i}] debe ser estrictamente positivo y finito.` };
      }
      if (!Number.isFinite(w) || Math.abs(w) > 50) {
        return { ok: false, error: `weights[${i}] fuera del rango seguro [-50, 50].` };
      }
      cleanMeans.push(roundNum(mu, 6));
      cleanStds.push(roundNum(sd, 6));
      cleanWeights.push(roundNum(w, 6));
    }
    baseArtifact.means = cleanMeans;
    baseArtifact.stds = cleanStds;
    baseArtifact.weights = cleanWeights;
    baseArtifact.bias = roundNum(bias, 6);
    return { ok: true, artifact: baseArtifact };
  }

  // gbdt_v1 validation
  const baseScore = Number(m.base_score ?? 0);
  const learningRate = Number(m.learning_rate ?? 1.0);
  if (!Number.isFinite(baseScore) || Math.abs(baseScore) > 20) {
    return { ok: false, error: "base_score inválido para gbdt_v1." };
  }
  if (!Number.isFinite(learningRate) || learningRate <= 0 || learningRate > 2.0) {
    return { ok: false, error: "learning_rate debe estar en (0, 2.0]." };
  }
  if (!Array.isArray(m.trees) || m.trees.length < 1 || m.trees.length > 250) {
    return { ok: false, error: "gbdt_v1 requiere entre 1 y 250 árboles." };
  }

  const cleanTrees: GbdtTree[] = [];
  for (let ti = 0; ti < m.trees.length; ti++) {
    const rawTree = m.trees[ti] as Record<string, unknown> | null;
    if (!rawTree || typeof rawTree !== "object" || !Array.isArray(rawTree.nodes)) {
      return { ok: false, error: `Árbol #${ti} malformado: falta arreglo 'nodes'.` };
    }
    if (rawTree.nodes.length < 1 || rawTree.nodes.length > 2048) {
      return { ok: false, error: `Árbol #${ti}: número de nodos fuera de rango (1..2048).` };
    }
    const cleanNodes: GbdtTreeNode[] = [];
    const nLen = rawTree.nodes.length;
    for (let ni = 0; ni < nLen; ni++) {
      const rn = rawTree.nodes[ni] as Record<string, unknown> | null;
      if (!rn || typeof rn !== "object") {
        return { ok: false, error: `Árbol #${ti} nodo #${ni} inválido.` };
      }
      const f = Math.trunc(Number(rn.f));
      if (!Number.isInteger(f) || f < -1 || f >= ML_FEATURE_NAMES.length) {
        return { ok: false, error: `Árbol #${ti} nodo #${ni}: índice de feature inválido.` };
      }
      if (f === -1) {
        const v = Number(rn.v);
        if (!Number.isFinite(v) || Math.abs(v) > 25) {
          return { ok: false, error: `Árbol #${ti} hoja #${ni}: valor fuera de rango [-25, 25].` };
        }
        cleanNodes.push({ f: -1, t: 0, l: -1, r: -1, v: roundNum(v, 6) });
      } else {
        const t = Number(rn.t);
        const l = Math.trunc(Number(rn.l));
        const r = Math.trunc(Number(rn.r));
        if (!Number.isFinite(t) || Math.abs(t) > 1000) {
          return { ok: false, error: `Árbol #${ti} nodo #${ni}: umbral inválido.` };
        }
        // Strictly forward-only child pointers guarantee an acyclic tree and O(depth) bounded execution
        if (!Number.isInteger(l) || !Number.isInteger(r) || l <= ni || l >= nLen || r <= ni || r >= nLen) {
          return { ok: false, error: `Árbol #${ti} nodo #${ni}: índices hijo inválidos o cíclicos.` };
        }
        cleanNodes.push({ f, t: roundNum(t, 6), l, r, v: 0 });
      }
    }
    cleanTrees.push({ nodes: cleanNodes });
  }

  baseArtifact.base_score = roundNum(baseScore, 6);
  baseArtifact.learning_rate = roundNum(learningRate, 6);
  baseArtifact.trees = cleanTrees;
  return { ok: true, artifact: baseArtifact };
}

/**
 * Pure arithmetic inference (< 1 ms) returning calibrated `P_ML(YES)` in `[0.01, 0.99]`.
 */
export function predictLocalMlProbYes(
  model: LocalMlModelArtifact | null | undefined,
  features: ReadonlyArray<number>
): number | null {
  if (!model || !Array.isArray(features) || features.length !== ML_FEATURE_NAMES.length) {
    return null;
  }
  if (model.kind === "logistic_v1") {
    const { means, stds, weights, bias } = model;
    if (!means || !stds || !weights || !Number.isFinite(bias)) return null;
    let z = Number(bias);
    for (let i = 0; i < ML_FEATURE_NAMES.length; i++) {
      const x = Number.isFinite(features[i]) ? features[i] : 0;
      const sd = stds[i] > 1e-9 ? stds[i] : 1;
      const zFeat = clamp((x - means[i]) / sd, -8, 8);
      z += weights[i] * zFeat;
    }
    return roundNum(clampProb(sigmoid(z)), 4);
  }

  if (model.kind === "gbdt_v1") {
    const trees = model.trees;
    if (!trees || trees.length === 0) return null;
    const lr = Number.isFinite(model.learning_rate) ? Number(model.learning_rate) : 1.0;
    let margin = Number.isFinite(model.base_score) ? Number(model.base_score) : 0;

    for (let ti = 0; ti < trees.length; ti++) {
      const nodes = trees[ti].nodes;
      let idx = 0;
      let steps = 0;
      while (idx >= 0 && idx < nodes.length && steps < 64) {
        const node = nodes[idx];
        if (node.f === -1) {
          margin += lr * node.v;
          break;
        }
        const x = Number.isFinite(features[node.f]) ? features[node.f] : 0;
        idx = x <= node.t ? node.l : node.r;
        steps++;
      }
    }
    return roundNum(clampProb(sigmoid(margin)), 4);
  }

  return null;
}

export interface TrainLogisticOptions {
  minSamples?: number;
  l2Lambda?: number;
  learningRate?: number;
  epochs?: number;
  blendWeight?: number;
  version?: string;
  /** When false (default), excludes imputed one-sided snapshots so the model trains only on executable two-sided/locked books. */
  includeImputed?: boolean;
}

export interface TrainLogisticResult {
  ok: boolean;
  artifact?: LocalMlModelArtifact;
  summary?: MlPublicModelSummary;
  validation_split?: {
    train_days: string[];
    validation_days: string[];
    train_rounds: number;
    validation_rounds: number;
  };
  error?: string;
}

/**
 * 1-click walk-forward L2 Logistic Regression trainer in pure TypeScript.
 * - Uses one valid resolved late snapshot per round and holds out complete Chicago-local days.
 * - Excludes imputed one-sided snapshots by default so the model trains strictly on executable books.
 * - Standardizes features strictly on the training fold to prevent lookahead leakage.
 * - Compares out-of-sample Brier score against the executable book midpoint.
 */
export function trainLogisticLocalMlModel(
  records: ReadonlyArray<MlDatasetRecord>,
  opts: TrainLogisticOptions = {}
): TrainLogisticResult {
  const minSamples = Math.max(20, Math.trunc(opts.minSamples ?? ML_MIN_SAMPLES_TO_TRAIN));
  const includeImputed = Boolean(opts.includeImputed);
  const labeled = selectLatestValidLateSnapshotPerRound(records, { excludeImputed: !includeImputed }).filter(
    (r) =>
      (r.outcome_yes === 0 || r.outcome_yes === 1) &&
      Array.isArray(r.features) &&
      r.features.length === ML_FEATURE_NAMES.length &&
      r.features.every(Number.isFinite) &&
      Number.isFinite(r.yes_mid_prob) &&
      (includeImputed || (r.quotes_imputed !== true && r.book_state !== "one_sided")) &&
      (r.book_state === "one_sided"
        ? Number(r.yes_mid_prob) > 0 && Number(r.yes_mid_prob) < 1
        : Number(r.yes_mid_prob) > 0.01)
  );

  if (labeled.length < minSamples) {
    return {
      ok: false,
      error: `Se necesitan al menos ${minSamples} rondas late liquidadas con libro ejecutable (actualmente hay ${labeled.length}).`,
    };
  }

  const split = splitMlRecordsByRoundAndDay(labeled);
  const trainSet = split.train;
  const valSet = split.validation;
  const nTotal = trainSet.length + valSet.length;
  const nVal = valSet.length;
  const nTrain = trainSet.length;
  if (nTrain < 20) {
    if (nTrain === 0 && nVal === 0 && split.validation_days.length === 1) {
      return {
        ok: false,
        error: `Solo hay 1 día calendario con rondas late ejecutables (${split.validation_days[0]}: ${labeled.length} rondas); se requieren al menos 2 días distintos para validación temporal por día (holdout).`,
      };
    }
    return {
      ok: false,
      error: `Muestras insuficientes para holdout temporal por día/ronda (train=${nTrain}, val=${nVal}).`,
    };
  }
  if (nVal < 10) {
    return {
      ok: false,
      error: `Holdout insuficiente por día/ronda (train=${nTrain}, val=${nVal}); no se permite dividir filas al azar.`,
    };
  }

  const trainYesCount = trainSet.reduce((acc, r) => acc + (r.outcome_yes === 1 ? 1 : 0), 0);
  if (trainYesCount < 3 || trainYesCount > nTrain - 3) {
    return {
      ok: false,
      error: "El dataset de entrenamiento está demasiado desbalanceado (necesita tanto liquidaciones YES como NO).",
    };
  }

  const d = ML_FEATURE_NAMES.length;
  const means = new Array<number>(d).fill(0);
  const sumSq = new Array<number>(d).fill(0);
  const stds = new Array<number>(d).fill(1);

  for (let i = 0; i < nTrain; i++) {
    const f = trainSet[i].features;
    for (let j = 0; j < d; j++) means[j] += f[j];
  }
  for (let j = 0; j < d; j++) means[j] /= nTrain;

  for (let i = 0; i < nTrain; i++) {
    const f = trainSet[i].features;
    for (let j = 0; j < d; j++) {
      const diff = f[j] - means[j];
      sumSq[j] += diff * diff;
    }
  }
  for (let j = 0; j < d; j++) {
    const variance = Math.max(0, sumSq[j] / Math.max(1, nTrain - 1));
    const sd = Math.sqrt(variance);
    stds[j] = sd > 1e-6 ? sd : 1;
  }

  const xTrain: number[][] = trainSet.map((r) =>
    r.features.map((v, j) => clamp((v - means[j]) / stds[j], -8, 8))
  );
  const yTrain: number[] = trainSet.map((r) => (r.outcome_yes === 1 ? 1 : 0));

  const weights = new Array<number>(d).fill(0);
  const priorP = clampProb(trainYesCount / nTrain);
  let bias = Math.log(priorP / (1 - priorP));

  const l2 = clamp(opts.l2Lambda ?? 0.12, 0.001, 10);
  const baseLr = clamp(opts.learningRate ?? 0.12, 0.005, 1.0);
  const epochs = Math.max(80, Math.min(1200, Math.trunc(opts.epochs ?? 450)));

  const gradW = new Array<number>(d).fill(0);
  for (let epoch = 0; epoch < epochs; epoch++) {
    gradW.fill(0);
    let gradB = 0;
    for (let i = 0; i < nTrain; i++) {
      let z = bias;
      const row = xTrain[i];
      for (let j = 0; j < d; j++) z += weights[j] * row[j];
      const err = sigmoid(z) - yTrain[i];
      gradB += err;
      for (let j = 0; j < d; j++) gradW[j] += err * row[j];
    }
    const lr = baseLr / (1 + epoch * 0.004);
    bias = clamp(bias - lr * (gradB / nTrain), -15, 15);
    for (let j = 0; j < d; j++) {
      const g = gradW[j] / nTrain + (l2 * weights[j]) / Math.max(1, Math.sqrt(nTrain));
      weights[j] = clamp(weights[j] - lr * g, -15, 15);
    }
  }

  // Evaluate strictly out-of-sample on the later chronological 25% fold
  let sumBrier = 0;
  let sumBaselineBrier = 0;
  let sumLogLoss = 0;
  let correct = 0;
  const yesMidIdx = ML_FEATURE_NAMES.indexOf("yes_mid_prob");

  for (let i = 0; i < valSet.length; i++) {
    const rec = valSet[i];
    const y = rec.outcome_yes === 1 ? 1 : 0;
    let z = bias;
    for (let j = 0; j < d; j++) {
      z += weights[j] * clamp((rec.features[j] - means[j]) / stds[j], -8, 8);
    }
    const p = clampProb(sigmoid(z));
    const pBase = clampProb(rec.features[yesMidIdx] ?? 0.5);
    sumBrier += (p - y) * (p - y);
    sumBaselineBrier += (pBase - y) * (pBase - y);
    sumLogLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    if ((p >= 0.5 ? 1 : 0) === y) correct++;
  }

  const valBrier = sumBrier / valSet.length;
  const baselineBrier = sumBaselineBrier / valSet.length;
  const valAccuracy = correct / valSet.length;
  const valLogloss = sumLogLoss / valSet.length;

  const nowIso = new Date().toISOString();
  const blendWeight = clamp(opts.blendWeight ?? ML_DEFAULT_BLEND_WEIGHT, 0.05, 0.5);

  const artifact: LocalMlModelArtifact = {
    id: `ml_web_${Date.now()}`,
    version: sanitizeSafeText(opts.version, 32, `web-${nTotal}r`),
    kind: "logistic_v1",
    source: "web",
    trained_at: nowIso,
    feature_names: [...ML_FEATURE_NAMES],
    blend_weight: roundNum(blendWeight, 3),
    train_samples: nTrain,
    val_samples: nVal,
    val_brier: roundNum(valBrier, 5),
    baseline_brier: roundNum(baselineBrier, 5),
    val_accuracy: roundNum(valAccuracy, 4),
    val_logloss: roundNum(valLogloss, 5),
    notes: `L2 Logistic; late, una ronda por muestra, holdout Chicago por día (${nTotal} rondas)`,
    means: means.map((v) => roundNum(v, 6)),
    stds: stds.map((v) => roundNum(v, 6)),
    weights: weights.map((v) => roundNum(v, 6)),
    bias: roundNum(bias, 6),
  };

  return {
    ok: true,
    artifact,
    summary: summarizeLocalMlModel(artifact),
    validation_split: {
      train_days: split.train_days,
      validation_days: split.validation_days,
      train_rounds: new Set(trainSet.map((r) => r.round_id || r.ticker)).size,
      validation_rounds: new Set(valSet.map((r) => r.round_id || r.ticker)).size,
    },
  };
}

/**
 * Extracts a safe public summary (metrics + top features) suitable for all authenticated users.
 */
export function summarizeLocalMlModel(model: LocalMlModelArtifact | null | undefined): MlPublicModelSummary | null {
  if (!model) return null;
  const totalSamples = model.train_samples + model.val_samples;
  const brierSkillPct =
    model.baseline_brier > 1e-6
      ? roundNum((1 - model.val_brier / model.baseline_brier) * 100, 2)
      : 0;

  let topFeatures: MlFeatureImportanceItem[] = [];
  if (model.kind === "logistic_v1" && Array.isArray(model.weights)) {
    topFeatures = ML_FEATURE_NAMES.map((name, i) => ({
      name,
      weight: roundNum(model.weights?.[i] ?? 0, 4),
    }))
      .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
      .slice(0, 5);
  } else if (model.kind === "gbdt_v1" && Array.isArray(model.trees)) {
    const counts = new Array<number>(ML_FEATURE_NAMES.length).fill(0);
    for (const t of model.trees) {
      for (const n of t.nodes) {
        if (n.f >= 0 && n.f < counts.length) counts[n.f]++;
      }
    }
    const totalSplits = counts.reduce((a, b) => a + b, 0) || 1;
    topFeatures = ML_FEATURE_NAMES.map((name, i) => ({
      name,
      weight: roundNum(counts[i] / totalSplits, 4),
    }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 5);
  }

  return {
    id: model.id,
    version: model.version,
    kind: model.kind,
    source: model.source,
    trained_at: model.trained_at,
    blend_weight: model.blend_weight,
    train_samples: model.train_samples,
    val_samples: model.val_samples,
    total_samples: totalSamples,
    val_brier: model.val_brier,
    baseline_brier: model.baseline_brier,
    brier_skill_pct: brierSkillPct,
    val_accuracy: model.val_accuracy,
    val_logloss: model.val_logloss,
    maturity_warning: totalSamples < ML_RECOMMENDED_SAMPLES,
    tree_count: model.kind === "gbdt_v1" ? model.trees?.length ?? 0 : 0,
    notes: model.notes || "",
    top_features: topFeatures,
  };
}

export interface MlConsensusEvaluation {
  mlProbYes: number | null;
  blendedFairProbYes: number;
  blendedEnsemble: number;
  blendApplied: boolean;
  blendWeight: number;
}

/**
 * Verifies whether a published Local ML model was trained on a phase compatible with `minutesLeft`.
 * Models trained strictly on `late` snapshots (`<= 1.5m`) extrapolate wildly at `minutes_left = 10..13`
 * (`zFeat = +8` out-of-distribution) and must NEVER inflate early/mid-round consensus probabilities.
 */
export function isLocalMlModelPhaseCompatible(
  model: Pick<LocalMlModelArtifact, "kind" | "notes" | "means" | "stds"> | null | undefined,
  minutesLeft?: number | null
): boolean {
  if (!model || minutesLeft === undefined || minutesLeft === null || !Number.isFinite(minutesLeft)) {
    return true;
  }
  const notesLower = String(model.notes || "").toLowerCase();
  const isNotesLateOnly = /\blate\b/.test(notesLower) && !/\ball[-_\s]?phases?\b/.test(notesLower);
  const isLogisticLateDistribution =
    model.kind === "logistic_v1" &&
    Array.isArray(model.means) &&
    Array.isArray(model.stds) &&
    model.means.length >= 2 &&
    model.stds.length >= 2 &&
    Number(model.means[1]) <= 2.2 &&
    Number(model.stds[1]) <= 1.0;

  if (isNotesLateOnly || isLogisticLateDistribution) {
    return minutesLeft <= 3.0;
  }
  return true;
}

/**
 * Integrates `ml_local` as the 6th probabilistic model into the consensus probability.
 * When `mlEnabled` is false, phase-incompatible (`late`-only model in early/mid rounds), or no model is published,
 * preserves the original probability 100% untouched.
 */
export function blendLocalMlIntoConsensus(params: {
  baseFairProbYes: number;
  baseEnsemble: number;
  mlProbYes: number | null;
  mlEnabled: boolean;
  blendWeight: number;
  skipBlend?: boolean;
  model?: Pick<LocalMlModelArtifact, "kind" | "notes" | "means" | "stds"> | null;
  minutesLeft?: number | null;
}): MlConsensusEvaluation {
  const {
    baseFairProbYes,
    baseEnsemble,
    mlProbYes,
    mlEnabled,
    blendWeight,
    skipBlend = false,
    model,
    minutesLeft,
  } = params;
  const phaseCompatible = isLocalMlModelPhaseCompatible(model, minutesLeft);
  if (!mlEnabled || skipBlend || !phaseCompatible || mlProbYes === null || !Number.isFinite(mlProbYes)) {
    return {
      mlProbYes,
      blendedFairProbYes: roundNum(clampProb(baseFairProbYes), 4),
      blendedEnsemble: roundNum(clampProb(baseEnsemble), 4),
      blendApplied: false,
      blendWeight: 0,
    };
  }
  const w = clamp(blendWeight, 0.05, 0.5);
  const blendedEnsemble = clampProb((1 - w) * baseEnsemble + w * mlProbYes);
  const blendedFair = clampProb((1 - w) * baseFairProbYes + w * mlProbYes);
  return {
    mlProbYes: roundNum(clampProb(mlProbYes), 4),
    blendedFairProbYes: roundNum(blendedFair, 4),
    blendedEnsemble: roundNum(blendedEnsemble, 4),
    blendApplied: true,
    blendWeight: w,
  };
}

export interface MlEvFilterResult {
  allowed: boolean;
  mlSideProb: number;
  mlEdgeCents: number;
  reason: string | null;
}

/**
 * +EV agreement filter for the 6th ML model.
 * Blocks an entry only when `ml_local` strongly contradicts the proposed side after Kalshi fees
 * (`mlEdgeCents < -2.0c` or `mlSideProb < 0.42` on a mid/favorite contract), without ever bypassing
 * Stop Loss, Target Shield, Kalshi fee math, or Endgame 1:30.
 */
export function evaluateLocalMlEvFilter(params: {
  side: "yes" | "no";
  mlProbYes: number | null;
  askCents: number | null;
  feeCents: number;
  mlEnabled: boolean;
  isEndgameHarvest?: boolean;
}): MlEvFilterResult {
  const { side, mlProbYes, askCents, feeCents, mlEnabled, isEndgameHarvest = false } = params;
  if (!mlEnabled || isEndgameHarvest || mlProbYes === null || askCents === null || !Number.isFinite(askCents)) {
    return { allowed: true, mlSideProb: 0.5, mlEdgeCents: 0, reason: null };
  }
  const mlSideProb = side === "yes" ? clampProb(mlProbYes) : clampProb(1 - mlProbYes);
  const mlEdgeCents = roundNum(mlSideProb * 100 - askCents - Math.max(0, feeCents), 1);

  if (mlEdgeCents < -2.0) {
    return {
      allowed: false,
      mlSideProb: roundNum(mlSideProb, 4),
      mlEdgeCents,
      reason: `Filtro ML Local (+EV): el 6.º modelo estima ${(mlSideProb * 100).toFixed(1)}% para ${side.toUpperCase()} vs Ask ${askCents}¢ (EV ML ${mlEdgeCents.toFixed(1)}¢).`,
    };
  }
  if (askCents >= 45 && mlSideProb < 0.42) {
    return {
      allowed: false,
      mlSideProb: roundNum(mlSideProb, 4),
      mlEdgeCents,
      reason: `Filtro ML Local (concordancia): baja probabilidad ML (${(mlSideProb * 100).toFixed(1)}%) para comprar ${side.toUpperCase()} a ${askCents}¢.`,
    };
  }
  return {
    allowed: true,
    mlSideProb: roundNum(mlSideProb, 4),
    mlEdgeCents,
    reason: null,
  };
}

function escapeCsvCell(val: unknown): string {
  const raw = val === null || val === undefined ? "" : String(val);
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) on non-numeric strings
  const isNumeric = /^-?\d+(?:\.\d+)?$/.test(raw);
  const safe = !isNumeric && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export const ML_DATASET_CSV_HEADERS: readonly string[] = [
  "id",
  "captured_at",
  "ticker",
  "series_ticker",
  "round_id",
  "round_sequence",
  "round_started_at",
  "round_start_unknown",
  "phase_bucket",
  "seconds_left",
  "spot_strike_distance",
  "target_price",
  "yes_is_above",
  "spot_price",
  ...ML_FEATURE_NAMES,
  "yes_bid",
  "yes_ask",
  "no_bid",
  "no_ask",
  "yes_ask_implied_prob",
  "no_ask_implied_prob",
  "yes_mid_prob",
  "no_mid_prob",
  "yes_spread_cents",
  "no_spread_cents",
  "spread_cents",
  "executable_price_cents",
  "executable_yes_cents",
  "executable_no_cents",
  "top_yes_bid_depth",
  "top_yes_ask_depth",
  "top_no_bid_depth",
  "top_no_ask_depth",
  "recent_trade_flow",
  "fair_yes_cents",
  "fair_no_cents",
  "net_ev_yes_cents",
  "net_ev_no_cents",
  "day_of_week",
  "chicago_session",
  "day_volatility_pct",
  "day_volatility_sample_minutes",
  "regime",
  "last_price_cents",
  "book_state",
  "quotes_imputed",
  "imputation_source",
  "price_valid",
  "invalid_reason",
  "quote_source",
  "decision_evaluation",
  "linked_trade_ids",
  "execution_events",
  "weekend_timezone",
  "prob_ensemble",
  "prob_gbm_classic",
  "prob_parkinson_drift",
  "prob_student_t_jumps",
  "prob_mean_reversion_ou",
  "bot_decision",
  "outcome_yes",
  "resolved_at",
  "resolution_source",
];

/** Formats a single ML dataset record as an escaped CSV line (no trailing newline). */
export function formatMlDatasetCsvRow(r: MlDatasetRecord): string {
  const row = [
    r.id,
    r.captured_at,
    r.ticker,
    r.series_ticker,
    r.round_id ?? r.ticker,
    r.round_sequence ?? "",
    r.round_started_at ?? "",
    r.round_start_unknown ? 1 : "",
    r.phase_bucket,
    r.seconds_left ?? "",
    r.spot_strike_distance ?? "",
    r.target_price,
    r.yes_is_above ? 1 : 0,
    r.spot_price,
    ...ML_FEATURE_NAMES.map((_, i) => r.features[i] ?? 0),
    r.yes_bid ?? "",
    r.yes_ask ?? "",
    r.no_bid ?? "",
    r.no_ask ?? "",
    r.yes_ask_implied_prob ?? "",
    r.no_ask_implied_prob ?? "",
    r.yes_mid_prob ?? "",
    r.no_mid_prob ?? "",
    r.yes_spread_cents ?? "",
    r.no_spread_cents ?? "",
    r.spread_cents ?? "",
    r.executable_price_cents ?? "",
    r.executable_yes_cents ?? "",
    r.executable_no_cents ?? "",
    r.top_yes_bid_depth ?? "",
    r.top_yes_ask_depth ?? "",
    r.top_no_bid_depth ?? "",
    r.top_no_ask_depth ?? "",
    r.recent_trade_flow ?? "",
    r.fair_yes_cents ?? "",
    r.fair_no_cents ?? "",
    r.net_ev_yes_cents ?? "",
    r.net_ev_no_cents ?? "",
    r.day_of_week ?? "",
    r.chicago_session ?? "",
    r.day_volatility_pct ?? "",
    r.day_volatility_sample_minutes ?? "",
    r.regime ?? "",
    r.last_price_cents ?? "",
    r.book_state ?? "",
    r.quotes_imputed === undefined ? "" : r.quotes_imputed ? 1 : 0,
    r.imputation_source ?? "",
    r.price_valid === undefined ? "" : r.price_valid ? 1 : 0,
    r.invalid_reason ?? "",
    r.quote_source ?? "",
    r.decision_evaluation ? JSON.stringify(r.decision_evaluation) : "",
    JSON.stringify(r.linked_trade_ids ?? []),
    JSON.stringify(r.execution_events ?? []),
    "America/Chicago",
    r.model_probs.ensemble,
    r.model_probs.gbm_classic,
    r.model_probs.parkinson_drift,
    r.model_probs.student_t_jumps,
    r.model_probs.mean_reversion_ou,
    r.bot_decision,
    r.outcome_yes === null ? "" : r.outcome_yes,
    r.resolved_at ?? "",
    r.resolution_source ?? "",
  ];
  return row.map(escapeCsvCell).join(",");
}

/**
 * Exports collected 15-minute market snapshots as a clean CSV ready for Google Colab or pandas.
 */
export function formatMlDatasetCsv(records: ReadonlyArray<MlDatasetRecord>): string {
  const lines = [ML_DATASET_CSV_HEADERS.join(",")];
  for (const r of records) {
    lines.push(formatMlDatasetCsvRow(r));
  }
  return lines.join("\n") + "\n";
}

/**
 * Generates a self-contained Google Colab Jupyter Notebook (`.ipynb`) that trains both
 * a calibrated L2 Logistic model (`logistic_v1`) and a LightGBM GBDT ensemble (`gbdt_v1`)
 * on `kalshi_ml_dataset.csv` with chronological walk-forward validation and downloads
 * `kalshi_local_ml_model.json` ready for 1-click upload back into Kalshi Quant Pro.
 */
export function buildColabNotebookJson(): string {
  const featureListPy = JSON.stringify([...ML_FEATURE_NAMES]);
  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python", version: "3.10.0" },
      colab: { name: "kalshi_15m_local_ml_trainer.ipynb", provenance: [] },
    },
    cells: [
      {
        cell_type: "markdown",
        metadata: {},
        source: [
          "# Kalshi Quant Pro — Entrenador ML Gratuito (15m Binary Markets)\n",
          "\n",
          "Este cuaderno entrena gratis un modelo probabilístico calibrado con los snapshots reales de 15 minutos exportados desde tu plataforma (`kalshi_ml_dataset.csv`) y genera `kalshi_local_ml_model.json` listo para importar en **Perfiles & IA → Motor ML Local Gratuito**.\n",
          "\n",
          "- **Solo usa capturas late válidas, una por ronda**, para hacer coincidir entrenamiento y uso endgame.\n",
          "- **Holdout de días completos de America/Chicago** y sin `round_id` compartidos; no se permite split aleatorio por filas.\n",
          "- **Compara Brier Score fuera de muestra** frente al midpoint real bid/ask de Kalshi.\n",
          "- Soporta **LightGBM (`gbdt_v1`)** y **Regresión Logística L2 (`logistic_v1`)**.\n",
        ],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          "%pip install --quiet lightgbm scikit-learn pandas numpy\n",
          "import json, math, datetime\n",
          "import numpy as np\n",
          "import pandas as pd\n",
          "from sklearn.linear_model import LogisticRegression\n",
          "from sklearn.preprocessing import StandardScaler\n",
          "from sklearn.metrics import brier_score_loss, log_loss, accuracy_score\n",
          "import lightgbm as lgb\n",
          "from google.colab import files\n",
          "\n",
          `FEATURE_NAMES = ${featureListPy}\n`,
          "print('Sube tu archivo kalshi_ml_dataset.csv descargado desde Kalshi Quant Pro:')\n",
          "uploaded = files.upload()\n",
          "csv_name = next(iter(uploaded.keys()))\n",
          "df = pd.read_csv(csv_name)\n",
          "df = df[(df['outcome_yes'].isin([0, 1])) & (df['price_valid'] == 1) & (df['phase_bucket'] == 'late')].copy()\n",
          "df['captured_at'] = pd.to_datetime(df['captured_at'], utc=True, errors='coerce')\n",
          "df = df.sort_values(['captured_at', 'round_sequence']).drop_duplicates('round_id', keep='last').reset_index(drop=True)\n",
          "df['chicago_day'] = df['captured_at'].dt.tz_convert('America/Chicago').dt.strftime('%Y-%m-%d')\n",
          "yes_rate = float(df['outcome_yes'].mean()) if len(df) > 0 else 0.0\n",
          "print(f'Rondas etiquetadas válidas: {len(df)} | Tasa YES: {yes_rate:.1%}')\n",
          "assert len(df) >= 40, 'Necesitas al menos 40 rondas late liquidadas con libro válido.'\n",
        ],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          "# Holdout de días completos de Chicago; ampliar validation si una ronda cruza medianoche.\n",
          "days = sorted(df['chicago_day'].dropna().unique())\n",
          "assert len(days) >= 2, 'Se necesitan al menos dos días Chicago para validar sin fuga.'\n",
          "n_val_days = max(1, int(np.ceil(len(days) * 0.25)))\n",
          "validation_days = set(days[-n_val_days:])\n",
          "train_days = set(days[:-n_val_days])\n",
          "while True:\n",
          "    train_rounds = set(df.loc[df['chicago_day'].isin(train_days), 'round_id'])\n",
          "    val_rounds = set(df.loc[df['chicago_day'].isin(validation_days), 'round_id'])\n",
          "    overlap = train_rounds & val_rounds\n",
          "    if not overlap: break\n",
          "    move_days = set(df.loc[df['round_id'].isin(overlap), 'chicago_day']) & train_days\n",
          "    if not move_days: break\n",
          "    train_days -= move_days\n",
          "    validation_days |= move_days\n",
          "train_df = df[df['chicago_day'].isin(train_days)].copy()\n",
          "val_df = df[df['chicago_day'].isin(validation_days)].copy()\n",
          "assert not (set(train_df['round_id']) & set(val_df['round_id'])), 'Fuga de round_id entre train y validation.'\n",
          "assert len(train_df) >= 20 and len(val_df) >= 10, 'Holdout agrupado insuficiente; no uses split aleatorio.'\n",
          "\n",
          "X_train = train_df[FEATURE_NAMES].astype(float).fillna(0.0).values\n",
          "y_train = train_df['outcome_yes'].astype(int).values\n",
          "X_val = val_df[FEATURE_NAMES].astype(float).fillna(0.0).values\n",
          "y_val = val_df['outcome_yes'].astype(int).values\n",
          "p_book_val = np.clip(val_df['yes_mid_prob'].astype(float).values, 0.01, 0.99)\n",
          "baseline_brier = float(brier_score_loss(y_val, p_book_val))\n",
          "\n",
          "# 1) Modelo Regresión Logística L2\n",
          "scaler = StandardScaler()\n",
          "X_train_s = scaler.fit_transform(X_train)\n",
          "X_val_s = scaler.transform(X_val)\n",
          "lr_model = LogisticRegression(C=0.5, max_iter=500)\n",
          "lr_model.fit(X_train_s, y_train)\n",
          "p_lr = np.clip(lr_model.predict_proba(X_val_s)[:, 1], 0.01, 0.99)\n",
          "brier_lr = float(brier_score_loss(y_val, p_lr))\n",
          "\n",
          "# 2) Modelo LightGBM compacto (árboles conservadores para evitar sobreajuste)\n",
          "lgb_model = lgb.LGBMClassifier(\n",
          "    n_estimators=45,\n",
          "    learning_rate=0.05,\n",
          "    num_leaves=7,\n",
          "    max_depth=3,\n",
          "    min_child_samples=max(10, len(train_df) // 12),\n",
          "    subsample=0.8,\n",
          "    colsample_bytree=0.8,\n",
          "    reg_lambda=2.0,\n",
          "    random_state=42,\n",
          "    verbosity=-1,\n",
          ")\n",
          "lgb_model.fit(X_train, y_train)\n",
          "p_lgb = np.clip(lgb_model.predict_proba(X_val)[:, 1], 0.01, 0.99)\n",
          "brier_lgb = float(brier_score_loss(y_val, p_lgb))\n",
          "\n",
          "print(f'Baseline Kalshi Book Brier : {baseline_brier:.5f}')\n",
          "print(f'Logistic L2 OOS Brier      : {brier_lr:.5f} | Acc: {accuracy_score(y_val, p_lr >= 0.5):.1%}')\n",
          "print(f'LightGBM GBDT OOS Brier    : {brier_lgb:.5f} | Acc: {accuracy_score(y_val, p_lgb >= 0.5):.1%}')\n",
        ],
      },
      {
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          "# Serializador seguro de árboles LightGBM al formato gbdt_v1 (DAG acíclico)\n",
          "LEAF_IDX = -1\n",
          "def convert_lgb_tree(tree_structure):\n",
          "    nodes = []\n",
          "    def visit(node):\n",
          "        idx = len(nodes)\n",
          "        if 'leaf_value' in node:\n",
          "            nodes.append({'f': LEAF_IDX, 't': 0.0, 'l': LEAF_IDX, 'r': LEAF_IDX, 'v': round(float(node['leaf_value']), 6)})\n",
          "            return idx\n",
          "        nodes.append({'f': int(node['split_feature']), 't': round(float(node['threshold']), 6), 'l': LEAF_IDX, 'r': LEAF_IDX, 'v': 0.0})\n",
          "        left_idx = visit(node['left_child'])\n",
          "        right_idx = visit(node['right_child'])\n",
          "        nodes[idx]['l'] = left_idx\n",
          "        nodes[idx]['r'] = right_idx\n",
          "        return idx\n",
          "    visit(tree_structure)\n",
          "    return {'nodes': nodes}\n",
          "\n",
          "now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()\n",
          "use_lgb = brier_lgb <= brier_lr\n",
          "\n",
          "if use_lgb:\n",
          "    dump = lgb_model.booster_.dump_model()\n",
          "    trees = [convert_lgb_tree(t['tree_structure']) for t in dump['tree_info']]\n",
          "    artifact = {\n",
          "        'id': f'ml_colab_lgb_{int(datetime.datetime.now().timestamp())}',\n",
          "        'version': f'colab-lgb-{len(df)}r',\n",
          "        'kind': 'gbdt_v1',\n",
          "        'source': 'colab',\n",
          "        'trained_at': now_iso,\n",
          "        'feature_names': FEATURE_NAMES,\n",
          "        'blend_weight': 0.22,\n",
          "        'train_samples': int(len(train_df)),\n",
          "        'val_samples': int(len(val_df)),\n",
          "        'val_brier': round(brier_lgb, 5),\n",
          "        'baseline_brier': round(baseline_brier, 5),\n",
          "        'val_accuracy': round(float(accuracy_score(y_val, p_lgb >= 0.5)), 4),\n",
          "        'val_logloss': round(float(log_loss(y_val, p_lgb, labels=[0, 1])), 5),\n",
          "        'notes': f'LightGBM Colab ({len(trees)} arboles, {len(df)} rondas)',\n",
          "        'base_score': 0.0,\n",
          "        'learning_rate': 1.0,\n",
          "        'trees': trees,\n",
          "    }\n",
          "else:\n",
          "    artifact = {\n",
          "        'id': f'ml_colab_lr_{int(datetime.datetime.now().timestamp())}',\n",
          "        'version': f'colab-lr-{len(df)}r',\n",
          "        'kind': 'logistic_v1',\n",
          "        'source': 'colab',\n",
          "        'trained_at': now_iso,\n",
          "        'feature_names': FEATURE_NAMES,\n",
          "        'blend_weight': 0.20,\n",
          "        'train_samples': int(len(train_df)),\n",
          "        'val_samples': int(len(val_df)),\n",
          "        'val_brier': round(brier_lr, 5),\n",
          "        'baseline_brier': round(baseline_brier, 5),\n",
          "        'val_accuracy': round(float(accuracy_score(y_val, p_lr >= 0.5)), 4),\n",
          "        'val_logloss': round(float(log_loss(y_val, p_lr, labels=[0, 1])), 5),\n",
          "        'notes': f'Logistic L2 Colab ({len(df)} rondas)',\n",
          "        'means': [round(float(x), 6) for x in scaler.mean_],\n",
          "        'stds': [round(float(x if x > 1e-6 else 1.0), 6) for x in scaler.scale_],\n",
          "        'weights': [round(float(x), 6) for x in lr_model.coef_[0]],\n",
          "        'bias': round(float(lr_model.intercept_[0]), 6),\n",
          "    }\n",
          "\n",
          "out_name = 'kalshi_local_ml_model.json'\n",
          "with open(out_name, 'w', encoding='utf-8') as f:\n",
          "    json.dump(artifact, f, indent=2)\n",
          "kind_label = artifact['kind']\n",
          "ver_label = artifact['version']\n",
          "print(f'Modelo ganador exportado: {kind_label} ({ver_label}) -> {out_name}')\n",
          "files.download(out_name)\n",
        ],
      },
    ],
  };
  return JSON.stringify(notebook, null, 2);
}
