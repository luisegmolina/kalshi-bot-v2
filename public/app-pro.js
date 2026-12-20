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

function renderExecutionQuality(eq, markoutSummary) {
  const badge = document.getElementById("execQualityMakerBadge");
  const ratioEl = document.getElementById("eqMakerRatio");
  const fillsEl = document.getElementById("eqFillCounts");
  const feesTodayEl = document.getElementById("eqFeesToday");
  const feesTodayMetaEl = document.getElementById("eqFeesTodayMeta");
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
  if (feesTodayEl) feesTodayEl.textContent = `$${Number(eq.fees_today_usd || 0).toFixed(2)}`;
  if (feesTodayMetaEl) {
    feesTodayMetaEl.textContent = `${Number(eq.fees_today_pct_of_pnl || 0).toFixed(1)}% del PnL · M $${Number(eq.fees_today_maker_usd || 0).toFixed(2)} / T $${Number(eq.fees_today_taker_usd || 0).toFixed(2)}`;
  }
  if (feesEl) feesEl.textContent = `$${Number(eq.est_fees_paid_usd || 0).toFixed(2)}`;
  if (settleEl) settleEl.textContent = `${eq.settlement_exits || 0} ${tr("liquidaciones $1", "$1 settlements")}`;
  if (savedEl) savedEl.textContent = `+$${Number(eq.maker_savings_usd || 0).toFixed(2)}`;
  if (potEl) potEl.textContent = `+$${Number(eq.potential_extra_maker_savings_usd || 0).toFixed(2)}`;
  if (avgEl) avgEl.textContent = Number(eq.avg_entry_cents || 0) > 0 ? `${Number(eq.avg_entry_cents).toFixed(1)}¢` : "--¢";
  if (eeEl) eeEl.textContent = `${eq.total_entries || 0} ent. · ${eq.total_exits || 0} sal.`;

  const fmtMk = (v) => (v == null || !Number.isFinite(Number(v)) ? "--" : `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)}¢`);
  const setMk = (id, v) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = fmtMk(v);
    if (v == null || !Number.isFinite(Number(v))) el.className = "text-slate-400";
    else el.className = Number(v) >= 0 ? "text-emerald-300" : "text-rose-300";
  };
  if (markoutSummary) {
    setMk("eqMarkout5s", markoutSummary.avgMarkout5sCents);
    setMk("eqMarkout30s", markoutSummary.avgMarkout30sCents);
    setMk("eqMarkout60s", markoutSummary.avgMarkout60sCents);
    const toxEl = document.getElementById("eqToxicRate");
    if (toxEl) {
      const tx = markoutSummary.toxicFillRatePct5s;
      toxEl.textContent = tx == null ? "--" : `${Number(tx).toFixed(1)}%`;
      toxEl.className = tx != null && Number(tx) >= 35 ? "text-rose-300" : "text-slate-200";
    }
    const dragEl = document.getElementById("eqFeeRoundingDrag");
    if (dragEl) {
      const dr = markoutSummary.avgFeeRoundingDragCentsPerCt;
      dragEl.textContent = dr == null ? "--" : `+${Number(dr).toFixed(3)}¢/ct`;
    }
    const cntEl = document.getElementById("eqMarkoutCount");
    if (cntEl) cntEl.textContent = String(Number(markoutSummary.totalFills || 0));
  }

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

// ================= REAL-TIME ACTIVE PROFILE TOP-BAR HUD & PROFILE SWITCHERS =================

function inferClientPresetKey(cfg) {
  if (!cfg || typeof cfg !== "object") return "";
  const strat = String(cfg.strategy_mode || "");
  if (strat === "copilot_endgame" || Number(cfg.copilot_endgame_only || 0) === 1) return "";
  const model = String(cfg.prob_model || "");
  const maker = Number(cfg.maker_entry || 0) ? 1 : 0;
  if (strat === "ai_quant_hybrid") return "ai_hibrido";
  if (strat === "round_winner") return "ganar_ronda";
  if (strat === "smart_15m_automaton") return "automata_15m";
  if (strat === "chop_reversion") return "caza_latigazos";
  if (strat === "endgame_safe") return "endgame_safe";
  if (strat === "weekend_overreaction") return "reversion_finde";
  if (strat === "pro_context") {
    if (maker === 1) return "maker";
    if (Number(cfg.use_kelly || 0) === 0 && Number(cfg.max_price_cents || 76) <= 68 && Number(cfg.max_spread_cents || 5) <= 4) return "micro";
    if (Number(cfg.kelly_fraction || 0.25) <= 0.19 && Number(cfg.max_spread_cents || 5) <= 4) return "conservador";
    if (model === "student_t_jumps") return "equilibrado";
  }
  return "";
}

