(function () {
  "use strict";

  // Centralized Spanish/English i18n catalog ready for translation
  const CRYPTO_I18N = {
    es: {
      supervisor_ok: "SUPERVISOR OPERATIVO · RIESGO EN LÍNEA",
      supervisor_paused: "ENTRADAS BLOQUEADAS · KILL SWITCH ACTIVO",
      pause_all_btn: "⏸ Pausar Todo (S1+S2+S3)",
      resume_all_btn: "▶ Reactivar Supervisor Global",
      mode_paper: "MODO PAPER (DATOS PÚBLICOS REALES)",
      mode_live: "MODO LIVE (DINERO REAL · RAMPA PROTEGIDA)",
      running: "ACTIVO",
      stopped: "DETENIDO",
      free: "LIBRE",
      saved_ok: "Configuración de portafolio guardada.",
      creds_saved: "Credenciales CDP verificadas y cifradas (Write-Only).",
      creds_deleted: "Credenciales CDP eliminadas; motor en PAPER.",
    },
    en: {
      supervisor_ok: "SUPERVISOR ACTIVE · RISK ONLINE",
      supervisor_paused: "ENTRIES BLOCKED · KILL SWITCH ACTIVE",
      pause_all_btn: "⏸ Pause All (S1+S2+S3)",
      resume_all_btn: "▶ Resume Global Supervisor",
      mode_paper: "PAPER MODE (REAL PUBLIC DATA)",
      mode_live: "LIVE MODE (REAL FUNDS · RAMP GUARD)",
      running: "ACTIVE",
      stopped: "STOPPED",
      free: "FREE",
      saved_ok: "Portfolio configuration saved.",
      creds_saved: "CDP credentials verified and encrypted (Write-Only).",
      creds_deleted: "CDP credentials deleted; engine switched to PAPER.",
    },
  };

  function tKey(key) {
    const lang = typeof window.CURRENT_LANG === "string" && window.CURRENT_LANG === "en" ? "en" : "es";
    return (CRYPTO_I18N[lang] && CRYPTO_I18N[lang][key]) || CRYPTO_I18N.es[key] || key;
  }

  function notifyToast(msg, tone) {
    if (typeof window.showToast === "function") {
      window.showToast(msg, tone || "info");
      return;
    }
    const bar = document.getElementById("toastBar");
    if (bar) {
      bar.textContent = msg;
      bar.classList.remove("hidden");
      setTimeout(() => bar.classList.add("hidden"), 3500);
    }
  }

  function fmtUsd(val) {
    const n = Number(val) || 0;
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return sign + "$" + Math.abs(n).toFixed(2);
  }

  function fmtAbsUsd(val) {
    const n = Number(val) || 0;
    return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  let latestOverviewPayload = null;
  let latestRulePresets = [];
  let rulesFormHydrated = false;
  let rulesFormDirty = false;
  let budgetFormDirty = false;
  let activeRulesPresetId = "institutional_default";
  let activeBacktestJobId = null;
  let backtestPollTimer = null;
  let autoPollTimer = null;
  let lwEquityChart = null;
  let lwEquitySeries = null;
  let hasCustomBacktestResult = false;
  let lastSeenCoinbaseTradesCount = -1;
  let refreshBalanceInFlight = false;

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function setTxt(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val === null || val === undefined ? "" : String(val);
  }

  async function apiJson(url, opts) {
    const res = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(opts && opts.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(opts || {}),
    });
    const data = await res.json().catch(() => ({ ok: false, error: "Respuesta inválida del servidor." }));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || "HTTP " + res.status);
      err.data = data;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function formatPaperDaysBadgeText(cfg) {
    const completed = cfg.paper_days_completed !== undefined ? cfg.paper_days_completed : 0;
    const required = cfg.min_paper_days_before_live !== undefined ? cfg.min_paper_days_before_live : 7;
    const cal = cfg.paper_days_calendar;
    const run = cfg.paper_days_running;
    if (cal !== undefined && run !== undefined) {
      return "Paper: " + completed + " / " + required + " días (cal: " + cal + "d · motor: " + run + "d)";
    }
    return "Paper: " + completed + " / " + required + " días";
  }

  function syncCoinbaseHeaderBadges(cfg, st) {
    const modeVal = (cfg && cfg.mode) || (st && st.mode);
    const modeBadge = document.getElementById("cbModeBadge");
    if (modeBadge && modeVal) {
      modeBadge.textContent = modeVal === "live" ? tKey("mode_live") : tKey("mode_paper");
      modeBadge.className =
        modeVal === "live"
          ? "px-2.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/50 font-mono text-[10px] font-extrabold text-amber-200 uppercase"
          : "px-2.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 font-mono text-[10px] font-extrabold text-sky-200 uppercase";
    }
    if (st && typeof st.running === "boolean") {
      const runBadge = document.getElementById("cbEngineRunBadge");
      if (runBadge) {
        runBadge.textContent = st.running ? tKey("running") : tKey("stopped");
        runBadge.className = st.running
          ? "px-2.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 font-mono text-[10px] font-bold text-emerald-200 uppercase"
          : "px-2.5 py-0.5 rounded bg-white/[0.07] border border-white/15 font-mono text-[10px] font-bold text-slate-300 uppercase";
      }
      const btnStart = document.getElementById("btnCbStart");
      const btnStop = document.getElementById("btnCbStop");
      if (btnStart && btnStop) {
        btnStart.classList.toggle("hidden", Boolean(st.running));
        btnStop.classList.toggle("hidden", !st.running);
      }
    }
    if (cfg && cfg.paper_days_completed !== undefined) {
      setTxt("cbPaperDaysBadge", formatPaperDaysBadgeText(cfg));
    } else if (st && st.paperDaysCompleted !== undefined) {
      setTxt(
        "cbPaperDaysBadge",
        formatPaperDaysBadgeText({
          paper_days_completed: st.paperDaysCompleted,
          paper_days_calendar: st.paperDaysCalendar,
          paper_days_running: st.paperDaysRunning,
          min_paper_days_before_live: st.minPaperDaysRequired,
        })
      );
    }
  }

  function syncCoinbaseStateFromPayload(data) {
    if (!data || typeof data !== "object") return;
    const cfg = data.coinbase_config || (data.mode ? { mode: data.mode, paper_days_completed: data.paper_days_completed, paper_days_calendar: data.paper_days_calendar, paper_days_running: data.paper_days_running } : null);
    const st = data.status || data.coinbase_status || null;
    if (latestOverviewPayload) {
      if (data.coinbase_config) latestOverviewPayload.coinbase_config = data.coinbase_config;
      if (st) latestOverviewPayload.coinbase_status = st;
    }
    syncCoinbaseHeaderBadges(cfg, st);
  }

  function renderRegimeBadge(el, regime) {
    if (!el) return;
    el.textContent = regime || "NEUTRAL";
    const map = {
      TREND_UP: "bg-emerald-500/20 border border-emerald-400/40 text-emerald-200",
      TREND_DOWN: "bg-rose-500/20 border border-rose-400/40 text-rose-200",
      RANGE_CALM: "bg-cyan-500/20 border border-cyan-400/40 text-cyan-200",
      VOL_SHOCK: "bg-amber-500/25 border border-amber-400/50 text-amber-200",
      NEUTRAL: "bg-white/[0.07] border border-white/10 text-slate-300",
    };
    el.className = "px-2 py-0.5 rounded font-mono text-[10px] font-bold " + (map[regime] || map.NEUTRAL);
  }

  function renderValidationBadge(el, labelOrSummary, metaEl) {
    if (!el) return;
    if (labelOrSummary && typeof labelOrSummary === "object") {
      const s = labelOrSummary;
      el.textContent = s.badgeLabel || "CUENTA: NO VALIDADO";
      el.title = s.explanationEs || "";
      el.className =
        s.badgeTone === "emerald"
          ? "shrink-0 px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 font-mono text-[10px] font-extrabold text-emerald-200 whitespace-nowrap"
          : s.badgeTone === "sky"
            ? "shrink-0 px-2 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 font-mono text-[10px] font-extrabold text-sky-200 whitespace-nowrap"
            : "shrink-0 px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 font-mono text-[10px] font-extrabold text-amber-200 whitespace-nowrap";
      if (metaEl) {
        metaEl.textContent = [s.presetTagEs, s.accountTagEs].filter(Boolean).join(" · ");
        metaEl.title = s.explanationEs || "";
      }
      return;
    }
    const label = String(labelOrSummary || "NO VALIDADO");
    const isVal = label === "VALIDADO";
    el.textContent = label;
    el.className = isVal
      ? "shrink-0 px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 font-mono text-[10px] font-extrabold text-emerald-200 whitespace-nowrap"
      : "shrink-0 px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 font-mono text-[10px] font-extrabold text-amber-200 whitespace-nowrap";
  }

  function renderCdpPermissionsStrip(perms) {
    const badge = document.getElementById("cbCdpPermsBadge");
    const flags = document.getElementById("cbCdpPermsFlags");
    const detail = document.getElementById("cbCdpPermsDetail");
    if (!badge || !flags || !detail || !perms) return;

    badge.textContent = perms.statusLabelEs || "Pendiente";
    badge.className =
      perms.status === "OK"
        ? "px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[10px] font-bold"
        : perms.status === "BLOCKED_TRANSFER" || perms.status === "MISSING_SCOPES"
          ? "px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/40 text-rose-200 text-[10px] font-bold"
          : "px-1.5 py-0.5 rounded bg-white/[0.06] border border-white/10 text-slate-300 text-[10px] font-bold";

    const fmtFlag = (label, val, invertGood) => {
      if (val === null || val === undefined) {
        return `<span class="text-slate-400">${label}=<strong class="text-slate-300">--</strong></span>`;
      }
      const isGood = invertGood ? val === false : val === true;
      const cls = isGood ? "text-emerald-300" : "text-rose-300";
      return `<span class="text-slate-400">${label}=<strong class="${cls}">${String(val)}</strong></span>`;
    };
    flags.innerHTML = [
      fmtFlag("View", perms.canView, false),
      fmtFlag("Trade", perms.canTrade, false),
      fmtFlag("can_transfer", perms.canTransfer, true),
    ].join('<span class="text-slate-600">·</span>');
    detail.textContent = perms.detailEs || "";
  }

  function renderCfmMarginFeasibilityPanel(feas) {
    const sub = document.getElementById("cbCfmMarginSubtitle");
    const badge = document.getElementById("cbCfmMarginStatusBadge");
    const alertBox = document.getElementById("cbCfmMarginAlertBanner");
    const tbody = document.getElementById("cbCfmMarginTableBody");
    const foot = document.getElementById("cbCfmMarginFootnote");
    if (!feas || !tbody) return;

    const srcLabel =
      feas.marginSource === "cfm_margin"
        ? "Margen disponible CFM"
        : feas.marginSource === "accounts_available" || feas.marginSource === "effective_balance"
          ? "Saldo real disponible"
          : feas.marginSource === "paper_capital"
            ? "Capital virtual Paper"
            : "Saldo";
    const pxLabel =
      feas.priceSource === "live_book"
        ? "precios L2 en vivo"
        : feas.priceSource === "cached_book"
          ? "precios públicos en vivo"
          : feas.priceSource === "mixed"
            ? "precios mixtos (vivo/ref)"
            : "precios de referencia";

    if (sub) {
      sub.textContent =
        `${srcLabel}: ${fmtAbsUsd(feas.availableMarginUsd)} USD · ` +
        `Regla riesgo: S1 ${(Number(feas.s1RiskPct || 0) * 100).toFixed(2)}% / S2 ${(Number(feas.s2RiskPct || 0) * 100).toFixed(2)}% ` +
        `(redondeo ≤ ${Number(feas.s1MaxRoundingOvershoot || 1.5).toFixed(2)}x) · Base ${pxLabel}.`;
    }

    const readyContracts = Array.isArray(feas.readyForLiveContracts) ? feas.readyForLiveContracts : [];
    const paperWarnEl = document.getElementById("cbCfmMarginPaperWarn");

    if (badge) {
      if (feas.overallStatus === "OK") {
        badge.textContent = "LISTO PARA VALIDAR EN LIVE";
        badge.className = "px-2.5 py-1 rounded bg-emerald-500/20 border border-emerald-400/45 font-mono text-[10px] font-bold text-emerald-200 uppercase self-start sm:self-center whitespace-nowrap";
      } else if (readyContracts.length > 0) {
        badge.textContent = "LISTO PARCIAL (LIVE)";
        badge.className = "px-2.5 py-1 rounded bg-sky-500/20 border border-sky-400/45 font-mono text-[10px] font-bold text-sky-200 uppercase self-start sm:self-center whitespace-nowrap";
      } else if (feas.overallStatus === "MARGIN_WARNING") {
        badge.textContent = "MARGEN OK · RIESGO EXCEDE";
        badge.className = "px-2.5 py-1 rounded bg-amber-500/20 border border-amber-400/45 font-mono text-[10px] font-bold text-amber-200 uppercase self-start sm:self-center whitespace-nowrap";
      } else {
        badge.textContent = "SALDO INSUFICIENTE";
        badge.className = "px-2.5 py-1 rounded bg-rose-500/20 border border-rose-500/45 font-mono text-[10px] font-bold text-rose-200 uppercase self-start sm:self-center whitespace-nowrap";
      }
    }

    if (alertBox) {
      if (feas.overallStatus === "OK" && readyContracts.length > 0) {
        alertBox.textContent = "✅ " + feas.headlineEs;
        alertBox.className = "rounded-lg bg-emerald-500/15 border border-emerald-400/40 px-3.5 py-2.5 text-xs text-emerald-100 leading-relaxed font-medium";
      } else if (readyContracts.length > 0) {
        const list = readyContracts.map((rc) => `${rc.asset} (${(rc.strategies || []).join("/")})`).join(", ");
        alertBox.textContent = `ℹ️ LISTO PARA VALIDAR EN LIVE (parcial): ${list}. ${feas.warningMessageEs || ""}`.trim();
        alertBox.className = "rounded-lg bg-sky-500/15 border border-sky-400/40 px-3.5 py-2.5 text-xs text-sky-100 leading-relaxed font-medium";
      } else if (feas.warningMessageEs) {
        alertBox.textContent = "⚠️ " + feas.warningMessageEs;
        alertBox.className =
          feas.overallStatus === "BLOCKED_INSUFFICIENT_MARGIN"
            ? "rounded-lg bg-rose-500/15 border border-rose-500/40 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed font-medium"
            : "rounded-lg bg-amber-500/15 border border-amber-400/40 px-3.5 py-2.5 text-xs text-amber-100 leading-relaxed font-medium";
      } else {
        alertBox.className = "hidden";
        alertBox.textContent = "";
      }
    }

    if (paperWarnEl) {
      if (feas.paperPerformanceWarningEs && readyContracts.length > 0) {
        paperWarnEl.textContent = "⚠️ " + feas.paperPerformanceWarningEs;
        paperWarnEl.className = "rounded-lg bg-amber-500/15 border border-amber-400/40 px-3.5 py-2 text-xs text-amber-100 leading-relaxed font-medium";
      } else {
        paperWarnEl.className = "hidden";
        paperWarnEl.textContent = "";
      }
    }

    const rows = Array.isArray(feas.contracts) ? feas.contracts : [];
    if (rows.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="py-3 text-center text-slate-400">Sin datos de contratos CFM.</td></tr>';
      return;
    }

    tbody.innerHTML = rows
      .map((c) => {
        const readyStrats = [
          c.readyForLiveValidationS1 ? "S1" : null,
          c.readyForLiveValidationS2 ? "S2" : null,
        ].filter(Boolean);
        let stCls = "bg-rose-500/20 border border-rose-500/40 text-rose-200";
        let stLabel = "NO ALCANZA";
        if (readyStrats.length > 0) {
          stCls = "bg-emerald-500/20 border border-emerald-400/45 text-emerald-200";
          stLabel = `LISTO LIVE (${readyStrats.join("/")})`;
        } else if (c.status === "OK_OVERNIGHT") {
          stCls = "bg-amber-500/20 border border-amber-400/40 text-amber-200";
          stLabel = "MARGEN OK · RIESGO";
        } else if (c.status === "SOLO_INTRADAY") {
          stCls = "bg-amber-500/20 border border-amber-400/40 text-amber-200";
          stLabel = "SOLO INTRADAY";
        }
        const riskMark = (ok, label) =>
          `<span class="${ok ? "text-emerald-300" : "text-rose-300"}">${label}:${ok ? "OK" : "EXCEDE"}</span>`;

        return `<tr title="${escHtml(c.reasonEs)}">
          <td class="py-2 pr-3 font-bold text-white whitespace-nowrap">${escHtml(c.asset)} <span class="text-slate-400 font-normal">· ${escHtml(c.productId)}</span><div class="text-[10px] text-slate-400 font-normal">${c.contractSize} ${escHtml(c.asset)}/ct</div></td>
          <td class="py-2 px-2 text-right text-slate-200 whitespace-nowrap">${fmtAbsUsd(c.priceUsd)}</td>
          <td class="py-2 px-2 text-right text-slate-200 whitespace-nowrap">${fmtAbsUsd(c.notionalPerCtUsd)}</td>
          <td class="py-2 px-2 text-right whitespace-nowrap ${c.fitsIntradayMargin ? "text-emerald-300" : "text-rose-300"}">${fmtAbsUsd(c.intradayMarginPerCtUsd)}<div class="text-[9px] text-slate-400">${c.intradayMarginRatePct}%</div></td>
          <td class="py-2 px-2 text-right whitespace-nowrap ${c.fitsOvernightLong ? "text-emerald-300" : "text-rose-300"}">${fmtAbsUsd(c.overnightMarginLongPerCtUsd)} / ${fmtAbsUsd(c.overnightMarginShortPerCtUsd)}<div class="text-[9px] text-slate-400">${c.overnightMarginRateLongPct}% / ${c.overnightMarginRateShortPct}%</div></td>
          <td class="py-2 px-2 text-right whitespace-nowrap text-slate-200">${fmtAbsUsd(c.est1CtStopRiskS1Usd)}<div class="text-[9px]">${riskMark(c.fitsS1RiskRule, "S1")} · ${riskMark(c.fitsS2RiskRule, "S2")}</div></td>
          <td class="py-2 px-2 text-right whitespace-nowrap text-sky-200">${fmtAbsUsd(c.minRealisticLiveCapitalS1Usd)} / ${fmtAbsUsd(c.minRealisticLiveCapitalS2Usd)}<div class="text-[9px] text-slate-400">Margen L: ${fmtAbsUsd(c.minCapitalMarginLongUsd)}</div></td>
          <td class="py-2 pl-2 whitespace-nowrap"><span class="px-1.5 py-0.5 rounded text-[9px] font-bold whitespace-nowrap ${stCls}">${stLabel}</span></td>
        </tr>`;
      })
      .join("");

    if (foot) {
      foot.textContent =
        `Mínimo realista LIVE (para 1 ct overnight con buffer ${feas.maxMarginUtilizationPct}% y riesgo): ` +
        `S1 ≈ ${fmtAbsUsd(feas.recommendedMinLiveCapitalS1Usd)} · S2 ≈ ${fmtAbsUsd(feas.recommendedMinLiveCapitalS2Usd)} ` +
        `(solo margen overnight Long: ${fmtAbsUsd(feas.recommendedMinLiveCapitalLongOnlyUsd)} / Short: ${fmtAbsUsd(feas.recommendedMinLiveCapitalWithShortUsd)}). ` +
        `No se enviarán órdenes reales mientras no se cumpla el margen o sigas en modo Paper.`;
    }
  }

  function formatPresetLabel(presetId) {
    const found = latestRulePresets.find((p) => p.id === presetId);
    if (found) return found.name;
    if (presetId === "pro_profitable") return "Rentable 24/7 Pro (Validado OOS)";
    if (presetId === "balanced_active") return "Balanceado (+Operativo)";
    if (presetId === "active_24x7") return "Activo 24/7 (Alta Frecuencia)";
    if (presetId === "institutional_default") return "Institucional (Default)";
    return "Personalizado";
  }

  function setVal(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.type === "checkbox") {
      el.checked = Boolean(val);
    } else {
      el.value = String(val);
    }
  }

  function getNum(id, fallback) {
    const el = document.getElementById(id);
    if (!el) return fallback;
    const n = Number(el.value);
    return Number.isFinite(n) ? n : fallback;
  }

  function getBool(id, fallback) {
    const el = document.getElementById(id);
    if (!el) return fallback;
    return Boolean(el.checked);
  }

  function renderDynamicStrategySummaries(rules) {
    if (!rules || !rules.s1 || !rules.s2 || !rules.regime || !rules.sessionFilter) return;
    const sf = rules.sessionFilter;
    const rg = rules.regime;
    const s1 = rules.s1;
    const s2 = rules.s2;
    const sim = rules.simulation || { inSampleFraction: 0.7 };

    const sessionTxt = !sf.enabled
      ? "24/7 sin bloqueo horario"
      : `${sf.blockWeekendsUtc ? "Lun–Vie" : "Todos los días"} ${String(sf.activeUtcStartHour).padStart(2, "0")}:00–${String(sf.activeUtcEndHour).padStart(2, "0")}:00 UTC`;

    const s1List = document.getElementById("cbS1RulesSummaryList");
    if (s1List) {
      const execTxt = s1.preferMakerPostOnly !== false
        ? `Maker post_only (timeout ${s1.makerTimeoutSec || 180}s, sin persecución)`
        : "Market/IOC";
      const partialTxt = s1.enablePartialTp
        ? `Parcial ${Math.round((s1.partialTpFraction || 0.5) * 100)}% @ +${s1.partialTpTriggerR || 1.5}R`
        : "Sin parcial";
      s1List.innerHTML = [
        `<li>• Régimen ADX 1h &gt;= ${rg.trendMinAdx1h} · Pend. 4h &gt;= ${rg.trendMin4hSlopePct}% · Conf. ${rg.confirmBars}v</li>`,
        `<li>• Donchian ${s1.donchianPeriod} (cierre) · BB &lt;= P${s1.maxPriorBbWidthPercentile} · ${sessionTxt}</li>`,
        `<li>• Entrada: ${execTxt}</li>`,
        `<li>• Riesgo ${(s1.riskPerTradePct * 100).toFixed(2)}% · Redondeo &lt;= ${s1.maxRoundingRiskOvershoot}x · Lev &lt;= ${s1.maxEffectiveLeverage}x</li>`,
        `<li>• SL ${s1.initialStopAtrMult}x ATR · ${partialTxt} · BE ≥ +${s1.netBreakEvenTriggerR}R · Trail ≥ +${s1.trailActivationR}R (${s1.trailAtrMult}x ATR) · TP ${s1.maxProfitCapR > 0 ? s1.maxProfitCapR + "R" : "Trail"}</li>`,
      ].join("");
    }

    const s2List = document.getElementById("cbS2RulesSummaryList");
    if (s2List) {
      s2List.innerHTML = [
        `<li>• RANGE_CALM: ADX 1h &lt;= ${rg.rangeMaxAdx1h} · ATR 1h &lt;= ${rg.rangeMaxAtrPct1h}% · ${sessionTxt}</li>`,
        `<li>• BB ${s2.layer1StdMult}σ${s2.maxLayers === 2 ? "/" + s2.layer2StdMult + "σ" : ""} · RSI Long &lt;= ${s2.rsiLongTriggerMax}${s2.allowShort ? " · Short >= " + s2.rsiShortTriggerMin : " (Solo Long)"}</li>`,
        `<li>• Post-Only ${s2.maxLayers} capa(s) · Riesgo ${(s2.maxTotalRiskPct * 100).toFixed(2)}% · R:R &gt;= ${s2.minEffectiveRr}</li>`,
        `<li>• Hard SL ${s2.hardStopAtrMult}x ATR · Time-Stop ${s2.timeStopBars15m} velas (${((s2.timeStopBars15m * 15) / 60).toFixed(1)}h)</li>`,
      ].join("");
    }

    const isPct = Math.round((sim.inSampleFraction || 0.7) * 100);
    const oosPct = 100 - isPct;
    const oosTh = document.getElementById("cbBtOosPnlTh");
    if (oosTh) oosTh.textContent = `PnL OOS (${oosPct}%)`;
    const btSub = document.getElementById("cbBtConfigSubtitle");
    if (btSub) {
      btSub.textContent = `${isPct}% In-Sample / ${oosPct}% Out-of-Sample · Perfil: ${formatPresetLabel(rules.presetId)} · ${sessionTxt} · Comisiones CFM ($0.15 floor) + Slippage + Funding.`;
    }
  }

  function hydrateRulesForm(rules, opts) {
    if (!rules || !rules.sessionFilter || !rules.regime || !rules.s1 || !rules.s2 || !rules.simulation) return;
    const force = Boolean(opts && opts.force);
    if (rulesFormDirty && !force) return;

    activeRulesPresetId = rules.presetId || "custom";

    setVal("cbRuleSessionEnabled", rules.sessionFilter.enabled);
    setVal("cbRuleBlockWeekends", rules.sessionFilter.blockWeekendsUtc);
    setVal("cbRuleUtcStart", rules.sessionFilter.activeUtcStartHour);
    setVal("cbRuleUtcEnd", rules.sessionFilter.activeUtcEndHour);

    setVal("cbRuleTrendMinAdx1h", rules.regime.trendMinAdx1h);
    setVal("cbRuleTrendMin4hSlope", rules.regime.trendMin4hSlopePct);
    setVal("cbRuleRangeMaxAdx1h", rules.regime.rangeMaxAdx1h);
    setVal("cbRuleRangeMaxAdx15m", rules.regime.rangeMaxAdx15m);
    setVal("cbRuleRangeMaxAtr1h", rules.regime.rangeMaxAtrPct1h);
    setVal("cbRuleRangeMaxSlope4h", rules.regime.rangeMaxAbsSlope4hPct);
    setVal("cbRuleRangeMaxSlowSlope4h", rules.regime.rangeMaxAbsSlopeSlow4hPct);
    setVal("cbRuleRangeMaxMacroSlope1h", rules.regime.rangeMaxAbsMacroSlope1hPct);
    setVal("cbRuleRangeMaxMacroDist1h", rules.regime.rangeMaxAbsMacroDist1hPct);
    setVal("cbRuleRangeMaxBbPctile", rules.regime.rangeMaxBbWidthPctile);
    setVal("cbRuleRangeMaxVolBurst", rules.regime.rangeMaxVolBurst);
    setVal("cbRuleVolShockBurst", rules.regime.volShockBurstRatio);
    setVal("cbRuleVolShockAtr1h", rules.regime.volShockAtrPct1h);
    setVal("cbRuleConfirmBars", rules.regime.confirmBars);
    setVal("cbRuleVolShockImmediate", rules.regime.volShockImmediateEntry);

    setVal("cbRuleS1Donchian", rules.s1.donchianPeriod);
    setVal("cbRuleS1CompLookback", rules.s1.compressionLookbackBars);
    setVal("cbRuleS1MaxBbPctile", rules.s1.maxPriorBbWidthPercentile);
    setVal("cbRuleS1BreakoutBuffer", rules.s1.breakoutMinBufferAtr);
    setVal("cbRuleS1MinRelVol", rules.s1.minRelativeVolume);
    setVal("cbRuleS1MinBodyPct", Math.round(rules.s1.minBodyToRangeRatio * 100));
    setVal("cbRuleS1MaxWickPct", Math.round(rules.s1.maxAdverseWickRatio * 100));
    setVal("cbRuleS1MaxBarAtr", rules.s1.maxBreakoutBarAtrMult);
    setVal("cbRuleS1MaxExtEma", rules.s1.maxExtensionFromEmaAtr);
    setVal("cbRuleS1MaxSpread", rules.s1.maxSpreadBps);
    setVal("cbRuleS1RiskPct", Number((rules.s1.riskPerTradePct * 100).toFixed(2)));
    setVal("cbRuleS1RoundingOvershoot", rules.s1.maxRoundingRiskOvershoot);
    setVal("cbRuleS1MaxLev", rules.s1.maxEffectiveLeverage);
    setVal("cbRuleS1StopAtr", rules.s1.initialStopAtrMult);
    setVal("cbRuleS1MinStopPct", Number((rules.s1.minStructuralStopPct * 100).toFixed(2)));
    setVal("cbRuleS1TpCapR", rules.s1.maxProfitCapR);
    setVal("cbRuleS1BeTriggerR", rules.s1.netBreakEvenTriggerR);
    setVal("cbRuleS1TrailActR", rules.s1.trailActivationR);
    setVal("cbRuleS1TrailAtr", rules.s1.trailAtrMult);
    setVal("cbRuleS1CooldownBars", rules.s1.cooldownBarsAfterSl);
    setVal("cbRuleS1EnablePartial", rules.s1.enablePartialTp);
    setVal("cbRuleS1PartialTriggerR", rules.s1.partialTpTriggerR);
    setVal("cbRuleS1PartialFracPct", Math.round(rules.s1.partialTpFraction * 100));

    setVal("cbRuleS2AllowShort", rules.s2.allowShort);
    setVal("cbRuleS2MaxLayers", rules.s2.maxLayers);
    setVal("cbRuleS2Layer1Std", rules.s2.layer1StdMult);
    setVal("cbRuleS2Layer2Std", rules.s2.layer2StdMult);
    setVal("cbRuleS2RsiLongMax", rules.s2.rsiLongTriggerMax);
    setVal("cbRuleS2RsiShortMin", rules.s2.rsiShortTriggerMin);
    setVal("cbRuleS2MaxSignalBarAtr", rules.s2.maxSignalBarAtrMult);
    setVal("cbRuleS2MaxSpread", rules.s2.maxSpreadBps);
    setVal("cbRuleS2RiskPct", Number((rules.s2.maxTotalRiskPct * 100).toFixed(2)));
    setVal("cbRuleS2Layer1SharePct", Math.round(rules.s2.layer1RiskShare * 100));
    setVal("cbRuleS2MaxLev", rules.s2.maxEffectiveLeverage);
    setVal("cbRuleS2MinRr", rules.s2.minEffectiveRr);
    setVal("cbRuleS2HardStopMode", rules.s2.hardStopMode);
    setVal("cbRuleS2HardStopAtr", rules.s2.hardStopAtrMult);
    setVal("cbRuleS2HardStopStd", rules.s2.hardStopStdMult);
    setVal("cbRuleS2MinHardStopPct", Number((rules.s2.minHardStopPct * 100).toFixed(2)));
    setVal("cbRuleS2TimeStopBars", rules.s2.timeStopBars15m);
    setVal("cbRuleS2AdversePolicy", rules.s2.adverseRegimePolicy);

    setVal("cbRuleSimIsPct", Math.round(rules.simulation.inSampleFraction * 100));
    setVal("cbRuleSimMarketSlip", rules.simulation.marketSlippageBps);
    setVal("cbRuleSimStopSlip", rules.simulation.stopSlippageBps);
    setVal("cbRuleSimSpread", rules.simulation.simulatedBookSpreadBps);
    setVal("cbRuleSimMakerQueue", rules.simulation.makerQueuePenetrationTicks);
    setVal("cbRuleSimMakerAdv", rules.simulation.makerAdverseSelectionBps);
    setVal("cbRuleSimFundingBps", Number((rules.simulation.assumedHourlyFundingRate * 10000).toFixed(2)));
    setVal("cbRuleGateMinTrades", rules.simulation.minOosTrades);
    setVal("cbRuleGateMinPf", rules.simulation.minProfitFactor);
    setVal("cbRuleGateMinExpR", rules.simulation.minExpectancyR);
    setVal("cbRuleGateMaxDdPct", rules.simulation.maxDrawdownPct);

    const qo = rules.quantOverlays || {};
    setVal("cbRuleQoVolEnabled", Boolean(qo.volTargetEnabled));
    setVal("cbRuleQoTargetVolPct", qo.targetAnnualVolPct ?? 45);
    setVal("cbRuleQoVolMinScale", qo.volMinScale ?? 0.35);
    setVal("cbRuleQoFundingEnabled", Boolean(qo.fundingGuardEnabled));
    setVal("cbRuleQoFundThrottleBps", Number((((qo.fundingThrottleHourlyRate ?? 0.0001) * 10000)).toFixed(2)));
    setVal("cbRuleQoFundBlockBps", Number((((qo.fundingBlockHourlyRate ?? 0.0002) * 10000)).toFixed(2)));
    setVal("cbRuleQoFundMaxSkew", qo.fundingMaxSkewTicks ?? 2);
    setVal("cbRuleQoDdEnabled", Boolean(qo.drawdownThrottleEnabled));
    setVal("cbRuleQoDdTriggerPct", Math.round((qo.drawdownSoftTriggerFraction ?? 0.5) * 100));
    setVal("cbRuleQoDdScale", qo.drawdownThrottleScale ?? 0.5);

    const badge = document.getElementById("cbRulesPresetBadge");
    if (badge) badge.textContent = formatPresetLabel(activeRulesPresetId);

    const hint = document.getElementById("cbRulesDirtyHint");
    if (hint && (!opts || opts.keepDirty !== true)) {
      rulesFormDirty = false;
      hint.textContent = "Reglas sincronizadas con el motor y el backtester.";
      hint.className = "text-[11px] font-mono text-slate-400";
    }

    rulesFormHydrated = true;
    renderDynamicStrategySummaries(rules);
  }

  function readRulesFromForm() {
    return {
      presetId: activeRulesPresetId || "custom",
      sessionFilter: {
        enabled: getBool("cbRuleSessionEnabled", true),
        blockWeekendsUtc: getBool("cbRuleBlockWeekends", true),
        activeUtcStartHour: getNum("cbRuleUtcStart", 7),
        activeUtcEndHour: getNum("cbRuleUtcEnd", 22),
      },
      regime: {
        trendMinAdx1h: getNum("cbRuleTrendMinAdx1h", 23),
        trendMin4hSlopePct: getNum("cbRuleTrendMin4hSlope", 0.16),
        rangeMaxAdx1h: getNum("cbRuleRangeMaxAdx1h", 19),
        rangeMaxAdx15m: getNum("cbRuleRangeMaxAdx15m", 28),
        rangeMaxAtrPct1h: getNum("cbRuleRangeMaxAtr1h", 1.25),
        rangeMaxAbsSlope4hPct: getNum("cbRuleRangeMaxSlope4h", 0.25),
        rangeMaxAbsSlopeSlow4hPct: getNum("cbRuleRangeMaxSlowSlope4h", 0.2),
        rangeMaxAbsMacroSlope1hPct: getNum("cbRuleRangeMaxMacroSlope1h", 0.22),
        rangeMaxAbsMacroDist1hPct: getNum("cbRuleRangeMaxMacroDist1h", 3.0),
        rangeMaxBbWidthPctile: getNum("cbRuleRangeMaxBbPctile", 66),
        rangeMaxVolBurst: getNum("cbRuleRangeMaxVolBurst", 1.2),
        volShockBurstRatio: getNum("cbRuleVolShockBurst", 1.8),
        volShockAtrPct1h: getNum("cbRuleVolShockAtr1h", 3.0),
        confirmBars: getNum("cbRuleConfirmBars", 2),
        volShockImmediateEntry: getBool("cbRuleVolShockImmediate", true),
      },
      s1: {
        donchianPeriod: getNum("cbRuleS1Donchian", 20),
        compressionLookbackBars: getNum("cbRuleS1CompLookback", 8),
        maxPriorBbWidthPercentile: getNum("cbRuleS1MaxBbPctile", 58),
        breakoutMinBufferAtr: getNum("cbRuleS1BreakoutBuffer", 0.05),
        minRelativeVolume: getNum("cbRuleS1MinRelVol", 1.55),
        minBodyToRangeRatio: getNum("cbRuleS1MinBodyPct", 42) / 100,
        maxAdverseWickRatio: getNum("cbRuleS1MaxWickPct", 35) / 100,
        maxBreakoutBarAtrMult: getNum("cbRuleS1MaxBarAtr", 1.9),
        maxExtensionFromEmaAtr: getNum("cbRuleS1MaxExtEma", 2.8),
        maxSpreadBps: getNum("cbRuleS1MaxSpread", 8),
        riskPerTradePct: getNum("cbRuleS1RiskPct", 1.25) / 100,
        maxRoundingRiskOvershoot: getNum("cbRuleS1RoundingOvershoot", 1.5),
        maxEffectiveLeverage: getNum("cbRuleS1MaxLev", 2.0),
        initialStopAtrMult: getNum("cbRuleS1StopAtr", 1.8),
        minStructuralStopPct: getNum("cbRuleS1MinStopPct", 0.45) / 100,
        maxProfitCapR: getNum("cbRuleS1TpCapR", 2.6),
        netBreakEvenTriggerR: getNum("cbRuleS1BeTriggerR", 1.25),
        trailActivationR: Math.max(
          getNum("cbRuleS1BeTriggerR", 1.25),
          getNum("cbRuleS1TrailActR", 1.55)
        ),
        trailAtrMult: getNum("cbRuleS1TrailAtr", 2.2),
        cooldownBarsAfterSl: getNum("cbRuleS1CooldownBars", 8),
        enablePartialTp: getBool("cbRuleS1EnablePartial", false),
        partialTpTriggerR: getNum("cbRuleS1PartialTriggerR", 1.5),
        partialTpFraction: getNum("cbRuleS1PartialFracPct", 40) / 100,
      },
      s2: {
        allowShort: getBool("cbRuleS2AllowShort", false),
        maxLayers: getNum("cbRuleS2MaxLayers", 1) === 2 ? 2 : 1,
        layer1StdMult: getNum("cbRuleS2Layer1Std", 2.0),
        layer2StdMult: getNum("cbRuleS2Layer2Std", 2.6),
        rsiLongTriggerMax: getNum("cbRuleS2RsiLongMax", 42),
        rsiShortTriggerMin: getNum("cbRuleS2RsiShortMin", 58),
        maxSignalBarAtrMult: getNum("cbRuleS2MaxSignalBarAtr", 2.2),
        maxSpreadBps: getNum("cbRuleS2MaxSpread", 10),
        maxTotalRiskPct: getNum("cbRuleS2RiskPct", 0.5) / 100,
        layer1RiskShare: getNum("cbRuleS2Layer1SharePct", 50) / 100,
        maxEffectiveLeverage: getNum("cbRuleS2MaxLev", 1.2),
        minEffectiveRr: getNum("cbRuleS2MinRr", 0.45),
        hardStopMode: document.getElementById("cbRuleS2HardStopMode")?.value || "atr_primary",
        hardStopAtrMult: getNum("cbRuleS2HardStopAtr", 2.0),
        hardStopStdMult: getNum("cbRuleS2HardStopStd", 3.2),
        minHardStopPct: getNum("cbRuleS2MinHardStopPct", 0.55) / 100,
        timeStopBars15m: getNum("cbRuleS2TimeStopBars", 16),
        adverseRegimePolicy: document.getElementById("cbRuleS2AdversePolicy")?.value || "flatten_or_be",
      },
      simulation: {
        inSampleFraction: getNum("cbRuleSimIsPct", 70) / 100,
        marketSlippageBps: getNum("cbRuleSimMarketSlip", 3.0),
        stopSlippageBps: getNum("cbRuleSimStopSlip", 4.0),
        simulatedBookSpreadBps: getNum("cbRuleSimSpread", 3.5),
        makerQueuePenetrationTicks: getNum("cbRuleSimMakerQueue", 1),
        makerAdverseSelectionBps: getNum("cbRuleSimMakerAdv", 1.5),
        assumedHourlyFundingRate: getNum("cbRuleSimFundingBps", 0.1) / 10000,
        minOosTrades: getNum("cbRuleGateMinTrades", 20),
        minProfitFactor: getNum("cbRuleGateMinPf", 1.2),
        minExpectancyR: getNum("cbRuleGateMinExpR", 0.1),
        maxDrawdownPct: getNum("cbRuleGateMaxDdPct", 10),
      },
      quantOverlays: {
        volTargetEnabled: getBool("cbRuleQoVolEnabled", true),
        targetAnnualVolPct: getNum("cbRuleQoTargetVolPct", 45),
        ewmaLambda: 0.94,
        volMinScale: getNum("cbRuleQoVolMinScale", 0.35),
        fundingGuardEnabled: getBool("cbRuleQoFundingEnabled", true),
        fundingThrottleHourlyRate: getNum("cbRuleQoFundThrottleBps", 1.0) / 10000,
        fundingBlockHourlyRate: getNum("cbRuleQoFundBlockBps", 2.0) / 10000,
        fundingMaxSkewTicks: Math.round(getNum("cbRuleQoFundMaxSkew", 2)),
        drawdownThrottleEnabled: getBool("cbRuleQoDdEnabled", true),
        drawdownSoftTriggerFraction: getNum("cbRuleQoDdTriggerPct", 50) / 100,
        drawdownThrottleScale: getNum("cbRuleQoDdScale", 0.5),
      },
    };
  }

  function renderOverviewUi(payload) {
    latestOverviewPayload = payload;
    const ov = payload.overview;
    const cfg = payload.coinbase_config;
    const st = payload.coinbase_status;
    if (!ov || !cfg || !st) return;

    // 1. Portfolio Supervisor Header & KPIs
    const supBadge = document.getElementById("pfSupervisorBadge");
    if (supBadge) {
      supBadge.textContent = ov.entriesBlockedAllSystems ? tKey("supervisor_paused") : tKey("supervisor_ok");
      supBadge.className = ov.entriesBlockedAllSystems
        ? "px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400/50 font-mono text-[10px] font-bold text-rose-200 uppercase"
        : "px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/40 font-mono text-[10px] font-bold text-emerald-200 uppercase";
    }

    const pauseBtn = document.getElementById("btnPfPauseAll");
    if (pauseBtn) {
      const isPaused = ov.manualPauseAll || ov.weeklyKillSwitchActive || ov.dailyKillSwitchActive;
      pauseBtn.textContent = isPaused ? tKey("resume_all_btn") : tKey("pause_all_btn");
    }

    const alertBanner = document.getElementById("pfBlockAlertBanner");
    const alertText = document.getElementById("pfBlockAlertText");
    const clearKillBtn = document.getElementById("btnPfClearKillSwitch");
    if (alertBanner) {
      if (ov.entriesBlockedAllSystems && ov.activeBlockReason) {
        if (alertText) alertText.textContent = "🛡️ " + ov.activeBlockReason;
        else alertBanner.textContent = "🛡️ " + ov.activeBlockReason;
        if (clearKillBtn) clearKillBtn.classList.toggle("hidden", Boolean(ov.adminMasterPaused));
        alertBanner.classList.remove("hidden");
      } else {
        if (clearKillBtn) clearKillBtn.classList.add("hidden");
        alertBanner.classList.add("hidden");
      }
    }

    setTxt(
      "pfHeaderAllocSubtitle",
      "Supervisión unificada de riesgo sobre S1 Tendencia Coinbase (" +
        ov.budget.s1Pct +
        "%), S2 Maker Rango Coinbase (" +
        ov.budget.s2Pct +
        "%) y S3 Kalshi 15m (" +
        ov.budget.s3Pct +
        "%) sin degradar Kalshi."
    );
    setTxt(
      "cbS1CapitalSubtitle",
      ov.budget.s1Pct +
        "% Capital ($" +
        ov.budget.s1CapitalUsd.toLocaleString("en-US", { maximumFractionDigits: 2 }) +
        ") · Long/Short 1x–2x"
    );
    setTxt(
      "cbS2CapitalSubtitle",
      ov.budget.s2Pct +
        "% Capital ($" +
        ov.budget.s2CapitalUsd.toLocaleString("en-US", { maximumFractionDigits: 2 }) +
        ") · Solo post_only"
    );

    setTxt("pfTotalCapitalVal", fmtAbsUsd(ov.budget.totalCapitalUsd));
    setTxt(
      "pfSplitSub",
      "S1 $" + ov.budget.s1CapitalUsd.toFixed(0) + " · S2 $" + ov.budget.s2CapitalUsd.toFixed(0) + " · S3 $" + ov.budget.s3CapitalUsd.toFixed(0)
    );

    setTxt(
      "pfHeaderTitle",
      "Ecosistema Multi-Bot Gobernado (" + fmtAbsUsd(ov.budget.totalCapitalUsd) + ")"
    );

    const todayEl = document.getElementById("pfTodayPnlVal");
    if (todayEl) {
      todayEl.textContent = fmtUsd(ov.pnl.consolidatedTodayUsd) + " (" + ov.pnl.consolidatedTodayPct.toFixed(2) + "%)";
      todayEl.className =
        "text-xl font-extrabold font-mono tabular-nums " +
        (ov.pnl.consolidatedTodayUsd > 0 ? "text-emerald-300" : ov.pnl.consolidatedTodayUsd < 0 ? "text-rose-300" : "text-slate-200");
    }
    setTxt(
      "pfTodayBreakdown",
      "S1 " + fmtUsd(ov.pnl.s1TodayUsd) + " · S2 " + fmtUsd(ov.pnl.s2TodayUsd) + " · Kalshi " + fmtUsd(ov.pnl.kalshiTodayUsd)
    );
    setTxt("pfDailyLimitBadge", "Límite -" + (ov.budget.dailyLossLimitPct * 100).toFixed(1) + "%");
    setTxt("pfDailyLimitUsdSub", "Tope diario: -$" + ov.budget.dailyLossLimitUsd.toFixed(2));

    const weekEl = document.getElementById("pfWeekPnlVal");
    if (weekEl) {
      weekEl.textContent = fmtUsd(ov.pnl.consolidatedWeekUsd) + " (" + ov.pnl.consolidatedWeekPct.toFixed(2) + "%)";
      weekEl.className =
        "text-xl font-extrabold font-mono tabular-nums " +
        (ov.pnl.consolidatedWeekUsd > 0 ? "text-emerald-300" : ov.pnl.consolidatedWeekUsd < 0 ? "text-rose-300" : "text-slate-200");
    }
    const wkEl = document.getElementById("pfWeekKeySub");
    if (wkEl) {
      wkEl.textContent = "Lunes Chicago: " + (ov.chicagoMondayWeekKey || "--");
    }
    setTxt("pfWeeklyLimitBadge", "Pausa -" + (ov.budget.weeklyLossLimitPct * 100).toFixed(1) + "%");
    setTxt("pfWeeklyLimitUsdSub", "Tope semanal: -$" + ov.budget.weeklyLossLimitUsd.toFixed(2));

    setTxt(
      "pfNetCryptoExpVal",
      fmtUsd(ov.exposure.netSignedCryptoUsd) + " (" + ov.exposure.netSignedCryptoPctOfTotal.toFixed(1) + "%)"
    );
    setTxt("pfCorrLimitBadge", "Tope " + Math.round(ov.budget.maxDirectionalExposurePct * 100) + "%");
    setTxt("pfCorrLimitUsdSub", "Tope neto: ±$" + ov.budget.maxDirectionalExposureUsd.toLocaleString("en-US", { maximumFractionDigits: 2 }));
    const expBar = document.getElementById("pfExposureBar");
    if (expBar) {
      const ratio = Math.min(100, (ov.exposure.netSignedCryptoPctOfTotal / Math.max(1, ov.budget.maxDirectionalExposurePct * 100)) * 100);
      expBar.style.width = ratio.toFixed(1) + "%";
      expBar.className = "h-full transition-all " + (ratio >= 90 ? "bg-rose-400" : ratio >= 70 ? "bg-amber-400" : "bg-cyan-400");
    }

    setTxt("pfLeverageVal", ov.exposure.effectiveCryptoLeverage.toFixed(2) + "x");
    setTxt("pfMarginUtilSub", "Uso margen: " + ov.exposure.coinbaseMarginUtilizationPct.toFixed(1) + "% (máx " + (ov.budget.maxMarginUtilizationPct * 100).toFixed(0) + "%)");

    // Budget inputs (only sync when user isn't editing unsaved values)
    const syncInput = (id, val) => {
      if (budgetFormDirty) return;
      const inp = document.getElementById(id);
      if (inp && document.activeElement !== inp) inp.value = String(val);
    };
    syncInput("pfInputTotalUsd", ov.budget.totalCapitalUsd);
    syncInput("pfInputS1Pct", ov.budget.s1Pct);
    syncInput("pfInputS2Pct", ov.budget.s2Pct);
    syncInput("pfInputS3Pct", ov.budget.s3Pct);
    syncInput("pfInputDailyLossPct", Number((ov.budget.dailyLossLimitPct * 100).toFixed(2)));
    syncInput("pfInputWeeklyLossPct", Number((ov.budget.weeklyLossLimitPct * 100).toFixed(2)));
    syncInput("pfInputCorrCapPct", Number((ov.budget.maxDirectionalExposurePct * 100).toFixed(0)));

    // Real Coinbase Balance & Capital Governance UI
    const cbBal = payload.coinbase_balance || { configured: false, availableUsd: null };
    const gov = payload.capital_governance || { mode: cfg.mode, has_credentials: cfg.has_credentials };
    const balValEl = document.getElementById("pfCoinbaseRealBalanceVal");
    const balMetaEl = document.getElementById("pfCoinbaseBalanceMeta");
    const modeHintEl = document.getElementById("pfTotalCapitalModeHint");
    const totalLabelEl = document.getElementById("pfTotalUsdLabel");
    const totalHelperEl = document.getElementById("pfTotalUsdHelper");
    const totalInpEl = document.getElementById("pfInputTotalUsd");
    const useFullBtn = document.getElementById("btnPfUseFullBalance");
    const isLive = cfg.mode === "live";

    if (!cbBal.configured) {
      if (balValEl) {
        balValEl.textContent = "Sin llave CDP configurada";
        balValEl.className = "text-slate-300";
      }
      if (balMetaEl) {
        balMetaEl.textContent = "Sin llave CDP el campo Capital Total vuelve a ser manual.";
      }
      if (useFullBtn) useFullBtn.classList.add("hidden");
      if (totalLabelEl) totalLabelEl.textContent = "Capital Total (USD)";
      if (totalInpEl) {
        totalInpEl.min = "1";
        totalInpEl.max = "10000000";
      }
      if (totalHelperEl) {
        totalHelperEl.textContent = "Modo manual (sin llave CDP configurada).";
        totalHelperEl.className = "text-[10px] font-mono text-slate-400 mt-1";
      }
      if (modeHintEl) {
        modeHintEl.textContent = isLive ? "LIVE · Sin llave CDP" : "PAPER · Capital virtual manual";
      }
    } else {
      const hasAvail = cbBal.availableUsd !== null && cbBal.availableUsd !== undefined;
      if (balValEl) {
        if (hasAvail) {
          balValEl.textContent = fmtAbsUsd(cbBal.availableUsd) + " USD";
          balValEl.className = cbBal.availableUsd >= 1 ? "text-emerald-300" : "text-amber-300";
        } else {
          balValEl.textContent = "No disponible";
          balValEl.className = "text-rose-300";
        }
      }
      if (balMetaEl) {
        if (hasAvail) {
          const parts = ["Principal USD disponible: " + fmtAbsUsd(cbBal.accountsAvailableUsd || 0)];
          if (Number(cbBal.accountsHoldUsd) > 0) {
            parts.push("En hold: " + fmtAbsUsd(cbBal.accountsHoldUsd));
          }
          if (Number(cbBal.portfolioUsdAvailable) > 0 && Number(cbBal.portfolioUsdAvailable) > Number(cbBal.accountsAvailableUsd || 0)) {
            parts.push("Portafolio Spot USD: " + fmtAbsUsd(cbBal.portfolioUsdAvailable));
          }
          if (cbBal.cfmAvailableMarginUsd !== null && cbBal.cfmAvailableMarginUsd !== undefined) {
            parts.push("Margen disponible CFM: " + fmtAbsUsd(cbBal.cfmAvailableMarginUsd));
          }
          if (Number(cbBal.cbiUsdBalance) > 0 && Number(cbBal.availableUsd || 0) === 0) {
            parts.push("CBI Spot USD: " + fmtAbsUsd(cbBal.cbiUsdBalance));
          }
          if (Number(cbBal.usdcAvailableUsd) > 0 && Number(cbBal.availableUsd || 0) === 0) {
            parts.push("USDC disponible: " + fmtAbsUsd(cbBal.usdcAvailableUsd) + " (solo se suma USD)");
          }
          if (cbBal.canView === false) {
            parts.push("⚠️ La llave CDP no tiene permiso View");
          }
          if (cbBal.error) {
            parts.push("⚠️ Último aviso: " + cbBal.error);
          }
          balMetaEl.textContent = parts.join(" · ");
        } else {
          balMetaEl.textContent = cbBal.error || "No se pudo consultar el saldo USD en Coinbase.";
        }
      }
      if (useFullBtn) {
        if (hasAvail && cbBal.availableUsd >= 1) {
          useFullBtn.textContent = isLive
            ? "Asignar 100% (" + fmtAbsUsd(cbBal.availableUsd) + ")"
            : "Copiar saldo real (" + fmtAbsUsd(cbBal.availableUsd) + ")";
          useFullBtn.classList.remove("hidden");
        } else {
          useFullBtn.classList.add("hidden");
        }
      }
      if (isLive) {
        if (totalLabelEl) totalLabelEl.textContent = "Capital asignado (máx. saldo)";
        if (totalInpEl) {
          totalInpEl.min = "1";
          totalInpEl.max = hasAvail ? String(Math.max(1, cbBal.availableUsd)) : "10000000";
        }
        if (totalHelperEl) {
          if (hasAvail) {
            const isCapped = ov.budget.totalCapitalUsd < cbBal.availableUsd - 0.009;
            totalHelperEl.textContent = isCapped
              ? "Tope manual activo debajo de tu saldo real (" + fmtAbsUsd(cbBal.availableUsd) + ")."
              : "Auto-rellenado desde tu saldo real (puedes asignar menos, nunca más).";
            totalHelperEl.className = "text-[10px] font-mono text-emerald-300/90 mt-1";
          } else {
            totalHelperEl.textContent = "Esperando lectura de saldo real en Coinbase.";
            totalHelperEl.className = "text-[10px] font-mono text-amber-300 mt-1";
          }
        }
        if (modeHintEl) {
          modeHintEl.textContent = gov.live_manual_cap_usd
            ? "LIVE · Tope manual ≤ saldo real (" + (hasAvail ? fmtAbsUsd(cbBal.availableUsd) : "--") + ")"
            : "LIVE · Auto desde saldo real Coinbase";
        }
      } else {
        if (totalLabelEl) totalLabelEl.textContent = "Capital Virtual Paper (USD)";
        if (totalInpEl) {
          totalInpEl.min = "1";
          totalInpEl.max = "10000000";
        }
        if (totalHelperEl) {
          totalHelperEl.textContent = "En PAPER el capital es virtual y manual (no consume saldo real).";
          totalHelperEl.className = "text-[10px] font-mono text-sky-300/90 mt-1";
        }
        if (modeHintEl) {
          modeHintEl.textContent = "PAPER · Capital virtual manual";
        }
      }
    }

    this.validateCapitalInputLive();

    // Symbol Owners List
    const ownersBox = document.getElementById("pfSymbolOwnersList");
    if (ownersBox) {
      const contractsMap = { BTC: "BIP-20DEC30-CDE", ETH: "ETP-20DEC30-CDE", SOL: "SLP-20DEC30-CDE" };
      ownersBox.innerHTML = ["BTC", "ETH", "SOL"]
        .map((a) => {
          const own = ov.symbolOwners && ov.symbolOwners[a];
          const pill = own
            ? `<span class="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[10px] font-bold">${own}</span>`
            : `<span class="px-2 py-0.5 rounded bg-white/[0.06] text-slate-400 text-[10px]">${tKey("free")}</span>`;
          return `<div class="flex items-center justify-between px-3 py-2 rounded-lg bg-white/[0.03] border border-white/[0.06]"><span>${a} · ${contractsMap[a]}</span>${pill}</div>`;
        })
        .join("");
    }

    // 2. Coinbase Futures Tab Header, Regimes & Controls
    syncCoinbaseHeaderBadges(cfg, st);

    const reconBanner = document.getElementById("cbReconciliationBanner");
    if (reconBanner) {
      if (st.reconciliationHalted && st.reconciliationMessage) {
        reconBanner.textContent = "🚨 " + st.reconciliationMessage;
        reconBanner.classList.remove("hidden");
      } else {
        reconBanner.classList.add("hidden");
      }
    }

    for (const asset of ["BTC", "ETH", "SOL"]) {
      const rInfo = st.regimesByAsset && st.regimesByAsset[asset];
      if (!rInfo) continue;
      renderRegimeBadge(document.getElementById("cbRegimeBadge" + asset), rInfo.regime);
      const decDigits = asset === "SOL" ? 2 : asset === "ETH" ? 2 : 2;
      setTxt(
        "cbPrice" + asset,
        rInfo.lastPrice > 0
          ? "Mid: $" + Number(rInfo.lastPrice).toLocaleString("en-US", { minimumFractionDigits: decDigits, maximumFractionDigits: decDigits })
          : "Mid: --"
      );
      setTxt(
        "cbSpread" + asset,
        rInfo.lastPrice > 0
          ? "Spread: " + Number(rInfo.spreadBps || 0).toFixed(1) + " bps" + (st.running && rInfo.stale ? " · STALE" : "")
          : "Spread: -- bps"
      );
      const blockerText = rInfo.primaryBlocker || (rInfo.reason && rInfo.reason !== "sin_evaluar" ? rInfo.reason : "");
      if (blockerText) {
        setTxt("cbReason" + asset, blockerText);
      }
    }

    if (payload.cfm_margin_feasibility) {
      renderCfmMarginFeasibilityPanel(payload.cfm_margin_feasibility);
    }

    if (payload.cdp_permissions) {
      renderCdpPermissionsStrip(payload.cdp_permissions);
    }

    if (payload.validation_summary) {
      renderValidationBadge(
        document.getElementById("cbGateBadgeS1"),
        payload.validation_summary.S1,
        document.getElementById("cbValidationMetaS1")
      );
      renderValidationBadge(
        document.getElementById("cbGateBadgeS2"),
        payload.validation_summary.S2,
        document.getElementById("cbValidationMetaS2")
      );
    } else if (payload.validation_badges) {
      renderValidationBadge(document.getElementById("cbGateBadgeS1"), payload.validation_badges.S1);
      renderValidationBadge(document.getElementById("cbGateBadgeS2"), payload.validation_badges.S2);
    }

    const tS1 = document.getElementById("cbToggleS1");
    const tS1BTC = document.getElementById("cbToggleS1BTC");
    const tS1ETH = document.getElementById("cbToggleS1ETH");
    const tS1SOL = document.getElementById("cbToggleS1SOL");
    const tS2 = document.getElementById("cbToggleS2");
    const tS2Short = document.getElementById("cbToggleS2Short");
    if (tS1) tS1.checked = Boolean(cfg.s1_enabled);
    if (tS1BTC) tS1BTC.checked = cfg.s1_btc_enabled !== false;
    if (tS1ETH) tS1ETH.checked = cfg.s1_eth_enabled !== false;
    if (tS1SOL) tS1SOL.checked = cfg.s1_sol_enabled !== false;
    if (tS2) tS2.checked = Boolean(cfg.s2_enabled);
    if (tS2Short) tS2Short.checked = Boolean(cfg.s2_allow_short);

    const semGrid = document.getElementById("cbS1AssetSemaphoresGrid");
    const sems = payload.s1_asset_semaphores;
    if (semGrid && sems) {
      semGrid.innerHTML = ["BTC", "ETH", "SOL"]
        .map((asset) => {
          const item = sems[asset];
          if (!item) return "";
          const toneCls =
            item.status === "READY_FOR_1CT_LIVE"
              ? "border-emerald-400/45 bg-emerald-500/10"
              : item.status === "NEGATIVE_EDGE"
                ? "border-rose-500/40 bg-rose-500/10"
                : "border-sky-400/35 bg-[#090E1A]";
          const badgeCls =
            item.status === "READY_FOR_1CT_LIVE"
              ? "bg-emerald-500/20 text-emerald-200 border border-emerald-400/40"
              : item.status === "NEGATIVE_EDGE"
                ? "bg-rose-500/20 text-rose-200 border border-rose-500/40"
                : "bg-sky-500/15 text-sky-200 border border-sky-400/35";
          const pnlCls = item.netPnlUsd > 0 ? "text-emerald-300" : item.netPnlUsd < 0 ? "text-rose-300" : "text-slate-300";
          const mfeTxt = item.avgMfeR !== null && item.avgMfeR !== undefined ? `+${Number(item.avgMfeR).toFixed(2)}R` : "--";
          const maeTxt = item.avgMaeR !== null && item.avgMaeR !== undefined ? `${Number(item.avgMaeR).toFixed(2)}R` : "--";
          const missingTxt =
            Array.isArray(item.missingCriteriaEs) && item.missingCriteriaEs.length > 0
              ? item.missingCriteriaEs.join(" · ")
              : "Todos los criterios cumplidos para validar 1 ct LIVE.";
          return `<div class="rounded-lg border p-2.5 space-y-1.5 ${toneCls}">
            <div class="flex items-center justify-between gap-2">
              <span class="font-bold text-white">${asset} · S1</span>
              <span class="px-1.5 py-0.5 rounded text-[9px] font-bold whitespace-nowrap ${badgeCls}">${escHtml(item.labelEs)}</span>
            </div>
            <div class="flex items-center justify-between text-[11px]">
              <span class="text-slate-300">${item.tradesCount}/${item.minTradesRequired}–${item.targetTradesMax} (${item.winsCount}G/${item.lossesCount}P)</span>
              <span class="font-bold ${pnlCls}">${fmtUsd(item.netPnlUsd)}</span>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-1 text-[10px] text-slate-400">
              <span>PF <strong class="text-slate-200">${Number(item.profitFactor).toFixed(2)}</strong></span>
              <span>Exp <strong class="text-slate-200">${item.expectancyR >= 0 ? "+" : ""}${Number(item.expectancyR).toFixed(2)}R</strong></span>
              <span>MFE/MAE <strong class="text-slate-200">${mfeTxt}/${maeTxt}</strong></span>
            </div>
            <div class="w-full h-1 rounded-full bg-white/[0.08] overflow-hidden">
              <div class="h-full ${item.status === "READY_FOR_1CT_LIVE" ? "bg-emerald-400" : item.status === "NEGATIVE_EDGE" ? "bg-rose-400" : "bg-sky-400"}" style="width: ${item.progressPct}%"></div>
            </div>
            <div class="text-[10px] text-slate-400 leading-snug">${escHtml(missingTxt)}</div>
          </div>`;
        })
        .join("");
    }

    const keyStat = document.getElementById("cbKeySavedStatus");
    if (keyStat) {
      keyStat.textContent = cfg.has_credentials ? "Activa: " + cfg.masked_key_name : "Sin configurar";
      keyStat.className = cfg.has_credentials
        ? "font-mono text-[10px] text-emerald-300 font-bold whitespace-nowrap"
        : "font-mono text-[10px] text-slate-400 whitespace-nowrap";
    }

    if (Array.isArray(payload.rule_presets)) {
      latestRulePresets = payload.rule_presets;
    }

    if (cfg.strategy_rules && (!rulesFormHydrated || !rulesFormDirty)) {
      hydrateRulesForm(cfg.strategy_rules);
    }

    const cbAdxS1 = document.getElementById("cbCfgAdxS1");
    if (cbAdxS1 && cfg.strategy_rules?.regime) cbAdxS1.value = cfg.strategy_rules.regime.trendMinAdx1h ?? 22;
    const cbAdxS2 = document.getElementById("cbCfgAdxS2");
    if (cbAdxS2 && cfg.strategy_rules?.regime) cbAdxS2.value = cfg.strategy_rules.regime.rangeMaxAdx1h ?? 20;
    const cbTrailR = document.getElementById("cbCfgTrailR");
    if (cbTrailR && cfg.strategy_rules?.s1) cbTrailR.value = cfg.strategy_rules.s1.trailActivationR ?? 1.55;
    const cbRiskS1 = document.getElementById("cbCfgRiskS1Pct");
    if (cbRiskS1 && cfg.strategy_rules?.s1) cbRiskS1.value = Number(((cfg.strategy_rules.s1.riskPerTradePct ?? 0.0125) * 100).toFixed(2));
    const cbRiskS2 = document.getElementById("cbCfgRiskS2Pct");
    if (cbRiskS2 && cfg.strategy_rules?.s2) cbRiskS2.value = Number(((cfg.strategy_rules.s2.maxTotalRiskPct ?? 0.005) * 100).toFixed(2));
    const cBtc = document.getElementById("cbCfgS1BTC");
    const cEth = document.getElementById("cbCfgS1ETH");
    const cSol = document.getElementById("cbCfgS1SOL");
    if (cBtc) cBtc.checked = cfg.s1_btc_enabled !== false;
    if (cEth) cEth.checked = cfg.s1_eth_enabled !== false;
    if (cSol) cSol.checked = cfg.s1_sol_enabled !== false;
    const qoSec6 = cfg.strategy_rules?.quantOverlays || {};
    const cQoVol = document.getElementById("cbCfgQoVolEnabled");
    const cQoFund = document.getElementById("cbCfgQoFundingEnabled");
    const cQoDd = document.getElementById("cbCfgQoDdEnabled");
    if (cQoVol) cQoVol.checked = qoSec6.volTargetEnabled !== false;
    if (cQoFund) cQoFund.checked = qoSec6.fundingGuardEnabled !== false;
    if (cQoDd) cQoDd.checked = qoSec6.drawdownThrottleEnabled !== false;

    if (payload.empirical_backtest_summary && !activeBacktestJobId && !hasCustomBacktestResult) {
      renderBacktestSummaryUi(payload.empirical_backtest_summary);
    }
  }

  async function refreshPositionsAndTrades() {
    try {
      const [posData, trData] = await Promise.all([
        apiJson("/api/coinbase/positions"),
        apiJson("/api/coinbase/trades?limit=30"),
      ]);

      const posList = Array.isArray(posData.positions) ? posData.positions : [];
      const posBadge = document.getElementById("cbOpenPosCountBadge");
      if (posBadge) posBadge.textContent = posList.length + " activas";

      const posBox = document.getElementById("cbOpenPositionsBox");
      if (posBox) {
        if (posList.length === 0) {
          posBox.innerHTML = '<div class="text-slate-500 py-3">Sin posiciones abiertas en Coinbase.</div>';
        } else {
          posBox.innerHTML = posList
            .map(
              (p) =>
                `<div class="flex items-center justify-between px-3 py-2 rounded bg-white/[0.04] border border-white/[0.07] mb-1.5 text-left">
                  <div>
                    <span class="font-bold text-white">${p.owner} · ${p.asset}</span>
                    <span class="ml-1.5 px-1.5 py-0.5 rounded text-[10px] ${p.side === "LONG" ? "bg-emerald-500/20 text-emerald-300" : "bg-rose-500/20 text-rose-300"}">${p.side} ${p.contracts} ct</span>
                  </div>
                  <div class="text-right text-[11px] text-slate-300">
                    Entrada $${Number(p.avg_entry_price).toFixed(2)} · SL $${Number(p.active_stop_price).toFixed(2)}
                  </div>
                </div>`
            )
            .join("");
        }
      }

      const trList = Array.isArray(trData.trades) ? trData.trades : [];
      const trBadge = document.getElementById("cbTradesCountBadge");
      if (trBadge) trBadge.textContent = trList.length + " trades";

      if (trList.length !== lastSeenCoinbaseTradesCount) {
        lastSeenCoinbaseTradesCount = trList.length;
        if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.syncFromTradesCount === "function") {
          window.CoinbaseProChartsUI.syncFromTradesCount(trList.length);
        }
      }

      const trBox = document.getElementById("cbRecentTradesBox");
      if (trBox) {
        if (trList.length === 0) {
          trBox.innerHTML = '<div class="text-slate-500 py-3">Sin operaciones cerradas aún.</div>';
        } else {
          trBox.innerHTML = trList
            .slice(0, 20)
            .map((tr) => {
              const pnl = Number(tr.pnl_usd) || 0;
              const cls = pnl > 0 ? "text-emerald-300" : pnl < 0 ? "text-rose-300" : "text-slate-300";
              return `<div class="flex items-center justify-between px-3 py-1.5 border-b border-white/[0.05] text-left">
                <span>[${escHtml(String(tr.mode || "").toUpperCase())}] ${escHtml(tr.system)} ${escHtml(tr.asset)} ${escHtml(tr.side)} (${escHtml(tr.exit_reason)})</span>
                <span class="font-bold ${cls}">${fmtUsd(pnl)} (${Number(tr.realized_r || 0).toFixed(2)}R)</span>
              </div>`;
            })
            .join("");
        }
      }
    } catch {
      // silent background refresh error
    }
  }

  function renderEquityChartPoints(curvePoints) {
    const container = document.getElementById("cbBtEquityChart");
    if (!container) return;

    if (!Array.isArray(curvePoints) || curvePoints.length < 2) {
      container.innerHTML = '<span class="text-slate-400">Ejecuta el Backtester Público para trazar la curva diaria interactiva (LightweightCharts).</span>';
      return;
    }

    if (window.LightweightCharts && typeof window.LightweightCharts.createChart === "function") {
      container.innerHTML = "";
      if (lwEquityChart) {
        try {
          lwEquityChart.remove();
        } catch {}
        lwEquityChart = null;
      }
      lwEquityChart = window.LightweightCharts.createChart(container, {
        width: container.clientWidth || 640,
        height: 220,
        layout: {
          background: { color: "#090D16" },
          textColor: "#94A3B8",
          fontFamily: "JetBrains Mono, monospace",
        },
        grid: {
          vertLines: { color: "rgba(255,255,255,0.04)" },
          horzLines: { color: "rgba(255,255,255,0.04)" },
        },
        rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
        timeScale: { borderColor: "rgba(255,255,255,0.1)" },
      });
      lwEquitySeries = lwEquityChart.addAreaSeries({
        lineColor: "#38BDF8",
        topColor: "rgba(56, 189, 248, 0.28)",
        bottomColor: "rgba(56, 189, 248, 0.02)",
        lineWidth: 2,
      });
      lwEquitySeries.setData(
        curvePoints.map((pt) => ({
          time: pt.dayUtc,
          value: Number(pt.equityUsd),
        }))
      );
      lwEquityChart.timeScale().fitContent();
      return;
    }

    // Clean SVG fallback if LightweightCharts is unavailable
    const vals = curvePoints.map((p) => Number(p.equityUsd));
    const minV = Math.min.apply(null, vals);
    const maxV = Math.max.apply(null, vals);
    const span = Math.max(1, maxV - minV);
    const w = 640;
    const h = 190;
    const pts = vals
      .map((v, idx) => {
        const x = (idx / (vals.length - 1)) * (w - 20) + 10;
        const y = h - 15 - ((v - minV) / span) * (h - 30);
        return x.toFixed(1) + "," + y.toFixed(1);
      })
      .join(" ");
    container.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="w-full h-full"><polyline fill="none" stroke="#38BDF8" stroke-width="2" points="${pts}"/></svg>`;
  }

  function renderBacktestSummaryUi(bt, lagInfo) {
    if (!bt || !bt.systems) return;

    if (latestOverviewPayload && latestOverviewPayload.validation_summary) {
      renderValidationBadge(
        document.getElementById("cbGateBadgeS1"),
        latestOverviewPayload.validation_summary.S1,
        document.getElementById("cbValidationMetaS1")
      );
      renderValidationBadge(
        document.getElementById("cbGateBadgeS2"),
        latestOverviewPayload.validation_summary.S2,
        document.getElementById("cbValidationMetaS2")
      );
    } else {
      if (bt.systems.S1?.validationGate?.statusLabel) {
        renderValidationBadge(document.getElementById("cbGateBadgeS1"), bt.systems.S1.validationGate.statusLabel);
      }
      if (bt.systems.S2?.validationGate?.statusLabel) {
        renderValidationBadge(document.getElementById("cbGateBadgeS2"), bt.systems.S2.validationGate.statusLabel);
      }
    }

    const lagEl = document.getElementById("cbBtLagMeta");
    const lag = lagInfo || bt.mainThreadEventLoopLagMs;
    if (lagEl && lag) {
      lagEl.textContent = `Event-Loop Lag p99: ${lag.p99Ms}ms (p50=${lag.p50Ms}ms)`;
    }

    const tbody = document.getElementById("cbBtComparisonBody");
    if (tbody) {
      const makeSysRow = (title, s) => {
        const fw = s.fullWindow;
        const oos = s.outOfSample;
        const vg = s.validationGate;
        const badge =
          vg.statusLabel === "VALIDADO"
            ? '<span class="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold text-[10px]">VALIDADO</span>'
            : '<span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-200 font-bold text-[10px]">NO VALIDADO</span>';
        const ci = Array.isArray(oos.expectancyRBootstrap95Ci)
          ? ` [${oos.expectancyRBootstrap95Ci[0]}R, ${oos.expectancyRBootstrap95Ci[1]}R]`
          : "";
        return `<tr>
          <td class="py-2 pr-3 font-bold text-white">${title}</td>
          <td class="py-2 px-2 ${fw.netPnlUsd >= 0 ? "text-emerald-300" : "text-rose-300"}">${fmtUsd(fw.netPnlUsd)} (${fw.netPnlPct}%)</td>
          <td class="py-2 px-2 font-bold text-sky-200">${fw.tradesCount}</td>
          <td class="py-2 px-2 ${oos.netPnlUsd >= 0 ? "text-emerald-300" : "text-rose-300"}">${fmtUsd(oos.netPnlUsd)} (${oos.netPnlPct}%)</td>
          <td class="py-2 px-2">${oos.tradesCount}</td>
          <td class="py-2 px-2">${Number(oos.profitFactor).toFixed(2)}</td>
          <td class="py-2 px-2">${Number(oos.expectancyR).toFixed(3)}R${ci}</td>
          <td class="py-2 px-2">${Number(oos.maxDrawdownPct).toFixed(2)}%</td>
          <td class="py-2 px-2">${Number(oos.sharpeAnnualized).toFixed(2)}</td>
          <td class="py-2 pl-2">${badge}</td>
        </tr>`;
      };

      const rows = [
        makeSysRow("S1 · Tendencia & Rupturas", bt.systems.S1),
        makeSysRow("S2 · Maker Reversión Rango", bt.systems.S2),
        makeSysRow("Portafolio Combinado (S1+S2)", bt.systems.COMBINED),
      ];

      if (bt.benchmarks && bt.benchmarks.buyAndHoldBasket) {
        const bh = bt.benchmarks.buyAndHoldBasket;
        rows.push(`<tr class="text-slate-400">
          <td class="py-2 pr-3">Benchmark: Buy &amp; Hold Basket</td>
          <td class="py-2 px-2">--</td>
          <td class="py-2 px-2">--</td>
          <td class="py-2 px-2 ${bh.netPnlUsd >= 0 ? "text-emerald-300" : "text-rose-300"}">${fmtUsd(bh.netPnlUsd)} (${bh.netPnlPct}%)</td>
          <td class="py-2 px-2">${bh.tradesCount}</td>
          <td class="py-2 px-2">--</td>
          <td class="py-2 px-2">--</td>
          <td class="py-2 px-2">${bh.maxDrawdownPct}%</td>
          <td class="py-2 px-2">${bh.sharpeAnnualized}</td>
          <td class="py-2 pl-2 text-[10px]">REFERENCIA</td>
        </tr>`);
      }
      if (bt.benchmarks && bt.benchmarks.randomEntrySameExits) {
        const rnd = bt.benchmarks.randomEntrySameExits;
        rows.push(`<tr class="text-slate-400">
          <td class="py-2 pr-3">Benchmark: Entradas Aleatorias</td>
          <td class="py-2 px-2">--</td>
          <td class="py-2 px-2">--</td>
          <td class="py-2 px-2 ${rnd.netPnlUsd >= 0 ? "text-emerald-300" : "text-rose-300"}">${fmtUsd(rnd.netPnlUsd)} (${rnd.netPnlPct}%)</td>
          <td class="py-2 px-2">${rnd.tradesCount}</td>
          <td class="py-2 px-2">${rnd.profitFactor}</td>
          <td class="py-2 px-2">${rnd.expectancyR}R</td>
          <td class="py-2 px-2">${rnd.maxDrawdownPct}%</td>
          <td class="py-2 px-2">${rnd.sharpeAnnualized}</td>
          <td class="py-2 pl-2 text-[10px]">REFERENCIA</td>
        </tr>`);
      }

      tbody.innerHTML = rows.join("");
    }

    if (bt.systems.COMBINED.fullWindow.dailyEquityCurve) {
      renderEquityChartPoints(bt.systems.COMBINED.fullWindow.dailyEquityCurve);
    } else {
      const container = document.getElementById("cbBtEquityChart");
      if (container) {
        container.innerHTML = `<span class="text-slate-300 px-4 text-center">Auditoría empírica de ${bt.daysCovered} días cargada (${String(bt.rangeStartIso || "").slice(0, 10)} → ${String(bt.rangeEndIso || "").slice(0, 10)}). Pulsa "▶ Ejecutar Backtest Público" para graficar la serie diaria interactiva.</span>`;
      }
    }

    const limBox = document.getElementById("cbBtLimitationsBox");
    if (limBox && Array.isArray(bt.limitationsNotes)) {
      limBox.innerHTML = bt.limitationsNotes.map((l) => `<div>• ${l}</div>`).join("");
    }
  }

  const CryptoPortfolioUI = {
    async refreshCoinbaseBalance(triggerBtn) {
      return this.refreshAll({
        refreshBalance: true,
        notifyBalance: true,
        triggerBtn: triggerBtn || document.getElementById("btnPfRefreshCoinbaseBalance"),
      });
    },

    async refreshAll(opts) {
      const wantFreshBalance = Boolean(opts && opts.refreshBalance);
      const wantToast = Boolean(opts && opts.notifyBalance);
      const btn = (opts && opts.triggerBtn) || (wantFreshBalance ? document.getElementById("btnPfRefreshCoinbaseBalance") : null);

      if (wantFreshBalance && refreshBalanceInFlight) {
        return null;
      }

      const prevBtnHtml = btn ? btn.innerHTML : "";
      if (wantFreshBalance) {
        refreshBalanceInFlight = true;
        if (btn) {
          btn.disabled = true;
          const lbl = btn.querySelector("[data-refresh-label]");
          if (lbl) lbl.textContent = "Leyendo…";
          else btn.textContent = "Leyendo…";
        }
      }

      try {
        const refreshQs = wantFreshBalance ? "?refresh_balance=1&_ts=" + Date.now() : "";
        const data = await apiJson("/api/portfolio/overview" + refreshQs);
        renderOverviewUi.call(this, data);
        await refreshPositionsAndTrades();
        if (wantFreshBalance && window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.refreshAnalytics === "function") {
          void window.CoinbaseProChartsUI.refreshAnalytics({ force: false });
        }

        if (wantToast) {
          const cbBal = data && data.coinbase_balance ? data.coinbase_balance : null;
          if (!cbBal || !cbBal.configured) {
            notifyToast("Sin llave CDP configurada. Agrega tu llave View + Trade en Coinbase Futuros.", "info");
          } else if (cbBal.error) {
            notifyToast("Error leyendo saldo Coinbase: " + cbBal.error, "error");
          } else if (cbBal.canView === false) {
            notifyToast("La llave CDP no tiene permiso View habilitado en Coinbase.", "error");
          } else if (cbBal.availableUsd !== null && cbBal.availableUsd !== undefined) {
            if (cbBal.availableUsd > 0) {
              notifyToast("Saldo real Coinbase leído: " + fmtAbsUsd(cbBal.availableUsd) + " USD.", "success");
            } else if (Number(cbBal.usdcAvailableUsd) > 0) {
              notifyToast(
                "Saldo USD disponible: $0.00 (tienes " + fmtAbsUsd(cbBal.usdcAvailableUsd) + " en USDC; solo se suma USD).",
                "info"
              );
            } else if (Number(cbBal.accountsHoldUsd) > 0) {
              notifyToast(
                "Saldo USD disponible: $0.00 (tienes " + fmtAbsUsd(cbBal.accountsHoldUsd) + " USD en hold).",
                "info"
              );
            } else {
              notifyToast("Saldo real Coinbase leído: $0.00 USD disponibles en tu portafolio Principal.", "info");
            }
          }
        }
        return data;
      } catch (err) {
        notifyToast(err.message || "Error al consultar Portafolio", "error");
        return null;
      } finally {
        if (wantFreshBalance) {
          refreshBalanceInFlight = false;
          if (btn) {
            btn.disabled = false;
            btn.innerHTML = prevBtnHtml;
          }
        }
      }
    },

    validateCapitalInputLive() {
      const warnBox = document.getElementById("pfCapitalCapWarning");
      const inp = document.getElementById("pfInputTotalUsd");
      const gov = latestOverviewPayload && latestOverviewPayload.capital_governance;
      const cbBal = latestOverviewPayload && latestOverviewPayload.coinbase_balance;
      const cfg = latestOverviewPayload && latestOverviewPayload.coinbase_config;
      if (!warnBox || !inp) return true;

      const isLive = cfg && cfg.mode === "live" && cbBal && cbBal.configured;
      const val = Number(inp.value);

      if (isLive) {
        if (cbBal.availableUsd === null || cbBal.availableUsd === undefined) {
          warnBox.textContent =
            "⚠️ " +
            (gov && gov.warning
              ? gov.warning
              : cbBal.error || "No se pudo confirmar tu saldo real en Coinbase para validar el límite LIVE.");
          warnBox.classList.remove("hidden");
          return false;
        }
        if (cbBal.availableUsd < 1) {
          warnBox.textContent =
            "⚠️ Tu saldo real disponible en Coinbase USD es " +
            fmtAbsUsd(cbBal.availableUsd) +
            ". Necesitas al menos $1.00 USD disponibles para operar en LIVE.";
          warnBox.classList.remove("hidden");
          return false;
        }
        if (Number.isFinite(val) && val > cbBal.availableUsd + 0.009) {
          warnBox.textContent =
            "⚠️ El capital asignado (" +
            fmtAbsUsd(val) +
            ") supera tu saldo real disponible en Coinbase (" +
            fmtAbsUsd(cbBal.availableUsd) +
            "). Reduce el tope a ≤ " +
            fmtAbsUsd(cbBal.availableUsd) +
            ".";
          warnBox.classList.remove("hidden");
          return false;
        }
      }

      if (gov && gov.warning) {
        warnBox.textContent = "⚠️ " + gov.warning;
        warnBox.classList.remove("hidden");
        return true;
      }

      warnBox.classList.add("hidden");
      warnBox.textContent = "";
      return true;
    },

    async applyRealBalanceToInput() {
      const cbBal = latestOverviewPayload && latestOverviewPayload.coinbase_balance;
      const cfg = latestOverviewPayload && latestOverviewPayload.coinbase_config;
      const inp = document.getElementById("pfInputTotalUsd");
      if (!cbBal || cbBal.availableUsd === null || cbBal.availableUsd < 1) {
        notifyToast("No hay saldo real USD disponible para asignar.", "error");
        return;
      }
      if (inp) inp.value = String(Number(cbBal.availableUsd.toFixed(2)));
      this.validateCapitalInputLive();
      if (cfg && cfg.mode === "live") {
        await this.savePortfolioConfig({ useFullCoinbaseBalance: true });
      } else {
        notifyToast(
          "Campo rellenado con tu saldo real (" + fmtAbsUsd(cbBal.availableUsd) + "). Pulsa Guardar Presupuesto si deseas aplicarlo a Paper.",
          "info"
        );
      }
    },

    markBudgetDirty() {
      budgetFormDirty = true;
    },

    async savePortfolioConfig(extraOpts) {
      try {
        const cbBal = latestOverviewPayload && latestOverviewPayload.coinbase_balance;
        const cfg = latestOverviewPayload && latestOverviewPayload.coinbase_config;
        const totalVal = Number(document.getElementById("pfInputTotalUsd").value);
        const useFull = Boolean(
          (extraOpts && extraOpts.useFullCoinbaseBalance) ||
            (cfg &&
              cfg.mode === "live" &&
              cbBal &&
              cbBal.configured &&
              cbBal.availableUsd !== null &&
              Math.abs(totalVal - cbBal.availableUsd) < 0.009)
        );

        if (cfg && cfg.mode === "live" && cbBal && cbBal.configured && !this.validateCapitalInputLive() && !useFull) {
          notifyToast("El capital asignado en LIVE no puede superar tu saldo real disponible en Coinbase.", "error");
          return;
        }

        const body = {
          totalCapitalUsd: totalVal,
          useFullCoinbaseBalance: useFull,
          s1Pct: Number(document.getElementById("pfInputS1Pct").value),
          s2Pct: Number(document.getElementById("pfInputS2Pct").value),
          s3Pct: Number(document.getElementById("pfInputS3Pct").value),
          dailyLossLimitPct: Number(document.getElementById("pfInputDailyLossPct").value) / 100,
          weeklyLossLimitPct: Number(document.getElementById("pfInputWeeklyLossPct").value) / 100,
          maxDirectionalExposurePct: Number(document.getElementById("pfInputCorrCapPct").value) / 100,
        };
        await apiJson("/api/portfolio/config", { method: "POST", body: JSON.stringify(body) });
        budgetFormDirty = false;
        notifyToast(tKey("saved_ok"), "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
        await this.refreshAll();
      }
    },

    async saveSystemToggles() {
      try {
        const body = {
          s1_enabled: Boolean(document.getElementById("cbToggleS1")?.checked),
          s1_btc_enabled: document.getElementById("cbToggleS1BTC") ? Boolean(document.getElementById("cbToggleS1BTC").checked) : true,
          s1_eth_enabled: document.getElementById("cbToggleS1ETH") ? Boolean(document.getElementById("cbToggleS1ETH").checked) : true,
          s1_sol_enabled: document.getElementById("cbToggleS1SOL") ? Boolean(document.getElementById("cbToggleS1SOL").checked) : true,
          s2_enabled: Boolean(document.getElementById("cbToggleS2")?.checked),
          s2_allow_short: Boolean(document.getElementById("cbToggleS2Short")?.checked),
        };
        await apiJson("/api/portfolio/config", { method: "POST", body: JSON.stringify(body) });
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async saveCentralizedConfig() {
      const btn = document.getElementById("btnCbCentralSave");
      try {
        const adxS1 = Number(document.getElementById("cbCfgAdxS1")?.value);
        const adxS2 = Number(document.getElementById("cbCfgAdxS2")?.value);
        const trailR = Number(document.getElementById("cbCfgTrailR")?.value);
        const riskS1Pct = Number(document.getElementById("cbCfgRiskS1Pct")?.value);
        const riskS2Pct = Number(document.getElementById("cbCfgRiskS2Pct")?.value);
        if (!Number.isFinite(adxS1) || adxS1 < 10 || adxS1 > 40) throw new Error("ADX 1h mín S1 debe estar entre 10 y 40.");
        if (!Number.isFinite(adxS2) || adxS2 < 10 || adxS2 > 35) throw new Error("ADX 1h máx S2 debe estar entre 10 y 35.");
        if (!Number.isFinite(trailR) || trailR < 0.5 || trailR > 4.0) throw new Error("TRAIL_STOP debe estar entre 0.5R y 4.0R.");
        if (!Number.isFinite(riskS1Pct) || riskS1Pct < 0.1 || riskS1Pct > 3.0) throw new Error("Riesgo S1 debe estar entre 0.1% y 3.0%.");
        if (!Number.isFinite(riskS2Pct) || riskS2Pct < 0.1 || riskS2Pct > 2.0) throw new Error("Riesgo S2 debe estar entre 0.1% y 2.0%.");

        if (btn) btn.disabled = true;
        const baseRules = latestOverviewPayload?.coinbase_config?.strategy_rules || readRulesFromForm();
        const patchedRules = JSON.parse(JSON.stringify(baseRules));
        patchedRules.regime = patchedRules.regime || {};
        patchedRules.s1 = patchedRules.s1 || {};
        patchedRules.s2 = patchedRules.s2 || {};
        patchedRules.regime.trendMinAdx1h = adxS1;
        patchedRules.regime.rangeMaxAdx1h = adxS2;
        const beTriggerR = Number(patchedRules.s1.netBreakEvenTriggerR ?? 1.25);
        patchedRules.s1.trailActivationR = Math.max(beTriggerR, trailR);
        patchedRules.s1.riskPerTradePct = riskS1Pct / 100;
        patchedRules.s2.maxTotalRiskPct = riskS2Pct / 100;
        patchedRules.quantOverlays = patchedRules.quantOverlays || {};
        const cQoVol = document.getElementById("cbCfgQoVolEnabled");
        const cQoFund = document.getElementById("cbCfgQoFundingEnabled");
        const cQoDd = document.getElementById("cbCfgQoDdEnabled");
        if (cQoVol) patchedRules.quantOverlays.volTargetEnabled = Boolean(cQoVol.checked);
        if (cQoFund) patchedRules.quantOverlays.fundingGuardEnabled = Boolean(cQoFund.checked);
        if (cQoDd) patchedRules.quantOverlays.drawdownThrottleEnabled = Boolean(cQoDd.checked);

        await apiJson("/api/coinbase/rules", { method: "POST", body: JSON.stringify({ rules: patchedRules }) });
        await apiJson("/api/portfolio/config", {
          method: "POST",
          body: JSON.stringify({
            s1_btc_enabled: document.getElementById("cbCfgS1BTC") ? Boolean(document.getElementById("cbCfgS1BTC").checked) : true,
            s1_eth_enabled: document.getElementById("cbCfgS1ETH") ? Boolean(document.getElementById("cbCfgS1ETH").checked) : true,
            s1_sol_enabled: document.getElementById("cbCfgS1SOL") ? Boolean(document.getElementById("cbCfgS1SOL").checked) : true,
          }),
        });
        notifyToast("Parámetros Coinbase guardados en BD (sin activar LIVE).", "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message || "Error al guardar parámetros Coinbase", "error");
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async togglePauseAll() {
      try {
        const ov = latestOverviewPayload && latestOverviewPayload.overview;
        const isPaused = ov && (ov.manualPauseAll || ov.weeklyKillSwitchActive || ov.dailyKillSwitchActive);
        await apiJson("/api/portfolio/kill-switch", {
          method: "POST",
          body: JSON.stringify({ action: isPaused ? "resume_all" : "pause_all" }),
        });
        notifyToast(isPaused ? "Supervisor global reactivado y Kill Switch desactivado." : "Pausa global activada en S1, S2 y S3.", "info");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    openKillSwitchModal() {
      document.getElementById("cbKillSwitchModal")?.classList.remove("hidden");
    },

    closeKillSwitchModal() {
      document.getElementById("cbKillSwitchModal")?.classList.add("hidden");
    },

    async confirmEmergencyCloseCoinbase() {
      try {
        this.closeKillSwitchModal();
        const res = await apiJson("/api/portfolio/kill-switch", {
          method: "POST",
          body: JSON.stringify({ action: "close_coinbase", closeKalshiPositions: false }),
        });
        notifyToast(
          `Posiciones Coinbase cerradas (plano verificado: ${res.verifiedFlat ? "SÍ" : "REVISAR"}). Kalshi intacto.`,
          "success"
        );
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async saveCdpCredentials() {
      const knEl = document.getElementById("cbInputKeyName");
      const pemEl = document.getElementById("cbInputKeyPem");
      try {
        const keyName = (knEl && knEl.value ? knEl.value : "").trim();
        const privateKeyPem = (pemEl && pemEl.value ? pemEl.value : "").trim();
        await apiJson("/api/coinbase/credentials", {
          method: "POST",
          body: JSON.stringify({ keyName, privateKeyPem }),
        });
        if (knEl) knEl.value = "";
        if (pemEl) pemEl.value = "";
        notifyToast(tKey("creds_saved"), "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async deleteCdpCredentials() {
      try {
        await apiJson("/api/coinbase/credentials", { method: "DELETE" });
        notifyToast(tKey("creds_deleted"), "info");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    openModeModal() {
      document.getElementById("cbLiveConfirmModal")?.classList.remove("hidden");
    },

    closeModeModal() {
      document.getElementById("cbLiveConfirmModal")?.classList.add("hidden");
    },

    async switchToPaperMode() {
      try {
        const res = await apiJson("/api/coinbase/mode", {
          method: "POST",
          body: JSON.stringify({ mode: "paper" }),
        });
        syncCoinbaseStateFromPayload(res);
        this.closeModeModal();
        notifyToast("Modo PAPER activado.", "info");
        await this.refreshAll();
      } catch (err) {
        syncCoinbaseStateFromPayload(err && err.data);
        notifyToast(err.message, "error");
        await this.refreshAll();
      }
    },

    async submitLiveModeActivation() {
      try {
        const password = document.getElementById("cbLivePassInput")?.value || "";
        const totpCode = document.getElementById("cbLiveTotpInput")?.value || "";
        const confirmationText = document.getElementById("cbLivePhraseInput")?.value || "";
        const unvalidatedConfirmationText = document.getElementById("cbLiveUnvalPhraseInput")?.value || "";

        const res = await apiJson("/api/coinbase/mode", {
          method: "POST",
          body: JSON.stringify({
            mode: "live",
            password,
            totpCode,
            confirmationText,
            unvalidatedConfirmationText,
          }),
        });
        syncCoinbaseStateFromPayload(res);
        document.getElementById("cbLivePassInput").value = "";
        this.closeModeModal();
        notifyToast("Modo LIVE habilitado con rampa inicial protegida (25%).", "success");
        await this.refreshAll();
      } catch (err) {
        syncCoinbaseStateFromPayload(err && err.data);
        notifyToast(err.message, "error");
        await this.refreshAll();
      }
    },

    async startCoinbaseEngine() {
      try {
        const res = await apiJson("/api/coinbase/start", { method: "POST" });
        syncCoinbaseStateFromPayload(res);
        notifyToast("Motor Coinbase iniciado.", "success");
        await this.refreshAll();
      } catch (err) {
        syncCoinbaseStateFromPayload(err && err.data);
        notifyToast(err.message, "error");
        await this.refreshAll();
      }
    },

    async stopCoinbaseEngine() {
      try {
        await apiJson("/api/coinbase/stop", { method: "POST" });
        notifyToast("Motor Coinbase detenido.", "info");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    selectRulesTab(tabKey) {
      const tabs = ["session", "s1", "s2", "sim"];
      for (const k of tabs) {
        const btn = document.getElementById("cbRuleTabBtn-" + k);
        const panel = document.getElementById("cbRuleTabPanel-" + k);
        const active = k === tabKey;
        if (panel) panel.classList.toggle("hidden", !active);
        if (btn) {
          btn.setAttribute("aria-selected", active ? "true" : "false");
          btn.className = active
            ? "cb-rule-tab-btn px-3 py-1.5 rounded-lg text-xs font-mono font-bold bg-indigo-500/25 border border-indigo-400/50 text-indigo-100 cursor-pointer"
            : "cb-rule-tab-btn px-3 py-1.5 rounded-lg text-xs font-mono font-semibold bg-white/[0.04] border border-white/10 text-slate-300 hover:bg-white/[0.08] cursor-pointer";
        }
      }
    },

    focusRulesTab(tabKey) {
      this.selectRulesTab(tabKey);
      document.getElementById("cbRulesAdminPanel")?.scrollIntoView({ behavior: "smooth", block: "start" });
    },

    markRulesDirty() {
      rulesFormDirty = true;
      activeRulesPresetId = "custom";
      const badge = document.getElementById("cbRulesPresetBadge");
      if (badge) badge.textContent = "Personalizado (sin guardar)";
      const hint = document.getElementById("cbRulesDirtyHint");
      if (hint) {
        hint.textContent = "Tienes cambios sin guardar: puedes probarlos directo en Backtest o guardarlos en el motor.";
        hint.className = "text-[11px] font-mono text-amber-300";
      }
      renderDynamicStrategySummaries(readRulesFromForm());
    },

    applyRulePreset(presetId) {
      const preset = latestRulePresets.find((p) => p.id === presetId);
      if (!preset || !preset.rules) {
        notifyToast("Preset no disponible todavía.", "error");
        return;
      }
      hydrateRulesForm(preset.rules, { force: true, keepDirty: true });
      activeRulesPresetId = preset.id;
      rulesFormDirty = true;
      const badge = document.getElementById("cbRulesPresetBadge");
      if (badge) badge.textContent = preset.name + " (sin guardar)";
      const hint = document.getElementById("cbRulesDirtyHint");
      if (hint) {
        hint.textContent = `Preset "${preset.name}" cargado: pulsa "Probar en Backtest" o "Guardar Reglas en Motor".`;
        hint.className = "text-[11px] font-mono text-emerald-300";
      }
      notifyToast(`Preset "${preset.name}" cargado en el formulario.`, "info");
    },

    async saveStrategyRules() {
      try {
        const rules = readRulesFromForm();
        const res = await apiJson("/api/coinbase/rules", {
          method: "POST",
          body: JSON.stringify({ rules }),
        });
        rulesFormDirty = false;
        if (res.strategy_rules) {
          hydrateRulesForm(res.strategy_rules, { force: true });
        }
        if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.invalidate === "function") {
          window.CoinbaseProChartsUI.invalidate();
        }
        notifyToast("Reglas guardadas y aplicadas al motor y al backtester.", "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message || "Error al guardar reglas", "error");
      }
    },

    async exportStrategyConfig() {
      try {
        const res = await apiJson("/api/coinbase/config/export");
        const bundle = res.bundle;
        if (!bundle) throw new Error("No se pudo generar la exportación.");
        const filename = res.filename || "coinbase-quant-config.json";
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        notifyToast("Configuración exportada en " + filename + " (sin llaves CDP).", "success");
      } catch (err) {
        notifyToast(err.message || "Error al exportar configuración", "error");
      }
    },

    async downloadProfitableConfig() {
      try {
        const res = await apiJson("/api/coinbase/config/export?preset=pro_profitable");
        const bundle = res.bundle;
        const filename = "coinbase-pro-profitable-config.json";
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        notifyToast("Archivo coinbase-pro-profitable-config.json descargado.", "success");
      } catch (err) {
        notifyToast(err.message || "Error al descargar archivo rentable", "error");
      }
    },

    async applyProfitableConfigOneClick() {
      try {
        const cfgRes = await fetch("/coinbase-pro-profitable-config.json", { cache: "no-store" });
        if (!cfgRes.ok) throw new Error("No se encontró el archivo recomendado.");
        const bundle = await cfgRes.json();
        const res = await apiJson("/api/coinbase/config/import", {
          method: "POST",
          body: JSON.stringify({ bundle, applyAllocation: true }),
        });
        rulesFormDirty = false;
        if (res.strategy_rules) {
          hydrateRulesForm(res.strategy_rules, { force: true });
        }
        if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.invalidate === "function") {
          window.CoinbaseProChartsUI.invalidate();
        }
        notifyToast("Bot desbloqueado 24/7 con Config Rentable Pro (spread ≤ 15 bps, S1+S2 listos).", "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message || "Error aplicando Config Rentable Pro", "error");
      }
    },

    openImportConfigModal() {
      const modal = document.getElementById("cbImportConfigModal");
      if (!modal) return;
      modal.classList.remove("hidden");
      this.updateImportPreview();
    },

    closeImportConfigModal() {
      document.getElementById("cbImportConfigModal")?.classList.add("hidden");
    },

    async loadRecommendedIntoImportModal() {
      try {
        const res = await fetch("/coinbase-pro-profitable-config.json", { cache: "no-store" });
        if (!res.ok) throw new Error("No se pudo cargar /coinbase-pro-profitable-config.json");
        const txt = await res.text();
        const ta = document.getElementById("cbImportJsonTextarea");
        if (ta) ta.value = txt;
        this.updateImportPreview();
        notifyToast("Configuración Rentable 24/7 Pro cargada en previsualización.", "info");
      } catch (err) {
        notifyToast(err.message || "Error al cargar configuración recomendada", "error");
      }
    },

    handleImportFileChange(input) {
      const file = input && input.files && input.files[0];
      if (!file) return;
      if (file.size > 120 * 1024) {
        notifyToast("Archivo demasiado grande (máximo 120 KB).", "error");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const ta = document.getElementById("cbImportJsonTextarea");
        if (ta) ta.value = String(reader.result || "");
        this.updateImportPreview();
      };
      reader.readAsText(file);
    },

    updateImportPreview() {
      const ta = document.getElementById("cbImportJsonTextarea");
      const box = document.getElementById("cbImportPreviewBox");
      if (!box) return;
      const raw = ta ? ta.value.trim() : "";
      if (!raw) {
        box.innerHTML = '<div class="text-slate-400">Selecciona un archivo o carga la configuración recomendada para previsualizar sus parámetros.</div>';
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || parsed.schema !== "coinbase-quant-config-v1" || !parsed.strategy_rules) {
          box.innerHTML = '<div class="text-rose-300 font-bold">Schema inválido: debe ser "coinbase-quant-config-v1" con strategy_rules.</div>';
          return;
        }
        const sr = parsed.strategy_rules;
        const sessTxt = sr.sessionFilter?.enabled
          ? `UTC ${sr.sessionFilter.activeUtcStartHour}-${sr.sessionFilter.activeUtcEndHour}${sr.sessionFilter.blockWeekendsUtc ? " (Lun-Vie)" : ""}`
          : "24/7 Sin bloqueo horario";
        const alloc = parsed.portfolio_allocation;
        const allocTxt = alloc ? `S1 ${alloc.s1Pct}% · S2 ${alloc.s2Pct}% · S3 ${alloc.s3Pct}%` : "Conserva asignación actual";
        box.innerHTML = [
          `<div class="text-emerald-300 font-bold">${parsed.name || "Configuración válida"} · Perfil: ${sr.presetId || "custom"}</div>`,
          parsed.note ? `<div class="text-slate-300">${parsed.note}</div>` : "",
          `<div>• Horario: <strong>${sessTxt}</strong> · Confirmación: ${sr.regime?.confirmBars ?? "--"} velas · ADX ≥ ${sr.regime?.trendMinAdx1h ?? "--"}</div>`,
          `<div>• S1: Donchian ${sr.s1?.donchianPeriod ?? "--"} · Spread ≤ ${sr.s1?.maxSpreadBps ?? "--"} bps · Riesgo ${((sr.s1?.riskPerTradePct || 0) * 100).toFixed(2)}% · Cap ${sr.s1?.maxProfitCapR ?? "--"}R</div>`,
          `<div>• S2: ${sr.s2?.maxLayers ?? 1} capa · RSI Long ≤ ${sr.s2?.rsiLongTriggerMax ?? "--"} · Spread ≤ ${sr.s2?.maxSpreadBps ?? "--"} bps · Asignación: ${allocTxt}</div>`,
        ]
          .filter(Boolean)
          .join("");
      } catch (e) {
        box.innerHTML = '<div class="text-rose-300 font-bold">JSON mal formado: ' + (e && e.message ? e.message : "error de sintaxis") + "</div>";
      }
    },

    async confirmImportConfig() {
      const ta = document.getElementById("cbImportJsonTextarea");
      const raw = ta ? ta.value.trim() : "";
      if (!raw) {
        notifyToast("Pega o selecciona un archivo JSON primero.", "error");
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        notifyToast("El JSON ingresado tiene errores de sintaxis.", "error");
        return;
      }
      const applyAllocation = document.getElementById("cbImportApplyAllocChk")?.checked !== false;
      try {
        const res = await apiJson("/api/coinbase/config/import", {
          method: "POST",
          body: JSON.stringify({ bundle: parsed, applyAllocation }),
        });
        rulesFormDirty = false;
        if (res.strategy_rules) {
          hydrateRulesForm(res.strategy_rules, { force: true });
        }
        if (window.CoinbaseProChartsUI && typeof window.CoinbaseProChartsUI.invalidate === "function") {
          window.CoinbaseProChartsUI.invalidate();
        }
        this.closeImportConfigModal();
        notifyToast("Configuración JSON importada y aplicada al motor.", "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message || "Error al importar JSON", "error");
      }
    },

    async resetStrategyRules() {
      try {
        const res = await apiJson("/api/coinbase/rules", {
          method: "POST",
          body: JSON.stringify({ reset: true }),
        });
        rulesFormDirty = false;
        if (res.strategy_rules) {
          hydrateRulesForm(res.strategy_rules, { force: true });
        }
        notifyToast("Reglas restauradas a valores institucionales por defecto.", "info");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message || "Error al restaurar reglas", "error");
      }
    },

    async startAsyncBacktest() {
      try {
        const days = Number(document.getElementById("cbBtDaysSelect")?.value || 120);
        const assets = [];
        if (document.getElementById("cbBtAssetBTC")?.checked !== false) assets.push("BTC");
        if (document.getElementById("cbBtAssetETH")?.checked !== false) assets.push("ETH");
        if (document.getElementById("cbBtAssetSOL")?.checked !== false) assets.push("SOL");
        if (assets.length === 0) {
          notifyToast("Selecciona al menos un activo (BTC, ETH o SOL).", "error");
          return;
        }
        const strategyRules = rulesFormHydrated ? readRulesFromForm() : undefined;

        document.getElementById("cbBtProgressBox")?.classList.remove("hidden");
        document.getElementById("btnCbCancelBacktest")?.classList.remove("hidden");
        document.getElementById("btnCbRunBacktest")?.setAttribute("disabled", "disabled");
        document.getElementById("btnCbTestRulesBacktest")?.setAttribute("disabled", "disabled");

        const sub = await apiJson("/api/coinbase/backtest", {
          method: "POST",
          body: JSON.stringify({ days, assets, strategyRules }),
        });
        activeBacktestJobId = sub.jobId;
        this.pollBacktestJob(sub.jobId);
      } catch (err) {
        document.getElementById("cbBtProgressBox")?.classList.add("hidden");
        document.getElementById("btnCbCancelBacktest")?.classList.add("hidden");
        document.getElementById("btnCbRunBacktest")?.removeAttribute("disabled");
        document.getElementById("btnCbTestRulesBacktest")?.removeAttribute("disabled");
        notifyToast(err.message, "error");
      }
    },

    pollBacktestJob(jobId) {
      if (backtestPollTimer) clearInterval(backtestPollTimer);
      backtestPollTimer = setInterval(async () => {
        try {
          const res = await apiJson("/api/coinbase/backtest/" + encodeURIComponent(jobId));
          const job = res.job;
          const stEl = document.getElementById("cbBtStageLabel");
          const pctEl = document.getElementById("cbBtPctLabel");
          const barEl = document.getElementById("cbBtProgressBar");
          if (stEl) stEl.textContent = job.stage || job.status;
          if (pctEl) pctEl.textContent = (job.progressPct || 0) + "%";
          if (barEl) barEl.style.width = Math.max(5, job.progressPct || 5) + "%";

          if (job.status !== "QUEUED" && job.status !== "RUNNING") {
            clearInterval(backtestPollTimer);
            backtestPollTimer = null;
            activeBacktestJobId = null;
            document.getElementById("cbBtProgressBox")?.classList.add("hidden");
            document.getElementById("btnCbCancelBacktest")?.classList.add("hidden");
            document.getElementById("btnCbRunBacktest")?.removeAttribute("disabled");
            document.getElementById("btnCbTestRulesBacktest")?.removeAttribute("disabled");

            if (job.status === "COMPLETED" && job.result) {
              hasCustomBacktestResult = true;
              renderBacktestSummaryUi(job.result, job.eventLoopLagDuringRun);
              notifyToast("Backtest Walk-Forward completado con tus reglas.", "success");
            } else if (job.status !== "CANCELLED") {
              notifyToast(job.error || "Backtest falló (" + job.status + ")", "error");
            }
          }
        } catch {
          clearInterval(backtestPollTimer);
          backtestPollTimer = null;
          document.getElementById("btnCbRunBacktest")?.removeAttribute("disabled");
          document.getElementById("btnCbTestRulesBacktest")?.removeAttribute("disabled");
        }
      }, 600);
    },

    async cancelAsyncBacktest() {
      if (!activeBacktestJobId) return;
      try {
        await apiJson("/api/coinbase/backtest/" + encodeURIComponent(activeBacktestJobId) + "/cancel", {
          method: "POST",
        });
        notifyToast("Backtest cancelado.", "info");
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    onTabActivated() {
      void this.refreshAll();
      if (!autoPollTimer) {
        autoPollTimer = setInterval(() => {
          const curView = window.STATE && window.STATE.view;
          if (curView === "portfolio" || curView === "coinbase") {
            void this.refreshAll();
          }
        }, 12_000);
      }
    },
  };

  window.CryptoPortfolioUI = CryptoPortfolioUI;
  CryptoPortfolioUI.onTabActivated();
})();
