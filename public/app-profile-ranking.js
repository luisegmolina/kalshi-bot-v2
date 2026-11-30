// app-profile-ranking.js — Parte 1: ranking único, walk-forward y asesor Gemini.
// Se carga DESPUÉS de app-live.js y usa sus globales (tr, esc, showToast,
// STATE, applyPresetNow). Se mantiene en archivo propio porque app-live.js
// tiene un presupuesto de bundle <240KB (tests) y ya estaba en 238.3KB.
//
// Funciones globales (classic script, top-level):
// - renderProfileRankingResults(j): pinta el ranking del backtest.
// - runWalkForwardNow(): validación fuera de muestra (tarea 9).
// - refreshAdvisorState(): ÚNICA fuente del asesor Gemini (tarea 8e): las
//   dos pantallas (Cerebro IA y Recomendación IA) se actualizan desde aquí.

function renderProfileRankingResults(j) {
  const run = j.by_size ? j.by_size["$25"] : j;
  STATE.lastBacktestRows = run.results || [];
  const scaleNote = run.usd_per_trade === -1
    ? tr(`Tu Escala USD (Capital base $${Number(run.start_balance || 1000).toLocaleString("en-US")})`, `Your USD Scale (Bankroll $${Number(run.start_balance || 1000).toLocaleString("en-US")})`)
    : run.usd_per_trade > 0
    ? `$${Number(run.usd_per_trade).toLocaleString("en-US")} USD/orden`
    : `${run.fixed_contracts} ct`;
  const winTxt = run.window_start && run.window_end
    ? ` · ${tr("Ventana congelada", "Frozen window")}: ${new Date(run.window_start).toLocaleString()} → ${new Date(run.window_end).toLocaleString()}`
    : "";
  const bestTxt = run.best_label || tr("sin ganador", "no winner");
  document.getElementById("btMeta").textContent =
    `${run.asset} (${run.series_ticker}) · ${scaleNote} · ${run.candles_count} ${tr("velas 1m", "1m candles")} · ${run.blocks_count} ${tr("rondas 15m", "15m rounds")} · ${tr("Mejor perfil", "Best profile")}: ${bestTxt}${winTxt}`;
  const verdictEl = document.getElementById("btVerdict");
  const ranking = run.ranking || {};
  const stabilityTxt = j.stability ? ` · ${tr("Estabilidad", "Stability")}: ${j.stability.verdict} — ${j.stability.reason}` : "";
  if (verdictEl) {
    verdictEl.classList.remove("hidden");
    verdictEl.textContent = `${tr("Veredicto", "Verdict")}: ${ranking.verdict || "--"} — ${ranking.verdict_reason || ""}${stabilityTxt}`;
    verdictEl.className = `text-[11px] font-mono ${ranking.verdict === "WINNER" ? "text-emerald-300" : "text-amber-300"}`;
  }
  const wfEl = document.getElementById("wfResults");
  if (wfEl) { wfEl.classList.add("hidden"); wfEl.textContent = ""; }

  const tbody = document.getElementById("btTableBody");
  tbody.innerHTML = (run.results || []).map((row) => {
    const pnl = Number(row.net_pnl ?? 0);
    const dd = Number(row.max_drawdown ?? 0);
    const pnlCls = pnl > 0 ? "text-emerald-400" : pnl < 0 ? "text-rose-400" : "text-slate-400";
    const pfTxt = row.profit_factor === null || row.profit_factor === undefined ? "∞" : Number(row.profit_factor).toFixed(2);
    const ciTxt = (row.win_rate_ci_low !== undefined && row.win_rate_ci_high !== undefined)
      ? ` <span class="text-slate-500">(${Number(row.win_rate_ci_low).toFixed(1)}–${Number(row.win_rate_ci_high).toFixed(1)})</span>`
      : "";
    const ppr = row.pnl_per_round !== undefined ? Number(row.pnl_per_round) : (row.blocks ? pnl / Math.max(1, row.blocks) : 0);
    const pprCls = ppr > 0 ? "text-emerald-400" : ppr < 0 ? "text-rose-400" : "text-slate-400";
    const statusTxt = row.status === "ranked"
      ? `<span class="text-emerald-300">${esc(tr("Rankeado", "Ranked"))}</span>`
      : row.status === "no_data"
      ? `<span class="text-slate-500">${esc(tr("Sin datos", "No data"))}</span>`
      : `<span class="text-amber-300">${esc(tr("Datos insuficientes", "Insufficient data"))}</span>`;
    const dupTxt = row.duplicate_note ? `<div class="text-[10px] font-sans text-slate-500">${esc(row.duplicate_note)}</div>` : "";
    const actionCell = row.key === "current"
      ? `<span class="text-[11px] font-sans text-slate-500">${esc(tr("Actual", "Current"))}</span>`
      : row.status !== "ranked"
      ? `<span class="text-[11px] font-sans text-slate-500">${esc(tr("No rankeable", "Not rankable"))}</span>`
      : `<button type="button" onclick="applyPresetNow('${esc(row.key)}')" class="px-2.5 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-300 text-[11px] font-sans font-semibold cursor-pointer">${esc(tr("Activar", "Activate"))}</button>`;
    return `<tr class="border-b border-white/[0.05] hover:bg-white/[0.02]">
      <td class="py-2.5 pr-3 font-sans font-semibold text-white">${esc(row.label)}${dupTxt}</td>
      <td class="py-2.5 pr-3 text-slate-400 text-[11px]">${esc(row.prob_model || "")}</td>
      <td class="py-2.5 pr-3 text-right text-slate-300">${row.trades}</td>
      <td class="py-2.5 pr-3 text-right text-slate-200">${Number(row.win_rate || 0).toFixed(1)}%${ciTxt}</td>
      <td class="py-2.5 pr-3 text-right text-slate-300">${pfTxt}</td>
      <td class="py-2.5 pr-3 text-right text-rose-300">$${dd.toFixed(2)}</td>
      <td class="py-2.5 pr-3 text-right font-bold ${pnlCls}">${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}</td>
      <td class="py-2.5 pr-3 text-right font-bold ${pprCls}">${ppr >= 0 ? "+" : ""}$${ppr.toFixed(4)}</td>
      <td class="py-2.5 pr-3 text-right">${statusTxt}</td>
      <td class="py-2.5 text-right">${actionCell}</td>
    </tr>`;
  }).join("");
}