function renderActiveProfileHud(payload) {
  if (payload && typeof payload === "object") {
    if (payload.strategy_mode) STATE.strategyMode = payload.strategy_mode;
    else if (payload.config?.strategy_mode) STATE.strategyMode = payload.config.strategy_mode;
    if (payload.prob_model) STATE.probModel = payload.prob_model;
    else if (payload.config?.prob_model) STATE.probModel = payload.config.prob_model;
    if (payload.quick_op_mode) STATE.quickOpMode = payload.quick_op_mode;
    if (payload.auto_select_profile !== undefined) STATE.autoSelectProfile = Number(payload.auto_select_profile || 0) === 1;
    if (payload.admin_adaptive_mode !== undefined) STATE.adminAdaptiveMode = Number(payload.admin_adaptive_mode || 0) === 1;
    if (payload.admin_strategy_override !== undefined) STATE.adminStrategyOverride = String(payload.admin_strategy_override || "");
    if (payload.active_preset_key !== undefined) {
      STATE.activePresetKey = payload.active_preset_key || "";
    } else if (payload.config) {
      STATE.activePresetKey = inferClientPresetKey(payload.config);
    }
    if (payload.custom_preset_name !== undefined) {
      STATE.activeCustomPresetName = String(payload.custom_preset_name || "");
    }
  }

  const strat = String(STATE.strategyMode || "");
  const model = String(STATE.probModel || "");
  const stratFallbackMap = {
    weekend_overreaction: tr("Rev. Finde", "Wknd Rev."),
    ai_quant_hybrid: tr("IA + Quant", "AI + Quant"),
    copilot_endgame: tr("Copiloto + 1:30", "Copilot + 1:30"),
    copilot_manual: tr("Copiloto Manual", "Manual Copilot"),
    pro_context: tr("Pro Contexto", "Pro Context"),
    round_winner: tr("Macro 60m", "60m Macro"),
    smart_15m_automaton: tr("Autómata 15m", "15m Automaton"),
    endgame_safe: tr("Cierre 1:30", "Endgame 1:30"),
    chop_reversion: tr("Caza-Latigazos", "Whipsaw"),
    ai_gemini: tr("IA Gemini", "Gemini AI"),
  };
  const stratHuman = typeof window.__stratLabel === "function" ? window.__stratLabel(strat) : (stratFallbackMap[strat] || strat || "--");

  const hdrSt = document.getElementById("hdrActiveStrat");
  if (hdrSt) {
    hdrSt.textContent = model ? `${stratHuman} · ${model}` : stratHuman;
  }

  const btn = document.getElementById("hdrActiveProfileBtn");
  const dot = document.getElementById("hdrActiveProfileDot");
  const prefixEl = document.getElementById("hdrActiveProfilePrefix");
  const nameEl = document.getElementById("hdrActiveProfileName");
  const modeTag = document.getElementById("hdrActiveProfileModeTag");
  if (!btn || !nameEl) return;

  const key = String(STATE.activePresetKey || "").trim();
  const presetObj = key && typeof PRESETS === "object" && PRESETS ? PRESETS[key] : null;
  const isCopilotEndgame = STATE.quickOpMode === "copilot_endgame" || strat === "copilot_endgame";
  const isEn = STATE.lang === "en";

  let shortName = "";
  let fullName = "";
  let accent = "sky";

  if (isCopilotEndgame) {
    shortName = isEn ? "Copilot + 1:30" : "Copiloto + 1:30";
    fullName = isEn ? "Manual Copilot + Elite 1:30 Endgame" : "Copiloto Manual + Endgame Élite 1:30";
    accent = "emerald";
  } else if (presetObj) {
    shortName = (isEn ? presetObj.short_label_en || presetObj.label_en : presetObj.short_label || presetObj.label) || key;
    fullName = (isEn ? presetObj.label_en || presetObj.label : presetObj.label) || shortName;
    accent = presetObj.accent || "sky";
  } else if (STATE.activeCustomPresetName) {
    shortName = STATE.activeCustomPresetName;
    fullName = `${tr("Perfil Personalizado", "Custom Profile")}: ${STATE.activeCustomPresetName}`;
    accent = "purple";
  } else {
    shortName = stratFallbackMap[strat] || stratHuman || tr("Personalizado", "Custom");
    fullName = stratHuman || shortName;
    accent = "slate";
  }

  const accentStyles = {
    indigo: { btn: "bg-indigo-500/15 hover:bg-indigo-500/25 border-indigo-400/45 text-indigo-200", dot: "bg-indigo-400" },
    emerald: { btn: "bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/45 text-emerald-200", dot: "bg-emerald-400" },
    sky: { btn: "bg-sky-500/15 hover:bg-sky-500/25 border-sky-400/45 text-sky-200", dot: "bg-sky-400" },
    amber: { btn: "bg-amber-500/15 hover:bg-amber-500/25 border-amber-400/50 text-amber-200", dot: "bg-amber-400" },
    purple: { btn: "bg-purple-500/15 hover:bg-purple-500/25 border-purple-400/45 text-purple-200", dot: "bg-purple-400" },
    rose: { btn: "bg-rose-500/15 hover:bg-rose-500/25 border-rose-400/45 text-rose-200", dot: "bg-rose-400" },
    slate: { btn: "bg-slate-500/15 hover:bg-slate-500/25 border-slate-400/40 text-slate-200", dot: "bg-slate-400" },
  };
  const st = accentStyles[accent] || accentStyles.sky;

  const hasOverride = Boolean(STATE.adminStrategyOverride);
  const isAuto = Boolean(STATE.autoSelectProfile) && !hasOverride && !isCopilotEndgame;
  const isAdminAdaptive = Boolean(STATE.adminAdaptiveMode) && !hasOverride;

  const sig = `${key}|${shortName}|${hasOverride ? "OV" : ""}|${isAuto ? "AUTO" : ""}|${isAdminAdaptive ? "ADM" : ""}`;
  const changedLive = Boolean(STATE.lastRenderedProfileSig) && STATE.lastRenderedProfileSig !== sig;
  STATE.lastRenderedProfileSig = sig;

  if (prefixEl) prefixEl.textContent = tr("Perfil", "Profile");
  nameEl.textContent = shortName;

  btn.className = `hidden sm:inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border font-mono text-[10px] sm:text-[11px] font-bold transition-all cursor-pointer shrink-0 whitespace-nowrap ${st.btn}${changedLive ? " ring-1 ring-white/70" : ""}`;
  if (changedLive) {
    setTimeout(() => {
      btn.classList.remove("ring-1", "ring-white/70");
    }, 1600);
  }
  if (dot) {
    dot.className = `h-1.5 w-1.5 rounded-full shrink-0 ${st.dot}${isAuto ? " animate-pulse" : ""}`;
  }
  if (modeTag) {
    if (hasOverride) {
      modeTag.textContent = "LOCK";
      modeTag.className = "inline-flex items-center px-1 py-px rounded text-[8px] font-extrabold uppercase tracking-wider border bg-amber-500/25 border-amber-400/55 text-amber-200";
    } else if (isAdminAdaptive) {
      modeTag.textContent = "ADM";
      modeTag.className = "inline-flex items-center px-1 py-px rounded text-[8px] font-extrabold uppercase tracking-wider border bg-amber-500/20 border-amber-400/45 text-amber-200";
    } else if (isAuto) {
      modeTag.textContent = "AUTO";
      modeTag.className = "inline-flex items-center px-1 py-px rounded text-[8px] font-extrabold uppercase tracking-wider border bg-emerald-500/25 border-emerald-400/50 text-emerald-200";
    } else {
      modeTag.textContent = "";
      modeTag.className = "hidden";
    }
  }

  const modeDesc = hasOverride
    ? tr(`Bloqueado por Admin (${STATE.adminStrategyOverride})`, `Locked by Admin (${STATE.adminStrategyOverride})`)
    : isAdminAdaptive
    ? tr("Auto Admin Adaptativo", "Adaptive Admin Auto")
    : isAuto
    ? tr("Auto-Cambio Continuo ON", "Continuous Auto-Switch ON")
    : tr("Manual", "Manual");
  btn.title = `${tr("Perfil activo", "Active profile")}: ${fullName} · ${tr("Estrategia", "Strategy")}: ${stratHuman}${model ? ` (${model})` : ""} · ${tr("Control", "Control")}: ${modeDesc} — ${tr("Clic para abrir Perfiles & IA", "Click to open Profiles & AI")}`;
}

