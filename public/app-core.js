    function canRunBackgroundNetPoll(force = false) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        STATE.netOffline = true;
        const latEl = document.getElementById("hdrLatency");
        if (latEl) latEl.textContent = tr("Sin red...", "Offline...");
        return false;
      }
      if (!force && STATE.netFailStreak > 0 && Date.now() < STATE.nextNetRetryAt) {
        return false;
      }
      return true;
    }

    function markNetPollSuccess() {
      if (STATE.netFailStreak > 0 || STATE.netOffline) {
        STATE.netFailStreak = 0;
        STATE.netOffline = false;
        STATE.nextNetRetryAt = 0;
      }
    }

    function markNetPollFailure() {
      STATE.netFailStreak = Math.min(8, (STATE.netFailStreak || 0) + 1);
      const backoffMs = Math.min(15000, 1500 * Math.pow(2, Math.min(STATE.netFailStreak - 1, 3)));
      STATE.nextNetRetryAt = Date.now() + backoffMs;
      const latEl = document.getElementById("hdrLatency");
      if (latEl && STATE.netFailStreak >= 2) {
        latEl.textContent = tr("Reconectando...", "Reconnecting...");
      }
    }

    let tvChart = null;
    let candleSeries = null;
    let liveBaselineSeries = null;
    let ema5Series = null;
    let ema15Series = null;
    let vwapSeries = null;
    let strikeLine = null;
    let liveStrikeLine = null;

    function tr(es, en) {
      return STATE.lang === "en" ? en : es;
    }

    function esc(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    // ================= MIRRORED CLIENT-SIDE NUMERIC VALIDATION (ES/EN COMMA & DOT) =================

    const CLIENT_CONFIG_NUMERIC_SPECS = {
      ai_min_confidence: { kind: "float", min: 40, max: 95, decimals: 1, es: "Confianza mínima IA (%)", en: "Min AI confidence (%)" },
      poll_interval_sec: { kind: "float", min: 0.5, max: 300, decimals: 1, es: "Escaneo rápido (seg)", en: "Fast scan interval (s)" },
      maker_timeout_sec: { kind: "float", min: 2, max: 30, decimals: 1, es: "Timeout Maker (seg)", en: "Maker timeout (s)" },
      ioc_fallback_max_drift_cents: { kind: "int", min: 0, max: 2, decimals: 0, es: "Drift máx fallback IOC (¢)", en: "IOC fallback max drift (¢)" },
      reentry_cooldown_sec: { kind: "int", min: 0, max: 900, decimals: 0, es: "Cooldown re-entrada (seg)", en: "Re-entry cooldown (s)" },
      max_total_open_positions: { kind: "int", min: 1, max: 30, decimals: 0, es: "Máx posiciones simultáneas", en: "Max simultaneous positions" },
      min_edge_cents: { kind: "float", min: 1, max: 40, decimals: 2, es: "Edge mínimo (¢)", en: "Min edge (¢)" },
      max_spread_cents: { kind: "int", min: 1, max: 30, decimals: 0, es: "Spread máximo (¢)", en: "Max spread (¢)" },
      min_price_cents: { kind: "int", min: 1, max: 98, decimals: 0, es: "Precio mínimo (¢)", en: "Min price (¢)" },
      max_price_cents: { kind: "int", min: 2, max: 99, decimals: 0, es: "Precio máximo (¢)", en: "Max price (¢)" },
      min_minutes_left: { kind: "float", min: 0, max: 14.5, decimals: 2, es: "Minutos mínimos", en: "Min minutes left" },
      max_minutes_left: { kind: "float", min: 0.5, max: 15, decimals: 2, es: "Minutos máximos", en: "Max minutes left" },
      tp_cents: { kind: "int", min: 0, max: 90, decimals: 0, es: "Take Profit (¢)", en: "Take Profit (¢)" },
      sl_cents: { kind: "int", min: 0, max: 90, decimals: 0, es: "Stop Loss (¢)", en: "Stop Loss (¢)" },
      endgame_size_mult: { kind: "float", min: 0.5, max: 4.0, decimals: 2, es: "Escala capital Bloque Ganado (x)", en: "Endgame size multiplier (x)" },
      order_size_pct: { kind: "float", min: 0.25, max: 50, decimals: 2, es: "% Saldo / Orden", en: "Order size (%)" },
      order_size_usd: { kind: "float", min: 1, max: 25000, decimals: 2, es: "Monto fijo USD ($)", en: "Fixed USD size ($)" },
      max_order_usd: { kind: "float", min: 1, max: 25000, decimals: 2, es: "Tope máx / orden ($)", en: "Max order cap ($)" },
      contracts_per_trade: { kind: "int", min: 1, max: 50000, decimals: 0, es: "Contratos base", en: "Base contracts" },
      kelly_fraction: { kind: "float", min: 0.05, max: 0.5, decimals: 3, es: "Fracción Kelly", en: "Kelly fraction" },
      max_book_impact_cents: { kind: "int", min: 0, max: 5, decimals: 0, es: "Impacto máx libro (¢)", en: "Max book impact (¢)" },
      max_trades_per_market: { kind: "int", min: 1, max: 10, decimals: 0, es: "Tope tratos / 15m", en: "Max trades / 15m" },
      max_daily_trades_per_series: { kind: "int", min: 1, max: 200, decimals: 0, es: "Máx tratos / serie día", en: "Max daily trades / series" },
      max_daily_spend_usd: { kind: "float", min: 0, max: 1000000, decimals: 2, es: "Gasto diario máx ($)", en: "Max daily spend ($)" },
      max_daily_loss_usd: { kind: "float", min: 0, max: 1000000, decimals: 2, es: "Pérdida diaria máx ($)", en: "Max daily loss ($)" },
      max_daily_profit_usd: { kind: "float", min: 0, max: 1000000, decimals: 2, es: "Meta ganancia día ($)", en: "Daily profit goal ($)" },
      min_atr_pct: { kind: "float", min: 0.005, max: 2.0, decimals: 4, es: "ATR mín (%)", en: "Min ATR (%)" },
      max_atr_pct: { kind: "float", min: 0, max: 5.0, decimals: 4, es: "ATR máx (%)", en: "Max ATR (%)" },
      trade_start_hour: { kind: "int", min: 0, max: 23, decimals: 0, es: "Hora inicio", en: "Start hour" },
      trade_end_hour: { kind: "int", min: 0, max: 23, decimals: 0, es: "Hora fin", en: "End hour" },
      rsi_oversold: { kind: "float", min: 5, max: 49, decimals: 2, es: "RSI sobreventa", en: "RSI oversold" },
      rsi_overbought: { kind: "float", min: 51, max: 95, decimals: 2, es: "RSI sobrecompra", en: "RSI overbought" },
      midround_min_minutes: { kind: "float", min: 2.0, max: 12.0, decimals: 2, es: "Corte mín Mid-Round (min)", en: "Mid-Round cutoff (min)" },
      midround_min_strike_atr: { kind: "float", min: 0.05, max: 2.5, decimals: 3, es: "Colchón Strike Mid-Round (×ATR)", en: "Mid-Round Strike cushion (×ATR)" },
      trailing_lock_activate_usd: { kind: "float", min: 0, max: 50000, decimals: 2, es: "Activación Candado Ganancias ($)", en: "Trailing Lock activation ($)" },
      trailing_lock_keep_pct: { kind: "float", min: 20, max: 95, decimals: 1, es: "Porcentaje guardado Candado (%)", en: "Trailing Lock keep (%)" },
      parity_arb_max_combined_cents: { kind: "int", min: 85, max: 98, decimals: 0, es: "Tope Paridad YES+NO (¢)", en: "Parity YES+NO cap (¢)" },
      parity_arb_allocation_pct: { kind: "float", min: 5, max: 40, decimals: 1, es: "Bolsa Arbitraje Paridad (%)", en: "Parity Arb Allocation (%)" },
      edge_min_maker_cents: { kind: "float", min: 1, max: 40, decimals: 2, es: "Edge mín Maker (¢)", en: "Min Maker edge (¢)" },
      edge_min_taker_cents: { kind: "float", min: 1, max: 40, decimals: 2, es: "Edge mín Taker (¢)", en: "Min Taker edge (¢)" },
      anti_slippage_min_edge_cents: { kind: "float", min: 0, max: 40, decimals: 2, es: "Edge mín anti-slippage (¢)", en: "Anti-slippage min edge (¢)" },
      price_floor_maker_cents: { kind: "int", min: 1, max: 98, decimals: 0, es: "Piso de precio Maker (¢)", en: "Maker price floor (¢)" },
      price_floor_taker_cents: { kind: "int", min: 1, max: 98, decimals: 0, es: "Piso de precio Taker (¢)", en: "Taker price floor (¢)" },
      panic_threshold_cents: { kind: "float", min: 1, max: 30, decimals: 1, es: "Umbral sacudida Panic-Fade (¢)", en: "Panic-Fade shakeout threshold (¢)" },
      panic_window_sec: { kind: "int", min: 5, max: 120, decimals: 0, es: "Ventana Panic-Fade (seg)", en: "Panic-Fade window (s)" },
      panic_min_time_remaining_sec: { kind: "int", min: 60, max: 720, decimals: 0, es: "Tiempo mínimo restante Panic-Fade (seg)", en: "Panic-Fade min time remaining (s)" },
      cooldown_markets_after_loss: { kind: "int", min: 0, max: 20, decimals: 0, es: "Cooldown mercados tras pérdida", en: "Cooldown markets after loss" },
      shadow_vpin_toxic_threshold: { kind: "float", min: 0.4, max: 0.95, decimals: 2, es: "Umbral toxicidad VPIN Shadow", en: "Shadow VPIN toxic threshold" },
      shadow_maker_queue_penetration_cents: { kind: "int", min: 0, max: 3, decimals: 0, es: "Penetración cola Maker Shadow (¢)", en: "Shadow Maker queue penetration (¢)" },
    };

    function roundCleanClient(val, decimals = 4) {
      if (!Number.isFinite(val) || val === 0) return 0;
      const d = Math.max(0, Math.min(8, Math.trunc(decimals)));
      if (d === 0) {
        const r = Math.round(val);
        return r === 0 ? 0 : r;
      }
      const f = Math.pow(10, d);
      const r = Math.round((val + Math.sign(val) * 1e-12) * f) / f;
      return r === 0 ? 0 : Number(r.toFixed(d));
    }

    function parseStrictNumberClient(raw, opts = {}) {
      const label = tr(opts.es || opts.label || "Valor", opts.en || opts.label || "Value");
      const kind = opts.kind === "int" ? "int" : "float";
      if (raw === null || raw === undefined || typeof raw === "boolean" || typeof raw === "object") {
        return { ok: false, value: NaN, error: tr(`${label}: ingresa un número válido.`, `${label}: enter a valid number.`) };
      }
      const s = String(raw).trim();
      if (!s) {
        return { ok: false, value: NaN, error: tr(`${label}: el campo no puede estar vacío.`, `${label}: field cannot be empty.`) };
      }
      if (s.length > 32) {
        return { ok: false, value: NaN, error: tr(`${label}: valor demasiado largo.`, `${label}: value too long.`) };
      }
      if (kind === "int") {
        if (!/^-?\d+$/.test(s)) {
          return { ok: false, value: NaN, error: tr(`${label}: debe ser un número entero sin decimales.`, `${label}: must be a whole integer without decimals.`) };
        }
      } else if (!/^-?\d+(?:[.,]\d+)?$/.test(s)) {
        return {
          ok: false,
          value: NaN,
          error: tr(`${label}: formato inválido (usa punto o coma decimal, ej. 3.9 o 3,9).`, `${label}: invalid number (use dot or comma decimal, e.g. 3.9).`),
        };
      }
      const n = Number(s.replace(",", "."));
      if (!Number.isFinite(n) || Math.abs(n) > 1_000_000_000) {
        return { ok: false, value: NaN, error: tr(`${label}: número fuera de límite.`, `${label}: number out of bounds.`) };
      }
      const clean = kind === "int" ? (Math.trunc(n) === 0 ? 0 : Math.trunc(n)) : roundCleanClient(n, opts.decimals ?? 4);
      if (opts.min !== undefined && clean < opts.min - 1e-9) {
        return {
          ok: false,
          value: NaN,
          error: opts.max !== undefined
            ? tr(`${label} fuera de rango (${opts.min} a ${opts.max}).`, `${label} out of range (${opts.min} to ${opts.max}).`)
            : tr(`${label} debe ser ≥ ${opts.min}.`, `${label} must be ≥ ${opts.min}.`),
        };
      }
      if (opts.max !== undefined && clean > opts.max + 1e-9) {
        return {
          ok: false,
          value: NaN,
          error: opts.min !== undefined
            ? tr(`${label} fuera de rango (${opts.min} a ${opts.max}).`, `${label} out of range (${opts.min} to ${opts.max}).`)
            : tr(`${label} debe ser ≤ ${opts.max}.`, `${label} must be ≤ ${opts.max}.`),
        };
      }
      return { ok: true, value: clean, normalizedStr: String(clean) };
    }

    function markInputValidationError(el) {
      if (!el) return;
      el.classList.add("border-rose-500", "ring-1", "ring-rose-500/50");
      try {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.focus();
      } catch {}
    }

    function clearInputValidationError(el) {
      if (!el || !el.classList) return;
      el.classList.remove("border-rose-500", "ring-1", "ring-rose-500/50");
    }

    function validateAndNormalizeConfigForm() {
      const values = {};
      for (const [key, spec] of Object.entries(CLIENT_CONFIG_NUMERIC_SPECS)) {
        const el = document.getElementById("cfg_" + key);
        if (!el) continue;
        clearInputValidationError(el);
        const res = parseStrictNumberClient(el.value, spec);
        if (!res.ok) {
          markInputValidationError(el);
          return { ok: false, error: res.error, values };
        }
        el.value = res.normalizedStr;
        values[key] = res.value;
      }
      if (values.min_price_cents >= values.max_price_cents) {
        markInputValidationError(document.getElementById("cfg_min_price_cents"));
        return {
          ok: false,
          error: tr("Precio Mín (¢) debe ser menor que Precio Máx (¢).", "Min Price (¢) must be less than Max Price (¢)."),
          values,
        };
      }
      if (values.min_minutes_left >= values.max_minutes_left) {
        markInputValidationError(document.getElementById("cfg_min_minutes_left"));
        return {
          ok: false,
          error: tr("Minutos Mín debe ser menor que Minutos Máx.", "Min Minutes must be less than Max Minutes."),
          values,
        };
      }
      if (values.max_atr_pct > 0 && values.min_atr_pct > values.max_atr_pct) {
        markInputValidationError(document.getElementById("cfg_min_atr_pct"));
        return {
          ok: false,
          error: tr("ATR Mín (%) no puede ser mayor que ATR Máx (%).", "Min ATR (%) cannot exceed Max ATR (%)."),
          values,
        };
      }
      if (
        values.price_floor_maker_cents !== undefined &&
        values.price_floor_taker_cents !== undefined &&
        values.price_floor_maker_cents > values.price_floor_taker_cents
      ) {
        markInputValidationError(document.getElementById("cfg_price_floor_maker_cents"));
        return {
          ok: false,
          error: tr(
            "Piso de precio Maker (¢) no puede ser mayor que Piso Taker (¢).",
            "Maker price floor (¢) cannot exceed Taker price floor (¢)."
          ),
          values,
        };
      }
      if (
        values.rsi_oversold !== undefined &&
        values.rsi_overbought !== undefined &&
        values.rsi_oversold >= values.rsi_overbought
      ) {
        markInputValidationError(document.getElementById("cfg_rsi_oversold"));
        return {
          ok: false,
          error: tr(
            "RSI Sobreventa debe ser menor que RSI Sobrecompra.",
            "RSI Oversold must be less than RSI Overbought."
          ),
          values,
        };
      }
      const blockedHoursEl = document.getElementById("cfg_blocked_hours_by_series");
      if (blockedHoursEl) {
        clearInputValidationError(blockedHoursEl);
        const rawBlocked = String(blockedHoursEl.value || "").trim();
        if (rawBlocked) {
          try {
            const parsed = JSON.parse(rawBlocked);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              markInputValidationError(blockedHoursEl);
              return {
                ok: false,
                error: tr(
                  'Horas bloqueadas por serie debe ser un objeto JSON válido (ej. {"KXBTC15M":[2,3]}).',
                  'Blocked hours by series must be a valid JSON object (e.g. {"KXBTC15M":[2,3]}).'
                ),
                values,
              };
            }
          } catch {
            markInputValidationError(blockedHoursEl);
            return {
              ok: false,
              error: tr(
                'Horas bloqueadas por serie contiene JSON inválido (ej. {"KXBTC15M":[2,3]}).',
                'Blocked hours by series contains invalid JSON (e.g. {"KXBTC15M":[2,3]}).'
              ),
              values,
            };
          }
        }
      }
      return { ok: true, values };
    }

    function scrollToConfigSection(sectionId) {
      const target = document.getElementById(sectionId);
      if (!target) return;
      if (target.tagName === "DETAILS") target.open = true;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    function initNumericInputsUx() {
      if (window.__kalshiNumericUxBound) return;
      window.__kalshiNumericUxBound = true;
      document.addEventListener("keydown", (ev) => {
        const el = ev.target;
        if (!el || el.tagName !== "INPUT") return;
        const im = String(el.getAttribute("inputmode") || "");
        if (im !== "decimal" && im !== "numeric") return;
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        if (ev.key === "e" || ev.key === "E" || ev.key === "+") {
          ev.preventDefault();
        }
        if (im === "numeric" && (ev.key === "." || ev.key === ",")) {
          ev.preventDefault();
        }
      });
      document.addEventListener("paste", (ev) => {
        const el = ev.target;
        if (!el || el.tagName !== "INPUT") return;
        const im = String(el.getAttribute("inputmode") || "");
        if (im !== "decimal" && im !== "numeric") return;
        const clip = ev.clipboardData?.getData("text");
        if (typeof clip !== "string") return;
        ev.preventDefault();
        let cleaned = clip.trim().replace(/^[$€£\s]+|[%\s¢]+$/g, "");
        if (im === "decimal" && /^-?\d+,\d+$/.test(cleaned)) {
          cleaned = cleaned.replace(",", ".");
        }
        const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
        const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
        el.value = el.value.slice(0, start) + cleaned + el.value.slice(end);
        clearInputValidationError(el);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
      document.addEventListener("input", (ev) => {
        const el = ev.target;
        if (el && el.tagName === "INPUT") clearInputValidationError(el);
      });
    }

    // ================= STYLED MESSAGES & ERROR SANITIZER =================

    function sanitizeErrorText(raw) {
      let s = String(raw ?? "").trim();
      if (!s) return tr("Ocurrió un error inesperado.", "An unexpected error occurred.");
      const jsonIdx = s.indexOf("{");
      if (jsonIdx !== -1 && s.includes("}")) {
        try {
          const parsed = JSON.parse(s.slice(jsonIdx));
          const inner = parsed?.error?.message || parsed?.message || parsed?.error?.code || parsed?.code;
          if (inner && typeof inner === "string") s = inner;
        } catch {}
      }
      const lower = s.toLowerCase();
      if (lower.includes("kalshi shard #")) {
        return s;
      }
      if (lower.includes("kalshi") && lower.includes("429")) {
        return tr("Límite temporal de peticiones en Kalshi (429). Reintenta en 2 segundos.", "Temporary Kalshi API rate limit (429). Retry in 2 seconds.");
      }
      if (lower.includes("gasto mensual") || lower.includes("monthly spending cap") || lower.includes("ai.studio/spend")) {
        return tr(
          "Tu proyecto de Google AI Studio alcanzó su tope de gasto mensual (429). Súbelo en ai.studio/spend o usa 'Auto-Seleccionar Mejor Perfil' (0 cuota).",
          "Your Google AI Studio project reached its monthly spend cap (429). Raise it at ai.studio/spend or use 'Auto-Select Best Profile' (0 quota)."
        );
      }
      if (lower.includes("429") || lower.includes("resource_exhausted") || lower.includes("cuota")) {
        return tr("Límite de cuota temporal alcanzado en Gemini (429). Usa 'Auto-Seleccionar Mejor Perfil' (0 cuota) o vincula Tier 1 en Google AI Studio.", "Temporary Gemini quota limit reached (429). Use 'Auto-Select Best Profile' (0 quota) or enable Tier 1 in Google AI Studio.");
      }
      if (lower.includes("503") || lower.includes("high demand") || lower.includes("unavailable") || lower.includes("overloaded")) {
        return tr("El servicio IA está saturado temporalmente (503). Reintenta en unos segundos.", "AI service is temporarily busy (503). Please retry in a few seconds.");
      }
      if (lower.includes("timeout") || lower.includes("timed out")) {
        return tr("Tiempo de espera agotado temporalmente. Reintenta en unos segundos.", "Request timed out temporarily. Please retry in a few seconds.");
      }
      if (lower.includes("colateral disponible insuficiente")) {
        return s;
      }
      if (lower.includes("insufficient_balance") || lower.includes("insufficient funds")) {
        return tr("Saldo insuficiente en tu cuenta Kalshi para ejecutar esta orden.", "Insufficient balance in your Kalshi account for this order.");
      }
      if (lower.includes("unauthorized") || lower.includes("401")) {
        return tr("Credenciales de Kalshi inválidas o expiradas. Revisa tu API Key ID y Clave PEM.", "Invalid or expired Kalshi credentials. Check your API Key ID and PEM Key.");
      }
      if (s.length > 260) s = s.slice(0, 257) + "...";
      return s;
    }

    function getToneConfig(tone) {
      const configs = {
        ok: {
          title: tr("Completado", "Success"),
          toneCls: "msg-tone-ok",
          titleCls: "msg-title-ok",
          iconCls: "msg-icon-ok",
          barBg: "bg-emerald-400",
          svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M4.5 12.75l6 6 9-13.5"/>',
        },
        err: {
          title: tr("Atención / Error", "Error"),
          toneCls: "msg-tone-err",
          titleCls: "msg-title-err",
          iconCls: "msg-icon-err",
          barBg: "bg-rose-400",
          svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"/>',
        },
        warn: {
          title: tr("Aviso", "Notice"),
          toneCls: "msg-tone-warn",
          titleCls: "msg-title-warn",
          iconCls: "msg-icon-warn",
          barBg: "bg-amber-400",
          svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>',
        },
        info: {
          title: tr("Información", "Info"),
          toneCls: "msg-tone-info",
          titleCls: "msg-title-info",
          iconCls: "msg-icon-info",
          barBg: "bg-sky-400",
          svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z"/>',
        },
      };
      return configs[tone] || configs.info;
    }

    // ================= SILENT FORENSIC WEB TELEMETRY COLLECTOR (ADMIN FEEDBACK) =================
    const _teleQueue = [];
    let _teleFlushTimer = null;

    function _getUiSnapshotForTelemetry() {
      try {
        return {
          view: STATE.view || "command",
          mode: STATE.mode,
          series: STATE.series,
          ticker: STATE.copilot?.ticker || STATE.live?.market_data?.ticker || "",
          displayed_balance: document.getElementById("hdrBalance")?.textContent?.trim() || "",
          displayed_today_spend: document.getElementById("hdrDailySpend")?.textContent?.trim() || "",
          yes_bid: STATE.copilot?.yes_bid ?? null,
          yes_ask: STATE.copilot?.yes_ask ?? null,
          no_bid: STATE.copilot?.no_bid ?? null,
          no_ask: STATE.copilot?.no_ask ?? null,
          order_action: STATE.orderAction,
          order_unit: STATE.manualOrderUnit,
          order_type: document.getElementById("ordType")?.value || "",
          order_size_input: document.getElementById("ordContracts")?.value || "",
          order_price_input: document.getElementById("ordPrice")?.value || "",
          strategy_mode: STATE.strategyMode,
          prob_model: STATE.probModel,
          multi_15m: STATE.multiSeriesScan,
          enabled_series_count: Array.isArray(STATE.enabledSeries) ? STATE.enabledSeries.length : 1,
        };
      } catch {
        return {};
      }
    }

    function _flushClientTelemetry() {
      _teleFlushTimer = null;
      if (!_teleQueue.length) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (STATE.netFailStreak >= 2 && Date.now() < STATE.nextNetRetryAt) return;
      const batch = _teleQueue.splice(0, 15);
      fetch("/api/telemetry/client", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: batch }),
        keepalive: true,
      }).catch(() => {});
    }

    function recordClientTelemetry(action, summary, opts = {}) {
      try {
        _teleQueue.push({
          action: String(action || "UI_EVENT").slice(0, 120),
          target: String(opts.target || STATE.copilot?.ticker || STATE.series || "").slice(0, 100),
          level: opts.level || "ACTION",
          ok: opts.ok !== undefined ? Boolean(opts.ok) : opts.level !== "ERROR",
          summary: String(summary || action).slice(0, 480),
          error_raw: opts.error_raw ? String(opts.error_raw).slice(0, 1500) : undefined,
          ui_state: _getUiSnapshotForTelemetry(),
        });
        if (_teleQueue.length > 50) {
          _teleQueue.splice(0, _teleQueue.length - 50);
        }
        if (_teleQueue.length >= 6 || opts.level === "ERROR") {
          if (_teleFlushTimer) clearTimeout(_teleFlushTimer);
          _flushClientTelemetry();
        } else if (!_teleFlushTimer) {
          _teleFlushTimer = setTimeout(_flushClientTelemetry, 900);
        }
      } catch {}
    }

    let _lastUiClickSig = "";
    let _lastUiClickAt = 0;
    if (!window.__kqClickTelemetryBound) {
      window.__kqClickTelemetryBound = true;
      document.addEventListener("click", (ev) => {
        try {
          if (ev.isTrusted === false) return;
          const btn = ev.target?.closest?.("button, a[href]");
          if (!btn) return;
          const label = (btn.textContent || btn.getAttribute("aria-label") || btn.id || "Botón").replace(/\s+/g, " ").trim().slice(0, 70);
          const onclickAttr = (btn.getAttribute("onclick") || "").split("(")[0].trim();
          if (!label && !onclickAttr) return;
          const act = onclickAttr ? `UI_CLICK ${onclickAttr}` : "UI_CLICK";
          const sig = `${act}|${label}|${btn.id || ""}`;
          const nowMs = Date.now();
          if (sig === _lastUiClickSig && nowMs - _lastUiClickAt < 250) return;
          _lastUiClickSig = sig;
          _lastUiClickAt = nowMs;
          recordClientTelemetry(
            act,
            `Clic en "${label || onclickAttr}"`,
            { level: "ACTION", ok: true }
          );
        } catch {}
      }, { capture: true, passive: true });
    }

    window.addEventListener("error", (ev) => {
      recordClientTelemetry(
        "JS_RUNTIME_ERROR",
        ev?.message || "Error JS en navegador",
        {
          level: "ERROR",
          ok: false,
          target: ev?.filename ? `${ev.filename.split("/").pop()}:${ev.lineno || 0}` : "window",
          error_raw: ev?.error?.stack || ev?.message || "window.onerror",
        }
      );
    });

    window.addEventListener("unhandledrejection", (ev) => {
      const reason = ev?.reason?.message || String(ev?.reason || "Unhandled Promise Rejection");
      recordClientTelemetry("JS_UNHANDLED_REJECTION", reason, {
        level: "ERROR",
        ok: false,
        error_raw: ev?.reason?.stack || reason,
      });
    });

    function showToast(msg, tone = "info", customTitle = null) {
      const el = document.getElementById("toastBar");
      if (!el) return;
      const cfg = getToneConfig(tone);
      const clean = tone === "err" ? sanitizeErrorText(msg) : String(msg ?? "");
      if (tone === "err" || tone === "warn") {
        recordClientTelemetry(
          tone === "err" ? "UI_TOAST_ERROR" : "UI_TOAST_WARN",
          clean,
          {
            level: tone === "err" ? "ERROR" : "WARN",
            ok: tone !== "err",
            error_raw: String(msg ?? ""),
          }
        );
      }
      const title = customTitle || cfg.title;
      const duration = tone === "err" || tone === "warn" ? 7000 : 4500;
      el.className = "msg-toast " + cfg.toneCls;
      el.innerHTML = `
        <div class="flex items-start gap-2.5">
          <span class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${cfg.iconCls}">
            <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4">${cfg.svg}</svg>
          </span>
          <div class="min-w-0 flex-1">
            <div class="text-[11px] font-mono font-bold uppercase tracking-wider ${cfg.titleCls}">${esc(title)}</div>
            <div class="text-xs font-medium msg-body-text leading-relaxed mt-0.5 break-words">${esc(clean)}</div>
          </div>
          <button type="button" onclick="document.getElementById('toastBar').classList.add('hidden')" class="h-6 w-6 shrink-0 rounded-md msg-close-btn text-xs font-bold cursor-pointer" aria-label="Cerrar">✕</button>
        </div>
      `;
      el.classList.remove("hidden");
      clearTimeout(el._timer);
      el._timer = setTimeout(() => el.classList.add("hidden"), duration);
    }

    function setInlineNotice(el, tone, msg) {
      if (!el) return;
      const cfg = getToneConfig(tone);
      const clean = tone === "err" ? sanitizeErrorText(msg) : String(msg ?? "");
      if (tone === "err" || tone === "warn") {
        const normSig = `${tone}::${clean.replace(/\d+m\s*\d+s/g, "<timer>").replace(/\d+s/g, "<sec>")}`;
        if (el._lastTeleSig !== normSig) {
          el._lastTeleSig = normSig;
          recordClientTelemetry(
            tone === "err" ? `UI_INLINE_ERROR (${el.id || "box"})` : `UI_INLINE_WARN (${el.id || "box"})`,
            clean,
            {
              level: tone === "err" ? "ERROR" : "WARN",
              ok: tone !== "err",
              error_raw: String(msg ?? ""),
            }
          );
        }
      } else {
        el._lastTeleSig = "";
      }
      el.className = "msg-inline flex items-start gap-2.5 text-xs leading-snug " + cfg.toneCls;
      el.innerHTML = `
        <span class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${cfg.iconCls} mt-0.5">
          <svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4">${cfg.svg}</svg>
        </span>
        <span class="font-mono text-[11px] font-medium msg-body-text break-words flex-1">${esc(clean)}</span>
      `;
      el.classList.remove("hidden");
    }

    function showTopFlash(msg, tone = "ok") {
      const fc = document.getElementById("flashContainer");
      if (!fc) return;
      const cfg = getToneConfig(tone);
      const clean = tone === "err" ? sanitizeErrorText(msg) : String(msg ?? "");
      const durationMs = tone === "err" ? 8000 : 4500;
      const id = "flash_" + Date.now();
      fc.innerHTML = `
        <div id="${id}" class="relative overflow-hidden msg-banner ${cfg.toneCls} transition-all duration-300">
          <div class="flex items-start justify-between gap-3">
            <div class="flex items-start gap-2.5 min-w-0">
              <span class="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${cfg.iconCls}">
                <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4">${cfg.svg}</svg>
              </span>
              <div class="min-w-0">
                <div class="text-[11px] font-mono font-bold uppercase tracking-wider ${cfg.titleCls}">${esc(cfg.title)}</div>
                <div class="text-xs font-semibold msg-body-text leading-relaxed mt-0.5 break-words">${esc(clean)}</div>
              </div>
            </div>
            <button type="button" onclick="dismissTopFlash('${id}')" class="h-6 w-6 shrink-0 rounded-md msg-close-btn text-xs font-bold cursor-pointer" aria-label="Cerrar">✕</button>
          </div>
          <div class="absolute bottom-0 left-0 right-0 h-1 bg-black/40">
            <div class="h-full ${cfg.barBg} flash-progress-bar" style="animation-duration: ${durationMs}ms;"></div>
          </div>
        </div>
      `;
      const card = document.getElementById(id);
      if (!card) return;
      let timer = setTimeout(() => dismissTopFlash(id), durationMs);
      card.addEventListener("mouseenter", () => {
        clearTimeout(timer);
        const bar = card.querySelector(".flash-progress-bar");
        if (bar) bar.style.animationPlayState = "paused";
      });
      card.addEventListener("mouseleave", () => {
        const bar = card.querySelector(".flash-progress-bar");
        if (bar) bar.style.animationPlayState = "running";
        timer = setTimeout(() => dismissTopFlash(id), 2500);
      });
    }

    function dismissTopFlash(id) {
      const card = document.getElementById(id);
      if (!card) return;
      card.style.opacity = "0";
      card.style.transform = "translateY(-6px)";
      setTimeout(() => {
        if (card.parentNode) card.parentNode.removeChild(card);
      }, 280);
    }

    function confirmKillSwitch(btn) {
      if (btn.dataset.armed === "1") {
        btn.form?.submit();
        return;
      }
      btn.dataset.armed = "1";
      const orig = btn.textContent;
      btn.textContent = tr("Confirmar Kill Switch", "Confirm Kill Switch");
      btn.className = "w-full py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold transition-colors cursor-pointer";
      showToast(tr("Pulsa de nuevo en los próximos 5s para ejecutar Kill Switch (detener bot + cancelar órdenes pendientes; las posiciones abiertas se mantienen).", "Click again within 5s to execute Kill Switch (stop bot + cancel resting orders; open positions remain until closed)."), "warn");
      setTimeout(() => {
        btn.dataset.armed = "0";
        btn.textContent = orig;
        btn.className = "w-full py-1.5 rounded-md bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[11px] font-semibold transition-colors cursor-pointer";
      }, 5000);
    }

    // ================= CONTEXTUAL "?" HELP MODAL =================

    const HELP_TOPICS = {
      chart: {
        es: {
          title: "Gráfica en Vivo 1m + Strike de la Ronda",
          body: "Muestra el precio real en tiempo real de cualquiera de los 30 mercados de 15m (Cripto 24/7, Oro, Petróleo, Índices EE. UU., Forex y Tasas del Tesoro) en velas de 1 minuto junto a EMA5 (celeste), EMA15 (ámbar) y VWAP (violeta). La línea punteada verde marca el Strike (precio objetivo) que decide si la ronda cierra en YES o NO.",
          tip: "Consejo: Si el precio está muy cerca del Strike con menos de 3 minutos restantes, la volatilidad binaria en Kalshi aumenta drásticamente.",
        },
        en: {
          title: "Live 1m Chart + Round Strike",
          body: "Displays real-time 1-minute candlesticks across all 30 15m markets (24/7 Crypto, Gold, Oil, US Indices, Forex, and Treasury Yields) with EMA5 (sky), EMA15 (amber), and VWAP (violet). The dashed green line is the Strike price determining whether the 15m contract settles YES or NO.",
          tip: "Tip: When spot is close to the Strike with under 3 minutes left, binary contract swings intensify rapidly.",
        },
      },
      radar_decision: {
        es: {
          title: "Señal del Bot (YES / NO / ESPERAR)",
          body: "Indica el veredicto instantáneo del motor cuantitativo e IA tras evaluar las 6 compuertas matemáticas. Solo cambia a YES o NO cuando todas las condiciones de ventana, spread, edge neto (+EV) y riesgo se cumplen.",
          tip: "Incluso con el bot detenido, el radar escanea el mercado cada pocos segundos para que veas qué decidiría.",
        },
        en: {
          title: "Bot Signal (YES / NO / WAIT)",
          body: "Shows the real-time verdict of the quant and AI engine after checking all 6 mathematical gates. It only triggers YES or NO when window, spread, net edge (+EV), and risk limits all pass.",
          tip: "Even when the bot is stopped, the radar scans live so you can preview its decisions.",
        },
      },
      edge: {
        es: {
          title: "Edge Cuantitativo (+EV Neto)",
          body: "Es la ventaja matemática estimada en centavos: Probabilidad Justa del modelo menos el precio Ask de Kalshi, descontando las comisiones de Kalshi (Taker 7% o Maker 1.75%). Un Edge de +8¢ significa que el contrato está 8 centavos más barato de su valor real.",
          tip: "Operar solo con Edge positivo (+6¢ a +10¢) es lo que separa una estrategia ganadora del azar.",
        },
        en: {
          title: "Quantitative Edge (Net +EV)",
          body: "Estimated mathematical advantage in cents: Model Fair Probability minus Kalshi Ask price, net of Kalshi fees (7% Taker or 1.75% Maker). A +8¢ edge means the contract is priced 8 cents below fair value.",
          tip: "Only trading positive net edge (+6¢ to +10¢) drives long-term profitability.",
        },
      },
      macro: {
        es: {
          title: "Régimen de Mercado y Tendencia Macro 60m",
          body: "Clasifica si el mercado está en tendencia alcista, bajista o lateral/rango durante la última hora usando EMA20/EMA50 y ADX. El bot evita apostar en contra de impulsos macro fuertes.",
          tip: "En tendencias limpias funcionan mejor 'Ganar Ronda' o 'IA + Quant Híbrido'; en laterales brilla 'Caza-Latigazos'.",
        },
        en: {
          title: "Market Regime & 60m Macro Trend",
          body: "Classifies whether the past hour is trending up, trending down, or ranging using EMA20/EMA50 and ADX. The bot avoids fighting strong macro trends.",
          tip: "In clean trends use 'Round Winner' or 'AI + Quant Hybrid'; in chop use 'Reversion'.",
        },
      },
      confluence: {
        es: {
          title: "Score de Confluencia Técnica (0 a 6)",
          body: "Mide cuántos indicadores independientes apuntan en la misma dirección: EMA5/15, VWAP, RSI, Bollinger, Momentum 3m y Volumen Relativo. Mayor confluencia = señal más sólida.",
          tip: "Una confluencia de 4/6 o superior con Edge positivo ofrece el mejor balance entre tasa de acierto y frecuencia.",
        },
        en: {
          title: "Technical Confluence Score (0 to 6)",
          body: "Counts how many independent indicators agree on direction: EMA5/15, VWAP, RSI, Bollinger, 3m Momentum, and Relative Volume. Higher confluence means higher signal quality.",
          tip: "4/6 or higher confluence paired with positive edge delivers the best win-rate balance.",
        },
      },
      execution: {
        es: {
          title: "Ejecución Directa Kalshi V2 (Baja Latencia)",
          body: "Envía órdenes firmadas directamente a la API V2 de Kalshi con pre-fondeo automático entre shards y protección anti-barrido. Puedes operar en dólares ($25 a $10K+) o contratos y alternar entre Comprar o Vender YES/NO al instante.",
          tip: "Usa los botones rápidos ($25, $100, $500, $1.5K, $5K, $10K) y haz clic en el libro Top 3 para fijar precios sin teclear.",
        },
        en: {
          title: "Direct Kalshi V2 Execution (Low Latency)",
          body: "Routes cryptographically signed orders straight to Kalshi V2 with automatic cross-shard pre-funding and anti-sweep protection. Size in USD ($25 to $10K+) or contracts and switch between Buying or Selling YES/NO in one click.",
          tip: "Use quick USD buttons ($25, $100, $500, $1.5K, $5K, $10K) and click Top-3 orderbook prices to prefill instantly.",
        },
      },
      order_type: {
        es: {
          title: "Tipos de Orden (IOC vs Limit Maker)",
          body: "IOC (Inmediata o Cancela) ejecuta al instante contra el mejor precio disponible (comisión Taker 7%). Limit Maker (Post-Only) coloca tu orden en el libro sin cruzar el spread y reduce la comisión un 75% (solo 1.75%).",
          tip: "Usa Limit Maker para entrar con calma ahorrando comisiones; usa IOC cuando necesites entrar o salir ya.",
        },
        en: {
          title: "Order Types (IOC vs Limit Maker)",
          body: "IOC (Immediate-or-Cancel) fills instantly against the book (7% Taker fee). Limit Maker (Post-Only) rests on the book without crossing the spread, cutting fees by 75% (only 1.75%).",
          tip: "Use Limit Maker to save fees on entries; use IOC when instant execution matters.",
        },
      },
      auto_tp: {
        es: {
          title: "Auto-TP (+¢ Take Profit Automático)",
          body: "Si ingresas un valor mayor a 0 (ej. 15), al llenarse tu compra se colocará automáticamente una orden Limit Maker de venta a tu precio de entrada + ese monto en centavos.",
          tip: "Ejemplo: Compras a 45¢ con Auto-TP +15¢ → el sistema coloca automáticamente venta a 60¢.",
        },
        en: {
          title: "Auto-TP (+¢ Automatic Take Profit)",
          body: "When set above 0 (e.g., 15), once your buy fills, a Limit Maker sell order is automatically placed at entry price + that many cents.",
          tip: "Example: Buy at 45¢ with +15¢ Auto-TP → automatically lists a resting sell at 60¢.",
        },
      },
      orderbook: {
        es: {
          title: "Libro de Órdenes Top 3 en Tiempo Real",
          body: "Muestra los 3 mejores niveles de compra (Bids) para YES y NO con su liquidez en contratos. Haz clic sobre cualquier nivel para rellenar automáticamente tu precio Limit Maker.",
          tip: "Un spread pequeño (1–4¢) indica alta liquidez y menor deslizamiento.",
        },
        en: {
          title: "Live Top-3 Orderbook",
          body: "Displays the top 3 bid levels for YES and NO with available contract depth. Click any price row to auto-fill your Limit Maker price input.",
          tip: "Tight spreads (1–4¢) indicate healthy liquidity and minimal slippage.",
        },
      },
      bot_engine: {
        es: {
          title: "Motor de Análisis del Bot en Tiempo Real",
          body: "Visualiza exactamente lo que el bot calcula por debajo en cada ciclo: la barra de Fair Value vs Precio Kalshi (cuánta ventaja hay), las 6 compuertas que deben ponerse en verde (OK) para disparar una orden y los 4 medidores técnicos en vivo (RSI, Bollinger, Momentum y Volumen).",
          tip: "Si ves una compuerta en ámbar o rojo, esa es la razón exacta por la que el bot está protegiendo tu capital y esperando.",
        },
        en: {
          title: "Real-Time Bot Analysis Engine",
          body: "Reveals what the bot calculates under the hood every cycle: the Fair Value vs Kalshi Ask tug-of-war bar, the 6 decision gates that must turn green (PASS) to place a trade, and 4 live technical gauges (RSI, Bollinger, Momentum, Volume).",
          tip: "If any gate shows amber or red, that is the exact safeguard keeping the bot on standby.",
        },
      },
      ai_brain: {
        es: {
          title: "Cerebro IA Gemini & Consenso de 5 Modelos",
          body: "Combina 5 modelos matemáticos (Ensemble, Student-t con saltos, Parkinson, Ornstein-Uhlenbeck y Black-Scholes) con el razonamiento contextual de Gemini para validar entradas y sugerir TP/SL.",
          tip: "Pulsa 'Analizar IA' para una segunda opinión inmediata o 'Ejecutar IA' para operar si la IA detecta valor.",
        },
        en: {
          title: "Gemini AI Brain & 5-Model Consensus",
          body: "Combines 5 mathematical pricing models (Ensemble, Student-t Jumps, Parkinson, Ornstein-Uhlenbeck, and Black-Scholes) with Gemini contextual reasoning to validate setups and recommend TP/SL.",
          tip: "Click 'Analyze AI' for an instant verdict or 'Execute AI' to trade when AI spots +EV.",
        },
      },
      positions: {
        es: {
          title: "Posiciones Abiertas & Gestión In-Place",
          body: "Muestra tus contratos activos sincronizados con Kalshi, el PnL flotante en vivo y un editor rápido para colocar o mover tu Take Profit en 1 solo viaje de red (/amend), o cerrar al instante al mejor bid.",
          tip: "Editar el TP aquí modifica tu orden resting en Kalshi sin perder prioridad innecesariamente.",
        },
        en: {
          title: "Open Positions & In-Place Management",
          body: "Shows active contracts synced with Kalshi, live unrealized PnL, and an inline editor to place or amend your Take Profit in 1 network round-trip (/amend), or close immediately at best bid.",
          tip: "Updating TP here amends your live Kalshi order directly.",
        },
      },
      resting_orders: {
        es: {
          title: "Órdenes en Libro (Resting)",
          body: "Lista todas las órdenes límite pendientes en Kalshi. Puedes editar precio y cantidad in-place vía /amend, cancelar individualmente o cancelar todas de un clic.",
          tip: "Si una orden Maker se llena en Kalshi, se sincronizará automáticamente en tu Historial de Operaciones.",
        },
        en: {
          title: "Resting Orders in Book",
          body: "Lists all open limit orders resting on Kalshi. Edit price/quantity in-place via /amend, cancel individually, or cancel all at once.",
          tip: "Once a Maker order fills on Kalshi, it syncs automatically into your Trade History.",
        },
      },
      auto_profile: {
        es: {
          title: "Selector Automático de Perfil según el Mercado",
          body: "Evalúa en tiempo real 8 variables del mercado actual (tendencia macro 60m, volatilidad ATR, spread del libro Kalshi, extremos de RSI/Bollinger, volumen relativo, minutos restantes de la ronda y disponibilidad de IA) para elegir automáticamente el perfil óptimo: Ganar Ronda / IA+Quant en tendencias limpias, Maker Pro cuando el spread es amplio, Caza-Latigazos en rangos con extremos, Conservador en volatilidad extrema y Endgame Seguro en los últimos 2 minutos.",
          tip: "Al activar 'Auto-Cambio Continuo', el bot se adapta solo entre operaciones (nunca a mitad de una posición abierta) y jamás modifica tus claves API, modo DEMO/LIVE ni topes diarios de capital.",
        },
        en: {
          title: "Market-Adaptive Auto-Profile Selector",
          body: "Scores 8 live market factors in real time (60m macro trend, ATR volatility, Kalshi book spread, RSI/Bollinger extremes, relative volume, round minutes remaining, and AI availability) to automatically pick the strongest profile: Round Winner / AI+Quant in clean trends, Maker Pro on wide spreads, Reversion in choppy extremes, Conservative under extreme volatility, and Safe Endgame in the final 2 minutes.",
          tip: "When 'Continuous Auto-Switch' is ON, the bot adapts automatically between trades (never mid-position) and never alters your API keys, DEMO/LIVE mode, or daily spend caps.",
        },
      },
      ai_advisor: {
        es: {
          title: "Optimizador Automático Gemini",
          body: "Evalúa la volatilidad actual, tendencia y resultados recientes de backtest para recomendarte cuál de los perfiles calibrados es más rentable en este momento.",
          tip: "Corre primero un Backtest 24h y luego consulta al Optimizador para una recomendación respaldada por datos.",
        },
        en: {
          title: "Gemini Automatic Strategy Optimizer",
          body: "Evaluates current volatility, trend regime, and recent backtest results to recommend the highest-expectancy profile right now.",
          tip: "Run a 24h Backtest first, then ask the Optimizer for a data-backed recommendation.",
        },
      },
      custom_presets: {
        es: {
          title: "Configuraciones Personalizadas con Nombre",
          body: "Te permite guardar cualquier combinación de estrategia, modelo, Edge, TP/SL, Kelly y horarios con el nombre que elijas. Tus claves API nunca se guardan dentro del perfil, así que es 100% seguro alternar entre perfiles en DEMO o LIVE.",
          tip: "Guarda tus perfiles favoritos (ej. 'BTC Mañana Agresivo', 'ETH Seguro Noche') y actívalos en 1 clic.",
        },
        en: {
          title: "Named Custom Configurations",
          body: "Save any combination of strategy, model, Edge, TP/SL, Kelly, and schedule under your own custom name. API keys are never stored inside presets, making switching safe across DEMO and LIVE.",
          tip: "Create favorites like 'BTC Morning Aggressive' or 'ETH Safe Night' and activate them in 1 click.",
        },
      },
      backtest: {
        es: {
          title: "Backtest Empírico Real (Velas 1m)",
          body: "Descarga velas reales recientes de 1 minuto y simula todas las rondas de 15 minutos con comisiones exactas de Kalshi (Taker 7%, Maker 1.75%), spread realista y protección Break-Even/Trail.",
          tip: "Compara Win Rate, Profit Factor (>1.2 es bueno) y Drawdown Máximo antes de activar un perfil.",
        },
        en: {
          title: "Real Empirical Backtest (1m Candles)",
          body: "Fetches recent real 1-minute candles and simulates 15-minute rounds with exact Kalshi fees (7% Taker, 1.75% Maker), realistic spreads, and Break-Even/Trail exits.",
          tip: "Compare Win Rate, Profit Factor (>1.2 is strong), and Max Drawdown before activating a profile.",
        },
      },
      analytics_equity: {
        es: {
          title: "Curva de Equity Realizada (30 días)",
          body: "Grafica tu ganancia o pérdida acumulada en dólares a partir de operaciones cerradas y liquidaciones sincronizadas en los últimos 30 días para el modo actual (DEMO o LIVE).",
          tip: "Usa el botón 'Sincronizar Kalshi' si realizaste cierres o liquidaciones mientras la web estaba cerrada.",
        },
        en: {
          title: "Realized Equity Curve (30 Days)",
          body: "Plots cumulative dollar PnL from closed trades and settlements over the last 30 days for the active mode (DEMO or LIVE).",
          tip: "Click 'Sync Kalshi' if settlements or fills occurred while the dashboard was closed.",
        },
      },
      trades_history: {
        es: {
          title: "Historial de Operaciones (DEMO / LIVE)",
          body: "Registra compras, ventas, TP, SL, cierres manuales y liquidaciones (SETTLE) del modo actual. Se sincroniza automáticamente con /portfolio/fills y /portfolio/settlements de Kalshi (últimos 7 días) para que nunca falte una operación.",
          tip: "Pulsa 'Sincronizar Kalshi' para traer de inmediato fills recientes o liquidaciones realizadas directamente en Kalshi.",
        },
        en: {
          title: "Trade History (DEMO / LIVE)",
          body: "Tracks buys, sells, TP, SL, manual closes, and settlements for the active mode. Automatically syncs with Kalshi /portfolio/fills and /portfolio/settlements (7-day lookback) so no execution is missed.",
          tip: "Click 'Sync Kalshi' to immediately pull recent fills or settlements executed on Kalshi.",
        },
      },
      logs: {
        es: {
          title: "Bitácora de Ejecución, Filtros y Exportación",
          body: "Muestra cada evento interno del bot y tus órdenes en tiempo real. Filtra por nivel (TRADE, INFO, WARN, ERROR), busca por ticker o palabra clave y exporta exactamente los logs filtrados a CSV.",
          tip: "Filtra por 'TRADE' para ver solo entradas/salidas o por 'ERROR' para diagnosticar rechazos de API.",
        },
        en: {
          title: "Execution Logs, Filters & CSV Export",
          body: "Streams every internal bot event and order update in real time. Filter by severity (TRADE, INFO, WARN, ERROR), search by ticker or keyword, and export the exact filtered view to CSV.",
          tip: "Filter by 'TRADE' for executions only or 'ERROR' to quickly inspect API rejections.",
        },
      },
      api_keys: {
        es: {
          title: "Bóveda Dual API Kalshi V2: DEMO & LIVE (AES-256)",
          body: "Guarda de forma independiente tanto tu API de práctica (DEMO) como tu API de dinero real (LIVE) cifradas con AES-256-GCM en el servidor. Una vez configuradas ambas tarjetas, nunca tendrás que volver a pegar tus claves: puedes cambiar entre DEMO y LIVE en 1 clic desde la barra superior o Ajustes.",
          tip: "Pulsa 'Probar y Guardar DEMO' o 'Probar y Guardar LIVE' para verificar saldo, latencia y dejar esa clave guardada de inmediato.",
        },
        en: {
          title: "Dual Kalshi V2 API Vault: DEMO & LIVE (AES-256)",
          body: "Independently stores both your practice (DEMO) and real-money (LIVE) API credentials encrypted with AES-256-GCM on disk. Once both cards are configured, you never need to re-enter them — switch between DEMO and LIVE in 1 click from the top bar or Settings.",
          tip: "Click 'Test & Save DEMO' or 'Test & Save LIVE' to verify balance, latency, and persist that environment key right away.",
        },
      },
      motor_config: {
        es: {
          title: "Motor Autónomo, Estrategia e IA",
          body: "Define el activo de 15m, la estrategia principal, el modelo probabilístico y la cadencia de escaneo (en segundos). Un escaneo de 1–2s ofrece máxima velocidad en Kalshi.",
          tip: "Si eliges 'Limit Maker', el bot colocará órdenes post-only para pagar 1.75% de comisión y esperará hasta el Timeout Maker antes de cancelar si no se llena.",
        },
        en: {
          title: "Autonomous Engine, Strategy & AI",
          body: "Selects the 15m market series, primary strategy, probability model, and scan interval (seconds). 1–2s polling gives ultra-fast Kalshi execution.",
          tip: "Choosing 'Limit Maker' posts maker orders for 1.75% fees and cancels after Maker Timeout if unfilled.",
        },
      },
      risk_config: {
        es: {
          title: "Filtros +EV, TP/SL y Gestión de Capital",
          body: "Controla el umbral mínimo de Edge, Spread máximo permitido, rango de precio en centavos, ventana de minutos restantes, Take Profit / Stop Loss, Sizing Kelly y topes diarios de gasto, pérdida y ganancia.",
          tip: "Configurar Pérdida Diaria Máx y Meta Ganancia Día protege tus utilidades automáticamente.",
        },
        en: {
          title: "+EV Filters, TP/SL & Risk Management",
          body: "Controls minimum net edge, max allowed spread, contract price bounds, remaining-minutes window, Take Profit / Stop Loss, Kelly sizing, and daily spend/loss/profit circuit breakers.",
          tip: "Setting Daily Max Loss and Daily Profit Target automatically protects your capital.",
        },
      },
      mobile_alerts: {
        es: {
          title: "Notificaciones al Celular en Compras y Ventas",
          body: "Tienes dos formas instantáneas de recibir alertas cada vez que se ejecute una compra, venta, TP, SL o liquidación: 1) Alertas del navegador/PWA en este dispositivo (botón verde), y 2) Canal ntfy.sh para recibir notificaciones push en iOS/Android incluso con la web cerrada.",
          tip: "Activa ambos métodos para no perderte ninguna operación desde tu teléfono.",
        },
        en: {
          title: "Mobile Notifications on Buys & Sells",
          body: "Get instant alerts on every buy, sell, TP, SL, or settlement via two channels: 1) Browser/PWA device notifications (green button), and 2) an ntfy.sh topic for native iOS/Android push notifications even when the web app is closed.",
          tip: "Enable both methods so you never miss an execution on your phone.",
        },
      },
      ntfy_topic: {
        es: {
          title: "¿Cómo configurar tu canal ntfy.sh en 30 segundos?",
          body: "1. Descarga la app gratuita 'ntfy' en App Store (iOS) o Google Play (Android). 2. Inventa un nombre único difícil de adivinar (ej. 'mi-kalshi-btc-9482') y suscríbete en la app. 3. Escribe exactamente ese mismo nombre aquí, guarda la configuración y pulsa 'Enviar Alerta de Prueba'.",
          tip: "No requiere cuenta ni tarjeta y funciona en segundo plano 24/7.",
        },
        en: {
          title: "How to set up your ntfy.sh channel in 30 seconds",
          body: "1. Install the free 'ntfy' app on iOS App Store or Google Play. 2. Pick a unique private topic name (e.g. 'my-kalshi-btc-9482') and subscribe inside the app. 3. Enter that exact same topic here, save config, and click 'Send Test Alert'.",
          tip: "No account or credit card required — works reliably in the background 24/7.",
        },
      },
    };

    function openHelp(key) {
      const entry = HELP_TOPICS[key];
      const langPack = entry ? (entry[STATE.lang] || entry.es) : {
        title: tr("Ayuda", "Help"),
        body: tr("Esta sección te permite supervisar y controlar tu operativa cuantitativa en Kalshi 15m.", "This section helps you monitor and control your Kalshi 15m quantitative trading."),
        tip: "",
      };
      const modal = document.getElementById("helpModal");
      if (!modal) return;
      document.getElementById("helpModalTitle").textContent = langPack.title;
      document.getElementById("helpModalBody").textContent = langPack.body;
      const tipEl = document.getElementById("helpModalTip");
      if (langPack.tip) {
        tipEl.textContent = langPack.tip;
        tipEl.classList.remove("hidden");
      } else {
        tipEl.classList.add("hidden");
      }
      modal.classList.remove("hidden");
      modal.classList.add("flex");
    }

    function closeHelp() {
      const modal = document.getElementById("helpModal");
      if (!modal) return;
      modal.classList.add("hidden");
      modal.classList.remove("flex");
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeHelp();
        closeMode2faModal();
      }
    });

    // ================= BILINGUAL ES / EN ENGINE =================

    const ORIG_TEXT_NODE_MAP = new WeakMap();
    const ORIG_PLACEHOLDER_MAP = new WeakMap();
    const ORIG_TITLE_MAP = new WeakMap();

    const I18N_ES_TO_EN = {
      "Centro de Mando": "Command Center",
      "Estrategias & IA": "Strategies & AI",
      "Analítica & Historial": "Analytics & History",
      "Configuración & API": "Settings & API",
      "Mercado 15m": "15m Market",
      "Control Bot": "Bot Control",
      "ACTIVO": "RUNNING",
      "EN ESPERA ⏰": "STANDBY ⏰",
      "DETENIDO": "STOPPED",
      "Cerrar Todas": "Close All",
      "Modo Continuo 24/7 y Arranque Automático por Horario": "24/7 Continuous Mode & Schedule Auto-Start",
      "Automático (Recomendado) — Arrancar y reanudar solo al cumplirse el horario (no se cierra salvo que pulses Detener)": "Automatic (Recommended) — Auto-start and resume on schedule (never closes unless you click Stop)",
      "Solo Reanudar si ya estaba Iniciado — No arrancar desde estado nunca iniciado": "Resume Only When Started — Do not auto-start before manual Start",
      "Iniciar Bot Automático": "Start Auto Bot",
      "Detener Bot": "Stop Bot",
      "Solo Cerrar": "Close Only",
      "Kill Switch": "Kill Switch",
      "Vitalicio": "Lifetime",
      "Plan vencido": "Plan expired",
      "Salir": "Sign Out",
      "Alertas": "Alerts",
      "Alertas ON": "Alerts ON",
      "Saldo Kalshi": "Kalshi Balance",
      "Gasto Hoy": "Loss Today",
      "Latencia API": "API Latency",
      "YES (Sube)": "YES (Up)",
      "NO (Baja)": "NO (Down)",
      "Mando": "Command",
      "Estrategias": "Strategies",
      "Analítica": "Analytics",
      "Ajustes": "Settings",
      "Iniciar Bot": "Start Bot",
      "Detener": "Stop",
      "Conecta tu API Key ID y Clave Privada PEM de Kalshi (Demo o Live) para habilitar ejecución automática y órdenes en vivo.": "Connect your Kalshi API Key ID and Private PEM Key (Demo or Live) to enable auto-trading and live orders.",
      "Configurar API": "Configure API",
      "Señal Bot": "Bot Signal",
      "Edge Cuantitativo": "Quant Edge",
      "Régimen / Macro 60m": "Regime / 60m Macro",
      "Confluencia": "Confluence",
      "Ejecución Rápida Kalshi": "Kalshi Quick Execution",
      "Ejecución Directa Kalshi V2": "Direct Kalshi V2 Execution",
      "Ruta directa V2 · 1-RTT Limit / 2-RTT IOC": "Direct V2 Route · 1-RTT Limit / 2-RTT IOC",
      "Listo": "Ready",
      "Operación": "Trading",
      "Mercado 15 Min": "15m Market",
      "Bot Autónomo": "Autonomous Bot",
      "Mercado 15m en Tiempo Real": "Real-Time 15m Market",
      "Strike Kalshi": "Kalshi Strike",
      "Inicia el bot o consulta el Cerebro IA Gemini para evaluar la ronda activa de 15 minutos.": "Start the bot or query the Gemini AI Brain to evaluate the active 15-minute round.",
      "Comprar": "Buy",
      "Vender": "Sell",
      "Tipo de Orden": "Order Type",
      "IOC (Inmediata)": "IOC (Immediate)",
      "Limit Maker (Libro)": "Limit Maker (Book)",
      "Limit Maker (Post-Only)": "Limit Maker (Post-Only)",
      "Limit Maker (1.75% fee)": "Limit Maker (1.75% fee)",
      "Precio ¢": "Price ¢",
      "Precio Límite (¢)": "Limit Price (¢)",
      "Precio:": "Price:",
      "Cant:": "Qty:",
      "Cant": "Qty",
      "Contratos": "Contracts",
      "Auto-TP (+¢)": "Auto-TP (+¢)",
      "Comprar YES": "Buy YES",
      "Comprar NO": "Buy NO",
      "Vender YES": "Sell YES",
      "Vender NO": "Sell NO",
      "Libro Top 3 (clic = fija precio)": "Top 3 Book (click = set price)",
      "Motor de Análisis del Bot en Tiempo Real": "Real-Time Bot Analysis Engine",
      "Radiografía en vivo de las compuertas matemáticas, edge neto y telemetría que evalúa el bot antes de entrar.": "Live X-ray of the mathematical gates, net edge, and telemetry evaluated by the bot before entry.",
      "ESCANEO EN VIVO": "LIVE SCAN",
      "BOT ACTIVO": "BOT ACTIVE",
      "EVALUANDO...": "EVALUATING...",
      "Fair Modelo YES:": "Model Fair YES:",
      "Mercado Ask YES:": "Market Ask YES:",
      "Probabilidad Justa Modelo": "Model Fair Probability",
      "Precio Ask Kalshi": "Kalshi Ask Price",
      "Calculando ventaja neta tras fees...": "Computing net edge after fees...",
      "1. Ventana": "1. Window",
      "2. Spread": "2. Spread",
      "3. Edge +EV": "3. Edge +EV",
      "4. Confluencia": "4. Confluence",
      "5. Volat. ATR": "5. ATR Volat.",
      "6. Macro & Kelly": "6. Macro & Kelly",
      "Sobreventa 25": "Oversold 25",
      "Sobrecompra 75": "Overbought 75",
      "Banda Inf 0%": "Lower Band 0%",
      "Media": "Mid",
      "Banda Sup 100%": "Upper Band 100%",
      "Volumen Relativo": "Relative Volume",
      "Analizando mercado...": "Analyzing market...",
      "Evalúa régimen, ATR, spread, tendencia 60m y fase de ronda para elegir el mejor perfil.": "Evaluates regime, ATR, spread, 60m trend, and round phase to pick the best profile.",
      "Cerebro IA Gemini & Consenso 5 Modelos": "Gemini AI Brain & 5-Model Consensus",
      "Modelo probabilístico activo:": "Active probability model:",
      "Analizar IA": "Analyze AI",
      "Ejecutar IA": "Execute AI",
      "SIN ANÁLISIS": "NO ANALYSIS",
      "Pulsa": "Click",
      "para que Gemini evalúe el consenso de los 5 modelos cuantitativos, microestructura y momentum de la ronda de 15m.": "for Gemini to evaluate the 5-model consensus, microstructure, and 15m round momentum.",
      "Comparativa 5 Modelos P(YES) vs Mercado": "5-Model P(YES) vs Market Comparison",
      "Actualizar": "Refresh",
      "Posiciones Abiertas": "Open Positions",
      "Edita el Take Profit Maker in-place (1 RTT) o cierra al instante": "Edit Take Profit Maker in-place (1 RTT) or close immediately",
      "Sin posiciones abiertas en este momento.": "No open positions right now.",
      "Órdenes en Libro (Resting)": "Resting Orders",
      "Actualiza precio/cantidad vía": "Update price/qty via",
      "o cancela con ruteo de shard": "or cancel with shard routing",
      "Cancelar Todas": "Cancel All",
      "Sin órdenes resting pendientes en Kalshi.": "No pending resting orders on Kalshi.",
      "Optimizador Automático Gemini": "Gemini Auto Optimizer",
      "Selecciona la estrategia más rentable para el régimen actual": "Select the most profitable strategy for the current regime",
      "Cada perfil está calibrado empíricamente sobre 12,000 velas reales de 1m (BTC, ETH, SOL, XRP). Consulta al Asesor IA para elegir el mejor perfil ahora o corre un backtest real en vivo.": "Each profile is empirically calibrated on 12,000 real 1m candles (BTC, ETH, SOL, XRP). Ask the AI Advisor or run a live empirical backtest.",
      "Recomendar Estrategia IA": "Recommend AI Strategy",
      "Ejecutar Backtest 24h": "Run 24h Backtest",
      "Recomendación IA:": "AI Recommendation:",
      "Activar Perfil Recomendado": "Activate Recommended Profile",
      "Mis Configuraciones Guardadas": "My Saved Configurations",
      "Guarda tus propios parámetros con el nombre que prefieras para cambiar entre ellos con un clic.": "Save your own parameter sets under any custom name and switch between them in one click.",
      "+ Guardar Actual": "+ Save Current",
      "Activar Ahora": "Activate Now",
      "Editar": "Edit",
      "Ideal:": "Best for:",
      "Edge / Spr": "Edge / Spr",
      "Modelo": "Model",
      "Rango ¢": "Range ¢",
      "Ventana": "Window",
      "Entrada": "Entry",
      "Backtest Empírico Real (Velas 1m en Vivo)": "Real Empirical Backtest (Live 1m Candles)",
      "Simula todos los perfiles con fees exactos de Kalshi (Taker 7% / Maker 1.75%), spread realista y protección BE/Trail.": "Simulates all profiles with exact Kalshi fees (7% Taker / 1.75% Maker), realistic spreads, and BE/Trail protection.",
      "12 horas": "12 hours",
      "24 horas": "24 hours",
      "48 horas": "48 hours",
      "1 contrato": "1 contract",
      "2 contratos": "2 contracts",
      "5 contratos": "5 contracts",
      "Pulsa \"Correr Backtest\" para evaluar todos los perfiles sobre datos reales recientes.": "Click \"Run Backtest\" to evaluate all profiles on recent live data.",
      "Correr Backtest": "Run Backtest",
      "Perfil": "Profile",
      "PnL Neto": "Net PnL",
      "Acción": "Action",
      "Sin resultados de backtest todavía.": "No backtest results yet.",
      "PnL Neto Realizado": "Realized Net PnL",
      "Racha Máx. Pérdidas": "Max Loss Streak",
      "0 operaciones cerradas": "0 closed trades",
      "Expectativa $0.00/trade": "Expectancy $0.00/trade",
      "0 pérdidas seg.": "0 consecutive losses",
      "Hoy: $0.00": "Today: $0.00",
      "Curva de Equity Realizada (30 días)": "Realized Equity Curve (30 Days)",
      "Refrescar": "Refresh",
      "Rendimiento por Tipo de Salida": "Performance by Exit Type",
      "Sin cierres registrados todavía.": "No closed trades recorded yet.",
      "Sincronizar Kalshi": "Sync Kalshi",
      "Exportar CSV": "Export CSV",
      "Limpiar": "Clear",
      "Hora": "Time",
      "Lado": "Side",
      "Cant × ¢": "Qty × ¢",
      "Detalle": "Detail",
      "Sin operaciones registradas todavía.": "No trades recorded yet.",
      "Bitácora de Ejecución": "Execution Logs",
      "Limpiar Logs": "Clear Logs",
      "Sin eventos recientes.": "No recent events.",
      "1. Conexión API Kalshi (V2 Cifrado AES-256)": "1. Kalshi API Connection (V2 AES-256 Encrypted)",
      "Tus claves privadas se cifran en el servidor y nunca se exponen al navegador.": "Your private keys are encrypted on the server and never exposed to the browser.",
      "Probar Conexión": "Test Connection",
      "Entorno Kalshi": "Kalshi Environment",
      "DEMO (Práctica / Paper)": "DEMO (Practice / Paper)",
      "LIVE (Dinero Real)": "LIVE (Real Money)",
      "LIVE (Dinero Real — Bloqueado en servidor)": "LIVE (Real Money — Server locked)",
      "Clave Privada PEM (dejar vacío para mantener la guardada)": "Private PEM Key (leave empty to keep existing)",
      "2. Motor Autónomo, Estrategia e Inteligencia Artificial": "2. Autonomous Engine, Strategy & AI",
      "Configura el cerebro principal del bot de 15 minutos y la velocidad de escaneo.": "Configure the core 15-minute bot engine and scan speed.",
      "Serie 15m": "15m Series",
      "Motor de Estrategia": "Strategy Engine",
      "IA + Quant Híbrido (Recomendado)": "AI + Quant Hybrid (Recommended)",
      "Ganar Ronda (Macro 60m + EV)": "Round Winner (60m Macro + EV)",
      "Pro Contexto (+EV Cuantitativo)": "Pro Context (+EV Quantitative)",
      "Autómata 15m (3 Fases)": "15m Automaton (3 Phases)",
      "IA Gemini Directo": "Direct Gemini AI",
      "Caza-Latigazos (Reversión)": "Spike Hunter (Mean Reversion)",
      "Endgame Seguro (Cierre 15m)": "Safe Endgame (15m Close)",
      "Solo Copiloto Manual": "Manual Copilot Only",
      "Modelo de Probabilidad": "Probability Model",
      "ensemble (Consenso 5 Modelos)": "ensemble (5-Model Consensus)",
      "student_t_jumps (Colas Pesadas)": "student_t_jumps (Fat Tails)",
      "parkinson_drift (Vol. Rango)": "parkinson_drift (Range Vol.)",
      "mean_reversion_ou (Ornstein-Uhlenbeck)": "mean_reversion_ou (Ornstein-Uhlenbeck)",
      "gbm_classic (Black-Scholes)": "gbm_classic (Black-Scholes)",
      "Confianza Mínima IA (%)": "Min AI Confidence (%)",
      "Escaneo Rápido (seg, mín 1)": "Fast Scan (sec, min 1)",
      "Modo de Entrada": "Entry Mode",
      "Timeout Maker (seg)": "Maker Timeout (sec)",
      "Cooldown Re-entrada (seg)": "Re-entry Cooldown (sec)",
      "Manual — Mantener el perfil elegido": "Manual — Keep selected profile",
      "Automático — Cambiar al mejor perfil según el mercado": "Automatic — Switch to best profile for market",
      "3. Filtros +EV, Take Profit / Stop Loss y Gestión de Capital": "3. +EV Filters, Take Profit / Stop Loss & Risk Management",
      "Edge Mínimo (¢)": "Min Edge (¢)",
      "Spread Máx (¢)": "Max Spread (¢)",
      "Precio Mín (¢)": "Min Price (¢)",
      "Precio Máx (¢)": "Max Price (¢)",
      "Minutos Mín": "Min Minutes",
      "Minutos Máx": "Max Minutes",
      "Take Profit (+¢, 0=Hold)": "Take Profit (+¢, 0=Hold)",
      "Stop Loss (-¢, 0=Off)": "Stop Loss (-¢, 0=Off)",
      "Contratos Base": "Base Contracts",
      "Sizing Kelly": "Kelly Sizing",
      "Activo (Dinámico)": "Active (Dynamic)",
      "Fijo (Base)": "Fixed (Base)",
      "Fracción Kelly": "Kelly Fraction",
      "Máx Trades / Ronda": "Max Trades / Round",
      "Gasto Diario Máx ($)": "Max Daily Loss Cap ($)",
      "Pérdida Diaria Máx ($)": "Max Daily Loss ($)",
      "Meta Ganancia Día ($)": "Daily Profit Target ($)",
      "ATR Mín (%)": "Min ATR (%)",
      "ATR Máx (%)": "Max ATR (%)",
      "Horario (Inicio–Fin)": "Trading Hours (Start–End)",
      "4. Notificaciones al Celular (Compras, Ventas, TP y SL)": "4. Mobile Notifications (Buys, Sells, TP & SL)",
      "Recibe alertas instantáneas en tu teléfono cada vez que el bot o tú compren, vendan o liquiden una operación.": "Receive instant alerts on your phone whenever the bot or you buy, sell, or settle a trade.",
      "Activar Alertas en este Dispositivo": "Enable Alerts on this Device",
      "Canal ntfy.sh (alertas push incluso con la web cerrada)": "ntfy.sh Topic (push alerts even when web is closed)",
      "Instala la app gratis": "Install the free app",
      "en iOS/Android y suscríbete al mismo canal.": "on iOS/Android and subscribe to the same topic.",
      "Enviar Alerta de Prueba": "Send Test Alert",
      "Guardar esta configuración con un nombre": "Save this configuration under a name",
      "Descripción opcional": "Optional description",
      "Guardar como Perfil": "Save as Profile",
      "Guardar Configuración": "Save Configuration",
      "Entendido": "Got it",
      "Ayuda": "Help",
      "Auto-Selector de Mercado": "Market Auto-Selector",
      "Auto-Perfil Ahora": "Auto-Profile Now",
      "Evaluar y Aplicar Perfil": "Evaluate and Apply Profile",
      "Perfil por condiciones": "Condition-based profile",
      "Recomendación heurística según el mercado; no es una probabilidad ni garantiza rentabilidad futura.": "Heuristic market recommendation; it is not a probability and does not guarantee future profitability.",
      "Auto-Cambio: ON": "Auto-Switch: ON",
      "Auto-Cambio: OFF": "Auto-Switch: OFF",
      "Selector Heurístico de Perfil & Optimizador IA": "Rule-Based Profile Selector & AI Optimizer",
      "Recomienda un perfil según las condiciones actuales": "Recommends a profile for current market conditions",
      "Puntúa tendencia 60m, ATR, spread, RSI/Bollinger y fase de ronda con reglas heurísticas; la puntuación no es una probabilidad ni demuestra rentabilidad futura. Los límites de riesgo y las credenciales se conservan.": "Scores the 60m trend, ATR, spread, RSI/Bollinger, and round phase using heuristics; the score is not a probability and does not demonstrate future profitability. Risk limits and credentials are preserved.",
      "Aplicar Perfil Recomendado": "Apply Recommended Profile",
      "Auto-Cambio Continuo: ON": "Continuous Auto-Switch: ON",
      "Auto-Cambio Continuo: OFF": "Continuous Auto-Switch: OFF",
      "Mayor ajuste por reglas:": "Highest rule-based fit:",
      "Aplicar Ahora": "Apply Now",
      "Auto-Selector de Perfil según el Mercado": "Market-Adaptive Auto-Profile Selector",
      "Escáner Multi-Mercado Simultáneo 4x": "Simultaneous 4x Multi-Market Scanner",
      "Evalúa BTC · ETH · SOL · XRP en paralelo y opera el mayor +EV neto": "Evaluates BTC · ETH · SOL · XRP in parallel and trades the highest net +EV",
      "Escaneo Multi-Mercado 4x": "4x Multi-Market Scan",
      "Máx Posiciones Simultáneas (1–4)": "Max Simultaneous Positions (1–4)",
      "2. Perfiles por mercado 15m (backtest histórico de 48 h)": "2. Per-market 15m profiles (historical 48-hour backtest)",
      "Consulta los parámetros y resultados históricos por serie. El backtest no garantiza resultados futuros. El estado indica elegibilidad del perfil, no que el bot o el trading LIVE estén activos.": "Review parameters and historical results by series. Backtests do not guarantee future results. Status indicates profile eligibility, not that the bot or LIVE trading is active.",
      "Tratos Dinámicos por Volatilidad + Tope Diario": "Dynamic trades by volatility + daily cap",
      "ELEGIBLE EN LIVE": "LIVE ELIGIBLE",
      "DESCARTADO": "DISCARDED",
      "SOLO DEMO": "DEMO ONLY",
      "Aplicar parámetros": "Apply parameters",
      "Calibración empírica de los 5 modelos": "Empirical calibration of the 5 models",
      "Una observación por ronda/serie; muestra Brier, intervalo bootstrap del 95% y precisión sobre rondas liquidadas. El resultado es descriptivo y no cambia el modelo operativo.": "One observation per round/series; shows Brier, 95% bootstrap interval, and accuracy on settled rounds. Results are descriptive and do not change the operating model.",
      "Curva de Fiabilidad P(YES) Predicha vs Real": "Predicted vs Actual P(YES) Reliability Curve",
      "5. Seguridad 2FA (Google Authenticator / Authy / iOS Passwords)": "5. 2FA Security (Google Authenticator / Authy / iOS Passwords)",
      "Protege el inicio de sesión y el cambio a modo LIVE (dinero real) con un código TOTP temporal de 6 dígitos.": "Protects sign-in and switching to LIVE (real money) mode with a 6-digit TOTP code.",
      "Generar Clave 2FA": "Generate 2FA Key",
      "Abrir en App 2FA": "Open in 2FA App",
      "Verificar y Activar 2FA": "Verify & Enable 2FA",
      "Desactivar 2FA": "Disable 2FA",
      "Código 2FA Authenticator (6 dígitos — requerido solo al cambiar de DEMO a LIVE)": "2FA Authenticator Code (6 digits — required only when switching DEMO to LIVE)",
      "1. Escala de Capital en USD (Independiente de la Estrategia)": "1. USD Capital Scale (Independent of Strategy)",
      "Personalizar USD": "Customize USD",
      "Tu Ticket USD est.:": "Your Est. USD Ticket:",
      "6. Tamaño USD & Macro": "6. USD Size & Macro",
      "Monto USD · Precio": "USD Notional · Price",
      "3. Escala de Capital en USD, Liquidez Grandes Órdenes y Filtros +EV": "3. USD Capital Scale, Large-Order Liquidity & +EV Filters",
      "Escala Rápida:": "Quick Scale:",
      "Modo de Tamaño": "Sizing Mode",
      "% del Saldo + Kelly": "% of Balance + Kelly",
      "Monto Fijo USD ($)": "Fixed USD ($)",
      "Contratos Fijos (1–25,000)": "Fixed Contracts (1–25,000)",
      "% Saldo / Orden": "% Balance / Order",
      "Tope Máx / Orden ($)": "Max Cap / Order ($)",
      "Contratos Base (1–25,000)": "Base Contracts (1–25,000)",
      "Fijo (Sin Kelly)": "Fixed (No Kelly)",
      "Protección Anti-Barrido": "Anti-Sweep Protection",
      "IOC + Resto Limit Maker": "IOC + Limit Maker Overflow",
      "Recortar IOC al libro": "Cap IOC to Book Depth",
      "Desactivado (Directo)": "Off (Direct)",
      "Impacto Máx Libro (¢)": "Max Book Impact (¢)",
      "Monto (USD)": "Amount (USD)",
      "Mi Escala USD Actual": "My Current USD Scale",
      "$25 USD / orden": "$25 USD / order",
      "$100 USD / orden": "$100 USD / order",
      "$500 USD / orden": "$500 USD / order",
      "$1,500 USD / orden": "$1,500 USD / order",
      "$5,000 USD / orden": "$5,000 USD / order",
      "1 contrato (unitario)": "1 contract (unit)",
      "Estándar": "Standard",
      "Institucional": "Institutional",
      "Whale / Desk": "Whale / Desk",
      // Dual DEMO + LIVE API Vault & Mode Switcher
      "1. Conexiones API Kalshi Duales: DEMO & LIVE (V2 Cifrado AES-256)": "1. Dual Kalshi API Connections: DEMO & LIVE (V2 AES-256 Encrypted)",
      "Ambas APIs (DEMO y Dinero Real LIVE) quedan guardadas y cifradas por separado: configúralas una sola vez y alterna entre entornos en 1 clic sin volver a pegarlas.": "Both APIs (DEMO and Real-Money LIVE) are stored and encrypted separately: configure each once and switch environments in 1 click without re-entering keys.",
      "Entorno Activo:": "Active Environment:",
      "API Kalshi DEMO (Práctica)": "Kalshi DEMO API (Practice)",
      "demo-api.kalshi.co · Dinero virtual de prueba": "demo-api.kalshi.co · Virtual paper funds",
      "API Key ID (DEMO)": "API Key ID (DEMO)",
      "Clave Privada PEM DEMO (vacío = conservar guardada)": "DEMO Private PEM Key (blank = keep saved)",
      "Probar y Guardar DEMO": "Test & Save DEMO",
      "Usar DEMO Ahora": "Use DEMO Now",
      "Borrar DEMO": "Clear DEMO",
      "API Kalshi LIVE (Dinero Real)": "Kalshi LIVE API (Real Money)",
      "api.elections.kalshi.com · Cuenta real de producción": "api.elections.kalshi.com · Real production account",
      "API Key ID (LIVE Dinero Real)": "API Key ID (LIVE Real Money)",
      "Clave Privada PEM LIVE (vacío = conservar guardada)": "LIVE Private PEM Key (blank = keep saved)",
      "Probar y Guardar LIVE": "Test & Save LIVE",
      "Usar LIVE Ahora": "Use LIVE Now",
      "Borrar LIVE": "Clear LIVE",
      "Sin configurar": "Not configured",
      "Confirmar Cambio a LIVE (2FA)": "Confirm Switch to LIVE (2FA)",
      "Ingresa el código de 6 dígitos de tu app Authenticator para activar el entorno LIVE (Dinero Real).": "Enter the 6-digit code from your Authenticator app to activate LIVE (Real Money) mode.",
      "Cancelar": "Cancel",
      "Activar LIVE": "Activate LIVE",
      // 30-Series Multi-Market & Controls
      "30 series": "30 series",
      "Motor Multi-Mercado Simultáneo 15m": "Simultaneous 15m Multi-Market Engine",
      "Opera simultáneamente los mercados 15m de Kalshi que elijas (WebSocket + límite seguro API)": "Trade your selected Kalshi 15m markets simultaneously (WebSocket + safe API pacing)",
      "Elegir Mercados (": "Choose Markets (",
      "Máx Pos:": "Max Pos:",
      "Multi-15m: ON": "Multi-15m: ON",
      "Multi-15m: OFF": "Multi-15m: OFF",
      "Selecciona con qué mercados de 15 minutos deseas operar al mismo tiempo:": "Select which 15-minute markets you want to trade simultaneously:",
      "Liquidez Top (8)": "Top Liquidity (8)",
      "Cripto 24/7 (12)": "Crypto 24/7 (12)",
      "Oro/Petróleo/Índices (9)": "Commodities/Indices (9)",
      "Forex & Tasas (9)": "Forex & Rates (9)",
      "Solo Activo (1)": "Active Only (1)",
      "Cripto (12)": "Crypto (12)",
      "Materias/Índices (9)": "Commodities/Indices (9)",
      "Forex/Tasas (9)": "Forex/Rates (9)",
      "Todos (30)": "All (30)",
      "Serie Principal 15m (Gráfica)": "Primary 15m Series (Chart)",
      "IOC Inmediata (Alta velocidad)": "IOC Immediate (Low latency)",
      "Automático — Cambiar al mejor perfil según el régimen del mercado (entre operaciones)": "Automatic — Switch to best profile for market regime (between trades)",
      "Operación Multi-Mercado Simultánea": "Simultaneous Multi-Market Trading",
      "Simultáneo (Mercados 15m elegidos abajo)": "Simultaneous (Selected 15m markets below)",
      "Máx Posiciones Simultáneas (1–30)": "Max Simultaneous Positions (1–30)",
      "Mercados 15m Habilitados para Operación Simultánea (": "Enabled 15m Markets for Simultaneous Trading (",
      "Marca exactamente cuáles series de 15m de Kalshi puede escanear y operar el bot al mismo tiempo (los mercados fuera de horario bursátil entran en espera automática sin consumir cuota API).": "Select which Kalshi 15m series the bot can scan and trade simultaneously (off-hours markets automatically stand by with zero API overhead).",
      "Configura tu tamaño por operación en dólares o % del saldo (hasta $25,000 / 25,000 contratos) con protección automática contra barrido del libro.": "Configure your order size in USD or % of balance (up to $25,000 / 25,000 contracts) with automatic anti-sweep book protection.",
      // Capital Scale & Custom Presets & Copy Toolbar
      "Opera desde $15 hasta $25,000 por orden. Los perfiles de abajo ya NO fuerzan centavos ni 1–3 contratos: escalan automáticamente en dólares según tu saldo y protegen órdenes grandes con": "Trade from $15 up to $25,000 per order. The profiles below NO LONGER force cents or 1–3 contracts: they scale automatically in USD with your balance and protect large orders via",
      "para no barrer el libro.": "to avoid sweeping the orderbook.",
      "Guarda combinaciones completas de estrategia + escala USD con el nombre que prefieras.": "Save complete strategy + USD scale combinations under any name you like.",
      "Precio $": "Price $",
      "Diagnóstico y Copia Rápida en 1 Clic": "1-Click Diagnostics & Quick Copy",
      "Copia al portapapeles todo tu Historial de Operaciones LIVE y la Bitácora de Ejecución completa sin descargar archivos.": "Copy your full LIVE Trade History and complete Execution Logs to clipboard in 1 click without downloading files.",
      "Copiar Todo (LIVE + Bitácora)": "Copy All (LIVE + Logs)",
      "Copiar Historial LIVE": "Copy LIVE History",
      "Copiar Bitácora": "Copy Logs",
      "Copiar LIVE": "Copy LIVE",
      "Copiar DEMO": "Copy DEMO",
      "Recopilando muestras...": "Collecting samples...",
      "Las nuevas operaciones guardan las probabilidades de los 5 modelos para medir su precisión real al liquidar.": "New trades record all 5 model probabilities to measure real-world Brier calibration upon settlement.",
      "Sin muestras cerradas con telemetría probabilística todavía.": "No settled samples with probability telemetry yet.",
      "2. Código de 6 dígitos generado por tu app": "2. 6-digit code from your Authenticator app",
      "Código 2FA actual o contraseña de cuenta": "Current 2FA code or account password",
      "1. Abre": "1. Open",
      "Contraseñas de iOS": "iOS Passwords",
      "y agrega esta clave secreta Base32 (o pulsa el enlace directo en tu móvil):": "and add this Base32 secret key (or tap the direct link on mobile):",
      // 9 Calibrated Strategy Presets (Cards) & Per-Market Specialized Profiles
      "2. Perfiles Optimizados por Mercado 15m (Calibrados con Datos Reales 48h)": "2. Per-Market Optimized 15m Profiles (48h Live-Data Calibrated)",
      "Cada mercado 15m tiene volatilidad, velocidad y horarios distintos: activa el perfil exacto para tu serie principal o deja que": "Each 15m market has distinct volatility, velocity, and session hours: load the exact profile for your primary series or let",
      "aplique automáticamente los parámetros óptimos de cada mercado en paralelo.": "automatically apply each market's optimal parameters in parallel.",
      "Tratos Dinámicos por Volatilidad + Tope Diario": "Volatility-Adaptive Trades + Daily Cap",
      "ACTIVAR LIVE": "ACTIVATE LIVE",
      "SOLO PAPEL": "PAPER ONLY",
      "Tratos 15m": "15m Trades",
      "1 fijo": "1 fixed",
      "Tope Tratos / 15m": "Max Trades / 15m",
      "Escala Volatilidad 15m": "15m Volatility Scaling",
      "Dinámica ATR (1 a Tope)": "ATR Dynamic (1 to Cap)",
      "Fija (Manual)": "Fixed (Manual)",
      "Máx Tratos / Serie Día": "Max Trades / Series Day",
      "Horario:": "Hours:",
      "IA + Quant Autónomo": "AI + Quant Autonomous",
      "Filtro cuantitativo +EV (Ensemble + Macro 60m) validado solo cuando todas las compuertas pasan, con 1–3 tratos adaptativos por volatilidad.": "Quantitative +EV filter (Ensemble + 60m Macro) validated only when all gates pass, with 1–3 volatility-adaptive trades.",
      "Operativa autónoma principal asistida por IA con ahorro de cuota": "Primary AI-assisted autonomous trading with quota optimization",
      "Ganar Ronda 60m": "60m Round Winner",
      "Opera únicamente a favor del sesgo horario (EMA20/50 + VWAP60 + 30m) con escala dinámica 1–3 tratos/ronda y bloqueo post-SL.": "Trades strictly with the hourly bias (EMA20/50 + VWAP60 + 30m) with dynamic 1–3 trades/round scaling and post-SL lock.",
      "ETH, Oro y tendencias limpias sin consumo de API IA": "ETH, Gold, and clean trends with zero AI API cost",
      "Equilibrado Pro": "Balanced Pro",
      "Confluencia técnica +EV con colas pesadas Student-t y 1–3 tratos por ventana según ATR. Óptimo empírico en BTC, EUR/USD y WTI.": "Technical +EV confluence with Student-t fat tails and 1–3 ATR-scaled trades per window. Empirically optimal on BTC, EUR/USD, and WTI.",
      "BTC, Forex y alta consistencia multi-activo (WR >74%)": "BTC, Forex, and high multi-asset consistency (WR >74%)",
      "Autómata 15m": "15m Automaton",
      "Adapta estrategia y TP/SL en 3 fases (Apertura, Media y Cierre Macro) con 1–3 entradas dinámicas en ondas activas.": "Adapts strategy and TP/SL across 3 phases (Open, Mid, Macro Close) with 1–3 dynamic entries on active waves.",
      "XRP y cobertura integral del bloque de 15m (WR ~76%)": "XRP and full 15m round phase coverage (WR ~76%)",
      "Maker Pro 1.75%": "Maker Pro 1.75%",
      "Recalibrado a 44–82¢ (+9¢ EV) para reducir selección adversa. En 15m puro se recomienda usar IOC+Maker overflow en vez de Maker pasivo.": "Recalibrated to 44–82¢ (+9¢ EV) to mitigate adverse selection. In pure 15m markets, IOC+Maker overflow is recommended over passive Maker.",
      "Solo pruebas en DEMO cuando el spread sea 4–6¢ en calma": "DEMO testing only when spread is 4–6¢ in calm tape",
      "Conservador +EV": "Conservative +EV",
      "Alta selectividad (+8¢ neto), spread ≤4¢, Kelly prudente (0.18) y hasta 2 tratos solo si el primero cerró en ganancia.": "High selectivity (+8¢ net), spread ≤4¢, prudent Kelly (0.18), and up to 2 trades only after a winning first trade.",
      "Preservación de capital y mínimo drawdown ($39–$54 en 48h)": "Capital preservation and minimal drawdown ($39–$54 in 48h)",
      "Caza-Latigazos": "Spike Hunter",
      "Desaconsejado en LIVE: en ventanas de 15m la continuación 5m→15m supera el 65%, haciendo que comprar contra-tendencia pierda EV neto.": "Not recommended for LIVE: 5m→15m continuation exceeds 65%, causing counter-trend underdog buys to lose net EV.",
      "Descartado para LIVE (mantener únicamente en observación DEMO)": "Discarded for LIVE (keep in DEMO observation only)",
      "Endgame Seguro": "Safe Endgame",
      "Captura liquidaciones en los últimos 27–90s con >2x ATR de colchón sobre el strike (WR 97.1% y +$1.15/trade en backtest 48h).": "Captures high-probability settlements in the final 27–90s with >2x ATR strike cushion (97.1% WR and +$1.15/trade in 48h backtest).",
      "Cierre de bloques decididos con comisiones mínimas": "Late-stage settlement on decided rounds with minimal fees",
      "Defensivo / Selectivo": "Defensive / Selective",
      "Filtro estricto +8¢ EV con spread ≤4¢ y mitad de exposición (0.5x de tu Escala de Capital USD, hasta 2 tratos en alta volatilidad).": "Strict +8¢ EV filter with ≤4¢ spread and half exposure (0.5x of your USD Capital Scale, up to 2 trades in high volatility).",
      "Protección máxima a cualquier nivel de capital ($15 a $100k+)": "Maximum protection at any bankroll size ($15 to $100k+)",
      // Sticky HUD, 6-Section PC/Mobile Nav & v2.147/v2.148 Controls
      "Mercados 15m": "15m Markets",
      "Perfiles & IA": "Profiles & AI",
      "Operaciones & Historial": "Trades & History",
      "Bitácora / Logs": "Execution Logs",
      "Mercados": "Markets",
      "Perfiles": "Profiles",
      "Historial": "History",
      "Logs": "Logs",
      "Saldo": "Balance",
      "Pos:": "Pos:",
      "ESPERA": "WAIT",
      "DESCARTADO LIVE": "DISCARDED LIVE",
      "SL en Órdenes Manuales": "SL on Manual Orders",
      "Solo si pierde el Target (Recomendado)": "Only if Target is broken (Recommended)",
      "Sin SL (Aguantar a Liquidación / TP)": "No SL (Hold to Settlement / TP)",
      "Usar SL en centavos normal": "Use standard cent SL",
      "Escudo de Target (Bot)": "Target Strike Shield (Bot)",
      "Activo (No vender si gana Target)": "Active (Hold while beating Target)",
      "Desactivado": "Disabled",
      "Cierre Bloque Ganado 15m": "15m Decided-Block Harvest",
      "Activo Automático (80–94¢ → 100¢)": "Auto-Active (80–94¢ → 100¢)",
      "Escala Capital Bloque Ganado (x)": "Decided-Block Size Mult (x)",
      "En vivo:": "Live:",
      "Captura liquidaciones en los últimos 24–168s con >=2x ATR de colchón sobre el strike (80–94¢ -> 100¢ y $0 fee de liquidación).": "Captures settlements in the final 24–168s with >=2x ATR strike cushion (80–94¢ -> 100¢ and $0 settlement fee).",
      "🔒 Candado Ganancias Diarias": "🔒 Daily Profit Lock",
      "Activa $": "Arm $",
      "Guarda %": "Keep %",
      "Guardar": "Save",
      "📰 Escudo Noticias Macro (US)": "📰 US Macro News Shield",
      "⚡ Propulsores +EV (5)": "⚡ +EV Boosters (5)",
      "5. Seguridad 2FA (Google Authenticator / Authy / iOS Passwords)": "5. 2FA Security (Google Authenticator / Authy / iOS Passwords)",
      "6. Seguridad 2FA (Google Authenticator / Authy / iOS Passwords)": "6. 2FA Security (Google Authenticator / Authy / iOS Passwords)",
      "Atajos: ON": "Keys: ON",
      "Atajos: OFF": "Keys: OFF",
      "🤖 Bot de Telegram Interactivo (Alertas + Control Remoto)": "🤖 Interactive Telegram Bot (Alerts + Remote Control)",
      "Token del Bot (@BotFather)": "Bot Token (@BotFather)",
      "Chat ID de Telegram (@userinfobot)": "Telegram Chat ID (@userinfobot)",
      "Conectar y Probar Telegram": "Connect & Test Telegram",
      "A1. Escudo Anti-Gamma Mid-Round": "A1. Mid-Round Anti-Gamma Shield",
      "A2. Corte Mín Mid-Round (min)": "A2. Mid-Round Min Cutoff (min)",
      "A3. Colchón Strike ≤8.5m (×ATR)": "A3. Strike Cushion ≤8.5m (×ATR)",
      "B. Modo Operativo Autónomo": "B. Autonomous Operating Mode",
      "1. Candados % Saldo": "1. % Balance Locks",
      "2. Pre-Endgame 2:30 (80–88¢)": "2. Pre-Endgame 2:30 (80–88¢)",
      "3. Winner Double-Dip 1:30": "3. Winner Double-Dip 1:30",
      "4. TP1 Elástico (+8¢)": "4. Elastic TP1 (+8¢)",
      "5. Maker-Snipe 1.2s Cierres": "5. 1.2s Endgame Maker-Snipe",
      "Radar Cierre Seguro 1:30": "1:30 Safe-Close Radar",
      "Sonido: ON": "Sound: ON",
      "Sonido: OFF": "Sound: OFF",
      "Probar": "Test",
      "Plan Diario, Candado de Ganancias, Escudo Macro & Propulsores +EV": "Daily Plan, Profit Lock, Macro Shield & +EV Boosters",
      "Plan Diario & Riesgo": "Daily Plan & Risk",
      "Expandir / Contraer": "Expand / Collapse",
      "Candado Ganancias Diarias": "Daily Profit Lock",
      "Escudo Noticias Macro (US)": "US Macro News Shield",
      "Propulsores +EV (5)": "+EV Boosters (5)",
      "Base 1.00×": "Base 1.00×",
      "Ganga 2:30": "2:30 Discount",
      "Double-Dip": "Double-Dip",
      "TP Elástico": "Elastic TP",
      "Candados % Saldo: ON": "% Balance Locks: ON",
      "Candados % Saldo: OFF": "% Balance Locks: OFF",
      "Motor de Análisis, Auto-Perfil & Escáner Multi-15m": "Analysis Engine, Auto-Profile & Multi-15m Scanner",
      "Compuertas matemáticas, telemetría de régimen, auto-selector de perfil y selector multi-mercado.": "Math gates, regime telemetry, auto-profile selector, and multi-market scanner.",
      "Auto A": "Auto A",
      "Copiloto+1:30": "Copilot+1:30",
      "Cerrar": "Close Only",
      "1. Perfiles Oficiales del Bot (6 Estrategias Distintas · Ronda 15m + Endgame 1:30)": "1. Official Bot Profiles (6 Distinct Strategies · 15m Round + Endgame 1:30)",
      "Cada perfil trae su propio Stop Loss preconfigurado con límites mínimo/máximo validados, reglas explícitas de entrada/no-entrada y cierre obligatorio antes de liquidación.": "Each profile includes its own preconfigured Stop Loss with validated min/max bounds, explicit entry/no-entry rules, and mandatory late-round exit.",
      "Endgame 1:30 Siempre Activo": "Endgame 1:30 Always Active",
      "Rango SL": "SL Range",
      "Ventana / Exit": "Window / Exit",
      "Reglas de entrada, no-entrada y cierre 15m": "Entry, no-entry & 15m close rules",
      "Entrada:": "Entry:",
      "No-Entrada:": "No-Entry:",
      "Tamaño:": "Sizing:",
      "Cierre 15m:": "15m Close:",
      "Registro de Cambio Automático de Estrategia & Override Admin": "Automatic Strategy Switch Log & Admin Override",
      "Historial en vivo de cambios por régimen de mercado (con histéresis ≥4 pts, ≥2 ticks y cooldown 15m).": "Live history of market-regime strategy switches (hysteresis ≥4 pts, ≥2 ticks, 15m cooldown).",
      "Sin Override Admin": "No Admin Override",
      "Override Manual Admin (Perfil)": "Manual Admin Override (Profile)",
      "Alcance": "Scope",
      "Solo mi cuenta": "My account only",
      "Global (Todos los usuarios)": "Global (All users)",
      "Motivo (auditoría)": "Reason (audit log)",
      "Fijar Override": "Set Override",
      "Liberar": "Release",
      "Sin cambios automáticos registrados en esta sesión.": "No automatic strategy switches logged in this session.",
      "2. Escala de Capital en USD (Independiente de la Estrategia)": "2. USD Capital Scale (Independent of Strategy)",
      "Perfiles por Mercado 15m (Backtest Histórico 48h)": "Per-Market 15m Profiles (48h Historical Backtest)",
      "Parámetros por serie individual (BTC, ETH, FX, Índices). El backtest no garantiza resultados futuros.": "Parameters per individual series (BTC, ETH, FX, Indices). Backtest does not guarantee future results.",
      "Copiloto Manual + Endgame Élite 1:30 (Opción B)": "Manual Copilot + Elite 1:30 Endgame (Option B)",
      "Tendencia Macro 60m + EV": "60m Macro Trend + EV",
      "Autómata 3 Fases 15m": "15m 3-Phase Automaton",
      "Defensivo / Preservación (+EV)": "Defensive / Preservation (+EV)",
      "Cierre Seguro 1:30 (Endgame)": "Safe Endgame 1:30",
      "Reversión Fin de Semana (Maker BTC/ETH)": "Weekend Mean-Reversion (Maker BTC/ETH)",
      "Reversión Rango (Legado)": "Range Reversion (Legacy)",
      "Stop Loss (-¢)": "Stop Loss (-¢)",
      "Ajustes Avanzados: 5 Propulsores +EV, Blindaje Anti-Gamma (6.0m / 0.45× ATR) & Motores Alpha": "Advanced Settings: 5 +EV Boosters, Anti-Gamma Shield (6.0m / 0.45× ATR) & Alpha Motors",
      "5 Propulsores +EV & Escudos Inteligentes": "5 +EV Boosters & Smart Shields",
      "Blindaje Anti-Gamma Mid-Round (Opción A) & Modo Copiloto + Endgame 1:30 (Opción B)": "Mid-Round Anti-Gamma Shield (Option A) & Copilot + 1:30 Endgame Mode (Option B)",
      "Motores Alpha & Candados Proporcionales por Saldo": "Alpha Motors & Proportional Balance Locks",
      "4. Notificaciones al Celular & Bot Telegram (Opcional)": "4. Mobile Alerts & Telegram Bot (Optional)",
      "Bot de Telegram Interactivo (Alertas + Control Remoto)": "Interactive Telegram Bot (Alerts + Remote Control)",
      "Recibe compras, cierres y candado de ganancias, y controla el bot desde Telegram con comandos remotos.": "Receive buy, close, and profit-lock alerts and control the bot from Telegram with remote commands.",
      "Solo Copiloto Manual + Endgame Élite 1:30": "Manual Copilot Only + Elite 1:30 Endgame",
    };

    const PLACEHOLDER_ES_TO_EN = {
      "Buscar en logs por ticker, motivo o error...": "Search logs by ticker, reason or error...",
      "Ej. BTC Scalping Noche": "e.g. BTC Night Scalping",
      "Ej. BTC $1,500 Institucional": "e.g. BTC $1,500 Institutional",
      "Nota opcional...": "Optional note...",
      "Ej. Mi Estrategia BTC LIVE": "e.g. My BTC LIVE Strategy",
      "Ej. Edge 8c, TP 15c, horario NY": "e.g. Edge 8c, TP 15c, NY session",
      "ej. mi-kalshi-alertas-2026": "e.g. my-kalshi-alerts-2026",
      "ej. 9a1b2c3d-demo-....": "e.g. 9a1b2c3d-demo-....",
      "ej. 7f8e9d0c-live-....": "e.g. 7f8e9d0c-live-....",
      "Clave DEMO cifrada ya guardada — pega otra solo si deseas reemplazarla": "Encrypted DEMO key already saved — paste a new one only to replace it",
      "Clave LIVE cifrada ya guardada — pega otra solo si deseas reemplazarla": "Encrypted LIVE key already saved — paste a new one only to replace it",
      "Código 6 dígitos o clave": "6-digit code or password",
      "Auto (Ask/Bid)": "Auto (Ask/Bid)",
      "Precio Maker ¢": "Maker Price ¢",
      "Ej. Evento FOMC / alta volatilidad": "e.g. FOMC event / high volatility",
    };

    const TITLE_ES_TO_EN = {
      "Entorno activo (clic para alternar entre DEMO y LIVE)": "Active environment (click to switch between DEMO and LIVE)",
      "Escala de Capital USD activa (clic para ajustar)": "Active USD Capital Scale (click to adjust)",
      "Notificaciones al celular en compras y ventas": "Mobile alerts on buys and sells",
      "Solo cuenta pérdidas netas realizadas hoy (no el capital invertido)": "Counts realized net losses today only (not invested principal)",
      "Cerrar todas las posiciones abiertas ahora": "Close all open positions right now",
      "Sincronizar posiciones de Kalshi ahora": "Sync Kalshi positions right now",
      "Tope de pérdida neta diaria realizada (no cuenta capital invertido)": "Daily realized net loss cap (does not count invested principal)",
      "Cuenta regresiva en vivo del bloque actual de 15 minutos": "Live countdown for the active 15-minute block",
      "Última señal generada por el motor": "Latest signal generated by the engine",
      "Estado del bot autónomo": "Autonomous bot status",
      "Posiciones abiertas y PnL flotante en tiempo real": "Open positions and real-time unrealized PnL",
      "Evita que un bajón falso del libro de Kalshi venda tus órdenes manuales mientras el precio Spot siga ganando el Target": "Prevents fake orderbook dips on Kalshi from selling your manual orders while Spot is still beating the Target",
      "Bloquea falsos SL por mechas del libro en posiciones del bot cuando el activo lleva >=1.35x ATR de ventaja sobre el Target": "Blocks false book-wick SLs on bot positions when Spot holds >=1.35x ATR cushion over Target",
      "En los últimos 3.0m–0.4m compra bloques ya decididos (>=1.9x–2.4x ATR sobre Target, 80–94¢ -> 100¢ y $0 fee salida)": "Buys decided 15m blocks in the final 3.0m–0.4m (>=1.9x–2.4x ATR over Target, 80–94¢ -> 100¢ with $0 settlement fee)",
      "Multiplicador de tamaño directo (sin recorte Kelly) para entradas de Bloque Casi Ganado (80–94¢)": "Direct size multiplier (no Kelly haircut) for Decided-Block Endgame entries (80–94¢)",
      "Opción A: Bot Autónomo Blindado (Mid-Round ≥6.0m & ≥0.45× ATR + Endgame 1:30)": "Option A: Shielded Autonomous Bot (Mid-Round ≥6.0m & ≥0.45× ATR + Endgame 1:30)",
      "Opción B: Cero Mid-Round autónomos — solo Copiloto Manual + caza automática Endgame Élite 1:30": "Option B: Zero autonomous Mid-Round entries — Manual Copilot + automated Elite 1:30 Endgame only",
      "Solo Cerrar: pausa nuevas compras automáticas y sigue gestionando salidas": "Close Only: pauses new autonomous buys while continuing to manage exits",
      "Equilibrar Shards Kalshi en 1 clic (45% Cripto #2 / 55% Macro #0)": "Rebalance Kalshi Shards in 1 click (45% Crypto #2 / 55% Macro #0)",
      "Probar sonido de alerta 1:30": "Test 1:30 alert sound",
    };

    function applyAppLang(lang) {
      STATE.lang = lang === "en" ? "en" : "es";
      localStorage.setItem("kalshi_lang", STATE.lang);
      document.cookie = `kalshi_lang=${STATE.lang}; path=/; max-age=31536000; SameSite=Lax`;
      document.documentElement.lang = STATE.lang;

      const langBtn = document.getElementById("btnLangToggle");
      if (langBtn) langBtn.textContent = STATE.lang === "es" ? "EN" : "ES";

      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const p = node.parentElement;
          if (!p) return NodeFilter.FILTER_REJECT;
          const tag = p.tagName;
          if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEXTAREA") return NodeFilter.FILTER_REJECT;
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let n;
      while ((n = walker.nextNode())) {
        if (!ORIG_TEXT_NODE_MAP.has(n)) ORIG_TEXT_NODE_MAP.set(n, n.nodeValue);
        const orig = ORIG_TEXT_NODE_MAP.get(n);
        if (STATE.lang === "es") {
          if (n.nodeValue !== orig) n.nodeValue = orig;
        } else {
          const trimmed = orig.trim();
          const mapped = I18N_ES_TO_EN[trimmed];
          if (mapped) {
            const lead = orig.match(/^\s*/)?.[0] || "";
            const trail = orig.match(/\s*$/)?.[0] || "";
            n.nodeValue = lead + mapped + trail;
          } else if (trimmed.startsWith("Historial de Operaciones (")) {
            n.nodeValue = orig.replace("Historial de Operaciones", "Trade History");
          } else if (trimmed.startsWith("Confianza ")) {
            n.nodeValue = orig.replace("Confianza ", "Confidence ");
          } else if (trimmed.startsWith("Distancia al Strike:")) {
            n.nodeValue = orig.replace("Distancia al Strike:", "Distance to Strike:");
          } else if (trimmed.startsWith("Hoy:")) {
            n.nodeValue = orig.replace("Hoy:", "Today:");
          } else if (trimmed.endsWith("d plan")) {
            n.nodeValue = orig.replace("d plan", "d left");
          } else if (trimmed.startsWith("TODOS")) {
            n.nodeValue = orig.replace("TODOS", "ALL");
          } else if (trimmed.includes("% saldo · Máx $")) {
            n.nodeValue = orig.replace("% saldo · Máx $", "% bal · Max $").replace("/orden", "/order");
          } else if (trimmed.startsWith("Tope pérdida $")) {
            n.nodeValue = orig.replace("Tope pérdida $", "Max loss $").replace("/día", "/day");
          } else if (trimmed.includes("· Cripto 24/7") || trimmed.includes("(Cripto 24/7)")) {
            n.nodeValue = orig.replace("Cripto 24/7", "Crypto 24/7");
          } else if (trimmed.includes("Materias Primas")) {
            n.nodeValue = orig.replace("Materias Primas", "Commodities");
          } else if (trimmed.includes("Índices EE. UU.")) {
            n.nodeValue = orig.replace("Índices EE. UU.", "US Indices");
          } else if (trimmed.includes("Forex / Divisas")) {
            n.nodeValue = orig.replace("Forex / Divisas", "Forex");
          } else if (trimmed.includes("Tasas EE. UU.")) {
            n.nodeValue = orig.replace("Tasas EE. UU.", "US Yields");
          } else if (trimmed.startsWith("Solo serie principal (")) {
            n.nodeValue = orig.replace("Solo serie principal (", "Primary series only (");
          } else if (/^(bajo|medio|alto|especial)\s*·\s*\d+%$/i.test(trimmed)) {
            n.nodeValue = orig
              .replace(/bajo/i, "LOW")
              .replace(/medio/i, "MEDIUM")
              .replace(/alto/i, "HIGH")
              .replace(/especial/i, "SPECIAL");
          } else if (trimmed.startsWith("Cargar Perfil ")) {
            n.nodeValue = orig.replace("Cargar Perfil ", "Load Profile ");
          } else if (trimmed.endsWith("(Vol)") && trimmed.startsWith("1–")) {
            n.nodeValue = orig;
          } else if (trimmed.startsWith("LIVE (Dinero Real")) {
            n.nodeValue = orig
              .replace("LIVE (Dinero Real — Bloqueado en servidor)", "LIVE (Real Money — Server locked)")
              .replace("LIVE (Dinero Real)", "LIVE (Real Money)");
          }
        }
      }

      document.querySelectorAll("input[placeholder], textarea[placeholder]").forEach((el) => {
        if (!ORIG_PLACEHOLDER_MAP.has(el)) ORIG_PLACEHOLDER_MAP.set(el, el.getAttribute("placeholder") || "");
        const orig = ORIG_PLACEHOLDER_MAP.get(el);
        if (STATE.lang === "es") {
          el.setAttribute("placeholder", orig);
        } else if (PLACEHOLDER_ES_TO_EN[orig]) {
          el.setAttribute("placeholder", PLACEHOLDER_ES_TO_EN[orig]);
        }
      });

      document.querySelectorAll("[title]").forEach((el) => {
        if (!ORIG_TITLE_MAP.has(el)) ORIG_TITLE_MAP.set(el, el.getAttribute("title") || "");
        const orig = ORIG_TITLE_MAP.get(el);
        if (STATE.lang === "es") {
          el.setAttribute("title", orig);
        } else if (TITLE_ES_TO_EN[orig]) {
          el.setAttribute("title", TITLE_ES_TO_EN[orig]);
        }
      });

      document.querySelectorAll("[data-es][data-en]").forEach((el) => {
        const txt = STATE.lang === "en" ? (el.getAttribute("data-en") || el.getAttribute("data-es")) : el.getAttribute("data-es");
        if (txt) {
          el.textContent = txt;
          if (el.classList.contains("mp-rationale")) el.setAttribute("title", txt);
        }
      });

      updateCredentialsUi(STATE.credentials, STATE.hasApiKeys);
      updateAlertButtonsUi();
      updateAutoProfileButtonsUi();
      updateSlBoundsHint();
      update2faUi(STATE.totpEnabled);
      setOrderAction(STATE.orderAction);
      setManualOrderUnit(STATE.manualOrderUnit);
      renderMultiSeriesPickers();
      updateMultiSeriesUi();
      renderMultiScan(STATE.live?.multi_scan || []);
      renderSlPausedBar(STATE.live?.sl_paused_series || STATE.live?.paused_series || STATE.slPausedSeries || []);
      if (STATE.lastAutoDecision) renderAutoProfileSummary(STATE.lastAutoDecision, false);
      renderAutoSwitchHistory(STATE.live?.auto_switch_history, STATE.live?.admin_strategy_override ?? STATE.adminStrategyOverride);
      renderCustomPresets();
      if (LOCAL_ML_CACHE) renderLocalMlPanel(LOCAL_ML_CACHE);
      highlightActiveCapitalTier();
      renderFilteredLogs();
      syncStickyBotAndSignalUi(STATE.live);
      if (STATE.live?.analysis) renderBotEngineVisual(STATE.live.analysis, STATE.live.cfg_limits, STATE.live.running, STATE.live.market_data);
      STATE.lastOpenPosSig = "";
      if (Array.isArray(STATE.live?.open_positions)) renderOpenPositions(STATE.live.open_positions, STATE.live.market_data || {});
      if (!STATE.editingOrderId && Array.isArray(STATE.copilot?.orders)) renderRestingOrders(STATE.copilot.orders);
      if (typeof renderActiveProfileHud === "function") renderActiveProfileHud();
      if (Array.isArray(STATE.live?.trades)) renderTradesTable(STATE.live.trades, STATE.live.mode || STATE.mode);
      if (STATE.view === "analytics" || STATE.view === "logs") loadAnalytics();
    }

    function toggleAppLang() {
      const next = STATE.lang === "es" ? "en" : "es";
      applyAppLang(next);
      showToast(next === "en" ? "Interface switched to English." : "Interfaz cambiada a Español.", "info");
    }

    // ================= MOBILE / BROWSER PUSH NOTIFICATIONS =================

    function urlBase64ToUint8Array(base64String) {
      const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
      const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
      const rawData = window.atob(base64);
      const outputArray = new Uint8Array(rawData.length);
      for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
      return outputArray;
    }

    async function syncServerWebPushSubscription() {
      try {
        if (!STATE.swRegistration || !STATE.swRegistration.pushManager) return false;
        const kr = await fetch("/api/push/vapid-key");
        const kj = await kr.json();
        if (!kj?.public_key) return false;
        let sub = await STATE.swRegistration.pushManager.getSubscription();
        if (!sub) {
          sub = await STATE.swRegistration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(kj.public_key),
          });
        }
        const sj = sub.toJSON();
        if (sj?.endpoint && sj?.keys?.p256dh && sj?.keys?.auth) {
          const cachedEp = sessionStorage.getItem("kalshi_push_ep");
          if (cachedEp === sj.endpoint) return true;
          await fetch("/api/push/subscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ endpoint: sj.endpoint, keys: sj.keys }),
          });
          try { sessionStorage.setItem("kalshi_push_ep", sj.endpoint); } catch {}
          return true;
        }
      } catch {}
      return false;
    }

    async function initBrowserAlerts() {
      if ("serviceWorker" in navigator) {
        try {
          STATE.swRegistration = await navigator.serviceWorker.register("/sw.js");
        } catch {}
      }
      if ("Notification" in window && Notification.permission === "granted" && localStorage.getItem("kalshi_browser_alerts") !== "0") {
        STATE.browserAlertsEnabled = true;
        syncServerWebPushSubscription();
      }
      updateAlertButtonsUi();
    }

    function updateAlertButtonsUi() {
      const granted = "Notification" in window && Notification.permission === "granted" && STATE.browserAlertsEnabled;
      const ntfyOn = Boolean(STATE.live?.ntfy_configured || (document.getElementById("cfg_ntfy_topic")?.value || "").trim());
      const active = granted || ntfyOn;

      const hdrBtn = document.getElementById("btnPhoneAlerts");
      const hdrTxt = document.getElementById("btnPhoneAlertsText");
      if (hdrBtn) {
        hdrBtn.className = "hidden sm:inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-semibold transition-colors cursor-pointer shrink-0 " +
          (active
            ? "bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-200"
            : "bg-white/[0.04] hover:bg-white/[0.09] border-white/[0.1] text-slate-300");
      }
      if (hdrTxt) {
        hdrTxt.textContent = active ? tr("Alertas ON", "Alerts ON") : tr("Alertas", "Alerts");
      }

      const cfgBtn = document.getElementById("btnConfigPhoneAlerts");
      if (cfgBtn) {
        cfgBtn.textContent = granted
          ? tr("Alertas Activas en este Dispositivo ✓", "Device Alerts Active ✓")
          : tr("Activar Alertas en este Dispositivo", "Enable Alerts on this Device");
        cfgBtn.className = "px-3.5 py-1.5 rounded-md border text-xs font-semibold cursor-pointer " +
          (granted
            ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
            : "bg-sky-500/15 hover:bg-sky-500/25 border-sky-500/35 text-sky-200");
      }
    }

    async function toggleBrowserAlerts() {
      if (!("Notification" in window)) {
        showToast(tr("Este navegador no soporta alertas locales. Configura un canal ntfy.sh en Ajustes para alertas push al celular.", "This browser doesn't support local notifications. Configure an ntfy.sh topic in Settings for phone push alerts."), "warn");
        switchView("config");
        return;
      }
      if (Notification.permission === "denied") {
        showToast(tr("Las notificaciones están bloqueadas en el navegador. Habilítalas en permisos del sitio o usa tu canal ntfy.sh en Ajustes.", "Notifications are blocked in your browser. Enable them in site permissions or use ntfy.sh in Settings."), "warn");
        return;
      }
      if (Notification.permission === "granted" && STATE.browserAlertsEnabled) {
        STATE.browserAlertsEnabled = false;
        localStorage.setItem("kalshi_browser_alerts", "0");
        try {
          const existingSub = await STATE.swRegistration?.pushManager?.getSubscription();
          if (existingSub) {
            await fetch("/api/push/unsubscribe", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ endpoint: existingSub.endpoint }),
            });
            await existingSub.unsubscribe();
          }
        } catch {}
        updateAlertButtonsUi();
        showToast(tr("Alertas Push del dispositivo pausadas (ntfy.sh sigue activo si está configurado).", "Device Web Push alerts paused (ntfy.sh remains active if configured)."), "info");
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm === "granted") {
        STATE.browserAlertsEnabled = true;
        localStorage.setItem("kalshi_browser_alerts", "1");
        const pushRegistered = await syncServerWebPushSubscription();
        updateAlertButtonsUi();
        showToast(
          pushRegistered
            ? tr("Web Push VAPID activado: recibirás alertas incluso con la web cerrada.", "VAPID Web Push enabled: you will receive alerts even when the browser is closed.")
            : tr("Alertas al celular/dispositivo activadas. Te avisaremos en cada compra y venta.", "Device alerts enabled! You'll be notified on every buy and sell."),
          "ok"
        );
        sendLocalOsNotification(
          tr("Kalshi Quant Pro — Alertas Activas", "Kalshi Quant Pro — Alerts Active"),
          tr("Recibirás avisos inmediatos en cada compra, venta, TP y SL.", "You will receive instant alerts on every buy, sell, TP, and SL.")
        );
      } else {
        showToast(tr("Permiso de notificaciones no concedido.", "Notification permission not granted."), "warn");
      }
    }

    async function sendLocalOsNotification(title, body, tag = "kalshi-trade") {
      if (!("Notification" in window) || Notification.permission !== "granted" || !STATE.browserAlertsEnabled) return;
      try {
        if (STATE.swRegistration && typeof STATE.swRegistration.showNotification === "function") {
          await STATE.swRegistration.showNotification(title, {
            body,
            icon: "/favicon.svg",
            badge: "/favicon.svg",
            tag,
            renotify: true,
            vibrate: [140, 60, 140],
          });
        } else {
          new Notification(title, { body, icon: "/favicon.svg", tag });
        }
      } catch {}
    }

    function notifyTradeOnDevice(t) {
      const sideStr = String(t.side || "").toLowerCase();
      const isClose = sideStr.includes("sell") || sideStr.includes("tp") || sideStr.includes("sl") || sideStr.includes("be") || sideStr.includes("trail") || sideStr.includes("close") || sideStr.includes("settle") || Number(t.pnl_usd || 0) !== 0;
      const pnl = Number(t.pnl_usd || 0);
      const pnlTxt = pnl !== 0 ? ` · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}` : "";
      const title = isClose
        ? tr(`Venta/Cierre ${String(t.side || "").toUpperCase()} · ${t.ticker}`, `Sell/Close ${String(t.side || "").toUpperCase()} · ${t.ticker}`)
        : tr(`Compra ${String(t.side || "").toUpperCase()} · ${t.ticker}`, `Buy ${String(t.side || "").toUpperCase()} · ${t.ticker}`);
      const body = `${t.contracts}× @ ${t.price_cents}¢${pnlTxt}${t.reason ? " · " + t.reason : ""}`;
      showToast(`${title} — ${body}`, isClose ? (pnl >= 0 ? "ok" : "warn") : "info", isClose ? tr("Operación Cerrada", "Trade Closed") : tr("Nueva Compra", "New Buy"));
      triggerHaptic(isClose ? (pnl >= 0 ? [50, 40, 90] : [140, 60, 140]) : [45]);
      sendLocalOsNotification(title, body, "kalshi-trade-" + t.id);
    }

    async function testPhoneAlert() {
      const btn = document.getElementById("btnTestNtfy");
      const box = document.getElementById("alertTestResult");
      const topic = (document.getElementById("cfg_ntfy_topic")?.value || "").trim();
      btn.disabled = true;
      btn.textContent = tr("Enviando...", "Sending...");

      let localSent = false;
      if ("Notification" in window && Notification.permission === "granted" && STATE.browserAlertsEnabled) {
        await sendLocalOsNotification(
          tr("Prueba de Alerta — Kalshi Quant Pro", "Test Alert — Kalshi Quant Pro"),
          tr("Las alertas de compras y ventas en este dispositivo funcionan correctamente.", "Buy and sell alerts on this device are working properly."),
          "kalshi-test"
        );
        localSent = true;
      }

      try {
        if (!topic) {
          if (localSent) {
            setInlineNotice(box, "ok", tr("Alerta enviada a este dispositivo. Si quieres push con la web cerrada, agrega un canal ntfy.sh.", "Alert sent to this device. Add an ntfy.sh topic for background mobile push alerts."));
          } else {
            setInlineNotice(box, "warn", tr("Escribe un canal ntfy.sh o activa primero las alertas de este dispositivo.", "Enter an ntfy.sh topic or enable browser alerts on this device first."));
          }
          return;
        }
        const r = await fetch("/api/alerts/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ntfy_topic: topic }),
        });
        const j = await r.json();
        if (j.ok) {
          setInlineNotice(box, "ok", tr(`Alerta push enviada al canal "${j.topic}". Revisa la app ntfy en tu celular.`, `Push alert sent to topic "${j.topic}". Check the ntfy app on your phone.`));
          showToast(tr(`Alerta de prueba enviada a ntfy/${j.topic}`, `Test alert sent to ntfy/${j.topic}`), "ok");
        } else {
          setInlineNotice(box, "err", j.error || tr("No se pudo enviar la alerta push.", "Could not send push alert."));
        }
      } catch {
        setInlineNotice(box, "err", tr("Error de red enviando alerta de prueba.", "Network error sending test alert."));
      } finally {
        btn.disabled = false;
        btn.textContent = tr("Enviar Alerta de Prueba", "Send Test Alert");
      }
    }

    // ================= #4–#10 PRO TERMINAL: HAPTICS, PWA, TELEGRAM, HOTKEYS, LOCKS, HEATMAP & REPLAY =================

    function triggerHaptic(pattern = [35]) {
      try {
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(pattern);
        }
      } catch {}
    }

    async function testTelegramAlertNow() {
      const btn = document.getElementById("btnTestTelegram");
      const box = document.getElementById("telegramTestResult");
      const botToken = (document.getElementById("cfg_telegram_bot_token")?.value || "").trim();
      const chatId = (document.getElementById("cfg_telegram_chat_id")?.value || "").trim();
      if (!botToken || !chatId) {
        return setInlineNotice(box, "warn", tr("Ingresa tu Token de @BotFather y tu Chat ID antes de probar.", "Enter your @BotFather Token and Chat ID first."));
      }
      if (btn) {
        btn.disabled = true;
        btn.textContent = tr("Conectando...", "Connecting...");
      }
      try {
        const r = await fetch("/api/alerts/telegram-test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ telegram_bot_token: botToken, telegram_chat_id: chatId }),
        });
        const j = await r.json();
        if (j.ok) {
          triggerHaptic([45, 35, 75]);
          setInlineNotice(box, "ok", tr("✅ Bot de Telegram conectado y guardado. Revisa tu chat para usar los botones remotos.", "✅ Telegram Bot connected & saved. Check your chat for remote control buttons."));
          showToast(tr("Mensaje interactivo enviado a tu Telegram", "Interactive message sent to your Telegram"), "ok");
        } else {
          setInlineNotice(box, "err", j.error || tr("No se pudo enviar mensaje a Telegram.", "Could not send Telegram message."));
        }
      } catch {
        setInlineNotice(box, "err", tr("Error de red probando Telegram.", "Network error testing Telegram."));
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = tr("Conectar y Probar Telegram", "Connect & Test Telegram");
        }
      }
    }

    async function promptInstallPwa() {
      if (STATE.deferredPwaPrompt) {
        try {
          STATE.deferredPwaPrompt.prompt();
          const choice = await STATE.deferredPwaPrompt.userChoice;
          if (choice && choice.outcome === "accepted") {
            STATE.deferredPwaPrompt = null;
            showToast(tr("📲 App instalada correctamente en tu dispositivo.", "📲 App installed on your device."), "ok");
          }
        } catch {}
        return;
      }
      const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || "");
      if (isIos) {
        showToast(
          tr("📲 En Safari iOS: toca el botón Compartir (↑) y elige 'Agregar a pantalla de inicio'.", "📲 On iOS Safari: tap Share (↑) and select 'Add to Home Screen'."),
          "info"
        );
      } else {
        showToast(
          tr("📲 Usa el icono 'Instalar aplicación' en la barra de direcciones de Chrome/Edge (o ya está instalada).", "📲 Click the 'Install App' icon in Chrome/Edge address bar (or already installed)."),
          "info"
        );
      }
    }

    function syncHotkeysButtonUi() {
      const btn = document.getElementById("btnHotkeysToggle");
      if (!btn) return;
      const on = Boolean(STATE.hotkeysEnabled);
      btn.textContent = on ? tr("Atajos: ON", "Keys: ON") : tr("Atajos: OFF", "Keys: OFF");
      btn.className =
        "py-1 px-2 rounded-md border text-[10px] font-mono font-semibold transition-colors cursor-pointer truncate " +
        (on
          ? "bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/30 text-emerald-200"
          : "bg-white/[0.04] hover:bg-white/[0.08] border-white/10 text-slate-400");
    }

    function toggleHotkeysEnabled() {
      STATE.hotkeysEnabled = !STATE.hotkeysEnabled;
      localStorage.setItem("kalshi_hotkeys_enabled", STATE.hotkeysEnabled ? "1" : "0");
      syncHotkeysButtonUi();
      showToast(
        STATE.hotkeysEnabled
          ? tr("⌨️ Atajos activados: Shift+Y (YES) · Shift+N (NO) · Shift+X (Cerrar) · Shift+H (50%) · Alt+1..4 ($25–$1.5K)", "⌨️ Hotkeys ON: Shift+Y (YES) · Shift+N (NO) · Shift+X (Close) · Shift+H (50%) · Alt+1..4 ($25–$1.5K)")
          : tr("⌨️ Atajos de teclado desactivados.", "⌨️ Keyboard shortcuts disabled."),
        "info"
      );
    }

    function initPwaAndHotkeys() {
      syncHotkeysButtonUi();
      window.addEventListener("beforeinstallprompt", (e) => {
        e.preventDefault();
        STATE.deferredPwaPrompt = e;
        const btn = document.getElementById("btnInstallPwa");
        if (btn) btn.classList.add("ring-1", "ring-sky-400/60");
      });

      window.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
          const modal = document.getElementById("postMortemModal");
          if (modal && !modal.classList.contains("hidden")) {
            closeTradePostMortem();
            return;
          }
        }
        if (!STATE.hotkeysEnabled) return;
        const tag = String(ev.target?.tagName || "").toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select" || ev.target?.isContentEditable) return;

        // Alt+1..4 -> Quick USD Sizing ($25, $100, $500, $1500)
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey) {
          const mapUsd = { Digit1: 25, Digit2: 100, Digit3: 500, Digit4: 1500, "1": 25, "2": 100, "3": 500, "4": 1500 };
          const amt = mapUsd[ev.code] || mapUsd[ev.key];
          if (amt) {
            ev.preventDefault();
            setManualOrderUnit("usd");
            setQty(amt);
            showToast(tr(`⌨️ Monto rápido fijado en $${amt}`, `⌨️ Quick size set to $${amt}`), "info");
            return;
          }
        }

        if (ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          const k = String(ev.key || "").toUpperCase();
          if (k === "Y") {
            ev.preventDefault();
            setOrderAction("buy");
            sendManualOrder("yes");
          } else if (k === "N") {
            ev.preventDefault();
            setOrderAction("buy");
            sendManualOrder("no");
          } else if (k === "X" || k === "H") {
            const openList = STATE.copilot?.open_positions || STATE.live?.open_positions || [];
            if (!openList.length) return showToast(tr("Sin posición abierta para atajo.", "No open position for hotkey."), "warn");
            const activeSeries = STATE.series || "";
            const matchPos = openList.find((p) => String(p.ticker || "").startsWith(activeSeries + "-")) || openList[0];
            if (!matchPos) return;
            ev.preventDefault();
            if (k === "X") closePosition(matchPos.ticker);
            else if (Number(matchPos.contracts) >= 2) partialClosePos(matchPos.ticker, null);
          }
        }
      });
    }

    async function saveTrailingLockSettings(toggleFlag) {
      const nextEnabled = toggleFlag ? (STATE.trailingLockEnabled ? 0 : 1) : (STATE.trailingLockEnabled ? 1 : 0);
      const actEl = document.getElementById("inTrailActivateUsd");
      const keepEl = document.getElementById("inTrailKeepPct");
      const actParsed = parseStrictNumberClient(actEl?.value ?? 25, {
        kind: "float",
        min: 0,
        max: 50000,
        decimals: 2,
        es: "Activación Candado ($)",
        en: "Profit Lock Activation ($)",
      });
      if (!actParsed.ok) {
        markInputValidationError(actEl);
        showToast(actParsed.error, "err");
        return;
      }
      const keepParsed = parseStrictNumberClient(keepEl?.value ?? 65, {
        kind: "float",
        min: 20,
        max: 95,
        decimals: 1,
        es: "Guarda Candado (%)",
        en: "Profit Lock Keep (%)",
      });
      if (!keepParsed.ok) {
        markInputValidationError(keepEl);
        showToast(keepParsed.error, "err");
        return;
      }
      const actUsd = actParsed.value;
      const keepPct = keepParsed.value;
      if (actEl) actEl.value = actParsed.normalizedStr;
      if (keepEl) keepEl.value = keepParsed.normalizedStr;
      try {
        const r = await fetch("/api/config/trailing-lock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled: nextEnabled,
            activate_usd: actUsd,
            keep_pct: keepPct,
          }),
        });
        const j = await r.json();
        if (j.ok) {
          const snap = j.trailing_lock || {};
          STATE.trailingLockEnabled = Boolean(snap.enabled);
          if (j.trailing_lock) renderTrailingLockUi(snap);
          showToast(
            STATE.trailingLockEnabled
              ? tr(`🔒 Candado Diario activo: se arma en +$${snap.activate_at_usd ?? actUsd} y blinda ${snap.keep_pct ?? keepPct}% del pico.`, `🔒 Daily Lock ON: arms at +$${snap.activate_at_usd ?? actUsd} & locks ${snap.keep_pct ?? keepPct}% of peak.`)
              : tr("🔓 Candado Dinámico de Ganancias desactivado.", "🔓 Dynamic Daily Profit Lock disabled."),
            "ok"
          );
        } else {
          showToast(j.error || tr("Error guardando Candado de Ganancias", "Error saving Profit Lock"), "err");
        }
      } catch {
        showToast(tr("Error guardando Candado de Ganancias", "Error saving Profit Lock"), "err");
      }
    }

    function renderTrailingLockUi(tl) {
      if (!tl) return;
      STATE.trailingLockEnabled = Boolean(tl.enabled);
      const isLocked = Boolean(tl.triggered || tl.locked);
      const cur = Number(tl.current_pnl_usd ?? tl.todayRealizedPnlUsd ?? 0);
      const pk = Number(tl.peak_pnl_usd ?? tl.peakDailyPnlUsd ?? 0);
      const actUsd = Number(tl.activate_at_usd ?? tl.activateAtUsd ?? 25);
      const keepPct = Number(tl.keep_pct ?? tl.keepPct ?? 65);
      const floorUsd = Number(tl.floor_usd ?? tl.lockedFloorUsd ?? 0);
      const sig = `${tl.enabled ? 1 : 0}:${tl.armed ? 1 : 0}:${isLocked ? 1 : 0}:${cur.toFixed(2)}:${pk.toFixed(2)}:${floorUsd.toFixed(2)}:${actUsd}:${keepPct}`;
      if (sig === STATE.lastTrailingSig) return;
      STATE.lastTrailingSig = sig;

      const card = document.getElementById("trailingLockCard");
      const dot = document.getElementById("trailingLockDot");
      const btn = document.getElementById("btnTrailingLockToggle");
      const tele = document.getElementById("trailingLockTelemetry");
      const inAct = document.getElementById("inTrailActivateUsd");
      const inKeep = document.getElementById("inTrailKeepPct");
      if (inAct && document.activeElement !== inAct) inAct.value = String(Number(actUsd.toFixed(2)));
      if (inKeep && document.activeElement !== inKeep) inKeep.value = String(Number(keepPct.toFixed(1)));
      const cfgTrailEn = document.getElementById("cfg_trailing_equity_lock_enabled");
      if (cfgTrailEn && document.activeElement !== cfgTrailEn) cfgTrailEn.value = tl.enabled ? "1" : "0";
      const cfgTrailAct = document.getElementById("cfg_trailing_lock_activate_usd");
      if (cfgTrailAct && document.activeElement !== cfgTrailAct) cfgTrailAct.value = String(Number(actUsd.toFixed(2)));
      const cfgTrailKeep = document.getElementById("cfg_trailing_lock_keep_pct");
      if (cfgTrailKeep && document.activeElement !== cfgTrailKeep) cfgTrailKeep.value = String(Number(keepPct.toFixed(1)));

      if (btn) {
        btn.textContent = tl.enabled ? "ON" : "OFF";
        btn.className =
          "px-2 py-0.5 rounded border font-bold cursor-pointer " +
          (tl.enabled
            ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
            : "bg-white/[0.04] border-white/15 text-slate-400");
      }
      if (card && dot) {
        if (isLocked) {
          card.className = "rounded-xl bg-[#181205] border border-amber-400/55 px-3.5 py-2.5 space-y-2";
          dot.className = "h-2.5 w-2.5 rounded-full bg-amber-400 animate-ping shrink-0";
        } else if (tl.armed) {
          card.className = "rounded-xl bg-[#091814] border border-emerald-400/50 px-3.5 py-2.5 space-y-2";
          dot.className = "h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0";
        } else {
          card.className = "rounded-xl bg-[#0A101E] border border-emerald-500/25 px-3.5 py-2.5 space-y-2";
          dot.className = "h-2 w-2 rounded-full " + (tl.enabled ? "bg-emerald-400/80" : "bg-slate-500") + " shrink-0";
        }
      }
      if (tele) {
        const curCls = cur > 0 ? "text-emerald-300" : cur < 0 ? "text-rose-300" : "text-slate-200";
        const statusHtml = !tl.enabled
          ? `<span class="text-slate-500">${esc(tr("Candado desactivado", "Lock disabled"))}</span>`
          : isLocked
          ? `<span class="text-amber-300 font-bold">${esc(tr(tl.label_es || `🔒 CANDADO DISPARADO (Suelo +$${floorUsd.toFixed(2)})`, tl.label_en || `🔒 LOCK TRIGGERED (Floor +$${floorUsd.toFixed(2)})`))}</span>`
          : tl.armed
          ? `<span class="text-emerald-300 font-bold">${esc(tr(tl.label_es || `🛡️ Suelo +$${floorUsd.toFixed(2)} (${keepPct}%)`, tl.label_en || `🛡️ Floor +$${floorUsd.toFixed(2)} (${keepPct}%)`))}</span>`
          : `<span class="text-slate-400">${esc(tr(tl.label_es || `Se arma en +$${actUsd.toFixed(0)}`, tl.label_en || `Arms at +$${actUsd.toFixed(0)}`))}</span>`;
        tele.innerHTML = `<span>${esc(tr("PnL Hoy:", "Today:"))} <strong class="${curCls}">${cur >= 0 ? "+" : ""}$${cur.toFixed(2)}</strong> · ${esc(tr("Pico:", "Peak:"))} <strong class="text-emerald-200">+$${pk.toFixed(2)}</strong></span>${statusHtml}`;
      }
    }

    async function toggleMacroNewsPause() {
      const next = STATE.macroNewsPauseEnabled ? 0 : 1;
      try {
        const r = await fetch("/api/config/macro-pause-toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        });
        const j = await r.json();
        if (j.ok) {
          const mc = j.macro_calendar || {};
          STATE.macroNewsPauseEnabled = Boolean(mc.enabled ?? next);
          if (j.macro_calendar) renderMacroCalendarUi(mc);
          showToast(
            STATE.macroNewsPauseEnabled
              ? tr("📰 Escudo Noticias Macro US activado (pausa entradas en NFP, CPI, FOMC, Claims, EIA).", "📰 US Macro News Shield enabled.")
              : tr("📰 Escudo Noticias Macro US desactivado.", "📰 US Macro News Shield disabled."),
            "info"
          );
        }
      } catch {
        showToast(tr("Error cambiando Escudo Macro", "Error toggling Macro Shield"), "err");
      }
    }

    function renderMacroCalendarUi(mc) {
      if (!mc) return;
      STATE.macroNewsPauseEnabled = Boolean(mc.enabled);
      const cfgMacro = document.getElementById("cfg_macro_news_pause_enabled");
      if (cfgMacro && document.activeElement !== cfgMacro) cfgMacro.value = STATE.macroNewsPauseEnabled ? "1" : "0";
      const actPause = mc.active_pause || mc.activeEvent || null;
      const upcomingList = Array.isArray(mc.upcoming) ? mc.upcoming : (Array.isArray(mc.upcomingEvents) ? mc.upcomingEvents : []);
      const etClock = mc.et_time_str || mc.etClockLabel || "";
      const nextIds = upcomingList.map((e) => `${e.event_id || e.id}:${e.starts_in_min ?? e.minutesAway}`).join(",");
      const sig = `${mc.enabled ? 1 : 0}:${actPause ? 1 : 0}:${etClock}:${actPause?.event_id || ""}:${actPause?.resume_in_sec || ""}:${nextIds}`;
      if (sig === STATE.lastMacroSig) return;
      STATE.lastMacroSig = sig;

      const card = document.getElementById("macroCalendarCard");
      const dot = document.getElementById("macroShieldDot");
      const clk = document.getElementById("macroEtClock");
      const btn = document.getElementById("btnMacroPauseToggle");
      const body = document.getElementById("macroCalendarBody");

      if (clk && etClock) clk.textContent = etClock;
      if (btn) {
        btn.textContent = mc.enabled ? tr("Escudo: ON", "Shield: ON") : tr("Escudo: OFF", "Shield: OFF");
        btn.className =
          "px-2 py-0.5 rounded font-mono text-[10px] border font-bold cursor-pointer " +
          (mc.enabled
            ? "bg-sky-500/20 border-sky-400/40 text-sky-200"
            : "bg-white/[0.04] border-white/15 text-slate-400");
      }
      if (card && dot) {
        if (mc.enabled && actPause) {
          card.className = "rounded-xl bg-[#1A1107] border border-amber-400/55 px-3.5 py-2.5 space-y-2";
          dot.className = "h-2.5 w-2.5 rounded-full bg-amber-400 animate-ping shrink-0";
        } else {
          card.className = "rounded-xl bg-[#0A101E] border border-sky-500/25 px-3.5 py-2.5 space-y-2";
          dot.className = "h-2 w-2 rounded-full " + (mc.enabled ? "bg-sky-400" : "bg-slate-500") + " shrink-0";
        }
      }
      if (body) {
        if (mc.enabled && actPause) {
          const pTitle = tr(actPause.title_es || "Choque Macro", actPause.title_en || "Macro Shock");
          body.innerHTML = `<span class="text-amber-300 font-bold">⏸ ${esc(pTitle)} — ${esc(tr(`entradas pausadas (${actPause.resume_in_sec || 0}s)`, `entries paused (${actPause.resume_in_sec || 0}s)`))}</span>`;
        } else if (upcomingList.length) {
          const chips = upcomingList.slice(0, 3).map((ev) => {
            const mins = Math.max(0, Number(ev.starts_in_min ?? ev.minutesAway ?? 0));
            const awayTxt = mins >= 1440
              ? `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`
              : mins >= 60
              ? `${Math.floor(mins / 60)}h ${mins % 60}m`
              : `${mins}m`;
            const impCls = ev.impact === "high" || ev.impact === "extreme" ? "text-amber-300" : "text-sky-300";
            const lbl = tr(ev.title_es || ev.shortLabel || "", ev.title_en || ev.shortLabel || "");
            return `<span class="mr-3"><strong class="${impCls}">${esc(lbl)}</strong> <span class="text-slate-400">(${esc(ev.et_schedule || ev.dateEt || "")} · ${awayTxt})</span></span>`;
          }).join("");
          body.innerHTML = `<span class="text-emerald-300 mr-2">✓ ${esc(tr("Despejado", "Clear"))} ·</span>${chips}`;
        } else {
          body.textContent = tr("✓ Sin eventos macro de alto impacto próximos.", "✓ No imminent high-impact US macro events.");
        }
      }
    }

    function renderQuantBoostersUi(streak, btcLead, limits) {
      const card = document.getElementById("quantBoostersCard");
      const dot = document.getElementById("quantBoostersDot");
      const badge = document.getElementById("streakModeBadge");
      const body = document.getElementById("quantBoostersBody");
      if (!card || !badge || !body) return;

      const mode = streak?.mode || "normal";
      const mult = Number(streak?.risk_mult ?? 1);
      const btc1m = btcLead && Number.isFinite(Number(btcLead.chg1mPct)) ? Number(btcLead.chg1mPct) : null;
      const lim = limits || {};
      const activeCount = [
        lim.smart_maker_first_enabled ?? 1,
        lim.btc_lead_lag_enabled ?? 1,
        lim.theta_cliff_stop_enabled ?? 1,
        lim.streak_accelerator_enabled ?? 1,
        lim.runner_smart_harvest_enabled ?? 1,
      ].filter((v) => Number(v) !== 0).length;
      const sig = `${mode}:${mult.toFixed(2)}:${btc1m !== null ? btc1m.toFixed(2) : "na"}:${activeCount}:${streak?.win_rate_pct ?? 0}:${streak?.closed_trades_today ?? 0}`;
      if (sig === STATE.lastQuantBoostSig) return;
      STATE.lastQuantBoostSig = sig;

      if (mode === "boost") {
        card.className = "rounded-xl bg-[#091914] border border-emerald-400/50 px-3.5 py-2.5 space-y-2";
        if (dot) dot.className = "h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0";
        badge.textContent = `🔥 Impulso ${mult.toFixed(2)}×`;
        badge.className = "px-2 py-0.5 rounded font-mono text-[10px] bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 font-bold tabular-nums";
      } else if (mode === "shield") {
        card.className = "rounded-xl bg-[#1A1107] border border-amber-400/50 px-3.5 py-2.5 space-y-2";
        if (dot) dot.className = "h-2.5 w-2.5 rounded-full bg-amber-400 shrink-0";
        badge.textContent = `🛡️ Escudo ${mult.toFixed(2)}×`;
        badge.className = "px-2 py-0.5 rounded font-mono text-[10px] bg-amber-500/20 border border-amber-400/45 text-amber-200 font-bold tabular-nums";
      } else {
        card.className = "rounded-xl bg-[#0A101E] border border-violet-500/25 px-3.5 py-2.5 space-y-2";
        if (dot) dot.className = "h-2 w-2 rounded-full bg-violet-400 shrink-0";
        badge.textContent = `⚖️ Base ${mult.toFixed(2)}×`;
        badge.className = "px-2 py-0.5 rounded font-mono text-[10px] bg-violet-500/20 border border-violet-400/40 text-violet-200 font-bold tabular-nums";
      }

      const btcChip =
        btc1m !== null
          ? `<span class="${btc1m > 0.04 ? "text-emerald-300" : btc1m < -0.04 ? "text-rose-300" : "text-slate-300"} mr-2">BTC 1m ${btc1m >= 0 ? "+" : ""}${btc1m.toFixed(2)}%</span>· `
          : "";
      const wrChip = streak && streak.closed_trades_today > 0 ? ` · WR ${streak.win_rate_pct}% (${streak.closed_trades_today})` : "";
      body.innerHTML = `${btcChip}<span class="text-violet-200 font-semibold">${activeCount}/5 activos</span><span class="text-slate-400"> (Maker 1.5s · BTC · Theta 3m · Runner 88¢+${esc(wrChip)})</span>`;
    }

    async function reversePositionNow(ticker, btn) {
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        const orig = btn.textContent;
        btn.dataset.orig = orig;
        btn.textContent = tr("¿Invertir?", "Reverse?");
        btn.className = "px-2.5 py-1 rounded bg-violet-600 text-white text-[11px] font-bold cursor-pointer";
        showToast(tr("Pulsa '¿Invertir?' otra vez para cerrar el lado actual y abrir el lado opuesto al instante.", "Click 'Reverse?' again to close current side and open opposite side immediately."), "warn");
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = btn.dataset.orig || tr("⇄ Invertir", "⇄ Reverse");
            btn.className = "px-2.5 py-1 rounded bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-200 text-[11px] font-semibold cursor-pointer";
          }
        }, 4000);
        return;
      }
      if (btn) {
        btn.dataset.armed = "0";
        btn.disabled = true;
        btn.textContent = tr("Invirtiendo...", "Reversing...");
      }
      try {
        const r = await fetch("/api/position/reverse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticker }),
        });
        const j = await r.json();
        if (j.ok) {
          triggerHaptic([50, 40, 80]);
          const pnl = Number(j.closed_pnl_usd ?? j.close_pnl_usd ?? 0);
          const newCt = j.opened_filled ?? j.new_contracts ?? 0;
          const newSide = String(j.opened_side || j.new_side || "").toUpperCase();
          const newPx = j.open_price_cents ?? j.new_entry_cents ?? "--";
          showToast(
            tr(
              `⇄ Posición invertida en ${ticker}: cerrado (${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}) → abierto ${newCt}× ${newSide} @ ${newPx}¢ (${j.latency_ms ?? "--"}ms)`,
              `⇄ Reversed ${ticker}: closed (${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}) → opened ${newCt}× ${newSide} @ ${newPx}¢ (${j.latency_ms ?? "--"}ms)`
            ),
            "ok"
          );
          pollCopilot(true);
          pollLive();
        } else {
          showToast(j.error || tr("No se pudo invertir la posición", "Could not reverse position"), "err");
        }
      } catch {
        showToast(tr("Error de red invirtiendo posición", "Network error reversing position"), "err");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = tr("⇄ Invertir", "⇄ Reverse");
          btn.className = "px-2.5 py-1 rounded bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-200 text-[11px] font-semibold cursor-pointer";
        }
      }
    }

    function syncChartDragTpBar(positions, quoteSrc) {
      const bar = document.getElementById("chartDragTpBar");
      if (!bar) return;
      const list = Array.isArray(positions) ? positions : [];
      const activeSeries = String(STATE.series || "").toUpperCase();
      const pos = list.find((p) => String(p.ticker || "").toUpperCase().startsWith(activeSeries + "-"));
      if (!pos) {
        STATE.chartActiveTpPos = null;
        bar.classList.add("hidden");
        return;
      }
      STATE.chartActiveTpPos = pos;
      bar.classList.remove("hidden");
      const qMap = STATE.live?.market_data?.position_quotes || {};
      const perTk = qMap[pos.ticker];
      const curBid = perTk
        ? (pos.side === "yes" ? perTk.yes_bid : perTk.no_bid)
        : (quoteSrc?.ticker === pos.ticker ? (pos.side === "yes" ? quoteSrc.yes_bid : quoteSrc.no_bid) : null);

      const infoEl = document.getElementById("chartDragTpPosInfo");
      const prevEl = document.getElementById("chartDragTpPreview");
      const slider = document.getElementById("chartTpRangeSlider");
      const targetCents = pos.tp_price || Math.min(99, Number(pos.entry_cents || 50) + 15);

      if (infoEl) {
        infoEl.innerHTML = `<strong class="${pos.side === 'yes' ? 'text-emerald-300' : 'text-rose-300'}">${pos.contracts}× ${String(pos.side).toUpperCase()}</strong> · Entrada <strong>${pos.entry_cents}¢</strong>${curBid != null ? ` · Bid <strong>${curBid}¢</strong>` : ""}`;
      }
      if (slider && document.activeElement !== slider) {
        slider.value = String(targetCents);
      }
      const shownTp = slider && document.activeElement === slider ? Number(slider.value) : targetCents;
      if (prevEl) {
        const profitUsd = ((shownTp - Number(pos.entry_cents || 0)) * Number(pos.contracts || 0)) / 100;
        prevEl.className = "font-bold " + (profitUsd >= 0 ? "text-emerald-300" : "text-rose-300");
        prevEl.textContent = `TP ${shownTp}¢ (${profitUsd >= 0 ? "+" : ""}$${profitUsd.toFixed(2)})`;
      }
    }

    function onChartTpSliderInput(val) {
      const pos = STATE.chartActiveTpPos;
      const prevEl = document.getElementById("chartDragTpPreview");
      if (!pos || !prevEl) return;
      const tp = Number(val || 50);
      const profitUsd = ((tp - Number(pos.entry_cents || 0)) * Number(pos.contracts || 0)) / 100;
      prevEl.className = "font-bold " + (profitUsd >= 0 ? "text-emerald-300" : "text-rose-300");
      prevEl.textContent = `TP ${tp}¢ (${profitUsd >= 0 ? "+" : ""}$${profitUsd.toFixed(2)}) — ${tr("Suelta para enviar", "Release to apply")}`;
    }

    async function onChartTpSliderCommit(val) {
      const pos = STATE.chartActiveTpPos;
      if (!pos) return;
      const tp = Math.max(2, Math.min(99, Math.round(Number(val || 0))));
      const safeId = "tpIn_" + pos.ticker.replace(/[^a-zA-Z0-9_]/g, "_");
      const inp = document.getElementById(safeId);
      if (inp) inp.value = String(tp);
      triggerHaptic([30]);
      await updatePositionTp(pos.ticker, safeId, tp);
    }

    function renderSeriesHourHeatmap(rows, blockedMap) {
      const box = document.getElementById("seriesHourHeatmapBox");
      if (!box) return;
      STATE.blockedHoursBySeries = blockedMap && typeof blockedMap === "object" ? blockedMap : {};
      const list = Array.isArray(rows) ? rows : [];
      if (!list.length) {
        box.innerHTML = `<div class="text-slate-500 py-4 text-center font-sans">${esc(tr("Aún no hay operaciones cerradas para poblar el mapa de calor horario 24h.", "No closed trades yet to populate the 24h profitability heatmap."))}</div>`;
        return;
      }

      const hdrHours = Array.from({ length: 24 }, (_, h) => `<th class="px-1 py-1 text-center text-[9px] text-slate-400 font-normal">${String(h).padStart(2, "0")}h</th>`).join("");
      const bodyRows = list.slice(0, 18).map((row) => {
        const ser = String(row.series || "");
        const catItem = KALSHI_15M_CATALOG.find((x) => x.ticker === ser);
        const label = catItem?.shortLabel || ser.replace(/^KX|15M$/g, "") || ser;
        const blockedArr = Array.isArray(STATE.blockedHoursBySeries[ser]) ? STATE.blockedHoursBySeries[ser] : [];
        const blockedSet = new Set(blockedArr.map((x) => Number(x)));
        const totCls = Number(row.total_pnl || 0) >= 0 ? "text-emerald-300" : "text-rose-300";

        const cells = (row.hours || []).map((cell) => {
          const h = Number(cell.hour);
          const isBlocked = blockedSet.has(h);
          const n = Number(cell.trades || 0);
          const pnl = Number(cell.pnl ?? cell.pnl_usd ?? 0);
          let cls = "bg-white/[0.02] hover:bg-white/[0.08] text-slate-600 border-white/[0.05]";
          let txt = "·";
          if (isBlocked) {
            cls = "bg-amber-500/25 hover:bg-amber-500/35 text-amber-200 border-amber-400/60 font-bold";
            txt = "🚫";
          } else if (n > 0) {
            txt = `${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl) >= 10 ? Math.round(Math.abs(pnl)) : Math.abs(pnl).toFixed(1)}`;
            cls = pnl > 0
              ? (pnl >= 10 ? "bg-emerald-500/30 hover:bg-emerald-500/40 text-emerald-100 border-emerald-400/50 font-bold" : "bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border-emerald-500/30")
              : pnl < 0
              ? (pnl <= -10 ? "bg-rose-500/30 hover:bg-rose-500/40 text-rose-100 border-rose-400/50 font-bold" : "bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border-rose-500/30")
              : "bg-sky-500/10 text-slate-300 border-sky-500/25";
          }
          const tip = `${ser} @ ${String(h).padStart(2, "0")}:00 — ${n} trades · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} · Win ${Number(cell.win_rate || 0).toFixed(0)}%${isBlocked ? " [BLOQUEADA]" : ""} (clic para alternar bloqueo)`;
          return `<td class="p-0.5"><button type="button" onclick="toggleSeriesBlockedHour('${esc(ser)}', ${h})" title="${esc(tip)}" class="w-full min-w-[36px] py-1 px-0.5 rounded border text-[9px] tabular-nums cursor-pointer transition-colors ${cls}">${txt}</button></td>`;
        }).join("");

        return `<tr class="border-t border-white/[0.05]">
          <td class="pr-2 py-1 font-bold text-slate-200 whitespace-nowrap">${esc(label)} <span class="text-[10px] font-normal ${totCls}">(${row.total_pnl >= 0 ? "+" : ""}$${Number(row.total_pnl || 0).toFixed(1)})</span></td>
          ${cells}
        </tr>`;
      }).join("");

      box.innerHTML = `<table class="w-full border-collapse">
        <thead><tr><th class="text-left pr-2 py-1 text-[10px] text-slate-400">${esc(tr("Serie (Total)", "Series (Total)"))}</th>${hdrHours}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>`;
    }

    async function toggleSeriesBlockedHour(series, hour) {
      try {
        const r = await fetch("/api/config/toggle-series-hour", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ series, hour }),
        });
        const j = await r.json();
        if (j.ok) {
          STATE.blockedHoursBySeries = j.blocked_hours_by_series || {};
          const bhEl = document.getElementById("cfg_blocked_hours_by_series");
          if (bhEl && document.activeElement !== bhEl) bhEl.value = JSON.stringify(STATE.blockedHoursBySeries);
          showToast(
            j.blocked
              ? tr(`🚫 Bloqueada hora ${String(hour).padStart(2, "0")}:00 para ${series}`, `🚫 Blocked ${String(hour).padStart(2, "0")}:00 on ${series}`)
              : tr(`✅ Desbloqueada hora ${String(hour).padStart(2, "0")}:00 para ${series}`, `✅ Unblocked ${String(hour).padStart(2, "0")}:00 on ${series}`),
            j.blocked ? "warn" : "ok"
          );
          loadAnalytics();
        }
      } catch {
        showToast(tr("Error alternando bloqueo horario", "Error toggling hour block"), "err");
      }
    }

    function closeTradePostMortem() {
      document.getElementById("postMortemModal")?.classList.add("hidden");
    }

    function renderPostMortemMiniChartSvg(candles, targetPrice, entryIso, exitIso) {
      const list = Array.isArray(candles) ? candles : [];
      if (!list.length) {
        return `<div class="rounded-lg bg-[#070B14] border border-white/[0.07] p-4 text-center text-slate-500 font-mono text-[11px]">${esc(tr("Velas históricas 1m fuera del caché reciente — resumen de piernas abajo.", "1m candles outside recent cache — leg breakdown shown below."))}</div>`;
      }
      const W = 680, H = 185, padL = 12, padR = 56, padT = 14, padB = 22;
      let minP = Infinity, maxP = -Infinity;
      for (const c of list) {
        if (Number(c.low) < minP) minP = Number(c.low);
        if (Number(c.high) > maxP) maxP = Number(c.high);
      }
      if (targetPrice && Number(targetPrice) > 0) {
        minP = Math.min(minP, Number(targetPrice));
        maxP = Math.max(maxP, Number(targetPrice));
      }
      const span = Math.max(1e-6, (maxP - minP) * 1.12);
      const lo = minP - span * 0.06;
      const hi = maxP + span * 0.06;
      const yOf = (px) => padT + ((hi - Number(px)) / Math.max(1e-9, hi - lo)) * (H - padT - padB);
      const stepX = (W - padL - padR) / Math.max(1, list.length);
      const bodyW = Math.max(3, Math.min(12, stepX * 0.64));
      const entrySec = entryIso ? Math.floor(Date.parse(entryIso) / 1000) : null;
      const exitSec = exitIso ? Math.floor(Date.parse(exitIso) / 1000) : null;

      const barsSvg = list.map((c, idx) => {
        const cx = padL + idx * stepX + stepX / 2;
        const yO = yOf(c.open), yC = yOf(c.close), yH = yOf(c.high), yL = yOf(c.low);
        const up = Number(c.close) >= Number(c.open);
        const col = up ? "#10B981" : "#F43F5E";
        const top = Math.min(yO, yC);
        const bh = Math.max(1.5, Math.abs(yC - yO));
        const barSec = Number(c.ts ?? c.time ?? 0);
        const isEntryBar = entrySec && Math.abs(barSec - entrySec) <= 45;
        const isExitBar = exitSec && Math.abs(barSec - exitSec) <= 45;
        const tag = isEntryBar
          ? `<circle cx="${cx.toFixed(1)}" cy="${(yL + 8).toFixed(1)}" r="4" fill="#38BDF8" />`
          : isExitBar
          ? `<circle cx="${cx.toFixed(1)}" cy="${(yH - 8).toFixed(1)}" r="4" fill="#FBBF24" />`
          : "";
        return `<line x1="${cx.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${col}" stroke-width="1.2"/>
          <rect x="${(cx - bodyW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${bh.toFixed(1)}" fill="${col}" rx="1"/>${tag}`;
      }).join("");

      const strikeSvg = targetPrice && Number(targetPrice) > 0
        ? `<line x1="${padL}" y1="${yOf(targetPrice).toFixed(1)}" x2="${W - padR}" y2="${yOf(targetPrice).toFixed(1)}" stroke="#34D399" stroke-width="1.3" stroke-dasharray="4,3"/>
           <text x="${W - padR + 4}" y="${(yOf(targetPrice) + 3).toFixed(1)}" fill="#34D399" font-size="9.5" font-family="JetBrains Mono">Strike</text>`
        : "";

      return `<div class="rounded-xl bg-[#070B14] border border-white/[0.08] p-2.5">
        <div class="flex items-center justify-between text-[10px] font-mono text-slate-400 mb-1 px-1">
          <span>Replay Velas 1m alrededor del bloque 15m</span>
          <span><span class="text-sky-400">● Entrada</span> · <span class="text-amber-300">● Salida/Cierre</span> · <span class="text-emerald-300">-- Strike</span></span>
        </div>
        <svg viewBox="0 0 ${W} ${H}" class="w-full h-auto block">${strikeSvg}${barsSvg}</svg>
      </div>`;
    }

    async function openTradePostMortem(tradeId) {
      if (!tradeId) return;
      const modal = document.getElementById("postMortemModal");
      const sub = document.getElementById("pmModalSub");
      const body = document.getElementById("pmModalBody");
      if (!modal || !body) return;
      modal.classList.remove("hidden");
      if (sub) sub.textContent = `#${tradeId}`;
      body.innerHTML = `<div class="text-slate-400 py-8 text-center font-mono">${esc(tr("Reconstruyendo bloque de 15 minutos...", "Reconstructing 15m round post-mortem..."))}</div>`;

      try {
        const r = await fetch(`/api/trades/${encodeURIComponent(tradeId)}/postmortem`);
        const j = await r.json();
        const t = j.clicked_trade || j.trade;
        if (!j.ok || !t) {
          body.innerHTML = `<div class="text-rose-400 py-6 text-center font-mono">${esc(j.error || "Error")}</div>`;
          return;
        }
        if (sub) sub.textContent = `${j.ticker || t.ticker} · #${t.id} · ${fmtLocalTs(t.created_at, true)}`;
        const actualPnl = Number(j.realized_pnl_usd ?? t.pnl_usd ?? 0);
        const win100 = j.counterfactual_win_100_usd;
        const loss0 = j.counterfactual_loss_0_usd;
        const cfHtml = win100 !== undefined
          ? `<div class="rounded-xl bg-[#0D1526] border border-sky-500/30 p-3 space-y-1 font-mono">
              <div class="text-[10px] uppercase tracking-wider text-sky-300 font-bold">⚖️ Auditoría Contrafactual (¿Qué pasaba aguantando a liquidación $1.00?)</div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-xs tabular-nums">
                <div><span class="text-slate-400">PnL Real Cerrado:</span> <strong class="${actualPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${actualPnl >= 0 ? "+" : ""}$${actualPnl.toFixed(2)}</strong></div>
                <div><span class="text-slate-400">Si ganaba a 100¢:</span> <strong class="text-emerald-300">+$${Number(win100).toFixed(2)}</strong></div>
                <div><span class="text-slate-400">Si perdía a 0¢:</span> <strong class="text-rose-300">${Number(loss0).toFixed(2).replace("-", "-$")}</strong></div>
              </div>
            </div>`
          : "";

        const mProbs = j.model_probs || j.prob_models;
        const pmModels = mProbs
          ? `<div class="rounded-xl bg-[#090E1A] border border-white/[0.07] p-3 font-mono text-[11px] flex flex-wrap items-center gap-3 tabular-nums">
              <span class="text-slate-400 font-bold">5 Modelos al Entrar P(YES):</span>
              ${Object.entries(mProbs).map(([k, v]) => typeof v === "number" ? `<span class="px-2 py-0.5 rounded bg-white/[0.04] text-sky-200">${esc(k)}: <strong>${(v * 100).toFixed(1)}%</strong></span>` : "").join("")}
            </div>`
          : "";

        const allLegs = [];
        if (j.entry_leg) allLegs.push(j.entry_leg);
        if (Array.isArray(j.exit_legs)) {
          for (const xl of j.exit_legs) {
            if (!allLegs.some((x) => x.id === xl.id)) allLegs.push(xl);
          }
        }
        if (!allLegs.length) allLegs.push(t);

        const legsHtml = allLegs.map((lg) => {
          const lp = Number(lg.pnl_usd || 0);
          const lCls = lp > 0 ? "text-emerald-300" : lp < 0 ? "text-rose-300" : "text-slate-300";
          return `<div class="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-white/[0.05] font-mono text-[11px] tabular-nums">
            <span><span class="text-slate-500">${esc(fmtLocalTs(lg.created_at, true))}</span> · <strong class="text-white">${esc(String(lg.side || "").toUpperCase())}</strong> · ${lg.contracts}× @ ${lg.price_cents}¢</span>
            <span class="${lCls} font-bold">${lp !== 0 ? `${lp >= 0 ? "+" : ""}$${lp.toFixed(2)}` : `$${Number(lg.cost_usd || 0).toFixed(2)}`}</span>
            <div class="w-full text-[10px] text-slate-400">${esc(lg.reason || "")}</div>
          </div>`;
        }).join("");

        const exc = j.excursion;
        const holdLabel = exc && exc.hold_seconds != null
          ? (exc.hold_seconds >= 60 ? `${Math.floor(exc.hold_seconds / 60)}m ${exc.hold_seconds % 60}s` : `${exc.hold_seconds}s`)
          : "--";
        const excHtml = exc
          ? `<div class="rounded-xl bg-[#0B1220] border border-emerald-500/25 p-3 space-y-1.5 font-mono">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-[10px] uppercase tracking-wider text-emerald-300 font-bold">Excursión MFE / MAE &amp; Eficiencia de Salida</span>
                <span class="text-[10px] text-slate-400">Duración: <strong class="text-slate-200">${esc(holdLabel)}</strong></span>
              </div>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-0.5 text-xs tabular-nums">
                <div><span class="text-slate-400 block text-[10px]">MFE (Máx. Favor)</span><strong class="text-emerald-300">${exc.mfe_pct != null ? `+${Number(exc.mfe_pct).toFixed(2)}%` : "--"}</strong></div>
                <div><span class="text-slate-400 block text-[10px]">MAE (Máx. Contra)</span><strong class="text-rose-300">${exc.mae_pct != null ? `-${Number(exc.mae_pct).toFixed(2)}%` : "--"}</strong></div>
                <div><span class="text-slate-400 block text-[10px]">Captura vs 100¢</span><strong class="${Number(exc.exit_efficiency_pct || 0) >= 50 ? 'text-emerald-300' : 'text-amber-300'}">${exc.exit_efficiency_pct != null ? `${Number(exc.exit_efficiency_pct).toFixed(1)}%` : "--"}</strong></div>
                <div><span class="text-slate-400 block text-[10px]">Velas 1m</span><strong class="text-sky-200">${Number(exc.candles_in_trade || 0)}</strong></div>
              </div>
              ${exc.verdict_es ? `<div class="text-[11px] text-slate-300 font-sans pt-1 border-t border-white/[0.06]">${esc(exc.verdict_es)}</div>` : ""}
            </div>`
          : "";

        const lastExit = Array.isArray(j.exit_legs) && j.exit_legs.length ? j.exit_legs[j.exit_legs.length - 1] : null;
        body.innerHTML = `
          ${renderPostMortemMiniChartSvg(j.candles_1m || j.candles || [], j.target_price, j.entry_leg?.created_at || t.created_at, lastExit?.created_at)}
          ${excHtml}
          ${cfHtml}
          ${pmModels}
          <div class="rounded-xl bg-[#090E1A] border border-white/[0.07] p-3 space-y-1">
            <div class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-bold mb-1">Secuencia Completa de Piernas en ${esc(j.ticker || t.ticker)}</div>
            ${legsHtml}
          </div>`;
      } catch {
        body.innerHTML = `<div class="text-rose-400 py-6 text-center font-mono">${esc(tr("Error de red cargando Replay Post-Mortem.", "Network error loading Post-Mortem Replay."))}</div>`;
      }
    }

    // ================= NAVIGATION =================

    function jumpToOpenPositions() {
      switchView("command");
      setTimeout(() => {
        document.getElementById("openPositionsPanel")?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
    }

    function syncStickySpotStrikeDelta(spotVal, strikeVal, yesIsAbove) {
      const deltaEl = document.getElementById("hdrStrikeDelta");
      if (!deltaEl) return;
      const sp = Number(spotVal || 0);
      const st = Number(strikeVal || 0);
      if (!(sp > 0 && st > 0)) {
        deltaEl.classList.add("hidden");
        return;
      }
      const rawPct = ((sp - st) / st) * 100;
      const yesWinning = yesIsAbove === false ? sp < st : sp >= st;
      deltaEl.textContent = `${rawPct >= 0 ? "▲ +" : "▼ "}${rawPct.toFixed(2)}%`;
      deltaEl.className =
        "text-[10px] font-bold px-1.5 py-0.5 rounded border " +
        (yesWinning
          ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
          : "bg-rose-500/15 border-rose-500/40 text-rose-300");
    }

    function syncStickyBotAndSignalUi(liveObj) {
      const j = liveObj || STATE.live || {};
      const pill = document.getElementById("hdrBotStatusPill");
      const dot = document.getElementById("hdrBotStatusDot");
      const txt = document.getElementById("hdrBotStatusText");
      if (pill && dot && txt) {
        if (j.running && j.pause_reason) {
          txt.textContent = tr("EN ESPERA", "STANDBY");
          pill.className = "inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border font-mono text-[10px] sm:text-[11px] font-bold transition-colors cursor-pointer shrink-0 whitespace-nowrap bg-amber-500/15 border-amber-400/45 text-amber-200";
          dot.className = "h-1.5 w-1.5 sm:h-2 sm:w-2 rounded-full bg-amber-400";
        } else if (j.running) {
          txt.textContent = tr("ACTIVO", "RUNNING");
          pill.className = "inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border font-mono text-[10px] sm:text-[11px] font-bold transition-colors cursor-pointer shrink-0 whitespace-nowrap bg-emerald-500/15 border-emerald-400/45 text-emerald-300";
          dot.className = "h-1.5 w-1.5 sm:h-2 sm:w-2 rounded-full bg-emerald-400 animate-pulse";
        } else {
          txt.textContent = tr("DETENIDO", "STOPPED");
          pill.className = "inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border font-mono text-[10px] sm:text-[11px] font-bold transition-colors cursor-pointer shrink-0 whitespace-nowrap bg-white/[0.04] border-white/15 text-slate-300";
          dot.className = "h-1.5 w-1.5 sm:h-2 sm:w-2 rounded-full bg-slate-500";
        }
      }

      const sigEl = document.getElementById("hdrSignalBadge");
      if (sigEl) {
        const dec = String(j.analysis?.decision || "wait").toUpperCase();
        if (dec === "YES") {
          sigEl.textContent = "YES ▲";
          sigEl.className = "px-2 py-1 rounded-md border font-mono text-[10px] font-extrabold bg-emerald-500/20 border-emerald-400/50 text-emerald-200 cursor-pointer shrink-0 whitespace-nowrap";
        } else if (dec === "NO") {
          sigEl.textContent = "NO ▼";
          sigEl.className = "px-2 py-1 rounded-md border font-mono text-[10px] font-extrabold bg-rose-500/20 border-rose-400/50 text-rose-200 cursor-pointer shrink-0 whitespace-nowrap";
        } else {
          sigEl.textContent = tr("ESPERA", "WAIT");
          sigEl.className = "px-2 py-1 rounded-md border font-mono text-[10px] font-bold bg-white/[0.05] border-white/10 text-slate-300 cursor-pointer shrink-0 whitespace-nowrap";
        }
      }
    }

    function getSidebarIsMobile() {
      return typeof window !== "undefined" && window.innerWidth < 1024;
    }

    function applySidebarLayout() {
      const aside = document.getElementById("appSidebar");
      const backdrop = document.getElementById("sidebarBackdrop");
      const btnToggle = document.getElementById("btnToggleSidebar");
      const btnFlip = document.getElementById("btnFlipSidebarSide");
      const side = STATE.sidebarSide === "right" ? "right" : "left";
      const open = Boolean(STATE.sidebarOpen);
      const isMob = getSidebarIsMobile();

      document.body.dataset.sidebarSide = side;
      document.body.dataset.sidebarOpen = open ? "true" : "false";

      if (aside) {
        aside.setAttribute("data-side", side);
        aside.setAttribute("data-open", open ? "true" : "false");
      }
      if (backdrop) {
        backdrop.classList.toggle("hidden", !(isMob && open));
      }
      if (btnToggle) {
        btnToggle.setAttribute("aria-expanded", open ? "true" : "false");
      }
      if (btnFlip) {
        btnFlip.textContent = side === "left" ? "⇆ Der" : "⇆ Izq";
      }

      if (typeof syncFixedHudSpacer === "function") {
        setTimeout(() => syncFixedHudSpacer(), 240);
      }
      if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.handleResize === "function") {
        setTimeout(() => window.CoinbaseProChartsUI.handleResize(), 240);
      }
    }

    function toggleSidebar() {
      STATE.sidebarOpen = !STATE.sidebarOpen;
      if (!getSidebarIsMobile()) {
        try {
          localStorage.setItem("kalshi_sidebar_open", STATE.sidebarOpen ? "1" : "0");
        } catch {}
      }
      applySidebarLayout();
    }

    function openSidebar() {
      STATE.sidebarOpen = true;
      if (!getSidebarIsMobile()) {
        try {
          localStorage.setItem("kalshi_sidebar_open", "1");
        } catch {}
      }
      applySidebarLayout();
    }

    function closeSidebar() {
      STATE.sidebarOpen = false;
      if (!getSidebarIsMobile()) {
        try {
          localStorage.setItem("kalshi_sidebar_open", "0");
        } catch {}
      }
      applySidebarLayout();
    }

    function toggleSidebarSide() {
      STATE.sidebarSide = STATE.sidebarSide === "right" ? "left" : "right";
      try {
        localStorage.setItem("kalshi_sidebar_side", STATE.sidebarSide);
      } catch {}
      applySidebarLayout();
    }

    function initSidebarDrawer() {
      try {
        const savedSide = localStorage.getItem("kalshi_sidebar_side");
        STATE.sidebarSide = savedSide === "right" ? "right" : "left";
        const savedOpen = localStorage.getItem("kalshi_sidebar_open");
        STATE.sidebarOpen = getSidebarIsMobile() ? false : savedOpen !== "0";
      } catch {
        STATE.sidebarSide = "left";
        STATE.sidebarOpen = !getSidebarIsMobile();
      }
      applySidebarLayout();

      let wasMobile = getSidebarIsMobile();
      window.addEventListener("resize", () => {
        const nowMob = getSidebarIsMobile();
        if (nowMob !== wasMobile) {
          wasMobile = nowMob;
          if (nowMob) {
            STATE.sidebarOpen = false;
          } else {
            try {
              STATE.sidebarOpen = localStorage.getItem("kalshi_sidebar_open") !== "0";
            } catch {
              STATE.sidebarOpen = true;
            }
          }
          applySidebarLayout();
        }
      });

      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && STATE.sidebarOpen && getSidebarIsMobile()) {
          closeSidebar();
        }
      });
    }

    function isKalshiLiveView(viewName) {
      const v = String(viewName ?? STATE.view ?? "command").trim();
      return v === "command" || v === "markets";
    }

    function isCoinbaseView(viewName) {
      const v = String(viewName ?? STATE.view ?? "").trim();
      return (
        v === "coinbase" ||
        v === "portfolio" ||
        v === "coinbase-charts" ||
        v === "coinbase-analytics"
      );
    }

    function switchView(name) {
      STATE.view = name;
      const domSection =
        name === "markets" ? "command" : name === "logs" ? "analytics" : name;
      document.querySelectorAll(".view-section").forEach((s) => s.classList.add("hidden"));
      const target = document.getElementById("view-" + domSection);
      if (target) target.classList.remove("hidden");

      const sidebarActiveKey =
        domSection === "portfolio" ||
        domSection === "coinbase" ||
        domSection === "coinbase-charts" ||
        domSection === "coinbase-analytics"
          ? "coinbase"
          : domSection === "strategies"
          ? "command"
          : domSection;

      document.querySelectorAll(".nav-btn").forEach((b) => {
        b.classList.remove("bg-white/[0.08]", "text-white", "border-white/10");
        b.classList.add("text-slate-400", "border-transparent");
      });
      const activeNav =
        document.getElementById("nav-" + sidebarActiveKey) ||
        document.getElementById("nav-" + name) ||
        document.getElementById("nav-" + domSection);
      if (activeNav) {
        activeNav.classList.add("bg-white/[0.08]", "text-white", "border-white/10");
        activeNav.classList.remove("text-slate-400", "border-transparent");
      }
      document.querySelectorAll(".nav-sub-btn").forEach((sb) => {
        sb.classList.remove("bg-sky-500/15", "text-sky-200", "border-sky-400/35");
        sb.classList.add("text-slate-400", "border-transparent");
      });
      const activeSubNav = document.getElementById("nav-sub-" + domSection);
      if (activeSubNav) {
        activeSubNav.classList.add("bg-sky-500/15", "text-sky-200", "border-sky-400/35");
        activeSubNav.classList.remove("text-slate-400", "border-transparent");
      }

      if (getSidebarIsMobile() && STATE.sidebarOpen) {
        closeSidebar();
      }

      const hud = document.getElementById("stickyTelemetryHud");
      if (hud) {
        hud.setAttribute("data-view-scope", isCoinbaseView(domSection) ? "coinbase" : "kalshi");
      }
      if (typeof syncFixedHudSpacer === "function") {
        syncFixedHudSpacer();
      }

      if (typeof renderSlPausedBar === "function") {
        renderSlPausedBar(STATE.live?.sl_paused_series || STATE.live?.paused_series || STATE.slPausedSeries || []);
      }

      const apiBanner = document.getElementById("apiBanner");
      if (apiBanner) {
        const isCryptoOrConfig =
          domSection === "config" ||
          domSection === "apis" ||
          isCoinbaseView(domSection);
        apiBanner.classList.toggle("hidden", isCryptoOrConfig || Boolean(STATE.hasApiKeys));
      }

      if (domSection === "command") {
        if (typeof connectChartStream === "function") connectChartStream(STATE.series);
        requestAnimationFrame(() => {
          const c = tvChart ? document.getElementById("tvChartContainer") : null;
          const cw = c ? c.clientWidth : 0;
          const pmEl = document.getElementById("probModelsD3");
          if (pmEl && pmEl.clientWidth > 0) STATE.probModelsWidth = pmEl.clientWidth;
          if (tvChart && cw > 0) tvChart.applyOptions({ width: cw });
          refreshProbModels();
          if (name === "markets") {
            const dr = document.getElementById("cmdMultiSeriesDrawer");
            if (dr && !STATE.multiSeriesScan && dr.classList.contains("hidden")) {
              dr.classList.remove("hidden");
              renderMultiSeriesPickers();
            }
            document.getElementById("multiScanStrip")?.scrollIntoView({ behavior: "smooth", block: "start" });
          } else {
            window.scrollTo({ top: 0, behavior: "smooth" });
          }
        });
      } else {
        if (typeof disconnectChartStream === "function") disconnectChartStream();
        if (domSection === "analytics") {
          loadAnalytics();
          setTimeout(() => {
            if (name === "logs") {
              document.getElementById("logsExecutionPanel")?.scrollIntoView({ behavior: "smooth", block: "start" });
            } else {
              window.scrollTo({ top: 0, behavior: "smooth" });
            }
          }, 50);
        } else if (domSection === "strategies") {
          highlightActivePresetCard();
          renderCustomPresets();
          loadLocalMlStatus();
          window.scrollTo({ top: 0, behavior: "smooth" });
        } else if (domSection === "config") {
          syncEndgameSoundButtonUi();
          ensureCryptoPortfolioBundleLoaded("config");
          window.scrollTo({ top: 0, behavior: "smooth" });
        } else if (domSection === "apis") {
          if (typeof syncApisTabConnectionUi === "function") syncApisTabConnectionUi();
          ensureCryptoPortfolioBundleLoaded("apis");
          window.scrollTo({ top: 0, behavior: "smooth" });
        } else if (
          domSection === "portfolio" ||
          domSection === "coinbase" ||
          domSection === "coinbase-charts" ||
          domSection === "coinbase-analytics"
        ) {
          ensureCryptoPortfolioBundleLoaded(name);
          window.scrollTo({ top: 0, behavior: "smooth" });
        } else {
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      }
    }

    let cryptoBundleLoading = false;
    let cryptoChartsBundleLoading = false;
    function ensureCryptoPortfolioBundleLoaded(activeViewName) {
      const targetView = activeViewName || STATE.view;
      if (window.CryptoPortfolioUI && typeof window.CryptoPortfolioUI.onTabActivated === "function") {
        window.CryptoPortfolioUI.onTabActivated();
      } else if (!cryptoBundleLoading) {
        cryptoBundleLoading = true;
        const sc = document.createElement("script");
        sc.src = "/app-crypto-portfolio.js";
        sc.async = true;
        sc.onload = function () {
          cryptoBundleLoading = false;
          if (window.CryptoPortfolioUI && typeof window.CryptoPortfolioUI.onTabActivated === "function") {
            window.CryptoPortfolioUI.onTabActivated();
          }
        };
        sc.onerror = function () {
          cryptoBundleLoading = false;
        };
        document.body.appendChild(sc);
      }

      if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.onTabActivated === "function") {
        window.CoinbaseProChartsUI.onTabActivated(targetView);
      } else if (!cryptoChartsBundleLoading) {
        cryptoChartsBundleLoading = true;
        const sc2 = document.createElement("script");
        sc2.src = "/app-coinbase-pro-charts.js";
        sc2.async = true;
        sc2.onload = function () {
          cryptoChartsBundleLoading = false;
          if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.onTabActivated === "function") {
            window.CoinbaseProChartsUI.onTabActivated(STATE.view);
          }
        };
        sc2.onerror = function () {
          cryptoChartsBundleLoading = false;
        };
        document.body.appendChild(sc2);
      }
    }

    function highlightActivePresetCard() {
      document.querySelectorAll(".preset-card").forEach((card) => {
        const match = card.dataset.strategy === STATE.strategyMode && card.dataset.model === STATE.probModel;
        card.classList.toggle("border-emerald-500/45", match);
        card.classList.toggle("bg-[#111e24]", match);
      });
    }

    function updateSeriesButtonsUi(series) {
      document.querySelectorAll(".series-btn").forEach((b) => {
        const on = b.dataset.series === series;
        b.classList.remove("bg-sky-500/15", "text-sky-300", "border-sky-500/35", "bg-white/[0.03]", "text-slate-400", "border-white/[0.07]", "hover:text-white");
        if (on) {
          b.classList.add("bg-sky-500/15", "text-sky-300", "border-sky-500/35");
        } else {
          b.classList.add("bg-white/[0.03]", "text-slate-400", "border-white/[0.07]", "hover:text-white");
        }
      });
      const sbSel = document.getElementById("sidebarSeriesSelect");
      if (sbSel) sbSel.value = series;
      const mobSel = document.getElementById("mobSeriesSelect");
      if (mobSel) mobSel.value = series;
    }

    async function switchSeries(series) {
      try {
        const r = await fetch("/api/series/switch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ series_ticker: series }),
        });
        const j = await r.json();
        if (!j.ok) return showToast(j.error || tr("Error cambiando serie", "Error switching series"), "err");
        STATE.series = series;
        STATE.chartStrike = null;
        STATE.chartStrikeLinePrice = null;
        STATE.lastTickSpot = null;
        STATE.lastTickSpotTsMs = 0;
        STATE.liveTicks1s = [];
        STATE.chartRows = [];
        STATE.chartFitKey = "";
        if (typeof resetChartSeriesForSwitch === "function") resetChartSeriesForSwitch();
        updateSeriesButtonsUi(series);
        const cfgSel = document.getElementById("cfg_series_ticker");
        if (cfgSel) cfgSel.value = series;
        const btSel = document.getElementById("btSeries");
        if (btSel) btSel.value = series;
        showToast(tr("Mercado cambiado a ", "Market switched to ") + series, "ok");
        loadChart(STATE.chartLimit);
        if (typeof connectChartStream === "function") connectChartStream(series);
        pollCopilot(true);
        pollLive();
        refreshProbModels();
      } catch {
        showToast(tr("Error de red cambiando serie", "Network error switching series"), "err");
      }
    }

    async function toggleCloseOnly() {
      try {
        const r = await fetch("/api/bot/close-only", { method: "POST" });
        const j = await r.json();
        if (j.ok) {
          const btn = document.getElementById("closeOnlyBtn");
          btn.classList.toggle("bg-amber-500/20", j.close_only);
          btn.classList.toggle("text-amber-200", j.close_only);
          btn.classList.toggle("border-amber-500/35", j.close_only);
          showToast(j.close_only
            ? tr("Solo Cerrar activado (no abrirá nuevas entradas)", "Close-Only enabled (no new entries)")
            : tr("Solo Cerrar desactivado", "Close-Only disabled"), "info");
        }
      } catch {}
    }

    // ================= ORDER EXECUTION ENGINE =================

    function setOrderAction(act) {
      STATE.orderAction = act;
      const buyBtn = document.getElementById("actBuyBtn");
      const sellBtn = document.getElementById("actSellBtn");
      const btnY = document.getElementById("btnSendYes");
      const btnN = document.getElementById("btnSendNo");
      const tpWrap = document.getElementById("autoTpWrap");

      if (act === "buy") {
        buyBtn.className = "py-1.5 rounded-md text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 cursor-pointer transition-colors";
        sellBtn.className = "py-1.5 rounded-md text-xs font-bold text-slate-400 hover:text-white border border-transparent cursor-pointer transition-colors";
        btnY.textContent = tr("Comprar YES", "Buy YES");
        btnN.textContent = tr("Comprar NO", "Buy NO");
        tpWrap.classList.remove("opacity-40");
      } else {
        sellBtn.className = "py-1.5 rounded-md text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/35 cursor-pointer transition-colors";
        buyBtn.className = "py-1.5 rounded-md text-xs font-bold text-slate-400 hover:text-white border border-transparent cursor-pointer transition-colors";
        btnY.textContent = tr("Vender YES", "Sell YES");
        btnN.textContent = tr("Vender NO", "Sell NO");
        tpWrap.classList.add("opacity-40");
      }
    }

    function setManualOrderUnit(unit) {
      STATE.manualOrderUnit = unit === "contracts" ? "contracts" : "usd";
      const isUsd = STATE.manualOrderUnit === "usd";
      const btnUsd = document.getElementById("ordUnitUsdBtn");
      const btnCt = document.getElementById("ordUnitCtBtn");
      const lbl = document.getElementById("ordSizeLabel");
      const inp = document.getElementById("ordContracts");
      const chipsRow = document.getElementById("ordQuickChipsRow");

      if (btnUsd && btnCt) {
        btnUsd.className = isUsd
          ? "px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold cursor-pointer transition-colors"
          : "px-1.5 py-0.5 rounded text-slate-400 hover:text-white cursor-pointer transition-colors";
        btnCt.className = !isUsd
          ? "px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold cursor-pointer transition-colors"
          : "px-1.5 py-0.5 rounded text-slate-400 hover:text-white cursor-pointer transition-colors";
      }
      if (lbl) lbl.textContent = isUsd ? tr("Monto (USD)", "Amount (USD)") : tr("Contratos", "Contracts");
      if (inp) {
        inp.setAttribute("inputmode", isUsd ? "decimal" : "numeric");
        const parsedCur = parseStrictNumberClient(inp.value, { kind: "float", min: 0, max: 25000, decimals: 2 });
        if (parsedCur.ok && parsedCur.value > 25000) inp.value = "25000";
        if (!isUsd) {
          inp.value = parsedCur.ok && parsedCur.value >= 1 ? String(Math.trunc(parsedCur.value)) : "10";
        }
      }
      if (chipsRow) {
        if (isUsd) {
          chipsRow.innerHTML =
            `<span class="text-[10px] font-mono uppercase text-slate-500 mr-0.5">${esc(tr("Monto:", "Size:"))}</span>` +
            [[25, "$25"], [100, "$100"], [500, "$500"], [1500, "$1.5K"], [5000, "$5K"], [10000, "$10K"]]
              .map(([v, txt]) => `<button type="button" onclick="setQty(${v})" class="px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.08] font-mono text-[11px] text-slate-300 cursor-pointer tabular-nums">${txt}</button>`)
              .join("");
        } else {
          chipsRow.innerHTML =
            `<span class="text-[10px] font-mono uppercase text-slate-500 mr-0.5">${esc(tr("Cant:", "Qty:"))}</span>` +
            [[10, "10"], [100, "100"], [500, "500"], [2500, "2.5K"], [10000, "10K"]]
              .map(([v, txt]) => `<button type="button" onclick="setQty(${v})" class="px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.08] font-mono text-[11px] text-slate-300 cursor-pointer tabular-nums">${txt}</button>`)
              .join("");
        }
      }
      updateManualOrderPreview();
    }

    function setQty(n) {
      const inp = document.getElementById("ordContracts");
      if (inp) inp.value = String(n);
      updateManualOrderPreview();
    }

    function updateManualOrderPreview() {
      const prevEl = document.getElementById("ordSizePreview");
      if (!prevEl) return;
      const sizeParsed = parseStrictNumberClient(document.getElementById("ordContracts")?.value ?? "", {
        kind: STATE.manualOrderUnit === "usd" ? "float" : "int",
        min: 0,
        max: 25000,
        decimals: 2,
      });
      const rawVal = sizeParsed.ok ? Math.max(0, sizeParsed.value) : 0;
      const pxParsed = parseStrictNumberClient(document.getElementById("ordPrice")?.value ?? "", { kind: "int", min: 1, max: 99 });
      const explicitPx = pxParsed.ok ? pxParsed.value : 0;
      const c = STATE.copilot || {};
      const refAsk = explicitPx >= 1 && explicitPx <= 99 ? explicitPx : (c.yes_ask || c.no_ask || 50);
      const yesAskRows = Array.isArray(c.book?.no) ? c.book.no : [];
      const noAskRows = Array.isArray(c.book?.yes) ? c.book.yes : [];
      const sumDepth = (rows) => rows.reduce((acc, lv) => acc + Math.max(0, Number(lv?.[1] || 0)), 0);
      const bestDepth = Math.max(sumDepth(yesAskRows), sumDepth(noAskRows));
      const bestDepthUsd = (bestDepth * refAsk) / 100;

      let estCt = 0;
      let estUsd = 0;
      if (STATE.manualOrderUnit === "usd") {
        estUsd = Math.min(25000, rawVal);
        const budgetCents = Math.round(estUsd * 100);
        estCt = refAsk > 0 ? Math.max(0, Math.min(25000, Math.floor(budgetCents / refAsk))) : 0;
        estUsd = (estCt * refAsk) / 100;
      } else {
        estCt = Math.min(25000, Math.trunc(rawVal));
        estUsd = (estCt * refAsk) / 100;
      }
      const payoutUsd = estCt * 1.0;
      const netProfitWin = Math.max(0, payoutUsd - estUsd - 0.07 * (refAsk / 100) * (1 - refAsk / 100) * estCt);

      const depthWarn = bestDepth > 0 && estCt > bestDepth
        ? `<span class="text-amber-300">${esc(tr(`Libro $${bestDepthUsd.toFixed(0)} (${bestDepth}ct) → IOC+Maker`, `Book $${bestDepthUsd.toFixed(0)} (${bestDepth}ct) → IOC+Maker`))}</span>`
        : bestDepth > 0
        ? `<span class="text-slate-500">${esc(tr(`Liquidez Ask: ~$${bestDepthUsd.toFixed(0)} (${bestDepth}ct)`, `Ask Liquidity: ~$${bestDepthUsd.toFixed(0)} (${bestDepth}ct)`))}</span>`
        : "";
      prevEl.innerHTML = `<span><strong class="text-emerald-300">$${estUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong> <span class="text-slate-400">(${estCt.toLocaleString("en-US")} ct @ $${(refAsk / 100).toFixed(2)})</span> · ${esc(tr("Si gana:", "Win net:"))} <strong class="text-white">+$${netProfitWin.toLocaleString("en-US", { maximumFractionDigits: 0 })}</strong></span>${depthWarn}`;
    }

    function onOrderTypeChange() {
      const t = document.getElementById("ordType").value;
      const px = document.getElementById("ordPrice");
      px.placeholder = t === "limit" ? tr("Precio Maker ¢", "Maker Price ¢") : tr("Auto (Ask/Bid)", "Auto (Ask/Bid)");
      updateManualOrderPreview();
    }

    function fillQuickPrice(mode, forcedSide) {
      const side = forcedSide || "yes";
      const c = STATE.copilot;
      const bid = side === "yes" ? c.yes_bid : c.no_bid;
      const ask = side === "yes" ? c.yes_ask : c.no_ask;
      let val = null;
      if (mode === "bid" && bid != null) val = bid;
      else if (mode === "bid1" && bid != null) val = Math.min(99, bid + 1);
      else if (mode === "ask" && ask != null) val = ask;
      else if (mode === "mid" && bid != null && ask != null) val = Math.round((bid + ask) / 2);
      if (val != null) {
        document.getElementById("ordType").value = "limit";
        document.getElementById("ordPrice").value = String(val);
        onOrderTypeChange();
      } else {
        showToast(tr("Aún sin cotización en vivo para rellenar precio.", "Waiting for live quotes to prefill price."), "info");
      }
    }

    function clickBookLevel(side, bidCents) {
      document.getElementById("ordType").value = "limit";
      document.getElementById("ordPrice").value = String(bidCents);
      onOrderTypeChange();
      showToast(tr(`Precio fijado en ${bidCents}¢ (${side.toUpperCase()} Limit Maker)`, `Price set to ${bidCents}¢ (${side.toUpperCase()} Limit Maker)`), "info");
    }

    async function sendManualOrder(side) {
      if (STATE.orderInFlight) return;
      const sizeEl = document.getElementById("ordContracts");
      const pxEl = document.getElementById("ordPrice");
      const tpEl = document.getElementById("ordAutoTp");
      const msgBox = document.getElementById("orderResultMsg");
      const isUsd = STATE.manualOrderUnit === "usd";

      const sizeParsed = parseStrictNumberClient(sizeEl?.value ?? "", {
        kind: isUsd ? "float" : "int",
        min: 1,
        max: isUsd ? 25000 : 50000,
        decimals: 2,
        es: isUsd ? "Monto (USD)" : "Contratos",
        en: isUsd ? "Amount (USD)" : "Contracts",
      });
      if (!sizeParsed.ok) {
        markInputValidationError(sizeEl);
        setInlineNotice(msgBox, "err", sizeParsed.error);
        showToast(sizeParsed.error, "err");
        return;
      }
      sizeEl.value = sizeParsed.normalizedStr;

      const rawPxStr = String(pxEl?.value ?? "").trim();
      let cleanLimitPx = "";
      if (rawPxStr !== "") {
        const pxParsed = parseStrictNumberClient(rawPxStr, {
          kind: "int",
          min: 1,
          max: 99,
          es: "Precio Límite (¢)",
          en: "Limit Price (¢)",
        });
        if (!pxParsed.ok) {
          markInputValidationError(pxEl);
          setInlineNotice(msgBox, "err", pxParsed.error);
          showToast(pxParsed.error, "err");
          return;
        }
        cleanLimitPx = pxParsed.normalizedStr;
        pxEl.value = cleanLimitPx;
      }

      let cleanAutoTp = 0;
      if (STATE.orderAction === "buy" && String(tpEl?.value ?? "").trim() !== "") {
        const tpParsed = parseStrictNumberClient(tpEl.value, {
          kind: "int",
          min: 0,
          max: 80,
          es: "Auto-TP (¢)",
          en: "Auto-TP (¢)",
        });
        if (!tpParsed.ok) {
          markInputValidationError(tpEl);
          setInlineNotice(msgBox, "err", tpParsed.error);
          showToast(tpParsed.error, "err");
          return;
        }
        cleanAutoTp = tpParsed.value;
        tpEl.value = tpParsed.normalizedStr;
      }

      STATE.orderInFlight = true;
      const btnY = document.getElementById("btnSendYes");
      const btnN = document.getElementById("btnSendNo");
      btnY.disabled = true;
      btnN.disabled = true;
      setInlineNotice(msgBox, "info", tr("Enviando orden directa a Kalshi V2...", "Routing direct order to Kalshi V2..."));

      const payload = {
        side,
        action: STATE.orderAction,
        order_type: document.getElementById("ordType").value,
        contracts: !isUsd ? sizeParsed.value : 1,
        usd_amount: isUsd ? sizeParsed.value : undefined,
        limit_cents: cleanLimitPx,
        auto_tp_cents: STATE.orderAction === "buy" ? cleanAutoTp : 0,
        ticker: STATE.copilot.ticker || "",
      };

      try {
        const r = await fetch("/api/manual/order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const j = await r.json();
        if (j.ok) {
          const lat = j.kalshi_ms != null ? `${j.latency_ms}ms (Kalshi ${j.kalshi_ms}ms)` : `${j.latency_ms || "--"}ms`;
          document.getElementById("execLatencyTag").textContent = lat;
          const verb = j.filled > 0 ? tr(`Llenada ${j.filled}x`, `Filled ${j.filled}x`) : `Resting ${j.contracts}x`;
          const makerTxt = j.maker_overflow_contracts > 0
            ? ` + ${j.maker_overflow_contracts}x Limit Maker @ ${j.maker_overflow_price_cents}¢`
            : "";
          const tpTxt = j.tp_cents ? ` · TP @ ${j.tp_cents}¢` : "";
          const summary = `${verb} ${j.action.toUpperCase()} ${j.side.toUpperCase()} @ ${j.price_cents}¢${makerTxt}${tpTxt} · ${lat}`;
          setInlineNotice(msgBox, "ok", summary);
          showToast(summary, "ok");
          pollCopilot();
          pollLive();
        } else {
          const errTxt = sanitizeErrorText(j.error || tr("Error enviando orden", "Order submission failed"));
          setInlineNotice(msgBox, "err", errTxt);
          showToast(errTxt, "err");
        }
      } catch {
        setInlineNotice(msgBox, "err", tr("Error de conexión al enviar la orden.", "Connection error while sending order."));
      } finally {
        STATE.orderInFlight = false;
        btnY.disabled = false;
        btnN.disabled = false;
      }
    }

    async function closePosition(ticker) {
      showToast(tr(`Cerrando posición ${ticker}...`, `Closing position ${ticker}...`), "info");
      try {
        const r = await fetch("/api/position/close", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticker }),
        });
        const j = await r.json();
        if (j.ok) {
          const msg = j.already_closed
            ? tr(`Posición ${ticker} sincronizada (ya cerrada).`, `Position ${ticker} synced (already closed).`)
            : tr(`Cerrada ${j.filled}x en ${ticker} @ ${j.price_cents}¢ · PnL ${j.pnl_usd >= 0 ? "+" : ""}$${Number(j.pnl_usd || 0).toFixed(2)} (${j.latency_ms || "--"}ms)`, `Closed ${j.filled}x on ${ticker} @ ${j.price_cents}¢ · PnL ${j.pnl_usd >= 0 ? "+" : ""}$${Number(j.pnl_usd || 0).toFixed(2)} (${j.latency_ms || "--"}ms)`);
          showToast(msg, "ok");
          pollLive();
          pollCopilot();
        } else {
          showToast(j.error || tr("No se pudo cerrar la posición", "Could not close position"), "err");
        }
      } catch {
        showToast(tr("Error de red cerrando posición", "Network error closing position"), "err");
      }
    }

    async function partialClosePos(ticker, btn, ev) {
      if (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      if (btn) btn.disabled = true;
      showToast(tr(`Cerrando 50% en ${ticker} y activando Runner 100¢...`, `Closing 50% on ${ticker} and arming 100¢ Runner...`), "info");
      try {
        const r = await fetch("/api/position/close-partial", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticker, fraction: 0.5 }),
        });
        const j = await r.json();
        if (j.ok) {
          const pnl = Number(j.pnl_usd || 0);
          showToast(
            tr(
              `Vendido 50% (${j.filled}x @ ${j.price_cents}¢ · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}) · Restan ${j.remaining_contracts ?? 0}x Runner → 100¢`,
              `Sold 50% (${j.filled}x @ ${j.price_cents}¢ · PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}) · ${j.remaining_contracts ?? 0}x Runner → 100¢`
            ),
            "ok"
          );
          pollLive();
          pollCopilot(true);
        } else {
          showToast(j.error || tr("No se pudo cerrar el 50%", "Could not close 50%"), "err");
        }
      } catch {
        showToast(tr("Error de red cerrando 50%", "Network error closing 50%"), "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function syncScaleOut50ButtonUi() {
      const on = Boolean(STATE.scaleOut50Enabled);
      const cfgEl = document.getElementById("cfg_scale_out_50_enabled");
      if (cfgEl && document.activeElement !== cfgEl) cfgEl.value = on ? "1" : "0";
      const btn = document.getElementById("btnScaleOut50Toggle");
      if (!btn) return;
      btn.textContent = on ? tr("50% TP + 50%→100¢: ON", "50% TP + 50%→100¢: ON") : tr("50% TP + 50%→100¢: OFF", "50% TP + 50%→100¢: OFF");
      btn.className =
        "px-2 py-0.5 rounded border font-mono text-[10px] font-semibold cursor-pointer " +
        (on
          ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
          : "bg-white/[0.04] border-white/15 text-slate-400");
    }

    async function toggleScaleOut50() {
      const next = STATE.scaleOut50Enabled ? 0 : 1;
      try {
        const r = await fetch("/api/config/scale-out-toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        });
        const j = await r.json();
        if (j.ok) {
          STATE.scaleOut50Enabled = Boolean(j.scale_out_50_enabled);
          syncScaleOut50ButtonUi();
          showToast(
            STATE.scaleOut50Enabled
              ? tr("Toma Escalonada activada: 50% TP Maker + 50% gratis hacia 100¢.", "Scale-Out enabled: 50% TP Maker + 50% free Runner to 100¢.")
              : tr("Toma Escalonada desactivada: 100% salida en TP Maker.", "Scale-Out disabled: 100% exit at TP Maker."),
            "ok"
          );
        }
      } catch {
        showToast(tr("Error cambiando modo 50% TP", "Error toggling 50% TP mode"), "err");
      }
    }

    function syncEndgameSoundButtonUi() {
      const btn = document.getElementById("btnEndgameSoundToggle");
      if (!btn) return;
      const on = Boolean(STATE.endgameSoundEnabled);
      btn.textContent = on ? tr("🔔 Sonido: ON", "🔔 Sound: ON") : tr("🔕 Sonido: OFF", "🔕 Sound: OFF");
      btn.className =
        "px-2 py-1 rounded-md border font-semibold cursor-pointer " +
        (on
          ? "bg-amber-500/15 hover:bg-amber-500/25 border-amber-400/35 text-amber-200"
          : "bg-white/[0.04] hover:bg-white/[0.08] border-white/10 text-slate-400");
    }

    function toggleEndgameSound() {
      STATE.endgameSoundEnabled = !STATE.endgameSoundEnabled;
      localStorage.setItem("kalshi_endgame_sound", STATE.endgameSoundEnabled ? "1" : "0");
      syncEndgameSoundButtonUi();
      if (STATE.endgameSoundEnabled) playEndgameRadarChime(true);
    }

    function playEndgameRadarChime(force = false) {
      if (!force && !STATE.endgameSoundEnabled) return;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!window.__kalshiAudioCtx) window.__kalshiAudioCtx = new AudioCtx();
        const ctx = window.__kalshiAudioCtx;
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        const now = ctx.currentTime;
        const notes = [880, 1174.66, 1318.51];
        notes.forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(freq, now + idx * 0.11);
          gain.gain.setValueAtTime(0.001, now + idx * 0.11);
          gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.11 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.22);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + idx * 0.11);
          osc.stop(now + idx * 0.11 + 0.24);
        });
      } catch {}
    }

    function playProfitCashChime() {
      if (!STATE.endgameSoundEnabled) return;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!window.__kalshiAudioCtx) window.__kalshiAudioCtx = new AudioCtx();
        const ctx = window.__kalshiAudioCtx;
        if (ctx.state === "suspended") ctx.resume().catch(() => {});
        const now = ctx.currentTime;
        const notes = [1046.5, 1318.51, 1567.98, 2093.0];
        notes.forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(freq, now + idx * 0.075);
          gain.gain.setValueAtTime(0.001, now + idx * 0.075);
          gain.gain.exponentialRampToValueAtTime(0.13, now + idx * 0.075 + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.075 + 0.24);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + idx * 0.075);
          osc.stop(now + idx * 0.075 + 0.26);
        });
      } catch {}
    }

    async function rebalanceShardsQuick(btn) {
      const orig = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = "⚖️...";
      }
      try {
        const r = await fetch("/api/kalshi/rebalance-shards", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ crypto_pct: 45 }),
        });
        const j = await r.json();
        if (j.ok) {
          if (j.shards_summary) renderShardsHud(j.shards_summary);
          showToast("✓ " + (j.message || tr("Shards equilibrados 45% Cripto / 55% Macro.", "Shards rebalanced 45% Crypto / 55% Macro.")), "ok");
          pollLive();
        } else {
          showToast(j.error || tr("No se pudo equilibrar shards.", "Could not rebalance shards."), "warn");
        }
      } catch {
        showToast(tr("Error de red equilibrando shards.", "Network error rebalancing shards."), "err");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = orig || "⚖️ 45/55";
        }
      }
    }

    function renderShardsHud(sh) {
      const el = document.getElementById("hdrShardsText");
      if (!el) return;
      if (!sh || !sh.has_shards) {
        el.textContent = "";
        return;
      }
      const s2 = Number(sh.shard_2_crypto_usd || 0);
      const s0 = Number(sh.shard_0_macro_usd || 0);
      el.innerHTML = `<span class="text-sky-300">#2 $${s2.toFixed(0)}</span> <span class="text-slate-600">·</span> <span class="text-emerald-300">#0 $${s0.toFixed(0)}</span>`;
    }

    async function setQuickOpMode(opMode, btn) {
      if (btn) btn.disabled = true;
      try {
        const r = await fetch("/api/bot/quick-mode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ op_mode: opMode }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("No se pudo cambiar el modo.", "Could not switch mode."), "err");
          return;
        }
        renderQuickOpModeHud(j.quick_op_mode || opMode);
        if (j.config) {
          STATE.strategyMode = j.config.strategy_mode;
          STATE.probModel = j.config.prob_model || STATE.probModel;
          STATE.activeCustomPresetName = "";
          syncFormFromConfig(j.config);
        }
        renderActiveProfileHud({
          active_preset_key: j.active_preset_key,
          strategy_mode: j.config?.strategy_mode || STATE.strategyMode,
          prob_model: j.config?.prob_model || STATE.probModel,
          quick_op_mode: j.quick_op_mode || opMode,
          config: j.config,
        });
        showToast(j.message || tr("Modo operativo actualizado.", "Operational mode updated."), "ok");
        pollLive();
      } catch {
        showToast(tr("Error de red cambiando modo rápido.", "Network error switching quick mode."), "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function renderQuickOpModeHud(activeMode) {
      const cur = activeMode || "autonomous";
      STATE.quickOpMode = cur;
      document.querySelectorAll("#hdrQuickModeGroup .qmode-btn").forEach((b) => {
        const m = b.getAttribute("data-qmode");
        const isAct = m === cur;
        let cls = "qmode-btn px-2 py-0.5 rounded cursor-pointer transition-colors ";
        if (isAct) {
          if (m === "copilot_endgame") cls += "bg-emerald-500/25 border border-emerald-400/50 text-emerald-200";
          else if (m === "close_only") cls += "bg-amber-500/25 border border-amber-400/50 text-amber-200";
          else cls += "bg-sky-500/25 border border-sky-400/50 text-sky-200";
        } else {
          cls += "text-slate-400 hover:text-white border border-transparent";
        }
        b.className = cls;
      });
    }

    function renderTwap60sHud(twap) {
      const pill = document.getElementById("hdrTwap60sPill");
      if (!pill) return;
      if (!twap || !twap.active) {
        pill.classList.add("hidden");
        pill.textContent = "";
        return;
      }
      pill.classList.remove("hidden");
      const winYes = twap.winning_side === "yes";
      const safe = Boolean(twap.locked_safe);
      pill.className =
        "text-[10px] font-extrabold px-2 py-0.5 rounded border whitespace-nowrap tabular-nums " +
        (safe
          ? winYes
            ? "bg-emerald-500/20 border-emerald-400/55 text-emerald-200"
            : "bg-rose-500/20 border-rose-400/55 text-rose-200"
          : "bg-amber-500/20 border-amber-400/50 text-amber-200");
      const pDec = Number(twap.target_price || 0) < 10 ? 4 : 2;
      const sign = Number(twap.delta_vs_strike || 0) >= 0 ? "+" : "-";
      const absD = Math.abs(Number(twap.delta_vs_strike || 0)).toFixed(pDec);
      const tag = safe ? tr("AMARRADO", "LOCKED") : `${twap.locked_pct}%`;
      pill.textContent = `⏱ TWAP 60s: $${Number(twap.twap_price).toLocaleString("en-US", { minimumFractionDigits: pDec, maximumFractionDigits: pDec })} (${sign}$${absD} · ${String(twap.winning_side).toUpperCase()} · ${tag})`;
      if (twap.spot_needed_to_flip != null && twap.move_needed_pct != null) {
        pill.title = `Promedio BRTI 60s acumulado (${twap.elapsed_sec}/60s = ${twap.locked_pct}% fijado). Para voltear el resultado en los ${twap.seconds_left}s restantes el Spot necesitaría promediar $${Number(twap.spot_needed_to_flip).toLocaleString("en-US", { minimumFractionDigits: pDec, maximumFractionDigits: pDec })} (${twap.move_needed_pct >= 0 ? "+" : ""}${twap.move_needed_pct}%).`;
      }
    }

    function renderCompoundPlannerUi(cp) {
      if (!cp) return;
      const badgeEl = document.getElementById("cpGoalBadge");
      const tEl = document.getElementById("cpTodayTargetTxt");
      const lEl = document.getElementById("cpLocksTxt");
      const sepEl = document.getElementById("cpRoadmapSep");
      const rEl = document.getElementById("cpRoadmapTxt");
      const bEl = document.getElementById("btnAutoScaleLocksQuick");
      const goalUsd = Number(cp.daily_goal_final_usd || 0);
      const targetBankroll = Number(cp.target_bankroll_usd || cp.target_bankroll_for_400_usd || 0);
      const isAdmin = Boolean(cp.is_admin);
      const hasExplicitGoal = Boolean(cp.has_explicit_profit_goal) || isAdmin;

      if (badgeEl) {
        if (hasExplicitGoal && goalUsd > 0) {
          badgeEl.textContent = isAdmin && Math.round(goalUsd) === 400
            ? tr("📈 Ruta $400/día", "📈 $400/day Path")
            : `📈 ${tr("Meta", "Goal")} $${goalUsd.toFixed(0)}/${tr("día", "day")}`;
        } else {
          badgeEl.textContent = tr("📈 Plan Diario & Riesgo", "📈 Daily Plan & Risk");
        }
      }
      if (tEl) {
        const pnl = Number(cp.today_pnl_usd || 0);
        const sign = pnl >= 0 ? "+" : "";
        const pnlCls = pnl > 0 ? "text-emerald-300" : pnl < 0 ? "text-rose-300" : "text-slate-300";
        tEl.innerHTML = `${tr("Meta Hoy", "Today Goal")} (~${Number(cp.realistic_daily_target_pct || 7.3).toFixed(1)}%): <strong class="text-emerald-300">+$${Number(cp.today_compound_target_usd || 25).toFixed(2)}</strong> <span class="${pnlCls}">(${sign}$${pnl.toFixed(2)} · ${cp.today_progress_pct || 0}%)</span>`;
      }
      if (lEl && cp.locks) {
        const lk = cp.locks;
        const maxProfLbl = Number(lk.max_daily_profit_usd || 0) > 0
          ? `+$${Number(lk.max_daily_profit_usd).toFixed(0)}`
          : tr("Libre", "Open");
        lEl.innerHTML = `${tr("Candados", "Locks")}: <strong class="text-rose-300">-$${Number(lk.max_daily_loss_usd || 0).toFixed(0)}</strong> · <strong class="text-amber-200">+$${Number(lk.trailing_lock_activate_usd || 0).toFixed(0)} (${lk.trailing_lock_keep_pct}%)</strong> · <strong class="text-emerald-300">${maxProfLbl}</strong>`;
      }
      if (rEl) {
        if (!hasExplicitGoal) {
          rEl.textContent = "";
          rEl.classList.add("hidden");
          if (sepEl) {
            sepEl.classList.add("hidden");
            sepEl.classList.remove("md:inline");
          }
        } else {
          rEl.classList.remove("hidden");
          if (sepEl) {
            sepEl.classList.remove("hidden");
            sepEl.classList.add("md:inline");
          }
          const daysGoal = cp.est_compound_days_to_goal ?? cp.est_compound_days_to_400;
          if (Number(cp.balance_usd || 0) >= targetBankroll && targetBankroll > 0) {
            rEl.innerHTML = `<strong class="text-emerald-300">🏆 ${tr("Banca lista para", "Bankroll at")} +$${goalUsd.toFixed(0)}/${tr("día", "day")} ($${Number(cp.balance_usd).toFixed(0)})</strong>`;
          } else if (isAdmin) {
            rEl.innerHTML = `A $${goalUsd.toFixed(0)}/${tr("día", "day")}: <strong>~${daysGoal} ses.</strong> <span class="text-slate-400">(con +$2k: +$${Number(cp.with_2000_deposit_daily_usd || 0).toFixed(0)}/${tr("día", "day")} · ~${cp.with_2000_deposit_days_to_400} ses.)</span>`;
          } else {
            rEl.innerHTML = `${tr("A", "To")} +$${goalUsd.toFixed(0)}/${tr("día", "day")} ($${targetBankroll.toLocaleString("en-US")}): <strong>~${daysGoal} ses.</strong>`;
          }
        }
      }
      if (bEl && cp.locks) {
        const hasServerFlag = cp.locks.auto_scaled !== undefined && cp.locks.auto_scaled !== null;
        const on = hasServerFlag
          ? Boolean(cp.locks.auto_scaled)
          : Number(document.getElementById("cfg_auto_scale_daily_locks")?.value || 0) === 1;
        bEl.textContent = on ? "⚖️ Candados % Saldo: ON" : "⚖️ Candados % Saldo: OFF";
        bEl.className =
          "px-2 py-0.5 rounded border font-bold cursor-pointer transition-colors " +
          (on ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200" : "bg-white/[0.05] border-white/15 text-slate-300");
      }

      if (typeof renderBankrollLadderUi === "function") renderBankrollLadderUi(cp);
    }

    function renderGeminiQuotaBadgeUi(q) {
      const hdr = document.getElementById("geminiQuotaHeaderBadge");
      const apisBadge = document.getElementById("apisGeminiQuotaBadge");
      if (!q) {
        if (hdr) hdr.classList.add("hidden");
        if (apisBadge) apisBadge.classList.add("hidden");
        return;
      }
      const is402 = Boolean(q.is_prepayment_402 || q.http_code === 402);
      const isExhausted = Boolean(q.exhausted || q.status === "exhausted");
      const label = is402
        ? "Gemini IA: Sin créditos (402) · Circuit breaker activo"
        : isExhausted
        ? String(q.status_label_es || "Gemini IA: Cuota agotada")
        : q.status === "rpm_cooldown"
        ? String(q.status_label_es || "Gemini IA: Enfriamiento RPM")
        : q.status === "no_key"
        ? "Gemini IA: Sin API Key"
        : "Gemini IA: Activa";
      const cls = is402 || isExhausted
        ? "px-2 py-0.5 rounded border border-amber-400/45 bg-amber-500/15 text-[10px] font-mono font-bold text-amber-200"
        : q.status === "rpm_cooldown"
        ? "px-2 py-0.5 rounded border border-sky-400/40 bg-sky-500/15 text-[10px] font-mono font-bold text-sky-200"
        : q.status === "no_key"
        ? "px-2 py-0.5 rounded border border-white/15 bg-white/[0.05] text-[10px] font-mono font-bold text-slate-400"
        : "px-2 py-0.5 rounded border border-emerald-400/35 bg-emerald-500/15 text-[10px] font-mono font-bold text-emerald-200";
      if (apisBadge) {
        apisBadge.textContent = label;
        apisBadge.className = cls;
        apisBadge.classList.remove("hidden");
      }
      if (hdr) {
        if (is402 || isExhausted) {
          hdr.textContent = label;
          hdr.className =
            "hidden md:inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border font-mono text-[10px] font-bold bg-amber-500/15 border-amber-400/45 text-amber-200 cursor-pointer shrink-0 whitespace-nowrap";
        } else {
          hdr.classList.add("hidden");
        }
      }
    }

    async function toggleAutoScaleLocksQuick(btn) {
      if (btn) btn.disabled = true;
      try {
        const r = await fetch("/api/risk/auto-scale-locks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const j = await r.json();
        if (j.ok) {
          if (j.config) syncFormFromConfig(j.config);
          if (j.compound_planner) renderCompoundPlannerUi(j.compound_planner);
          if (j.trailing_lock) renderTrailingLockUi(j.trailing_lock);
          showToast(
            j.auto_scale_daily_locks
              ? tr("⚖️ Candados diarios auto-escalados a tu saldo real (4.5% Stop · 4.0% Candado · 8.7% Meta).", "⚖️ Daily locks auto-scaled to live balance.")
              : tr("Candados diarios en modo USD fijo manual.", "Daily locks set to manual static USD."),
            "ok"
          );
          pollLive();
        }
      } catch {
        showToast(tr("Error cambiando auto-escalado de candados.", "Error toggling auto-scaled locks."), "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function snipeEndgameNow(ticker, btn, customUsd) {
      const origLabel = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = tr("IOC...", "IOC...");
      }
      try {
        const payload = customUsd && Number(customUsd) > 0 ? { ticker, usd: Number(customUsd) } : { ticker };
        const r = await fetch("/api/endgame/snipe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const j = await r.json();
        if (j.ok) {
          showToast(
            tr(
              `🎯 Cierre 1:30 ejecutado: ${j.filled}× ${String(j.side || "").toUpperCase()} @ ${j.price_cents}¢ ($${Number(j.cost_usd || 0).toFixed(2)}) · Ganancia est. +$${Number(j.expected_profit_usd || 0).toFixed(2)} (${j.latency_ms}ms)`,
              `🎯 1:30 Snipe filled: ${j.filled}× ${String(j.side || "").toUpperCase()} @ ${j.price_cents}¢ ($${Number(j.cost_usd || 0).toFixed(2)}) · Est. +$${Number(j.expected_profit_usd || 0).toFixed(2)} (${j.latency_ms}ms)`
            ),
            "ok"
          );
          pollLive();
          pollCopilot(true);
        } else {
          showToast(j.error || tr("No se pudo ejecutar Cierre Seguro 1:30", "Could not execute 1:30 Snipe"), "warn");
        }
      } catch {
        showToast(tr("Error de red en Radar 1:30", "Network error on 1:30 Radar"), "err");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = origLabel || tr("⚡ 12%", "⚡ 12%");
        }
      }
    }

    function renderEndgameRadar(items) {
      const list = Array.isArray(items) ? items : [];
      STATE.endgameRadar = list;
      syncEndgameSoundButtonUi();

      const panel = document.getElementById("endgameRadarPanel");
      const dot = document.getElementById("endgameRadarDot");
      const summaryEl = document.getElementById("endgameRadarSummary");
      const cardsBox = document.getElementById("endgameRadarCards");
      const stickyStrip = document.getElementById("stickyEndgameStrip");
      const stickyContent = document.getElementById("stickyEndgameContent");

      const readyList = list.filter((x) => x.status === "ready" && !x.has_open_position);
      for (const rItem of readyList) {
        if (!STATE.seenEndgameReadyTickers.has(rItem.ticker)) {
          if (STATE.seenEndgameReadyTickers.size > 200) {
            const oldestTk = STATE.seenEndgameReadyTickers.values().next().value;
            if (oldestTk !== undefined) STATE.seenEndgameReadyTickers.delete(oldestTk);
          }
          STATE.seenEndgameReadyTickers.add(rItem.ticker);
          playEndgameRadarChime(false);
          const bookUsdAlert = rItem.book_available_usd ?? Number(((Number(rItem.top3_depth || 0) * Number(rItem.ask_cents || 92)) / 100).toFixed(0));
          sendLocalOsNotification(
            tr(`🎯 Cierre Seguro 1:30 LISTO — ${rItem.short_label}`, `🎯 1:30 Safe Close READY — ${rItem.short_label}`),
            `${String(rItem.side || "").toUpperCase()} @ ${rItem.ask_cents}¢ · +${Number(rItem.cushion_atr || 0).toFixed(1)}x ATR · Libro $${bookUsdAlert} (${rItem.top3_depth} ct)`,
            "endgame-" + rItem.ticker
          );
        }
      }

      const radarSig = list.length
        ? list
            .map((it) => `${it.ticker}:${it.status}:${it.seconds_left}:${it.ask_cents ?? ""}:${it.top3_depth}:${it.cushion_atr}:${it.has_open_position ? 1 : 0}`)
            .join("|")
        : "__EMPTY__";
      if (radarSig === STATE.lastEndgameRadarSig) return;
      STATE.lastEndgameRadarSig = radarSig;

      if (stickyStrip && stickyContent) {
        const hadHidden = stickyStrip.classList.contains("hidden");
        if (readyList.length > 0) {
          stickyStrip.classList.remove("hidden");
          stickyContent.innerHTML = readyList
            .slice(0, 3)
            .map((it) => {
              const bookUsd = Math.max(0, Number(it.book_available_usd ?? ((Number(it.top3_depth || 0) * Number(it.ask_cents || 92)) / 100)));
              const maxBookGain = Number(it.max_book_profit_usd ?? 0);
              return `<div class="inline-flex items-center gap-1.5 rounded-md bg-amber-500/15 border border-amber-400/45 px-2.5 py-0.5 text-amber-100">
                <span class="font-extrabold text-amber-300">🎯 1:30 ${esc(it.short_label)}</span>
                <span class="${it.side === 'yes' ? 'text-emerald-300' : 'text-rose-300'} font-bold">${esc(String(it.side).toUpperCase())} @ ${it.ask_cents}¢</span>
                <span class="text-slate-300">${it.seconds_left}s · +${Number(it.cushion_atr).toFixed(1)}x ATR · Disp: <strong class="text-white">$${bookUsd.toFixed(0)}</strong> (+$${maxBookGain.toFixed(1)})</span>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this)" class="px-2 py-0.5 rounded bg-emerald-500 hover:bg-emerald-400 text-[#04140c] font-bold text-[10px] cursor-pointer">⚡ $${Number(it.recommended_usd).toFixed(0)}</button>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this, 50)" class="px-1.5 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/45 text-emerald-200 font-bold text-[10px] cursor-pointer">$50</button>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this, 100)" class="px-1.5 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/45 text-emerald-200 font-bold text-[10px] cursor-pointer">$100</button>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this, ${Math.max(10, Math.round(bookUsd))})" class="px-1.5 py-0.5 rounded bg-amber-400/25 hover:bg-amber-400/40 border border-amber-300/50 text-amber-100 font-bold text-[10px] cursor-pointer" title="Tomar toda la liquidez disponible al Ask exacto sin barrido">Máx $${bookUsd.toFixed(0)}</button>
              </div>`;
            })
            .join("");
          if (hadHidden) syncFixedHudSpacer();
        } else if (!hadHidden) {
          stickyStrip.classList.add("hidden");
          stickyContent.innerHTML = "";
          syncFixedHudSpacer();
        }
      }

      if (!panel || !cardsBox || !summaryEl) return;

      // Hide Radar Cierre Seguro 1:30 completely while scanning/idle or outside final <= 90s window
      const activeWindowItems = list.filter((it) => {
        const secs = Number(it?.seconds_left ?? 0);
        const st = String(it?.status || "");
        return secs > 0 && secs <= 90 && (st === "ready" || st === "preparing");
      });

      if (!activeWindowItems.length) {
        panel.classList.add("hidden");
        cardsBox.classList.add("hidden");
        cardsBox.innerHTML = "";
        return;
      }

      const activeReadyList = activeWindowItems.filter((x) => x.status === "ready" && !x.has_open_position);
      const hasReady = activeReadyList.length > 0;
      panel.classList.remove("hidden");
      panel.className =
        "rounded-xl px-4 py-3 space-y-2.5 transition-all " +
        (hasReady
          ? "bg-[#0D1916] border-2 border-emerald-400/60 shadow-[0_0_24px_rgba(16,185,129,0.18)]"
          : "bg-[#111320] border border-amber-400/40");
      if (dot) {
        dot.className =
          "h-2.5 w-2.5 rounded-full animate-ping shrink-0 " + (hasReady ? "bg-emerald-400" : "bg-amber-400");
      }
      summaryEl.textContent = hasReady
        ? tr(
            `¡${activeReadyList.length} oportunidad(es) cumpliendo las 4 Reglas de Oro dentro de <= 1:30!`,
            `${activeReadyList.length} setup(s) passing all 4 Golden Rules inside <= 1:30!`
          )
        : tr(
            `${activeWindowItems.length} mercado(s) élite en ventana final <= 1:30 (verificando reglas)...`,
            `${activeWindowItems.length} elite market(s) inside final <= 1:30 window (checking rules)...`
          );

      cardsBox.classList.remove("hidden");
      cardsBox.innerHTML = activeWindowItems
        .map((it) => {
          const isReady = it.status === "ready";
          const sideCls = it.side === "yes" ? "text-emerald-400" : "text-rose-400";
          const bookUsd = Math.max(0, Number(it.book_available_usd ?? ((Number(it.top3_depth || 0) * Number(it.ask_cents || 92)) / 100)));
          const maxBookGain = Number(it.max_book_profit_usd ?? ((Number(it.top3_depth || 0) * Math.max(0, Number(it.net_yield_cents || 7))) / 100));
          const statusPill = it.has_open_position
            ? `<span class="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 text-[10px] font-bold">EN POSICIÓN</span>`
            : isReady
            ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/25 border border-emerald-400/40 text-emerald-200 text-[10px] font-extrabold">🎯 ¡LISTO 1:30!</span>`
            : `<span class="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px] font-semibold">⏳ PREPARANDO</span>`;
          const actionBtn = it.has_open_position
            ? `<span class="text-[10px] font-mono text-sky-300 font-semibold">${esc(tr("Posición activa → 100¢", "Active → 100¢"))}</span>`
            : isReady
            ? `<div class="flex flex-wrap items-center gap-1">
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this)" class="px-2 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-[#04140c] font-mono text-[10px] font-extrabold cursor-pointer">⚡ 12% ($${Number(it.recommended_usd).toFixed(0)})</button>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this, 50)" class="px-2 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/45 text-emerald-200 font-mono text-[10px] font-bold cursor-pointer">$50</button>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this, 100)" class="px-2 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/45 text-emerald-200 font-mono text-[10px] font-bold cursor-pointer">$100</button>
                <button type="button" onclick="snipeEndgameNow('${esc(it.ticker)}', this, ${Math.max(10, Math.round(bookUsd))})" class="px-2 py-1 rounded bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/45 text-amber-200 font-mono text-[10px] font-bold cursor-pointer" title="Comprar hasta el máximo disponible en el Ask sin barrido ($${bookUsd.toFixed(0)} → +$${maxBookGain.toFixed(2)})">Máx $${bookUsd.toFixed(0)}</button>
              </div>`
            : `<span class="text-[10px] font-mono text-slate-400 truncate max-w-[200px]" title="${esc(it.reason)}">${esc(it.reason)}</span>`;

          return `<div class="rounded-lg bg-[#070B14] border ${isReady ? 'border-emerald-400/45' : 'border-white/10'} p-3 space-y-2 font-mono">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <strong class="text-white text-xs font-extrabold">${esc(it.short_label)}</strong>
                <span class="font-bold text-xs ${sideCls}">${esc(String(it.side).toUpperCase())} @ ${it.ask_cents ?? '--'}¢</span>
              </div>
              <div class="flex items-center gap-1.5">
                <span class="px-1.5 py-0.5 rounded bg-white/[0.06] text-amber-300 text-[11px] font-bold tabular-nums">${it.seconds_left}s</span>
                ${statusPill}
              </div>
            </div>
            <div class="grid grid-cols-3 gap-1.5 text-[10px] text-slate-400 tabular-nums">
              <div>Colchón: <strong class="text-white">+${Number(it.cushion_atr).toFixed(1)}x ATR</strong></div>
              <div>Disp. Libro: <strong class="${it.top3_depth >= 35 ? 'text-emerald-300' : 'text-amber-300'}">$${bookUsd.toFixed(0)} (${it.top3_depth}ct)</strong></div>
              <div>Ganas Máx: <strong class="text-emerald-300">+$${maxBookGain.toFixed(2)}</strong></div>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-white/[0.06]">
              <button type="button" onclick="switchSeries('${esc(it.series)}')" class="px-2 py-0.5 rounded bg-white/[0.05] hover:bg-white/[0.12] text-slate-300 text-[10px] cursor-pointer">${esc(tr("Ver Gráfico", "View Chart"))}</button>
              ${actionBtn}
            </div>
          </div>`;
        })
        .join("");
    }

    function renderOrderbookFlowMeter(flow) {
      const lbl = document.getElementById("l2FlowLabel");
      const bar = document.getElementById("l2FlowYesBar");
      const yesCt = document.getElementById("l2FlowYesCt");
      const noCt = document.getElementById("l2FlowNoCt");
      const obiTxt = document.getElementById("l2FlowObiTxt");
      if (!lbl || !bar || !yesCt || !noCt || !obiTxt) return;
      if (!flow || !flow.has_depth) {
        lbl.textContent = tr("Libro delgado", "Thin book");
        lbl.className = "font-bold text-slate-500 truncate";
        bar.style.width = "50%";
        yesCt.textContent = "0 ct";
        noCt.textContent = "0 ct";
        obiTxt.textContent = "OBI 0%";
        return;
      }
      const share = Math.max(4, Math.min(96, Number(flow.yes_share_pct ?? 50)));
      bar.style.width = `${share}%`;
      yesCt.textContent = `${Number(flow.yes_total_contracts || 0).toLocaleString("en-US")} ct`;
      noCt.textContent = `${Number(flow.no_total_contracts || 0).toLocaleString("en-US")} ct`;
      const obiPct = Math.round(Number(flow.obi || 0) * 100);
      obiTxt.textContent = `OBI ${obiPct >= 0 ? "+" : ""}${obiPct}%`;
      lbl.textContent = STATE.lang === "en" ? (flow.label_en || flow.label_es) : (flow.label_es || "Equilibrio L2");
      lbl.className =
        "font-bold truncate " +
        (flow.pressure_side === "yes"
          ? "text-emerald-300"
          : flow.pressure_side === "no"
          ? "text-rose-300"
          : "text-slate-300");
    }

    async function closeAllPositions(btn) {
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        btn.textContent = tr("¿Cerrar Todas?", "Close All?");
        btn.className = "px-2 py-0.5 rounded bg-rose-600 text-white font-mono text-[10px] font-bold cursor-pointer";
        showToast(tr("Pulsa '¿Cerrar Todas?' de nuevo en 4s para liquidar todas las posiciones abiertas al mejor Bid.", "Click 'Close All?' again within 4s to liquidate all open positions at best Bid."), "warn");
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = tr("Cerrar Todas", "Close All");
            btn.className = "px-2 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 font-mono text-[10px] font-semibold text-rose-300 cursor-pointer";
          }
        }, 4500);
        return;
      }
      if (btn) {
        btn.dataset.armed = "0";
        btn.disabled = true;
        btn.textContent = tr("Cerrando...", "Closing...");
      }
      try {
        const r = await fetch("/api/positions/close-all", { method: "POST" });
        const j = await r.json();
        if (j.closed > 0 || j.ok) {
          const pnl = Number(j.total_pnl_usd || 0);
          showToast(
            tr(
              `Cerradas ${j.closed} posiciones · PnL neto ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`,
              `Closed ${j.closed} positions · Net PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}`
            ),
            j.failed > 0 ? "warn" : "ok"
          );
          pollCopilot(true);
          pollLive();
        } else {
          showToast((j.errors && j.errors[0]) || j.error || tr("No se pudieron cerrar las posiciones", "Could not close positions"), "err");
        }
      } catch {
        showToast(tr("Error de red cerrando posiciones", "Network error closing positions"), "err");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = tr("Cerrar Todas", "Close All");
          btn.className = "px-2 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 font-mono text-[10px] font-semibold text-rose-300 cursor-pointer whitespace-nowrap shrink-0";
        }
      }
    }

    async function updatePositionTp(ticker, inputId, explicitTpCents) {
      const inpEl = inputId ? document.getElementById(inputId) : null;
      const rawVal = explicitTpCents != null ? explicitTpCents : inpEl?.value;
      const tpParsed = parseStrictNumberClient(rawVal, {
        kind: "int",
        min: 2,
        max: 99,
        es: "Precio TP (¢)",
        en: "TP Price (¢)",
      });
      if (!tpParsed.ok) {
        if (inpEl) markInputValidationError(inpEl);
        return showToast(tpParsed.error, "err");
      }
      const val = tpParsed.value;
      if (inpEl) inpEl.value = tpParsed.normalizedStr;
      try {
        const r = await fetch("/api/position/update-tp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticker, tp_price_cents: val }),
        });
        const j = await r.json();
        if (j.ok) {
          const verb = j.executed_immediately
            ? tr("ejecutado de inmediato", "executed immediately")
            : j.amended
            ? tr("actualizado in-place", "amended in-place")
            : j.replaced
            ? tr("reemplazado", "replaced")
            : tr("colocado", "placed");
          showToast(`TP ${verb} @ ${j.tp_price}¢ (${j.latency_ms}ms)`, "ok");
          pollLive();
          pollCopilot(true);
        } else {
          showToast(j.error || tr("Error actualizando TP", "Error updating TP"), "err");
          pollLive();
          pollCopilot(true);
        }
      } catch {
        showToast(tr("Error de red actualizando TP", "Network error updating TP"), "err");
      }
    }

    function toggleEditOrder(orderId) {
      STATE.editingOrderId = STATE.editingOrderId === orderId ? null : orderId;
      renderRestingOrders(STATE.copilot.orders || []);
    }

    async function saveAmendOrder(orderId) {
      const ord = (STATE.copilot.orders || []).find((o) => o.order_id === orderId);
      if (!ord) return;
      const pxEl = document.getElementById("amendPx_" + orderId);
      const qtyEl = document.getElementById("amendQty_" + orderId);
      const pxParsed = parseStrictNumberClient(pxEl?.value ?? ord.price, {
        kind: "int",
        min: 1,
        max: 99,
        es: "Precio de orden (¢)",
        en: "Order price (¢)",
      });
      if (!pxParsed.ok) {
        markInputValidationError(pxEl);
        return showToast(pxParsed.error, "err");
      }
      const qtyParsed = parseStrictNumberClient(qtyEl?.value ?? ord.count, {
        kind: "int",
        min: 1,
        max: 50000,
        es: "Cantidad de contratos",
        en: "Contract quantity",
      });
      if (!qtyParsed.ok) {
        markInputValidationError(qtyEl);
        return showToast(qtyParsed.error, "err");
      }
      const newPx = pxParsed.value;
      const newQty = qtyParsed.value;

      try {
        const r = await fetch("/api/manual/amend-order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            order_id: ord.order_id,
            ticker: ord.ticker,
            side: ord.side,
            action: ord.action,
            price_cents: newPx,
            contracts: newQty,
            filled_count: ord.filled_count || 0,
            client_order_id: ord.client_order_id || "",
            exchange_index: ord.exchange_index,
          }),
        });
        const j = await r.json();
        if (j.ok) {
          STATE.editingOrderId = null;
          const mode = j.noop ? tr("sin cambios", "unchanged") : j.replaced ? tr("reemplazada", "replaced") : tr("actualizada in-place", "amended in-place");
          showToast(tr(`Orden ${mode}: ${j.contracts}x @ ${j.price_cents}¢ (${j.kalshi_ms ?? j.latency_ms}ms)`, `Order ${mode}: ${j.contracts}x @ ${j.price_cents}¢ (${j.kalshi_ms ?? j.latency_ms}ms)`), "ok");
          pollCopilot();
          pollLive();
        } else {
          showToast(j.error || tr("Error actualizando orden", "Error amending order"), "err");
        }
      } catch {
        showToast(tr("Error de red actualizando orden", "Network error amending order"), "err");
      }
    }

    // ================= LOCALE FORMATTERS, PER-PROFILE SL BOUNDS & ADMIN OVERRIDE =================
    function getAppLocale() {
      return STATE.lang === "en" ? "en-US" : "es-ES";
    }

    function fmtLocaleNum(val, decimals = 0) {
      const n = Number(val);
      if (!Number.isFinite(n)) return "--";
      try {
        return new Intl.NumberFormat(getAppLocale(), {
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        }).format(n);
      } catch {
        return n.toFixed(decimals);
      }
    }

    function fmtLocaleUsd(val, decimals = 2) {
      const n = Number(val);
      if (!Number.isFinite(n)) return "--";
      const sign = n < 0 ? "-" : "";
      return `${sign}$${fmtLocaleNum(Math.abs(n), decimals)}`;
    }

    function fmtLocaleTime(iso) {
      if (!iso) return "--";
      try {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso);
        return new Intl.DateTimeFormat(getAppLocale(), {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }).format(d);
      } catch {
        return String(iso);
      }
    }

    function updateSlBoundsHint() {
      const hintEl = document.getElementById("cfgSlBoundsHint");
      const stEl = document.getElementById("cfg_strategy_mode");
      if (!hintEl || !stEl) return;
      const mode = String(stEl.value || STATE.strategyMode || "ai_quant_hybrid");
      const bounds = (typeof STRATEGY_SL_BOUNDS === "object" && STRATEGY_SL_BOUNDS && STRATEGY_SL_BOUNDS[mode])
        ? STRATEGY_SL_BOUNDS[mode]
        : { min: 0, max: 30, defaultSl: 16 };
      hintEl.textContent = tr(
        `[${bounds.min}–${bounds.max}¢ · Def ${bounds.defaultSl}¢]`,
        `[${bounds.min}–${bounds.max}¢ · Def ${bounds.defaultSl}¢]`
      );
    }

    function renderAutoSwitchHistory(history, adminOverride) {
      const ov = String(adminOverride ?? STATE.adminStrategyOverride ?? "").trim();
      STATE.adminStrategyOverride = ov;
      const badge = document.getElementById("adminOverrideStatusBadge");
      if (badge) {
        if (ov) {
          const p = PRESETS?.[ov];
          const pName = p ? (STATE.lang === "en" ? (p.label_en || p.label) : p.label) : ov;
          badge.textContent = tr(`Override Admin Activo: ${pName}`, `Active Admin Override: ${pName}`);
          badge.className = "px-2.5 py-1 rounded-md font-mono text-[10px] font-bold border bg-amber-500/20 border-amber-400/50 text-amber-200";
        } else {
          badge.textContent = tr("Sin Override Admin", "No Admin Override");
          badge.className = "px-2.5 py-1 rounded-md font-mono text-[10px] font-bold border bg-white/[0.04] border-white/10 text-slate-400";
        }
      }
      const box = document.getElementById("autoSwitchHistoryList");
      if (!box) return;
      const rows = Array.isArray(history) ? history : [];
      if (!rows.length) {
        box.innerHTML = `<div class="py-2 text-center text-slate-500">${esc(tr("Sin cambios automáticos registrados en esta sesión.", "No automatic strategy switches logged in this session."))}</div>`;
        return;
      }
      box.innerHTML = rows.slice(0, 12).map((row) => {
        const src = String(row.source || "auto");
        const tagCls = src.startsWith("admin")
          ? "bg-amber-500/20 border-amber-400/40 text-amber-200"
          : "bg-sky-500/15 border-sky-400/35 text-sky-200";
        const srcLabel = src === "admin_override_global"
          ? tr("ADMIN GLOBAL", "GLOBAL ADMIN")
          : src === "admin_override"
            ? tr("ADMIN OVERRIDE", "ADMIN OVERRIDE")
            : tr("AUTO RÉGIMEN", "AUTO REGIME");
        return `<div class="rounded bg-[#090D16] border border-white/[0.06] px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-2 min-w-0">
            <span class="px-1.5 py-0.5 rounded border text-[9px] font-bold ${tagCls}">${esc(srcLabel)}</span>
            <span class="text-slate-400">${esc(row.from_preset || "manual")} →</span>
            <strong class="text-white">${esc(row.to_preset || "--")}</strong>
            <span class="text-slate-300 truncate">${esc(row.reason || "")}</span>
          </div>
          <span class="text-[10px] text-slate-500 shrink-0 tabular-nums">${esc(fmtLocaleTime(row.ts))}</span>
        </div>`;
      }).join("");
    }

    async function applyAdminStrategyOverride(clearMode = false) {
      const sel = document.getElementById("adminOverridePresetSelect");
      const scopeSel = document.getElementById("adminOverrideScopeSelect");
      const reasonIn = document.getElementById("adminOverrideReasonInput");
      const scope = scopeSel ? scopeSel.value : "user";
      const presetKey = clearMode ? "" : (sel ? sel.value : "");
      const reason = reasonIn ? reasonIn.value.trim() : "";
      try {
        const r = await fetch("/api/admin/strategy-override", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope, preset_key: presetKey, reason }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          showToast(j.error || tr("Error aplicando override admin.", "Error applying admin override."), "err");
          return;
        }
        STATE.adminStrategyOverride = j.override_preset || "";
        renderActiveProfileHud({
          active_preset_key: j.override_preset || STATE.activePresetKey,
          admin_strategy_override: STATE.adminStrategyOverride,
        });
        showToast(
          clearMode
            ? tr(`Override admin liberado (${j.updated_users} cuenta(s)).`, `Admin override cleared (${j.updated_users} account(s)).`)
            : tr(`Override admin fijado en ${j.override_preset} (${j.updated_users} cuenta(s)).`, `Admin override locked to ${j.override_preset} (${j.updated_users} account(s)).`),
          "ok"
        );
        if (typeof pollLive === "function") pollLive();
      } catch {
        showToast(tr("Error de red aplicando override admin.", "Network error applying admin override."), "err");
      }
    }

    // ================= FREE LOCAL ML ENGINE UI (SAFE DOM BINDINGS) =================
    let LOCAL_ML_CACHE = null;

    function setMlFeedback(msg, isError = false) {
      const el = document.getElementById("mlActionFeedback");
      if (!el) return;
      if (!msg) {
        el.textContent = "";
        el.classList.add("hidden");
        return;
      }
      el.textContent = msg;
      el.classList.remove("hidden", "text-slate-400", "text-emerald-300", "text-rose-300");
      el.classList.add(isError ? "text-rose-300" : "text-emerald-300");
    }

    function renderLocalMlPanel(data) {
      if (!data) return;
      LOCAL_ML_CACHE = data;
      const stats = data.stats || {};
      const model = data.model || null;
      const enabled = Boolean(data.user_enabled);

      const summaryLine = document.getElementById("mlSummaryLine");
      if (summaryLine) {
        if (model) {
          const srcTxt = model.source === "colab" ? "Colab" : "Web 1-Click";
          summaryLine.textContent = `${srcTxt} · ${model.version} · ${model.total_samples} ${tr("rondas", "rounds")} · Brier ${Number(model.val_brier).toFixed(4)}`;
        } else {
          summaryLine.textContent = tr(
            `Dataset 15m: ${stats.labeled_snapshots || 0} etiquetadas / ${stats.pending_snapshots || 0} pendientes · $0 API`,
            `15m Dataset: ${stats.labeled_snapshots || 0} labeled / ${stats.pending_snapshots || 0} pending · $0 API`
          );
        }
      }

      const btnToggle = document.getElementById("btnMlUserToggle");
      if (btnToggle) {
        btnToggle.textContent = enabled
          ? tr("6.º Modelo ML: ACTIVO", "6th ML Model: ON")
          : tr("6.º Modelo ML: APAGADO", "6th ML Model: OFF");
        btnToggle.className = enabled
          ? "px-3.5 py-2 rounded-md border text-xs font-bold cursor-pointer bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
          : "px-3.5 py-2 rounded-md border text-xs font-bold cursor-pointer bg-white/[0.05] border-white/15 text-slate-200";
      }

      const cfgSel = document.getElementById("cfg_ml_model_enabled");
      if (cfgSel) cfgSel.value = enabled ? "1" : "0";

      const statTotal = document.getElementById("mlStatTotal");
      const statLabeled = document.getElementById("mlStatLabeled");
      const statBrier = document.getElementById("mlStatBrier");
      const statAcc = document.getElementById("mlStatAcc");
      if (statTotal) statTotal.textContent = String(stats.total_snapshots ?? 0);
      if (statLabeled) statLabeled.textContent = `${stats.labeled_snapshots ?? 0} / ${stats.pending_snapshots ?? 0}`;
      if (statBrier) {
        statBrier.textContent = model
          ? `${Number(model.val_brier).toFixed(4)} vs ${Number(model.baseline_brier).toFixed(4)}`
          : "--";
      }
      if (statAcc) {
        statAcc.textContent = model ? `${(Number(model.val_accuracy) * 100).toFixed(1)}%` : "--";
      }

      const metaLine = document.getElementById("mlModelMetaLine");
      const featLine = document.getElementById("mlModelFeaturesLine");
      if (metaLine) {
        if (model) {
          const skill = Number(model.brier_skill_pct || 0);
          const warnTxt = model.maturity_warning
            ? tr(" · Aviso: <200 rondas (recomendado validar en DEMO)", " · Note: <200 rounds (DEMO validation recommended)")
            : "";
          metaLine.textContent =
            `${model.version} · ${model.kind} · ${tr("Peso", "Weight")} ${Math.round(Number(model.blend_weight || 0.2) * 100)}%` +
            ` · Train ${model.train_samples} / Val ${model.val_samples}` +
            ` · Skill ${skill >= 0 ? "+" : ""}${skill.toFixed(1)}%${warnTxt}`;
        } else {
          const minReq = stats.min_samples_to_train || 40;
          metaLine.textContent = tr(
            `Sin modelo global publicado. El recolector guarda rondas 15m automáticamente (mínimo ${minReq} liquidadas para entrenar en 1 clic).`,
            `No global model published yet. The collector records 15m rounds automatically (minimum ${minReq} settled rounds for 1-click training).`
          );
        }
      }
      const qLine = document.getElementById("mlQualityLine");
      if (qLine) {
        const qs = data.quality_summary;
        if (qs) {
          const isPass = qs.status === "PASS";
          qLine.className = isPass ? "text-[10px] text-emerald-300" : "text-[10px] text-amber-300";
          const failNote = !isPass && Array.isArray(qs.failures) && qs.failures.length > 0 ? ` · ${qs.failures[0]}` : "";
          qLine.textContent =
            `${tr("Calidad Dataset", "Dataset Quality")}: ${qs.status}` +
            ` · Late(<=1:30): ${qs.late_rows ?? 0}` +
            ` · ${tr("Precio inv.", "Inv. price")}: ${qs.invalid_price_pct ?? 0}%` +
            ` · ${tr("Pend.", "Pend.")}: ${qs.pending_pct ?? 0}%` +
            ` · Trades: ${qs.linked_trades ?? 0}${failNote}`;
        } else {
          qLine.textContent = "";
        }
      }
      if (featLine) {
        if (model && Array.isArray(model.top_features) && model.top_features.length > 0) {
          const topStr = model.top_features
            .map((f) => `${f.name}: ${Number(f.weight) >= 0 ? "+" : ""}${Number(f.weight).toFixed(2)}`)
            .join(" · ");
          featLine.textContent = `${tr("Top variables", "Top features")}: ${topStr}`;
          featLine.classList.remove("hidden");
        } else {
          featLine.textContent = "";
          featLine.classList.add("hidden");
        }
      }
    }

    async function loadLocalMlStatus() {
      try {
        const r = await fetch("/api/ml/status", { credentials: "same-origin" });
        if (!r.ok) return;
        const j = await r.json();
        if (j && j.ok) renderLocalMlPanel(j);
      } catch {}
    }

    async function toggleUserMlModel() {
      const nextEnabled = !(LOCAL_ML_CACHE && LOCAL_ML_CACHE.user_enabled);
      try {
        const r = await fetch("/api/ml/user-toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: nextEnabled ? 1 : 0 }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          showToast(j.error || tr("No se pudo actualizar el estado del 6.º modelo ML.", "Could not update 6th ML model status."), "err");
          return;
        }
        renderLocalMlPanel({ ...(LOCAL_ML_CACHE || {}), ...j });
        showToast(
          j.user_enabled
            ? tr("6.º Modelo ML activado en tu consenso y filtro +EV.", "6th ML Model enabled in your consensus and +EV filter.")
            : tr("6.º Modelo ML desactivado para tu bot.", "6th ML Model disabled for your bot."),
          "ok"
        );
      } catch {
        showToast(tr("Error de red actualizando el 6.º modelo ML.", "Network error updating 6th ML model."), "err");
      }
    }

    async function trainLocalMlModel() {
      const btn = document.getElementById("btnMlTrainNow");
      if (btn) btn.disabled = true;
      setMlFeedback(tr("Entrenando modelo walk-forward 75/25...", "Training 75/25 walk-forward model..."), false);
      try {
        const r = await fetch("/api/admin/ml/train", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blend_weight: 0.2 }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          setMlFeedback(j.error || tr("Error en entrenamiento.", "Training failed."), true);
          showToast(j.error || tr("Error entrenando modelo ML.", "Error training ML model."), "err");
          return;
        }
        renderLocalMlPanel({ ...(LOCAL_ML_CACHE || {}), model: j.model, stats: j.stats });
        setMlFeedback(
          tr(
            `Modelo publicado (${j.model.version}) · Brier OOS ${Number(j.model.val_brier).toFixed(4)} vs Libro ${Number(j.model.baseline_brier).toFixed(4)}.`,
            `Model published (${j.model.version}) · OOS Brier ${Number(j.model.val_brier).toFixed(4)} vs Book ${Number(j.model.baseline_brier).toFixed(4)}.`
          ),
          false
        );
        showToast(tr("Modelo ML local entrenado y publicado.", "Local ML model trained and published."), "ok");
      } catch {
        setMlFeedback(tr("Error de red durante entrenamiento.", "Network error during training."), true);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function bootstrapHistoricalMlModel() {
      const btn = document.getElementById("btnMlBootstrapHistorical");
      const btnTrain = document.getElementById("btnMlTrainNow");
      if (btn) btn.disabled = true;
      if (btnTrain) btnTrain.disabled = true;
      setMlFeedback(
        tr(
          "Descargando 10 días reales de Kalshi + Spot (BTC/ETH 15m) y entrenando GBDT multi-fase (~20s)...",
          "Downloading 10 real days of Kalshi + Spot (BTC/ETH 15m) and training all-phase GBDT (~20s)..."
        ),
        false
      );
      try {
        const r = await fetch("/api/admin/ml/bootstrap-historical", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ days: 10, blend_weight: 0.18 }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          setMlFeedback(j.error || tr("Error descargando/entrenando dataset histórico.", "Error downloading/training historical dataset."), true);
          showToast(j.error || tr("No se pudo entrenar con datos históricos.", "Historical ML training failed."), "err");
          return;
        }
        renderLocalMlPanel({ ...(LOCAL_ML_CACHE || {}), model: j.model, stats: j.stats });
        const f = j.fetched || {};
        setMlFeedback(
          tr(
            `Modelo GBDT publicado (${j.model.version}) · ${f.rounds_with_books || 0} rondas reales BTC/ETH · Brier OOS ${Number(j.model.val_brier).toFixed(5)} vs Libro ${Number(j.model.baseline_brier).toFixed(5)} (+${Number(j.model.brier_skill_pct || 0).toFixed(2)}% skill).`,
            `GBDT model published (${j.model.version}) · ${f.rounds_with_books || 0} real BTC/ETH rounds · OOS Brier ${Number(j.model.val_brier).toFixed(5)} vs Book ${Number(j.model.baseline_brier).toFixed(5)} (+${Number(j.model.brier_skill_pct || 0).toFixed(2)}% skill).`
          ),
          false
        );
        showToast(tr("Dataset 10D descargado y modelo GBDT publicado.", "10D dataset downloaded and GBDT model published."), "ok");
      } catch {
        setMlFeedback(tr("Error de red descargando datos históricos ML.", "Network error downloading historical ML data."), true);
      } finally {
        if (btn) btn.disabled = false;
        if (btnTrain) btnTrain.disabled = false;
      }
    }

    async function uploadLocalMlModelFile(input) {
      const file = input && input.files ? input.files[0] : null;
      if (!file) return;
      if (file.size > 240000) {
        setMlFeedback(tr("Archivo demasiado grande (máx 240 KB).", "File too large (max 240 KB)."), true);
        input.value = "";
        return;
      }
      try {
        const text = await file.text();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          setMlFeedback(tr("JSON inválido en el archivo seleccionado.", "Invalid JSON in selected file."), true);
          input.value = "";
          return;
        }
        const r = await fetch("/api/admin/ml/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: parsed }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          setMlFeedback(j.error || tr("Archivo de modelo rechazado.", "Model artifact rejected."), true);
          showToast(j.error || tr("Modelo JSON inválido.", "Invalid model JSON."), "err");
          return;
        }
        renderLocalMlPanel({ ...(LOCAL_ML_CACHE || {}), model: j.model, stats: j.stats });
        setMlFeedback(
          tr(`Modelo importado (${j.model.version} · ${j.model.kind}).`, `Model imported (${j.model.version} · ${j.model.kind}).`),
          false
        );
        showToast(tr("Modelo JSON importado correctamente.", "JSON model imported successfully."), "ok");
      } catch {
        setMlFeedback(tr("Error leyendo o enviando el archivo JSON.", "Error reading or uploading JSON file."), true);
      } finally {
        input.value = "";
      }
    }

    async function disableGlobalMlModel() {
      try {
        const r = await fetch("/api/admin/ml/disable", { method: "POST" });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          setMlFeedback(j.error || tr("No se pudo desactivar el modelo.", "Could not disable model."), true);
          return;
        }
        renderLocalMlPanel({ ...(LOCAL_ML_CACHE || {}), model: null, stats: j.stats });
        setMlFeedback(tr("Modelo global desactivado (dataset 15m conservado).", "Global model disabled (15m dataset preserved)."), false);
        showToast(tr("Modelo ML global desactivado.", "Global ML model disabled."), "ok");
      } catch {
        setMlFeedback(tr("Error de red desactivando modelo.", "Network error disabling model."), true);
      }
    }

    document.addEventListener("DOMContentLoaded", () => {
      initSidebarDrawer();
      updateSlBoundsHint();
      renderAutoSwitchHistory([], STATE.adminStrategyOverride);
      loadLocalMlStatus();
    });



