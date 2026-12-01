// Modular Pro Analytics, 15m Phase Timeline, Bankroll Ladder & Emergency Panic UI

function computeClientRoundPhase(minsLeft, midRoundMinMinutes) {
  const m = Number(minsLeft);
  if (!Number.isFinite(m) || m < 0) return null;
  const clamped = Math.max(0, Math.min(15, m));
  const cursorPct = Number(Math.max(0, Math.min(100, ((15 - clamped) / 15) * 100)).toFixed(1));
  const gammaStart = Math.max(3.0, Math.min(7.5, Number(midRoundMinMinutes) || 4.0));
  if (clamped > 13.8) return { minutes_left: clamped, cursor_pct: cursorPct, phase_key: "opening_noise", phase_label_es: "Ruido de Apertura", phase_label_en: "Opening Noise", tone: "warn", summary_es: "Primeros 72s bloqueados para evitar spreads inflados y latigazos." };
  if (clamped > 9.5) return { minutes_left: clamped, cursor_pct: cursorPct, phase_key: "phase1_open", phase_label_es: "Fase 1 · Apertura +EV", phase_label_en: "Phase 1 · Early +EV", tone: "ok", summary_es: "Ventana principal de entrada temprana con mayor valor temporal y liquidez Maker." };
  if (clamped >= gammaStart) return { minutes_left: clamped, cursor_pct: cursorPct, phase_key: "phase2_mid", phase_label_es: "Fase 2 · Desarrollo", phase_label_en: "Phase 2 · Mid-Round", tone: "ok", summary_es: "Zona de confirmación de tendencia y pullbacks con TP/SL dinámicos." };
  if (clamped > 2.65) return { minutes_left: clamped, cursor_pct: cursorPct, phase_key: "gamma_lock", phase_label_es: "Zona Gamma Bloqueada", phase_label_en: "Gamma Lockout", tone: "lock", summary_es: "Nuevas compras mid-round bloqueadas por aceleración gamma; solo gestión de salidas." };
  if (clamped > 1.5) return { minutes_left: clamped, cursor_pct: cursorPct, phase_key: "pre_endgame", phase_label_es: "Pre-Endgame 2:30", phase_label_en: "Pre-Endgame 2:30", tone: "info", summary_es: "Caza-gangas institucional (80–88¢) solo si existe colchón ≥3.2× ATR a favor." };
  return { minutes_left: clamped, cursor_pct: cursorPct, phase_key: "endgame_130", phase_label_es: "Endgame Élite 1:30", phase_label_en: "Elite Endgame 1:30", tone: "info", summary_es: "Ventana de cierre seguro con validación TWAP 60s y probabilidad ≥93%." };
}

function resolveLiveRoundMinutesLeft() {
  const nowMs = Date.now();
  const blockMs = 15 * 60 * 1000;
  const utcRemMin = (blockMs - (nowMs % blockMs)) / 60000;
  // Single monotonic clock source: NEVER read frozen snapshot fields like
  // timeline.minutes_left, STATE.copilot.minutes_left, or analysis.minutes_left
  // because async polls from previous-round rollovers cause random phase flickering
  // during the first 50 seconds of every 15m block.
  if (typeof STATE !== "undefined") {
    const closeCandidates = [
      STATE.live?.market_data?.close_time,
      STATE.live?.analysis?.close_time,
      STATE.copilot?.close_time,
    ];
    for (let i = 0; i < closeCandidates.length; i++) {
      const iso = closeCandidates[i];
      if (!iso || typeof iso !== "string") continue;
      const closeMs = Date.parse(iso);
      if (!Number.isFinite(closeMs)) continue;
      const remMin = (closeMs - nowMs) / 60000;
      if (remMin > 0.01 && remMin <= 15.15 && Math.abs(remMin - utcRemMin) <= 0.35) {
        return remMin;
      }
    }
  }
  return Math.max(0, Math.min(15, utcRemMin));
}

