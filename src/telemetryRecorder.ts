export type TelemetrySource =
  | "web_ui"
  | "api_http"
  | "kalshi_api"
  | "coinbase_api"
  | "gemini_ai"
  | "bot_engine"
  | "system";

export type TelemetryLevel = "ACTION" | "INFO" | "WARN" | "ERROR";

export interface TelemetryEventRecord {
  id: number;
  created_at: string;
  source: TelemetrySource;
  level: TelemetryLevel;
  user_id: number | null;
  user_email: string;
  action: string;
  target: string;
  ok: boolean;
  status_code: number | null;
  latency_ms: number | null;
  summary: string;
  input?: any;
  result?: any;
  error_raw?: string | null;
  context?: Record<string, any> | null;
}

export interface TelemetryQueryFilter {
  limit?: number;
  level?: string;
  source?: string;
  user_id?: number | null;
  only_errors?: boolean;
  q?: string;
}

const SENSITIVE_KEY_RE =
  /(password|pass_hash|private_key|privateKeyPem|cdp_private_key|key_pem|api_key|secret|totp|cookie|authorization|signature|session|token_jwk|vapid_private|bot_token|telegram_bot_token|access_token|auth_token|jwt|bearer)/i;
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const PEM_ESCAPED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\s"']*-----END [A-Z0-9 ]*PRIVATE KEY-----/gi;
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_HEADER_RE = /\b(Authorization\s*[:=]\s*Bearer|Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const LONG_BASE64_BLOB_RE = /(?<![A-Za-z0-9/_.-])[A-Za-z0-9+/_-]{72,}={0,2}(?![A-Za-z0-9/_.-])/g;
const TELEGRAM_TOKEN_VALUE_RE = /(?:bot)?\d{6,15}:[A-Za-z0-9_-]{25,}/g;

export function sanitizeTelemetryString(val: string, maxLen = 1800): string {
  if (!val) return "";
  let cleaned = String(val)
    .replace(PEM_BLOCK_RE, "[REDACTED_PEM_KEY]")
    .replace(PEM_ESCAPED_RE, "[REDACTED_PEM_KEY]")
    .replace(JWT_TOKEN_RE, "[REDACTED_JWT]")
    .replace(BEARER_HEADER_RE, "$1 [REDACTED_TOKEN]")
    .replace(TELEGRAM_TOKEN_VALUE_RE, "[REDACTED_TELEGRAM_TOKEN]")
    .replace(LONG_BASE64_BLOB_RE, (match) =>
      /^\/?(?:trade-api|api)\/v\d+\//i.test(match) ? match : "[REDACTED_B64_SECRET]"
    );
  if (cleaned.length > maxLen) {
    cleaned = `${cleaned.slice(0, maxLen)}… [truncated ${cleaned.length - maxLen} chars]`;
  }
  return cleaned;
}

export function sanitizeTelemetryPayload(value: any, depth = 0): any {
  if (value === null || value === undefined) return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return sanitizeTelemetryString(value, depth === 0 ? 2200 : 1200);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeTelemetryString(value.message || String(value), 2000),
      stack: value.stack ? sanitizeTelemetryString(value.stack.split("\n").slice(0, 6).join("\n"), 1200) : undefined,
    };
  }
  if (depth >= 5) {
    return "[MaxDepth]";
  }
  if (Array.isArray(value)) {
    const maxItems = 25;
    const sliced = value.slice(0, maxItems).map((item) => sanitizeTelemetryPayload(item, depth + 1));
    if (value.length > maxItems) {
      sliced.push(`[+${value.length - maxItems} more items]`);
    }
    return sliced;
  }
  if (typeof value === "object") {
    const out: Record<string, any> = {};
    const keys = Object.keys(value);
    const maxKeys = 45;
    for (let i = 0; i < Math.min(keys.length, maxKeys); i++) {
      const k = keys[i];
      if (SENSITIVE_KEY_RE.test(k) && typeof value[k] !== "boolean") {
        const raw = value[k];
        out[k] = raw ? "[REDACTED]" : "";
      } else {
        out[k] = sanitizeTelemetryPayload(value[k], depth + 1);
      }
    }
    if (keys.length > maxKeys) {
      out.__truncated_keys = keys.length - maxKeys;
    }
    return out;
  }
  return String(value);
}