// Tarea 9: walk-forward fuera de muestra (días 1–6 → día 7).
async function runWalkForwardNow() {
  const btn = document.getElementById("btnRunWf");
  if (btn) { btn.disabled = true; btn.textContent = tr("Calculando...", "Computing..."); }
  const series = document.getElementById("btSeries").value;
  const hours = Number(document.getElementById("btHours").value || 168);
  const rawStake = String(document.getElementById("btContracts").value || "usd:-1");
  const usd_per_trade = rawStake.startsWith("usd:") ? Number(rawStake.slice(4)) : 25;
  try {
    const r = await fetch("/api/walk-forward", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ series_ticker: series, hours, usd_per_trade: usd_per_trade > 0 ? usd_per_trade : 25 }),
    });
    const j = await r.json();
    const wfEl = document.getElementById("wfResults");
    if (!j.ok) {
      showToast(j.error || tr("Error en walk-forward", "Walk-forward failed"), "err");
      return;
    }
    const foldLines = (j.folds || []).map((f) => {
      const testDay = new Date(f.test_start).toLocaleDateString();
      const fmt = (v) => (v === null || v === undefined ? "--" : (v >= 0 ? "+" : "") + "$" + Number(v).toFixed(2));
      return `${testDay}: ${tr("elegido", "chosen")} ${f.chosen_label || "--"} (PnL test ${fmt(f.chosen_test_net_pnl)}) vs ${tr("activo", "active")} ${f.active_label || "--"} (${fmt(f.active_test_net_pnl)}) → ${fmt(f.outperformance_usd)}`;
    }).join("\n");
    if (wfEl) {
      wfEl.classList.remove("hidden");
      wfEl.textContent = `${tr("Walk-Forward", "Walk-Forward")} (${j.train_days}d → ${j.test_days}d): ${j.verdict} — ${j.verdict_reason}\n${foldLines}`;
    }
    showToast(tr(`Walk-Forward: ${j.verdict}`, `Walk-Forward: ${j.verdict}`), j.verdict === "PERSISTE" ? "ok" : "info");
  } catch {
    showToast(tr("Error ejecutando walk-forward", "Error running walk-forward"), "err");
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Walk-Forward"; }
  }
}