function isAnalysisMatchingActiveRound(analysis, minsLeft) {
  if (!analysis) return false;
  if (analysis.close_time) {
    const closeMs = Date.parse(analysis.close_time);
    if (Number.isFinite(closeMs)) {
      const anRemMin = (closeMs - Date.now()) / 60000;
      return anRemMin > 0 && Math.abs(anRemMin - minsLeft) <= 0.6;
    }
  }
  const anMins = Number(analysis.minutes_left);
  if (Number.isFinite(anMins)) {
    return Math.abs(anMins - minsLeft) <= 1.0;
  }
  return false;
}

function syncRoundTimelineSegmentWidths(gammaStart) {
  const g = Math.max(3.0, Math.min(7.5, Number(gammaStart) || 4.0));
  const wNoise = ((15 - 13.8) / 15) * 100;
  const wPhase1 = ((13.8 - 9.5) / 15) * 100;
  const wPhase2 = (Math.max(0.5, 9.5 - g) / 15) * 100;
  const wGamma = (Math.max(0.1, g - 2.65) / 15) * 100;
  const wEndgame = Math.max(5, 100 - wNoise - wPhase1 - wPhase2 - wGamma);
  const segNoise = document.getElementById("roundTimelineSegNoise");
  const segP1 = document.getElementById("roundTimelineSegPhase1");
  const segP2 = document.getElementById("roundTimelineSegPhase2");
  const segGamma = document.getElementById("roundTimelineSegGamma");
  const segEnd = document.getElementById("roundTimelineSegEndgame");
  if (segNoise) segNoise.style.width = `${wNoise.toFixed(2)}%`;
  if (segP1) segP1.style.width = `${wPhase1.toFixed(2)}%`;
  if (segP2) {
    segP2.style.width = `${wPhase2.toFixed(2)}%`;
    const gm = Math.floor(g);
    const gs = String(Math.round((g - gm) * 60)).padStart(2, "0");
    segP2.title = `Fase 2 Desarrollo (9:30–${gm}:${gs})`;
  }
  if (segGamma) {
    segGamma.style.width = `${wGamma.toFixed(2)}%`;
    const gm = Math.floor(g);
    const gs = String(Math.round((g - gm) * 60)).padStart(2, "0");
    segGamma.title = `Zona Gamma Bloqueada (${gm}:${gs}–2:39)`;
  }
  if (segEnd) segEnd.style.width = `${wEndgame.toFixed(2)}%`;
}

function renderRoundTimeline15m(_timeline, analysis, pauseReason) {
  const badge = document.getElementById("roundTimelinePhaseBadge");
  const clock = document.getElementById("roundTimelineClock");
  const gate = document.getElementById("roundTimelineGate");
  const cursor = document.getElementById("roundTimelineCursor");
  if (!badge || !clock || !gate || !cursor) return;

  const midMin = typeof STATE !== "undefined" ? (STATE.live?.cfg_limits?.midround_min_minutes ?? 4.0) : 4.0;
  syncRoundTimelineSegmentWidths(midMin);
  const minsLeft = resolveLiveRoundMinutesLeft();
  const tl = computeClientRoundPhase(minsLeft, midMin);

  if (Number.isFinite(minsLeft) && minsLeft >= 0) {
    const totalSec = Math.max(0, Math.floor(minsLeft * 60));
    const mm = Math.floor(totalSec / 60);
    const ss = totalSec % 60;
    clock.textContent = `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")} ${tr("rest.", "left")}`;
    const pct = Math.max(0, Math.min(100, ((15 - Math.min(15, minsLeft)) / 15) * 100));
    cursor.style.left = `${Math.max(0, Math.min(99.2, pct)).toFixed(1)}%`;
  } else {
    clock.textContent = "--:--";
    cursor.style.left = "0%";
  }

  if (tl) {
    badge.textContent = tr(tl.phase_label_es || "--", tl.phase_label_en || "--");
    const toneCls =
      tl.tone === "ok"
        ? "bg-emerald-500/15 border-emerald-400/45 text-emerald-200"
        : tl.tone === "lock"
        ? "bg-rose-500/15 border-rose-400/45 text-rose-200"
        : tl.tone === "warn"
        ? "bg-amber-500/15 border-amber-400/45 text-amber-200"
        : "bg-sky-500/15 border-sky-400/45 text-sky-200";
    badge.className = `px-2 py-0.5 rounded border text-[10px] font-bold ${toneCls}`;
  }

  const freshAnalysisReason =
    analysis?.reason && isAnalysisMatchingActiveRound(analysis, minsLeft)
      ? analysis.reason
      : null;
  const reasonTxt = pauseReason
    ? `⏸ ${pauseReason}`
    : (freshAnalysisReason || tl?.summary_es || tr("Evaluando ventana de 15 minutos...", "Evaluating 15m round window..."));
  gate.textContent = String(reasonTxt).slice(0, 140);
  gate.title = String(reasonTxt);
}