export function shouldTagDemoNoiseInLive(params: {
  isDemoMode: boolean;
  mainBotMode: string;
  silenceEnabled: boolean;
  statusCode?: number | null;
  degradedFallback?: boolean;
  ok?: boolean;
}): boolean {
  if (!params.isDemoMode || !params.silenceEnabled) return false;
  if (String(params.mainBotMode || "").toLowerCase() !== "live") return false;
  if (params.degradedFallback) return true;
  const code = params.statusCode !== undefined && params.statusCode !== null ? Number(params.statusCode) : null;
  if (code === 500 || code === 502 || code === 503 || code === 504 || code === 429) return true;
  if (params.ok === false && (code === null || code === 0 || code >= 500)) return true;
  return false;
}

export function isDemoNoiseTelemetryEvent(r: TelemetryEventRecord): boolean {
  return Boolean(r.context && r.context.demo_noise === true);
}

export function filterTelemetryRecords(
  records: ReadonlyArray<TelemetryEventRecord>,
  filter: TelemetryQueryFilter = {}
): TelemetryEventRecord[] {
  const limit = Math.max(1, Math.min(1500, Math.trunc(Number(filter.limit || 200))));
  const levelUp = String(filter.level || "").trim().toUpperCase();
  const sourceLow = String(filter.source || "").trim().toLowerCase();
  const uidFilter =
    filter.user_id !== undefined && filter.user_id !== null && Number.isFinite(Number(filter.user_id)) && Number(filter.user_id) > 0
      ? Math.trunc(Number(filter.user_id))
      : null;
  const onlyErrors = Boolean(filter.only_errors) || levelUp === "ERRORS_ONLY";
  const qLow = String(filter.q || "").trim().toLowerCase();

  const out: TelemetryEventRecord[] = [];
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    const demoNoise = isDemoNoiseTelemetryEvent(r);
    if (uidFilter !== null && r.user_id !== uidFilter) continue;
    if (onlyErrors) {
      if (demoNoise || (r.ok && r.level !== "ERROR" && r.level !== "WARN")) continue;
    } else if (levelUp === "DEMO_NOISE") {
      if (!demoNoise) continue;
    } else if (!levelUp || levelUp === "ALL") {
      // Keep default LIVE view free of silenced [DEMO] noise unless explicitly searched
      if (demoNoise && !qLow.includes("demo")) continue;
    } else {
      if (levelUp === "ERROR" && (demoNoise || (r.level !== "ERROR" && r.ok))) continue;
      if (levelUp === "WARN_ERROR" && (demoNoise || (r.level !== "ERROR" && r.level !== "WARN" && r.ok))) continue;
      if (levelUp !== "ERROR" && levelUp !== "WARN_ERROR" && (demoNoise || r.level !== levelUp)) continue;
    }
    if (sourceLow && sourceLow !== "all" && r.source !== sourceLow) continue;
    if (qLow) {
      const hay = `${r.action} ${r.target} ${r.summary} ${r.user_email} ${r.error_raw || ""} ${r.status_code ?? ""} ${demoNoise ? "demo_noise" : ""}`.toLowerCase();
      if (!hay.includes(qLow)) continue;
    }
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

export function computeTelemetryStats(records: ReadonlyArray<TelemetryEventRecord>) {
  let total = records.length;
  let errors = 0;
  let warnings = 0;
  let demoNoiseCount = 0;
  const bySource: Record<string, { total: number; errors: number }> = {
    web_ui: { total: 0, errors: 0 },
    api_http: { total: 0, errors: 0 },
    kalshi_api: { total: 0, errors: 0 },
    gemini_ai: { total: 0, errors: 0 },
    bot_engine: { total: 0, errors: 0 },
    system: { total: 0, errors: 0 },
  };
  let lastError: TelemetryEventRecord | null = null;

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const isNoise = isDemoNoiseTelemetryEvent(r);
    if (isNoise) demoNoiseCount++;
    const isErr = !isNoise && (!r.ok || r.level === "ERROR");
    if (isErr) {
      errors++;
      lastError = r;
    } else if (!isNoise && r.level === "WARN") {
      warnings++;
    }
    if (!bySource[r.source]) {
      bySource[r.source] = { total: 0, errors: 0 };
    }
    bySource[r.source].total++;
    if (isErr) bySource[r.source].errors++;
  }

  return {
    total,
    errors,
    warnings,
    demo_noise: demoNoiseCount,
    by_source: bySource,
    last_error: lastError,
  };
}