// Tarea 8e: ÚNICA fuente del estado del asesor Gemini. Las dos pantallas
// (Cerebro IA del Command Center y Recomendación IA de Perfiles & IA) se
// actualizan desde aquí con los mismos datos.
async function refreshAdvisorState() {
  try {
    const r = await fetch("/api/ai/advisor-state");
    const j = await r.json();
    if (!j.ok) return;
    const last = j.last;
    const line = document.getElementById("aiAdvisorLine");
    if (line) {
      line.textContent = last
        ? `Asesor de perfil (Gemini): ${last.preset_label || last.recommended_preset} · ${j.confidence_label || last.confidence} · ${last.market_regime_note || ""}${last.numbers_used && last.numbers_used.length ? " · Números: " + last.numbers_used.join(" | ") : " · Sin números citados"} · ${new Date(last.ts).toLocaleString()}`
        : "Asesor de perfil (Gemini): sin recomendación todavía.";
    }
    if (last) {
      const box = document.getElementById("advisorResultBox");
      const presetEl = document.getElementById("advisorPresetLabel");
      const confEl = document.getElementById("advisorConf");
      const reasonEl = document.getElementById("advisorReason");
      const regimeEl = document.getElementById("advisorRegime");
      const numbersEl = document.getElementById("advisorNumbers");
      const calibEl = document.getElementById("advisorCalib");
      if (presetEl) presetEl.textContent = last.preset_label || last.recommended_preset;
      if (confEl) confEl.textContent = `${tr("Confianza", "Confidence")} ${j.confidence_label || last.confidence}`;
      if (reasonEl) reasonEl.textContent = last.reasoning || "";
      if (regimeEl) regimeEl.textContent = `${tr("Régimen", "Regime")}: ${last.market_regime_note || ""}`;
      if (numbersEl) numbersEl.textContent = last.numbers_used && last.numbers_used.length
        ? `${tr("Números citados", "Numbers cited")}: ${last.numbers_used.join(" | ")}`
        : tr("Sin números citados del backtest.", "No backtest numbers cited.");
      if (calibEl) calibEl.textContent = j.hit_rate
        ? `${tr("Acierto medido", "Measured hit rate")}: ${j.hit_rate.evaluated > 0 ? `${j.hit_rate.hits}/${j.hit_rate.evaluated} (${j.hit_rate.rate !== null ? (j.hit_rate.rate * 100).toFixed(0) + "%" : "--"})` : tr("sin mediciones todavía", "no measurements yet")} · ${j.confidence_calibrated ? tr("confianza calibrada", "calibrated confidence") : tr("confianza SIN calibrar (puntaje, no probabilidad)", "UNCALIBRATED confidence (score, not probability)")}`
        : "";
      if (box) box.classList.remove("hidden");
      const applyBtn = document.getElementById("advisorApplyBtn");
      if (applyBtn) applyBtn.onclick = () => applyPresetNow(last.recommended_preset);
    }
    const auditEl = document.getElementById("switchAuditBody");
    if (auditEl) {
      const rows = (j.switch_disagreements || []).length ? j.switch_disagreements : (j.switch_log || []);
      auditEl.textContent = rows.length === 0
        ? "Sin registros todavía."
        : rows.map((e) => {
            const veto = e.veto ? ` · VETO reglas: ${e.veto.reason}` : "";
            const blocked = e.applied === false ? ` · BLOQUEADO: ${e.blocked_reason || ""}` : "";
            const scores = e.scores
              ? ` · backtest=${e.scores.backtest?.candidate || "--"} reglas=${e.scores.rules?.candidate || "--"} gemini=${e.scores.gemini?.candidate || "--"}`
              : "";
            return `${new Date(e.ts).toLocaleString()} · ${e.from_key} → ${e.to_key} (${e.method || "?"})${scores}${veto}${blocked}`;
          }).join("\n");
    }
  } catch { /* estado del asesor no disponible: no bloquea el resto */ }
}