if (typeof window !== "undefined" && !window.__kqpRoundTimelineTickInstalled) {
  window.__kqpRoundTimelineTickInstalled = true;
  setInterval(() => {
    if (document.hidden) return;
    renderRoundTimeline15m(null, typeof STATE !== "undefined" ? STATE.live?.analysis : null, typeof STATE !== "undefined" ? STATE.live?.pause_reason : "");
  }, 1000);
}

function renderBankrollLadderUi(cp) {
  if (!cp) return;
  const tierBadge = document.getElementById("ladderCurrentTierBadge");
  const nextTxt = document.getElementById("ladderNextMilestoneTxt");
  const stepsEl = document.getElementById("bankrollLadderSteps");
  if (tierBadge && cp.current_tier_label) {
    tierBadge.textContent = `${cp.current_tier_label} · Orden sug. $${Number(cp.recommended_order_usd || 0).toFixed(0)}`;
  }
  if (nextTxt) {
    if (cp.next_milestone_usd != null) {
      nextTxt.innerHTML = `${tr("Siguiente hito", "Next milestone")}: <strong class="text-sky-300">$${Number(cp.next_milestone_usd).toLocaleString("en-US")}</strong> <span class="text-slate-400">(faltan $${Number(cp.next_milestone_gap_usd || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})</span>`;
    } else {
      nextTxt.innerHTML = `<strong class="text-emerald-300">${tr("Nivel Élite alcanzado", "Elite Tier Reached")}</strong>`;
    }
  }
  if (stepsEl && Array.isArray(cp.bankroll_ladder)) {
    stepsEl.innerHTML = cp.bankroll_ladder.map((tier) => {
      const cls = tier.is_current
        ? "bg-emerald-500/15 border-emerald-400/55 text-emerald-100"
        : tier.reached
        ? "bg-sky-500/10 border-sky-400/30 text-sky-200"
        : "bg-[#060A13] border-white/[0.07] text-slate-400";
      return `<div class="rounded-md border px-2 py-1.5 ${cls}">
        <div class="flex items-center justify-between gap-1">
          <span class="font-bold truncate">${esc(tier.label)}</span>
          <span class="font-bold">$${Number(tier.bankroll_usd).toLocaleString("en-US")}</span>
        </div>
        <div class="text-[9px] opacity-80 mt-0.5">Ord $${tier.order_size_usd} · Stop -$${tier.daily_stop_usd} · Meta +$${tier.daily_target_usd}</div>
      </div>`;
    }).join("");
  }
}