async function applyMarketProfileNow(seriesTicker) {
  const mpCard = document.querySelector(`.market-prof-card[data-series="${seriesTicker}"]`);
  const mpTxt = mpCard ? mpCard.textContent || "" : "";
  const mpKind = mpTxt.includes("DESCARTADO") ? "discarded" : mpTxt.includes("SOLO DEMO") ? "demo" : "live";
  if (!confirmRiskyProfile(seriesTicker, mpKind)) return;
  try {
    const r = await fetch("/api/presets/apply-market", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ series_ticker: seriesTicker }),
    });
    const j = await r.json();
    if (!j.ok) return showToast(j.error || tr("Error aplicando perfil de mercado", "Error applying market profile"), "err");
    STATE.series = j.series_ticker || seriesTicker;
    STATE.strategyMode = j.config.strategy_mode;
    STATE.probModel = j.config.prob_model;
    syncFormFromConfig(j.config);
    updateSeriesButtonsUi(STATE.series);
    highlightActivePresetCard();
    const btSel = document.getElementById("btSeries");
    if (btSel) btSel.value = STATE.series;
    renderActiveProfileHud({ active_preset_key: j.active_preset_key, config: j.config, custom_preset_name: "" });
    document.getElementById("activeModelLabel").textContent = j.config.prob_model;
    const lbl = STATE.lang === "en" ? (j.label_en || j.label_es) : j.label_es;
    showToast(
      tr(`Perfil calibrado "${lbl}" activado en ${STATE.series} (tu escala USD se conserva).`, `Calibrated profile "${lbl}" activated on ${STATE.series} (your USD scale is preserved).`),
      j.status === "live" ? "ok" : "warn"
    );
    loadChart(STATE.chartLimit);
    pollCopilot(true);
    pollLive();
  } catch {
    showToast(tr("Error de red aplicando perfil por mercado", "Network error applying market profile"), "err");
  }
}