/**
 * Builds a structured Markdown + JSON forensic report explicitly designed to be pasted into an AI assistant
 * so the AI sees 100% of:
 * 1) Current live system/account/Kalshi/Gemini state
 * 2) Focal error(s) with raw wire payloads & context snapshot
 * 3) Chronological sequence of web clicks, API calls, Kalshi/Gemini responses, and bot actions surrounding the error
 */
export function buildTelemetryAiFeedbackMarkdown(params: {
  appVersion: string;
  generatedAt?: string;
  focusMode: "latest_error" | "full_panorama" | "single_event";
  focalEventId?: number | null;
  allRecords: ReadonlyArray<TelemetryEventRecord>;
  liveSystemSnapshot?: Record<string, any> | null;
  maxTimelineEvents?: number;
}): { markdown: string; focalEvent: TelemetryEventRecord | null; includedCount: number; errorsCount: number } {
  const genIso = params.generatedAt || new Date().toISOString();
  const records = params.allRecords;
  const maxTimeline = Math.max(10, Math.min(120, params.maxTimelineEvents ?? 45));

  let focal: TelemetryEventRecord | null = null;
  if (params.focalEventId) {
    focal = records.find((r) => r.id === params.focalEventId) || null;
  }
  if (!focal && (params.focusMode === "latest_error" || params.focusMode === "single_event")) {
    for (let i = records.length - 1; i >= 0; i--) {
      if (!isDemoNoiseTelemetryEvent(records[i]) && (!records[i].ok || records[i].level === "ERROR")) {
        focal = records[i];
        break;
      }
    }
  }

  let timelineSlice: TelemetryEventRecord[] = [];
  const liveTimelinePool =
    params.focusMode === "single_event" && focal && isDemoNoiseTelemetryEvent(focal)
      ? records
      : records.filter((r) => !isDemoNoiseTelemetryEvent(r));
  if (focal && params.focusMode !== "full_panorama") {
    const idx = liveTimelinePool.findIndex((r) => r.id === focal!.id);
    if (idx >= 0) {
      const start = Math.max(0, idx - Math.floor(maxTimeline * 0.7));
      const end = Math.min(liveTimelinePool.length, idx + Math.ceil(maxTimeline * 0.3) + 1);
      timelineSlice = liveTimelinePool.slice(start, end);
    } else {
      timelineSlice = liveTimelinePool.slice(-maxTimeline);
    }
  } else {
    timelineSlice = liveTimelinePool.slice(-maxTimeline);
  }

  const demoNoiseCount = records.filter((r) => isDemoNoiseTelemetryEvent(r)).length;
  const recentErrors = records.filter((r) => !isDemoNoiseTelemetryEvent(r) && (!r.ok || r.level === "ERROR")).slice(-10);
  const lines: string[] = [];

  lines.push(`# REPORTE FORENSE DE TELEMETRÍA WEB & API — KALSHI QUANT PRO (${params.appVersion})`);
  lines.push(
    `Generado: ${genIso} | Modo reporte: ${params.focusMode} | Eventos analizados: ${timelineSlice.length} (de ${records.length} en memoria${demoNoiseCount > 0 ? ` · demo_noise=${demoNoiseCount}` : ""})`
  );
  lines.push(``);

  if (params.liveSystemSnapshot) {
    lines.push(`## 1. ESTADO ACTUAL DEL SISTEMA, SALDO KALSHI Y SALUD DE APIS`);
    lines.push("```json");
    lines.push(JSON.stringify(sanitizeTelemetryPayload(params.liveSystemSnapshot), null, 2));
    lines.push("```");
    lines.push(``);

    const acctState = params.liveSystemSnapshot.admin_account_state || {};
    const funnelBlock = params.liveSystemSnapshot.automaton_funnel ?? acctState.automaton_funnel ?? null;
    const bottleneckBlock = params.liveSystemSnapshot.bottleneck_telemetry ?? acctState.bottleneck_telemetry ?? null;
    if (funnelBlock || bottleneckBlock) {
      lines.push(`## 1B. EMBUDO 15M & CUELLOS DE BOTELLA (SMART MAKER / IOC / ANTI-SLIPPAGE)`);
      lines.push("```json");
      lines.push(
        JSON.stringify(
          sanitizeTelemetryPayload({
            automaton_funnel: funnelBlock,
            bottleneck_telemetry: bottleneckBlock,
          }),
          null,
          2
        )
      );
      lines.push("```");
      lines.push(``);
    }
  }

  if (focal) {
    lines.push(`## 2. EVENTO / ERROR FOCAL (#${focal.id} · ${focal.source.toUpperCase()} · ${focal.level})`);
    lines.push(`- **Fecha UTC:** ${focal.created_at}`);
    lines.push(`- **Usuario:** ${focal.user_email} (ID #${focal.user_id ?? "N/A"})`);
    lines.push(`- **Acción:** \`${focal.action}\` | **Objetivo:** \`${focal.target || "-"}\``);
    lines.push(`- **Estado:** ok=${focal.ok} | HTTP=${focal.status_code ?? "N/A"} | Latencia=${focal.latency_ms ?? "N/A"}ms`);
    lines.push(`- **Resumen:** ${focal.summary}`);
    if (focal.error_raw) {
      lines.push(`- **Error Crudo (Sin Filtrar):** \`${focal.error_raw}\``);
    }
    lines.push("```json");
    lines.push(
      JSON.stringify(
        sanitizeTelemetryPayload({
          input: focal.input ?? null,
          result: focal.result ?? null,
          error_raw: focal.error_raw ?? null,
          context_at_moment_of_event: focal.context ?? null,
        }),
        null,
        2
      )
    );
    lines.push("```");
    lines.push(``);
  }

  if (recentErrors.length > 0) {
    const upSec = Number(params.liveSystemSnapshot?.uptime_sec ?? 0);
    const genMs = Date.parse(genIso) || Date.now();
    const bootMs = upSec > 0 ? genMs - upSec * 1000 : 0;
    const currentBootErrs = bootMs > 0 ? recentErrors.filter((e) => (Date.parse(e.created_at) || 0) >= bootMs) : recentErrors;
    lines.push(
      `## 3. ÚLTIMOS ERRORES REGISTRADOS (${recentErrors.length} total · ${currentBootErrs.length} en sesión actual tras último reinicio)`
    );
    for (const errEv of recentErrors) {
      const evMs = Date.parse(errEv.created_at) || 0;
      const bootTag = bootMs > 0 ? (evMs >= bootMs ? "[SESIÓN ACTUAL]" : "[HISTÓRICO PRE-REINICIO]") : "";
      lines.push(
        `- **${bootTag ? `${bootTag} ` : ""}[#${errEv.id} ${errEv.created_at}] [${errEv.source}] \`${errEv.action}\` (${errEv.target || "-"})** → HTTP ${errEv.status_code ?? "-"}: ${errEv.summary}${
          errEv.error_raw && errEv.error_raw !== errEv.summary ? ` | Raw: \`${errEv.error_raw}\`` : ""
        }`
      );
    }
    lines.push(``);
  }

  lines.push(`## 4. SECUENCIA CRONOLÓGICA COMPLETA (ACCIÓN -> INPUT -> RESULTADO)`);
  lines.push("```json");
  lines.push(
    JSON.stringify(
      timelineSlice.map((ev) => ({
        id: ev.id,
        ts: ev.created_at,
        src: ev.source,
        lvl: ev.level,
        ok: ev.ok,
        http: ev.status_code,
        ms: ev.latency_ms,
        action: ev.action,
        target: ev.target,
        summary: ev.summary,
        error_raw: ev.error_raw || undefined,
        demo_noise: isDemoNoiseTelemetryEvent(ev) ? true : undefined,
        input: ev.input !== undefined ? ev.input : undefined,
        result: ev.result !== undefined ? ev.result : undefined,
        context: !isDemoNoiseTelemetryEvent(ev) && (!ev.ok || ev.level === "ERROR") ? ev.context : undefined,
      })),
      null,
      2
    )
  );
  lines.push("```");

  return {
    markdown: lines.join("\n"),
    focalEvent: focal,
    includedCount: timelineSlice.length,
    errorsCount: recentErrors.length,
  };
}