async function triggerEmergencyPanic(btn) {
  if (btn && btn.dataset.armed !== "1") {
    btn.dataset.armed = "1";
    btn.textContent = tr("¿Confirmar Pánico?", "Confirm Panic?");
    btn.className = "px-2 py-0.5 rounded bg-rose-600 text-white border border-rose-300 font-mono text-[10px] font-extrabold cursor-pointer whitespace-nowrap shrink-0";
    showToast(
      tr(
        "Pulsa '¿Confirmar Pánico?' de nuevo en 4s para cancelar TODAS las órdenes, aplanar posiciones y activar Solo Cerrar.",
        "Click 'Confirm Panic?' again within 4s to cancel ALL orders, flatten positions, and switch to Close-Only."
      ),
      "warn"
    );
    setTimeout(() => {
      if (btn && btn.dataset.armed === "1") {
        btn.dataset.armed = "0";
        btn.textContent = tr("Pánico: Aplanar", "Panic: Flatten");
        btn.className = "px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/50 font-mono text-[10px] font-bold text-rose-200 cursor-pointer whitespace-nowrap shrink-0";
      }
    }, 4500);
    return;
  }
  if (btn) {
    btn.dataset.armed = "0";
    btn.disabled = true;
    btn.textContent = tr("Aplanando...", "Flattening...");
  }
  try {
    const r = await fetch("/api/bot/emergency-panic", { method: "POST" });
    const j = await r.json();
    if (j.ok) {
      showToast(j.message_es || tr("Pánico ejecutado: modo Solo Cerrar activo.", "Panic executed: Close-Only active."), (j.failed > 0 || (j.warnings && j.warnings.length)) ? "warn" : "ok");
      pollCopilot(true);
      pollLive();
    } else {
      showToast(j.error || tr("No se pudo ejecutar Pánico de emergencia.", "Could not execute Emergency Panic."), "err");
    }
  } catch {
    showToast(tr("Error de red ejecutando Pánico de emergencia.", "Network error executing Emergency Panic."), "err");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = tr("Pánico: Aplanar", "Panic: Flatten");
      btn.className = "px-2 py-0.5 rounded bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/50 font-mono text-[10px] font-bold text-rose-200 cursor-pointer whitespace-nowrap shrink-0";
    }
  }
}

function renderExecutionQuality(eq) {
  const badge = document.getElementById("execQualityMakerBadge");
  const ratioEl = document.getElementById("eqMakerRatio");
  const fillsEl = document.getElementById("eqFillCounts");
  const feesEl = document.getElementById("eqFeesPaid");
  const settleEl = document.getElementById("eqSettlements");
  const savedEl = document.getElementById("eqMakerSaved");
  const potEl = document.getElementById("eqPotentialSaved");
  const avgEl = document.getElementById("eqAvgEntry");
  const eeEl = document.getElementById("eqEntriesExits");
  const listEl = document.getElementById("execQualitySeriesList");
  if (!eq || !ratioEl) return;

  const ratio = Number(eq.maker_ratio_pct || 0);
  const totalFills = Number(eq.total_fills || 0);
  if (badge) {
    badge.textContent = totalFills > 0 ? `Maker ${ratio.toFixed(1)}% (${eq.maker_fills}/${totalFills})` : tr("Sin fills aún", "No fills yet");
    badge.className =
      "px-2.5 py-1 rounded-md border font-mono text-[11px] font-bold tabular-nums " +
      (ratio >= 55
        ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-200"
        : totalFills > 0
        ? "bg-amber-500/15 border-amber-400/40 text-amber-200"
        : "bg-white/[0.05] border-white/15 text-slate-400");
  }
  ratioEl.textContent = totalFills > 0 ? `${ratio.toFixed(1)}%` : "--%";
  ratioEl.className = "mt-1 text-base font-bold " + (ratio >= 55 ? "text-emerald-300" : totalFills > 0 ? "text-amber-300" : "text-slate-400");
  if (fillsEl) fillsEl.textContent = `${eq.maker_fills || 0} Maker · ${eq.taker_fills || 0} Taker`;
  if (feesEl) feesEl.textContent = `$${Number(eq.est_fees_paid_usd || 0).toFixed(2)}`;
  if (settleEl) settleEl.textContent = `${eq.settlement_exits || 0} ${tr("liquidaciones $1", "$1 settlements")}`;
  if (savedEl) savedEl.textContent = `+$${Number(eq.maker_savings_usd || 0).toFixed(2)}`;
  if (potEl) potEl.textContent = `+$${Number(eq.potential_extra_maker_savings_usd || 0).toFixed(2)}`;
  if (avgEl) avgEl.textContent = Number(eq.avg_entry_cents || 0) > 0 ? `${Number(eq.avg_entry_cents).toFixed(1)}¢` : "--¢";
  if (eeEl) eeEl.textContent = `${eq.total_entries || 0} ent. · ${eq.total_exits || 0} sal.`;

  if (listEl) {
    const rows = Array.isArray(eq.by_series) ? eq.by_series : [];
    if (!rows.length) {
      listEl.innerHTML = `<div class="text-slate-500 font-sans text-[11px]">${esc(tr("Sin ejecuciones facturadas en este modo todavía.", "No billed executions in this mode yet."))}</div>`;
    } else {
      listEl.innerHTML = `<div class="flex flex-wrap items-center gap-2 pt-1">${rows
        .map(
          (r) =>
            `<span class="px-2 py-1 rounded bg-[#090D16] border border-white/[0.07] text-[11px] tabular-nums"><strong class="text-white">${esc(r.short_label)}</strong> · Maker <span class="${r.maker_ratio_pct >= 50 ? 'text-emerald-300' : 'text-amber-300'}">${r.maker_ratio_pct}%</span> · Fees <span class="text-rose-300">$${Number(r.est_fees_usd).toFixed(2)}</span></span>`
        )
        .join("")}</div>`;
    }
  }
}