async function applyPresetNow(presetKey) {
  if ((presetKey === "maker" || presetKey === "caza_latigazos") && !confirmRiskyProfile(presetKey, "discarded")) return;
  try {
    const r = await fetch("/api/presets/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preset_key: presetKey }),
    });
    const j = await r.json();
    if (!j.ok) return showToast(j.error || tr("Error aplicando perfil", "Error applying profile"), "err");
    STATE.strategyMode = j.config.strategy_mode;
    STATE.probModel = j.config.prob_model;
    syncFormFromConfig(j.config);
    highlightActivePresetCard();
    renderActiveProfileHud({ active_preset_key: j.active_preset_key || presetKey, config: j.config, custom_preset_name: "" });
    document.getElementById("activeModelLabel").textContent = j.config.prob_model;
    showToast(
      tr(`Estrategia "${j.label}" activada (tu escala de capital y límites se conservan).`, `Strategy "${j.label}" activated (your capital scale and limits are preserved).`),
      "ok"
    );
    pollLive();
  } catch {
    showToast(tr("Error de red aplicando perfil", "Network error applying profile"), "err");
  }
}

function updateAutoProfileButtonsUi() {
  const on = Boolean(STATE.autoSelectProfile);
  const cmdBtn = document.getElementById("btnCmdAutoToggle");
  if (cmdBtn) {
    cmdBtn.textContent = on ? tr("Auto-Cambio: ON", "Auto-Switch: ON") : tr("Auto-Cambio: OFF", "Auto-Switch: OFF");
    cmdBtn.className =
      "px-3 py-1.5 rounded-md border text-xs font-semibold transition-colors cursor-pointer " +
      (on
        ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
        : "bg-white/[0.04] hover:bg-white/[0.09] border-white/15 text-slate-300");
  }
  const stratBtn = document.getElementById("btnStratAutoToggle");
  if (stratBtn) {
    stratBtn.textContent = on
      ? tr("Auto-Cambio Continuo: ON", "Continuous Auto-Switch: ON")
      : tr("Auto-Cambio Continuo: OFF", "Continuous Auto-Switch: OFF");
    stratBtn.className =
      "px-3.5 py-2.5 rounded-lg border text-xs font-bold transition-colors cursor-pointer " +
      (on
        ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
        : "bg-white/[0.05] hover:bg-white/[0.1] border-white/15 text-slate-200");
  }
  const cfgSel = document.getElementById("cfg_auto_select_profile");
  if (cfgSel) cfgSel.value = on ? "1" : "0";
}

