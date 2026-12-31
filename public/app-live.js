window.__stratLabel = window.__stratLabel || function (m) {
  const L = { weekend_overreaction: "Rev. Fin de Semana", ai_quant_hybrid: "IA + Quant", copilot_endgame: "Copiloto + Endgame", copilot_manual: "Copiloto Manual", pro_context: "Pro Contexto", round_winner: "Ganar Ronda", smart_15m_automaton: "Autómata 15m", endgame_safe: "Endgame Seguro", chop_reversion: "Caza-Latigazos", ai_gemini: "IA Gemini" };
  return L[m] || m || "";
};
    async function cancelSingleOrder(orderId, ticker, exchangeIndex) {
      try {
        const r = await fetch("/api/manual/cancel-order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: orderId, ticker, exchange_index: exchangeIndex }),
        });
        const j = await r.json();
        if (j.ok) {
          showToast(tr(`Orden cancelada (${j.kalshi_ms ?? j.latency_ms}ms)`, `Order canceled (${j.kalshi_ms ?? j.latency_ms}ms)`), "ok");
          pollCopilot();
          pollLive();
        } else {
          showToast(j.error || tr("Error cancelando orden", "Error canceling order"), "err");
        }
      } catch {
        showToast(tr("Error de red cancelando orden", "Network error canceling order"), "err");
      }
    }

    async function cancelAllOrders() {
      try {
        const r = await fetch("/api/manual/cancel-all", { method: "POST" });
        const j = await r.json();
        if (j.ok) {
          showToast(tr(`Canceladas ${j.canceled} órdenes pendientes (${j.latency_ms}ms)`, `Canceled ${j.canceled} pending orders (${j.latency_ms}ms)`), "ok");
          pollCopilot();
          pollLive();
        } else {
          showToast(j.error || tr("Error cancelando órdenes", "Error canceling orders"), "err");
        }
      } catch {
        showToast(tr("Error de red cancelando órdenes", "Network error canceling orders"), "err");
      }
    }

    // ================= REAL-TIME BOT ANALYSIS VISUALIZER =================

    function setGateVisual(id, status, valText, subText) {
      const el = document.getElementById(id);
      if (!el) return;
      const styles = {
        pass: { box: "rounded-lg bg-emerald-500/[0.06] border border-emerald-500/35 p-2.5 space-y-1", badge: "text-emerald-400", label: "OK" },
        wait: { box: "rounded-lg bg-amber-500/[0.06] border border-amber-500/35 p-2.5 space-y-1", badge: "text-amber-300", label: tr("ESPERA", "WAIT") },
        block: { box: "rounded-lg bg-rose-500/[0.06] border border-rose-500/35 p-2.5 space-y-1", badge: "text-rose-400", label: tr("BLOQ", "BLOCK") },
        idle: { box: "rounded-lg bg-[#090D16] border border-white/[0.07] p-2.5 space-y-1", badge: "text-slate-500", label: "--" },
      };
      const st = styles[status] || styles.idle;
      el.className = st.box;
      const badgeEl = el.querySelector(".gate-status");
      const valEl = el.querySelector(".gate-val");
      const subEl = el.querySelector(".gate-sub");
      if (badgeEl) {
        badgeEl.textContent = st.label;
        badgeEl.className = "gate-status font-bold " + st.badge;
      }
      if (valEl) valEl.textContent = valText;
      if (subEl) subEl.textContent = subText;
    }

    function resolveLiveMinutesLeft(an, marketData) {
      const closeCand = an?.close_time || marketData?.close_time || STATE.copilot?.close_time || null;
      if (closeCand) {
        const ms = Date.parse(closeCand) - Date.now();
        if (Number.isFinite(ms) && ms > 0) return ms / 60000;
      }
      if (an && an.minutes_left != null && Number.isFinite(Number(an.minutes_left)) && Number(an.minutes_left) > 0) {
        return Number(an.minutes_left);
      }
      if (marketData && marketData.minutes_left != null && Number.isFinite(Number(marketData.minutes_left)) && Number(marketData.minutes_left) > 0) {
        return Number(marketData.minutes_left);
      }
      const now = new Date();
      const remSec = 900 - ((now.getMinutes() % 15) * 60 + now.getSeconds());
      return Math.max(0, remSec / 60);
    }

    function updateGateWindowLive(an, lim, marketData) {
      const activeLim = lim || STATE.lastGateWindowLimits;
      if (!activeLim) return;
      const minLeft = resolveLiveMinutesLeft(an || STATE.live?.analysis, marketData || STATE.live?.market_data);
      const minBound = Number(activeLim.min_minutes_left ?? 2);
      const maxBound = Number(activeLim.max_minutes_left ?? 12.5);
      const winOk = minLeft >= minBound && minLeft <= maxBound;
      const valText = minLeft < 1 ? `${Math.max(0, Math.round(minLeft * 60))}s` : `${minLeft.toFixed(1)}m`;
      setGateVisual(
        "gateWindow",
        winOk ? "pass" : "wait",
        valText,
        `${minBound}–${maxBound}m`
      );
    }

    function renderBotEngineVisual(an, cfgLimits, running, marketData) {
      if (!an) return;
      const lim = cfgLimits || {
        min_edge_cents: Number(document.getElementById("cfg_min_edge_cents")?.value || 8),
        max_spread_cents: Number(document.getElementById("cfg_max_spread_cents")?.value || 6),
        min_minutes_left: Number(document.getElementById("cfg_min_minutes_left")?.value || 2),
        max_minutes_left: Number(document.getElementById("cfg_max_minutes_left")?.value || 12),
        min_atr_pct: Number(document.getElementById("cfg_min_atr_pct")?.value || 0.03),
        max_atr_pct: Number(document.getElementById("cfg_max_atr_pct")?.value || 0.55),
        min_price_cents: Number(document.getElementById("cfg_min_price_cents")?.value || 20),
        max_price_cents: Number(document.getElementById("cfg_max_price_cents")?.value || 78),
        contracts_per_trade: Number(document.getElementById("cfg_contracts_per_trade")?.value || 1),
      };
      STATE.lastGateWindowLimits = lim;

      const dot = document.getElementById("engPulseDot");
      const modeTag = document.getElementById("engModeTag");
      const verdictPill = document.getElementById("engVerdictPill");
      if (dot) dot.className = "h-2.5 w-2.5 rounded-full animate-pulse shrink-0 " + (running ? "bg-emerald-400" : "bg-sky-400");
      if (modeTag) {
        modeTag.textContent = running ? tr("BOT ACTIVO", "BOT ACTIVE") : tr("ESCANEO EN VIVO", "LIVE SCAN");
        modeTag.className = "px-2.5 py-1 rounded-md font-mono text-[11px] font-semibold border " +
          (running ? "bg-emerald-500/15 border-emerald-500/35 text-emerald-300" : "bg-sky-500/15 border-sky-500/30 text-sky-300");
      }

      const dec = String(an.decision || "wait").toLowerCase();
      if (verdictPill) {
        if (dec === "yes") {
          verdictPill.textContent = tr("SEÑAL COMPRA YES", "BUY YES SIGNAL");
          verdictPill.className = "px-2.5 py-1 rounded-md bg-emerald-500/20 border border-emerald-400/45 font-mono text-[11px] font-bold text-emerald-200";
        } else if (dec === "no") {
          verdictPill.textContent = tr("SEÑAL COMPRA NO", "BUY NO SIGNAL");
          verdictPill.className = "px-2.5 py-1 rounded-md bg-rose-500/20 border border-rose-400/45 font-mono text-[11px] font-bold text-rose-200";
        } else {
          verdictPill.textContent = tr("ESPERANDO ENTRADA", "STANDING BY");
          verdictPill.className = "px-2.5 py-1 rounded-md bg-white/[0.06] border border-white/10 font-mono text-[11px] font-bold text-slate-300";
        }
      }

      // Fair Value vs Market Ask meter
      const fairYes = Number(an.fair_yes_cents ?? (Number(an.prob_yes ?? 0.5) * 100));
      const mktYes = an.yes_ask != null ? Number(an.yes_ask) : (STATE.copilot.yes_ask != null ? Number(STATE.copilot.yes_ask) : null);
      const edgeYes = Number(an.edge_yes_cents ?? an.edge_yes ?? 0);
      const edgeNo = Number(an.edge_no_cents ?? an.edge_no ?? 0);
      const bestEdge = Math.max(edgeYes, edgeNo);
      const bestSide = edgeYes >= edgeNo ? "YES" : "NO";

      document.getElementById("engFairYes").textContent = `${fairYes.toFixed(1)}¢`;
      document.getElementById("engMktYes").textContent = mktYes != null ? `${mktYes}¢` : "--¢";
      document.getElementById("engEdgeYes").textContent = `${edgeYes >= 0 ? "+" : ""}${edgeYes.toFixed(1)}¢`;
      document.getElementById("engEdgeNo").textContent = `${edgeNo >= 0 ? "+" : ""}${edgeNo.toFixed(1)}¢`;

      const fairBar = document.getElementById("engFairBar");
      if (fairBar) {
        const clampedFair = Math.max(2, Math.min(98, fairYes));
        fairBar.style.width = clampedFair.toFixed(1) + "%";
        fairBar.className = "absolute top-1 bottom-1 left-0 rounded-r border-r-2 transition-all duration-500 " +
          (fairYes >= 50 ? "bg-emerald-500/35 border-emerald-400" : "bg-rose-500/30 border-rose-400");
      }
      const mktPin = document.getElementById("engMktPin");
      if (mktPin && mktYes != null) {
        mktPin.style.left = Math.max(1, Math.min(99, mktYes)) + "%";
      }
      const edgeSum = document.getElementById("engEdgeSummary");
      if (edgeSum) {
        edgeSum.textContent = bestEdge >= lim.min_edge_cents
          ? tr(`Ventaja +EV detectada en ${bestSide}: +${bestEdge.toFixed(1)}¢ (mín ${lim.min_edge_cents}¢)`, `+EV detected on ${bestSide}: +${bestEdge.toFixed(1)}¢ (min ${lim.min_edge_cents}¢)`)
          : tr(`Mejor lado ${bestSide} (${bestEdge >= 0 ? "+" : ""}${bestEdge.toFixed(1)}¢) · requiere ≥ +${lim.min_edge_cents}¢`, `Best side ${bestSide} (${bestEdge >= 0 ? "+" : ""}${bestEdge.toFixed(1)}¢) · needs ≥ +${lim.min_edge_cents}¢`);
      }

      // Gate 1: Window (real-time countdown synced with active Kalshi round)
      updateGateWindowLive(an, lim, marketData);

      // Gate 2: Spread
      const rawSpr = an.spread_cents ?? an.spread;
      const spr = rawSpr != null
        ? Number(rawSpr)
        : (STATE.copilot.yes_ask != null && STATE.copilot.yes_bid != null ? Math.max(0, STATE.copilot.yes_ask - STATE.copilot.yes_bid) : null);
      const sprOk = spr != null && spr <= lim.max_spread_cents;
      setGateVisual(
        "gateSpread",
        spr == null ? "idle" : sprOk ? "pass" : "block",
        spr != null ? `${spr}¢` : "--",
        tr(`Máx ${lim.max_spread_cents}¢`, `Max ${lim.max_spread_cents}¢`)
      );

      // Gate 3: Net Edge +EV
      const edgeOk = bestEdge >= lim.min_edge_cents;
      setGateVisual(
        "gateEdge",
        edgeOk ? "pass" : bestEdge > 0 ? "wait" : "block",
        `${bestEdge >= 0 ? "+" : ""}${bestEdge.toFixed(1)}¢`,
        `${bestSide} · ≥+${lim.min_edge_cents}¢`
      );

      // Gate 4: Confluence
      const conf = Number(an.confluence_score ?? 0);
      const confStatus = conf >= 4 ? "pass" : conf >= 2 ? "wait" : "block";
      setGateVisual(
        "gateConf",
        confStatus,
        `${conf}/6`,
        an.regime || "--"
      );

      // Gate 5: ATR Volatility
      const atr = Number(an.atr_pct ?? 0);
      const atrLow = atr < lim.min_atr_pct;
      const atrHigh = lim.max_atr_pct > 0 && atr > lim.max_atr_pct;
      setGateVisual(
        "gateAtr",
        atrLow || atrHigh ? "block" : "pass",
        `${atr.toFixed(3)}%`,
        `${lim.min_atr_pct}–${lim.max_atr_pct || "∞"}%`
      );

      // Gate 6: USD Size & Macro
      const macroLbl = an.macro_60m_label || "--";
      const kellyC = Number(an.kelly_contracts ?? lim.contracts_per_trade ?? 1);
      const targetUsd = Number(an.sizing_target_usd || 0) > 0
        ? Number(an.sizing_target_usd)
        : (kellyC * ((mktYes || 50) / 100));
      const usdFmt = targetUsd >= 100 ? `$${Math.round(targetUsd).toLocaleString("en-US")}` : `$${targetUsd.toFixed(2)}`;
      setGateVisual(
        "gateMacro",
        dec !== "wait" ? "pass" : "wait",
        `${usdFmt} (${kellyC.toLocaleString("en-US")}ct)`,
        macroLbl
      );

      // 4 Telemetry Gauges
      const rsi = Number(an.rsi ?? 50);
      document.getElementById("engRsiVal").textContent = rsi.toFixed(1);
      const rsiBar = document.getElementById("engRsiBar");
      if (rsiBar) {
        rsiBar.style.width = Math.max(2, Math.min(98, rsi)) + "%";
        rsiBar.className = "h-full rounded-full transition-all duration-500 " +
          (rsi >= 72 ? "bg-rose-400" : rsi <= 28 ? "bg-emerald-400" : "bg-sky-400");
      }

      const rawBb = an.bb_pos != null ? Number(an.bb_pos) : (an.bb_position != null ? Number(an.bb_position) * 100 : 50);
      const bbPct = Math.max(0, Math.min(100, rawBb));
      document.getElementById("engBbVal").textContent = `${bbPct.toFixed(0)}%`;
      const bbBar = document.getElementById("engBbBar");
      if (bbBar) bbBar.style.width = Math.max(2, Math.min(98, bbPct)) + "%";

      const mom3 = Number(an.chg_3m_pct ?? an.mom_3m ?? 0);
      const mom15 = Number(an.chg_15m_pct ?? an.mom_15m ?? 0);
      document.getElementById("engMomVal").textContent = `${mom3 >= 0 ? "+" : ""}${mom3.toFixed(2)}% / ${mom15 >= 0 ? "+" : ""}${mom15.toFixed(2)}%`;
      const momBar = document.getElementById("engMomBar");
      if (momBar) {
        const momScore = Math.max(5, Math.min(95, 50 + mom3 * 120));
        momBar.style.width = momScore.toFixed(0) + "%";
        momBar.className = "h-full rounded-full transition-all duration-500 " + (mom3 >= 0 ? "bg-emerald-400" : "bg-rose-400");
      }
      const spotPx = Number(an.price ?? an.spot ?? 0);
      const strikePx = Number(an.target_price ?? 0);
      const emaLbl = document.getElementById("engEmaLabel");
      if (emaLbl) {
        const emaRel = Number(an.ema5 || 0) >= Number(an.ema15 || 0) ? "EMA5 > EMA15 ↑" : "EMA5 < EMA15 ↓";
        const vwapRel = spotPx >= Number(an.vwap || 0) ? "Spot > VWAP" : "Spot < VWAP";
        emaLbl.textContent = `${emaRel} · ${vwapRel}`;
      }

      const volR = Number(an.vol_ratio ?? 1);
      document.getElementById("engVolVal").textContent = `${volR.toFixed(2)}×`;
      const volBar = document.getElementById("engVolBar");
      if (volBar) {
        volBar.style.width = Math.max(5, Math.min(100, (volR / 2.5) * 100)).toFixed(0) + "%";
        volBar.className = "h-full rounded-full transition-all duration-500 " + (volR >= 1.3 ? "bg-amber-400" : "bg-slate-400");
      }
      const distEl = document.getElementById("engDistStrike");
      if (distEl) {
        const dPct = an.dist_pct != null
          ? Number(an.dist_pct)
          : (spotPx > 0 && strikePx > 0 ? ((spotPx - strikePx) / strikePx) * 100 : 0);
        distEl.textContent = tr("Distancia al Strike: ", "Distance to Strike: ") + `${dPct >= 0 ? "+" : ""}${dPct.toFixed(3)}%`;
      }

      if (an.prob_models) {
        renderProbModelsD3(an.prob_models, mktYes);
      }
    }

    // ================= AI ENGINE & STRATEGY ADVISOR =================

    async function runAiPredict(force = false) {
      const btn = document.getElementById("btnAiPredict");
      btn.disabled = true;
      btn.textContent = tr("Analizando...", "Analyzing...");
      try {
        const r = await fetch("/api/ai/predict", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ force }),
        });
        const j = await r.json();
        if (j?.context?.prob_models) {
          renderProbModelsD3(j.context.prob_models, j.context.yes_ask);
        }
        if (!j || !j.ok) {
          const clean = sanitizeErrorText(j?.error || tr("Error consultando IA Gemini", "Gemini AI query failed"));
          showToast(clean, "err");
          document.getElementById("aiReasoningTxt").textContent = clean;
          return;
        }
        renderAiPrediction(j.prediction);
      } catch {
        showToast(tr("Error de conexión con Gemini", "Connection error with Gemini"), "err");
      } finally {
        btn.disabled = false;
        btn.textContent = tr("Analizar IA", "Analyze AI");
      }
    }

    function renderAiPrediction(p) {
      if (!p) return;
      const decEl = document.getElementById("aiDecisionBadge");
      const decMap = {
        yes: [tr("COMPRAR YES", "BUY YES"), "text-emerald-400"],
        no: [tr("COMPRAR NO", "BUY NO"), "text-rose-400"],
        wait: [tr("ESPERAR", "WAIT"), "text-amber-300"],
      };
      const [lbl, cls] = decMap[p.decision] || [tr("ESPERAR", "WAIT"), "text-slate-300"];
      decEl.textContent = lbl;
      decEl.className = "font-mono text-sm font-bold " + cls;
      document.getElementById("aiConfidenceTxt").textContent = `${tr("Confianza", "Confidence")} ${p.confidence}%`;
      document.getElementById("aiLatencyTxt").textContent = p.latency_ms ? `${p.latency_ms}ms · ${p.model || "gemini"}` : (p.model || "");
      document.getElementById("aiProbYes").textContent = `${(Number(p.fair_prob_yes || 0.5) * 100).toFixed(1)}%`;
      document.getElementById("aiEdgeYes").textContent = `${p.edge_yes_cents >= 0 ? "+" : ""}${Number(p.edge_yes_cents || 0).toFixed(1)}¢`;
      document.getElementById("aiEdgeNo").textContent = `${p.edge_no_cents >= 0 ? "+" : ""}${Number(p.edge_no_cents || 0).toFixed(1)}¢`;
      document.getElementById("aiTpSl").textContent = `+${p.recommended_tp_cents || "--"} / -${p.recommended_sl_cents || "--"}¢`;
      document.getElementById("aiReasoningTxt").textContent = p.reasoning || "";

      const rf = document.getElementById("aiRiskFlags");
      if (Array.isArray(p.risk_flags) && p.risk_flags.length) {
        rf.textContent = tr("Alertas de riesgo: ", "Risk flags: ") + p.risk_flags.join(" · ");
        rf.classList.remove("hidden");
      } else {
        rf.classList.add("hidden");
      }
    }

    async function runAiTrade() {
      const btn = document.getElementById("btnAiTrade");
      btn.disabled = true;
      btn.textContent = tr("Ejecutando...", "Executing...");
      try {
        const r = await fetch("/api/ai/trade", { method: "POST" });
        const j = await r.json();
        if (j.prediction) renderAiPrediction(j.prediction);
        if (j.ok && j.executed) {
          showToast(tr(`IA ejecutó ${j.filled}x ${j.side.toUpperCase()} @ ${j.price_cents}¢ (${j.kalshi_ms ?? j.latency_ms}ms)`, `AI executed ${j.filled}x ${j.side.toUpperCase()} @ ${j.price_cents}¢ (${j.kalshi_ms ?? j.latency_ms}ms)`), "ok");
          pollLive();
          pollCopilot();
        } else {
          showToast(j.error || tr("IA decidió no ejecutar orden en este momento.", "AI decided not to place a trade right now."), "info");
        }
      } catch {
        showToast(tr("Error ejecutando señal IA", "Error executing AI signal"), "err");
      } finally {
        btn.disabled = false;
        btn.textContent = tr("Ejecutar IA", "Execute AI");
      }
    }

    async function runStrategyAdvisor() {
      const btn = document.getElementById("btnAdvisorRun");
      btn.disabled = true;
      btn.textContent = tr("Evaluando régimen...", "Evaluating regime...");
      try {
        const r = await fetch("/api/ai/optimize-profile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backtest_rows: STATE.lastBacktestRows || undefined }),
        });
        const j = await r.json();
        if (!j.ok || !j.recommendation) {
          return showToast(j.error || tr("No se pudo obtener recomendación IA", "Could not fetch AI recommendation"), "err");
        }
        const rec = j.recommendation;
        // Tarea 8e: la recomendación se pinta desde la única fuente
        // (/api/ai/advisor-state) vía refreshAdvisorState(), que actualiza
        // también la línea del Cerebro IA con los mismos datos.
        document.getElementById("advisorApplyBtn").onclick = () => applyPresetNow(rec.recommended_preset);
        const tw = rec.suggested_tweaks || {};
        const twTxt = tw.min_edge_cents != null
          ? ` · ${tr("Sugerido", "Suggested")}: Edge ${tw.min_edge_cents}¢ · TP +${tw.tp_cents ?? 0}¢ / SL -${tw.sl_cents ?? 0}¢ · ${tw.maker_entry ? "Maker" : "IOC"}`
          : "";
        const applyTw = () => { const el = document.getElementById("advisorRegime"); if (el && twTxt) el.textContent += twTxt; };
        if (typeof refreshAdvisorState === "function") { refreshAdvisorState().then(applyTw); }
        else { applyTw(); }
        showToast(tr(`Gemini recomienda: ${rec.preset_label}`, `Gemini recommends: ${rec.preset_label}`), "ok");
      } catch {
        showToast(tr("Error consultando Asesor IA", "Error querying AI Advisor"), "err");
      } finally {
        btn.disabled = false;
        btn.textContent = tr("Recomendar Estrategia IA", "Recommend AI Strategy");
      }
    }

    function computeBaseOrderUsdEstimate(limitsObj) {
      const lim = limitsObj || STATE.live?.cfg_limits || {};
      const mode = lim.sizing_mode || document.getElementById("cfg_sizing_mode")?.value || "pct_balance";
      const pct = Number(lim.order_size_pct ?? document.getElementById("cfg_order_size_pct")?.value ?? 4);
      const fixedUsd = Number(lim.order_size_usd ?? document.getElementById("cfg_order_size_usd")?.value ?? 100);
      const maxUsd = Number(lim.max_order_usd ?? document.getElementById("cfg_max_order_usd")?.value ?? 5000);
      const baseCt = Number(lim.contracts_per_trade ?? document.getElementById("cfg_contracts_per_trade")?.value ?? 3);
      const liveBal = STATE.live?.balance != null ? Number(STATE.live.balance) : (STATE.copilot?.balance != null ? Number(STATE.copilot.balance) : null);
      const refBankroll = liveBal && liveBal > 0 ? liveBal : Math.max(fixedUsd * 10, 1000);

      let usd = 100;
      if (mode === "pct_balance") {
        usd = Math.min(maxUsd, refBankroll * (pct / 100));
      } else if (mode === "usd") {
        usd = Math.min(maxUsd, fixedUsd);
      } else {
        usd = Math.min(maxUsd, baseCt * 0.5);
      }
      return Math.max(0.5, usd);
    }

    function renderPresetsUsdSimulations(limitsObj) {
      const baseUsd = computeBaseOrderUsdEstimate(limitsObj);
      const lim = limitsObj || STATE.live?.cfg_limits || {};
      const guardMode = lim.liquidity_guard_mode || document.getElementById("cfg_liquidity_guard_mode")?.value || "maker_overflow";
      const fmtUsd = (v) => v >= 100 ? `$${Math.round(v).toLocaleString("en-US")}` : `$${v.toFixed(2)}`;

      document.querySelectorAll(".preset-card").forEach((card) => {
        const mult = Number(card.getAttribute("data-risk-mult") || 1);
        const tp = Number(card.getAttribute("data-tp") || 0);
        const sl = Number(card.getAttribute("data-sl") || 0);
        const isMaker = Number(card.getAttribute("data-maker") || 0) === 1;
        const minPx = Number(card.getAttribute("data-min-px") || 25);
        const maxPx = Number(card.getAttribute("data-max-px") || 75);
        const refEntryCents = Math.max(10, Math.min(95, Math.round((minPx + maxPx) / 2)));

        const ticketUsd = Math.max(0.5, baseUsd * mult);
        const estCt = Math.max(1, Math.round(ticketUsd / (refEntryCents / 100)));
        const actualTicket = (estCt * refEntryCents) / 100;

        const tpProfitUsd = tp > 0 ? (estCt * tp) / 100 : (estCt * (100 - refEntryCents)) / 100;
        const slLossUsd = sl > 0 ? (estCt * sl) / 100 : actualTicket;

        const tEl = card.querySelector(".sim-ticket");
        const tpslEl = card.querySelector(".sim-tpsl");
        const liqEl = card.querySelector(".sim-liq");
        if (tEl) tEl.textContent = `~${fmtUsd(actualTicket)} (${estCt.toLocaleString("en-US")} ct)`;
        if (tpslEl) {
          tpslEl.innerHTML = tp > 0
            ? `TP <strong class="text-emerald-300">+${fmtUsd(tpProfitUsd)}</strong> / SL <strong class="text-rose-300">-${fmtUsd(slLossUsd)}</strong>`
            : `${esc(tr("Cierre $1:", "Settle $1:"))} <strong class="text-emerald-300">+${fmtUsd(tpProfitUsd)}</strong>`;
        }
        if (liqEl) {
          liqEl.textContent = isMaker
            ? "Maker 1.75%"
            : guardMode === "off"
            ? tr("IOC Directo", "Direct IOC")
            : guardMode === "cap_to_book"
            ? tr("Recorte Libro", "Book Cap")
            : "IOC+Maker";
        }
      });
    }

    function highlightActiveCapitalTier(limitsObj) {
      const activeKey = STATE.activeCapitalTier || "custom";
      document.querySelectorAll(".capital-tier-card").forEach((el) => {
        const k = el.getAttribute("data-capital-tier");
        const isActive = k === activeKey;
        el.classList.toggle("border-emerald-400/70", isActive);
        el.classList.toggle("bg-emerald-500/[0.08]", isActive);
        el.classList.toggle("border-white/[0.09]", !isActive);
        el.classList.toggle("bg-[#090D16]", !isActive);
      });
      const lim = limitsObj || STATE.live?.cfg_limits;
      if (lim) {
        const mode = lim.sizing_mode || "pct_balance";
        const modeLabel =
          mode === "pct_balance"
            ? `${lim.order_size_pct ?? 4}% ${tr("Saldo + Kelly", "Bal + Kelly")}`
            : mode === "usd"
            ? `$${Number(lim.order_size_usd ?? 100).toLocaleString("en-US")} ${tr("USD fijo", "fixed USD")}`
            : `${Number(lim.contracts_per_trade ?? 3).toLocaleString("en-US")} ct`;
        const capTxt = `${tr("Máx", "Max")} $${Number(lim.max_order_usd ?? 5000).toLocaleString("en-US")}`;
        const guardTxt =
          lim.liquidity_guard_mode === "off"
            ? tr("Directo", "Direct")
            : lim.liquidity_guard_mode === "cap_to_book"
            ? tr("Recorte IOC", "IOC Cap")
            : "IOC+Maker";
        const summaryText = `${modeLabel} · ${capTxt} · ${guardTxt}`;
        const sumEl = document.getElementById("activeCapitalSummary");
        if (sumEl) sumEl.textContent = summaryText;
        const hdrPill = document.getElementById("hdrCapitalPill");
        if (hdrPill) hdrPill.textContent = `${modeLabel} · ${capTxt}`;
      }
      renderPresetsUsdSimulations(lim);
    }

    async function applyCapitalTierNow(tierKey) {
      try {
        const r = await fetch("/api/capital-tiers/apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tier_key: tierKey }),
        });
        const j = await r.json();
        if (!j.ok) return showToast(j.error || tr("Error aplicando escala de capital", "Error applying capital scale"), "err");
        STATE.activeCapitalTier = j.active_capital_tier || tierKey;
        syncFormFromConfig(j.config);
        highlightActiveCapitalTier(j.config);
        if (STATE.manualOrderUnit === "usd" && j.config?.order_size_usd) {
          setQty(Math.round(Number(j.config.order_size_usd)));
        }
        showToast(
          tr(`Escala "${j.label}" aplicada sin modificar tu estrategia.`, `Capital scale "${j.label}" applied without changing your strategy.`),
          "ok"
        );
        pollLive();
      } catch {
        showToast(tr("Error de red aplicando escala de capital", "Network error applying capital scale"), "err");
      }
    }

    function onSizingModeChange() {
      const m = document.getElementById("cfg_sizing_mode")?.value || "pct_balance";
      const pctEl = document.getElementById("cfg_order_size_pct");
      const usdEl = document.getElementById("cfg_order_size_usd");
      const ctEl = document.getElementById("cfg_contracts_per_trade");
      if (pctEl) pctEl.parentElement?.classList.toggle("opacity-50", m !== "pct_balance");
      if (usdEl) usdEl.parentElement?.classList.toggle("opacity-50", m !== "usd");
      if (ctEl) ctEl.parentElement?.classList.toggle("opacity-50", m !== "contracts");
      renderPresetsUsdSimulations();
    }

    function confirmRiskyProfile(label, kind) {
      const live = String(STATE.mode || STATE.cfgMode || "").toLowerCase() === "live";
      if (kind === "discarded") {
        return window.confirm(tr(`⚠️ "${label}" está DESCARTADO: su backtest no es rentable en LIVE.\n\n¿Aplicarlo de todos modos?`, `⚠️ "${label}" is DISCARDED: its backtest is not profitable in LIVE.\n\nApply anyway?`));
      }
      if (kind === "demo" && live) {
        return window.confirm(tr(`"${label}" es SOLO DEMO y tu cuenta está en LIVE (dinero real).\n\n¿Aplicarlo de todos modos?`, `"${label}" is DEMO-ONLY and your account is on LIVE (real money).\n\nApply anyway?`));
      }
      return true;
    }

    // Profile switcher, Auto-Profile selector, and real-time Top-Bar Profile HUD live in /public/app-pro.js.

    function updateAdminAdaptiveProfileUi() {
      const button = document.getElementById("btnAdminAdaptiveProfile");
      const status = document.getElementById("adminAdaptiveProfileStatus");
      if (!button) return;
      const enabled = Boolean(STATE.adminAdaptiveMode);
      button.setAttribute("aria-pressed", enabled ? "true" : "false");
      button.className =
        "px-4 py-2.5 rounded-lg border font-extrabold text-xs transition-colors cursor-pointer " +
        (enabled
          ? "bg-emerald-500/20 border-emerald-400/55 text-emerald-200"
          : "bg-amber-400 hover:bg-amber-300 border-amber-400 text-[#1a1102]");
      button.textContent = enabled
        ? tr("👑 Auto Admin: ACTIVADO", "👑 Admin Auto: ON")
        : tr("👑 Activar Auto Admin", "👑 Enable Admin Auto");
      if (status) {
        const worker = STATE.adminDemoWorker;
        if (!enabled) {
          status.textContent = tr(
            "Desactivado. El bot principal conserva su modo y sigue gestionando posiciones abiertas.",
            "Off. The main bot keeps its mode and continues managing open positions."
          );
        } else if (worker?.running) {
          const positions = Number(worker.open_positions || 0);
          const pnl = Number(worker.today_pnl_usd || 0).toFixed(2);
          status.textContent = tr(
            `LIVE mantiene su operativa normal. Worker Demo paralelo activo: ${positions} posición(es), PnL Demo hoy $${pnl}; solo prueba fuera de horarios especializados.`,
            `LIVE keeps its normal behavior. Parallel Demo worker active: ${positions} position(s), Demo PnL today $${pnl}; tests only outside specialized hours.`
          );
        } else {
          const reason = worker?.reason || tr("Worker Demo en espera.", "Demo worker is waiting.");
          status.textContent = tr(
            `LIVE mantiene su operativa normal. Worker Demo paralelo en espera: ${reason}`,
            `LIVE keeps its normal behavior. Parallel Demo worker waiting: ${reason}`
          );
        }
      }
    }

    async function toggleAdminAdaptiveProfile(button) {
      if (button) button.disabled = true;
      try {
        const r = await fetch("/api/admin/adaptive-profile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: !STATE.adminAdaptiveMode }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("No se pudo actualizar Auto Admin.", "Could not update Admin Auto."), "err");
          return;
        }
        STATE.adminAdaptiveMode = Boolean(j.enabled);
        STATE.adminDemoWorker = j.demo_worker || null;
        if (j.config) {
          STATE.autoSelectProfile = Number(j.config.auto_select_profile || 0) === 1;
          STATE.strategyMode = j.config.strategy_mode || STATE.strategyMode;
          STATE.probModel = j.config.prob_model || STATE.probModel;
          syncFormFromConfig(j.config);
          updateAutoProfileButtonsUi();
          highlightActivePresetCard();
          renderActiveProfileHud({
            active_preset_key: j.active_preset_key,
            admin_adaptive_mode: j.enabled ? 1 : 0,
            auto_select_profile: j.config.auto_select_profile,
            config: j.config,
            custom_preset_name: "",
          });
        } else {
          renderActiveProfileHud({ admin_adaptive_mode: j.enabled ? 1 : 0 });
        }
        updateAdminAdaptiveProfileUi();
        showToast(
          j.enabled
            ? tr(
                `👑 Auto Admin activado en ${String(j.mode || STATE.mode).toUpperCase()}: BTC/ETH · Cobro $1 (TP=0) / SL -18¢ · Ask 50–76¢ · Edge ≥7¢.`,
                `👑 Admin Auto enabled in ${String(j.mode || STATE.mode).toUpperCase()}: BTC/ETH · $1 Settle (TP=0) / SL -18¢ · Ask 50–76¢ · Edge ≥7¢.`
              )
            : tr("Auto Admin desactivado; la gestión de posiciones abiertas continúa.", "Admin Auto disabled; open-position management continues."),
          j.enabled ? "ok" : "info"
        );
        pollLive();
        pollCopilot(true);
      } catch {
        showToast(tr("Error de red actualizando Auto Admin.", "Network error updating Admin Auto."), "err");
      } finally {
        if (button) button.disabled = false;
        updateAdminAdaptiveProfileUi();
      }
    }

    function syncFormFromConfig(c) {
      const fields = [
        "series_ticker", "strategy_mode", "prob_model", "ml_model_enabled", "side", "rsi_overbought", "rsi_oversold",
        "min_edge_cents", "max_spread_cents", "min_price_cents",
        "max_price_cents", "min_minutes_left", "max_minutes_left", "tp_cents", "sl_cents",
        "manual_pos_sl_mode", "strike_shield_enabled", "auto_endgame_harvest", "endgame_size_mult",
        "scale_out_50_enabled", "trailing_equity_lock_enabled", "trailing_lock_activate_usd", "trailing_lock_keep_pct",
        "macro_news_pause_enabled",
        "contracts_per_trade", "use_kelly", "kelly_fraction", "min_atr_pct", "max_atr_pct",
        "max_trades_per_market", "max_daily_trades_per_series", "dynamic_trades_by_volatility",
        "reentry_cooldown_sec", "maker_entry", "maker_timeout_sec", "ioc_fallback_max_drift_cents",
        "poll_interval_sec", "max_daily_spend_usd", "max_daily_loss_usd", "max_daily_profit_usd",
        "ai_min_confidence", "trade_start_hour", "trade_end_hour", "auto_schedule_start", "auto_select_profile",
        "multi_series_scan", "max_total_open_positions",
        "sizing_mode", "order_size_pct", "order_size_usd", "max_order_usd",
        "liquidity_guard_mode", "max_book_impact_cents",
        "smart_maker_first_enabled", "btc_lead_lag_enabled", "theta_cliff_stop_enabled",
        "streak_accelerator_enabled", "runner_smart_harvest_enabled",
        "midround_gamma_shield_enabled", "midround_min_minutes", "midround_min_strike_atr", "copilot_endgame_only",
        "auto_scale_daily_locks", "pre_endgame_discount_enabled", "winner_endgame_addons_enabled",
        "elastic_tp_enabled", "endgame_maker_snipe_enabled",
        "parity_arb_enabled", "parity_arb_max_combined_cents", "parity_arb_allocation_pct", "overnight_guard_enabled",
        "sprint2_staged_exit_enabled", "sprint2_strict_price_floor_enabled", "sprint2_isolate_gemini_exits_enabled",
        "sprint2_silence_demo_503_in_live", "sprint2_markout_logging_enabled",
        "sprint2_phase_a_maker_enabled", "sprint2_phase_d_twap_enabled",
        "sprint2_calibrator_enabled", "sprint2_eth_stricter_filter_enabled",
        "use_calibrated_prob_live", "panic_fade_enabled", "panic_fade_shadow_enabled",
        "panic_threshold_cents", "panic_window_sec", "panic_min_time_remaining_sec", "cooldown_markets_after_loss",
        "shadow_ofi_vpin_enabled", "shadow_as_binary_maker_enabled",
        "shadow_vpin_toxic_threshold", "shadow_maker_queue_penetration_cents",
        "hold_to_settlement_shadow_enabled",
        "edge_min_maker_cents", "edge_min_taker_cents", "anti_slippage_min_edge_cents",
        "price_floor_maker_cents", "price_floor_taker_cents",
        "ntfy_topic", "telegram_chat_id",
      ];
      const hiddenMode = document.getElementById("cfg_mode_hidden");
      if (hiddenMode && c.mode) hiddenMode.value = String(c.mode);
      for (const f of fields) {
        const el = document.getElementById("cfg_" + f);
        if (el && c[f] !== undefined && c[f] !== null) el.value = String(c[f]);
      }
      const wkEl = document.getElementById("cfg_weekend_auto_schedule");
      if (wkEl && c.weekend_auto_schedule !== undefined) {
        wkEl.checked = Number(c.weekend_auto_schedule) === 1;
      }
      const bhEl = document.getElementById("cfg_blocked_hours_by_series");
      if (bhEl && c.blocked_hours_by_series !== undefined) {
        bhEl.value = typeof c.blocked_hours_by_series === "string"
          ? c.blocked_hours_by_series
          : JSON.stringify(c.blocked_hours_by_series || {});
      }
      const egElSync = document.getElementById("cfg_auto_endgame_harvest");
      if (egElSync) egElSync.value = "1";
      const copEl = document.getElementById("cfg_copilot_endgame_only");
      const stEl = document.getElementById("cfg_strategy_mode");
      if (copEl && stEl) {
        const isCopEnd = Number(c.copilot_endgame_only || 0) === 1 || c.strategy_mode === "copilot_endgame";
        copEl.value = isCopEnd ? "1" : "0";
        if (isCopEnd) stEl.value = "copilot_endgame";
      }
      if (c.scale_out_50_enabled !== undefined) {
        STATE.scaleOut50Enabled = Number(c.scale_out_50_enabled) !== 0;
        syncScaleOut50ButtonUi();
      }
      if (c.trailing_equity_lock_enabled !== undefined) {
        STATE.trailingLockEnabled = Number(c.trailing_equity_lock_enabled) !== 0;
      }
      if (c.macro_news_pause_enabled !== undefined) {
        STATE.macroNewsPauseEnabled = Number(c.macro_news_pause_enabled) !== 0;
      }
      if (c.trailing_lock_activate_usd !== undefined) {
        const inAct = document.getElementById("inTrailActivateUsd");
        if (inAct) inAct.value = String(Number(Number(c.trailing_lock_activate_usd).toFixed(2)));
      }
      if (c.trailing_lock_keep_pct !== undefined) {
        const inKeep = document.getElementById("inTrailKeepPct");
        if (inKeep) inKeep.value = String(Number(Number(c.trailing_lock_keep_pct).toFixed(1)));
      }
      if (Array.isArray(c.enabled_series) && c.enabled_series.length) {
        STATE.enabledSeries = c.enabled_series.slice();
        renderMultiSeriesPickers();
      }
      onSizingModeChange();
      updateSprint2BadgeCount(c);
      syncConfigVisualHints(c);
    }

    const SPRINT2_FLAG_KEYS = [
      "sprint2_staged_exit_enabled",
      "sprint2_strict_price_floor_enabled",
      "sprint2_isolate_gemini_exits_enabled",
      "sprint2_silence_demo_503_in_live",
      "sprint2_markout_logging_enabled",
      "sprint2_phase_a_maker_enabled",
      "sprint2_phase_d_twap_enabled",
      "sprint2_calibrator_enabled",
      "sprint2_eth_stricter_filter_enabled",
    ];

    function updateSprint2BadgeCount(cfgFallback) {
      const badge = document.getElementById("sprint2FlagsCountBadge");
      if (!badge) return;
      let onCount = 0;
      let total = SPRINT2_FLAG_KEYS.length;
      for (const k of SPRINT2_FLAG_KEYS) {
        const el = document.getElementById("cfg_" + k);
        const val = el ? Number(el.value) : (cfgFallback && cfgFallback[k] !== undefined ? Number(cfgFallback[k]) : 0);
        if (val === 1) onCount++;
      }
      const offCount = Math.max(0, total - onCount);
      badge.textContent = `${onCount} ON · ${offCount} OFF`;
      badge.className =
        offCount === 0
          ? "px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/50 text-emerald-200 font-mono text-[10px] font-bold"
          : "px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-mono text-[10px] font-bold";
    }

    function syncMidRoundMinMinutes(source) {
      const strat = document.getElementById("cfg_strategy_mode")?.value || "";
      if (strat === "endgame_safe") return;
      const minEl = document.getElementById("cfg_min_minutes_left");
      const midEl = document.getElementById("cfg_midround_min_minutes");
      if (!minEl || !midEl) return;
      if (source === "min" && document.activeElement !== midEl) {
        midEl.value = minEl.value;
      } else if (source === "midround" && document.activeElement !== minEl) {
        minEl.value = midEl.value;
      }
    }

    function syncConfigVisualHints(cfgOrLimits) {
      const src = cfgOrLimits || {};
      const mlVal =
        src.ml_model_enabled !== undefined
          ? Number(src.ml_model_enabled)
          : Number(document.getElementById("cfg_ml_model_enabled")?.value ?? 0);
      const mlBanner = document.getElementById("adminBannerMlStatus");
      if (mlBanner) {
        const isOn = mlVal === 1;
        mlBanner.textContent = isOn ? "ML local: ON (Activo)" : "ML local: OFF";
        mlBanner.className =
          "ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono text-[10px] font-bold " +
          (isOn
            ? "bg-emerald-500/20 border border-emerald-400/45 text-emerald-200"
            : "bg-white/[0.06] border border-white/15 text-slate-300");
      }

      const smTimeoutRaw =
        src.maker_timeout_sec !== undefined
          ? Number(src.maker_timeout_sec)
          : Number(document.getElementById("cfg_maker_timeout_sec")?.value ?? 2.5);
      const smTimeout = Number.isFinite(smTimeoutRaw) && smTimeoutRaw > 0 ? smTimeoutRaw : 2.5;
      const smLbl = document.getElementById("lblSmartMakerTimeout");
      if (smLbl) {
        smLbl.textContent = `1. Smart Maker ${Number(smTimeout.toFixed(1))}s`;
      }

      const globalEdge = Number(
        document.getElementById("cfg_min_edge_cents")?.value ?? src.min_edge_cents ?? 10
      );
      const makerEdge = Number(
        document.getElementById("cfg_edge_min_maker_cents")?.value ?? src.edge_min_maker_cents ?? 7
      );
      const takerEdge = Number(
        document.getElementById("cfg_edge_min_taker_cents")?.value ?? src.edge_min_taker_cents ?? 8
      );
      const slipEdge = Number(document.getElementById("cfg_anti_slippage_min_edge_cents")?.value ?? 5);
      const floorMaker = Number(document.getElementById("cfg_price_floor_maker_cents")?.value ?? 42);
      const floorTaker = Number(document.getElementById("cfg_price_floor_taker_cents")?.value ?? 50);
      const isPureMaker = Number(document.getElementById("cfg_maker_entry")?.value ?? src.maker_entry ?? 0) === 1;
      const effEdge = Math.max(
        Number.isFinite(globalEdge) ? globalEdge : 10,
        isPureMaker
          ? Number.isFinite(makerEdge) ? makerEdge : 7
          : Number.isFinite(takerEdge) ? takerEdge : 8
      );
      const edgeHint = document.getElementById("cfgEffectiveEdgeHint");
      if (edgeHint) {
        edgeHint.textContent = `Efectivo: ≥${effEdge}¢ (max Sec.3/Sec.1)`;
      }
      const sec1Badge = document.getElementById("cfgSec1EdgeFloorBadge");
      if (sec1Badge) {
        sec1Badge.textContent = `Edge M/T/Slip ${makerEdge}/${takerEdge}/${slipEdge}¢ (Efectivo ≥${effEdge}¢) · Piso ${floorMaker}/${floorTaker}¢`;
      }

      const spendHint = document.getElementById("cfgEffectiveDailySpendHint");
      if (spendHint) {
        const cfgSpend = Number(
          src.configured_max_daily_spend_usd ??
            document.getElementById("cfg_max_daily_spend_usd")?.value ??
            100
        );
        const effLocks = src.effective_daily_locks || null;
        const autoScaleOn =
          effLocks !== null
            ? Boolean(effLocks.auto_scaled)
            : Number(document.getElementById("cfg_auto_scale_daily_locks")?.value ?? src.auto_scale_daily_locks ?? 0) === 1;
        const effSpend =
          effLocks && Number.isFinite(Number(effLocks.max_daily_spend_usd))
            ? Number(effLocks.max_daily_spend_usd)
            : src.max_daily_spend_usd !== undefined && src.configured_max_daily_spend_usd !== undefined
            ? Number(src.max_daily_spend_usd)
            : cfgSpend;
        if (autoScaleOn && Number.isFinite(effSpend) && effSpend > 0 && Math.abs(effSpend - cfgSpend) >= 0.01) {
          spendHint.textContent = `Efectivo hoy: $${effSpend.toFixed(0)} (auto-escala · tope config: $${cfgSpend.toFixed(0)})`;
        } else if (autoScaleOn && Number.isFinite(cfgSpend)) {
          spendHint.textContent = `Efectivo hoy: $${effSpend.toFixed(0)} (auto-escala activo · config: $${cfgSpend.toFixed(0)})`;
        } else if (Number.isFinite(cfgSpend)) {
          spendHint.textContent = `Efectivo hoy: $${cfgSpend.toFixed(0)} (USD fijo)`;
        }
      }
    }
    if (typeof window !== "undefined") {
      window.addEventListener("DOMContentLoaded", () => {
        updateSprint2BadgeCount();
        syncConfigVisualHints();
      });
    }

    function onStrategyModeSelectChange() {
      const stEl = document.getElementById("cfg_strategy_mode");
      const copEl = document.getElementById("cfg_copilot_endgame_only");
      if (!stEl || !copEl) return;
      if (stEl.value === "copilot_endgame") {
        copEl.value = "1";
        const egEl = document.getElementById("cfg_auto_endgame_harvest");
        if (egEl) egEl.value = "1";
      } else if (copEl.value === "1") {
        copEl.value = "0";
      }
      if (typeof updateSlBoundsHint === "function") updateSlBoundsHint();
    }

    function onCopilotEndgameToggleChange() {
      const copEl = document.getElementById("cfg_copilot_endgame_only");
      const stEl = document.getElementById("cfg_strategy_mode");
      if (!copEl || !stEl) return;
      if (copEl.value === "1") {
        stEl.value = "copilot_endgame";
        const egEl = document.getElementById("cfg_auto_endgame_harvest");
        if (egEl) egEl.value = "1";
      } else if (stEl.value === "copilot_endgame") {
        stEl.value = "ai_quant_hybrid";
      }
    }

    async function applyAdminPersonalConfigNow(btn, variant = "autonomous") {
      const origTxt = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = tr("Aplicando...", "Applying...");
      }
      try {
        const r = await fetch("/api/admin/apply-personal-config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode_variant: variant }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("Solo el Admin puede activar config personal.", "Only Admin can activate config personal."), "err");
          return;
        }
        if (j.config) {
          STATE.series = j.config.series_ticker || "KXBTC15M";
          STATE.strategyMode = j.config.strategy_mode;
          STATE.probModel = j.config.prob_model;
          STATE.autoSelectProfile = Number(j.config.auto_select_profile || 0) === 1;
          syncFormFromConfig(j.config);
          updateAutoProfileButtonsUi();
          updateSeriesButtonsUi(STATE.series);
          highlightActivePresetCard();
          highlightActiveCapitalTier(j.config);
          if (STATE.manualOrderUnit === "usd") {
            setQty(25);
          }
          renderActiveProfileHud({
            active_preset_key: j.active_preset_key,
            quick_op_mode: j.mode_variant || variant,
            auto_select_profile: j.config.auto_select_profile,
            config: j.config,
            custom_preset_name: "",
          });
          const modLbl = document.getElementById("activeModelLabel");
          if (modLbl) modLbl.textContent = j.config.prob_model;
        }
        if (j.trailing_lock) renderTrailingLockUi(j.trailing_lock);
        if (j.streak_sizer) renderQuantBoostersUi(j.streak_sizer, STATE.live?.btc_lead, j.config);
        const isCop = j.mode_variant === "copilot_endgame" || variant === "copilot_endgame";
        showToast(
          isCop
            ? tr(
                "🛡️ 'config personal' [Opción B: Copiloto + Endgame 1:30] activado: 0 entradas Mid-Round autónomas; caza Endgame Élite 1:30 y protege tus compras manuales (TP Maker + Break-Even + Escudo Target).",
                "🛡️ 'config personal' [Option B: Copilot + Endgame 1:30] activated: 0 autonomous mid-round trades; hunts Elite 1:30 Endgame & protects manual trades."
              )
            : tr(
                "👑 'config personal' [Opción A: Autónomo Blindado] activado: 13 mercados Élite (+USD/JPY), inicio destrabado (>8.5m ≥0.10× ATR / ≤8.5m ≥0.35× ATR), 3.9% Kelly ($240 máx) y 3 Candados.",
                "👑 'config personal' [Option A: Shielded Autonomous] activated: 13 Elite markets (+USD/JPY), early unpinch (>8.5m ≥0.10× ATR / ≤8.5m ≥0.35× ATR), 3.9% Kelly ($240 cap) & 3 Locks."
              ),
          "ok"
        );
        pollLive();
        pollCopilot(true);
      } catch {
        showToast(tr("Error de red activando config personal", "Network error activating config personal"), "err");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = origTxt;
        }
      }
    }

    function collectConfigParamsFromForm() {
      const numVal = (id) => {
        const raw = document.getElementById(id)?.value;
        const specKey = id.startsWith("cfg_") ? id.slice(4) : id;
        const spec = CLIENT_CONFIG_NUMERIC_SPECS[specKey];
        const p = parseStrictNumberClient(raw, spec || { kind: "float", decimals: 4 });
        return p.ok ? p.value : Number(String(raw || "").replace(",", "."));
      };
      const strVal = (id) => String(document.getElementById(id)?.value || "");
      const blockedHoursRaw = strVal("cfg_blocked_hours_by_series").trim();
      let blockedHoursObj = {};
      if (blockedHoursRaw) {
        try {
          const parsed = JSON.parse(blockedHoursRaw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) blockedHoursObj = parsed;
        } catch {}
      }
      return {
        series_ticker: strVal("cfg_series_ticker"),
        enabled_series: STATE.enabledSeries.slice(),
        strategy_mode: strVal("cfg_strategy_mode"),
        prob_model: strVal("cfg_prob_model"),
        ml_model_enabled: numVal("cfg_ml_model_enabled"),
        side: strVal("cfg_side") === "yes" ? "yes" : "no",
        rsi_overbought: numVal("cfg_rsi_overbought"),
        rsi_oversold: numVal("cfg_rsi_oversold"),
        ai_min_confidence: numVal("cfg_ai_min_confidence"),
        poll_interval_sec: numVal("cfg_poll_interval_sec"),
        maker_entry: numVal("cfg_maker_entry"),
        maker_timeout_sec: numVal("cfg_maker_timeout_sec"),
        ioc_fallback_max_drift_cents: numVal("cfg_ioc_fallback_max_drift_cents"),
        reentry_cooldown_sec: numVal("cfg_reentry_cooldown_sec"),
        min_edge_cents: numVal("cfg_min_edge_cents"),
        max_spread_cents: numVal("cfg_max_spread_cents"),
        min_price_cents: numVal("cfg_min_price_cents"),
        max_price_cents: numVal("cfg_max_price_cents"),
        min_minutes_left: numVal("cfg_min_minutes_left"),
        max_minutes_left: numVal("cfg_max_minutes_left"),
        tp_cents: numVal("cfg_tp_cents"),
        sl_cents: numVal("cfg_sl_cents"),
        manual_pos_sl_mode: strVal("cfg_manual_pos_sl_mode") || "hold_settlement",
        strike_shield_enabled: numVal("cfg_strike_shield_enabled"),
        auto_endgame_harvest: numVal("cfg_auto_endgame_harvest"),
        endgame_size_mult: numVal("cfg_endgame_size_mult"),
        scale_out_50_enabled: numVal("cfg_scale_out_50_enabled"),
        trailing_equity_lock_enabled: numVal("cfg_trailing_equity_lock_enabled"),
        trailing_lock_activate_usd: numVal("cfg_trailing_lock_activate_usd"),
        trailing_lock_keep_pct: numVal("cfg_trailing_lock_keep_pct"),
        macro_news_pause_enabled: numVal("cfg_macro_news_pause_enabled"),
        blocked_hours_by_series: blockedHoursObj,
        weekend_auto_schedule: document.getElementById("cfg_weekend_auto_schedule")?.checked ? 1 : 0,
        contracts_per_trade: numVal("cfg_contracts_per_trade"),
        sizing_mode: strVal("cfg_sizing_mode"),
        order_size_pct: numVal("cfg_order_size_pct"),
        order_size_usd: numVal("cfg_order_size_usd"),
        max_order_usd: numVal("cfg_max_order_usd"),
        liquidity_guard_mode: strVal("cfg_liquidity_guard_mode"),
        max_book_impact_cents: numVal("cfg_max_book_impact_cents"),
        use_kelly: numVal("cfg_use_kelly"),
        kelly_fraction: numVal("cfg_kelly_fraction"),
        max_trades_per_market: numVal("cfg_max_trades_per_market"),
        max_daily_trades_per_series: numVal("cfg_max_daily_trades_per_series"),
        dynamic_trades_by_volatility: numVal("cfg_dynamic_trades_by_volatility"),
        max_daily_spend_usd: numVal("cfg_max_daily_spend_usd"),
        max_daily_loss_usd: numVal("cfg_max_daily_loss_usd"),
        max_daily_profit_usd: numVal("cfg_max_daily_profit_usd"),
        min_atr_pct: numVal("cfg_min_atr_pct"),
        max_atr_pct: numVal("cfg_max_atr_pct"),
        trade_start_hour: numVal("cfg_trade_start_hour"),
        trade_end_hour: numVal("cfg_trade_end_hour"),
        auto_schedule_start: numVal("cfg_auto_schedule_start"),
        auto_select_profile: numVal("cfg_auto_select_profile"),
        multi_series_scan: numVal("cfg_multi_series_scan"),
        max_total_open_positions: numVal("cfg_max_total_open_positions"),
        smart_maker_first_enabled: numVal("cfg_smart_maker_first_enabled"),
        btc_lead_lag_enabled: numVal("cfg_btc_lead_lag_enabled"),
        theta_cliff_stop_enabled: numVal("cfg_theta_cliff_stop_enabled"),
        streak_accelerator_enabled: numVal("cfg_streak_accelerator_enabled"),
        runner_smart_harvest_enabled: numVal("cfg_runner_smart_harvest_enabled"),
        midround_gamma_shield_enabled: numVal("cfg_midround_gamma_shield_enabled"),
        midround_min_minutes: numVal("cfg_midround_min_minutes"),
        midround_min_strike_atr: numVal("cfg_midround_min_strike_atr"),
        copilot_endgame_only: numVal("cfg_copilot_endgame_only"),
        auto_scale_daily_locks: numVal("cfg_auto_scale_daily_locks"),
        pre_endgame_discount_enabled: numVal("cfg_pre_endgame_discount_enabled"),
        winner_endgame_addons_enabled: numVal("cfg_winner_endgame_addons_enabled"),
        elastic_tp_enabled: numVal("cfg_elastic_tp_enabled"),
        endgame_maker_snipe_enabled: numVal("cfg_endgame_maker_snipe_enabled"),
        parity_arb_enabled: numVal("cfg_parity_arb_enabled"),
        parity_arb_max_combined_cents: numVal("cfg_parity_arb_max_combined_cents"),
        parity_arb_allocation_pct: numVal("cfg_parity_arb_allocation_pct"),
        overnight_guard_enabled: numVal("cfg_overnight_guard_enabled"),
        sprint2_staged_exit_enabled: numVal("cfg_sprint2_staged_exit_enabled"),
        sprint2_strict_price_floor_enabled: numVal("cfg_sprint2_strict_price_floor_enabled"),
        sprint2_isolate_gemini_exits_enabled: numVal("cfg_sprint2_isolate_gemini_exits_enabled"),
        sprint2_silence_demo_503_in_live: numVal("cfg_sprint2_silence_demo_503_in_live"),
        sprint2_markout_logging_enabled: numVal("cfg_sprint2_markout_logging_enabled"),
        sprint2_phase_a_maker_enabled: numVal("cfg_sprint2_phase_a_maker_enabled"),
        sprint2_phase_d_twap_enabled: numVal("cfg_sprint2_phase_d_twap_enabled"),
        sprint2_calibrator_enabled: numVal("cfg_sprint2_calibrator_enabled"),
        sprint2_eth_stricter_filter_enabled: numVal("cfg_sprint2_eth_stricter_filter_enabled"),
        use_calibrated_prob_live: numVal("cfg_use_calibrated_prob_live"),
        panic_fade_enabled: numVal("cfg_panic_fade_enabled"),
        panic_fade_shadow_enabled: numVal("cfg_panic_fade_shadow_enabled"),
        panic_threshold_cents: numVal("cfg_panic_threshold_cents"),
        panic_window_sec: numVal("cfg_panic_window_sec"),
        panic_min_time_remaining_sec: numVal("cfg_panic_min_time_remaining_sec"),
        cooldown_markets_after_loss: numVal("cfg_cooldown_markets_after_loss"),
        shadow_ofi_vpin_enabled: numVal("cfg_shadow_ofi_vpin_enabled"),
        shadow_as_binary_maker_enabled: numVal("cfg_shadow_as_binary_maker_enabled"),
        shadow_vpin_toxic_threshold: numVal("cfg_shadow_vpin_toxic_threshold"),
        shadow_maker_queue_penetration_cents: numVal("cfg_shadow_maker_queue_penetration_cents"),
        hold_to_settlement_shadow_enabled: numVal("cfg_hold_to_settlement_shadow_enabled"),
        edge_min_maker_cents: numVal("cfg_edge_min_maker_cents"),
        edge_min_taker_cents: numVal("cfg_edge_min_taker_cents"),
        anti_slippage_min_edge_cents: numVal("cfg_anti_slippage_min_edge_cents"),
        price_floor_maker_cents: numVal("cfg_price_floor_maker_cents"),
        price_floor_taker_cents: numVal("cfg_price_floor_taker_cents"),
        ntfy_topic: strVal("cfg_ntfy_topic").trim(),
        telegram_chat_id: strVal("cfg_telegram_chat_id").trim(),
      };
    }

    // ================= MULTI-MARKET 30-SERIES ENGINE, WS BADGE & 2FA TOTP =================

    function updateWsBadgeUi(wsConnected, liveObj) {
      STATE.wsConnected = Boolean(wsConnected);
      const badge = document.getElementById("hdrWsBadge");
      if (badge) {
        if (STATE.wsConnected) {
          badge.textContent = "WS LIVE";
          badge.className = "px-1.5 py-0.5 rounded font-mono text-[9px] font-bold border bg-emerald-500/20 border-emerald-400/45 text-emerald-300";
        } else {
          badge.textContent = "HTTP";
          badge.className = "px-1.5 py-0.5 rounded font-mono text-[9px] font-bold border bg-white/[0.04] border-white/10 text-slate-400";
        }
      }
      const degraded = document.getElementById("connDegradedBanner");
      if (degraded) {
        const running = Boolean(liveObj?.running ?? STATE.live?.running);
        const hasKeys = Boolean(liveObj?.has_api_keys ?? STATE.live?.has_api_keys);
        const showDegraded = running && hasKeys && !STATE.wsConnected;
        degraded.classList.toggle("hidden", !showDegraded);
      }
      if (typeof syncApisTabConnectionUi === "function") syncApisTabConnectionUi(liveObj);
    }

    function syncApisTabConnectionUi(liveObj) {
      const wsEl = document.getElementById("apisWsStatusBadge");
      if (wsEl) {
        if (STATE.wsConnected) {
          wsEl.textContent = "WS v2 · CONECTADO";
          wsEl.className = "px-2 py-0.5 rounded font-mono text-[10px] font-bold border bg-emerald-500/20 border-emerald-400/45 text-emerald-300";
        } else {
          wsEl.textContent = "REST / HTTP FALLBACK";
          wsEl.className = "px-2 py-0.5 rounded font-mono text-[10px] font-bold border bg-amber-500/15 border-amber-400/40 text-amber-200";
        }
      }
      const latEl = document.getElementById("apisRestLatencyTxt");
      const lat = liveObj?.ws_latency_ms ?? STATE.live?.ws_latency_ms;
      if (latEl) {
        latEl.textContent = Number.isFinite(Number(lat)) && Number(lat) > 0 ? `${Math.round(Number(lat))} ms` : "--";
      }
      const envEl = document.getElementById("apisActiveEnvBadge");
      const modeVal = String(STATE.mode || document.getElementById("cfg_mode")?.value || "demo").toUpperCase();
      if (envEl) {
        envEl.textContent = modeVal;
        envEl.className =
          "px-2 py-0.5 rounded font-mono text-[10px] font-bold border " +
          (modeVal === "LIVE"
            ? "bg-amber-500/20 border-amber-400/50 text-amber-200"
            : "bg-sky-500/20 border-sky-400/45 text-sky-200");
      }
      const hiddenMode = document.getElementById("cfg_mode_hidden");
      if (hiddenMode) hiddenMode.value = modeVal.toLowerCase();
    }

    function toggleMultiSeriesDrawer() {
      const dr = document.getElementById("cmdMultiSeriesDrawer");
      if (!dr) return;
      dr.classList.toggle("hidden");
      renderMultiSeriesPickers();
    }

    function renderMultiSeriesPickers() {
      const selectedSet = new Set(Array.isArray(STATE.enabledSeries) ? STATE.enabledSeries : []);
      const csvInput = document.getElementById("cfg_enabled_series_csv");
      if (csvInput) csvInput.value = Array.from(selectedSet).join(",");
      const cnt1 = document.getElementById("cmdSelectedSeriesCount");
      if (cnt1) cnt1.textContent = String(selectedSet.size);
      const cnt2 = document.getElementById("cfgSelectedSeriesCount");
      if (cnt2) cnt2.textContent = String(selectedSet.size);

      const groups = [
        { key: "crypto", es: "Cripto 24/7", en: "Crypto 24/7" },
        { key: "commodities", es: "Materias Primas", en: "Commodities" },
        { key: "indices", es: "Índices EE. UU.", en: "US Indices" },
        { key: "forex", es: "Forex / Divisas", en: "Forex" },
        { key: "rates", es: "Tasas EE. UU.", en: "US Yields" },
      ];

      const buildPillsHtml = (saveImmediately) => {
        return groups.map((g) => {
          const items = KALSHI_15M_CATALOG.filter((s) => s.category === g.key);
          if (!items.length) return "";
          const activeInCat = items.filter((s) => selectedSet.has(s.ticker)).length;
          const pills = items.map((s) => {
            const isOn = selectedSet.has(s.ticker);
            const cls = isOn
              ? "bg-sky-500/20 border-sky-400/60 text-sky-100 font-bold"
              : "bg-white/[0.03] hover:bg-white/[0.08] border-white/10 text-slate-400";
            return `<button type="button" onclick="toggleSingleEnabledSeries('${esc(s.ticker)}', ${saveImmediately})" class="px-2 py-1 rounded border font-mono text-[10px] transition-colors cursor-pointer ${cls}" title="${esc(s.label)} (${esc(s.ticker)})">
              ${isOn ? "✓ " : ""}${esc(s.shortLabel)}
            </button>`;
          }).join("");
          return `<div class="flex flex-wrap items-center gap-1.5">
            <span class="w-28 shrink-0 text-[10px] font-mono uppercase tracking-wider text-slate-400">${esc(tr(g.es, g.en))} <span class="text-sky-400">(${activeInCat}/${items.length})</span></span>
            <div class="flex flex-wrap items-center gap-1 flex-1">${pills}</div>
          </div>`;
        }).join("");
      };

      const cmdBox = document.getElementById("cmdMultiSeriesPills");
      if (cmdBox) cmdBox.innerHTML = buildPillsHtml(true);
      const cfgBox = document.getElementById("cfgMultiSeriesPills");
      if (cfgBox) cfgBox.innerHTML = buildPillsHtml(false);
    }

    async function toggleSingleEnabledSeries(seriesTicker, saveImmediately = true) {
      const set = new Set(Array.isArray(STATE.enabledSeries) ? STATE.enabledSeries : []);
      if (set.has(seriesTicker)) {
        if (set.size <= 1) {
          showToast(tr("Debes mantener al menos 1 mercado seleccionado.", "Keep at least 1 market selected."), "warn");
          return;
        }
        set.delete(seriesTicker);
      } else {
        set.add(seriesTicker);
      }
      STATE.enabledSeries = KALSHI_15M_CATALOG.map((s) => s.ticker).filter((tk) => set.has(tk));
      renderMultiSeriesPickers();
      updateMultiSeriesUi();
      if (saveImmediately) {
        await saveMultiSeriesSelection({ enabledSeries: STATE.enabledSeries, silentLog: true });
      }
    }

    async function applyMultiSeriesPreset(presetName, saveImmediately = true) {
      let next = [];
      if (presetName === "top8") {
        next = KALSHI_15M_CATALOG.filter((s) => s.defaultEnabled).map((s) => s.ticker);
      } else if (presetName === "crypto") {
        next = KALSHI_15M_CATALOG.filter((s) => s.category === "crypto").map((s) => s.ticker);
      } else if (presetName === "macro") {
        next = KALSHI_15M_CATALOG.filter((s) => s.category === "commodities" || s.category === "indices").map((s) => s.ticker);
      } else if (presetName === "fx_rates") {
        next = KALSHI_15M_CATALOG.filter((s) => s.category === "forex" || s.category === "rates").map((s) => s.ticker);
      } else if (presetName === "all") {
        next = KALSHI_15M_CATALOG.map((s) => s.ticker);
      } else {
        next = [STATE.series || "KXBTC15M"];
      }
      STATE.enabledSeries = next.length ? next : ["KXBTC15M"];
      renderMultiSeriesPickers();
      updateMultiSeriesUi();
      if (saveImmediately) {
        await saveMultiSeriesSelection({ enabled: presetName !== "primary" ? true : STATE.multiSeriesScan, enabledSeries: STATE.enabledSeries });
      } else {
        showToast(tr(`Seleccionados ${STATE.enabledSeries.length} mercados 15m (pulsa Guardar Configuración).`, `Selected ${STATE.enabledSeries.length} 15m markets (click Save Configuration).`), "info");
      }
    }

    function updateMultiSeriesUi() {
      const btn = document.getElementById("btnCmdMultiToggle");
      const maxP = STATE.maxTotalOpenPositions || 6;
      const selCount = Array.isArray(STATE.enabledSeries) ? STATE.enabledSeries.length : 1;
      if (btn) {
        btn.textContent = STATE.multiSeriesScan
          ? `Multi-15m: ON (${selCount})`
          : "Multi-15m: OFF";
        btn.className = "px-3 py-1 rounded-md border text-xs font-semibold transition-colors cursor-pointer " +
          (STATE.multiSeriesScan
            ? "bg-sky-500/20 border-sky-400/50 text-sky-200"
            : "bg-white/[0.04] hover:bg-white/[0.09] border-white/15 text-slate-300");
      }
      const maxInp = document.getElementById("cmdMaxSimultaneousInput");
      if (maxInp && document.activeElement !== maxInp) maxInp.value = String(maxP);
      const sel = document.getElementById("cfg_multi_series_scan");
      if (sel) sel.value = STATE.multiSeriesScan ? "1" : "0";
      const cfgMax = document.getElementById("cfg_max_total_open_positions");
      if (cfgMax && document.activeElement !== cfgMax) cfgMax.value = String(maxP);
      renderMultiSeriesPickers();
    }

    async function saveMultiSeriesSelection(opts = {}) {
      let maxPosVal = STATE.maxTotalOpenPositions;
      if (opts.maxPos !== undefined) {
        const maxInp = document.getElementById("cmdMaxSimultaneousInput");
        const mpParsed = parseStrictNumberClient(opts.maxPos, {
          kind: "int",
          min: 1,
          max: 30,
          es: "Máx posiciones simultáneas",
          en: "Max simultaneous positions",
        });
        if (!mpParsed.ok) {
          if (maxInp) markInputValidationError(maxInp);
          showToast(mpParsed.error, "err");
          return;
        }
        maxPosVal = mpParsed.value;
        if (maxInp) maxInp.value = mpParsed.normalizedStr;
      }
      const payload = {
        enabled: opts.enabled !== undefined ? Boolean(opts.enabled) : STATE.multiSeriesScan,
        enabled_series: opts.enabledSeries || STATE.enabledSeries,
        max_total_open_positions: maxPosVal,
        silent_log: Boolean(opts.silentLog),
      };
      try {
        const r = await fetch("/api/bot/multi-series", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("No se pudo actualizar Multi-Mercado 15m.", "Could not update 15m Multi-Market."), "err");
          return;
        }
        STATE.multiSeriesScan = Number(j.multi_series_scan || 0) === 1;
        if (Array.isArray(j.enabled_series)) STATE.enabledSeries = j.enabled_series;
        STATE.maxTotalOpenPositions = Number(j.max_total_open_positions || 6);
        updateMultiSeriesUi();
        if (!opts.silentLog) {
          showToast(
            STATE.multiSeriesScan
              ? tr(`Multi-Mercado 15m ACTIVO: ${STATE.enabledSeries.length} mercados seleccionados · máx ${STATE.maxTotalOpenPositions} posiciones simultáneas.`, `15m Multi-Market ENABLED: ${STATE.enabledSeries.length} markets selected · max ${STATE.maxTotalOpenPositions} simultaneous positions.`)
              : tr("Multi-Mercado 15m DESACTIVADO (operando solo serie principal).", "15m Multi-Market DISABLED (single primary market)."),
            STATE.multiSeriesScan ? "ok" : "info"
          );
        }
        pollLive();
      } catch {
        showToast(tr("Error de red actualizando Multi-Mercado.", "Network error updating Multi-Market."), "err");
      }
    }

    async function toggleMultiSeriesScan() {
      await saveMultiSeriesSelection({ enabled: !STATE.multiSeriesScan });
    }

    function formatSlMmSs(sec) {
      const s = Math.max(0, Math.trunc(Number(sec || 0)));
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m}:${String(r).padStart(2, "0")}`;
    }

    function renderSlPausedBar(pausedInput) {
      const bar = document.getElementById("slPausedSeriesBar");
      const list = Array.isArray(pausedInput)
        ? pausedInput
        : Array.isArray(pausedInput?.sl_paused_series)
        ? pausedInput.sl_paused_series
        : Array.isArray(pausedInput?.paused_series)
        ? pausedInput.paused_series
        : [];
      STATE.slPausedSeries = list;
      if (!bar) return;
      const isLiveTab =
        typeof isKalshiLiveView === "function"
          ? isKalshiLiveView(STATE.view)
          : STATE.view === "command" || STATE.view === "markets";
      const inLiveSection = typeof bar.closest === "function" ? Boolean(bar.closest("#view-command")) : true;
      if (!isLiveTab || !inLiveSection || !list.length) {
        bar.classList.add("hidden");
        bar.innerHTML = "";
        return;
      }
      const chips = list.map((p) => {
        const asset = p.asset || String(p.series || "").replace(/^KX|15M$/g, "");
        const remTxt = formatSlMmSs(p.remaining_s);
        return `<div class="inline-flex items-center gap-2 rounded-md bg-amber-500/15 border border-amber-500/35 px-2.5 py-1 font-mono text-[11px]">
          <span class="font-bold text-amber-200">${esc(asset)}</span>
          <span class="text-amber-300/90 tabular-nums">${esc(tr("2 SL · ", "2 SL · "))}${remTxt}</span>
          <button type="button" onclick="unpauseSlSeries('${esc(p.series)}', event)" class="px-2 py-0.5 rounded bg-amber-400 hover:bg-amber-300 text-[#0b0f19] font-bold text-[10px] cursor-pointer transition-colors">${esc(tr("Reactivar", "Resume"))}</button>
        </div>`;
      }).join("");
      const allBtn = list.length > 1
        ? `<button type="button" onclick="unpauseSlSeries('ALL', event)" class="px-2.5 py-1 rounded-md bg-white/[0.08] hover:bg-white/[0.14] border border-amber-400/35 text-amber-100 font-semibold text-[11px] cursor-pointer shrink-0">${esc(tr("Reactivar todos", "Resume all"))}</button>`
        : "";
      bar.innerHTML = `<div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-semibold text-amber-300">${esc(tr("Pausa individual por 2 Stop Loss (los demás mercados siguen operando):", "Individual 2-Stop-Loss pause (other markets keep trading):"))}</span>
          ${chips}
        </div>
        ${allBtn}
      </div>`;
      bar.classList.remove("hidden");
    }

    async function unpauseSlSeries(series, ev) {
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      try {
        const r = await fetch("/api/bot/unpause-series", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ series }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          showToast(j.error || tr("No se pudo reactivar el mercado.", "Could not resume market."), "err");
          return;
        }
        renderSlPausedBar(j.sl_paused_series || j.paused_series || []);
        const label = String(series).toUpperCase() === "ALL"
          ? tr("Todos los mercados pausados fueron reactivados.", "All paused markets have been resumed.")
          : tr(`Mercado ${series} reactivado inmediatamente.`, `Market ${series} resumed immediately.`);
        showToast(label, "ok");
        pollLive();
      } catch {
        showToast(tr("Error de red reactivando mercado.", "Network error resuming market."), "err");
      }
    }

    function renderMultiScan(rows) {
      const box = document.getElementById("multiScanCards");
      if (!box) return;
      if (!STATE.multiSeriesScan) {
        box.innerHTML = `<div class="col-span-full text-slate-500 text-[11px] font-sans py-1">${esc(tr("Activa Multi-15m: ON o pulsa 'Elegir Mercados' para operar simultáneamente cualquiera de los 30 mercados de 15m de Kalshi.", "Enable Multi-15m: ON or click 'Choose Markets' to trade any of Kalshi's 30 15m markets simultaneously."))}</div>`;
        return;
      }
      if (!Array.isArray(rows) || !rows.length) {
        box.innerHTML = `<div class="col-span-full text-sky-300/80 text-[11px] font-sans py-1">${esc(tr(`Escáner Multi-15m armado (${STATE.enabledSeries.length} mercados) — inicia el bot para ver telemetría simultánea en vivo...`, `Multi-15m scanner armed (${STATE.enabledSeries.length} markets) — start the bot for live simultaneous telemetry...`))}</div>`;
        return;
      }
      box.innerHTML = rows.map((item) => {
        const isClosed = item.status === "closed";
        const isSlPaused = Boolean(item.sl_paused && Number(item.sl_pause_remaining_s || 0) > 0);
        const slStreak = Number(item.sl_streak || 0);
        const dec = String(item.decision || "wait").toUpperCase();
        const edge = Number(item.best_edge_cents || 0);
        const tUsd = Number(item.target_usd || 0);
        const usdTxt = tUsd > 0 ? (tUsd >= 100 ? `~$${Math.round(tUsd).toLocaleString("en-US")}` : `~$${tUsd.toFixed(0)}`) : "";
        const asset = item.asset || String(item.series || "").replace("KX", "").replace("15M", "");
        const decCls = isSlPaused
          ? "text-amber-300"
          : isClosed
          ? "text-slate-500"
          : dec === "YES"
          ? "text-emerald-400"
          : dec === "NO"
          ? "text-rose-400"
          : "text-slate-400";
        const cardBorder = item.has_open_position
          ? "border-emerald-500/45 bg-emerald-500/[0.08]"
          : isSlPaused
          ? "border-amber-500/50 bg-amber-500/[0.08]"
          : isClosed
          ? "border-white/[0.04] bg-[#070B14] opacity-65"
          : (dec === "YES" || dec === "NO")
          ? "border-sky-500/45 bg-sky-500/[0.08]"
          : "border-white/[0.07] bg-[#0B1220]";
        const statusTxt = isSlPaused
          ? `${esc(tr("PAUSA SL", "SL PAUSE"))} ${formatSlMmSs(item.sl_pause_remaining_s)}`
          : isClosed
          ? esc(tr("CERRADO", "CLOSED"))
          : dec === "WAIT"
          ? esc(tr("ESPERA", "WAIT"))
          : esc(dec);
        return `<div onclick="switchSeries('${esc(item.series)}')" class="rounded-md border ${cardBorder} hover:border-sky-400/50 px-2.5 py-2 flex flex-col justify-between gap-1 cursor-pointer transition-colors" title="${esc(item.label || item.series)} — clic para abrir gráfica">
          <div class="flex items-center justify-between gap-1">
            <span class="font-bold text-white truncate">${esc(asset)}</span>
            <span class="font-bold text-[10px] tabular-nums ${decCls}">${statusTxt}</span>
          </div>
          ${isClosed
            ? `<div class="text-[10px] text-slate-500">${esc(tr("Fuera de horario bolsa", "Market closed"))}</div>`
            : `<div class="flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
                <span>${edge >= 0 ? "+" : ""}${edge.toFixed(1)}¢</span>
                <span>${usdTxt ? `<strong class="text-emerald-300">${usdTxt}</strong> · ` : ""}Spr ${item.spread_cents != null ? item.spread_cents + "¢" : "--"}</span>
              </div>`
          }
          <div class="flex items-center justify-between gap-1 text-[9px] text-slate-500">
            <span class="truncate">${item.has_open_position ? "● " + esc(tr("Posición abierta", "Open position")) : slStreak === 1 && !isSlPaused ? `<span class="text-amber-300/80">1/2 SL</span> · ${esc(item.ticker || item.series)}` : esc(item.ticker || item.series)}</span>
            ${isSlPaused ? `<button type="button" onclick="unpauseSlSeries('${esc(item.series)}', event)" class="shrink-0 px-1.5 py-0.5 rounded bg-amber-400 hover:bg-amber-300 text-[#0b0f19] font-bold text-[9px] cursor-pointer">${esc(tr("Reactivar", "Resume"))}</button>` : ""}
          </div>
        </div>`;
      }).join("");
    }

    function update2faUi(enabled) {
      STATE.totpEnabled = Boolean(enabled);
      const badge = document.getElementById("sec2faStatusBadge");
      if (badge) {
        badge.textContent = STATE.totpEnabled ? tr("2FA ACTIVO ✓", "2FA ACTIVE ✓") : tr("2FA INACTIVO", "2FA OFF");
        badge.className = "px-2.5 py-1 rounded-md font-mono text-[11px] font-bold border " +
          (STATE.totpEnabled
            ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
            : "bg-white/[0.04] border-white/15 text-slate-400");
      }
      document.getElementById("sec2faSetupControls")?.classList.toggle("hidden", STATE.totpEnabled);
      document.getElementById("sec2faDisableControls")?.classList.toggle("hidden", !STATE.totpEnabled);
      if (typeof onCfgModeSelectChange === "function") onCfgModeSelectChange();
    }

    async function setup2faNow() {
      try {
        const r = await fetch("/api/security/2fa/setup", { method: "POST" });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("Error generando clave 2FA.", "Error generating 2FA secret."), "err");
          return;
        }
        document.getElementById("sec2faSecretTxt").textContent = j.secret;
        const link = document.getElementById("sec2faOtpLink");
        if (link) link.href = j.otpauth_uri;
        document.getElementById("sec2faPendingBox")?.classList.remove("hidden");
        showToast(tr("Clave 2FA generada. Agrégala en tu app Authenticator e ingresa el código de 6 dígitos.", "2FA key generated. Add it to your Authenticator app and enter the 6-digit code."), "info");
      } catch {
        showToast(tr("Error de red configurando 2FA.", "Network error setting up 2FA."), "err");
      }
    }

    async function enable2faNow() {
      const code = String(document.getElementById("sec2faVerifyCode")?.value || "").trim();
      if (!/^\d{6}$/.test(code)) {
        showToast(tr("Ingresa el código numérico de 6 dígitos de tu app Authenticator.", "Enter the 6-digit numeric code from your Authenticator app."), "warn");
        return;
      }
      try {
        const r = await fetch("/api/security/2fa/enable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("Código 2FA inválido.", "Invalid 2FA code."), "err");
          return;
        }
        document.getElementById("sec2faPendingBox")?.classList.add("hidden");
        document.getElementById("sec2faVerifyCode").value = "";
        update2faUi(true);
        showToast(tr("Seguridad 2FA activada correctamente en tu cuenta.", "2FA security enabled on your account."), "ok");
      } catch {
        showToast(tr("Error de red activando 2FA.", "Network error enabling 2FA."), "err");
      }
    }

    async function disable2faNow() {
      const raw = String(document.getElementById("sec2faDisableInput")?.value || "").trim();
      if (!raw) {
        showToast(tr("Ingresa tu código 2FA actual o tu contraseña para desactivar 2FA.", "Enter your current 2FA code or password to disable 2FA."), "warn");
        return;
      }
      const payload = /^\d{6}$/.test(raw) ? { code: raw } : { password: raw };
      try {
        const r = await fetch("/api/security/2fa/disable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("No se pudo desactivar 2FA.", "Could not disable 2FA."), "err");
          return;
        }
        document.getElementById("sec2faDisableInput").value = "";
        update2faUi(false);
        showToast(tr("2FA desactivado.", "2FA disabled."), "info");
      } catch {
        showToast(tr("Error de red desactivando 2FA.", "Network error disabling 2FA."), "err");
      }
    }

    function loadPresetToForm(presetKey) {
      const p = PRESETS[presetKey];
      if (!p) return;
      // Preserve user's capital & daily risk fields when loading a strategy preset into Settings
      const { contracts_per_trade, max_daily_spend_usd, max_daily_loss_usd, max_daily_profit_usd, ...strategyOnly } = p;
      syncFormFromConfig(strategyOnly);
      switchView("config");
      showToast(tr(`Estrategia "${p.label}" cargada en Ajustes (tu capital se conservó). Pulsa Guardar para confirmar.`, `Strategy "${p.label}" loaded into Settings (your capital was preserved). Click Save to apply.`), "info");
    }

    // ================= CUSTOM NAMED PRESETS =================

    function renderCustomPresets() {
      const grid = document.getElementById("customPresetsGrid");
      if (!grid) return;
      const list = STATE.customPresets || [];
      if (!list.length) {
        grid.innerHTML = `<div class="col-span-full rounded-lg border border-dashed border-white/[0.1] bg-[#090D16]/60 px-4 py-5 text-center text-xs text-slate-400">
          ${esc(tr("Aún no tienes configuraciones personalizadas. Escribe un nombre arriba y pulsa '+ Guardar Actual' o guárdala desde Ajustes.", "You don't have saved custom configurations yet. Enter a name above and click '+ Save Current', or save directly from Settings."))}
        </div>`;
        return;
      }
      grid.innerHTML = list.map((p) => {
        const cfg = p.settings || p.params || {};
        const tpTxt = Number(cfg.tp_cents || 0) > 0 ? `+${cfg.tp_cents}¢` : "Hold";
        const slTxt = Number(cfg.sl_cents || 0) > 0 ? `-${cfg.sl_cents}¢` : "Off";
        const entryTxt = Number(cfg.maker_entry || 0) === 1 ? "Maker" : "IOC";
        const sMode = cfg.sizing_mode || "pct_balance";
        const sizeBadge =
          sMode === "pct_balance"
            ? `${cfg.order_size_pct ?? 4}% ($${Number(cfg.max_order_usd ?? 5000).toLocaleString("en-US")})`
            : sMode === "usd"
            ? `$${Number(cfg.order_size_usd ?? 100).toLocaleString("en-US")} USD`
            : `${Number(cfg.contracts_per_trade ?? 1).toLocaleString("en-US")} ct`;
        return `<div class="rounded-lg bg-[#090D16] border border-sky-500/25 p-3.5 flex flex-col justify-between gap-2.5">
          <div class="space-y-1.5">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <h4 class="text-xs font-bold text-white truncate">${esc(p.name)}</h4>
                <div class="font-mono text-[10px] text-sky-300 truncate">${esc(cfg.series_ticker || "")} · ${esc(cfg.strategy_mode || "")}</div>
              </div>
              <span class="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 font-mono text-[9px] text-sky-300 shrink-0">${esc(tr("PROPIO", "CUSTOM"))}</span>
            </div>
            ${p.description ? `<p class="text-[11px] text-slate-400 line-clamp-2">${esc(p.description)}</p>` : ""}
            <div class="grid grid-cols-3 gap-1.5 pt-1.5 border-t border-white/[0.06] font-mono text-[10px] text-slate-300 tabular-nums">
              <div><span class="text-slate-500 block text-[9px]">Edge/Spr</span>${cfg.min_edge_cents ?? "--"}¢/${cfg.max_spread_cents ?? "--"}¢</div>
              <div><span class="text-slate-500 block text-[9px]">TP / SL</span>${tpTxt}/${slTxt}</div>
              <div><span class="text-slate-500 block text-[9px]">${esc(tr("Escala USD", "USD Scale"))}</span><strong class="text-emerald-300">${esc(sizeBadge)}</strong> · ${entryTxt}</div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 pt-2 border-t border-white/[0.06]">
            <button type="button" onclick="applyCustomPreset('${esc(p.id)}')" class="flex-1 py-1.5 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 font-bold text-[11px] cursor-pointer">${esc(tr("Activar", "Activate"))}</button>
            <button type="button" onclick="loadCustomPresetToForm('${esc(p.id)}')" class="px-2.5 py-1.5 rounded-md bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 text-[11px] font-semibold cursor-pointer">${esc(tr("Editar", "Edit"))}</button>
            <button type="button" onclick="deleteCustomPresetById('${esc(p.id)}', this)" class="px-2 py-1.5 rounded-md bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[11px] font-semibold cursor-pointer" title="${esc(tr("Eliminar", "Delete"))}">✕</button>
          </div>
        </div>`;
      }).join("");
    }

    async function saveCustomPresetRequest(name, description, settings) {
      const cleanName = String(name || "").trim();
      if (cleanName.length < 2) {
        showToast(tr("Escribe un nombre de al menos 2 caracteres para tu configuración.", "Enter a name of at least 2 characters for your configuration."), "warn");
        return false;
      }
      try {
        const r = await fetch("/api/custom-presets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: cleanName, description: String(description || "").trim(), settings }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("Error guardando configuración personalizada", "Error saving custom preset"), "err");
          return false;
        }
        STATE.customPresets = j.presets || [];
        renderCustomPresets();
        showToast(tr(`Configuración "${cleanName}" guardada en tus perfiles.`, `Configuration "${cleanName}" saved to your profiles.`), "ok");
        return true;
      } catch {
        showToast(tr("Error de red guardando configuración", "Network error saving configuration"), "err");
        return false;
      }
    }

    async function saveCustomPresetFromQuick() {
      const nameEl = document.getElementById("quickPresetName");
      const descEl = document.getElementById("quickPresetDesc");
      const ok = await saveCustomPresetRequest(nameEl?.value, descEl?.value, undefined);
      if (ok) {
        if (nameEl) nameEl.value = "";
        if (descEl) descEl.value = "";
      }
    }

    async function saveCustomPresetFromConfig() {
      const check = validateAndNormalizeConfigForm();
      if (!check.ok) {
        showToast(check.error, "err");
        return;
      }
      const nameEl = document.getElementById("cfgSavePresetName");
      const descEl = document.getElementById("cfgSavePresetDesc");
      const settings = collectConfigParamsFromForm();
      const ok = await saveCustomPresetRequest(nameEl?.value, descEl?.value, settings);
      if (ok) {
        if (nameEl) nameEl.value = "";
        if (descEl) descEl.value = "";
      }
    }

    async function applyCustomPreset(id) {
      try {
        const r = await fetch(`/api/custom-presets/${encodeURIComponent(id)}/apply`, { method: "POST" });
        const j = await r.json();
        if (!j.ok) return showToast(j.error || tr("Error aplicando perfil personalizado", "Error applying custom profile"), "err");
        STATE.strategyMode = j.config.strategy_mode;
        STATE.probModel = j.config.prob_model;
        if (j.config.series_ticker) {
          const prevSeries = STATE.series;
          STATE.series = j.config.series_ticker;
          updateSeriesButtonsUi(STATE.series);
          if (prevSeries !== STATE.series) loadChart(STATE.chartLimit);
        }
        syncFormFromConfig(j.config);
        highlightActivePresetCard();
        renderActiveProfileHud({
          active_preset_key: j.active_preset_key,
          config: j.config,
          custom_preset_name: j.preset?.name || "",
        });
        document.getElementById("activeModelLabel").textContent = j.config.prob_model;
        showToast(tr(`Configuración "${j.preset?.name}" activada.`, `Configuration "${j.preset?.name}" activated.`), "ok");
        pollLive();
        pollCopilot();
      } catch {
        showToast(tr("Error de red aplicando perfil", "Network error applying profile"), "err");
      }
    }

    function loadCustomPresetToForm(id) {
      const p = (STATE.customPresets || []).find((x) => String(x.id) === String(id));
      if (!p) return;
      syncFormFromConfig(p.settings || p.params || {});
      const nameIn = document.getElementById("cfgSavePresetName");
      const descIn = document.getElementById("cfgSavePresetDesc");
      if (nameIn) nameIn.value = p.name || "";
      if (descIn) descIn.value = p.description || "";
      switchView("config");
      showToast(tr(`"${p.name}" cargado en Ajustes. Edita y pulsa Guardar o Guardar como Perfil.`, `"${p.name}" loaded in Settings. Edit and save or overwrite profile.`), "info");
    }

    async function deleteCustomPresetById(id, btn) {
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        btn.textContent = tr("¿Borrar?", "Sure?");
        btn.className = "px-2 py-1.5 rounded-md bg-rose-600 text-white text-[11px] font-bold cursor-pointer";
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = "✕";
            btn.className = "px-2 py-1.5 rounded-md bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[11px] font-semibold cursor-pointer";
          }
        }, 4000);
        return;
      }
      try {
        const r = await fetch(`/api/custom-presets/${encodeURIComponent(id)}`, { method: "DELETE" });
        const j = await r.json();
        if (j.ok) {
          STATE.customPresets = j.presets || [];
          renderCustomPresets();
          showToast(tr("Configuración eliminada.", "Configuration deleted."), "ok");
        } else {
          showToast(j.error || tr("No se pudo eliminar", "Could not delete"), "err");
        }
      } catch {
        showToast(tr("Error de red eliminando configuración", "Network error deleting configuration"), "err");
      }
    }

    // ================= CONFIG BACKUP / EXPORT / RESTORE (.JSON) =================

    let PENDING_CONFIG_IMPORT = null;

    function setConfigBackupStatus(msg, tone = "info") {
      const box = document.getElementById("cfgBackupStatus");
      if (!box) return;
      if (!msg) {
        box.classList.add("hidden");
        box.textContent = "";
        return;
      }
      box.classList.remove("hidden", "bg-emerald-500/15", "border-emerald-500/35", "text-emerald-200", "bg-rose-500/15", "border-rose-500/35", "text-rose-200", "bg-sky-500/15", "border-sky-500/35", "text-sky-200", "border");
      box.classList.add("border");
      if (tone === "ok") {
        box.classList.add("bg-emerald-500/15", "border-emerald-500/35", "text-emerald-200");
      } else if (tone === "err") {
        box.classList.add("bg-rose-500/15", "border-rose-500/35", "text-rose-200");
      } else {
        box.classList.add("bg-sky-500/15", "border-sky-500/35", "text-sky-200");
      }
      box.textContent = String(msg);
    }

    function triggerJsonBlobDownload(textContent, filename) {
      const blob = new Blob([textContent], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function applyImportedConfigResponseToUi(j) {
      if (!j || !j.config) return;
      STATE.strategyMode = j.config.strategy_mode;
      STATE.probModel = j.config.prob_model;
      if (Array.isArray(j.presets)) {
        STATE.customPresets = j.presets;
        renderCustomPresets();
      }
      if (j.config.series_ticker) {
        const prevSeries = STATE.series;
        STATE.series = j.config.series_ticker;
        updateSeriesButtonsUi(STATE.series);
        if (prevSeries !== STATE.series) loadChart(STATE.chartLimit);
      }
      syncFormFromConfig(j.config);
      highlightActivePresetCard();
      renderActiveProfileHud({
        active_preset_key: j.active_preset_key,
        config: j.config,
        custom_preset_name: j.source_label || "",
      });
      const activeModelEl = document.getElementById("activeModelLabel");
      if (activeModelEl) activeModelEl.textContent = j.config.prob_model;
      pollLive();
      pollCopilot();
    }

    async function exportConfigBackupFile() {
      const btn = document.getElementById("btnExportConfigJson");
      const includePresets = document.getElementById("cfgExportIncludePresets")?.checked !== false ? "1" : "0";
      if (btn) btn.disabled = true;
      try {
        const r = await fetch(`/api/config/export?download=0&include_presets=${includePresets}`, {
          method: "GET",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!r.ok) {
          const errJson = await r.json().catch(() => ({}));
          const msg = errJson.error || tr("No se pudo exportar la configuración.", "Could not export configuration.");
          setConfigBackupStatus(msg, "err");
          showToast(msg, "err");
          return;
        }
        const text = await r.text();
        const stamp = new Date().toISOString().slice(0, 10);
        const filename = `kalshi-config-backup-${stamp}.json`;
        triggerJsonBlobDownload(text, filename);
        const okMsg = tr(
          `Respaldo descargado: ${filename} (sin claves API ni modo DEMO/LIVE).`,
          `Backup downloaded: ${filename} (no API keys or DEMO/LIVE mode).`
        );
        setConfigBackupStatus(okMsg, "ok");
        showToast(okMsg, "ok");
      } catch {
        const msg = tr("Error de red exportando configuración.", "Network error exporting configuration.");
        setConfigBackupStatus(msg, "err");
        showToast(msg, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function downloadWinningConfigFile() {
      const btn = document.getElementById("btnDownloadWinningConfig");
      if (btn) btn.disabled = true;
      try {
        const r = await fetch("/api/config/winning-preset?download=0", {
          method: "GET",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        if (!r.ok) {
          const errJson = await r.json().catch(() => ({}));
          const msg = errJson.error || tr("No se pudo descargar la configuración ganadora.", "Could not download winning configuration.");
          setConfigBackupStatus(msg, "err");
          showToast(msg, "err");
          return;
        }
        const text = await r.text();
        const filename = "kalshi-config-ganadora-btc-eth-24x7.json";
        triggerJsonBlobDownload(text, filename);
        const okMsg = tr(
          `Archivo descargado: ${filename}. Puedes restaurarlo aquí cuando quieras.`,
          `File downloaded: ${filename}. You can restore it here anytime.`
        );
        setConfigBackupStatus(okMsg, "ok");
        showToast(okMsg, "ok");
      } catch {
        const msg = tr("Error de red descargando configuración ganadora.", "Network error downloading winning configuration.");
        setConfigBackupStatus(msg, "err");
        showToast(msg, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function applyWinningConfigNow() {
      const btn = document.getElementById("btnApplyWinningConfig");
      if (btn) btn.disabled = true;
      try {
        const rPreset = await fetch("/api/config/winning-preset?download=0", {
          method: "GET",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        });
        const payload = await rPreset.json();
        if (!rPreset.ok || !payload || typeof payload !== "object") {
          const msg = payload?.error || tr("No se pudo cargar la configuración ganadora.", "Could not load winning configuration.");
          setConfigBackupStatus(msg, "err");
          showToast(msg, "err");
          return;
        }
        const rImport = await fetch("/api/config/import", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "XMLHttpRequest",
          },
          body: JSON.stringify({ payload, restore_custom_presets: true }),
        });
        const j = await rImport.json();
        if (!rImport.ok || !j.ok) {
          const msg = j.error || tr("No se pudo aplicar la configuración ganadora.", "Could not apply winning configuration.");
          setConfigBackupStatus(msg, "err");
          showToast(msg, "err");
          return;
        }
        cancelConfigImportPreview();
        applyImportedConfigResponseToUi(j);
        const okMsg = tr(
          `Configuración Ganadora v4 BTC/ETH 24/7 activada (${j.restored_fields_count} parámetros aplicados · Cobro $1 (TP=0) / SL -18¢ · Ask 50–76¢ · Edge ≥7¢ · 1 trade/ronda).`,
          `Winning v4 BTC/ETH 24/7 Configuration applied (${j.restored_fields_count} parameters applied · $1 Settle (TP=0) / SL -18¢ · Ask 50–76¢ · Edge ≥7¢ · 1 trade/round).`
        );
        setConfigBackupStatus(okMsg, "ok");
        showToast(okMsg, "ok");
      } catch {
        const msg = tr("Error de red aplicando configuración ganadora.", "Network error applying winning configuration.");
        setConfigBackupStatus(msg, "err");
        showToast(msg, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function triggerConfigImportFilePicker() {
      const input = document.getElementById("cfgImportFileInput");
      if (!input) return;
      input.value = "";
      input.click();
    }

    function cancelConfigImportPreview() {
      PENDING_CONFIG_IMPORT = null;
      const box = document.getElementById("cfgImportPreviewBox");
      if (box) box.classList.add("hidden");
      const input = document.getElementById("cfgImportFileInput");
      if (input) input.value = "";
    }

    function handleConfigImportFileSelected(inputEl) {
      const file = inputEl?.files?.[0];
      if (!file) return;
      if (file.size > 120000) {
        const msg = tr("El archivo JSON supera el límite permitido de 120 KB.", "JSON file exceeds the 120 KB limit.");
        setConfigBackupStatus(msg, "err");
        showToast(msg, "err");
        cancelConfigImportPreview();
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const rawText = String(reader.result || "");
          const parsed = JSON.parse(rawText);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(tr("El archivo debe contener un objeto JSON válido.", "File must contain a valid JSON object."));
          }
          const cfgObj = parsed.config && typeof parsed.config === "object" && !Array.isArray(parsed.config)
            ? parsed.config
            : parsed;
          const seriesList = Array.isArray(cfgObj.enabled_series) && cfgObj.enabled_series.length
            ? cfgObj.enabled_series.join(", ")
            : (cfgObj.series_ticker || "--");
          const presetsCount = Array.isArray(parsed.custom_presets) ? parsed.custom_presets.length : 0;

          PENDING_CONFIG_IMPORT = { filename: file.name, payload: parsed };

          const nameEl = document.getElementById("cfgImportFileName");
          const labelEl = document.getElementById("cfgImportSourceLabel");
          const metricsEl = document.getElementById("cfgImportMetrics");
          const notesEl = document.getElementById("cfgImportNotes");
          const box = document.getElementById("cfgImportPreviewBox");

          if (nameEl) nameEl.textContent = String(file.name);
          if (labelEl) labelEl.textContent = parsed.label ? String(parsed.label) : (parsed.schema ? String(parsed.schema) : "JSON");
          if (metricsEl) {
            metricsEl.textContent =
              `${tr("Estrategia", "Strategy")}: ${cfgObj.strategy_mode ?? "--"} · ` +
              `${tr("Mercados", "Markets")}: ${seriesList} · ` +
              `TP/SL: +${cfgObj.tp_cents ?? "--"}¢ / -${cfgObj.sl_cents ?? "--"}¢ · ` +
              `Edge: ${cfgObj.min_edge_cents ?? "--"}¢ · ` +
              `${tr("Pérdida máx/día", "Max daily loss")}: $${cfgObj.max_daily_loss_usd ?? "--"}` +
              (presetsCount > 0 ? ` · +${presetsCount} ${tr("perfiles", "presets")}` : "");
          }
          if (notesEl) notesEl.textContent = parsed.notes ? String(parsed.notes) : "";
          if (box) box.classList.remove("hidden");
          setConfigBackupStatus("", "info");
        } catch (err) {
          const msg = tr("Archivo JSON inválido: ", "Invalid JSON file: ") + (err?.message || "");
          setConfigBackupStatus(msg, "err");
          showToast(msg, "err");
          cancelConfigImportPreview();
        }
      };
      reader.onerror = () => {
        const msg = tr("No se pudo leer el archivo seleccionado.", "Could not read selected file.");
        setConfigBackupStatus(msg, "err");
        showToast(msg, "err");
        cancelConfigImportPreview();
      };
      reader.readAsText(file, "utf-8");
    }

    async function confirmImportConfigBackup() {
      if (!PENDING_CONFIG_IMPORT || !PENDING_CONFIG_IMPORT.payload) return;
      const btn = document.getElementById("btnConfirmConfigImport");
      const restorePresets = document.getElementById("cfgImportIncludePresets")?.checked !== false;
      if (btn) btn.disabled = true;
      try {
        const r = await fetch("/api/config/import", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "XMLHttpRequest",
          },
          body: JSON.stringify({
            payload: PENDING_CONFIG_IMPORT.payload,
            restore_custom_presets: restorePresets,
          }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) {
          const msg = j.error || tr("Error restaurando configuración desde archivo.", "Error restoring configuration from file.");
          setConfigBackupStatus(msg, "err");
          showToast(msg, "err");
          return;
        }
        const fileName = PENDING_CONFIG_IMPORT.filename;
        cancelConfigImportPreview();
        applyImportedConfigResponseToUi(j);
        const okMsg = tr(
          `Configuración restaurada desde "${fileName}" (${j.restored_fields_count} parámetros${j.restored_presets_count ? `, ${j.restored_presets_count} perfiles` : ""}). Claves API y modo intactos.`,
          `Configuration restored from "${fileName}" (${j.restored_fields_count} parameters${j.restored_presets_count ? `, ${j.restored_presets_count} presets` : ""}). API keys & mode untouched.`
        );
        setConfigBackupStatus(okMsg, "ok");
        showToast(okMsg, "ok");
      } catch {
        const msg = tr("Error de red restaurando configuración.", "Network error restoring configuration.");
        setConfigBackupStatus(msg, "err");
        showToast(msg, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    // ================= BACKTEST =================

    async function runBacktestNow(scrollFromTop = false) {
      const btn = document.getElementById("btnRunBt");
      const topBtn = document.getElementById("btnTopRunBt");
      if (btn) { btn.disabled = true; btn.textContent = tr("Simulando...", "Simulating..."); }
      if (topBtn) { topBtn.disabled = true; topBtn.textContent = tr("Simulando...", "Simulating..."); }
      if (scrollFromTop) {
        document.getElementById("btMeta")?.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      const series = document.getElementById("btSeries").value;
      const hours = Number(document.getElementById("btHours").value || 168);
      const rawStake = String(document.getElementById("btContracts").value || "usd:-1");
      const checkStability = document.getElementById("btCheckStability")?.checked === true;
      let contracts = 1;
      let usd_per_trade = 0;
      if (rawStake.startsWith("usd:")) {
        usd_per_trade = Number(rawStake.slice(4));
        contracts = 0;
      } else if (rawStake.startsWith("ct:")) {
        contracts = Number(rawStake.slice(3)) || 1;
      } else {
        contracts = Number(rawStake) || 1;
      }

      try {
        const r = await fetch("/api/backtest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // El régimen del panel (app-profile-ranking.js) viaja en el body:
          // el ranking y el walk-forward nunca mezclan regímenes.
          body: JSON.stringify({ series_ticker: series, hours, contracts, usd_per_trade, check_stability: checkStability, regime: typeof getSelectedBacktestRegime === "function" ? getSelectedBacktestRegime() : "weekday" }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("Error en backtest", "Backtest failed"), "err");
          return;
        }
        // El pintado del ranking vive en app-profile-ranking.js (este bundle
        // tiene presupuesto <240KB): misma ventana congelada y mismo ranking.
        if (typeof renderProfileRankingResults === "function") {
          renderProfileRankingResults(j);
        } else {
          STATE.lastBacktestRows = (j.by_size ? j.by_size["$25"] : j).results || [];
        }
        showToast(tr("Backtest completado con velas reales.", "Backtest completed on real candles."), "ok");
      } catch {
        showToast(tr("Error ejecutando backtest", "Error running backtest"), "err");
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = tr("Correr Backtest", "Run Backtest"); }
        if (topBtn) { topBtn.disabled = false; topBtn.textContent = tr("Ejecutar Backtest 24h", "Run 24h Backtest"); }
      }
    }

    // ================= PRO TRADING CHART (candles + volume + EMA/VWAP + RSI pane + legend) =================
    let volSeries = null;
    let rsiChart = null;
    let rsiSeries = null;
    let chartSyncLock = false;
    const CHART_PREF_KEY = "kqp_chart_prefs_v1";
    function loadChartPrefs() {
      let p = {};
      try { p = JSON.parse(localStorage.getItem(CHART_PREF_KEY) || "{}") || {}; } catch {}
      return { ema5: p.ema5 !== false, ema15: p.ema15 !== false, vwap: p.vwap !== false, vol: p.vol !== false, rsi: p.rsi !== false };
    }

    function chartDecimals() { return Number(STATE.chartDecimals ?? 2); }
    function fmtChartPx(v) {
      if (v == null || !Number.isFinite(Number(v))) return "--";
      const d = chartDecimals();
      return Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
    }
    function fmtChartVol(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return "--";
      if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
      if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
      return n.toFixed(n < 10 ? 2 : 0);
    }

    function refreshChartToolbar() {
      if (!STATE.chartPrefs) STATE.chartPrefs = loadChartPrefs();
      document.querySelectorAll(".chart-ind-btn").forEach((b) => {
        const on = STATE.chartPrefs[b.dataset.ind] !== false;
        b.className = "chart-ind-btn px-2 py-1 rounded text-[11px] font-mono cursor-pointer border " +
          (on ? "text-sky-200 bg-sky-500/15 border-sky-500/35" : "text-slate-500 bg-white/[0.03] border-white/10 hover:text-slate-300");
        b.setAttribute("aria-pressed", on ? "true" : "false");
      });
    }

    const CHART_MODE_KEY = "kqp_chart_mode_v1";
    function loadSavedChartMode() {
      try {
        const v = localStorage.getItem(CHART_MODE_KEY);
        if (v === "live15m" || v === "candles") return v;
      } catch {}
      return "live15m";
    }

    function sanitizeTicks1s(rawTicks) {
      if (!Array.isArray(rawTicks)) return [];
      const sorted = rawTicks
        .map((pt) => ({ time: Math.floor(Number(pt?.time || 0)), value: Number(pt?.value) }))
        .filter((pt) => pt.time > 0 && Number.isFinite(pt.value) && pt.value > 0)
        .sort((a, b) => a.time - b.time);
      const out = [];
      for (const pt of sorted) {
        const prev = out[out.length - 1];
        if (prev && pt.time === prev.time) prev.value = pt.value;
        else out.push(pt);
      }
      return out.slice(-1080);
    }

    function sanitizeCandleRows(rawCandles) {
      if (!Array.isArray(rawCandles)) return [];
      const sorted = rawCandles
        .filter((c) => c && Number(c.time) > 0 && Number.isFinite(Number(c.open)) && Number.isFinite(Number(c.close)) && Number(c.close) > 0)
        .sort((a, b) => Number(a.time) - Number(b.time));
      const out = [];
      for (const c of sorted) {
        const t = Math.floor(Number(c.time));
        const open = Number(c.open), close = Number(c.close);
        const high = Number.isFinite(Number(c.high)) ? Math.max(Number(c.high), open, close) : Math.max(open, close);
        const low = Number.isFinite(Number(c.low)) ? Math.min(Number(c.low), open, close) : Math.min(open, close);
        const row = {
          time: t, open, high, low, close,
          volume: Number.isFinite(Number(c.volume)) ? Number(c.volume) : 0,
          ema5: Number.isFinite(Number(c.ema5)) ? Number(c.ema5) : close,
          ema15: Number.isFinite(Number(c.ema15)) ? Number(c.ema15) : close,
          vwap: Number.isFinite(Number(c.vwap)) ? Number(c.vwap) : close,
          rsi: Number.isFinite(Number(c.rsi)) ? Number(c.rsi) : 50,
        };
        const prev = out[out.length - 1];
        if (prev && prev.time === t) out[out.length - 1] = row;
        else out.push(row);
      }
      return out;
    }

    function stepLiveIndicators(st, price, dtSec) {
      const dt = Math.max(1, Math.min(60, Number(dtSec) || 1));
      const a5 = 1 - Math.exp(-dt / 150), a15 = 1 - Math.exp(-dt / 450), aV = 1 - Math.exp(-dt / 600), aR = 1 - Math.exp(-dt / 420);
      const delta = price - st.lastPrice;
      const avgGain = st.avgGain * (1 - aR) + (delta > 0 ? delta : 0) * aR;
      const avgLoss = st.avgLoss * (1 - aR) + (delta < 0 ? -delta : 0) * aR;
      const denom = avgGain + avgLoss;
      return {
        ema5: st.ema5 + a5 * (price - st.ema5),
        ema15: st.ema15 + a15 * (price - st.ema15),
        vwap: st.vwap + aV * (price - st.vwap),
        rsi: denom > 1e-12 ? Math.max(1, Math.min(99, (avgGain / denom) * 100)) : st.rsi,
        avgGain, avgLoss, lastPrice: price,
      };
    }

    function resolveKalshi15mBounds(kalshiRef, latestSec) {
      if (
        kalshiRef &&
        Number.isFinite(Number(kalshiRef.round_start_sec)) &&
        Number.isFinite(Number(kalshiRef.round_close_sec)) &&
        Number(kalshiRef.round_close_sec) > Number(kalshiRef.round_start_sec)
      ) {
        return {
          roundStartSec: Math.floor(Number(kalshiRef.round_start_sec)),
          roundCloseSec: Math.floor(Number(kalshiRef.round_close_sec)),
          authoritative: Boolean(kalshiRef.close_time_authoritative),
        };
      }
      const refSec = Math.floor(
        (kalshiRef && Number.isFinite(Number(kalshiRef.synced_now_ms)) ? Number(kalshiRef.synced_now_ms) / 1000 : 0) ||
        latestSec ||
        Date.now() / 1000
      );
      const roundStartSec = Math.floor(refSec / 900) * 900;
      return { roundStartSec, roundCloseSec: roundStartSec + 900, authoritative: false };
    }

    function formatLocalChartTime(unixSec, withSeconds = false) {
      const n = Number(unixSec);
      if (!Number.isFinite(n)) return "";
      const dt = new Date(n * 1000);
      try {
        return dt.toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
          ...(withSeconds ? { second: "2-digit" } : {}),
        });
      } catch {
        const hh = String(dt.getHours()).padStart(2, "0");
        const mm = String(dt.getMinutes()).padStart(2, "0");
        const ss = String(dt.getSeconds()).padStart(2, "0");
        return withSeconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`;
      }
    }

    function getChartFeedMeta(seriesArg, categoryArg, opts = {}) {
      const sUp = String(seriesArg || STATE.series || "KXBTC15M").trim().toUpperCase();
      const sInfo = (Array.isArray(KALSHI_15M_CATALOG) ? KALSHI_15M_CATALOG : []).find((x) => x.ticker === sUp) || {};
      const cat = String(categoryArg || STATE.chartCategory || sInfo.category || "crypto").toLowerCase();
      const asset = String(opts.asset || sInfo.shortLabel || sInfo.asset || "BTC");
      const calibrated = Boolean(opts.basisCalibrated ?? STATE.chartBasisCalibrated);
      const isBtc = sUp === "KXBTC15M";
      if (isBtc) {
        return {
          prefix: "BRTI",
          modeTag: "1s BRTI",
          wsLabel: (n) => tr(`BRTI WS (${n || 2}f) · 1s`, `BRTI WS (${n || 2}x) · 1s`),
          restLabel: tr("BRTI Vivo · REST", "BRTI Live · REST"),
        };
      }
      if (cat === "crypto") {
        return {
          prefix: `${asset} Spot`,
          modeTag: "1s Spot",
          wsLabel: (n) => tr(`${asset} WS (${n || 2}f) · 1s`, `${asset} WS (${n || 2}x) · 1s`),
          restLabel: tr(`${asset} Spot · REST`, `${asset} Spot · REST`),
        };
      }
      if (cat === "forex") {
        return {
          prefix: calibrated ? "FX Calib." : "FX Spot",
          modeTag: "1s FX",
          wsLabel: () => tr("FX Vivo · 1s", "FX Live · 1s"),
          restLabel: calibrated ? tr("FX Calib. Kalshi · REST", "FX Kalshi Calib. · REST") : tr("FX Vivo · REST", "FX Live · REST"),
        };
      }
      if (cat === "indices") {
        return {
          prefix: calibrated ? "Índice Calib." : "Índice",
          modeTag: "1s Índice",
          wsLabel: () => tr("Índice Vivo · 1s", "Index Live · 1s"),
          restLabel: calibrated ? tr("Índice Calib. Kalshi · REST", "Index Kalshi Calib. · REST") : tr("Índice Vivo · REST", "Index Live · REST"),
        };
      }
      if (cat === "rates") {
        return {
          prefix: calibrated ? "Yield Calib." : "Yield",
          modeTag: "1s Yield",
          wsLabel: () => tr("Yield Vivo · 1s", "Yield Live · 1s"),
          restLabel: calibrated ? tr("Yield Calib. Kalshi · REST", "Yield Kalshi Calib. · REST") : tr("Yield Vivo · REST", "Yield Live · REST"),
        };
      }
      return {
        prefix: calibrated ? "Spot Calib." : "Ref Spot",
        modeTag: calibrated ? "1s Spot Calib." : "1s Ref",
        wsLabel: () => tr("Spot Vivo · 1s", "Spot Live · 1s"),
        restLabel: calibrated ? tr("Spot Calib. Kalshi · REST", "Kalshi-Calib. Spot · REST") : tr("Ref Spot · REST", "Ref Spot · REST"),
      };
    }

    function createIndStateFromRow(row, fallbackPrice) {
      const px = Number(row?.close ?? fallbackPrice ?? 0);
      const rsi = Number.isFinite(Number(row?.rsi)) ? Math.max(1, Math.min(99, Number(row.rsi))) : 50;
      const scale = Math.max(px * 0.0004, 1e-6);
      const avgGain = (rsi / 100) * scale;
      const avgLoss = ((100 - rsi) / 100) * scale;
      return {
        ema5: Number.isFinite(Number(row?.ema5)) ? Number(row.ema5) : px,
        ema15: Number.isFinite(Number(row?.ema15)) ? Number(row.ema15) : px,
        vwap: Number.isFinite(Number(row?.vwap)) ? Number(row.vwap) : px,
        rsi,
        avgGain,
        avgLoss,
        lastPrice: px,
      };
    }

    function buildLive15mSeriesPayload(rawWsTicks, candles, kalshiRef = null) {
      const wsTicks = sanitizeTicks1s(rawWsTicks);
      const cArr = Array.isArray(candles) ? candles : [];
      if (!wsTicks.length && !cArr.length) {
        return { ticks: [], ema5: [], ema15: [], vwap: [], rsi: [], targetSegment: [], targetMarkers: [], indState: null, bounds: null, window: null, phaseMarkers: [], tickByTime: new Map() };
      }

      const lastWs = wsTicks[wsTicks.length - 1] || null;
      const lastC = cArr[cArr.length - 1] || null;
      const syncedNowSec =
        kalshiRef && Number.isFinite(Number(kalshiRef.synced_now_ms))
          ? Math.floor(Number(kalshiRef.synced_now_ms) / 1000)
          : Math.floor(Date.now() / 1000);
      const endSec = Math.max(
        lastWs ? lastWs.time : 0,
        lastC ? Math.min(syncedNowSec, lastC.time + 59) : 0,
        syncedNowSec
      );
      // Match Kalshi's 15M chart framing: display the full 15-minute window [endSec - 900, endSec]
      // while marking the exact active 15m round start (where the Target line begins) inside the window.
      const startSec = endSec - 900;
      const bounds = resolveKalshi15mBounds(kalshiRef, endSec);
      const twapStartSec = bounds.roundCloseSec - 60;

      const wsInWin = wsTicks.filter((pt) => pt.time >= startSec - 60 && pt.time <= endSec);
      const wsBySec = new Map();
      for (const pt of wsInWin) wsBySec.set(pt.time, pt.value);

      const cByBkt = new Map();
      for (const c of cArr) cByBkt.set(Math.floor(c.time / 60) * 60, c);

      // Smooth intra-minute OHLC path (interpolates open -> first extreme -> second extreme -> close)
      const sampleCandlePx = (c, secInMin) => {
        const s = Math.max(0, Math.min(59, secInMin));
        const up = c.close >= c.open;
        const p0 = c.open;
        const p1 = up ? c.low : c.high;
        const p2 = up ? c.high : c.low;
        const p3 = c.close;
        if (s <= 18) return p0 + (p1 - p0) * (s / 18);
        if (s <= 42) return p1 + (p2 - p1) * ((s - 18) / 24);
        return p2 + (p3 - p2) * ((s - 42) / 17);
      };

      let prevPx = null;
      for (const c of cArr) { if (c.time <= startSec) prevPx = c.close; else break; }
      if (prevPx == null) prevPx = cArr[0]?.open ?? wsInWin[0]?.value ?? null;
      let lastPx = prevPx;
      const firstWsSec = wsInWin.length ? wsInWin[0].time : endSec + 1;
      const loopStart = Math.max(startSec, Math.min(cArr.length ? cArr[0].time : firstWsSec, firstWsSec));
      const ticks = [];

      // Advance pointer over wsInWin so every second knows its surrounding live ticks (O(N))
      let wsPtr = 0;
      let cPtr = 0;
      for (let t = loopStart; t <= endSec; t++) {
        while (wsPtr < wsInWin.length && wsInWin[wsPtr].time < t) wsPtr++;
        while (cPtr + 1 < cArr.length && cArr[cPtr + 1].time <= t) cPtr++;
        const exactWs = wsBySec.get(t);
        const prevWs = wsPtr > 0 ? wsInWin[wsPtr - 1] : null;
        const nextWs = wsPtr < wsInWin.length ? wsInWin[wsPtr] : null;
        const b = Math.floor(t / 60) * 60;
        const cBkt = cByBkt.get(b) || null;

        let val = lastPx;
        if (exactWs !== undefined) {
          val = exactWs;
        } else if (prevWs && nextWs && nextWs.time - prevWs.time <= 15) {
          // Contiguous live stream (1s WS or 2s-5s REST): smooth linear interpolation between adjacent live ticks
          const frac = (t - prevWs.time) / Math.max(1, nextWs.time - prevWs.time);
          val = prevWs.value + (nextWs.value - prevWs.value) * frac;
        } else if (cBkt) {
          // Live tick gap > 15s (or pre-WS history): NEVER flat-hold — use 1m candle intra-minute detail!
          val = sampleCandlePx(cBkt, t - b);
        } else if (prevWs && nextWs && nextWs.time > prevWs.time) {
          // No 1m candle inside a live tick gap: linearly bridge instead of flatline + vertical cliff
          const frac = (t - prevWs.time) / (nextWs.time - prevWs.time);
          val = prevWs.value + (nextWs.value - prevWs.value) * frac;
        } else {
          // Smoothly bridge gaps between sparse 1m candles
          const curC = cArr[cPtr] || null;
          const nxtC = cPtr + 1 < cArr.length ? cArr[cPtr + 1] : null;
          if (curC && nxtC && t > curC.time + 59 && t < nxtC.time) {
            const frac = (t - (curC.time + 59)) / Math.max(1, nxtC.time - (curC.time + 59));
            val = curC.close + (nxtC.open - curC.close) * frac;
          } else if (prevWs && t > prevWs.time) {
            val = prevWs.value;
          }
        }
        if (Number.isFinite(val) && val > 0) {
          lastPx = val;
          ticks.push({ time: t, value: val });
        }
      }
      if (!ticks.length) {
        return { ticks: [], ema5: [], ema15: [], vwap: [], rsi: [], targetSegment: [], targetMarkers: [], indState: null, bounds, window: { startSec, endSec }, phaseMarkers: [], tickByTime: new Map() };
      }

      // Context overlays (EMA5, EMA15, VWAP, RSI): interpolate smoothly across 1m candles, then
      // dynamically step past the final 1m candle via stepLiveIndicators so indicators NEVER freeze flat!
      const d = chartDecimals(), rnd = (v) => Number(Number(v).toFixed(d));
      const ema5 = [], ema15 = [], vwap = [], rsi = [];
      const tickByTime = new Map();
      let cIdx = 0;
      const findContextPair = (t) => {
        while (cIdx + 1 < cArr.length && cArr[cIdx + 1].time <= t) cIdx++;
        const cur = cArr[cIdx] || null;
        const nxt = cIdx + 1 < cArr.length ? cArr[cIdx + 1] : null;
        return [cur, nxt];
      };
      const lerpField = (cur, nxt, t, key, fallback) => {
        const v0 = cur && Number.isFinite(Number(cur[key])) ? Number(cur[key]) : fallback;
        if (!cur || !nxt || !Number.isFinite(Number(nxt[key])) || nxt.time <= cur.time) return v0;
        const frac = Math.max(0, Math.min(1, (t - cur.time) / (nxt.time - cur.time)));
        return v0 + (Number(nxt[key]) - v0) * frac;
      };

      const lastCandleTime = cArr.length ? cArr[cArr.length - 1].time : -1;
      let indState = null;

      for (let i = 0; i < ticks.length; i++) {
        const pt = ticks[i];
        let e5, e15, vw, rs;
        if (lastCandleTime >= 0 && pt.time > lastCandleTime) {
          if (!indState) {
            indState = createIndStateFromRow(cArr[cArr.length - 1], pt.value);
          }
          indState = stepLiveIndicators(indState, pt.value, 1);
          e5 = indState.ema5;
          e15 = indState.ema15;
          vw = indState.vwap;
          rs = indState.rsi;
        } else {
          const [cur, nxt] = findContextPair(pt.time);
          e5 = lerpField(cur, nxt, pt.time, "ema5", pt.value);
          e15 = lerpField(cur, nxt, pt.time, "ema15", pt.value);
          vw = lerpField(cur, nxt, pt.time, "vwap", pt.value);
          rs = lerpField(cur, nxt, pt.time, "rsi", 50);
        }
        const e5R = rnd(e5), e15R = rnd(e15), vwR = rnd(vw), rsR = Number(Math.max(1, Math.min(99, rs)).toFixed(1));
        ema5.push({ time: pt.time, value: e5R });
        ema15.push({ time: pt.time, value: e15R });
        vwap.push({ time: pt.time, value: vwR });
        rsi.push({ time: pt.time, value: rsR });
        tickByTime.set(pt.time, { time: pt.time, value: pt.value, ema5: e5R, ema15: e15R, vwap: vwR, rsi: rsR });
      }
      if (!indState && ticks.length) {
        const lastIdx = ticks.length - 1;
        indState = createIndStateFromRow(
          { close: ticks[lastIdx].value, ema5: ema5[lastIdx].value, ema15: ema15[lastIdx].value, vwap: vwap[lastIdx].value, rsi: rsi[lastIdx].value },
          ticks[lastIdx].value
        );
      }

      // Kalshi-style horizontal Target segment on a contiguous 1s grid starting strictly at roundStartSec.
      // Attach the round-open Target marker onto targetSegmentSeries (NOT liveBaselineSeries!) so the dot + label
      // sit precisely ON the horizontal Target line rather than floating above the price curve.
      const targetPx =
        kalshiRef && Number.isFinite(Number(kalshiRef.target_price)) && Number(kalshiRef.target_price) > 0
          ? Number(kalshiRef.target_price)
          : STATE.chartStrike && STATE.chartStrike > 0
            ? Number(STATE.chartStrike)
            : null;
      const targetColor = kalshiRef?.chop_zone
        ? "#F59E0B"
        : kalshiRef?.leading_side === "no"
          ? "#F43F5E"
          : "#10B981";
      const targetSegment = [];
      const targetMarkers = [];
      if (targetPx && bounds.roundStartSec <= endSec) {
        const segStart = Math.max(ticks[0].time, bounds.roundStartSec);
        const segEnd = ticks[ticks.length - 1].time;
        if (segEnd >= segStart) {
          for (let t = segStart; t <= segEnd; t++) {
            targetSegment.push({ time: t, value: targetPx });
          }
          if (bounds.roundStartSec >= startSec && bounds.roundStartSec <= endSec) {
            targetMarkers.push({
              time: segStart,
              position: "aboveBar",
              color: targetColor,
              shape: "circle",
              text: `Target ${fmtChartPx(targetPx)}`,
            });
          }
        }
      }

      const phaseMarkers = [];
      if (twapStartSec >= startSec && twapStartSec <= endSec) {
        const twapPt = ticks.find((pt) => pt.time >= twapStartSec);
        if (twapPt) {
          phaseMarkers.push({
            time: twapPt.time,
            position: "aboveBar",
            color: "#F59E0B",
            shape: "square",
            text: "TWAP 60s",
          });
        }
      }

      return {
        ticks,
        ema5,
        ema15,
        vwap,
        rsi,
        targetSegment,
        targetMarkers,
        indState,
        bounds,
        window: { startSec: ticks[0].time, endSec: ticks[ticks.length - 1].time },
        phaseMarkers,
        tickByTime,
      };
    }

    function resetChartSeriesForSwitch() {
      if (strikeLine && candleSeries) { try { candleSeries.removePriceLine(strikeLine); } catch {} strikeLine = null; }
      if (liveStrikeLine && liveBaselineSeries) { try { liveBaselineSeries.removePriceLine(liveStrikeLine); } catch {} liveStrikeLine = null; }
      [candleSeries, liveBaselineSeries, STATE.targetSegmentSeries, volSeries, ema5Series, ema15Series, vwapSeries, rsiSeries].forEach((s) => { try { s?.setData([]); } catch {} });
      try { STATE.targetSegmentSeries?.setMarkers([]); } catch {}
      try { liveBaselineSeries?.setMarkers([]); } catch {}
      STATE.chartMarkers = []; STATE.liveIndState = null; STATE.liveIndPrevState = null;
      STATE.liveTickByTime = new Map(); STATE.liveRenderedLastSec = 0; STATE.liveRenderedLastPx = null;
      STATE.chartBasisCalibrated = false; STATE.chartBasisOffset = 0; STATE.chartCategory = null;
      STATE.kalshiRef = null; STATE.chartStrikeLineSig = ""; STATE.lastRolloverReloadTicker = "";
      STATE.live15mWindow = null; STATE.live15mBounds = null;
    }

    function applyChartModeVisibility() {
      const isLive15m = (STATE.chartMode || "live15m") === "live15m";
      if (!STATE.chartPrefs) STATE.chartPrefs = loadChartPrefs();
      const p = STATE.chartPrefs;
      if (liveBaselineSeries) liveBaselineSeries.applyOptions({ visible: isLive15m });
      if (STATE.targetSegmentSeries) STATE.targetSegmentSeries.applyOptions({ visible: isLive15m });
      if (candleSeries) candleSeries.applyOptions({ visible: !isLive15m });
      if (ema5Series) ema5Series.applyOptions({ visible: p.ema5 });
      if (ema15Series) ema15Series.applyOptions({ visible: p.ema15 });
      if (vwapSeries) vwapSeries.applyOptions({ visible: p.vwap });
      if (volSeries) volSeries.applyOptions({ visible: !isLive15m && p.vol });
      if (tvChart) {
        tvChart.applyOptions({
          rightPriceScale: {
            borderColor: "rgba(255,255,255,0.08)",
            scaleMargins: isLive15m ? { top: 0.14, bottom: 0.14 } : { top: 0.10, bottom: 0.18 },
          },
          timeScale: {
            borderColor: "rgba(255,255,255,0.08)",
            timeVisible: true,
            secondsVisible: false,
            rightOffset: isLive15m ? 25 : 8,
            minBarSpacing: isLive15m ? 0.2 : 2,
            tickMarkFormatter: (t) => formatLocalChartTime(t, false),
          },
        });
      }
      const rsiEl = document.getElementById("tvRsiContainer");
      if (rsiEl) rsiEl.style.display = p.rsi ? "" : "none";
      if (p.rsi && rsiChart && rsiEl && rsiEl.clientWidth > 0) {
        rsiChart.applyOptions({
          width: rsiEl.clientWidth,
          timeScale: {
            visible: false,
            borderVisible: false,
            rightOffset: isLive15m ? 25 : 8,
            minBarSpacing: isLive15m ? 0.2 : 2,
          },
        });
      }
      document.querySelectorAll(".chart-lim-btn").forEach((b) => {
        const lim = b.dataset.lim;
        const active = isLive15m ? lim === "live15m" : Number(lim) === Number(STATE.chartLimit || 120);
        if (lim === "live15m") {
          b.className = "chart-lim-btn px-2 py-1 rounded text-[11px] font-mono cursor-pointer border " +
            (active ? "text-emerald-300 bg-emerald-500/15 border-emerald-500/40 font-semibold" : "text-slate-400 hover:text-white bg-white/[0.04] border-transparent");
        } else {
          b.className = "chart-lim-btn px-2 py-1 rounded text-[11px] font-mono cursor-pointer border " +
            (active ? "text-sky-300 bg-sky-500/15 border-sky-500/35" : "text-slate-400 hover:text-white bg-white/[0.04] border-transparent");
        }
      });
    }

    function renderActiveChartSeries(shouldFit = false) {
      if (!tvChart || !candleSeries) return;
      const isLive15m = (STATE.chartMode || "live15m") === "live15m";
      const candles = sanitizeCandleRows(STATE.chartRows || []);

      if (isLive15m) {
        // Clear inactive 1m candle & volume series so 2-hour timestamps NEVER collide with the 15m 1s timeScale!
        try { candleSeries.setData([]); } catch {}
        try { candleSeries.setMarkers([]); } catch {}
        try { volSeries?.setData([]); } catch {}

        const liveData = buildLive15mSeriesPayload(STATE.liveTicks1s || [], candles, STATE.kalshiRef || null);
        STATE.liveIndState = liveData.indState || null;
        STATE.liveIndPrevState = null;
        STATE.liveTickByTime = liveData.tickByTime || new Map();
        STATE.live15mBounds = liveData.bounds || null;
        STATE.live15mWindow = liveData.window || null;
        STATE.liveRenderedLastSec = liveData.ticks.length ? liveData.ticks[liveData.ticks.length - 1].time : 0;
        STATE.liveRenderedLastPx = liveData.ticks.length ? liveData.ticks[liveData.ticks.length - 1].value : null;
        if (liveBaselineSeries && liveData.ticks.length) {
          const anchor = STATE.chartStrike && STATE.chartStrike > 0 ? STATE.chartStrike : liveData.ticks[0].value;
          const yesAbove = STATE.kalshiRef?.yes_is_above ?? STATE.copilot?.yes_is_above ?? true;
          try {
            liveBaselineSeries.applyOptions({
              baseValue: { type: "price", price: anchor },
              topLineColor: yesAbove ? "#10B981" : "#F43F5E",
              bottomLineColor: yesAbove ? "#F43F5E" : "#10B981",
            });
          } catch {}
          try { liveBaselineSeries.setData(liveData.ticks); } catch {}
          try {
            const w = liveData.window;
            const tradeMarkers = (Array.isArray(STATE.chartMarkers) ? STATE.chartMarkers : []).filter(
              (m) => !w || (m.time >= w.startSec && m.time <= w.endSec)
            );
            const merged = [...(liveData.phaseMarkers || []), ...tradeMarkers].sort((a, c) => a.time - c.time);
            liveBaselineSeries.setMarkers(merged);
          } catch {}
        }
        try { STATE.targetSegmentSeries?.setData(liveData.targetSegment || []); } catch {}
        try { STATE.targetSegmentSeries?.setMarkers(liveData.targetMarkers || []); } catch {}
        try { ema5Series?.setData(liveData.ema5); } catch {}
        try { ema15Series?.setData(liveData.ema15); } catch {}
        try { vwapSeries?.setData(liveData.vwap); } catch {}
        try { rsiSeries?.setData(liveData.rsi); } catch {}
      } else {
        // Clear inactive 1s live baseline series so 1s timestamps NEVER stretch or break 1m candles & EMA/VWAP lines!
        try { liveBaselineSeries?.setData([]); } catch {}
        try { liveBaselineSeries?.setMarkers([]); } catch {}
        try { STATE.targetSegmentSeries?.setData([]); } catch {}
        try { STATE.targetSegmentSeries?.setMarkers([]); } catch {}
        STATE.liveIndState = null;
        STATE.liveIndPrevState = null;
        STATE.liveTickByTime = new Map();
        STATE.live15mWindow = null;
        if (candles.length) {
          try { candleSeries.setData(candles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close }))); } catch {}
          try { volSeries?.setData(candles.map((c) => ({ time: c.time, value: c.volume, color: c.close >= c.open ? "rgba(16,185,129,0.32)" : "rgba(244,63,94,0.32)" }))); } catch {}
          try { ema5Series?.setData(candles.map((c) => ({ time: c.time, value: c.ema5 }))); } catch {}
          try { ema15Series?.setData(candles.map((c) => ({ time: c.time, value: c.ema15 }))); } catch {}
          try { vwapSeries?.setData(candles.map((c) => ({ time: c.time, value: c.vwap }))); } catch {}
          try { rsiSeries?.setData(candles.map((c) => ({ time: c.time, value: c.rsi }))); } catch {}
          try { candleSeries.setMarkers(Array.isArray(STATE.chartMarkers) ? STATE.chartMarkers : []); } catch {}
        }
      }

      applyChartModeVisibility();
      if (STATE.chartStrike && STATE.chartStrike > 0) {
        applyAuthoritativeStrike(STATE.chartStrike, { series: STATE.series, forceLine: true, kalshiRef: STATE.kalshiRef });
      }
      renderKalshiTruthHud(STATE.kalshiRef);
      if (shouldFit) fitChartView();
    }

    function setChartMode(modeOrLimit) {
      const feedMeta = getChartFeedMeta(STATE.series, STATE.chartCategory, { basisCalibrated: STATE.chartBasisCalibrated });
      if (modeOrLimit === "live15m") {
        STATE.chartMode = "live15m";
        try { localStorage.setItem(CHART_MODE_KEY, "live15m"); } catch {}
        const lbl = document.getElementById("chartAssetLabel");
        if (lbl && lbl.textContent) lbl.textContent = lbl.textContent.replace(/·\s*(1m|1s\s+[^·]+)\s*$/, `· ${feedMeta.modeTag}`);
        if ((STATE.liveTicks1s?.length || STATE.chartRows?.length) && tvChart) {
          renderActiveChartSeries(true);
        } else {
          loadChart(STATE.chartLimit || 120);
        }
        return;
      }
      const lim = Math.max(60, Math.min(240, Number(modeOrLimit) || 120));
      const limitChanged = STATE.chartLimit !== lim;
      STATE.chartMode = "candles";
      STATE.chartLimit = lim;
      try { localStorage.setItem(CHART_MODE_KEY, "candles"); } catch {}
      const lbl = document.getElementById("chartAssetLabel");
      if (lbl && lbl.textContent) lbl.textContent = lbl.textContent.replace(/·\s*(1m|1s\s+[^·]+)\s*$/, "· 1m");
      if (!limitChanged && STATE.chartRows?.length && tvChart) {
        renderActiveChartSeries(true);
      } else {
        loadChart(lim);
      }
    }

    function applyChartPrefs() {
      if (!STATE.chartPrefs) STATE.chartPrefs = loadChartPrefs();
      applyChartModeVisibility();
      refreshChartToolbar();
    }

    function toggleChartInd(key) {
      if (!STATE.chartPrefs) STATE.chartPrefs = loadChartPrefs();
      STATE.chartPrefs[key] = STATE.chartPrefs[key] === false;
      if (STATE.chartRows && STATE.chartRows.length) renderChartLegend(STATE.chartRows[STATE.chartRows.length - 1]);
      try { localStorage.setItem(CHART_PREF_KEY, JSON.stringify(STATE.chartPrefs)); } catch {}
      applyChartPrefs();
    }

    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      const p = document.getElementById("chartPanel");
      if (p && p.classList.contains("chart-fs-css")) toggleChartFullscreen();
    });

    function fitChartView() {
      if (!tvChart) return;
      const isLive15m = (STATE.chartMode || "live15m") === "live15m";
      if (isLive15m && STATE.live15mWindow && STATE.live15mWindow.endSec > STATE.live15mWindow.startSec) {
        try {
          tvChart.timeScale().setVisibleRange({
            from: STATE.live15mWindow.startSec,
            to: STATE.live15mWindow.endSec,
          });
        } catch {
          tvChart.timeScale().fitContent();
        }
      } else {
        tvChart.timeScale().fitContent();
      }
      tvChart.timeScale().scrollToRealTime();
      tvChart.priceScale("right").applyOptions({ autoScale: true });
    }

    function toggleChartFullscreen() {
      const panel = document.getElementById("chartPanel");
      if (!panel) return;
      if (document.fullscreenElement) { document.exitFullscreen?.(); return; }
      if (panel.classList.contains("chart-fs-css")) {
        panel.classList.remove("chart-fs-css");
        document.body.classList.remove("overflow-hidden");
        requestAnimationFrame(() => { resizeChartsToContainer(); fitChartView(); });
        return;
      }
      const useCssFallback = () => {
        panel.classList.add("chart-fs-css");
        document.body.classList.add("overflow-hidden");
        requestAnimationFrame(() => { resizeChartsToContainer(); fitChartView(); });
      };
      if (!panel.requestFullscreen) { useCssFallback(); return; }
      panel.requestFullscreen().catch(useCssFallback);
    }

    function resizeChartsToContainer() {
      if (!STATE.chartPrefs) STATE.chartPrefs = loadChartPrefs();
      const container = document.getElementById("tvChartContainer");
      if (!container || !tvChart) return;
      const fs = !!document.fullscreenElement || !!document.querySelector("#chartPanel.chart-fs-css");
      if (fs) {
        const rsiH = STATE.chartPrefs.rsi ? 110 : 0;
        container.style.height = Math.max(260, window.innerHeight - 190 - rsiH) + "px";
      } else {
        container.style.height = "";
      }
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0) tvChart.applyOptions({ width: w, height: h > 0 ? h : 340 });
      const rsiEl = document.getElementById("tvRsiContainer");
      if (rsiChart && rsiEl && rsiEl.clientWidth > 0) rsiChart.applyOptions({ width: rsiEl.clientWidth });
    }

    function renderKalshiTruthHud(ref) {
      const deltaEl = document.getElementById("chartTargetDelta");
      const phaseEl = document.getElementById("chartWindowPhase");
      if (!ref) return;

      if (deltaEl) {
        if (ref.signed_dist_usd != null && ref.signed_dist_pct != null) {
          const sign = ref.signed_dist_usd >= 0 ? "+" : "";
          const atrTxt =
            ref.signed_dist_atr != null
              ? ` (${ref.signed_dist_atr >= 0 ? "+" : ""}${Number(ref.signed_dist_atr).toFixed(2)}x ATR)`
              : "";
          deltaEl.textContent = `${sign}${fmtChartPx(ref.signed_dist_usd)} (${sign}${Number(ref.signed_dist_pct).toFixed(2)}%)${atrTxt}`;
          deltaEl.className = ref.chop_zone
            ? "text-amber-300"
            : ref.leading_side === "yes"
              ? "text-emerald-300"
              : ref.leading_side === "no"
                ? "text-rose-300"
                : "text-slate-300";
        } else {
          deltaEl.textContent = "--";
          deltaEl.className = "text-slate-400";
        }
      }

      if (phaseEl) {
        const labelMap = {
          EXPIRED: "EXPIRADA",
          ROLLOVER_LOCK: "ROLLOVER",
          OPEN_NOISE: "APERTURA",
          CORE_MID: "15M ACTIVA",
          PRE_SETTLEMENT: "PRE-CIERRE",
          TWAP_60S_LOCK: "TWAP 60S",
        };
        const lbl = labelMap[ref.window_phase] || ref.window_phase || "15M";
        const secs = Math.max(0, Math.ceil(Number(ref.secs_left || 0)));
        const chopTag = ref.chop_zone ? ` · CHOP (${ref.target_crossings_round || 0}x)` : "";
        phaseEl.textContent = `${lbl} · ${secs}s${chopTag}`;
        phaseEl.className =
          ref.chop_zone || ref.rollover_pending || ref.window_phase === "TWAP_60S_LOCK"
            ? "px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300 font-semibold"
            : "px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-semibold";
      }
    }

    function renderChartLegend(c, hoverTick = null) {
      if (!STATE.chartPrefs) STATE.chartPrefs = loadChartPrefs();
      const el = document.getElementById("chartLegend");
      if (!el || (!c && !hoverTick)) return;
      const p = STATE.chartPrefs;
      const feedMeta = getChartFeedMeta(STATE.series, STATE.chartCategory, { basisCalibrated: STATE.chartBasisCalibrated });

      // Exact 1-second hover readout in 15m Vivo mode
      if (hoverTick && STATE.chartHover && (STATE.chartMode || "live15m") === "live15m") {
        const strike = STATE.kalshiRef?.target_price ?? STATE.chartStrike;
        const yesAbove = STATE.kalshiRef?.yes_is_above ?? STATE.copilot?.yes_is_above ?? true;
        const rawDiff = strike ? hoverTick.value - strike : null;
        const signedDiff = rawDiff != null ? rawDiff * (yesAbove ? 1 : -1) : null;
        const dPct = strike && signedDiff != null ? (signedDiff / strike) * 100 : null;
        const dCls = signedDiff != null && signedDiff >= 0 ? "text-emerald-400" : "text-rose-400";
        el.innerHTML =
          `<span class="inline-block whitespace-nowrap text-slate-400 mr-2">${formatLocalChartTime(hoverTick.time, true)}</span>` +
          `<span class="inline-block whitespace-nowrap text-white font-semibold mr-2">${feedMeta.prefix} ${fmtChartPx(hoverTick.value)}</span>` +
          (strike ? `<span class="inline-block whitespace-nowrap mr-2"><span class="text-slate-500">vs</span> <span class="text-slate-200 font-semibold">Target ${fmtChartPx(strike)}</span></span>` : "") +
          (signedDiff != null ? `<span class="inline-block whitespace-nowrap ${dCls} mr-2">Δ ${signedDiff >= 0 ? "+" : ""}${fmtChartPx(signedDiff)} (${dPct >= 0 ? "+" : ""}${dPct.toFixed(2)}%)</span>` : "") +
          `<br>` +
          (p.ema5 ? `<span class="inline-block whitespace-nowrap text-sky-400 mr-2">EMA5 ${fmtChartPx(hoverTick.ema5)}</span>` : "") +
          (p.ema15 ? `<span class="inline-block whitespace-nowrap text-amber-400 mr-2">EMA15 ${fmtChartPx(hoverTick.ema15)}</span>` : "") +
          (p.vwap ? `<span class="inline-block whitespace-nowrap text-violet-400 mr-2">VWAP ${fmtChartPx(hoverTick.vwap)}</span>` : "") +
          (p.rsi ? `<span class="inline-block whitespace-nowrap text-purple-300">RSI ${Number(hoverTick.rsi || 50).toFixed(1)}</span>` : "");
        return;
      }

      const chg = Number(c.close) - Number(c.open);
      const pct = Number(c.open) ? (chg / Number(c.open)) * 100 : 0;
      const up = chg >= 0;
      const cls = up ? "text-emerald-400" : "text-rose-400";
      const ref = !STATE.chartHover ? STATE.kalshiRef : null;
      const strike = ref?.target_price ?? STATE.chartStrike;
      const liveRefPx = ref?.ref_price ?? Number(c.close);
      const dStrike = ref?.signed_dist_usd != null ? Number(ref.signed_dist_usd) : (strike ? liveRefPx - strike : null);
      const dCls = ref?.chop_zone ? "text-amber-300" : dStrike != null && dStrike >= 0 ? "text-emerald-400" : "text-rose-400";
      const liveInd = !STATE.chartHover && (STATE.chartMode || "live15m") === "live15m" ? STATE.liveIndState : null;
      const dispEma5 = liveInd ? liveInd.ema5 : c.ema5;
      const dispEma15 = liveInd ? liveInd.ema15 : c.ema15;
      const dispVwap = liveInd ? liveInd.vwap : c.vwap;
      const truthPrefix = ref
        ? `<span class="inline-block whitespace-nowrap text-emerald-300 font-semibold mr-2">${feedMeta.prefix} ${fmtChartPx(liveRefPx)}</span>` +
          (strike ? `<span class="inline-block whitespace-nowrap mr-2"><span class="text-slate-500">vs</span> <span class="text-white font-semibold">Target ${fmtChartPx(strike)}</span></span>` : "") +
          (dStrike != null ? `<span class="inline-block whitespace-nowrap ${dCls} mr-2">Δ ${dStrike >= 0 ? "+" : ""}${fmtChartPx(dStrike)}${ref.signed_dist_pct != null ? ` (${ref.signed_dist_pct >= 0 ? "+" : ""}${Number(ref.signed_dist_pct).toFixed(2)}%)` : ""}</span>` : "") +
          `<span class="inline-block whitespace-nowrap text-slate-400 mr-2">Vel30s ${Number(ref.vel_30s_pct || 0) >= 0 ? "+" : ""}${Number(ref.vel_30s_pct || 0).toFixed(3)}%</span>` +
          `<span class="inline-block whitespace-nowrap text-slate-400 mr-2">Cruces ${ref.target_crossings_round ?? 0}</span>` +
          `<span class="inline-block whitespace-nowrap text-slate-600 mr-2">|</span>`
        : "";
      el.innerHTML =
        truthPrefix +
        `<span class="inline-block whitespace-nowrap mr-2"><span class="text-slate-500">O</span> <span class="${cls}">${fmtChartPx(c.open)}</span></span>` +
        `<span class="inline-block whitespace-nowrap mr-2"><span class="text-slate-500">H</span> <span class="${cls}">${fmtChartPx(c.high)}</span></span>` +
        `<span class="inline-block whitespace-nowrap mr-2"><span class="text-slate-500">L</span> <span class="${cls}">${fmtChartPx(c.low)}</span></span>` +
        `<span class="inline-block whitespace-nowrap mr-2"><span class="text-slate-500">C</span> <span class="${cls}">${fmtChartPx(c.close)}</span></span>` +
        `<span class="inline-block whitespace-nowrap ${cls} mr-2">${up ? "+" : ""}${pct.toFixed(2)}%</span>` +
        (p.vol ? `<span class="inline-block whitespace-nowrap"><span class="text-slate-500">Vol</span> <span class="text-slate-300">${fmtChartVol(c.volume)}</span></span>` : "") +
        `<br>` +
        (p.ema5 ? `<span class="inline-block whitespace-nowrap text-sky-400 mr-2">EMA5 ${fmtChartPx(dispEma5)}</span>` : "") +
        (p.ema15 ? `<span class="inline-block whitespace-nowrap text-amber-400 mr-2">EMA15 ${fmtChartPx(dispEma15)}</span>` : "") +
        (p.vwap ? `<span class="inline-block whitespace-nowrap text-violet-400 mr-2">VWAP ${fmtChartPx(dispVwap)}</span>` : "") +
        (dStrike != null && !ref ? `<span class="inline-block whitespace-nowrap ${dCls}">Δ Target ${dStrike >= 0 ? "+" : ""}${fmtChartPx(dStrike)}</span>` : "");
    }

    function initTvChart() {
      const container = document.getElementById("tvChartContainer");
      if (!container || typeof LightweightCharts === "undefined") return;
      const crossLine = { color: "rgba(148,163,184,0.45)", width: 1, style: 3, labelBackgroundColor: "#1E293B" };
      const baseLayout = {
        background: { type: "solid", color: "#0B101C" },
        textColor: "#94A3B8",
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11,
      };
      const baseGrid = { vertLines: { color: "rgba(255,255,255,0.035)" }, horzLines: { color: "rgba(255,255,255,0.045)" } };
      tvChart = LightweightCharts.createChart(container, {
        width: container.clientWidth,
        height: container.clientHeight || 340,
        layout: baseLayout,
        grid: baseGrid,
        localization: {
          timeFormatter: (t) => formatLocalChartTime(t, true),
        },
        crosshair: { mode: 0, vertLine: crossLine, horzLine: crossLine },
        rightPriceScale: { borderColor: "rgba(255,255,255,0.08)", scaleMargins: { top: 0.14, bottom: 0.14 } },
        timeScale: {
          borderColor: "rgba(255,255,255,0.08)",
          timeVisible: true,
          secondsVisible: false,
          rightOffset: 25,
          barSpacing: 7,
          minBarSpacing: 0.2,
          tickMarkFormatter: (t) => formatLocalChartTime(t, false),
        },
        handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      });

      candleSeries = tvChart.addCandlestickSeries({
        upColor: "#10B981", downColor: "#F43F5E",
        borderUpColor: "#10B981", borderDownColor: "#F43F5E",
        wickUpColor: "#10B981", wickDownColor: "#F43F5E",
        lastValueVisible: true, priceLineVisible: true, priceLineStyle: 2, priceLineWidth: 1,
      });
      liveBaselineSeries = tvChart.addBaselineSeries({
        baseValue: { type: "price", price: 0 },
        topLineColor: "#10B981",
        topFillColor1: "rgba(16, 185, 129, 0.24)",
        topFillColor2: "rgba(16, 185, 129, 0.02)",
        bottomLineColor: "#F43F5E",
        bottomFillColor1: "rgba(244, 63, 94, 0.02)",
        bottomFillColor2: "rgba(244, 63, 94, 0.24)",
        lineWidth: 2,
        lastValueVisible: true,
        priceLineVisible: true,
        priceLineStyle: 2,
        priceLineWidth: 1,
        crosshairMarkerRadius: 4,
      });
      STATE.targetSegmentSeries = tvChart.addLineSeries({
        color: "#10B981",
        lineWidth: 2,
        lineStyle: 0,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
      volSeries = tvChart.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "vol", lastValueVisible: false, priceLineVisible: false });
      tvChart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
      ema5Series = tvChart.addLineSeries({ color: "#38BDF8", lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      ema15Series = tvChart.addLineSeries({ color: "#F59E0B", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      vwapSeries = tvChart.addLineSeries({ color: "#C4B5FD", lineWidth: 1.5, lineStyle: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });

      const rsiEl = document.getElementById("tvRsiContainer");
      if (rsiEl) {
        rsiChart = LightweightCharts.createChart(rsiEl, {
          width: rsiEl.clientWidth,
          height: 96,
          layout: baseLayout,
          grid: baseGrid,
          crosshair: { mode: 0, vertLine: crossLine, horzLine: crossLine },
          rightPriceScale: { borderColor: "rgba(255,255,255,0.08)", scaleMargins: { top: 0.14, bottom: 0.14 } },
          timeScale: { visible: false, borderVisible: false, rightOffset: 25, barSpacing: 7, minBarSpacing: 0.2 },
          handleScale: false,
          handleScroll: false,
        });
        rsiSeries = rsiChart.addLineSeries({ color: "#C084FC", lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true, autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }) });
        [[70, "#F43F5E"], [50, "rgba(148,163,184,0.45)"], [30, "#10B981"]].forEach(([price, color]) => {
          rsiSeries.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: price !== 50, title: "" });
        });
        tvChart.timeScale().subscribeVisibleLogicalRangeChange((r) => {
          if (!r || chartSyncLock) return;
          chartSyncLock = true;
          try { rsiChart.timeScale().setVisibleLogicalRange(r); } catch {}
          chartSyncLock = false;
        });
      }

      tvChart.subscribeCrosshairMove((param) => {
        const rows = STATE.chartRows;
        if (!rows || !rows.length) return;
        const hasHover = !!(param && param.time != null);
        STATE.chartHover = hasHover;
        if (!hasHover) {
          renderChartLegend(rows[rows.length - 1], null);
          return;
        }
        const t = Number(param.time);
        const hoverTick = (STATE.chartMode || "live15m") === "live15m" ? (STATE.liveTickByTime?.get(t) || null) : null;
        const bkt = Math.floor(t / 60) * 60;
        const row = STATE.chartRowByTime?.get(t) || STATE.chartRowByTime?.get(bkt) || null;
        renderChartLegend(row || rows[rows.length - 1], hoverTick);
      });

      document.addEventListener("fullscreenchange", () => requestAnimationFrame(() => { resizeChartsToContainer(); fitChartView(); }));
      if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => {
          if (STATE.resizeRaf) return;
          STATE.resizeRaf = requestAnimationFrame(() => { STATE.resizeRaf = 0; resizeChartsToContainer(); });
        }).observe(container);
      }
      window.addEventListener("resize", () => {
        if (STATE.resizeRaf) return;
        STATE.resizeRaf = requestAnimationFrame(() => {
          STATE.resizeRaf = 0;
          resizeChartsToContainer();
          const pmEl = document.getElementById("probModelsD3");
          if (pmEl && pmEl.clientWidth > 0) STATE.probModelsWidth = pmEl.clientWidth;
          if (STATE.lastProbModels) {
            STATE.lastProbModelsSig = "";
            renderProbModelsD3(STATE.lastProbModels.pm, STATE.lastProbModels.ask);
          }
        });
      });
      applyChartPrefs();
    }

    function countPriceDecimals(val) {
      if (val == null || !Number.isFinite(Number(val))) return 0;
      const s = String(Number(val));
      if (s.includes("e") || s.includes("E")) return 0;
      const dot = s.indexOf(".");
      return dot >= 0 ? Math.min(6, s.length - dot - 1) : 0;
    }

    function applyAuthoritativeStrike(targetPrice, opts = {}) {
      const targetSeries = String(opts.series || STATE.series || "").trim().toUpperCase();
      const activeSeries = String(STATE.series || "").trim().toUpperCase();
      if (targetSeries && activeSeries && targetSeries !== activeSeries) return;

      const sInfo = (Array.isArray(KALSHI_15M_CATALOG) ? KALSHI_15M_CATALOG : []).find((x) => x.ticker === activeSeries) || {};
      const cat = String(opts.category || sInfo.category || "crypto");
      const rawNum = targetPrice != null && String(targetPrice).trim() !== "" ? Number(targetPrice) : NaN;
      const hasValid = Number.isFinite(rawNum) && rawNum > 0;
      const dec = Math.max(
        Number(opts.decimals ?? STATE.chartDecimals ?? sInfo.priceDecimals ?? 2) || 0,
        hasValid ? countPriceDecimals(rawNum) : 0
      );

      if (hasValid && dec > (STATE.chartDecimals || 0)) {
        STATE.chartDecimals = dec;
        if (candleSeries) {
          const minMove = Number(Math.pow(10, -dec).toFixed(dec));
          const pf = { priceFormat: { type: "price", precision: dec, minMove } };
          try { candleSeries.applyOptions(pf); } catch {}
          try { liveBaselineSeries?.applyOptions(pf); } catch {}
          try { STATE.targetSegmentSeries?.applyOptions(pf); } catch {}
          try { ema5Series?.applyOptions(pf); } catch {}
          try { ema15Series?.applyOptions(pf); } catch {}
          try { vwapSeries?.applyOptions(pf); } catch {}
        }
      }

      const fmtVal = (val) => {
        const formatted = Number(val).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
        if (cat === "rates") return formatted + "%";
        if (cat === "forex" || cat === "indices") return formatted;
        return "$" + formatted;
      };

      const hdrEl = document.getElementById("hdrStrike");
      if (!hasValid) {
        STATE.chartStrike = null;
        STATE.chartStrikeLinePrice = null;
        if (hdrEl) hdrEl.textContent = opts.isTbd ? "TBD" : "--";
        try { syncStickySpotStrikeDelta(0, 0, true); } catch {}
        if (strikeLine && candleSeries) {
          try { candleSeries.removePriceLine(strikeLine); } catch {}
          strikeLine = null;
        }
        if (liveStrikeLine && liveBaselineSeries) {
          try { liveBaselineSeries.removePriceLine(liveStrikeLine); } catch {}
          liveStrikeLine = null;
        }
        return;
      }

      const prevStrike = STATE.chartStrike;
      STATE.chartStrike = rawNum;
      if (hdrEl) hdrEl.textContent = fmtVal(rawNum);
      const spotRef =
        opts.spot != null && Number(opts.spot) > 0
          ? Number(opts.spot)
          : STATE.lastTickSpot != null && Number(STATE.lastTickSpot) > 0
          ? Number(STATE.lastTickSpot)
          : STATE.chartRows?.length
          ? Number(STATE.chartRows[STATE.chartRows.length - 1].close || 0)
          : 0;
      const yesAbove = opts.yesIsAbove !== undefined && opts.yesIsAbove !== null
        ? Boolean(opts.yesIsAbove)
        : (STATE.copilot?.yes_is_above ?? true);
      if (spotRef > 0) {
        try { syncStickySpotStrikeDelta(spotRef, rawNum, yesAbove); } catch {}
      }

      const kRef = opts.kalshiRef || STATE.kalshiRef || null;
      const lineColor = kRef?.chop_zone
        ? "#F59E0B"
        : kRef?.leading_side === "no"
          ? "#F43F5E"
          : "#10B981";
      const lineTitle =
        kRef && kRef.signed_dist_usd != null && kRef.signed_dist_pct != null
          ? `Target ${kRef.signed_dist_usd >= 0 ? "+" : ""}${Number(kRef.signed_dist_pct).toFixed(2)}%${kRef.chop_zone ? " CHOP" : kRef.leading_side ? " " + String(kRef.leading_side).toUpperCase() : ""}`
          : "Target";
      const lineSig = `${rawNum}|${lineColor}|${lineTitle}`;

      if (candleSeries && (opts.forceLine || (!strikeLine && !liveStrikeLine) || STATE.chartStrikeLinePrice !== rawNum || STATE.chartStrikeLineSig !== lineSig)) {
        const isLive15m = (STATE.chartMode || "live15m") === "live15m";
        if (strikeLine) {
          try { candleSeries.removePriceLine(strikeLine); } catch {}
          strikeLine = null;
        }
        if (liveStrikeLine && liveBaselineSeries) {
          try { liveBaselineSeries.removePriceLine(liveStrikeLine); } catch {}
          liveStrikeLine = null;
        }
        if (liveBaselineSeries) {
          try {
            liveBaselineSeries.applyOptions({
              baseValue: { type: "price", price: rawNum },
              topLineColor: yesAbove ? "#10B981" : "#F43F5E",
              bottomLineColor: yesAbove ? "#F43F5E" : "#10B981",
            });
          } catch {}
        }
        if (STATE.targetSegmentSeries) {
          try { STATE.targetSegmentSeries.applyOptions({ color: lineColor }); } catch {}
          if (isLive15m && STATE.live15mBounds && STATE.liveRenderedLastSec > 0 && (prevStrike !== rawNum || opts.forceLine)) {
            const winStart = STATE.live15mWindow?.startSec ?? (STATE.liveRenderedLastSec - 900);
            const segStart = Math.max(winStart, STATE.live15mBounds.roundStartSec);
            const segEnd = STATE.liveRenderedLastSec;
            if (segEnd >= segStart) {
              const segPts = [];
              for (let t = segStart; t <= segEnd; t++) segPts.push({ time: t, value: rawNum });
              try { STATE.targetSegmentSeries.setData(segPts); } catch {}
              try {
                STATE.targetSegmentSeries.setMarkers([{
                  time: segStart,
                  position: "aboveBar",
                  color: lineColor,
                  shape: "circle",
                  text: `Target ${fmtVal(rawNum)}`,
                }]);
              } catch {}
            }
          }
        }
        const lineOpts = {
          price: rawNum,
          color: lineColor,
          lineWidth: isLive15m ? 1 : 2,
          lineStyle: 2,
          axisLabelVisible: true,
          title: lineTitle,
        };
        if (isLive15m && liveBaselineSeries) {
          liveStrikeLine = liveBaselineSeries.createPriceLine(lineOpts);
        } else {
          strikeLine = candleSeries.createPriceLine(lineOpts);
        }
        STATE.chartStrikeLinePrice = rawNum;
        STATE.chartStrikeLineSig = lineSig;
      }

      if (prevStrike !== rawNum && !STATE.chartHover && STATE.chartRows?.length) {
        renderChartLegend(STATE.chartRows[STATE.chartRows.length - 1]);
      }
    }

    function renderLivePredictionParity(frame) {
      const feedDot = document.getElementById("chartFeedDot");
      const feedTxt = document.getElementById("chartFeedTxt");
      const kProbEl = document.getElementById("chartKalshiProb");
      const mProbEl = document.getElementById("chartModelProb");
      const edgeEl = document.getElementById("chartLiveEdge");
      if (!frame) return;

      if (frame.category) STATE.chartCategory = String(frame.category);
      if (frame.basis_calibrated !== undefined) {
        STATE.chartBasisCalibrated = Boolean(frame.basis_calibrated);
        STATE.chartBasisOffset = Number(frame.basis_offset || 0);
      }

      const isWs = frame.spot_source === "brti_ws";
      const srcCnt = Number(frame.sources ?? frame.sources_count ?? 0);
      const feedMeta = getChartFeedMeta(frame.series || STATE.series, frame.category || STATE.chartCategory, {
        asset: frame.asset,
        basisCalibrated: frame.basis_calibrated ?? STATE.chartBasisCalibrated,
      });
      if (feedTxt) {
        feedTxt.textContent = isWs ? feedMeta.wsLabel(srcCnt) : feedMeta.restLabel;
      }
      if (feedDot) {
        feedDot.className = "h-1.5 w-1.5 rounded-full animate-pulse " + (isWs ? "bg-emerald-400" : STATE.chartBasisCalibrated ? "bg-emerald-400" : "bg-sky-400");
      }

      const pred = frame.prediction || null;
      if (kProbEl) {
        if (pred && pred.kalshi_yes_pct != null) {
          const yP = Math.round(Number(pred.kalshi_yes_pct));
          const nP = Math.max(0, 100 - yP);
          kProbEl.innerHTML = `<span class="text-emerald-300">YES ${yP}%</span> <span class="text-slate-500">/</span> <span class="text-rose-300">NO ${nP}%</span>`;
        } else if (frame.yes_ask != null) {
          const yP = Math.round(Number(frame.yes_ask));
          kProbEl.innerHTML = `<span class="text-emerald-300">YES ${yP}%</span> <span class="text-slate-500">/</span> <span class="text-rose-300">NO ${Math.max(0, 100 - yP)}%</span>`;
        } else {
          kProbEl.textContent = "--";
        }
      }

      if (mProbEl) {
        if (pred && pred.model_yes_pct != null) {
          const mY = Number(pred.model_yes_pct);
          const cls = mY >= 50 ? "text-emerald-300" : "text-rose-300";
          mProbEl.innerHTML = `<span class="${cls}">YES ${mY.toFixed(1)}%</span> <span class="text-slate-500">(${(100 - mY).toFixed(1)}% NO)</span>`;
        } else {
          mProbEl.textContent = "--";
        }
      }

      if (edgeEl) {
        if (pred && (pred.edge_yes_cents != null || pred.edge_no_cents != null)) {
          const eY = pred.edge_yes_cents != null ? Number(pred.edge_yes_cents) : -999;
          const eN = pred.edge_no_cents != null ? Number(pred.edge_no_cents) : -999;
          const bestSide = eY >= eN ? "YES" : "NO";
          const bestEdge = Math.max(eY, eN);
          edgeEl.textContent = `Edge ${bestSide} ${bestEdge >= 0 ? "+" : ""}${bestEdge.toFixed(1)}¢`;
          edgeEl.className =
            "px-1.5 py-0.5 rounded border font-semibold " +
            (bestEdge >= 5
              ? "bg-emerald-500/15 border-emerald-400/45 text-emerald-300"
              : bestEdge > 0
              ? "bg-sky-500/15 border-sky-400/35 text-sky-300"
              : "bg-white/[0.04] border-white/10 text-slate-400");
        } else {
          edgeEl.textContent = "Edge --";
          edgeEl.className = "px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/10 text-slate-400 font-semibold";
        }
      }
      if (frame.kalshi_ref) renderKalshiTruthHud(frame.kalshi_ref);
    }

    async function loadChart(limit = 120) {
      const reqSeries = String(STATE.series || "KXBTC15M").trim().toUpperCase();
      const limitChanged = STATE.chartLimit !== limit;
      STATE.chartLimit = limit;
      if (!STATE.chartMode) STATE.chartMode = loadSavedChartMode();
      applyChartModeVisibility();
      try {
        const r = await fetch(`/api/candles?series=${encodeURIComponent(reqSeries)}&limit=${limit}`, { cache: "no-store" });
        const j = await r.json();
        markNetPollSuccess();
        if (String(STATE.series || "").trim().toUpperCase() !== reqSeries) return;
        if (!j.ok || !Array.isArray(j.candles) || !j.candles.length) return;
        const decimals = Math.max(
          j.price_decimals != null ? Number(j.price_decimals) : (j.spot < 10 ? 4 : 2),
          j.target_decimals != null ? Number(j.target_decimals) : 0,
          j.target_price != null ? countPriceDecimals(j.target_price) : 0
        );
        STATE.chartDecimals = decimals;
        const cat = String(j.category || "crypto");
        STATE.chartCategory = cat;
        STATE.chartBasisCalibrated = Boolean(j.basis_calibrated);
        STATE.chartBasisOffset = Number(j.basis_offset || 0);
        const fmtAssetPx = (val) => {
          const formatted = Number(val).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
          if (cat === "rates") return formatted + "%";
          if (cat === "forex" || cat === "indices") return formatted;
          return "$" + formatted;
        };
        const isLive15m = STATE.chartMode === "live15m";
        const feedMeta = getChartFeedMeta(j.series, cat, { asset: j.asset, basisCalibrated: j.basis_calibrated });
        document.getElementById("chartAssetLabel").textContent = `${j.label || j.asset} · ${j.series} · ${isLive15m ? feedMeta.modeTag : "1m"}`;

        // Never jump backwards in time if our live SSE WebSocket already delivered a newer tick on the SAME basis frame!
        const apiSpotTs = Number(j.spot_ts_ms || Date.now());
        const useNewerWsSpot =
          STATE.lastTickSpot != null &&
          STATE.lastTickSpot > 0 &&
          Number(STATE.lastTickSpotTsMs || 0) > apiSpotTs + 150 &&
          Math.abs(Number(STATE.lastTickSpot) - Number(j.spot)) / Math.max(1e-6, Number(j.spot)) < 0.015;
        const effectiveSpot = useNewerWsSpot ? Number(STATE.lastTickSpot) : Number(j.spot);
        if (!useNewerWsSpot && effectiveSpot > 0) {
          STATE.lastTickSpot = effectiveSpot;
          STATE.lastTickSpotTsMs = apiSpotTs;
        }
        if (effectiveSpot > 0 && j.candles.length > 0) {
          const lastBar = j.candles[j.candles.length - 1];
          lastBar.close = effectiveSpot;
          lastBar.high = Math.max(lastBar.high, effectiveSpot);
          lastBar.low = Math.min(lastBar.low, effectiveSpot);
        }

        document.getElementById("hdrSpot").textContent = fmtAssetPx(effectiveSpot);
        STATE.chartFmt = fmtAssetPx;
        const lastC = j.candles[j.candles.length - 1];
        const rsiNow = Number(lastC.rsi);
        const rsiTag = rsiNow >= 70 ? tr(" · sobrecompra", " · overbought") : rsiNow <= 30 ? tr(" · sobreventa", " · oversold") : "";
        document.getElementById("chartRsiReadout").textContent = `RSI(14): ${lastC.rsi}${rsiTag} · Spot ${fmtAssetPx(effectiveSpot)}`;

        if (!tvChart) initTvChart();
        if (!candleSeries) return;
        const minMove = Number(Math.pow(10, -decimals).toFixed(decimals));
        const pf = { priceFormat: { type: "price", precision: decimals, minMove } };
        candleSeries.applyOptions(pf);
        if (liveBaselineSeries) liveBaselineSeries.applyOptions(pf);
        if (STATE.targetSegmentSeries) STATE.targetSegmentSeries.applyOptions(pf);
        ema5Series.applyOptions(pf);
        ema15Series.applyOptions(pf);
        vwapSeries.applyOptions(pf);

        const cleanCandles = sanitizeCandleRows(j.candles);
        if (!cleanCandles.length) return;
        STATE.chartRows = cleanCandles;
        STATE.chartRowByTime = new Map(cleanCandles.map((c) => [c.time, c]));

        // Merge server 1s ticks with any newer live ticks received over SSE (discard stale uncalibrated ticks on basis shift)
        const mergedTicks = Array.isArray(j.ticks_1s) ? j.ticks_1s.map((pt) => ({ time: Number(pt.time), value: Number(pt.value) })) : [];
        if (Array.isArray(STATE.liveTicks1s) && STATE.liveTicks1s.length) {
          const lastSrvTime = mergedTicks.length ? mergedTicks[mergedTicks.length - 1].time : 0;
          const refPx = effectiveSpot || (mergedTicks.length ? mergedTicks[mergedTicks.length - 1].value : 0);
          for (const pt of STATE.liveTicks1s) {
            if (refPx > 0 && Math.abs(pt.value - refPx) / refPx > 0.03) continue;
            if (pt.time > lastSrvTime) mergedTicks.push({ time: pt.time, value: pt.value });
            else if (pt.time === lastSrvTime && mergedTicks.length) mergedTicks[mergedTicks.length - 1].value = pt.value;
          }
        }
        STATE.liveTicks1s = sanitizeTicks1s(mergedTicks);

        const markersList = Array.isArray(j.markers)
          ? j.markers
              .slice()
              .sort((a, b) => Number(a.time || 0) - Number(b.time || 0))
              .map((m) => {
                const sLow = String(m.side || "").toLowerCase();
                const pnl = Number(m.pnl_usd || 0);
                const isExit = sLow.includes("tp") || sLow.includes("sl") || sLow.includes("sell") || sLow.includes("close") || sLow.includes("settle") || pnl !== 0;
                if (isExit) {
                  const win = pnl >= 0 && !sLow.includes("sl") && !sLow.includes("loss");
                  return {
                    time: m.time,
                    position: win ? "aboveBar" : "belowBar",
                    color: win ? "#38BDF8" : "#FB7185",
                    shape: win ? "circle" : "square",
                    text: `${win ? "★" : "■"} ${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)} (${m.price_cents}¢)`,
                  };
                }
                const isYes = sLow.includes("yes");
                return {
                  time: m.time,
                  position: isYes ? "belowBar" : "aboveBar",
                  color: isYes ? "#10B981" : "#F43F5E",
                  shape: isYes ? "arrowUp" : "arrowDown",
                  text: `${isYes ? "▲ YES" : "▼ NO"} ${m.price_cents}¢`,
                };
              })
          : [];
        STATE.chartMarkers = markersList;

        const copMatches = String(STATE.copilot?.series || "").trim().toUpperCase() === reqSeries;
        const resolvedStrike =
          j.target_price != null && Number(j.target_price) > 0
            ? Number(j.target_price)
            : (copMatches && STATE.copilot?.target_price != null && Number(STATE.copilot.target_price) > 0
                ? Number(STATE.copilot.target_price)
                : null);

        if (j.kalshi_ref) {
          STATE.kalshiRef = j.kalshi_ref;
        }
        const fitKey = `${reqSeries}:${STATE.chartMode}:${limit}:${j.kalshi_ref?.round_close_sec || ""}`;
        const needFit = STATE.chartFitKey !== fitKey || limitChanged;
        if (needFit) STATE.chartFitKey = fitKey;

        // Apply strike state first so liveBaselineSeries baseValue anchors cleanly during renderActiveChartSeries
        applyAuthoritativeStrike(resolvedStrike, {
          series: reqSeries,
          category: cat,
          decimals,
          spot: effectiveSpot,
          yesIsAbove: j.yes_is_above ?? (copMatches ? STATE.copilot?.yes_is_above : null) ?? true,
          isTbd: j.target_source === "kalshi_tbd",
          kalshiRef: j.kalshi_ref || null,
          forceLine: true,
        });
        renderActiveChartSeries(needFit);
        renderLivePredictionParity(j);
        renderChartLegend(cleanCandles[cleanCandles.length - 1]);
      } catch {
        markNetPollFailure();
      }
    }

    // ================= REAL-TIME LIVE STREAM (SSE 250ms + WS/REST fallback) =================
    let chartTickBusy = false;
    let chartTickFails = 0;
    let chartEventSource = null;
    let chartSseSeries = "";
    let chartSseReconnectTimer = null;
    let chartSseErrorStreak = 0;
    let chartSseCooldownUntil = 0;

    function applyLiveTick(spot, tickTsMs = Date.now(), frame = null) {
      if (!(spot > 0)) return;
      const prevTicker = STATE.kalshiRef?.ticker || null;
      if (frame && frame.kalshi_ref) {
        STATE.kalshiRef = frame.kalshi_ref;
      }

      // Detect real 15m round rollover and reload new strike/bounds while preserving the rolling 15m history
      const nextTicker = frame?.kalshi_ref?.ticker || frame?.ticker || null;
      if (
        prevTicker &&
        nextTicker &&
        prevTicker !== nextTicker &&
        !String(prevTicker).endsWith("-PREVIEW") &&
        STATE.lastRolloverReloadTicker !== nextTicker
      ) {
        STATE.lastRolloverReloadTicker = nextTicker;
        loadChart(STATE.chartLimit || 120);
        return;
      }

      // Prefer server Kalshi-synced timestamp over local browser clock to avoid 15m window drift
      const serverTs = Number(frame?.synced_now_ms || frame?.kalshi_ref?.synced_now_ms || tickTsMs || Date.now());
      const tsNum = Number.isFinite(serverTs) && serverTs > 0 ? serverTs : Date.now();
      if (STATE.lastTickSpotTsMs && tsNum < STATE.lastTickSpotTsMs - 1000) return;
      STATE.lastTickSpot = spot;
      STATE.lastTickSpotTsMs = tsNum;

      const isLive15m = (STATE.chartMode || "live15m") === "live15m";
      const d = chartDecimals();
      const rnd = (v) => Number(Number(v).toFixed(d));

      // 1. Update in-memory 1-minute context candle row (EMA5/EMA15/VWAP/RSI)
      const rows = STATE.chartRows;
      let latestRow = null;
      const nowSecRaw = Math.floor(tsNum / 1000);
      if (rows && rows.length) {
        const bucket = Math.floor(nowSecRaw / 60) * 60;
        let last = rows[rows.length - 1];
        const kEma = (n) => 2 / (n + 1);
        if (bucket > last.time) {
          const prev = last;
          last = {
            time: bucket, open: prev.close, high: Math.max(prev.close, spot), low: Math.min(prev.close, spot), close: spot, volume: 0,
            ema5: prev.ema5 + kEma(5) * (spot - prev.ema5),
            ema15: prev.ema15 + kEma(15) * (spot - prev.ema15),
            vwap: prev.vwap, rsi: prev.rsi,
          };
          rows.push(last);
          if (rows.length > 400) rows.shift();
          STATE.chartRowByTime?.set(bucket, last);
        } else {
          const prevRow = rows.length > 1 ? rows[rows.length - 2] : last;
          last.close = spot;
          last.high = Math.max(last.high, spot);
          last.low = Math.min(last.low, spot);
          last.ema5 = prevRow.ema5 + kEma(5) * (spot - prevRow.ema5);
          last.ema15 = prevRow.ema15 + kEma(15) * (spot - prevRow.ema15);
        }
        latestRow = last;
      }

      // 2. Update in-memory 1-second tick buffer (strictly monotonic)
      if (!Array.isArray(STATE.liveTicks1s)) STATE.liveTicks1s = [];
      const last1s = STATE.liveTicks1s[STATE.liveTicks1s.length - 1];
      const prevRenderedSec = Number(STATE.liveRenderedLastSec || 0);
      const prevRenderedPx = STATE.liveRenderedLastPx != null ? Number(STATE.liveRenderedLastPx) : (last1s ? last1s.value : spot);
      const nowSec = Math.max(nowSecRaw, last1s ? last1s.time : 0, prevRenderedSec);
      if (!last1s || nowSec > last1s.time) {
        STATE.liveTicks1s.push({ time: nowSec, value: spot });
        if (STATE.liveTicks1s.length > 1080) STATE.liveTicks1s.shift();
      } else {
        last1s.value = spot;
      }

      // 3. Push live updates on a STRICT uniform 1-second grid in 15m Vivo mode so 2s-3s REST ticks NEVER warp the X-axis!
      if (isLive15m) {
        const gapSec = prevRenderedSec > 0 ? nowSec - prevRenderedSec : 0;
        if (gapSec > 180) {
          // Tab was backgrounded > 3 minutes: cleanly re-render full contiguous 15m window
          renderActiveChartSeries(false);
        } else {
          if (!STATE.liveIndState && latestRow) {
            STATE.liveIndState = createIndStateFromRow(latestRow, prevRenderedPx);
          }
          if (!(STATE.liveTickByTime instanceof Map)) STATE.liveTickByTime = new Map();
          const startStep = gapSec > 1 ? prevRenderedSec + 1 : nowSec;
          const totalSteps = Math.max(1, nowSec - prevRenderedSec);

          for (let s = startStep; s <= nowSec; s++) {
            const frac = gapSec > 1 ? (s - prevRenderedSec) / totalSteps : 1;
            const px = gapSec > 1 ? prevRenderedPx + (spot - prevRenderedPx) * frac : spot;

            if (liveBaselineSeries) {
              if (STATE.liveTicks1s.length <= 1 && !(STATE.chartStrike > 0)) {
                try { liveBaselineSeries.applyOptions({ baseValue: { type: "price", price: px } }); } catch {}
              }
              try { liveBaselineSeries.update({ time: s, value: px }); } catch {}
            }
            if (
              STATE.targetSegmentSeries &&
              STATE.chartStrike > 0 &&
              STATE.live15mBounds &&
              s >= STATE.live15mBounds.roundStartSec
            ) {
              try { STATE.targetSegmentSeries.update({ time: s, value: STATE.chartStrike }); } catch {}
            }

            if (STATE.liveIndState) {
              if (s > prevRenderedSec) {
                STATE.liveIndPrevState = { ...STATE.liveIndState };
                STATE.liveIndState = stepLiveIndicators(STATE.liveIndState, px, 1);
              } else if (STATE.liveIndPrevState) {
                STATE.liveIndState = stepLiveIndicators(STATE.liveIndPrevState, px, 1);
              }
              const e5 = rnd(STATE.liveIndState.ema5);
              const e15 = rnd(STATE.liveIndState.ema15);
              const vw = rnd(STATE.liveIndState.vwap);
              const rs = Number(Math.max(1, Math.min(99, STATE.liveIndState.rsi)).toFixed(1));
              try { ema5Series?.update({ time: s, value: e5 }); } catch {}
              try { ema15Series?.update({ time: s, value: e15 }); } catch {}
              try { vwapSeries?.update({ time: s, value: vw }); } catch {}
              try { rsiSeries?.update({ time: s, value: rs }); } catch {}
              STATE.liveTickByTime.set(s, { time: s, value: px, ema5: e5, ema15: e15, vwap: vw, rsi: rs });
            } else if (latestRow) {
              const e5 = rnd(latestRow.ema5), e15 = rnd(latestRow.ema15), vw = rnd(latestRow.vwap);
              const rs = Number(Number(latestRow.rsi || 50).toFixed(1));
              try { ema5Series?.update({ time: s, value: e5 }); } catch {}
              try { ema15Series?.update({ time: s, value: e15 }); } catch {}
              try { vwapSeries?.update({ time: s, value: vw }); } catch {}
              try { rsiSeries?.update({ time: s, value: rs }); } catch {}
              STATE.liveTickByTime.set(s, { time: s, value: px, ema5: e5, ema15: e15, vwap: vw, rsi: rs });
            }
          }
          // Bound crosshair hover map to ~1200 entries
          if (STATE.liveTickByTime.size > 1200) {
            const cutoff = nowSec - 1080;
            for (const k of STATE.liveTickByTime.keys()) {
              if (k < cutoff) STATE.liveTickByTime.delete(k);
              else break;
            }
          }
          STATE.liveRenderedLastSec = nowSec;
          STATE.liveRenderedLastPx = spot;
          STATE.live15mWindow = { startSec: nowSec - 900, endSec: nowSec };
        }
      } else if (latestRow && candleSeries) {
        try { candleSeries.update({ time: latestRow.time, open: latestRow.open, high: latestRow.high, low: latestRow.low, close: latestRow.close }); } catch {}
        try { ema5Series?.update({ time: latestRow.time, value: rnd(latestRow.ema5) }); } catch {}
        try { ema15Series?.update({ time: latestRow.time, value: rnd(latestRow.ema15) }); } catch {}
        try { vwapSeries?.update({ time: latestRow.time, value: rnd(latestRow.vwap) }); } catch {}
        try { rsiSeries?.update({ time: latestRow.time, value: Number(Number(latestRow.rsi || 50).toFixed(1)) }); } catch {}
      }

      if (latestRow && !STATE.chartHover) renderChartLegend(latestRow);

      const fmt = STATE.chartFmt;
      const hs = document.getElementById("hdrSpot");
      if (hs && fmt) hs.textContent = fmt(spot);
      const rsiReadEl = document.getElementById("chartRsiReadout");
      if (rsiReadEl && fmt && (STATE.liveIndState || latestRow)) {
        const rVal = Number(STATE.liveIndState ? STATE.liveIndState.rsi : latestRow.rsi).toFixed(1);
        const rNum = Number(rVal);
        const rTag = rNum >= 70 ? tr(" · sobrecompra", " · overbought") : rNum <= 30 ? tr(" · sobreventa", " · oversold") : "";
        rsiReadEl.textContent = `RSI(14): ${rVal}${rTag} · Spot ${fmt(spot)}`;
      }

      if (frame) {
        if (frame.ticker) {
          const tkEl = document.getElementById("hdrTicker");
          if (tkEl) tkEl.textContent = frame.ticker;
        }
        if (frame.yes_bid != null) { const el = document.getElementById("qYesBid"); if (el) el.textContent = frame.yes_bid; }
        if (frame.yes_ask != null) { const el = document.getElementById("qYesAsk"); if (el) el.textContent = frame.yes_ask; }
        if (frame.no_bid != null) { const el = document.getElementById("qNoBid"); if (el) el.textContent = frame.no_bid; }
        if (frame.no_ask != null) { const el = document.getElementById("qNoAsk"); if (el) el.textContent = frame.no_ask; }
        if (frame.target_price != null && Number(frame.target_price) > 0) {
          applyAuthoritativeStrike(frame.target_price, {
            series: frame.series,
            category: frame.category,
            decimals: frame.target_decimals,
            spot,
            yesIsAbove: frame.yes_is_above ?? true,
            kalshiRef: frame.kalshi_ref || null,
          });
        } else if (STATE.chartStrike) {
          try { syncStickySpotStrikeDelta(spot, STATE.chartStrike, frame.yes_is_above ?? STATE.copilot?.yes_is_above ?? true); } catch {}
        }
        renderLivePredictionParity(frame);
      } else if (STATE.chartStrike) {
        try { syncStickySpotStrikeDelta(spot, STATE.chartStrike, STATE.copilot?.yes_is_above ?? true); } catch {}
      }
    }

    function disconnectChartStream() {
      if (chartSseReconnectTimer) {
        clearTimeout(chartSseReconnectTimer);
        chartSseReconnectTimer = null;
      }
      if (chartEventSource) {
        try { chartEventSource.close(); } catch {}
        chartEventSource = null;
      }
      chartSseSeries = "";
      STATE.chartSseConnected = false;
    }

    function connectChartStream(seriesOverride, opts = {}) {
      const forceReset = Boolean(opts && opts.forceReset);
      if (forceReset) {
        chartSseErrorStreak = 0;
        chartSseCooldownUntil = 0;
      }
      const targetSeries = String(seriesOverride || STATE.series || "KXBTC15M").trim().toUpperCase();
      if (typeof EventSource === "undefined" || document.hidden || STATE.view !== "command" || STATE.netOffline || (typeof navigator !== "undefined" && navigator.onLine === false)) {
        disconnectChartStream();
        return;
      }
      // If QUIC/HTTP3 long-lived SSE repeatedly dropped, stay cleanly on /api/spot-tick fallback until cooldown expires
      const nowMs = Date.now();
      if (!forceReset && chartSseCooldownUntil > nowMs) {
        disconnectChartStream();
        const remainingMs = Math.max(2000, chartSseCooldownUntil - nowMs);
        chartSseReconnectTimer = setTimeout(() => {
          chartSseCooldownUntil = 0;
          chartSseErrorStreak = 0;
          connectChartStream(STATE.series);
        }, remainingMs);
        return;
      }
      if (chartEventSource && chartSseSeries === targetSeries && chartEventSource.readyState !== 2) {
        return;
      }
      disconnectChartStream();
      chartSseSeries = targetSeries;
      try {
        const es = new EventSource(`/api/stream/chart?series=${encodeURIComponent(targetSeries)}`);
        chartEventSource = es;
        let receivedTick = false;
        let rotating = false;
        es.onopen = () => {
          if (chartEventSource !== es) return;
          STATE.chartSseConnected = true;
          chartTickFails = 0;
        };
        es.addEventListener("rotate", () => {
          if (chartEventSource !== es) return;
          rotating = true;
          STATE.chartSseConnected = false;
          try { es.close(); } catch {}
          chartEventSource = null;
          if (!document.hidden && STATE.view === "command") {
            if (chartSseReconnectTimer) clearTimeout(chartSseReconnectTimer);
            chartSseReconnectTimer = setTimeout(() => connectChartStream(STATE.series), 150);
          }
        });
        es.onmessage = (ev) => {
          try {
            const j = JSON.parse(ev.data);
            if (!j || !j.ok || !(Number(j.spot) > 0)) return;
            if (String(j.series || "").trim().toUpperCase() !== String(STATE.series || "").trim().toUpperCase()) return;
            receivedTick = true;
            chartSseErrorStreak = 0;
            chartSseCooldownUntil = 0;
            STATE.chartSseConnected = true;
            applyLiveTick(Number(j.spot), Number(j.ts || Date.now()), j);
          } catch {}
        };
        es.onerror = () => {
          if (rotating) return;
          STATE.chartSseConnected = false;
          if (chartEventSource === es) {
            try { es.close(); } catch {}
            chartEventSource = null;
          }
          // Exponential backoff + automatic QUIC circuit breaker -> seamless /api/spot-tick fallback
          chartSseErrorStreak = receivedTick ? 1 : chartSseErrorStreak + 1;
          if (!document.hidden && STATE.view === "command" && !STATE.netOffline) {
            if (chartSseReconnectTimer) clearTimeout(chartSseReconnectTimer);
            if (chartSseErrorStreak >= 3) {
              const cooldownMs = 120_000;
              chartSseCooldownUntil = Date.now() + cooldownMs;
              chartSseReconnectTimer = setTimeout(() => {
                chartSseCooldownUntil = 0;
                chartSseErrorStreak = 0;
                connectChartStream(STATE.series);
              }, cooldownMs);
            } else {
              const backoffMs = Math.min(25_000, 3000 * Math.pow(2, chartSseErrorStreak - 1)) + Math.floor(Math.random() * 500);
              chartSseReconnectTimer = setTimeout(() => connectChartStream(STATE.series), backoffMs);
            }
          }
        };
      } catch {
        STATE.chartSseConnected = false;
      }
    }

    async function chartTickLoop() {
      let delay = STATE.chartSseConnected ? 2000 : 900;
      try {
        if (!STATE.chartSseConnected && !document.hidden && STATE.view === "command" && tvChart && canRunBackgroundNetPoll(false) && !chartTickBusy) {
          chartTickBusy = true;
          const r = await fetch("/api/spot-tick?series=" + encodeURIComponent(STATE.series), { cache: "no-store" });
          if (r.status === 401) { window.location.href = "/login"; return; }
          const j = await r.json();
          if (j.ok && j.spot > 0) { chartTickFails = 0; applyLiveTick(Number(j.spot), Number(j.ts || Date.now()), j); }
          else chartTickFails++;
        }
      } catch {
        chartTickFails++;
      } finally {
        chartTickBusy = false;
      }
      if (chartTickFails > 0) delay = Math.min(6000, 900 * Math.pow(2, Math.min(chartTickFails, 3)));
      setTimeout(chartTickLoop, delay);
    }
    setTimeout(chartTickLoop, 1000);

    async function refreshProbModels(force = false) {
      if (!canRunBackgroundNetPoll(false)) return;
      // Reuse fresh prob_models already delivered by /api/live (every 2.2s) to avoid redundant backend analysis calls
      if (!force && STATE.live?.analysis?.prob_models && STATE.lastLiveOkMs && Date.now() - STATE.lastLiveOkMs < 8000) {
        const lbl = document.getElementById("activeModelLabel");
        if (lbl) lbl.textContent = STATE.live.prob_model || STATE.probModel;
        renderProbModelsD3(STATE.live.analysis.prob_models, STATE.live.market_data?.yes_ask ?? null);
        return;
      }
      try {
        const r = await fetch("/api/prob-models/live");
        const j = await r.json();
        markNetPollSuccess();
        if (j.ok && j.context?.prob_models) {
          const lbl = document.getElementById("activeModelLabel");
          if (lbl) lbl.textContent = j.prob_model || STATE.probModel;
          renderProbModelsD3(j.context.prob_models, j.context.yes_ask);
        }
      } catch {
        markNetPollFailure();
      }
    }

    function renderProbModelsD3(pm, yesAskCents) {
      const container = document.getElementById("probModelsD3");
      const src = pm?.models || pm;
      if (!container || typeof d3 === "undefined" || !src) return;
      const valOf = (k) => {
        const v = src[k];
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (v && typeof v.prob_yes === "number" && Number.isFinite(v.prob_yes)) return v.prob_yes;
        return null;
      };
      const rawRows = [
        { key: "ensemble", label: "Ensemble", prob: valOf("ensemble") },
        { key: "student_t_jumps", label: "Student-t", prob: valOf("student_t_jumps") },
        { key: "parkinson_drift", label: "Parkinson", prob: valOf("parkinson_drift") },
        { key: "mean_reversion_ou", label: "OU Rev.", prob: valOf("mean_reversion_ou") },
        { key: "gbm_classic", label: "GBM", prob: valOf("gbm_classic") },
        { key: "ml_local", label: "ML Local", prob: valOf("ml_local") },
      ].filter((r) => r.prob !== null);
      if (!rawRows.length) return;

      STATE.lastProbModels = { pm: src, ask: yesAskCents };
      const drawProbModelsFrame = () => {
        STATE.probModelsRaf = 0;
        const curContainer = document.getElementById("probModelsD3");
        if (!curContainer || typeof d3 === "undefined") return;
        // Read cached ResizeObserver width (or read clientWidth BEFORE mutating innerHTML so Chrome NEVER forces a synchronous reflow!)
        const rawW = STATE.probModelsWidth > 0 ? STATE.probModelsWidth : curContainer.clientWidth;
        if (rawW > 0 && STATE.probModelsWidth <= 0) STATE.probModelsWidth = rawW;
        const w = Math.max(260, (rawW || 360) - 16);
        const sig =
          rawRows.map((r) => `${r.key}:${Number(r.prob).toFixed(3)}`).join("|") +
          `::${yesAskCents ?? ""}::${STATE.probModel}::${Math.round(w)}`;
        if (sig === STATE.lastProbModelsSig) return;
        STATE.lastProbModelsSig = sig;

        curContainer.innerHTML = "";
        const h = rawRows.length > 5 ? 194 : 168;
        const ml = 76, mr = 46, mt = 14, mb = 14;
        const svg = d3.select(curContainer).append("svg").attr("width", w).attr("height", h);
        const x = d3.scaleLinear().domain([0, 100]).range([ml, w - mr]);
        const y = d3.scaleBand().domain(rawRows.map((r) => r.label)).range([mt, h - mb]).padding(0.26);

        svg.selectAll(".bg-bar")
          .data(rawRows)
          .enter()
          .append("rect")
          .attr("x", ml)
          .attr("y", (d) => y(d.label))
          .attr("width", w - ml - mr)
          .attr("height", y.bandwidth())
          .attr("rx", 3)
          .attr("fill", "rgba(255,255,255,0.04)");

        svg.selectAll(".val-bar")
          .data(rawRows)
          .enter()
          .append("rect")
          .attr("x", ml)
          .attr("y", (d) => y(d.label))
          .attr("width", (d) => Math.max(2, x(Math.max(0, Math.min(100, d.prob * 100))) - ml))
          .attr("height", y.bandwidth())
          .attr("rx", 3)
          .attr("fill", (d) => (d.key === STATE.probModel ? "#38BDF8" : d.prob >= 0.5 ? "#10B981" : "#F43F5E"));

        svg.selectAll(".lbl")
          .data(rawRows)
          .enter()
          .append("text")
          .attr("x", ml - 6)
          .attr("y", (d) => y(d.label) + y.bandwidth() / 2 + 4)
          .attr("text-anchor", "end")
        .attr("fill", (d) => (d.key === STATE.probModel ? "#7DD3FC" : "#94A3B8"))
        .attr("font-family", "JetBrains Mono, monospace")
        .attr("font-size", "10.5px")
        .text((d) => d.label);

      svg.selectAll(".pct")
        .data(rawRows)
        .enter()
        .append("text")
        .attr("x", w - mr + 6)
        .attr("y", (d) => y(d.label) + y.bandwidth() / 2 + 4)
        .attr("fill", "#E2E8F0")
        .attr("font-family", "JetBrains Mono, monospace")
        .attr("font-size", "10.5px")
        .text((d) => `${(d.prob * 100).toFixed(1)}%`);

      svg.append("line")
        .attr("x1", x(50)).attr("x2", x(50))
        .attr("y1", mt).attr("y2", h - mb)
        .attr("stroke", "rgba(255,255,255,0.18)")
        .attr("stroke-dasharray", "3,3");

      if (yesAskCents != null && yesAskCents >= 1 && yesAskCents <= 99) {
        const askX = x(yesAskCents);
        svg.append("line")
          .attr("x1", askX).attr("x2", askX)
          .attr("y1", mt).attr("y2", h - mb)
          .attr("stroke", "#F59E0B")
          .attr("stroke-width", 1.75);
        svg.append("text")
          .attr("x", Math.max(ml + 20, Math.min(w - mr - 20, askX)))
          .attr("y", 10)
          .attr("text-anchor", "middle")
          .attr("fill", "#FBBF24")
          .attr("font-family", "JetBrains Mono, monospace")
          .attr("font-size", "9.5px")
          .text(`Ask ${Math.round(yesAskCents)}¢`);
      }
      };
      if (!STATE.probModelsRaf) {
        STATE.probModelsRaf = requestAnimationFrame(drawProbModelsFrame);
      }
    }

    // ================= ANALYTICS, TRADES HISTORY & LOG FILTERS =================

    function fmtLocalTs(isoStr, includeDate = false) {
      if (!isoStr) return "";
      const ms = Date.parse(isoStr);
      if (!Number.isFinite(ms)) {
        return includeDate ? String(isoStr).replace("T", " ").slice(5, 19) : String(isoStr).slice(11, 19);
      }
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, "0");
      const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      if (!includeDate) return timePart;
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${timePart}`;
    }

    function renderTradesTable(trades, mode) {
      const titleEl = document.getElementById("tradesHistoryTitle");
      if (titleEl && mode) {
        titleEl.textContent = `${tr("Historial de Operaciones", "Trade History")} (${String(mode).toUpperCase()})`;
      }
      const tbody = document.getElementById("tradesTableBody");
      if (!tbody) return;
      if (!Array.isArray(trades) || !trades.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-500">${esc(tr("Sin operaciones registradas todavía. Pulsa 'Sincronizar Kalshi' para importar tu historial reciente.", "No trades recorded yet. Click 'Sync Kalshi' to import recent executions."))}</td></tr>`;
        return;
      }
      tbody.innerHTML = trades.map((t) => {
        const ts = fmtLocalTs(t.created_at, true);
        const sideLower = String(t.side || "").toLowerCase();
        const sideCls = sideLower.includes("yes") ? "text-emerald-400" : "text-rose-400";
        const pnl = Number(t.pnl_usd || 0);
        const pnlCls = pnl > 0 ? "text-emerald-400 font-semibold" : pnl < 0 ? "text-rose-400 font-semibold" : "text-slate-500";
        const pnlTxt = pnl !== 0 ? `${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}` : "--";
        const notionalUsd = Number(t.cost_usd || 0) > 0 ? Number(t.cost_usd) : (Number(t.contracts || 0) * Number(t.price_cents || 0)) / 100;
        const unitDollars = (Number(t.price_cents || 0) / 100).toFixed(2);
        return `<tr onclick="openTradePostMortem(${Number(t.id || 0)})" class="hover:bg-sky-500/[0.06] cursor-pointer transition-colors" title="${esc(tr("Clic para abrir Replay Post-Mortem de esta ronda 15m", "Click to open 15m Round Post-Mortem Replay"))}">
          <td class="py-2 pr-3 font-mono text-[11px] text-slate-400 whitespace-nowrap tabular-nums">${esc(ts)}</td>
          <td class="py-2 pr-3 font-mono text-[11px] text-slate-200 whitespace-nowrap">${esc(t.ticker)} <span class="ml-1 px-1 py-0.5 rounded bg-sky-500/15 text-sky-300 text-[9px]">🔍</span></td>
          <td class="py-2 pr-3 font-mono text-[11px] font-semibold ${sideCls} whitespace-nowrap">${esc(String(t.side || "").toUpperCase())}</td>
          <td class="py-2 pr-3 font-mono text-[11px] text-slate-200 text-right tabular-nums whitespace-nowrap">$${notionalUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} <span class="text-slate-500">(${Number(t.contracts || 0).toLocaleString("en-US")}×$${unitDollars})</span></td>
          <td class="py-2 pr-3 font-mono text-[11px] text-right tabular-nums whitespace-nowrap ${pnlCls}">${pnlTxt}</td>
          <td class="py-2 text-[11px] text-slate-400 max-w-[240px] truncate" title="${esc(t.reason || "")}">${esc(t.reason || "")}</td>
        </tr>`;
      }).join("");
    }

    async function syncKalshiTrades() {
      const btn = document.getElementById("btnSyncTrades");
      if (btn) {
        btn.disabled = true;
        btn.textContent = tr("Sincronizando...", "Syncing...");
      }
      try {
        const r = await fetch("/api/trades/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ manual_resync: true }),
        });
        const j = await r.json();
        if (!j.ok) {
          showToast(j.error || tr("No se pudo sincronizar con Kalshi.", "Could not sync with Kalshi."), "err");
          return;
        }
        if (Array.isArray(j.trades)) renderTradesTable(j.trades, j.mode || STATE.mode);
        await loadAnalytics();
        const importedCount = Number(j.imported ?? j.synced ?? 0);
        const totalCount = Number(j.total_trades ?? (Array.isArray(j.trades) ? j.trades.length : 0));
        const msg = importedCount > 0
          ? tr(`Sincronizadas ${importedCount} operaciones desde Kalshi (${String(j.mode || "").toUpperCase()}).`, `Synced ${importedCount} trades from Kalshi (${String(j.mode || "").toUpperCase()}).`)
          : tr(`Historial ${String(j.mode || "").toUpperCase()} al día (${totalCount} operaciones).`, `${String(j.mode || "").toUpperCase()} history up to date (${totalCount} trades).`);
        showToast(msg, "ok");
      } catch {
        showToast(tr("Error de red sincronizando Kalshi", "Network error syncing Kalshi"), "err");
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = tr("Sincronizar Kalshi", "Sync Kalshi");
        }
      }
    }

    async function loadAnalytics() {
      try {
        const r = await fetch("/api/analytics");
        const a = await r.json();
        const net = Number(a.total_pnl ?? 0);
        const closed = Number(a.closed_trades ?? 0);
        const exp = closed > 0 ? net / closed : 0;
        const kpiNet = document.getElementById("kpiNetPnl");
        kpiNet.textContent = `${net >= 0 ? "+" : ""}$${net.toFixed(2)}`;
        kpiNet.className = "mt-1.5 font-mono text-xl font-bold tabular-nums " + (net >= 0 ? "text-emerald-400" : "text-rose-400");
        document.getElementById("kpiTradesTotal").textContent = `${closed} ${tr("operaciones cerradas", "closed trades")}`;
        document.getElementById("kpiWinRate").textContent = `${Number(a.win_rate ?? 0).toFixed(1)}%`;
        document.getElementById("kpiWinLoss").textContent = `${a.wins || 0}${tr("G", "W")} / ${a.losses || 0}${tr("P", "L")}`;
        document.getElementById("kpiPF").textContent = a.profit_factor != null ? Number(a.profit_factor).toFixed(2) : "0.00";
        document.getElementById("kpiExpectancy").textContent = `${tr("Expectativa", "Expectancy")} ${exp >= 0 ? "+" : ""}$${exp.toFixed(2)}/trade`;
        document.getElementById("kpiMaxDd").textContent = `${a.max_loss_streak || 0} ${tr("pérdidas seg.", "loss streak")}`;
        document.getElementById("kpiTodayPnl").textContent = `${tr("Hoy", "Today")}: ${Number(a.today_pnl || 0) >= 0 ? "+" : ""}$${Number(a.today_pnl || 0).toFixed(2)}`;
        const ddUsdEl = document.getElementById("kpiMaxDrawdownUsd");
        const ddPctEl = document.getElementById("kpiMaxDrawdownPct");
        if (ddUsdEl) ddUsdEl.textContent = `-$${Math.abs(Number(a.max_drawdown_usd ?? 0)).toFixed(2)}`;
        if (ddPctEl) ddPctEl.textContent = `${Math.abs(Number(a.max_drawdown_pct ?? 0)).toFixed(1)}%`;

        const fmtUsd = (v) => `${Number(v || 0) >= 0 ? "+" : "-"}$${Math.abs(Number(v || 0)).toFixed(2)}`;
        const setSigned = (id, v) => {
          const el = document.getElementById(id);
          if (!el) return;
          const n = Number(v || 0);
          el.textContent = fmtUsd(n);
          el.className = n > 0 ? "text-emerald-400 font-semibold" : n < 0 ? "text-rose-400 font-semibold" : "text-slate-300";
        };
        setSigned("manualImpactAccum", a.manual_impact_usd);
        setSigned("manualImpactToday", a.manual_today_usd);
        setSigned("autoPureAccum", a.autonomous_pnl_usd);
        setSigned("autoPureToday", a.autonomous_today_pnl_usd);

        renderEquityD3(a.pnl_30d || []);
        renderStrategyBreakdown(a.by_strategy || []);
        renderOriginAttribution(a.origin_attribution || [], a.scale_readiness || null);
        if (typeof renderExecutionQuality === "function") renderExecutionQuality(a.execution_quality || null, a.markout_summary || null);
        if (typeof renderShadowComparator === "function") renderShadowComparator(a.shadow_comparison || null);
        renderSeriesHourHeatmap(a.heatmap_series_hour || [], a.blocked_hours_by_series || {});
        renderEmpiricalCalibration(a.calibration || null);
        if (Array.isArray(a.trades)) renderTradesTable(a.trades, a.mode || STATE.mode);
        if (typeof runWhatIfSimulation === "function" && (STATE.view === "analytics" || STATE.view === "trades")) {
          runWhatIfSimulation(true);
        }
        loadPlattCalibration(false);
        loadPanicFadeShadow();
        loadHoldToSettlementShadow();
      } catch {}
    }

    function renderOriginAttribution(buckets, readiness) {
      const grid = document.getElementById("originBucketsGrid");
      const badge = document.getElementById("scaleReadyBadge");
      const verdictEl = document.getElementById("scaleReadyVerdict");
      const metricsEl = document.getElementById("scaleReadyMetrics");
      const barEl = document.getElementById("scaleReadyBar");
      if (grid && Array.isArray(buckets) && buckets.length) {
        grid.innerHTML = buckets
          .map((b) => {
            const pnl = Number(b.pnl_usd || 0);
            const today = Number(b.today_pnl_usd || 0);
            const pf = Number(b.profit_factor || 0);
            const pfStr = pf >= 50 ? "∞" : pf.toFixed(2);
            const pnlCls = pnl > 0 ? "text-emerald-400" : pnl < 0 ? "text-rose-400" : "text-slate-300";
            const borderCls =
              b.key === "bot_endgame"
                ? "border-amber-400/35"
                : b.key === "manual"
                ? "border-emerald-400/30"
                : "border-sky-400/25";
            return `<div class="rounded-lg bg-[#070B14] border ${borderCls} p-3 space-y-1.5 tabular-nums">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] font-bold text-white truncate">${esc(b.label_es)}</span>
                <span class="text-[10px] text-slate-400">${b.rounds || 0} rondas</span>
              </div>
              <div class="flex items-baseline justify-between gap-2">
                <span class="text-lg font-extrabold ${pnlCls}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}</span>
                <span class="text-[11px] text-slate-400">Hoy: <strong class="${today >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${today >= 0 ? "+" : ""}$${today.toFixed(2)}</strong></span>
              </div>
              <div class="flex items-center justify-between text-[10px] text-slate-400 pt-1 border-t border-white/[0.06]">
                <span>WR: <strong class="text-white">${Number(b.win_rate || 0).toFixed(1)}%</strong> (${b.wins || 0}G/${b.losses || 0}P)</span>
                <span>PF: <strong class="${pf >= 1.35 ? 'text-emerald-300' : 'text-slate-200'}">${pfStr}</strong></span>
              </div>
            </div>`;
          })
          .join("");
      }
      if (readiness) {
        const ready = Boolean(readiness.ready_for_scale);
        const pfAuto = Number(readiness.autonomous_profit_factor || 0);
        const pfAutoStr = pfAuto >= 50 ? "∞" : pfAuto.toFixed(2);
        if (badge) {
          badge.textContent = ready
            ? tr("✅ LISTO PARA ESCALAR", "✅ READY TO SCALE")
            : `${readiness.progress_pct || 0}% ${tr("Validado", "Validated")}`;
          badge.className =
            "px-2.5 py-1 rounded-md border font-mono text-[11px] font-extrabold " +
            (ready
              ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
              : "bg-amber-500/15 border border-amber-400/40 text-amber-200");
        }
        if (verdictEl && readiness.verdict_es) verdictEl.textContent = readiness.verdict_es;
        if (metricsEl) {
          metricsEl.textContent = `${readiness.autonomous_rounds || 0}/${readiness.target_rounds || 40} rondas autónomas · PF ${pfAutoStr} (meta ≥${readiness.target_profit_factor || 1.35})`;
        }
        if (barEl) {
          barEl.style.width = `${Math.max(2, Math.min(100, Number(readiness.progress_pct || 0)))}%`;
          barEl.className = "h-full transition-all duration-500 " + (ready ? "bg-emerald-400" : "bg-amber-400");
        }
      }
    }

    function renderEmpiricalCalibration(cal) {
      const modelsBox = document.getElementById("calibrationModelsBox");
      const bucketsBox = document.getElementById("calibrationBucketsBox");
      const badge = document.getElementById("calibBestBadge");
      if (!modelsBox || !bucketsBox) return;

      const n = Number(cal?.total_samples || 0);
      if (!cal || n === 0) {
        if (badge) badge.textContent = tr("0 muestras calibradas", "0 calibrated samples");
        modelsBox.innerHTML = `<div class="text-slate-500 py-4 text-center font-sans">${esc(tr("Las nuevas operaciones guardan las probabilidades de los 5 modelos para medir su precisión real al liquidar.", "New trades record all 5 model probabilities to measure real-world Brier calibration upon settlement."))}</div>`;
        bucketsBox.innerHTML = `<div class="text-[10px] uppercase tracking-wider text-slate-400 font-bold mb-1">${esc(tr("Curva de Fiabilidad P(YES) Predicha vs Real", "Predicted vs Actual P(YES) Reliability Curve"))}</div>
          <div class="text-slate-500 py-3 text-center font-sans">${esc(tr("Sin muestras cerradas con telemetría probabilística todavía.", "No settled samples with probability telemetry yet."))}</div>`;
        return;
      }

      if (badge) {
        badge.textContent = cal.best_label
          ? `${tr("Ventaja observada (bootstrap):", "Observed advantage (bootstrap):")} ${cal.best_label} (${n} ${tr("rondas", "rounds")})`
          : `${n} ${tr("rondas únicas", "unique rounds")} · ${n < 30 ? tr("muestra exploratoria, sin ganador", "exploratory sample, no winner") : tr("comparación descriptiva, sin ganador", "descriptive comparison, no winner")}`;
      }

      const fmtC = (v) => (v == null || !Number.isFinite(Number(v)) ? "--" : `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)}¢`);
      const evPromEl = document.getElementById("calEvPromised");
      const evRealEl = document.getElementById("calEvRealized");
      const evGapEl = document.getElementById("calEvGap");
      const permEl = document.getElementById("calPermPval");
      const alertEl = document.getElementById("calLotSizeAlert");
      if (evPromEl) evPromEl.textContent = fmtC(cal.ev_promised_avg_cents);
      if (evRealEl) {
        evRealEl.textContent = fmtC(cal.ev_realized_avg_cents);
        evRealEl.className = Number(cal.ev_realized_avg_cents ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300";
      }
      if (evGapEl) {
        evGapEl.textContent = cal.ev_gap_abs_cents != null ? `${Number(cal.ev_gap_abs_cents).toFixed(2)}¢` : "--";
        evGapEl.className = cal.ev_kpi_passed ? "text-emerald-300" : "text-amber-300";
      }
      if (permEl) {
        permEl.textContent = cal.permutation_p_value != null ? `p=${Number(cal.permutation_p_value).toFixed(3)}` : "--";
        permEl.className = cal.permutation_edge_verified ? "text-emerald-300" : "text-amber-300";
      }
      if (alertEl && cal.lot_size_alert_es) {
        alertEl.textContent = cal.lot_size_alert_es;
        const okAll = Boolean(cal.ev_kpi_passed && cal.permutation_edge_verified);
        alertEl.className =
          "px-2 py-0.5 rounded border text-[10.5px] " +
          (okAll
            ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
            : "border-amber-400/35 bg-amber-500/10 text-amber-200");
      }

      modelsBox.innerHTML = (cal.models || []).map((m) => {
        const isBest = cal.best_model && m.model === cal.best_model;
        const brierTxt = m.brier_score != null ? Number(m.brier_score).toFixed(4) : "--";
        const ciTxt = m.brier_ci_low != null && m.brier_ci_high != null
          ? `${Number(m.brier_ci_low).toFixed(4)}–${Number(m.brier_ci_high).toFixed(4)}`
          : "--";
        const accTxt = m.accuracy_pct != null ? `${Number(m.accuracy_pct).toFixed(1)}%` : "--";
        return `<div class="flex flex-col gap-1.5 px-2.5 py-2 rounded border sm:flex-row sm:items-center sm:justify-between ${isBest ? "bg-emerald-500/10 border-emerald-500/35" : "bg-[#090D16] border-white/[0.06]"}">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-slate-200 font-semibold truncate">${esc(m.label)}</span>
            ${isBest ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold">${esc(tr("VENTAJA OBSERVADA", "OBSERVED ADVANTAGE"))}</span>` : ""}
          </div>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums text-[11px]">
            <span class="text-slate-400">Brier <strong class="${isBest ? "text-emerald-300" : "text-sky-300"}">${brierTxt}</strong></span>
            <span class="text-slate-400" title="${esc(tr("Intervalo bootstrap del 95%", "95% bootstrap interval"))}">IC 95% <strong class="text-slate-200">${ciTxt}</strong></span>
            <span class="text-slate-400">${esc(tr("Acierto", "Accuracy"))} <strong class="text-white">${accTxt}</strong></span>
            <span class="text-slate-500">${m.samples} ${esc(tr("rondas", "rounds"))}</span>
          </div>
        </div>`;
      }).join("");

      bucketsBox.innerHTML = `<div class="text-[10px] uppercase tracking-wider text-slate-400 font-bold mb-1.5">${esc(tr("Curva de Fiabilidad P(YES) Predicha vs Real", "Predicted vs Actual P(YES) Reliability Curve"))}</div>` +
        (cal.buckets || []).map((b) => {
          return `<div class="flex items-center justify-between py-1 border-b border-white/[0.05] text-[11px] tabular-nums">
            <span class="text-slate-400">${esc(b.bucket)} <span class="text-slate-600">(n=${b.count})</span></span>
            <span>${b.count > 0 ? `${esc(tr("Pred", "Pred"))} <strong class="text-sky-300">${Number(b.avg_pred_pct).toFixed(0)}%</strong> → ${esc(tr("Real", "Actual"))} <strong class="text-emerald-300">${Number(b.actual_win_pct).toFixed(0)}%</strong>` : `<span class="text-slate-600">--</span>`}</span>
          </div>`;
        }).join("");
    }

    let PLATT_LAST_REPORT = null;
    let PLATT_ACTIVE_DIM = "price";

    function selectPlattDimension(dim, btn) {
      PLATT_ACTIVE_DIM = String(dim || "price");
      document.querySelectorAll(".platt-dim-btn").forEach((el) => {
        const active = el.getAttribute("data-pdim") === PLATT_ACTIVE_DIM;
        el.className =
          "platt-dim-btn px-2.5 py-1 rounded border cursor-pointer " +
          (active
            ? "bg-sky-500/20 border-sky-400/40 text-sky-200 font-semibold"
            : "bg-white/[0.04] border-white/10 text-slate-300");
      });
      renderPlattMarginalTable();
    }

    function plattGatePillClass(status) {
      if (status === "APROBADA") return "border-emerald-400/45 bg-emerald-500/15 text-emerald-200";
      if (status === "DESCARTADA") return "border-rose-400/45 bg-rose-500/15 text-rose-200";
      return "border-amber-400/40 bg-amber-500/10 text-amber-200";
    }

    function plattSampleClass(lbl) {
      if (lbl === "CONCLUYENTE") return "text-emerald-300";
      if (lbl === "EXPLORATORIA") return "text-sky-300";
      return "text-amber-300";
    }

    function renderPlattMarginalTable() {
      const tbody = document.getElementById("plattBucketsTbody");
      if (!tbody) return;
      const report = PLATT_LAST_REPORT;
      if (!report || !report.marginal_buckets) {
        tbody.innerHTML = `<tr><td colspan="9" class="py-4 text-center text-slate-500 font-sans">Sin datos suficientes para calibración Platt OOS.</td></tr>`;
        return;
      }
      const rows = report.marginal_buckets[PLATT_ACTIVE_DIM] || [];
      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="9" class="py-4 text-center text-slate-500 font-sans">Sin cubetas en esta dimensión todavía.</td></tr>`;
        return;
      }
      tbody.innerHTML = rows
        .map((r) => {
          const wrCi = r.n > 0 ? `[${Number(r.wr_ci95_pct.low).toFixed(1)}–${Number(r.wr_ci95_pct.high).toFixed(1)}%]` : "--";
          const pfTxt = r.pf != null ? (r.pf >= 50 ? "∞" : Number(r.pf).toFixed(2)) : "--";
          const pfCi = r.pf_ci95 ? `[${Number(r.pf_ci95.low).toFixed(2)}–${Number(r.pf_ci95.high).toFixed(2)}]` : "--";
          const gapCi = r.n > 0 ? `[${Number(r.ev_gap_ci95_cents.low).toFixed(2)}–${Number(r.ev_gap_ci95_cents.high).toFixed(2)}¢]` : "--";
          const pnlCls = Number(r.net_pnl_usd) > 0 ? "text-emerald-300" : Number(r.net_pnl_usd) < 0 ? "text-rose-300" : "text-slate-300";
          const evCls = Number(r.ev_gap_abs_cents) < 2.0 ? "text-emerald-300" : "text-amber-300";
          return `<tr class="hover:bg-white/[0.02]">
            <td class="py-1.5 pr-2 font-semibold text-white whitespace-nowrap">${esc(r.bucket)}</td>
            <td class="py-1.5 pr-2 text-right text-slate-200">${Number(r.n)}</td>
            <td class="py-1.5 pr-2 text-[10px] font-bold ${plattSampleClass(r.sample_label)}">${esc(r.sample_label)}</td>
            <td class="py-1.5 pr-2 text-right">${r.n > 0 ? `${Number(r.wr_pct).toFixed(1)}% <span class="text-slate-500 text-[10px]">${esc(wrCi)}</span>` : "--"}</td>
            <td class="py-1.5 pr-2 text-right">${pfTxt} <span class="text-slate-500 text-[10px]">${esc(pfCi)}</span></td>
            <td class="py-1.5 pr-2 text-right">${r.n > 0 ? `${Number(r.ev_est_cents).toFixed(2)}¢ / ${Number(r.ev_real_cents).toFixed(2)}¢` : "--"}</td>
            <td class="py-1.5 pr-2 text-right ${evCls}">${r.n > 0 ? `${Number(r.ev_gap_abs_cents).toFixed(2)}¢ <span class="text-slate-500 text-[10px]">${esc(gapCi)}</span>` : "--"}</td>
            <td class="py-1.5 pr-2 text-right">$${Number(r.fees_usd).toFixed(2)} / <span class="${pnlCls}">$${Number(r.net_pnl_usd).toFixed(2)}</span></td>
            <td class="py-1.5"><span class="px-1.5 py-0.5 rounded border text-[9.5px] font-bold ${plattGatePillClass(r.gate_status)}" title="${esc(r.gate_reason_es || "")}">${esc(r.gate_status)}</span></td>
          </tr>`;
        })
        .join("");
    }

    async function loadPlattCalibration(forceRefresh = false) {
      try {
        const fwdInput = document.getElementById("plattForwardSplitInput");
        const fwdVal = fwdInput ? String(fwdInput.value || "").trim() : "";
        const qs = new URLSearchParams();
        if (forceRefresh) qs.set("refresh", "1");
        if (fwdVal) qs.set("forward_split_ts", fwdVal);
        const res = await fetch("/api/analytics/platt-calibration?" + qs.toString());
        if (!res.ok) return;
        const j = await res.json();
        const r = j.report;
        PLATT_LAST_REPORT = r || null;
        const liveBadge = document.getElementById("plattLiveFlagBadge");
        if (liveBadge) {
          liveBadge.textContent = `use_calibrated_prob_live: ${j.use_calibrated_prob_live ? "ON" : "OFF"}`;
          liveBadge.className =
            "font-mono text-[10.5px] px-2 py-0.5 rounded border " +
            (j.use_calibrated_prob_live
              ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
              : "border-white/10 text-slate-400");
        }
        if (!r) return;
        const gateBadge = document.getElementById("plattGateBadge");
        const h = r.holdout_metrics || {};
        const ss = r.sample_summary || {};
        if (gateBadge) {
          gateBadge.textContent = h.gate_status || "EN OBSERVACIÓN";
          gateBadge.title = h.gate_reason_es || "";
          gateBadge.className = "px-2.5 py-1 rounded-md border font-mono text-[11px] font-semibold " + plattGatePillClass(h.gate_status);
        }
        const setEl = (id, txt) => {
          const el = document.getElementById(id);
          if (el) el.textContent = txt;
        };
        setEl("plattParamsVal", r.platt ? `a=${Number(r.platt.a).toFixed(3)}, b=${Number(r.platt.b).toFixed(3)}` : "Sin ajuste");
        setEl("plattSplitVal", `${ss.train_n || 0} / ${ss.holdout_n || 0} / ${ss.forward_n || 0}`);
        setEl("plattExclVal", `${ss.excluded_manual_synced || 0} / ${ss.total_ml_backfill_aux || 0}`);
        setEl(
          "plattEvGapVal",
          h.ev_gap_abs_cents != null && h.ev_gap_ci95_cents
            ? `${Number(h.ev_gap_abs_cents).toFixed(2)}¢ [${Number(h.ev_gap_ci95_cents.low).toFixed(2)}–${Number(h.ev_gap_ci95_cents.high).toFixed(2)}¢]`
            : "--"
        );
        setEl(
          "plattPfVal",
          h.pf != null
            ? `${h.pf >= 50 ? "∞" : Number(h.pf).toFixed(2)}${h.pf_ci95 ? ` [${Number(h.pf_ci95.low).toFixed(2)}–${Number(h.pf_ci95.high).toFixed(2)}]` : ""}`
            : "--"
        );
        setEl(
          "plattWrBrierVal",
          h.wr_pct != null ? `${Number(h.wr_pct).toFixed(1)}% · ${h.platt_brier != null ? Number(h.platt_brier).toFixed(4) : "--"}` : "--"
        );
        renderPlattMarginalTable();
      } catch {}
    }

    async function loadPanicFadeShadow() {
      try {
        const res = await fetch("/api/analytics/panic-fade-shadow?limit=30");
        if (!res.ok) return;
        const j = await res.json();
        const cfg = j.config || {};
        const s = j.summary || {};
        const modeBadge = document.getElementById("panicFadeModeBadge");
        if (modeBadge) {
          modeBadge.textContent = `SHADOW ${cfg.panic_fade_shadow_enabled ? "ON" : "OFF"} · LIVE ${cfg.panic_fade_enabled ? "ON" : "OFF"}`;
        }
        const setEl = (id, txt) => {
          const el = document.getElementById(id);
          if (el) el.textContent = txt;
        };
        const fmtMo = (v) => (v == null ? "--" : `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(1)}¢`);
        setEl("pfShadowCounts", `${s.total_signals || 0} / ${s.filled_total || 0}`);
        setEl("pfShadowFillRate", `${Number(s.fill_rate_pct || 0).toFixed(1)}% / ${s.expired_no_cross || 0}`);
        setEl("pfShadowWrPf", s.settled_total ? `${Number(s.win_rate_pct).toFixed(1)}% / ${s.profit_factor != null ? Number(s.profit_factor).toFixed(2) : "--"}` : "--");
        setEl("pfShadowMarkouts", `${fmtMo(s.avg_markout_5s_cents)} / ${fmtMo(s.avg_markout_30s_cents)} / ${fmtMo(s.avg_markout_60s_cents)}`);
        setEl("pfShadowPnl", `$${Number(s.total_fees_usd || 0).toFixed(2)} / $${Number(s.net_pnl_usd || 0).toFixed(2)}`);
        const cdEntries = Object.entries(s.cooldown_remaining_by_series || {});
        setEl("pfShadowCooldown", cdEntries.length ? cdEntries.map(([k, v]) => `${k}:${v}`).join(" ") : "0 mkts");
        const tbody = document.getElementById("panicFadeShadowTbody");
        if (!tbody) return;
        const rows = s.recent_signals || [];
        if (!rows.length) {
          tbody.innerHTML = `<tr><td colspan="7" class="py-4 text-center text-slate-500 font-sans">Sin señales Panic-Fade Shadow registradas todavía.</td></tr>`;
          return;
        }
        tbody.innerHTML = rows
          .map((x) => {
            const tm = String(x.created_at || "").slice(11, 19);
            const dist = x.distance_to_strike_pct != null ? `${Number(x.distance_to_strike_pct).toFixed(3)}%` : "--";
            const vel = x.spot_vel_30s != null ? `${Number(x.spot_vel_30s).toFixed(3)}%` : "--";
            const pnlTxt = x.net_pnl_usd != null ? `$${Number(x.net_pnl_usd).toFixed(3)}` : "--";
            const feeTxt = x.fee_cents != null ? `${Number(x.fee_cents).toFixed(2)}¢` : "--";
            return `<tr class="hover:bg-white/[0.02]">
              <td class="py-1.5 pr-2 whitespace-nowrap"><span class="text-slate-400">${esc(tm)}</span> ${esc(x.ticker)}</td>
              <td class="py-1.5 pr-2 ${x.side === "yes" ? "text-emerald-300" : "text-rose-300"}">${esc(String(x.side || "").toUpperCase())} @ ${Number(x.limit_price_cents)}¢</td>
              <td class="py-1.5 pr-2 text-right">${Number(x.time_remaining_sec)}s · ${esc(dist)}</td>
              <td class="py-1.5 pr-2 text-right">${x.spread_at_signal != null ? `${x.spread_at_signal}¢` : "--"} · ${esc(vel)}</td>
              <td class="py-1.5 pr-2">${esc(x.status)}${x.fill_trigger ? ` <span class="text-sky-300">(${esc(x.fill_trigger)})</span>` : ""}</td>
              <td class="py-1.5 pr-2 text-right">${fmtMo(x.markout_5s_cents)} / ${fmtMo(x.markout_30s_cents)} / ${fmtMo(x.markout_60s_cents)}</td>
              <td class="py-1.5 text-right">${esc(feeTxt)} / ${esc(pnlTxt)}</td>
            </tr>`;
          })
          .join("");
      } catch {}
    }

    async function loadHoldToSettlementShadow() {
      try {
        const modeParam = encodeURIComponent(STATE.mode || "live");
        const res = await fetch(`/api/analytics/hold-to-settlement-shadow?mode=${modeParam}&limit=20`);
        if (!res.ok) return;
        const j = await res.json();
        const cfg = j.config || {};
        const s = j.summary || {};
        const a = s.actual || {};
        const b = s.virtual_hold || {};
        const setEl = (id, txt, cls) => {
          const el = document.getElementById(id);
          if (!el) return;
          el.textContent = txt;
          if (cls) el.className = cls;
        };
        const fmtUsd = (v) => {
          const n = Number(v || 0);
          return `${n >= 0 ? "+" : "-"}$${Math.abs(n).toFixed(2)}`;
        };
        const fmtPf = (v) => (v == null ? "--" : Number(v) >= 50 ? "∞" : Number(v).toFixed(2));

        const modeBadge = document.getElementById("h2sShadowModeBadge");
        if (modeBadge) {
          const on = Boolean(cfg.hold_to_settlement_shadow_enabled);
          modeBadge.textContent = on ? "SHADOW ON · SOLO LECTURA" : "SHADOW OFF";
          modeBadge.className = on
            ? "px-2 py-0.5 rounded border border-emerald-400/35 bg-emerald-500/10 font-mono text-[10.5px] text-emerald-200 font-semibold"
            : "px-2 py-0.5 rounded border border-slate-500/35 bg-slate-500/10 font-mono text-[10.5px] text-slate-300 font-semibold";
        }

        const nTotal = Number(s.n || 0);
        const minSample = Number(s.min_sample_size || 50);
        const warnBanner = document.getElementById("h2sSampleWarnBanner");
        if (warnBanner) {
          const insuff = s.sample_insufficient !== false || nTotal < minSample;
          warnBanner.className = insuff
            ? "px-4 py-2 border-t border-amber-500/25 bg-amber-500/[0.08] text-[11px] font-mono text-amber-200 flex flex-wrap items-center justify-between gap-2"
            : "px-4 py-2 border-t border-emerald-500/25 bg-emerald-500/[0.08] text-[11px] font-mono text-emerald-200 flex flex-wrap items-center justify-between gap-2";
          setEl(
            "h2sSampleWarnText",
            insuff
              ? `Aviso: muestra insuficiente para concluir (n=${nTotal} < ${minSample} pares liquidados).`
              : `Muestra estadística alcanzada (n=${nTotal} ≥ ${minSample} pares liquidados).`
          );
          const pend = Number(s.pending_settlement_trades || 0);
          setEl("h2sPendingInfo", `${pend} pendiente${pend === 1 ? "" : "s"} de cierre/liquidación`);
        }

        setEl("h2sKpiN", String(nTotal));
        setEl("h2sKpiWr", nTotal > 0 ? `${Number(a.win_rate_pct || 0).toFixed(1)}% vs ${Number(b.win_rate_pct || 0).toFixed(1)}%` : "--");
        setEl("h2sKpiPf", nTotal > 0 ? `${fmtPf(a.profit_factor)} vs ${fmtPf(b.profit_factor)}` : "--");
        setEl("h2sKpiPnl", `${fmtUsd(a.net_pnl_usd)} / ${fmtUsd(b.net_pnl_usd)}`);
        const delta = Number(s.delta_b_minus_a_usd || 0);
        const deltaCls = delta > 0.005 ? "text-emerald-300" : delta < -0.005 ? "text-rose-300" : "text-slate-200";
        setEl("h2sKpiDelta", fmtUsd(delta), deltaCls);
        const slTotal = Number(s.sl_total_settled || 0);
        const slPrem = Number(s.premature_sl_count || 0);
        setEl(
          "h2sKpiPremSl",
          slTotal > 0 && s.premature_sl_pct != null ? `${Number(s.premature_sl_pct).toFixed(1)}% (${slPrem}/${slTotal})` : "--"
        );

        const renderMiniTable = (tbodyId, rows) => {
          const tb = document.getElementById(tbodyId);
          if (!tb) return;
          if (!Array.isArray(rows) || !rows.length || nTotal === 0) {
            tb.innerHTML = `<tr><td colspan="5" class="py-2 text-center text-slate-500 font-sans">Sin pares liquidados todavía.</td></tr>`;
            return;
          }
          tb.innerHTML = rows
            .map((r) => {
              const d = Number(r.delta_b_minus_a_usd || 0);
              const dCls = d > 0.005 ? "text-emerald-300" : d < -0.005 ? "text-rose-300" : "text-slate-400";
              const wrCell = r.n > 0 ? `${Number(r.actual_wr_pct || 0).toFixed(0)}/${Number(r.virtual_wr_pct || 0).toFixed(0)}%` : "--";
              const pnlCell = r.n > 0 ? `${fmtUsd(r.actual_pnl_usd)}/${fmtUsd(r.virtual_pnl_usd)}` : "--";
              const dCell = r.n > 0 ? fmtUsd(d) : "--";
              return `<tr class="hover:bg-white/[0.02]">
                <td class="py-1 pr-1.5 text-slate-200 font-semibold whitespace-nowrap">${esc(r.label || r.key)}</td>
                <td class="py-1 pr-1.5 text-right text-slate-300">${Number(r.n || 0)}</td>
                <td class="py-1 pr-1.5 text-right text-slate-300 whitespace-nowrap">${esc(wrCell)}</td>
                <td class="py-1 pr-1.5 text-right text-slate-300 whitespace-nowrap">${esc(pnlCell)}</td>
                <td class="py-1 text-right font-semibold whitespace-nowrap ${dCls}">${esc(dCell)}</td>
              </tr>`;
            })
            .join("");
        };

        renderMiniTable("h2sByAssetTbody", s.by_asset);
        renderMiniTable("h2sByExitTbody", s.by_exit_type);
        renderMiniTable("h2sByBucketTbody", s.by_price_bucket);
      } catch {}
    }

    function renderEquityD3(points) {
      const container = document.getElementById("equityChartD3");
      if (!container || typeof d3 === "undefined") return;
      if (!points.length) {
        container.innerHTML = `<div class="h-full flex items-center justify-center text-xs text-slate-500">${esc(tr("Sin historial cerrado en los últimos 30 días.", "No closed history in the last 30 days."))}</div>`;
        return;
      }
      // Read clientWidth BEFORE mutating innerHTML so Chrome never triggers a synchronous forced reflow
      const w = Math.max(300, container.clientWidth);
      container.innerHTML = "";
      const h = 228;
      const m = { t: 16, r: 18, b: 26, l: 48 };
      const svg = d3.select(container).append("svg").attr("width", w).attr("height", h);
      const vals = points.map((p, i) => ({ i, day: p.label || p.date || String(i + 1), v: Number(p.cumulative_pnl ?? p.daily_pnl ?? 0) }));
      const x = d3.scaleLinear().domain([0, Math.max(1, vals.length - 1)]).range([m.l, w - m.r]);
      const minV = Math.min(0, d3.min(vals, (d) => d.v));
      const maxV = Math.max(1, d3.max(vals, (d) => d.v));
      const y = d3.scaleLinear().domain([minV, maxV]).nice().range([h - m.b, m.t]);

      svg.append("g")
        .attr("transform", `translate(${m.l},0)`)
        .call(d3.axisLeft(y).ticks(4).tickFormat((d) => "$" + d))
        .selectAll("text").attr("fill", "#64748B").attr("font-family", "JetBrains Mono").attr("font-size", "10px");

      svg.append("line")
        .attr("x1", m.l).attr("x2", w - m.r)
        .attr("y1", y(0)).attr("y2", y(0))
        .attr("stroke", "rgba(255,255,255,0.12)").attr("stroke-dasharray", "3,3");

      const lastVal = vals[vals.length - 1].v;
      const lineColor = lastVal >= 0 ? "#10B981" : "#F43F5E";
      const line = d3.line().x((d) => x(d.i)).y((d) => y(d.v)).curve(d3.curveMonotoneX);
      svg.append("path").datum(vals).attr("fill", "none").attr("stroke", lineColor).attr("stroke-width", 2).attr("d", line);
    }

    function renderStrategyBreakdown(rows) {
      const box = document.getElementById("strategyBreakdownD3");
      if (!Array.isArray(rows) || !rows.length) {
        box.innerHTML = `<div class="text-slate-500 py-8 text-center font-sans">${esc(tr("Sin cierres registrados todavía.", "No closed trades recorded yet."))}</div>`;
        return;
      }
      box.innerHTML = rows.map((r) => {
        const pnl = Number(r.pnl_usd ?? r.pnl ?? 0);
        const cls = pnl >= 0 ? "text-emerald-400" : "text-rose-400";
        return `<div class="flex items-center justify-between py-2 border-b border-white/[0.05]">
          <span class="text-slate-300 truncate pr-2">${esc(r.label || r.name || r.type || tr("Salida", "Exit"))}</span>
          <span class="tabular-nums ${cls}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} <span class="text-slate-500">(${r.count ?? r.trades ?? 0})</span></span>
        </div>`;
      }).join("");
    }

    async function clearTradesHistory(btn) {
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        const orig = btn.textContent;
        btn.textContent = tr("¿Confirmar?", "Confirm?");
        btn.className = "px-2.5 py-1 rounded bg-rose-600 text-white text-[11px] font-bold cursor-pointer";
        showToast(tr("Pulsa '¿Confirmar?' de nuevo para limpiar el historial del modo actual.", "Click 'Confirm?' again to clear trade history for the active mode."), "warn");
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = orig;
            btn.className = "px-2.5 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-[11px] font-semibold text-rose-300 cursor-pointer";
          }
        }, 4500);
        return;
      }
      if (btn) {
        btn.dataset.armed = "0";
        btn.textContent = tr("Limpiar", "Clear");
        btn.className = "px-2.5 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-[11px] font-semibold text-rose-300 cursor-pointer";
      }
      await fetch("/trades/clear", { method: "POST" });
      showToast(tr("Historial limpiado.", "Trade history cleared."), "ok");
      pollLive();
      loadAnalytics();
    }

    function setLogLevelFilter(level) {
      STATE.logLevel = level;
      document.querySelectorAll(".log-filter-btn").forEach((b) => {
        const active = b.dataset.level === level;
        const lv = b.dataset.level;
        const baseColors = {
          ALL: active ? "bg-sky-500/20 text-sky-200 border-sky-500/45" : "bg-white/[0.03] text-slate-300 border-white/[0.08]",
          TRADE: active ? "bg-emerald-500/20 text-emerald-200 border-emerald-500/45" : "bg-white/[0.03] text-emerald-400 border-white/[0.08]",
          INFO: active ? "bg-sky-500/20 text-sky-200 border-sky-500/45" : "bg-white/[0.03] text-sky-400 border-white/[0.08]",
          WARN: active ? "bg-amber-500/20 text-amber-200 border-amber-500/45" : "bg-white/[0.03] text-amber-400 border-white/[0.08]",
          ERROR: active ? "bg-rose-500/20 text-rose-200 border-rose-500/45" : "bg-white/[0.03] text-rose-400 border-white/[0.08]",
        };
        b.className = "log-filter-btn px-2 py-1 rounded-md font-mono text-[10px] font-bold border cursor-pointer " + (baseColors[lv] || baseColors.ALL);
      });
      renderFilteredLogs();
    }

    function onLogSearchChange() {
      STATE.logQuery = String(document.getElementById("logSearchInput")?.value || "").trim().toLowerCase();
      renderFilteredLogs();
    }

    function renderFilteredLogs() {
      const box = document.getElementById("logsContainer");
      if (!box) return;
      const all = Array.isArray(STATE.logsCache) ? STATE.logsCache : [];
      const counts = { ALL: all.length, TRADE: 0, INFO: 0, WARN: 0, ERROR: 0 };
      for (const lg of all) {
        const lv = String(lg.level || "INFO").toUpperCase();
        if (counts[lv] != null) counts[lv]++;
      }
      const setTxt = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = String(v); };
      setTxt("cntLogAll", counts.ALL);
      setTxt("cntLogTrade", counts.TRADE);
      setTxt("cntLogInfo", counts.INFO);
      setTxt("cntLogWarn", counts.WARN);
      setTxt("cntLogError", counts.ERROR);

      const filtered = all.filter((lg) => {
        const lv = String(lg.level || "INFO").toUpperCase();
        if (STATE.logLevel !== "ALL" && lv !== STATE.logLevel) return false;
        if (STATE.logQuery) {
          const hay = `${lv} ${lg.message || ""} ${lg.created_at || ""}`.toLowerCase();
          if (!hay.includes(STATE.logQuery)) return false;
        }
        return true;
      });

      if (!filtered.length) {
        box.innerHTML = `<div class="text-slate-500 py-4 text-center">${esc(all.length ? tr("Ningún evento coincide con el filtro.", "No log entries match your filter.") : tr("Sin eventos recientes.", "No recent events."))}</div>`;
        return;
      }

      box.innerHTML = filtered.map((lg) => {
        const lv = String(lg.level || "INFO").toUpperCase();
        const cls = lv === "ERROR" ? "text-rose-400" : lv === "WARN" ? "text-amber-400" : lv === "TRADE" ? "text-emerald-400" : "text-sky-400";
        const ts = fmtLocalTs(lg.created_at, false);
        return `<div class="leading-relaxed border-b border-white/[0.04] pb-1"><span class="text-slate-500">${esc(ts)}</span> <span class="font-bold ${cls}">[${esc(lv)}]</span> <span class="text-slate-300">${esc(lg.message)}</span></div>`;
      }).join("");
    }

    async function writeTextToClipboard(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch {}
      }
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      let ok = false;
      try { ok = document.execCommand("copy"); } catch {}
      ta.remove();
      return ok;
    }

    function flashCopyBtnFeedback(btn, label) {
      if (!btn) return;
      const orig = btn.dataset.origLabel || btn.textContent;
      btn.dataset.origLabel = orig;
      btn.textContent = label;
      clearTimeout(btn._copyTimer);
      btn._copyTimer = setTimeout(() => { btn.textContent = orig; }, 2200);
    }

    async function copyAllTradesClipboard(modeOverride, btn) {
      const targetMode = modeOverride || STATE.mode || "live";
      if (btn) btn.disabled = true;
      try {
        // Sync latest Kalshi fills/settlements if LIVE before copying
        if (targetMode === "live") {
          await fetch("/api/trades/sync", { method: "POST" }).catch(() => {});
        }
        const r = await fetch(`/api/export/trades.csv?mode=${encodeURIComponent(targetMode)}`, { cache: "no-store" });
        const csvText = await r.text();
        const lineCount = Math.max(0, csvText.trim().split("\n").length - 1);
        const ok = await writeTextToClipboard(csvText);
        if (ok) {
          flashCopyBtnFeedback(btn, tr(`¡Copiado! (${lineCount})`, `Copied! (${lineCount})`));
          showToast(tr(`Historial ${targetMode.toUpperCase()} copiado al portapapeles (${lineCount} operaciones).`, `${targetMode.toUpperCase()} trade history copied to clipboard (${lineCount} rows).`), "ok");
        } else {
          showToast(tr("No se pudo acceder al portapapeles en este navegador.", "Could not access clipboard in this browser."), "err");
        }
      } catch {
        showToast(tr("Error de red copiando el historial.", "Network error copying trade history."), "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function copyAllLogsClipboard(btn) {
      if (btn) btn.disabled = true;
      try {
        const qs = new URLSearchParams();
        if (STATE.logLevel && STATE.logLevel !== "ALL") qs.set("level", STATE.logLevel);
        if (STATE.logQuery) qs.set("q", STATE.logQuery);
        const url = "/api/export/logs.csv" + (qs.toString() ? "?" + qs.toString() : "");
        const r = await fetch(url, { cache: "no-store" });
        const csvText = await r.text();
        const lineCount = Math.max(0, csvText.trim().split("\n").length - 1);
        const ok = await writeTextToClipboard(csvText);
        if (ok) {
          flashCopyBtnFeedback(btn, tr(`¡Copiado! (${lineCount})`, `Copied! (${lineCount})`));
          showToast(tr(`Bitácora de ejecución copiada al portapapeles (${lineCount} eventos).`, `Execution log copied to clipboard (${lineCount} entries).`), "ok");
        } else {
          showToast(tr("No se pudo acceder al portapapeles en este navegador.", "Could not access clipboard in this browser."), "err");
        }
      } catch {
        showToast(tr("Error de red copiando la bitácora.", "Network error copying logs."), "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function copyFullDiagnosticBundle(btn) {
      if (btn) btn.disabled = true;
      try {
        await fetch("/api/trades/sync", { method: "POST" }).catch(() => {});
        const [trRes, lgRes] = await Promise.all([
          fetch("/api/export/trades.csv?mode=live", { cache: "no-store" }),
          fetch("/api/export/logs.csv", { cache: "no-store" }),
        ]);
        const [tradesCsv, logsCsv] = await Promise.all([trRes.text(), lgRes.text()]);
        const trCount = Math.max(0, tradesCsv.trim().split("\n").length - 1);
        const lgCount = Math.max(0, logsCsv.trim().split("\n").length - 1);
        const bundle = [
          `=== KALSHI QUANT PRO · REPORTE LIVE + BITÁCORA (${new Date().toISOString()}) ===`,
          `Modo activo: ${STATE.mode.toUpperCase()} | Estrategia: ${STATE.strategyMode} | Modelo: ${STATE.probModel} | Multi-15m: ${STATE.multiSeriesScan ? "ON (" + STATE.enabledSeries.length + " series)" : "OFF"}`,
          "",
          `--- HISTORIAL DE OPERACIONES LIVE (${trCount} filas) ---`,
          tradesCsv.trim(),
          "",
          `--- BITÁCORA DE EJECUCIÓN (${lgCount} filas) ---`,
          logsCsv.trim(),
        ].join("\n");
        const ok = await writeTextToClipboard(bundle);
        if (ok) {
          flashCopyBtnFeedback(btn, tr(`¡Todo Copiado! (${trCount}+${lgCount})`, `All Copied! (${trCount}+${lgCount})`));
          showToast(tr(`Copiado completo: ${trCount} operaciones LIVE + ${lgCount} eventos de bitácora listos para pegar.`, `Copied all: ${trCount} LIVE trades + ${lgCount} log events ready to paste.`), "ok");
        } else {
          showToast(tr("No se pudo acceder al portapapeles.", "Clipboard access denied."), "err");
        }
      } catch {
        showToast(tr("Error copiando paquete completo LIVE + Bitácora.", "Error copying full LIVE + Logs bundle."), "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function exportFilteredLogs() {
      const qs = new URLSearchParams();
      if (STATE.logLevel && STATE.logLevel !== "ALL") qs.set("level", STATE.logLevel);
      if (STATE.logQuery) qs.set("q", STATE.logQuery);
      const url = "/api/export/logs.csv" + (qs.toString() ? "?" + qs.toString() : "");
      const a = document.createElement("a");
      a.href = url;
      a.download = "kalshi_logs.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast(tr("Exportando logs filtrados a CSV...", "Exporting filtered logs to CSV..."), "ok");
    }

    async function clearEventLogs() {
      await fetch("/logs/clear", { method: "POST" });
      STATE.logsCache = [];
      renderFilteredLogs();
      showToast(tr("Bitácora de logs limpiada.", "Execution logs cleared."), "ok");
    }

    function updateCredentialsUi(creds, hasActiveKeysOverride) {
      if (creds && typeof creds === "object") {
        STATE.credentials = { ...STATE.credentials, ...creds };
      }
      const c = STATE.credentials || {};
      const activeMode = String(c.active_mode || STATE.mode || "demo").toLowerCase() === "live" ? "live" : "demo";
      STATE.mode = activeMode;
      STATE.hasApiKeys =
        hasActiveKeysOverride !== undefined
          ? Boolean(hasActiveKeysOverride)
          : Boolean(activeMode === "live" ? c.live_configured : c.demo_configured);

      const sbVer = document.getElementById("sidebarVersionMode");
      if (sbVer) sbVer.textContent = `v${STATE.appVersion} · ${activeMode.toUpperCase()}`;

      const hdrBtn = document.getElementById("hdrModeSwitchBtn");
      const hdrDot = document.getElementById("hdrModeDot");
      const hdrTxt = document.getElementById("hdrModeText");
      if (hdrTxt) hdrTxt.textContent = activeMode.toUpperCase();
      if (hdrBtn) {
        hdrBtn.className =
          "inline-flex items-center gap-1 px-2 py-1 rounded-lg border font-mono text-[10px] sm:text-[11px] font-bold transition-colors cursor-pointer shrink-0 whitespace-nowrap " +
          (activeMode === "live"
            ? "bg-amber-500/20 hover:bg-amber-500/30 border-amber-400/50 text-amber-200"
            : "bg-sky-500/15 hover:bg-sky-500/25 border-sky-400/40 text-sky-200");
      }
      if (hdrDot) {
        hdrDot.className = "h-1.5 w-1.5 rounded-full " + (activeMode === "live" ? "bg-amber-400 animate-pulse" : "bg-sky-400");
      }

      const modeSel = document.getElementById("cfg_mode");
      if (modeSel && document.activeElement !== modeSel) modeSel.value = activeMode;

      const copyModeBtn = document.getElementById("btnCopyModeTrades");
      if (copyModeBtn && !copyModeBtn.disabled) {
        copyModeBtn.textContent = `${tr("Copiar", "Copy")} ${activeMode.toUpperCase()}`;
      }

      // Update DEMO card badge & controls
      const demoOk = Boolean(c.demo_configured);
      const demoBadge = document.getElementById("demoKeyStatusBadge");
      if (demoBadge) {
        demoBadge.textContent = demoOk
          ? `${tr("✓ Guardada", "✓ Saved")}${c.demo_key_masked ? " · " + c.demo_key_masked : ""}`
          : tr("Sin configurar", "Not configured");
        demoBadge.className =
          "px-2 py-0.5 rounded-md font-mono text-[10px] font-bold border " +
          (demoOk
            ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
            : "bg-white/[0.04] border-white/15 text-slate-400");
      }
      const demoIdInp = document.getElementById("cfg_demo_api_key_id");
      if (demoIdInp) {
        demoIdInp.placeholder = demoOk
          ? tr(
              `ID DEMO cifrada guardada (${c.demo_key_masked || "✓"}) — pega otra solo para reemplazarla`,
              `Encrypted DEMO ID saved (${c.demo_key_masked || "✓"}) — paste a new one only to replace it`
            )
          : "ej. 9a1b2c3d-demo-....";
      }
      const demoPemTa = document.getElementById("cfg_demo_private_key_pem");
      if (demoPemTa) {
        demoPemTa.placeholder = demoOk
          ? tr("Clave DEMO cifrada ya guardada — pega otra solo si deseas reemplazarla", "Encrypted DEMO key already saved — paste a new one only to replace it")
          : "-----BEGIN RSA PRIVATE KEY----- ...";
      }
      document.getElementById("btnClearDemoKeys")?.classList.toggle("hidden", !demoOk);
      document.getElementById("btnActivateDemoNow")?.classList.toggle("hidden", activeMode === "demo");
      const cardDemo = document.getElementById("cardApiDemo");
      if (cardDemo) {
        cardDemo.className = "rounded-xl bg-[#090E1A] border p-4 space-y-3 " + (activeMode === "demo" ? "border-sky-400/55" : "border-white/10");
      }

      // Update LIVE card badge & controls
      const liveOk = Boolean(c.live_configured);
      const liveBadge = document.getElementById("liveKeyStatusBadge");
      if (liveBadge) {
        liveBadge.textContent = liveOk
          ? `${tr("✓ Guardada", "✓ Saved")}${c.live_key_masked ? " · " + c.live_key_masked : ""}`
          : tr("Sin configurar", "Not configured");
        liveBadge.className =
          "px-2 py-0.5 rounded-md font-mono text-[10px] font-bold border " +
          (liveOk
            ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
            : "bg-white/[0.04] border-white/15 text-slate-400");
      }
      const liveIdInp = document.getElementById("cfg_live_api_key_id");
      if (liveIdInp) {
        liveIdInp.placeholder = liveOk
          ? tr(
              `ID LIVE cifrada guardada (${c.live_key_masked || "✓"}) — pega otra solo para reemplazarla`,
              `Encrypted LIVE ID saved (${c.live_key_masked || "✓"}) — paste a new one only to replace it`
            )
          : "ej. 7f8e9d0c-live-....";
      }
      const livePemTa = document.getElementById("cfg_live_private_key_pem");
      if (livePemTa) {
        livePemTa.placeholder = liveOk
          ? tr("Clave LIVE cifrada ya guardada — pega otra solo si deseas reemplazarla", "Encrypted LIVE key already saved — paste a new one only to replace it")
          : "-----BEGIN RSA PRIVATE KEY----- ...";
      }
      document.getElementById("btnClearLiveKeys")?.classList.toggle("hidden", !liveOk);
      document.getElementById("btnActivateLiveNow")?.classList.toggle("hidden", activeMode === "live");
      const cardLive = document.getElementById("cardApiLive");
      if (cardLive) {
        cardLive.className = "rounded-xl bg-[#090E1A] border p-4 space-y-3 " + (activeMode === "live" ? "border-amber-400/60" : "border-white/10");
      }

      // Sync API Banner visibility and tailored message
      const apiBanner = document.getElementById("apiBanner");
      const apiBannerMsg = document.getElementById("apiBannerMsg");
      if (apiBannerMsg) {
        apiBannerMsg.textContent =
          activeMode === "live"
            ? tr(
                "Conecta tu API Key ID y Clave Privada PEM de LIVE (Dinero Real) en Configuración & API para operar en vivo.",
                "Connect your LIVE (Real Money) Kalshi API Key ID and Private PEM Key in Settings & API to trade live."
              )
            : tr(
                "Conecta tu API Key ID y Clave Privada PEM de Kalshi (Demo o Live) para habilitar ejecución automática y órdenes en vivo.",
                "Connect your Kalshi API Key ID and Private PEM Key (Demo or Live) to enable auto-trading and live orders."
              );
      }
      if (apiBanner) {
        const hideApiBannerView =
          STATE.view === "config" ||
          STATE.view === "apis" ||
          (typeof isCoinbaseView === "function"
            ? isCoinbaseView(STATE.view)
            : STATE.view === "portfolio" ||
              STATE.view === "coinbase" ||
              STATE.view === "coinbase-charts" ||
              STATE.view === "coinbase-analytics");
        apiBanner.classList.toggle("hidden", hideApiBannerView || Boolean(STATE.hasApiKeys));
      }
    }

    function onCfgModeSelectChange() {
      const sel = document.getElementById("cfg_mode")?.value || "demo";
      const totpWrap = document.getElementById("cfgTotpLiveWrap");
      if (totpWrap) {
        totpWrap.classList.toggle("hidden", !(STATE.totpEnabled && STATE.mode !== "live" && sel === "live"));
      }
    }

    function openMode2faModal() {
      const m = document.getElementById("modeSwitch2faModal");
      const inp = document.getElementById("modalLiveTotpInput");
      if (!m) return;
      if (inp) inp.value = "";
      m.classList.remove("hidden");
      m.classList.add("flex");
      setTimeout(() => inp?.focus(), 40);
    }

    function closeMode2faModal() {
      const m = document.getElementById("modeSwitch2faModal");
      if (!m) return;
      m.classList.add("hidden");
      m.classList.remove("flex");
    }

    async function submitMode2faModal() {
      const code = String(document.getElementById("modalLiveTotpInput")?.value || "").trim();
      if (!/^\d{6}$/.test(code)) {
        showToast(tr("Ingresa los 6 dígitos de tu app Authenticator.", "Enter the 6-digit code from your Authenticator app."), "warn");
        return;
      }
      await quickSwitchEnvironment("live", code);
    }

    function onHeaderModePillClick() {
      const nextMode = STATE.mode === "live" ? "demo" : "live";
      quickSwitchEnvironment(nextMode);
    }

    async function quickSwitchEnvironment(targetMode, totpCode = "") {
      const next = String(targetMode || "").toLowerCase() === "live" ? "live" : "demo";
      const creds = STATE.credentials || {};
      const isConfigured = next === "live" ? Boolean(creds.live_configured) : Boolean(creds.demo_configured);

      if (!isConfigured) {
        switchView("apis");
        const focusEl = document.getElementById(next === "live" ? "cfg_live_api_key_id" : "cfg_demo_api_key_id");
        setTimeout(() => focusEl?.focus(), 60);
        showToast(
          next === "live"
            ? tr("Configura primero tu API de LIVE (Dinero Real) aquí; quedará guardada junto a tu API DEMO.", "Configure your LIVE (Real Money) API here first; it will stay saved alongside your DEMO API.")
            : tr("Configura primero tu API de DEMO aquí; quedará guardada junto a tu API LIVE.", "Configure your DEMO API here first; it will stay saved alongside your LIVE API."),
          "info"
        );
        return;
      }

      if (next === "live" && STATE.mode !== "live" && STATE.totpEnabled && !totpCode) {
        const inlineCode = String(document.getElementById("cfg_totp_code_live")?.value || "").trim();
        if (/^\d{6}$/.test(inlineCode)) {
          totpCode = inlineCode;
        } else {
          openMode2faModal();
          return;
        }
      }

      try {
        const r = await fetch("/api/mode/switch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: next, totp_code: totpCode || undefined }),
        });
        const j = await r.json();
        if (!j.ok) {
          if (j.needs_keys) {
            switchView("config");
            showToast(j.error || tr("Configura las claves de este entorno primero.", "Configure keys for this environment first."), "warn");
            return;
          }
          if (j.needs_totp && !totpCode) {
            openMode2faModal();
            return;
          }
          showToast(j.error || tr("No se pudo cambiar el entorno.", "Could not switch environment."), "err");
          return;
        }
        closeMode2faModal();
        updateCredentialsUi(j.credentials, j.has_api_keys);
        if (j.balance != null) {
          document.getElementById("hdrBalance").textContent = "$" + Number(j.balance).toFixed(2);
        } else {
          document.getElementById("hdrBalance").textContent = "--";
        }
        showToast(
          next === "live"
            ? tr("Entorno cambiado a LIVE (Dinero Real). Tu API DEMO sigue guardada.", "Switched to LIVE (Real Money). Your DEMO API remains saved.")
            : tr("Entorno cambiado a DEMO (Práctica). Tu API LIVE sigue guardada.", "Switched to DEMO (Practice). Your LIVE API remains saved."),
          "ok"
        );
        pollCopilot(true);
        pollLive();
        if (STATE.view === "analytics") loadAnalytics();
      } catch {
        showToast(tr("Error de red cambiando de entorno.", "Network error switching environment."), "err");
      }
    }

    async function clearSavedApiKeys(targetMode, btn) {
      const m = targetMode === "live" ? "live" : "demo";
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        const orig = btn.textContent;
        btn.dataset.origLabel = orig;
        btn.textContent = tr("¿Confirmar?", "Confirm?");
        btn.className = "px-2.5 py-1 rounded bg-rose-600 text-white text-[11px] font-bold cursor-pointer";
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = btn.dataset.origLabel || orig;
            btn.className = "px-2.5 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[11px] font-semibold cursor-pointer";
          }
        }, 4000);
        return;
      }
      if (btn) btn.dataset.armed = "0";
      const totpCode = m === "live" && STATE.totpEnabled
        ? String(document.getElementById("cfg_totp_code_live")?.value || "").trim()
        : "";
      try {
        const r = await fetch("/api/api-keys/clear", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target_mode: m, totp_code: totpCode || undefined }),
        });
        const j = await r.json();
        if (!j.ok) {
          if (j.needs_totp) {
            document.getElementById("cfgTotpLiveWrap")?.classList.remove("hidden");
            document.getElementById("cfg_totp_code_live")?.focus();
          }
          showToast(j.error || tr("No se pudieron borrar las claves.", "Could not clear keys."), "err");
          return;
        }
        if (m === "live") {
          const i = document.getElementById("cfg_live_api_key_id");
          const p = document.getElementById("cfg_live_private_key_pem");
          if (i) i.value = "";
          if (p) p.value = "";
        } else {
          const i = document.getElementById("cfg_demo_api_key_id");
          const p = document.getElementById("cfg_demo_private_key_pem");
          if (i) i.value = "";
          if (p) p.value = "";
        }
        updateCredentialsUi(j.credentials, j.has_api_keys);
        showToast(
          tr(`Credenciales ${m.toUpperCase()} eliminadas (el otro entorno sigue intacto).`, `${m.toUpperCase()} credentials cleared (the other environment remains intact).`),
          "info"
        );
        pollLive();
      } catch {
        showToast(tr("Error de red eliminando credenciales.", "Network error clearing credentials."), "err");
      }
    }

    async function testKalshiConnection(targetMode) {
      const m = String(targetMode || document.getElementById("cfg_mode")?.value || STATE.mode || "demo").toLowerCase() === "live" ? "live" : "demo";
      const isLive = m === "live";
      const btn = document.getElementById(isLive ? "btnTestConnLive" : "btnTestConnDemo");
      const box = document.getElementById(isLive ? "connTestResultLive" : "connTestResultDemo");
      const keyInput = document.getElementById(isLive ? "cfg_live_api_key_id" : "cfg_demo_api_key_id");
      const pemInput = document.getElementById(isLive ? "cfg_live_private_key_pem" : "cfg_demo_private_key_pem");

      if (btn) {
        btn.disabled = true;
        btn.textContent = tr("Probando...", "Testing...");
      }
      const t0 = performance.now();
      try {
        const r = await fetch("/api/test-connection", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: m,
            api_key_id: keyInput?.value || "",
            private_key_pem: pemInput?.value || "",
            save_if_valid: true,
          }),
        });
        const j = await r.json();
        const ms = Math.round(performance.now() - t0);
        if (j.ok) {
          if (pemInput) pemInput.value = "";
          if (j.credentials) updateCredentialsUi(j.credentials, j.has_api_keys);
          const savedTag = j.saved ? tr(" · Guardada permanentemente ✓", " · Saved permanently ✓") : tr(" · Guardada ✓", " · Saved ✓");
          setInlineNotice(
            box,
            "ok",
            tr(
              `Conexión ${m.toUpperCase()} exitosa · Saldo: $${Number(j.balance || 0).toFixed(2)} · ${ms}ms${savedTag}`,
              `${m.toUpperCase()} connection succeeded · Balance: $${Number(j.balance || 0).toFixed(2)} · ${ms}ms${savedTag}`
            )
          );
          showToast(
            tr(`API ${m.toUpperCase()} verificada y guardada ($${Number(j.balance || 0).toFixed(2)}).`, `${m.toUpperCase()} API verified and saved ($${Number(j.balance || 0).toFixed(2)}).`),
            "ok"
          );
        } else {
          setInlineNotice(box, "err", j.error || tr("Conexión rechazada", "Connection rejected"));
        }
      } catch {
        setInlineNotice(box, "err", tr("Error de red probando conexión.", "Network error testing connection."));
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = isLive ? tr("Probar y Guardar LIVE", "Test & Save LIVE") : tr("Probar y Guardar DEMO", "Test & Save DEMO");
        }
      }
    }

    // ================= LIVE POLLING (DEDUPED) =================

    function applyHudSpacerHeight(rawH) {
      const sp = document.getElementById("stickyHudSpacer");
      if (!sp) return;
      const h = Math.max(48, Math.round(Number(rawH) || 86));
      if (Math.abs(h - (STATE.lastHudHeight || 0)) < 1) return;
      STATE.lastHudHeight = h;
      sp.style.height = h + "px";
      document.documentElement.style.setProperty("--hud-offset", (h + 14) + "px");
    }

    function syncFixedHudSpacer() {
      if (STATE.hudSpacerRaf) return;
      STATE.hudSpacerRaf = requestAnimationFrame(() => {
        STATE.hudSpacerRaf = 0;
        const hud = document.getElementById("stickyTelemetryHud");
        if (!hud) return;
        applyHudSpacerHeight(hud.offsetHeight || 86);
      });
    }

    function onStickyPosChipClick(seriesTicker, ev) {
      if (ev && ev.target && ev.target.closest("button[data-close-chip]")) return;
      if (seriesTicker && seriesTicker !== STATE.series) {
        switchSeries(seriesTicker);
      }
    }

    function quickCloseStickyPosition(ticker, btn, ev) {
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      if (btn && btn.dataset.armed !== "1") {
        btn.dataset.armed = "1";
        btn.textContent = tr("¿Cerrar?", "Close?");
        btn.className = "ml-0.5 px-1.5 py-0.5 rounded bg-rose-600 text-white font-mono text-[9px] font-bold cursor-pointer shrink-0";
        setTimeout(() => {
          if (btn && btn.dataset.armed === "1") {
            btn.dataset.armed = "0";
            btn.textContent = "✕";
            btn.className = "ml-0.5 px-1.5 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/30 border border-rose-500/30 text-rose-300 font-mono text-[9px] font-bold cursor-pointer shrink-0";
          }
        }, 3500);
        return;
      }
      if (btn) {
        btn.dataset.armed = "0";
        btn.disabled = true;
        btn.textContent = "...";
      }
      closePosition(ticker);
    }

    function renderOpenPositions(positions, md) {
      const box = document.getElementById("openPositionsList");
      const stickyStripEl = document.getElementById("stickyPositionsStrip");
      const stickyCardsEl = document.getElementById("stickyPosCards");
      document.getElementById("openPosCountBadge").textContent = String(positions.length);
      document.getElementById("navPosCount").textContent = String(positions.length);
      const stickyCntEl = document.getElementById("hdrStickyPosCount");
      const stickyUpnlEl = document.getElementById("hdrStickyUpnl");
      const stickyPillEl = document.getElementById("hdrOpenPosPill");
      if (stickyCntEl) stickyCntEl.textContent = String(positions.length);
      const closeAllBtn = document.getElementById("btnCloseAllPos");
      if (closeAllBtn) closeAllBtn.classList.toggle("hidden", positions.length === 0);

      const quoteSrc = (md && md.ticker) ? md : (STATE.copilot?.ticker ? STATE.copilot : md);
      const resolveCurBid = (p) => {
        const qMap = STATE.copilot?.quotes_by_ticker || STATE.live?.quotes_by_ticker || {};
        const perTk = qMap[p.ticker];
        return perTk
          ? (p.side === "yes" ? perTk.yes_bid : perTk.no_bid)
          : (quoteSrc?.ticker === p.ticker ? (p.side === "yes" ? quoteSrc.yes_bid : quoteSrc.no_bid) : null);
      };

      // Compute aggregate live unrealized PnL for the always-visible sticky bar
      if (stickyUpnlEl) {
        if (!positions.length) {
          stickyUpnlEl.textContent = "$0.00";
          stickyUpnlEl.className = "text-slate-400";
          if (stickyPillEl) stickyPillEl.className = "inline-flex items-center gap-1.5 px-2 py-0.5 rounded border bg-white/[0.03] hover:bg-white/[0.07] border-white/[0.09] cursor-pointer transition-colors";
        } else {
          let sumUpnl = 0;
          let anyQuoted = false;
          for (const p of positions) {
            const curB = resolveCurBid(p);
            if (curB != null) {
              anyQuoted = true;
              sumUpnl += ((curB - p.entry_cents) * p.contracts) / 100;
            }
          }
          if (!anyQuoted) {
            stickyUpnlEl.textContent = "--";
            stickyUpnlEl.className = "text-slate-400";
          } else {
            stickyUpnlEl.textContent = `${sumUpnl >= 0 ? "+" : "-"}$${Math.abs(sumUpnl).toFixed(2)}`;
            stickyUpnlEl.className = sumUpnl > 0.004 ? "text-emerald-400 font-bold" : sumUpnl < -0.004 ? "text-rose-400 font-bold" : "text-slate-300 font-bold";
            if (stickyPillEl) {
              stickyPillEl.className =
                "inline-flex items-center gap-1.5 px-2 py-0.5 rounded border cursor-pointer transition-colors " +
                (sumUpnl > 0.004
                  ? "bg-emerald-500/10 hover:bg-emerald-500/20 border-emerald-500/35"
                  : sumUpnl < -0.004
                  ? "bg-rose-500/10 hover:bg-rose-500/20 border-rose-500/35"
                  : "bg-sky-500/10 hover:bg-sky-500/20 border-sky-500/30");
            }
          }
        }
      }

      syncChartDragTpBar(positions, quoteSrc);

      if (!positions.length) {
        if (STATE.lastOpenPosSig === "__EMPTY__") return;
        STATE.lastOpenPosSig = "__EMPTY__";
        if (stickyStripEl && !stickyStripEl.classList.contains("hidden")) {
          stickyStripEl.classList.add("hidden");
          syncFixedHudSpacer();
        }
        if (stickyCardsEl) stickyCardsEl.innerHTML = "";
        box.innerHTML = `<div class="text-slate-500 py-3 text-center">${esc(tr("Sin posiciones abiertas en este momento.", "No open positions right now."))}</div>`;
        return;
      }

      if (stickyStripEl && stickyStripEl.classList.contains("hidden")) {
        stickyStripEl.classList.remove("hidden");
        syncFixedHudSpacer();
      }

      const formatStickyChipLive = (p) => {
        const curBid = resolveCurBid(p);
        if (curBid == null) {
          return `<span class="text-slate-400">${p.entry_cents}¢</span><span class="text-slate-500 ml-1">--</span>`;
        }
        const diff = curBid - p.entry_cents;
        const usd = (diff * p.contracts) / 100;
        const cls = usd > 0.004 ? "text-emerald-400" : usd < -0.004 ? "text-rose-400" : "text-slate-200";
        const pnlStr = `${usd >= 0 ? "+" : "-"}$${Math.abs(usd).toFixed(2)}`;
        return `<span class="text-slate-400">${p.entry_cents}¢→<strong class="text-slate-200">${curBid}¢</strong></span><span class="${cls} font-extrabold ml-1.5">${pnlStr}</span>`;
      };

      const formatUpnl = (p) => {
        const curBid = resolveCurBid(p);
        if (curBid == null) return '<span class="text-slate-500">--</span>';
        const diff = curBid - p.entry_cents;
        const usd = (diff * p.contracts) / 100;
        const mktVal = (curBid * p.contracts) / 100;
        const roiPct = p.entry_cents > 0 ? (diff / p.entry_cents) * 100 : 0;
        const cls = usd >= 0 ? "text-emerald-400" : "text-rose-400";
        return `<span class="text-slate-400 mr-1.5">Val $${mktVal.toFixed(2)} (Bid $${(curBid / 100).toFixed(2)})</span><span class="${cls} font-bold">${usd >= 0 ? "+" : ""}$${usd.toFixed(2)} (${roiPct >= 0 ? "+" : ""}${roiPct.toFixed(1)}%)</span>`;
      };

      const sig = positions
        .map((p) => `${p.ticker}:${p.side}:${p.contracts}:${p.entry_cents}:${p.tp_order_id || ""}:${p.tp_price || ""}:${p.is_endgame ? 1 : 0}:${p.runner_100c ? 1 : 0}:${p.scale_out_50 ? 1 : 0}:${p.external ? 1 : 0}`)
        .join("|");

      const activeId = document.activeElement?.id || "";
      const typingInTp = activeId.startsWith("tpIn_");

      // Fast in-place PnL update in BOTH sticky top strip and Command Center panel without stealing focus or scroll
      if (sig === STATE.lastOpenPosSig || typingInTp) {
        for (const p of positions) {
          const safeKey = p.ticker.replace(/[^a-zA-Z0-9_]/g, "_");
          const pnlEl = document.getElementById("posUpnl_" + safeKey);
          if (pnlEl) pnlEl.innerHTML = formatUpnl(p);
          const stickyLiveEl = document.getElementById("stickyPosLive_" + safeKey);
          if (stickyLiveEl) stickyLiveEl.innerHTML = formatStickyChipLive(p);
        }
        if (sig === STATE.lastOpenPosSig) return;
      }

      STATE.lastOpenPosSig = sig;

      if (stickyCardsEl) {
        stickyCardsEl.innerHTML = positions.map((p) => {
          const safeKey = p.ticker.replace(/[^a-zA-Z0-9_]/g, "_");
          const seriesPrefix = String(p.ticker || "").split("-")[0].toUpperCase();
          const catItem = KALSHI_15M_CATALOG.find((x) => x.ticker === seriesPrefix);
          const shortAsset = catItem?.shortLabel || seriesPrefix.replace(/^KX|15M$/g, "") || p.ticker;
          const investedUsd = (p.contracts * p.entry_cents) / 100;
          const sideCls = p.side === "yes" ? "text-emerald-400" : "text-rose-400";
          const targetBadge = p.is_endgame
            ? `<span class="px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 text-[9px] font-bold">100¢</span>`
            : p.runner_100c
            ? `<span class="px-1 py-0.2 rounded bg-emerald-500/20 text-emerald-300 text-[9px] font-bold">RUNNER 100¢</span>`
            : p.scale_out_50 && p.tp_price
            ? `<span class="px-1 py-0.2 rounded bg-sky-500/15 text-sky-300 text-[9px] font-semibold">50%@${p.tp_price}¢+100¢</span>`
            : p.tp_price
            ? `<span class="px-1 py-0.2 rounded bg-sky-500/15 text-sky-300 text-[9px] font-semibold">TP ${p.tp_price}¢</span>`
            : "";
          const manBadge = p.external
            ? `<span class="px-1 py-0.2 rounded bg-white/10 text-slate-300 text-[9px] font-bold">M</span>`
            : "";
          const halfStickyBtn =
            Number(p.contracts) >= 2 && !p.runner_100c
              ? `<button type="button" data-close-chip="1" onclick="partialClosePos('${esc(p.ticker)}', this, event)" class="ml-0.5 px-1.5 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/30 border border-amber-500/30 text-amber-200 font-mono text-[9px] font-bold cursor-pointer shrink-0" title="${esc(tr("Vender 50% ahora y dejar 50% gratis hacia 100¢", "Sell 50% now and ride 50% free to 100¢"))}">50%</button>`
              : "";
          return `<div onclick="onStickyPosChipClick('${esc(seriesPrefix)}', event)" class="inline-flex items-center gap-1.5 rounded-lg bg-[#0C1426] hover:bg-[#111C33] border border-white/[0.11] px-2.5 py-1 font-mono text-[10px] sm:text-[11px] tabular-nums shrink-0 cursor-pointer transition-colors" title="${esc(p.ticker)} — ${esc(tr("clic para ver mercado sin perder tu posición en pantalla", "click to view market without losing your scroll position"))}">
            <span class="font-extrabold text-white">${esc(shortAsset)}</span>
            <span class="font-bold ${sideCls}">${Number(p.contracts).toLocaleString("en-US")}× ${esc(String(p.side || "").toUpperCase())}</span>
            <span class="text-slate-400 hidden sm:inline">$${investedUsd.toFixed(2)}</span>
            <span class="text-slate-600">·</span>
            <span id="stickyPosLive_${safeKey}" class="inline-flex items-center">${formatStickyChipLive(p)}</span>
            ${targetBadge}
            ${manBadge}
            ${halfStickyBtn}
            <button type="button" data-close-chip="1" onclick="quickCloseStickyPosition('${esc(p.ticker)}', this, event)" class="ml-0.5 px-1.5 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/30 border border-rose-500/30 text-rose-300 font-mono text-[9px] font-bold cursor-pointer shrink-0" title="${esc(tr("Cerrar esta posición", "Close this position"))}">✕</button>
          </div>`;
        }).join("");
      }
      box.innerHTML = positions.map((p) => {
        const safeKey = p.ticker.replace(/[^a-zA-Z0-9_]/g, "_");
        const safeId = "tpIn_" + safeKey;
        const curTpVal = p.tp_price || Math.min(99, p.entry_cents + 15);
        const investedUsd = (p.contracts * p.entry_cents) / 100;
        const tpProfitUsd = ((curTpVal - p.entry_cents) * p.contracts) / 100;
        const manualBadge = p.external
          ? `<span class="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[9px] font-bold">MANUAL</span>`
          : "";
        const runnerBadge = p.runner_100c
          ? `<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 text-[9px] font-bold">🏃 RUNNER GRATIS → 100¢ (BE)</span>`
          : p.scale_out_50 && p._tp_order_contracts
          ? `<span class="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/35 text-amber-200 text-[9px] font-semibold">TP1 ${p._tp_order_contracts}× + Runner 100¢</span>`
          : "";
        const partialBtn =
          Number(p.contracts) >= 2
            ? `<button type="button" onclick="partialClosePos('${esc(p.ticker)}', this)" class="px-2.5 py-1 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-200 text-[11px] font-semibold cursor-pointer" title="${esc(tr("Vender 50% al Bid actual y dejar el otro 50% protegido hacia 100¢", "Sell 50% at current Bid and let 50% ride to 100¢"))}">
                ${esc(tr("Cerrar 50%", "Close 50%"))}
              </button>`
            : "";
        return `<div class="rounded-lg bg-[#090D16] border border-white/[0.07] p-3 space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2 font-mono">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-bold ${p.side === "yes" ? "text-emerald-400" : "text-rose-400"}">${Number(p.contracts).toLocaleString("en-US")}× ${p.side.toUpperCase()}</span>
              <span class="text-white font-bold text-[11px]">$${investedUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
              <span class="text-slate-400 text-[11px]">@ $${(p.entry_cents / 100).toFixed(2)} (${p.entry_cents}¢)</span>
              <span class="text-slate-500 text-[10px]">${esc(p.ticker)}</span>
              ${manualBadge}
              ${runnerBadge}
            </div>
            <div id="posUpnl_${safeKey}" class="tabular-nums text-[11px]">${formatUpnl(p)}</div>
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.05]">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-[11px] font-mono text-slate-400">TP ¢:</span>
              <input id="${safeId}" type="text" inputmode="numeric" autocomplete="off" value="${curTpVal}" class="w-16 bg-[#101725] border border-white/15 rounded px-2 py-1 text-xs font-mono text-white tabular-nums outline-none focus:border-sky-400" />
              <span class="text-[10px] font-mono text-emerald-300 tabular-nums">(${tpProfitUsd >= 0 ? "+" : ""}$${tpProfitUsd.toFixed(2)})</span>
              <button type="button" onclick="updatePositionTp('${esc(p.ticker)}', '${safeId}')" class="px-2.5 py-1 rounded bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-200 text-[11px] font-semibold cursor-pointer">
                ${p.tp_order_id ? esc(tr("Actualizar TP", "Update TP")) : esc(tr("Poner TP", "Set TP"))}
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              ${partialBtn}
              <button type="button" onclick="reversePositionNow('${esc(p.ticker)}', this)" class="px-2.5 py-1 rounded bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-200 text-[11px] font-semibold cursor-pointer" title="${esc(tr("Cerrar este lado ahora y abrir al instante el lado opuesto al Ask actual", "Close this side now and immediately open the opposite side at live Ask"))}">
                ${esc(tr("⇄ Invertir", "⇄ Reverse"))}
              </button>
              <button type="button" onclick="closePosition('${esc(p.ticker)}')" class="px-3 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-[11px] font-semibold cursor-pointer">
                ${esc(tr("Cerrar Ahora", "Close Now"))}
              </button>
            </div>
          </div>
        </div>`;
      }).join("");
    }

    function renderRestingOrders(orders) {
      const box = document.getElementById("restingOrdersList");
      if (!orders.length) {
        box.innerHTML = `<div class="text-slate-500 py-3 text-center">${esc(tr("Sin órdenes resting pendientes en Kalshi.", "No pending resting orders on Kalshi."))}</div>`;
        return;
      }

      box.innerHTML = orders.map((o) => {
        const isEditing = STATE.editingOrderId === o.order_id;
        const sideCls = o.side === "yes" ? "text-emerald-400" : "text-rose-400";
        const pxNum = Number(o.price);
        const ordUsd = Number.isFinite(pxNum) ? ((Number(o.count || 0) * pxNum) / 100) : null;
        const editRow = isEditing
          ? `<div class="mt-2 pt-2 border-t border-white/[0.06] flex flex-wrap items-center gap-2">
               <label class="text-[10px] font-mono text-slate-400">${esc(tr("Precio ¢", "Price ¢"))}</label>
               <input id="amendPx_${esc(o.order_id)}" type="text" inputmode="numeric" autocomplete="off" value="${o.price === '?' ? 50 : o.price}" class="w-16 bg-[#101725] border border-sky-400/50 rounded px-2 py-1 text-xs font-mono text-white tabular-nums" />
               <label class="text-[10px] font-mono text-slate-400">${esc(tr("Cant", "Qty"))}</label>
               <input id="amendQty_${esc(o.order_id)}" type="text" inputmode="numeric" autocomplete="off" value="${o.count}" class="w-24 bg-[#101725] border border-sky-400/50 rounded px-2 py-1 text-xs font-mono text-white tabular-nums" />
               <button type="button" onclick="saveAmendOrder('${esc(o.order_id)}')" class="px-2.5 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-[#04140c] text-[11px] font-bold cursor-pointer">${esc(tr("Guardar", "Save"))}</button>
               <button type="button" onclick="toggleEditOrder('${esc(o.order_id)}')" class="px-2 py-1 rounded bg-white/[0.05] text-slate-300 text-[11px] cursor-pointer">${esc(tr("Cerrar", "Close"))}</button>
             </div>`
          : "";

        return `<div class="rounded-lg bg-[#090D16] border border-white/[0.07] p-2.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="font-mono text-[11px] flex flex-wrap items-center gap-2 min-w-0">
              <span class="uppercase text-slate-400">${esc(o.action)}</span>
              <span class="font-bold ${sideCls}">${Number(o.count || 0).toLocaleString("en-US")}× ${esc(o.side).toUpperCase()}</span>
              <span class="text-white font-bold tabular-nums">${ordUsd != null ? `$${ordUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ` : ""}@ $${Number.isFinite(pxNum) ? (pxNum / 100).toFixed(2) : "?"} (${o.price}¢)</span>
              <span class="text-slate-500 truncate">${esc(o.ticker)}</span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" onclick="toggleEditOrder('${esc(o.order_id)}')" class="px-2 py-1 rounded bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-200 text-[11px] font-semibold cursor-pointer">${esc(tr("Editar", "Edit"))}</button>
              <button type="button" onclick="cancelSingleOrder('${esc(o.order_id)}', '${esc(o.ticker)}', ${o.exchange_index ?? -1})" class="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/30 text-rose-300 text-[11px] font-semibold cursor-pointer">${esc(tr("Cancelar", "Cancel"))}</button>
            </div>
          </div>
          ${editRow}
        </div>`;
      }).join("");
    }

    async function pollCopilot(force = false) {
      if (STATE.pollCopilotBusy && !force) return;
      if (!canRunBackgroundNetPoll(force)) return;
      STATE.pollCopilotBusy = true;
      try {
        const url = force ? "/api/copilot/state?force=1" : "/api/copilot/state";
        const r = await fetch(url, { cache: "no-store" });
        if (r.status === 401) { window.location.href = "/login"; return; }
        const j = await r.json();
        markNetPollSuccess();
        if (!j.ok) return;
        STATE.copilot = j;

        if (j.ticker) document.getElementById("hdrTicker").textContent = j.ticker;
        if (j.balance != null) document.getElementById("hdrBalance").textContent = "$" + Number(j.balance).toFixed(2);
        if (j.kalshi_latency_ms != null) document.getElementById("hdrLatency").textContent = j.kalshi_latency_ms + " ms";
        // Immediately sync Kalshi's authoritative floor_strike to header + TradingView chart Target line (instant 15m rollover sync)
        if (String(j.series || "").trim().toUpperCase() === String(STATE.series || "").trim().toUpperCase()) {
          applyAuthoritativeStrike(j.target_price, {
            series: j.series,
            decimals: j.target_decimals,
            yesIsAbove: j.yes_is_above ?? true,
            isTbd: Boolean(j.ticker && j.target_price == null),
          });
        }

        document.getElementById("qYesBid").textContent = j.yes_bid ?? "--";
        document.getElementById("qYesAsk").textContent = j.yes_ask ?? "--";
        document.getElementById("qNoBid").textContent = j.no_bid ?? "--";
        document.getElementById("qNoAsk").textContent = j.no_ask ?? "--";

        const spr = j.yes_ask != null && j.yes_bid != null ? Math.max(0, j.yes_ask - j.yes_bid) : null;
        document.getElementById("bookSpreadTxt").textContent = spr != null ? `Spread ${spr}¢ ($${(spr / 100).toFixed(2)})` : "Spread --¢";

        const yesLv = j.book?.yes || [];
        const noLv = j.book?.no || [];
        const fmtBookLv = (px, qty) => {
          const usd = (Number(px) * Number(qty)) / 100;
          const usdStr = usd >= 100 ? `$${Math.round(usd).toLocaleString("en-US")}` : `$${usd.toFixed(0)}`;
          return `<span>$${(Number(px) / 100).toFixed(2)} (${px}¢)</span><span>${Number(qty).toLocaleString("en-US")} · <strong>${usdStr}</strong></span>`;
        };
        document.getElementById("bookYesRows").innerHTML = yesLv.length
          ? yesLv.map(([px, qty]) => `<button type="button" onclick="clickBookLevel('yes', ${px})" class="w-full flex justify-between px-2 py-1 rounded bg-emerald-500/[0.07] hover:bg-emerald-500/15 text-emerald-300 cursor-pointer">${fmtBookLv(px, qty)}</button>`).join("")
          : `<div class="text-slate-600 py-1">${esc(tr("Sin profundidad", "No depth"))}</div>`;
        document.getElementById("bookNoRows").innerHTML = noLv.length
          ? noLv.map(([px, qty]) => `<button type="button" onclick="clickBookLevel('no', ${px})" class="w-full flex justify-between px-2 py-1 rounded bg-rose-500/[0.07] hover:bg-rose-500/15 text-rose-300 cursor-pointer">${fmtBookLv(px, qty)}</button>`).join("")
          : `<div class="text-slate-600 py-1">${esc(tr("Sin profundidad", "No depth"))}</div>`;

        // Instant sub-second L2 Flow Meter update from Copilot orderbook levels
        if (yesLv.length || noLv.length) {
          let yTot = 0, nTot = 0, wY = 0, wN = 0, maxY = 0, maxYPx = null, maxN = 0, maxNPx = null;
          const bY = yesLv.length ? Number(yesLv[0][0]) : null;
          const bN = noLv.length ? Number(noLv[0][0]) : null;
          yesLv.forEach(([px, q]) => { const p = Number(px), c = Number(q || 0); yTot += c; wY += c / (1 + 0.35 * Math.max(0, (bY ?? p) - p)); if (c > maxY) { maxY = c; maxYPx = p; } });
          noLv.forEach(([px, q]) => { const p = Number(px), c = Number(q || 0); nTot += c; wN += c / (1 + 0.35 * Math.max(0, (bN ?? p) - p)); if (c > maxN) { maxN = c; maxNPx = p; } });
          const tot = yTot + nTot;
          const obi = tot >= 10 && wY + wN > 0 ? (wY - wN) / (wY + wN) : 0;
          const share = tot >= 10 ? Math.round(((obi + 1) / 2) * 100) : 50;
          const sPct = `${obi >= 0 ? "+" : ""}${Math.round(obi * 100)}%`;
          let pSide = "neutral", lblEs = "Equilibrio L2", lblEn = "Balanced L2";
          if (maxY >= 250 && maxY >= Math.max(250, nTot * 2.1)) { pSide = "yes"; lblEs = `Muro Institucional YES (${maxY} ct @ ${maxYPx}¢)`; lblEn = `YES Wall (${maxY} ct @ ${maxYPx}¢)`; }
          else if (maxN >= 250 && maxN >= Math.max(250, yTot * 2.1)) { pSide = "no"; lblEs = `Muro Institucional NO (${maxN} ct @ ${maxNPx}¢)`; lblEn = `NO Wall (${maxN} ct @ ${maxNPx}¢)`; }
          else if (obi >= 0.38 && tot >= 100) { pSide = "yes"; lblEs = `Presión Fuerte YES (${sPct})`; lblEn = `Strong YES (${sPct})`; }
          else if (obi <= -0.38 && tot >= 100) { pSide = "no"; lblEs = `Presión Fuerte NO (${sPct})`; lblEn = `Strong NO (${sPct})`; }
          else if (obi >= 0.18 && tot >= 50) { pSide = "yes"; lblEs = `Flujo YES (${sPct})`; lblEn = `YES Flow (${sPct})`; }
          else if (obi <= -0.18 && tot >= 50) { pSide = "no"; lblEs = `Flujo NO (${sPct})`; lblEn = `NO Flow (${sPct})`; }
          renderOrderbookFlowMeter({ has_depth: tot >= 10, yes_total_contracts: yTot, no_total_contracts: nTot, obi, yes_share_pct: share, pressure_side: pSide, label_es: lblEs, label_en: lblEn });
        }

        const pastRow = document.getElementById("pastResultsRow");
        if (Array.isArray(j.past_results) && j.past_results.length) {
          pastRow.innerHTML = `<span class="text-slate-500 mr-1">${esc(tr("Últ 5:", "Last 5:"))}</span>` + j.past_results.map((v) =>
            `<span class="px-1.5 py-0.5 rounded font-bold ${v === "yes" ? "bg-emerald-500/15 text-emerald-400" : "bg-rose-500/15 text-rose-400"}">${v === "yes" ? "Y" : "N"}</span>`
          ).join("");
        }

        // Ultra-fast sub-second render of manual & bot Kalshi open positions + live unrealized PnL
        if (Array.isArray(j.open_positions)) {
          renderOpenPositions(j.open_positions, j);
        }

        if (!STATE.editingOrderId) {
          renderRestingOrders(j.orders || []);
        }
        updateManualOrderPreview();
        renderRoundTimeline15m(STATE.live?.round_phase_timeline || null, STATE.live?.analysis || null, STATE.live?.pause_reason || "");
      } catch {
        markNetPollFailure();
      } finally {
        STATE.pollCopilotBusy = false;
      }
    }

    async function pollLive() {
      if (STATE.pollLiveBusy) return;
      if (!canRunBackgroundNetPoll(false)) return;
      STATE.pollLiveBusy = true;
      try {
        const r = await fetch("/api/live", { cache: "no-store" });
        if (r.status === 401) { window.location.href = "/login"; return; }
        const j = await r.json();
        markNetPollSuccess();
        STATE.live = j;
        STATE.lastLiveOkMs = Date.now();
        if (j.mode) STATE.mode = j.mode;
        if (j.credentials || j.has_api_keys !== undefined) {
          updateCredentialsUi(j.credentials || STATE.credentials, j.has_api_keys);
        }
        STATE.strategyMode = j.strategy_mode || STATE.strategyMode;
        STATE.probModel = j.prob_model || STATE.probModel;
        if (j.admin_adaptive_mode !== undefined) {
          STATE.adminAdaptiveMode = Number(j.admin_adaptive_mode) === 1;
          STATE.adminDemoWorker = j.admin_demo_worker || null;
          updateAdminAdaptiveProfileUi();
        }
        if (j.active_capital_tier) {
          STATE.activeCapitalTier = j.active_capital_tier;
        }
        highlightActiveCapitalTier(j.cfg_limits);
        if (j.auto_select_profile !== undefined) {
          STATE.autoSelectProfile = Number(j.auto_select_profile || 0) === 1;
          updateAutoProfileButtonsUi();
        }
        if ((j.admin_strategy_override !== undefined || Array.isArray(j.auto_switch_history)) && typeof renderAutoSwitchHistory === "function") {
          renderAutoSwitchHistory(j.auto_switch_history, j.admin_strategy_override);
        }
        if (j.ws_connected !== undefined) updateWsBadgeUi(j.ws_connected, j);
        renderRoundTimeline15m(j.round_phase_timeline || null, j.analysis || null, j.pause_reason || "");
        if (j.multi_series_scan !== undefined) {
          STATE.multiSeriesScan = Number(j.multi_series_scan || 0) === 1;
          if (Array.isArray(j.enabled_series) && j.enabled_series.length) {
            STATE.enabledSeries = j.enabled_series;
          }
          STATE.maxTotalOpenPositions = Number(j.max_total_open_positions || 6);
          updateMultiSeriesUi();
        }
        renderMultiScan(j.multi_scan || []);
        renderSlPausedBar(j.sl_paused_series || j.paused_series || []);
        if (j.scale_out_50_enabled !== undefined) {
          STATE.scaleOut50Enabled = Number(j.scale_out_50_enabled) === 1;
          syncScaleOut50ButtonUi();
        }
        if (Array.isArray(j.endgame_radar)) {
          renderEndgameRadar(j.endgame_radar);
        }
        if (j.trailing_lock) {
          renderTrailingLockUi(j.trailing_lock);
        }
        if (typeof renderGeminiQuotaBadgeUi === "function") {
          renderGeminiQuotaBadgeUi(j.gemini_quota || null);
        }
        if (j.macro_calendar) {
          renderMacroCalendarUi(j.macro_calendar);
        }
        if (j.streak_sizer || j.cfg_limits) {
          renderQuantBoostersUi(j.streak_sizer, j.btc_lead, j.cfg_limits);
        }
        const parityOvernightBadge = document.getElementById("parityOvernightStatusBadge");
        if (parityOvernightBadge && (j.parity_arb || j.overnight_guard)) {
          const pArb = j.parity_arb || {};
          const oGuard = j.overnight_guard || {};
          const arbPart = pArb.enabled
            ? `Arb ≤${pArb.max_combined_cents || 96}¢: ${pArb.active_pairs || 0} pares ($${Number(pArb.locked_profit_usd || 0).toFixed(2)} fijo)`
            : "Arb YES+NO: OFF";
          const nightPart = oGuard.active
            ? `Madrugada ACTIVA (${oGuard.etTimeLabel || "00-06 ET"})`
            : oGuard.enabled
            ? `Madrugada en espera (${oGuard.etTimeLabel || "ET"})`
            : "Madrugada: OFF";
          parityOvernightBadge.textContent = `${arbPart} · ${nightPart}`;
          parityOvernightBadge.className = oGuard.active
            ? "text-[10px] font-mono text-indigo-300 font-semibold"
            : Number(pArb.active_pairs || 0) > 0
            ? "text-[10px] font-mono text-cyan-300 font-semibold"
            : "text-[10px] font-mono text-slate-300";
        }
        if (j.blocked_hours_by_series && typeof j.blocked_hours_by_series === "object") {
          STATE.blockedHoursBySeries = j.blocked_hours_by_series;
        }
        if (j.totp_enabled !== undefined) update2faUi(j.totp_enabled);
        if (j.auto_profile_decision) {
          renderAutoProfileSummary(j.auto_profile_decision, false);
        }

        document.getElementById("startBotForm").classList.toggle("hidden", Boolean(j.running));
        document.getElementById("stopBotForm").classList.toggle("hidden", !Boolean(j.running));
        document.getElementById("mobStartBotForm")?.classList.toggle("hidden", Boolean(j.running));
        document.getElementById("mobStopBotForm")?.classList.toggle("hidden", !Boolean(j.running));
        const stTxt = document.getElementById("sidebarStateText");
        if (j.running && j.pause_reason) {
          stTxt.textContent = tr("EN ESPERA ⏰", "STANDBY ⏰");
          stTxt.className = "text-[10px] font-mono font-semibold text-amber-300";
        } else {
          stTxt.textContent = j.running ? tr("ACTIVO", "RUNNING") : tr("DETENIDO", "STOPPED");
          stTxt.className = "text-[10px] font-mono font-semibold " + (j.running ? "text-emerald-400" : "text-slate-400");
        }

        if (j.balance != null) document.getElementById("hdrBalance").textContent = "$" + Number(j.balance).toFixed(2);
        renderShardsHud(j.shards_summary || null);
        renderQuickOpModeHud(j.quick_op_mode || (j.close_only ? "close_only" : "autonomous"));
        const closeBtnSide = document.getElementById("closeOnlyBtn");
        if (closeBtnSide) {
          closeBtnSide.classList.toggle("bg-amber-500/20", Boolean(j.close_only));
          closeBtnSide.classList.toggle("text-amber-200", Boolean(j.close_only));
          closeBtnSide.classList.toggle("border-amber-500/35", Boolean(j.close_only));
        }
        const totalCatLen = Array.isArray(KALSHI_15M_CATALOG) ? KALSHI_15M_CATALOG.length : 30;
        const enLen = Array.isArray(j.enabled_series) ? j.enabled_series.length : STATE.enabledSeries.length;
        const navMktBdg = document.getElementById("navMarketsBadge");
        if (navMktBdg) navMktBdg.textContent = Number(j.multi_series_scan) ? `${enLen}/${totalCatLen}` : String(totalCatLen);
        const sideSerCnt = document.getElementById("sidebarSeriesCountLabel");
        if (sideSerCnt) {
          sideSerCnt.textContent = Number(j.multi_series_scan)
            ? `${enLen}/${totalCatLen} ${tr("activas", "active")}`
            : `${totalCatLen} series`;
        }
        if (j.cfg_limits) {
          highlightActiveCapitalTier(j.cfg_limits);
          syncConfigVisualHints(j.cfg_limits);
        }
        renderTwap60sHud(j.twap_60s || null);
        if (j.compound_planner) renderCompoundPlannerUi(j.compound_planner);
        const maxDailyCapHdr = j.cfg_limits?.max_daily_spend_usd != null
          ? Number(j.cfg_limits.max_daily_spend_usd)
          : Number(document.getElementById("cfg_max_daily_spend_usd")?.value || 100);
        const capLabelHdr = maxDailyCapHdr > 0 ? `$${maxDailyCapHdr.toFixed(0)}` : "∞";
        document.getElementById("hdrDailySpend").innerHTML = `$${Number(j.today_spend || 0).toFixed(2)} <span class="text-slate-500 text-xs">/ ${capLabelHdr}</span>`;
        renderActiveProfileHud({
          active_preset_key: j.active_preset_key,
          strategy_mode: j.strategy_mode,
          prob_model: j.prob_model,
          quick_op_mode: j.quick_op_mode,
          auto_select_profile: j.auto_select_profile,
          admin_adaptive_mode: j.admin_adaptive_mode,
          admin_strategy_override: j.admin_strategy_override,
        });

        const pb = document.getElementById("pauseBanner");
        if (pb) {
          if (j.pause_reason) {
            setInlineNotice(pb, "warn", j.pause_reason);
            pb.className = "msg-banner msg-tone-warn text-xs flex items-center gap-2.5";
          } else {
            pb.classList.add("hidden");
          }
        }

        const an = j.analysis;
        syncStickyBotAndSignalUi(j);
        if (an) {
          const liveSeriesUp = String(j.series_ticker || "").trim().toUpperCase();
          const activeSeriesUp = String(STATE.series || "").trim().toUpperCase();
          const sameSeries = !liveSeriesUp || liveSeriesUp === activeSeriesUp;
          if (sameSeries && an.price) {
            const sInfoHdr = KALSHI_15M_CATALOG.find((x) => x.ticker === activeSeriesUp) || {};
            const decHdr = Math.max(
              sInfoHdr.priceDecimals != null ? Number(sInfoHdr.priceDecimals) : (Number(an.price) < 10 ? 4 : 2),
              STATE.chartDecimals || 0
            );
            const fmtHdrPx = (val) => {
              const f = Number(val).toLocaleString("en-US", { minimumFractionDigits: decHdr, maximumFractionDigits: decHdr });
              if (sInfoHdr.category === "rates") return f + "%";
              if (sInfoHdr.category === "forex" || sInfoHdr.category === "indices") return f;
              return "$" + f;
            };
            document.getElementById("hdrSpot").textContent = fmtHdrPx(an.price);
            const copHasAuthStrike =
              String(STATE.copilot?.series || "").trim().toUpperCase() === activeSeriesUp &&
              STATE.copilot?.target_price != null &&
              Number(STATE.copilot.target_price) > 0;
            const strikeToApply = copHasAuthStrike
              ? Number(STATE.copilot.target_price)
              : (an.target_price != null && Number(an.target_price) > 0 ? Number(an.target_price) : null);
            if (strikeToApply != null) {
              applyAuthoritativeStrike(strikeToApply, {
                series: activeSeriesUp,
                category: sInfoHdr.category,
                decimals: decHdr,
                spot: an.price,
                yesIsAbove: STATE.copilot?.yes_is_above ?? true,
              });
            }
          }
          const dec = String(an.decision || "wait").toUpperCase();
          const decEl = document.getElementById("radarDecision");
          decEl.textContent = dec === "WAIT" ? tr("ESPERANDO", "WAIT") : dec;
          decEl.className = "font-mono font-bold mt-0.5 " + (dec === "YES" ? "text-emerald-400" : dec === "NO" ? "text-rose-400" : "text-slate-300");
          const bestEdge = Math.max(Number(an.edge_yes_cents ?? an.edge_yes ?? 0), Number(an.edge_no_cents ?? an.edge_no ?? 0));
          const edgeEl = document.getElementById("radarEdge");
          edgeEl.textContent = `${bestEdge >= 0 ? "+" : ""}${bestEdge.toFixed(1)}¢`;
          edgeEl.className = "font-mono font-bold mt-0.5 tabular-nums " + (bestEdge >= 6 ? "text-emerald-400" : bestEdge > 0 ? "text-sky-300" : "text-slate-400");
          document.getElementById("radarRegime").textContent = `${an.regime || "--"}${an.macro_60m_label ? " · " + an.macro_60m_label : ""}`;
          document.getElementById("radarConfluence").textContent = `${an.confluence_score ?? "--"}/6`;
          document.getElementById("radarReason").textContent = an.reason || "";
          if (an.ai_prediction) renderAiPrediction(an.ai_prediction);
          if (an.orderbook_flow) renderOrderbookFlowMeter(an.orderbook_flow);
          renderBotEngineVisual(an, j.cfg_limits, Boolean(j.running), j.market_data || {});
        }

        renderOpenPositions(j.open_positions || [], j.market_data || {});

        // Dynamic LIVE/DEMO Trade History + Buy/Sell Phone Notifications
        if (Array.isArray(j.trades)) {
          renderTradesTable(j.trades, j.mode || STATE.mode);
          if (!STATE.tradesBootstrapped) {
            for (const t of j.trades) {
              STATE.seenTradeIds.add(t.id);
              const fp0 = `${t.ticker}::${String(t.side || "").toLowerCase().slice(0, 8)}::${Math.floor((Date.parse(t.created_at || "") || 0) / 15000)}`;
              STATE.seenTradeFingerprints.add(fp0);
            }
            STATE.tradesBootstrapped = true;
          } else {
            const nowMs = Date.now();
            for (const t of j.trades) {
              if (!STATE.seenTradeIds.has(t.id)) {
                if (STATE.seenTradeIds.size > 500) {
                  const firstId = STATE.seenTradeIds.values().next().value;
                  if (firstId !== undefined) STATE.seenTradeIds.delete(firstId);
                }
                STATE.seenTradeIds.add(t.id);
                const tMs = Date.parse(t.created_at || "");
                const fp = `${t.ticker}::${String(t.side || "").toLowerCase().slice(0, 8)}::${Math.floor((Number.isFinite(tMs) ? tMs : nowMs) / 15000)}`;
                if (STATE.seenTradeFingerprints.has(fp)) continue;
                if (STATE.seenTradeFingerprints.size > 500) {
                  const firstFp = STATE.seenTradeFingerprints.values().next().value;
                  if (firstFp !== undefined) STATE.seenTradeFingerprints.delete(firstFp);
                }
                STATE.seenTradeFingerprints.add(fp);
                const ageMs = Number.isFinite(tMs) ? Math.abs(nowMs - tMs) : 0;
                if (ageMs <= 180_000) {
                  notifyTradeOnDevice(t);
                  if (Number(t.pnl_usd || 0) > 0) {
                    playProfitCashChime();
                  }
                }
              }
            }
          }
        }

        // Live filtered logs refresh
        if (Array.isArray(j.logs)) {
          STATE.logsCache = j.logs;
          renderFilteredLogs();
        }
        updateAlertButtonsUi();
      } catch {
        markNetPollFailure();
      } finally {
        STATE.pollLiveBusy = false;
      }
    }

    function updateCountdown() {
      const el = document.getElementById("hdrCountdown");
      let remSec = null;
      const closeCand = STATE.live?.analysis?.close_time || STATE.live?.market_data?.close_time || STATE.copilot?.close_time || null;
      if (closeCand) {
        const ms = Date.parse(closeCand) - Date.now();
        if (Number.isFinite(ms) && ms > 0) remSec = Math.floor(ms / 1000);
      }
      if (remSec === null) {
        const now = new Date();
        remSec = 900 - ((now.getMinutes() % 15) * 60 + now.getSeconds());
      }
      const m = Math.floor(remSec / 60);
      const s = remSec % 60;
      el.textContent = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
      el.className = "font-mono text-sm sm:text-base font-extrabold tabular-nums tracking-tight " + (remSec <= 90 ? "text-amber-300 animate-pulse" : "text-sky-300");
      const boxEl = document.getElementById("hdrCountdownBox");
      if (boxEl) {
        boxEl.className =
          "relative overflow-hidden rounded-lg px-2 sm:px-2.5 py-1 flex items-center gap-1.5 shrink-0 border " +
          (remSec <= 90 ? "bg-amber-500/15 border-amber-400/50" : "bg-[#0D1526] border-sky-500/35");
      }
      const progEl = document.getElementById("hdrCountdownProgress");
      if (progEl) {
        const pctLeft = Math.max(0, Math.min(100, (remSec / 900) * 100));
        progEl.style.width = pctLeft.toFixed(1) + "%";
        progEl.className = "h-full transition-all duration-700 " + (remSec <= 90 ? "bg-amber-400" : "bg-sky-400");
      }
      if (STATE.lastGateWindowLimits) {
        updateGateWindowLive(STATE.live?.analysis, STATE.lastGateWindowLimits, STATE.live?.market_data);
      }
    }

    // ================= FORM DRAFT (keep edits when server validation fails) + A11Y LABELS =================
    const CFG_DRAFT_KEY = "kqp_cfg_draft_v1";
    function saveConfigDraft() {
      const form = document.getElementById("configForm");
      if (!form) return;
      const draft = {};
      form.querySelectorAll("input[name], select[name], textarea[name]").forEach((el) => {
        const n = el.name;
        if (!n || /pem|totp|password|token/i.test(n) || el.type === "hidden" || el.type === "file") return;
        draft[n] = el.type === "checkbox" ? (el.checked ? "1" : "0") : el.value;
      });
      try { sessionStorage.setItem(CFG_DRAFT_KEY, JSON.stringify(draft)); } catch {}
    }
    function restoreConfigDraft() {
      let draft = null;
      try { draft = JSON.parse(sessionStorage.getItem(CFG_DRAFT_KEY) || "null"); } catch {}
      const form = document.getElementById("configForm");
      if (!draft || !form) return false;
      let n = 0;
      Object.entries(draft).forEach(([name, val]) => {
        const el = form.elements[name];
        if (!el || el.length) return;
        if (el.type === "checkbox") el.checked = val === "1";
        else el.value = val;
        n++;
      });
      return n > 0;
    }
    function clearConfigDraft() { try { sessionStorage.removeItem(CFG_DRAFT_KEY); } catch {} }

    function initA11yLabels() {
      document.querySelectorAll("input[id], select[id], textarea[id]").forEach((el) => {
        if (el.type === "hidden" || el.getAttribute("aria-label") || el.getAttribute("aria-labelledby")) return;
        if (document.querySelector('label[for="' + el.id + '"]') || el.closest("label")) return;
        const wrap = el.parentElement;
        const lab = wrap ? Array.from(wrap.children).find((c) => c.tagName === "LABEL" && !c.getAttribute("for")) : null;
        if (lab) { lab.setAttribute("for", el.id); return; }
        const fallback = el.getAttribute("placeholder") || el.getAttribute("title") || el.name || el.id;
        el.setAttribute("aria-label", String(fallback).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/^cfg |^cmd /i, "").trim());
      });
    }

    // ================= BOOTSTRAP =================
    (function boot() {
      const qs = new URLSearchParams(window.location.search);
      const flashOk = qs.get("flash_ok");
      const flashErr = qs.get("flash_err");
      const goTab = qs.get("go_tab");
      const openPay = qs.get("open_pay");
      if (flashOk) {
        showTopFlash(flashOk, "ok");
      } else if (flashErr) {
        showTopFlash(flashErr, "err");
      }
      if (flashOk || flashErr || goTab || openPay) {
        qs.delete("flash_ok");
        qs.delete("flash_err");
        qs.delete("go_tab");
        qs.delete("open_pay");
        const cleanUrl = window.location.pathname + (qs.toString() ? "?" + qs.toString() : "");
        window.history.replaceState({}, "", cleanUrl);
      }
      if (goTab === "ajustes" || goTab === "apis") switchView("apis");
      else if (goTab === "config") switchView("config");
      else if (goTab === "strategies") switchView("strategies");
      else if (goTab === "portfolio") switchView("portfolio");
      else if (goTab === "coinbase") switchView("coinbase");
      else if (goTab === "coinbase-charts") switchView("coinbase-charts");
      else if (goTab === "coinbase-analytics") switchView("coinbase-analytics");
      else if (goTab === "analytics" || goTab === "logs") switchView("analytics");
      if (flashOk) clearConfigDraft();

      initNumericInputsUx();
      const cfgFormEl = document.getElementById("configForm");
      if (cfgFormEl) {
        cfgFormEl.addEventListener("submit", (ev) => {
          const check = validateAndNormalizeConfigForm();
          if (!check.ok) {
            ev.preventDefault();
            showToast(check.error, "err");
          } else {
            saveConfigDraft();
          }
        });
        if (flashErr && restoreConfigDraft()) {
          showToast(tr("Se conservaron tus cambios sin guardar. Corrige el campo indicado y vuelve a guardar.", "Your unsaved edits were preserved. Fix the flagged field and save again."), "warn");
        }
      }
      initA11yLabels();
      initBrowserAlerts();
      initPwaAndHotkeys();
      renderCustomPresets();
      renderMultiSeriesPickers();
      updateMultiSeriesUi();
      applyAppLang(STATE.lang);
      setManualOrderUnit("usd");
      onSizingModeChange();
      highlightActiveCapitalTier();
      STATE.chartMode = loadSavedChartMode();
      initTvChart();
      loadChart(120);
      connectChartStream(STATE.series);
      refreshProbModels();
      pollLive();
      pollCopilot(true);
      updateCountdown();
      highlightActivePresetCard();
      renderActiveProfileHud();
      syncFixedHudSpacer();
      if (typeof ResizeObserver !== "undefined") {
        const hudEl = document.getElementById("stickyTelemetryHud");
        if (hudEl) {
          new ResizeObserver((entries) => {
            const entry = entries && entries[0];
            const boxH = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height;
            if (boxH && boxH > 0) {
              if (STATE.hudSpacerRaf) {
                cancelAnimationFrame(STATE.hudSpacerRaf);
                STATE.hudSpacerRaf = 0;
              }
              requestAnimationFrame(() => applyHudSpacerHeight(boxH));
            } else {
              syncFixedHudSpacer();
            }
          }).observe(hudEl);
        }
        const pmBox = document.getElementById("probModelsD3");
        if (pmBox) {
          new ResizeObserver((entries) => {
            const w = entries?.[0]?.contentRect?.width;
            if (w && w > 0) STATE.probModelsWidth = w;
          }).observe(pmBox);
        }
      }

      // Instant zero-cache position sync the millisecond the user returns from Kalshi tab/app or regains Wi-Fi/DNS
      window.addEventListener("focus", () => {
        if (canRunBackgroundNetPoll(false)) {
          pollCopilot(true);
          if (STATE.view === "command") connectChartStream(STATE.series);
        }
      });
      window.addEventListener("online", () => {
        STATE.netFailStreak = 0;
        STATE.netOffline = false;
        STATE.nextNetRetryAt = 0;
        pollCopilot(true);
        pollLive();
        if (STATE.view === "command") {
          loadChart(STATE.chartLimit);
          connectChartStream(STATE.series, { forceReset: true });
        }
      });
      window.addEventListener("offline", () => {
        STATE.netOffline = true;
        disconnectChartStream();
        const latEl = document.getElementById("hdrLatency");
        if (latEl) latEl.textContent = tr("Sin red...", "Offline...");
      });
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          disconnectChartStream();
        } else if (canRunBackgroundNetPoll(false)) {
          pollCopilot(true);
          pollLive();
          if (STATE.view === "command") connectChartStream(STATE.series);
        }
      });

      // Adaptive sub-second fast polling loop (500ms with open positions, 750ms idle; paused when tab is hidden to save 100% background API calls)
      async function fastCopilotLoop() {
        if (!document.hidden) {
          await pollCopilot(false);
        }
        const hasOpenPos = Array.isArray(STATE.copilot?.open_positions) && STATE.copilot.open_positions.length > 0;
        let delayMs = document.hidden ? 2500 : (hasOpenPos ? 500 : (STATE.view === "command" ? 750 : 2000));
        if (STATE.netOffline || (typeof navigator !== "undefined" && navigator.onLine === false)) {
          delayMs = 5000;
        } else if (STATE.netFailStreak > 0) {
          delayMs = Math.max(delayMs, Math.min(12000, 1500 * Math.pow(2, Math.min(STATE.netFailStreak - 1, 3))));
        }
        setTimeout(fastCopilotLoop, delayMs);
      }
      setTimeout(fastCopilotLoop, 500);

      setInterval(updateCountdown, 1000);
      setInterval(() => { if (!document.hidden && canRunBackgroundNetPoll(false)) pollLive(); }, 2200);
      setInterval(() => { if (!document.hidden && STATE.view === "command" && canRunBackgroundNetPoll(false)) refreshProbModels(); }, 12000);
      setInterval(() => { if (!document.hidden && STATE.view === "command" && canRunBackgroundNetPoll(false)) loadChart(STATE.chartLimit); }, 10000);
      // Parte 1, tarea 8e: al cargar, las dos pantallas de Gemini leen de la
      // misma fuente (/api/ai/advisor-state) y muestran lo mismo.
      if (typeof refreshAdvisorState === "function") refreshAdvisorState();
    })();
