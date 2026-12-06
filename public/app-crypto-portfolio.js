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
  let activeBacktestJobId = null;
  let backtestPollTimer = null;
  let autoPollTimer = null;
  let lwEquityChart = null;
  let lwEquitySeries = null;

  async function apiJson(url, opts) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(opts && opts.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(opts || {}),
    });
    const data = await res.json().catch(() => ({ ok: false, error: "Respuesta inválida del servidor." }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || "HTTP " + res.status);
    }
    return data;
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

  function renderValidationBadge(el, label) {
    if (!el) return;
    const isVal = label === "VALIDADO";
    el.textContent = label || "NO VALIDADO";
    el.className = isVal
      ? "px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 font-mono text-[10px] font-extrabold text-emerald-200"
      : "px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 font-mono text-[10px] font-extrabold text-amber-200";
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
      const isPaused = ov.manualPauseAll || ov.weeklyKillSwitchActive;
      pauseBtn.textContent = isPaused ? tKey("resume_all_btn") : tKey("pause_all_btn");
    }

    const alertBanner = document.getElementById("pfBlockAlertBanner");
    if (alertBanner) {
      if (ov.entriesBlockedAllSystems && ov.activeBlockReason) {
        alertBanner.textContent = "🛡️ " + ov.activeBlockReason;
        alertBanner.classList.remove("hidden");
      } else {
        alertBanner.classList.add("hidden");
      }
    }

    const setTxt = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };

    setTxt("pfTotalCapitalVal", fmtAbsUsd(ov.budget.totalCapitalUsd));
    setTxt(
      "pfSplitSub",
      "S1 $" + ov.budget.s1CapitalUsd.toFixed(0) + " · S2 $" + ov.budget.s2CapitalUsd.toFixed(0) + " · S3 $" + ov.budget.s3CapitalUsd.toFixed(0)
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

    const weekEl = document.getElementById("pfWeekPnlVal");
    if (weekEl) {
      weekEl.textContent = fmtUsd(ov.pnl.consolidatedWeekUsd) + " (" + ov.pnl.consolidatedWeekPct.toFixed(2) + "%)";
      weekEl.className =
        "text-xl font-extrabold font-mono tabular-nums " +
        (ov.pnl.consolidatedWeekUsd > 0 ? "text-emerald-300" : ov.pnl.consolidatedWeekUsd < 0 ? "text-rose-300" : "text-slate-200");
    }
    setTxt("pfWeekKeySub", "Lunes Chicago: " + ov.chicagoMondayWeekKey);

    setTxt(
      "pfNetCryptoExpVal",
      fmtUsd(ov.exposure.netSignedCryptoUsd) + " (" + ov.exposure.netSignedCryptoPctOfTotal.toFixed(1) + "%)"
    );
    const expBar = document.getElementById("pfExposureBar");
    if (expBar) {
      const ratio = Math.min(100, (ov.exposure.netSignedCryptoPctOfTotal / Math.max(1, ov.budget.maxDirectionalExposurePct * 100)) * 100);
      expBar.style.width = ratio.toFixed(1) + "%";
      expBar.className = "h-full transition-all " + (ratio >= 90 ? "bg-rose-400" : ratio >= 70 ? "bg-amber-400" : "bg-cyan-400");
    }

    setTxt("pfLeverageVal", ov.exposure.effectiveCryptoLeverage.toFixed(2) + "x");
    setTxt("pfMarginUtilSub", "Uso margen: " + ov.exposure.coinbaseMarginUtilizationPct.toFixed(1) + "% (máx " + (ov.budget.maxMarginUtilizationPct * 100).toFixed(0) + "%)");

    // Budget inputs (only sync when not focused)
    const syncInput = (id, val) => {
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
    const modeBadge = document.getElementById("cbModeBadge");
    if (modeBadge) {
      modeBadge.textContent = cfg.mode === "live" ? tKey("mode_live") : tKey("mode_paper");
      modeBadge.className =
        cfg.mode === "live"
          ? "px-2.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/50 font-mono text-[10px] font-extrabold text-amber-200 uppercase"
          : "px-2.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 font-mono text-[10px] font-extrabold text-sky-200 uppercase";
    }

    const runBadge = document.getElementById("cbEngineRunBadge");
    if (runBadge) {
      runBadge.textContent = st.running ? tKey("running") : tKey("stopped");
      runBadge.className = st.running
        ? "px-2.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 font-mono text-[10px] font-bold text-emerald-200 uppercase"
        : "px-2.5 py-0.5 rounded bg-white/[0.07] border border-white/15 font-mono text-[10px] font-bold text-slate-300 uppercase";
    }

    setTxt("cbPaperDaysBadge", "Paper: " + cfg.paper_days_completed + " / " + cfg.min_paper_days_before_live + " días");

    const btnStart = document.getElementById("btnCbStart");
    const btnStop = document.getElementById("btnCbStop");
    if (btnStart && btnStop) {
      btnStart.classList.toggle("hidden", Boolean(st.running));
      btnStop.classList.toggle("hidden", !st.running);
    }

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
      setTxt("cbPrice" + asset, rInfo.lastPrice > 0 ? "Mid: $" + rInfo.lastPrice.toLocaleString("en-US") : "Mid: --");
      setTxt(
        "cbSpread" + asset,
        rInfo.lastPrice > 0 ? "Spread: " + rInfo.spreadBps.toFixed(1) + " bps" + (rInfo.stale ? " · STALE" : "") : "Spread: -- bps"
      );
      if (rInfo.reason && rInfo.reason !== "sin_evaluar") {
        setTxt("cbReason" + asset, rInfo.reason);
      }
    }

    if (payload.validation_badges) {
      renderValidationBadge(document.getElementById("cbGateBadgeS1"), payload.validation_badges.S1);
      renderValidationBadge(document.getElementById("cbGateBadgeS2"), payload.validation_badges.S2);
    }

    const tS1 = document.getElementById("cbToggleS1");
    const tS2 = document.getElementById("cbToggleS2");
    const tS2Short = document.getElementById("cbToggleS2Short");
    if (tS1) tS1.checked = Boolean(cfg.s1_enabled);
    if (tS2) tS2.checked = Boolean(cfg.s2_enabled);
    if (tS2Short) tS2Short.checked = Boolean(cfg.s2_allow_short);

    const keyStat = document.getElementById("cbKeySavedStatus");
    if (keyStat) {
      keyStat.textContent = cfg.has_credentials ? "Activa: " + cfg.masked_key_name : "Sin configurar";
      keyStat.className = cfg.has_credentials ? "font-mono text-[10px] text-emerald-300 font-bold" : "font-mono text-[10px] text-slate-400";
    }

    if (payload.empirical_backtest_summary && !activeBacktestJobId) {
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
                <span>[${tr.mode.toUpperCase()}] ${tr.system} ${tr.asset} ${tr.side} (${tr.exit_reason})</span>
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

    if (bt.systems.S1?.validationGate?.statusLabel) {
      renderValidationBadge(document.getElementById("cbGateBadgeS1"), bt.systems.S1.validationGate.statusLabel);
    }
    if (bt.systems.S2?.validationGate?.statusLabel) {
      renderValidationBadge(document.getElementById("cbGateBadgeS2"), bt.systems.S2.validationGate.statusLabel);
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
    async refreshAll() {
      try {
        const data = await apiJson("/api/portfolio/overview");
        renderOverviewUi(data);
        await refreshPositionsAndTrades();
      } catch (err) {
        notifyToast(err.message || "Error al consultar Portafolio", "error");
      }
    },

    async savePortfolioConfig() {
      try {
        const body = {
          totalCapitalUsd: Number(document.getElementById("pfInputTotalUsd").value),
          s1Pct: Number(document.getElementById("pfInputS1Pct").value),
          s2Pct: Number(document.getElementById("pfInputS2Pct").value),
          s3Pct: Number(document.getElementById("pfInputS3Pct").value),
          dailyLossLimitPct: Number(document.getElementById("pfInputDailyLossPct").value) / 100,
          weeklyLossLimitPct: Number(document.getElementById("pfInputWeeklyLossPct").value) / 100,
          maxDirectionalExposurePct: Number(document.getElementById("pfInputCorrCapPct").value) / 100,
        };
        await apiJson("/api/portfolio/config", { method: "POST", body: JSON.stringify(body) });
        notifyToast(tKey("saved_ok"), "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async saveSystemToggles() {
      try {
        const body = {
          s1_enabled: Boolean(document.getElementById("cbToggleS1").checked),
          s2_enabled: Boolean(document.getElementById("cbToggleS2").checked),
          s2_allow_short: Boolean(document.getElementById("cbToggleS2Short").checked),
        };
        await apiJson("/api/portfolio/config", { method: "POST", body: JSON.stringify(body) });
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async togglePauseAll() {
      try {
        const ov = latestOverviewPayload && latestOverviewPayload.overview;
        const isPaused = ov && (ov.manualPauseAll || ov.weeklyKillSwitchActive);
        await apiJson("/api/portfolio/kill-switch", {
          method: "POST",
          body: JSON.stringify({ action: isPaused ? "resume_all" : "pause_all" }),
        });
        notifyToast(isPaused ? "Supervisor global reactivado." : "Pausa global activada en S1, S2 y S3.", "info");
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
        await apiJson("/api/coinbase/mode", {
          method: "POST",
          body: JSON.stringify({ mode: "paper" }),
        });
        this.closeModeModal();
        notifyToast("Modo PAPER activado.", "info");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async submitLiveModeActivation() {
      try {
        const password = document.getElementById("cbLivePassInput")?.value || "";
        const totpCode = document.getElementById("cbLiveTotpInput")?.value || "";
        const confirmationText = document.getElementById("cbLivePhraseInput")?.value || "";
        const unvalidatedConfirmationText = document.getElementById("cbLiveUnvalPhraseInput")?.value || "";

        await apiJson("/api/coinbase/mode", {
          method: "POST",
          body: JSON.stringify({
            mode: "live",
            password,
            totpCode,
            confirmationText,
            unvalidatedConfirmationText,
          }),
        });
        document.getElementById("cbLivePassInput").value = "";
        this.closeModeModal();
        notifyToast("Modo LIVE habilitado con rampa inicial protegida (25%).", "success");
        await this.refreshAll();
      } catch (err) {
        notifyToast(err.message, "error");
      }
    },

    async startCoinbaseEngine() {
      try {
        await apiJson("/api/coinbase/start", { method: "POST" });
        notifyToast("Motor Coinbase iniciado.", "success");
        await this.refreshAll();
      } catch (err) {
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

    async startAsyncBacktest() {
      try {
        const days = Number(document.getElementById("cbBtDaysSelect")?.value || 120);
        document.getElementById("cbBtProgressBox")?.classList.remove("hidden");
        document.getElementById("btnCbCancelBacktest")?.classList.remove("hidden");
        document.getElementById("btnCbRunBacktest")?.setAttribute("disabled", "disabled");

        const sub = await apiJson("/api/coinbase/backtest", {
          method: "POST",
          body: JSON.stringify({ days, assets: ["BTC", "ETH", "SOL"] }),
        });
        activeBacktestJobId = sub.jobId;
        this.pollBacktestJob(sub.jobId);
      } catch (err) {
        document.getElementById("cbBtProgressBox")?.classList.add("hidden");
        document.getElementById("btnCbCancelBacktest")?.classList.add("hidden");
        document.getElementById("btnCbRunBacktest")?.removeAttribute("disabled");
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

            if (job.status === "COMPLETED" && job.result) {
              renderBacktestSummaryUi(job.result, job.eventLoopLagDuringRun);
              notifyToast("Backtest Walk-Forward completado en worker_threads.", "success");
            } else if (job.status !== "CANCELLED") {
              notifyToast(job.error || "Backtest falló (" + job.status + ")", "error");
            }
          }
        } catch {
          clearInterval(backtestPollTimer);
          backtestPollTimer = null;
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