function renderAutoProfileSummary(rec, showResultBox = false) {
  if (!rec) return;
  STATE.lastAutoDecision = rec;
  const cond = STATE.lang === "en" ? (rec.market_condition_en || rec.market_condition_es) : rec.market_condition_es;
  const reason = STATE.lang === "en" ? (rec.reason_en || rec.reason_es) : rec.reason_es;

  const cCond = document.getElementById("cmdAutoCondition");
  const cBest = document.getElementById("cmdAutoBestLabel");
  const cConf = document.getElementById("cmdAutoConf");
  const cReason = document.getElementById("cmdAutoReason");
  if (cCond) cCond.textContent = cond || "--";
  if (cBest) cBest.textContent = rec.label || rec.recommended_key;
  if (cConf) cConf.textContent = `${tr("Ajuste", "Fit")} ${rec.confidence}/100`;
  if (cReason) cReason.textContent = reason || "";

  const box = document.getElementById("autoProfileResultBox");
  if (box) {
    const lblEl = document.getElementById("autoProfLabel");
    const condEl = document.getElementById("autoProfCond");
    const confEl = document.getElementById("autoProfConf");
    const rsnEl = document.getElementById("autoProfReason");
    const metEl = document.getElementById("autoProfMetrics");
    const top3El = document.getElementById("autoProfTop3");
    const applyBtn = document.getElementById("autoProfApplyBtn");

    if (lblEl) lblEl.textContent = rec.label || rec.recommended_key;
    if (condEl) condEl.textContent = cond || "--";
    if (confEl) confEl.textContent = `${tr("Ajuste heurístico", "Rule-based fit")} ${rec.confidence}/100`;
    if (rsnEl) rsnEl.textContent = reason || "";

    if (metEl && rec.metrics) {
      const m = rec.metrics;
      const sprTxt = m.spread_cents != null ? `${m.spread_cents}¢` : "--";
      metEl.textContent = `${tr("Régimen", "Regime")}: ${m.regime} · Macro60m: ${m.macro_60m_score >= 0 ? "+" : ""}${m.macro_60m_score}% · ATR: ${Number(m.atr_pct || 0).toFixed(3)}% · Spread: ${sprTxt} · RSI: ${m.rsi} · ${tr("Falta", "Left")}: ${m.minutes_left}m`;
    }

    if (top3El && Array.isArray(rec.top_candidates)) {
      top3El.innerHTML = rec.top_candidates
        .map((c, idx) => {
          const fit = STATE.lang === "en" ? (c.fit_en || c.fit_es) : c.fit_es;
          const isFirst = idx === 0;
          return `<div class="rounded-lg border ${isFirst ? "border-emerald-400/60 bg-[#063425]" : "border-white/15 bg-[#091815]"} p-2.5 space-y-1">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-bold text-white truncate">#${idx + 1} ${esc(c.label)}</span>
              <span class="font-mono text-[11px] font-bold ${isFirst ? "text-emerald-300" : "text-slate-300"} tabular-nums">${c.score}/100</span>
            </div>
            <p class="text-[11px] text-slate-200 leading-snug">${esc(fit)}</p>
          </div>`;
        })
        .join("");
    }

    if (applyBtn) {
      applyBtn.onclick = () => applyPresetNow(rec.recommended_key);
    }

    if (showResultBox) {
      box.classList.remove("hidden");
    }
  }
}