function onWhatIfSlInput(val) {
  const lbl = document.getElementById("wiSlCapVal");
  if (!lbl) return;
  const n = Number(val || 0);
  lbl.textContent = n > 0 ? `-${n}¢ / ct` : tr("Sin tope", "No cap");
}

let _whatIfInFlight = false;
let _whatIfLastSilentMs = 0;

async function runWhatIfSimulation(silent = false) {
  const box = document.getElementById("whatIfResultsBox");
  if (!box) return;
  const nowMs = Date.now();
  if (silent && (_whatIfInFlight || nowMs - _whatIfLastSilentMs < 3000)) return;
  if (_whatIfInFlight) return;
  _whatIfInFlight = true;
  if (silent) _whatIfLastSilentMs = nowMs;
  const origin = document.getElementById("wiOriginFilter")?.value || "all";
  const series = document.getElementById("wiSeriesFilter")?.value || "ALL";
  const slCap = Number(document.getElementById("wiSlCapSlider")?.value || 0);
  const makerFees = Boolean(document.getElementById("wiMakerFees")?.checked);
  const exclSeries = Boolean(document.getElementById("wiExcludeLosingSeries")?.checked);
  const exclHours = Boolean(document.getElementById("wiExcludeLosingHours")?.checked);

  if (!silent) {
    box.innerHTML = `<div class="text-slate-400">${esc(tr("Calculando escenario sobre tu historial real...", "Simulating scenario over your real trade history..."))}</div>`;
  }

  try {
    const r = await fetch("/api/analytics/what-if", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        origin_filter: origin,
        series_filter: series,
        sim_sl_cap_cents: slCap,
        sim_maker_fees: makerFees,
        exclude_losing_series: exclSeries,
        exclude_losing_hours: exclHours,
      }),
    });
    const j = await r.json();
    if (!j.ok) {
      box.innerHTML = `<div class="text-rose-300">${esc(j.error || "Error")}</div>`;
      return;
    }

    const serSel = document.getElementById("wiSeriesFilter");
    if (serSel && Array.isArray(j.available_series)) {
      const curVal = serSel.value || "ALL";
      const optsHtml = `<option value="ALL">${esc(tr("Todas las series", "All series"))}</option>` +
        j.available_series.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
      serSel.innerHTML = optsHtml;
      serSel.value = j.available_series.includes(curVal) ? curVal : "ALL";
    }

    const act = j.actual || { trades: 0, total_pnl_usd: 0, win_rate: 0, profit_factor: 0, max_drawdown_usd: 0 };
    const sim = j.simulated || { trades: 0, total_pnl_usd: 0, win_rate: 0, profit_factor: 0, max_drawdown_usd: 0 };
    const delta = Number(j.delta_pnl_usd || 0);
    const deltaCls = delta > 0.01 ? "text-emerald-300" : delta < -0.01 ? "text-rose-300" : "text-slate-300";
    const fmtUsd = (v) => `${Number(v) >= 0 ? "+" : "-"}$${Math.abs(Number(v)).toFixed(2)}`;
    const fmtPf = (v) => (Number(v) >= 50 ? "∞" : Number(v).toFixed(2));

    const extraNotes = [];
    if (Number(j.fee_savings_usd || 0) > 0) extraNotes.push(`Ahorro Maker +$${Number(j.fee_savings_usd).toFixed(2)}`);
    if (Number(j.sl_savings_usd || 0) > 0) extraNotes.push(`Ahorro SL Cap +$${Number(j.sl_savings_usd).toFixed(2)}`);
    if (Number(j.filtered_out_trades || 0) > 0) extraNotes.push(`${j.filtered_out_trades} trades filtrados`);
    if (Array.isArray(j.excluded_series) && j.excluded_series.length) extraNotes.push(`Series excl.: ${j.excluded_series.join(", ")}`);
    if (Array.isArray(j.excluded_hours) && j.excluded_hours.length) extraNotes.push(`Horas excl.: ${j.excluded_hours.map((h) => `${String(h).padStart(2, "0")}h`).join(", ")}`);

    box.innerHTML = `
      <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div class="rounded-lg bg-[#060A13] border border-white/[0.06] p-2.5 space-y-1">
          <div class="text-[10px] uppercase tracking-wider text-slate-500">Historial Real (${act.trades} trades)</div>
          <div class="text-base font-bold ${act.total_pnl_usd >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${fmtUsd(act.total_pnl_usd)}</div>
          <div class="text-[10px] text-slate-400">WR ${Number(act.win_rate).toFixed(1)}% · PF ${fmtPf(act.profit_factor)} · DD -$${Number(act.max_drawdown_usd).toFixed(2)}</div>
        </div>
        <div class="rounded-lg bg-[#060A13] border border-emerald-500/25 p-2.5 space-y-1">
          <div class="text-[10px] uppercase tracking-wider text-emerald-300">Escenario Simulado (${sim.trades} trades)</div>
          <div class="text-base font-bold ${sim.total_pnl_usd >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${fmtUsd(sim.total_pnl_usd)}</div>
          <div class="text-[10px] text-slate-400">WR ${Number(sim.win_rate).toFixed(1)}% · PF ${fmtPf(sim.profit_factor)} · DD -$${Number(sim.max_drawdown_usd).toFixed(2)}</div>
        </div>
        <div class="rounded-lg bg-[#060A13] border border-white/[0.06] p-2.5 space-y-1">
          <div class="text-[10px] uppercase tracking-wider text-slate-500">Diferencia Neta (Delta)</div>
          <div class="text-base font-extrabold ${deltaCls}">${fmtUsd(delta)}</div>
          <div class="text-[10px] text-slate-400">WR ${j.delta_win_rate >= 0 ? "+" : ""}${Number(j.delta_win_rate || 0).toFixed(1)}% · DD ${j.delta_drawdown_usd >= 0 ? "mejora" : "sube"} $${Math.abs(Number(j.delta_drawdown_usd || 0)).toFixed(2)}</div>
        </div>
      </div>
      <div class="mt-2.5 pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px] font-sans">
        <span class="text-slate-200">${esc(j.summary_es || "")}</span>
        ${extraNotes.length ? `<span class="font-mono text-[10px] text-sky-300">${esc(extraNotes.join(" · "))}</span>` : ""}
      </div>`;
  } catch {
    if (!silent) {
      box.innerHTML = `<div class="text-rose-300">${esc(tr("Error de red ejecutando simulación What-If.", "Network error running What-If simulation."))}</div>`;
    }
  } finally {
    _whatIfInFlight = false;
  }
}