async function runAutoSelectProfile(applyNow = true) {
  const btn1 = document.getElementById("btnCmdAutoSelect");
  const btn2 = document.getElementById("btnStratAutoSelect");
  if (btn1) { btn1.disabled = true; btn1.textContent = tr("Evaluando...", "Evaluating..."); }
  if (btn2) { btn2.disabled = true; btn2.textContent = tr("Evaluando mercado...", "Evaluating market..."); }
  try {
    const r = await fetch("/api/presets/auto-select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apply: applyNow }),
    });
    const j = await r.json();
    if (!j.ok || !j.recommendation) {
      showToast(j.error || tr("No se pudo evaluar el perfil automático.", "Could not evaluate auto-profile."), "err");
      return;
    }
    const rec = j.recommendation;
    renderAutoProfileSummary(rec, true);
    if (j.config) {
      STATE.strategyMode = j.config.strategy_mode;
      STATE.probModel = j.config.prob_model;
      syncFormFromConfig(j.config);
      highlightActivePresetCard();
      renderActiveProfileHud({ active_preset_key: j.active_preset_key || rec.recommended_key, config: j.config, custom_preset_name: "" });
      document.getElementById("activeModelLabel").textContent = j.config.prob_model;
    }
    const cond = STATE.lang === "en" ? rec.market_condition_en : rec.market_condition_es;
    showToast(
      tr(
        `Perfil recomendado "${rec.label}" aplicado para ${cond} (ajuste ${rec.confidence}/100).`,
        `Recommended profile "${rec.label}" applied for ${cond} (fit ${rec.confidence}/100).`
      ),
      "ok",
      tr("Perfil Recomendado Aplicado", "Recommended Profile Applied")
    );
    pollLive();
  } catch {
    showToast(tr("Error de red calculando el perfil óptimo.", "Network error computing optimal profile."), "err");
  } finally {
    if (btn1) { btn1.disabled = false; btn1.textContent = tr("Evaluar y Aplicar Perfil", "Evaluate and Apply Profile"); }
    if (btn2) { btn2.disabled = false; btn2.textContent = tr("Aplicar Perfil Recomendado", "Apply Recommended Profile"); }
  }
}

async function toggleAutoProfileMode() {
  const nextEnabled = !STATE.autoSelectProfile;
  try {
    const r = await fetch("/api/bot/auto-profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: nextEnabled, apply_now: nextEnabled }),
    });
    const j = await r.json();
    if (!j.ok) {
      showToast(j.error || tr("Error cambiando modo Auto-Perfil", "Error toggling Auto-Profile mode"), "err");
      return;
    }
    STATE.autoSelectProfile = Number(j.auto_select_profile || 0) === 1;
    updateAutoProfileButtonsUi();
    if (j.recommendation) renderAutoProfileSummary(j.recommendation, STATE.autoSelectProfile);
    if (j.config) {
      STATE.strategyMode = j.config.strategy_mode;
      STATE.probModel = j.config.prob_model;
      syncFormFromConfig(j.config);
      highlightActivePresetCard();
      renderActiveProfileHud({
        active_preset_key: j.active_preset_key,
        auto_select_profile: j.auto_select_profile,
        config: j.config,
        custom_preset_name: "",
      });
      document.getElementById("activeModelLabel").textContent = j.config.prob_model;
    } else {
      renderActiveProfileHud({ active_preset_key: j.active_preset_key, auto_select_profile: j.auto_select_profile });
    }
    showToast(
      STATE.autoSelectProfile
        ? tr(
            `Auto-Cambio Continuo ACTIVADO. Perfil actual: "${j.recommendation?.label || STATE.strategyMode}".`,
            `Continuous Auto-Switch ENABLED. Active profile: "${j.recommendation?.label || STATE.strategyMode}".`
          )
        : tr("Auto-Cambio Continuo DESACTIVADO (modo manual).", "Continuous Auto-Switch DISABLED (manual mode)."),
      STATE.autoSelectProfile ? "ok" : "info"
    );
    pollLive();
  } catch {
    showToast(tr("Error de red actualizando Auto-Perfil", "Network error updating Auto-Profile"), "err");
  }
}

// ================= GUIDED 3-STEP ONBOARDING WIZARD =================
const ONBOARDING_STATE = {
  step: 1,
  mode: "demo",
  tier: "estandar",
  opMode: "copilot_endgame",
};