function renderShadowComparator(sc) {
  const noteEl = document.getElementById("shadowComparatorNote");
  const badgeEl = document.getElementById("shadowTotalRoundsBadge");
  const box = document.getElementById("shadowComparatorTableBox");
  if (!box) return;
  if (!sc || !Array.isArray(sc.profiles)) {
    box.innerHTML = `<div class="text-slate-500 py-4 text-center font-sans">${esc(tr("Sin datos de comparación disponibles.", "No comparison data available."))}</div>`;
    return;
  }
  if (noteEl && sc.sample_note_es) noteEl.textContent = sc.sample_note_es;
  if (badgeEl) badgeEl.textContent = `${sc.total_recorded_rounds || 0} ${tr("rondas reales", "real rounds")}`;

  const rowsHtml = sc.profiles.map((p) => {
    const hasData = Number(p.rounds || 0) > 0;
    const pnl = Number(p.pnl_usd || 0);
    const pnlCls = !hasData ? "text-slate-500" : pnl > 0 ? "text-emerald-300" : pnl < 0 ? "text-rose-300" : "text-slate-300";
    const pfStr = !hasData ? "--" : Number(p.profit_factor) >= 50 ? "∞" : Number(p.profit_factor).toFixed(2);
    const deltaStr = p.delta_vs_active_usd != null
      ? `${p.delta_vs_active_usd >= 0 ? "+" : "-"}$${Math.abs(p.delta_vs_active_usd).toFixed(2)}`
      : p.is_active ? tr("Activo", "Active") : "--";
    const deltaCls = p.delta_vs_active_usd != null
      ? (p.delta_vs_active_usd >= 0 ? "text-emerald-300" : "text-rose-300")
      : p.is_active ? "text-sky-300 font-bold" : "text-slate-500";
    const isBest = sc.best_observed_key && sc.best_observed_key === p.key;
    return `<tr class="${p.is_active ? 'bg-sky-500/[0.06]' : 'hover:bg-white/[0.02]'}">
      <td class="py-2 pr-3 text-slate-200 font-semibold whitespace-nowrap">
        ${esc(p.label_es)}
        ${p.is_active ? `<span class="ml-1.5 px-1.5 py-0.5 rounded bg-sky-500/20 border border-sky-400/40 text-sky-200 text-[9px] font-bold">ACTIVO</span>` : ""}
        ${isBest ? `<span class="ml-1 px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[9px] font-bold">LÍDER</span>` : ""}
      </td>
      <td class="py-2 pr-3 text-right tabular-nums text-slate-300">${p.rounds || 0}</td>
      <td class="py-2 pr-3 text-right tabular-nums text-slate-300">${hasData ? `${Number(p.win_rate).toFixed(1)}% (${p.wins}G/${p.losses}P)` : "--"}</td>
      <td class="py-2 pr-3 text-right tabular-nums text-slate-200">${pfStr}</td>
      <td class="py-2 pr-3 text-right tabular-nums text-slate-300">${hasData ? `${p.expectancy_usd >= 0 ? "+" : "-"}$${Math.abs(p.expectancy_usd).toFixed(2)}` : "--"}</td>
      <td class="py-2 pr-3 text-right tabular-nums font-bold ${pnlCls}">${hasData ? `${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)}` : "--"}</td>
      <td class="py-2 text-right tabular-nums ${deltaCls}">${esc(deltaStr)}</td>
    </tr>`;
  }).join("");

  box.innerHTML = `<table class="w-full text-left text-xs">
    <thead class="text-[10px] uppercase tracking-wider text-slate-500 border-b border-white/[0.08]">
      <tr>
        <th class="py-2 pr-3">Perfil / Estrategia</th>
        <th class="py-2 pr-3 text-right">Rondas</th>
        <th class="py-2 pr-3 text-right">Win Rate</th>
        <th class="py-2 pr-3 text-right">PF</th>
        <th class="py-2 pr-3 text-right">Expectativa</th>
        <th class="py-2 pr-3 text-right">PnL Real</th>
        <th class="py-2 text-right">vs Activo</th>
      </tr>
    </thead>
    <tbody class="divide-y divide-white/[0.05]">${rowsHtml}</tbody>
  </table>`;
}