function openOnboardingWizard(step = 1) {
  const modal = document.getElementById("onboardingModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  setOnboardingMode(ONBOARDING_STATE.mode || "demo");
  selectOnboardingTier(ONBOARDING_STATE.tier || "estandar");
  selectOnboardingOpMode(ONBOARDING_STATE.opMode || "copilot_endgame");
  setOnboardingStep(step);
}

function closeOnboardingWizard() {
  const modal = document.getElementById("onboardingModal");
  if (modal) modal.classList.add("hidden");
  try { sessionStorage.setItem("kqp_onboarding_dismissed", "1"); } catch {}
}

function setOnboardingStep(step) {
  const s = Math.max(1, Math.min(3, Math.trunc(Number(step) || 1)));
  ONBOARDING_STATE.step = s;
  for (let i = 1; i <= 3; i++) {
    const pane = document.getElementById(`onbStep${i}`);
    const tab = document.getElementById(`onbTab${i}`);
    if (pane) pane.classList.toggle("hidden", i !== s);
    if (tab) {
      tab.className =
        i === s
          ? "py-1.5 px-2 rounded-md border border-emerald-400/50 bg-emerald-500/15 text-emerald-200 font-bold cursor-pointer"
          : i < s
          ? "py-1.5 px-2 rounded-md border border-sky-400/40 bg-sky-500/10 text-sky-200 font-semibold cursor-pointer"
          : "py-1.5 px-2 rounded-md border border-white/10 bg-white/[0.03] text-slate-400 font-semibold cursor-pointer";
    }
  }
}

function setOnboardingMode(mode) {
  const m = mode === "live" ? "live" : "demo";
  ONBOARDING_STATE.mode = m;
  const bDemo = document.getElementById("onbModeDemo");
  const bLive = document.getElementById("onbModeLive");
  if (bDemo) {
    bDemo.className =
      m === "demo"
        ? "flex-1 py-2 rounded-lg border border-sky-400/60 bg-sky-500/20 text-sky-100 font-bold cursor-pointer"
        : "flex-1 py-2 rounded-lg border border-white/10 bg-white/[0.03] text-slate-400 font-semibold cursor-pointer";
  }
  if (bLive) {
    bLive.className =
      m === "live"
        ? "flex-1 py-2 rounded-lg border border-amber-400/60 bg-amber-500/20 text-amber-100 font-bold cursor-pointer"
        : "flex-1 py-2 rounded-lg border border-white/10 bg-white/[0.03] text-slate-400 font-semibold cursor-pointer";
  }
}

function selectOnboardingTier(tier) {
  ONBOARDING_STATE.tier = tier || "estandar";
  document.querySelectorAll("[data-onb-tier]").forEach((btn) => {
    const active = btn.getAttribute("data-onb-tier") === ONBOARDING_STATE.tier;
    btn.className = active
      ? "p-2.5 rounded-lg border border-emerald-400/60 bg-emerald-500/15 text-left cursor-pointer"
      : "p-2.5 rounded-lg border border-white/10 bg-[#090D16] text-left cursor-pointer";
  });
}

function selectOnboardingOpMode(opMode) {
  ONBOARDING_STATE.opMode = opMode === "autonomous" ? "autonomous" : "copilot_endgame";
  const cBtn = document.getElementById("onbOpCopilot");
  const aBtn = document.getElementById("onbOpAuto");
  if (cBtn) {
    cBtn.className =
      ONBOARDING_STATE.opMode === "copilot_endgame"
        ? "p-3 rounded-lg border border-sky-400/60 bg-sky-500/15 text-left cursor-pointer space-y-1"
        : "p-3 rounded-lg border border-white/10 bg-[#090D16] text-left cursor-pointer space-y-1";
  }
  if (aBtn) {
    aBtn.className =
      ONBOARDING_STATE.opMode === "autonomous"
        ? "p-3 rounded-lg border border-emerald-400/60 bg-emerald-500/15 text-left cursor-pointer space-y-1"
        : "p-3 rounded-lg border border-white/10 bg-[#090D16] text-left cursor-pointer space-y-1";
  }
}

async function runOnboardingConnectionTest() {
  const box = document.getElementById("onbConnResultBox");
  const btn = document.getElementById("btnOnbTestConn");
  if (!box) return;
  const apiKeyId = String(document.getElementById("onbApiKeyId")?.value || "").trim();
  const privateKeyPem = String(document.getElementById("onbPrivateKeyPem")?.value || "").trim();
  box.className = "rounded-lg bg-[#070B14] border border-sky-500/35 p-4 font-mono text-xs text-sky-200 min-h-[76px] flex items-center justify-center text-center";
  box.textContent = `Probando conexión ${ONBOARDING_STATE.mode.toUpperCase()} con Kalshi...`;
  if (btn) btn.disabled = true;
  try {
    const r = await fetch("/api/test-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: ONBOARDING_STATE.mode,
        api_key_id: apiKeyId || undefined,
        private_key_pem: privateKeyPem || undefined,
        save_if_valid: true,
      }),
    });
    const j = await r.json();
    if (j.ok) {
      box.className = "rounded-lg bg-emerald-500/10 border border-emerald-400/45 p-4 font-mono text-xs text-emerald-200 min-h-[76px] flex flex-col items-center justify-center text-center gap-1";
      box.innerHTML = `<div class="font-bold">✓ Conexión ${ONBOARDING_STATE.mode.toUpperCase()} exitosa y guardada</div><div>Saldo disponible: <strong>$${Number(j.balance_usd ?? j.balance ?? 0).toFixed(2)} USD</strong> · Latencia: ${Number(j.latency_ms || 0)}ms</div>`;
      const apiBanner = document.getElementById("apiBanner");
      if (apiBanner) apiBanner.classList.add("hidden");
    } else {
      box.className = "rounded-lg bg-rose-500/10 border border-rose-400/45 p-4 font-mono text-xs text-rose-200 min-h-[76px] flex items-center justify-center text-center";
      box.textContent = `✕ ${j.error || "No se pudo conectar con Kalshi. Revisa tu API Key ID y PEM."}`;
    }
  } catch {
    box.className = "rounded-lg bg-rose-500/10 border border-rose-400/45 p-4 font-mono text-xs text-rose-200 min-h-[76px] flex items-center justify-center text-center";
    box.textContent = "✕ Error de red al probar conexión con Kalshi.";
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function finishOnboardingWizard() {
  const statusEl = document.getElementById("onbFinishStatus");
  const btn = document.getElementById("btnOnbFinish");
  if (btn) btn.disabled = true;
  if (statusEl) {
    statusEl.className = "rounded-lg p-2.5 text-xs font-mono bg-sky-500/10 border border-sky-400/35 text-sky-200";
    statusEl.textContent = "Aplicando escala de capital y modo operativo...";
    statusEl.classList.remove("hidden");
  }
  try {
    const [rTier, rMode] = await Promise.all([
      fetch("/api/capital-tiers/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier: ONBOARDING_STATE.tier }),
      }),
      fetch("/api/bot/quick-mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op_mode: ONBOARDING_STATE.opMode }),
      }),
    ]);
    const jTier = await rTier.json().catch(() => ({}));
    const jMode = await rMode.json().catch(() => ({}));
    if (jTier.ok && jMode.ok) {
      try { localStorage.setItem("kqp_onboarding_completed", "1"); } catch {}
      closeOnboardingWizard();
      if (typeof showToast === "function") {
        showToast("✓ Configuración inicial lista. ¡Bienvenido a Kalshi Quant Pro!", "ok");
      }
      if (typeof pollLive === "function") pollLive();
    } else {
      if (statusEl) {
        statusEl.className = "rounded-lg p-2.5 text-xs font-mono bg-rose-500/10 border border-rose-400/45 text-rose-200";
        statusEl.textContent = jTier.error || jMode.error || "No se pudo aplicar la configuración inicial.";
      }
    }
  } catch {
    if (statusEl) {
      statusEl.className = "rounded-lg p-2.5 text-xs font-mono bg-rose-500/10 border border-rose-400/45 text-rose-200";
      statusEl.textContent = "Error de red aplicando la configuración inicial.";
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

if (typeof window !== "undefined" && !window.__kqpOnboardingInit) {
  window.__kqpOnboardingInit = true;
  setTimeout(() => {
    try {
      const apiBanner = document.getElementById("apiBanner");
      const missingKeys = apiBanner && !apiBanner.classList.contains("hidden");
      const dismissed = sessionStorage.getItem("kqp_onboarding_dismissed") === "1";
      const completed = localStorage.getItem("kqp_onboarding_completed") === "1";
      if (missingKeys && !dismissed && !completed) {
        openOnboardingWizard(1);
      }
    } catch {}
  }, 1200);
}


