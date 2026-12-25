(function () {
  "use strict";

  const state = {
    asset: "BTC",
    timeframe: "15m",
    overlays: {
      ema: true,
      bb: true,
      donchian: true,
      vwap: true,
    },
    chartsData: null,
    chartsFetching: false,
    analyticsSource: "live", // "live" | "backtest"
    analyticsMode: "all",
    analyticsAsset: "ALL",
    analyticsData: null,
    analyticsFetching: false,
    pollTimer: null,
  };

  function syncAnalyticsSelectControls(countsByMode) {
    const modeSel = document.getElementById("cbAnModeFilter");
    if (modeSel) {
      if (countsByMode && typeof countsByMode === "object") {
        const optAll = modeSel.querySelector('option[value="all"]');
        const optPaper = modeSel.querySelector('option[value="paper"]');
        const optLive = modeSel.querySelector('option[value="live"]');
        if (optAll) optAll.textContent = `Modo: Todos (${Number(countsByMode.all || 0)})`;
        if (optPaper) optPaper.textContent = `Modo: Paper (${Number(countsByMode.paper || 0)})`;
        if (optLive) optLive.textContent = `Modo: LIVE (${Number(countsByMode.live || 0)})`;
      }
      if (modeSel.value !== state.analyticsMode) modeSel.value = state.analyticsMode;
    }
    const assetSel = document.getElementById("cbAnAssetFilter");
    if (assetSel && assetSel.value !== state.analyticsAsset) {
      assetSel.value = state.analyticsAsset;
    }
  }

  let lwMarketChart = null;
  let lwAnEquityChart = null;
  let lwAnDdChart = null;
  let marketResizeObs = null;
  let anResizeObs = null;

  function fmtMoney(v, withSign) {
    const n = Number(v) || 0;
    const sign = withSign ? (n > 0 ? "+" : n < 0 ? "-" : "") : n < 0 ? "-" : "";
    return sign + "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function apiGet(url, retryCount = 1) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retryCount; attempt++) {
      try {
        const res = await fetch(url, {
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        if (!data || typeof data !== "object") {
          const transient = res.status === 502 || res.status === 503 || res.status === 504 || res.status === 0;
          if (transient && attempt < retryCount) {
            await new Promise((r) => setTimeout(r, 350));
            continue;
          }
          if (res.status === 401) {
            throw new Error("Sesión expirada. Recarga e inicia sesión nuevamente.");
          }
          throw new Error(`Error temporal del servidor (HTTP ${res.status || "red"})`);
        }
        if (!res.ok || data.ok === false) {
          throw new Error(data.error || "HTTP " + res.status);
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (attempt < retryCount) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
      }
    }
    throw lastErr || new Error("No se pudo conectar con Analítica Coinbase.");
  }

  async function apiPost(url, bodyObj) {
    const res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyObj || {}),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!data || typeof data !== "object") {
      throw new Error(`Error del servidor (HTTP ${res.status || "red"})`);
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || "HTTP " + res.status);
    }
    return data;
  }

  function fmtShortUtc(iso) {
    if (!iso) return "--";
    return String(iso).replace("T", " ").slice(0, 16);
  }

  function fmtTradePrice(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function setSegmentedActive(ids, activeId, activeClass, idleClass) {
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.className = id === activeId ? activeClass : idleClass;
    }
  }

  function destroyMarketChart() {
    if (lwMarketChart) {
      try {
        lwMarketChart.remove();
      } catch {}
      lwMarketChart = null;
    }
  }

  function destroyAnalyticsCharts() {
    if (lwAnEquityChart) {
      try {
        lwAnEquityChart.remove();
      } catch {}
      lwAnEquityChart = null;
    }
    if (lwAnDdChart) {
      try {
        lwAnDdChart.remove();
      } catch {}
      lwAnDdChart = null;
    }
  }

  function renderCandlestickFallbackSvg(container, candles) {
    const slice = candles.slice(-60);
    if (slice.length < 2) {
      container.innerHTML = '<div class="text-slate-400">Sin velas suficientes para graficar.</div>';
      return;
    }
    const minLow = Math.min(...slice.map((c) => c.low));
    const maxHigh = Math.max(...slice.map((c) => c.high));
    const span = Math.max(1e-6, maxHigh - minLow);
    const w = 720;
    const h = 300;
    const step = (w - 20) / slice.length;
    const shapes = slice
      .map((c, idx) => {
        const x = 10 + idx * step + step * 0.5;
        const yHigh = 16 + ((maxHigh - c.high) / span) * (h - 32);
        const yLow = 16 + ((maxHigh - c.low) / span) * (h - 32);
        const yOpen = 16 + ((maxHigh - c.open) / span) * (h - 32);
        const yClose = 16 + ((maxHigh - c.close) / span) * (h - 32);
        const bull = c.close >= c.open;
        const color = bull ? "#10B981" : "#F43F5E";
        const bodyTop = Math.min(yOpen, yClose);
        const bodyH = Math.max(2, Math.abs(yClose - yOpen));
        const bw = Math.max(2, step * 0.58);
        return `<line x1="${x.toFixed(1)}" y1="${yHigh.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yLow.toFixed(1)}" stroke="${color}" stroke-width="1"/><rect x="${(x - bw / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${bw.toFixed(1)}" height="${bodyH.toFixed(1)}" fill="${color}"/>`;
      })
      .join("");
    container.innerHTML = `<svg viewBox="0 0 ${w} ${h}" class="w-full h-full">${shapes}</svg>`;
  }

  function renderLiveMarketChart(data) {
    const container = document.getElementById("cbLiveMarketChart");
    if (!container) return;
    const candles = Array.isArray(data?.candles) ? data.candles : [];
    if (candles.length < 5) {
      destroyMarketChart();
      container.innerHTML = '<div class="text-slate-400">Esperando historial de velas de Coinbase…</div>';
      return;
    }

    if (!window.LightweightCharts || typeof window.LightweightCharts.createChart !== "function") {
      renderCandlestickFallbackSvg(container, candles);
      return;
    }

    destroyMarketChart();
    container.innerHTML = "";
    const width = Math.max(260, container.clientWidth || 640);
    const height = Math.max(280, container.clientHeight || 380);
    const priceDecimals = data.asset === "BTC" ? 0 : 2;
    const minMove = data.asset === "BTC" ? 5 : data.asset === "ETH" ? 0.5 : 0.01;

    lwMarketChart = window.LightweightCharts.createChart(container, {
      width,
      height,
      layout: {
        background: { color: "#090D16" },
        textColor: "#94A3B8",
        fontFamily: "JetBrains Mono, monospace",
      },
      grid: {
        vertLines: { color: "rgba(255,255,255,0.04)" },
        horzLines: { color: "rgba(255,255,255,0.04)" },
      },
      crosshair: { mode: 0 },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: {
        borderColor: "rgba(255,255,255,0.1)",
        timeVisible: true,
        secondsVisible: false,
      },
    });

    const candleSeries = lwMarketChart.addCandlestickSeries({
      upColor: "#10B981",
      downColor: "#F43F5E",
      borderUpColor: "#10B981",
      borderDownColor: "#F43F5E",
      wickUpColor: "#10B981",
      wickDownColor: "#F43F5E",
      priceFormat: { type: "price", precision: priceDecimals, minMove },
    });
    candleSeries.setData(
      candles.map((c) => ({
        time: c.time,
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
      }))
    );

    const volSeries = lwMarketChart.addHistogramSeries({
      priceFormat: { type: "volume" },
      priceScaleId: "",
    });
    volSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
    });
    volSeries.setData(
      candles.map((c) => ({
        time: c.time,
        value: Number(c.volume) || 0,
        color: c.close >= c.open ? "rgba(16, 185, 129, 0.25)" : "rgba(244, 63, 94, 0.25)",
      }))
    );

    const ov = data.overlays || {};
    const addLine = (pts, color, lineWidth, lineStyle) => {
      if (!Array.isArray(pts) || pts.length < 2) return;
      const s = lwMarketChart.addLineSeries({
        color,
        lineWidth: lineWidth || 1,
        lineStyle: lineStyle || 0,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      s.setData(pts.map((p) => ({ time: p.time, value: Number(p.value) })));
    };

    if (state.overlays.ema) {
      addLine(ov.ema20, "#38BDF8", 1.5);
      addLine(ov.ema50, "#F59E0B", 1.5);
      addLine(ov.ema200, "#A78BFA", 1.5);
    }
    if (state.overlays.bb) {
      addLine(ov.bbUpper, "rgba(129, 140, 248, 0.75)", 1, 2);
      addLine(ov.bbMiddle, "rgba(129, 140, 248, 0.45)", 1, 1);
      addLine(ov.bbLower, "rgba(129, 140, 248, 0.75)", 1, 2);
    }
    if (state.overlays.donchian) {
      addLine(ov.donchianUpper, "#10B981", 1.25, 2);
      addLine(ov.donchianLower, "#F43F5E", 1.25, 2);
    }
    if (state.overlays.vwap) {
      addLine(ov.vwapUtc, "#FBBF24", 1.75, 0);
    }

    lwMarketChart.timeScale().fitContent();

    if (!marketResizeObs && typeof ResizeObserver === "function") {
      marketResizeObs = new ResizeObserver(() => {
        if (lwMarketChart && container.clientWidth > 0) {
          lwMarketChart.applyOptions({
            width: container.clientWidth,
            height: Math.max(280, container.clientHeight || 380),
          });
        }
      });
      marketResizeObs.observe(container);
    }
  }

  function renderGateListHtml(sysDiag) {
    const gates = Array.isArray(sysDiag?.gates) ? sysDiag.gates : [];
    if (gates.length === 0) {
      return '<div class="text-slate-400 py-2">Sin evaluación disponible aún.</div>';
    }
    return gates
      .map((g) => {
        const statusCls = g.passed ? "text-emerald-300" : "text-rose-300";
        const rowBorder = g.passed ? "border-white/[0.06] bg-white/[0.02]" : "border-rose-500/25 bg-rose-500/[0.06]";
        return `<div class="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg border ${rowBorder}">
          <div class="min-w-0">
            <div class="font-bold text-slate-100">${esc(g.label)}</div>
            <div class="text-[10px] text-slate-400">Req: ${esc(g.required)}</div>
          </div>
          <div class="text-right shrink-0">
            <div class="font-bold ${statusCls}">${g.passed ? "PASA" : "BLOQUEA"}</div>
            <div class="text-[11px] text-slate-300 tabular-nums">${esc(g.actual)}</div>
          </div>
        </div>`;
      })
      .join("");
  }

  function renderChartsPayload(data) {
    state.chartsData = data;
    const dec = data.asset === "BTC" ? 2 : data.asset === "SOL" ? 2 : 2;
    const setTxt = (id, val, cls) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = val;
      if (cls) el.className = cls;
    };

    setTxt("cbChStatPrice", "$" + Number(data.lastPrice || 0).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }));
    setTxt("cbChStatProduct", data.productId || "--");
    const chg = Number(data.changePctWindow || 0);
    setTxt(
      "cbChStatChange",
      (chg >= 0 ? "+" : "") + chg.toFixed(2) + "%",
      "text-base sm:text-lg font-extrabold font-mono tabular-nums " + (chg >= 0 ? "text-emerald-300" : "text-rose-300")
    );
    setTxt("cbChStatBars", (data.barsCount || 0) + " velas (" + data.timeframe + ")");
    setTxt("cbChStatSpread", Number(data.spreadBps || 0).toFixed(1) + " bps");
    setTxt(
      "cbChStatBidAsk",
      data.bestBid > 0 ? "$" + Number(data.bestBid).toLocaleString("en-US") + " / $" + Number(data.bestAsk).toLocaleString("en-US") : "-- / --"
    );

    const g = data.gates || {};
    const regimeColors = {
      TREND_UP: "text-sm sm:text-base font-extrabold font-mono text-emerald-300",
      TREND_DOWN: "text-sm sm:text-base font-extrabold font-mono text-rose-300",
      RANGE_CALM: "text-sm sm:text-base font-extrabold font-mono text-cyan-300",
      VOL_SHOCK: "text-sm sm:text-base font-extrabold font-mono text-amber-300",
      NEUTRAL: "text-sm sm:text-base font-extrabold font-mono text-slate-300",
    };
    setTxt("cbChStatRegime", g.regime || "NEUTRAL", regimeColors[g.regime] || regimeColors.NEUTRAL);
    setTxt("cbChStatAdx", "ADX 1h: " + Number(g.adx1h || 0).toFixed(1));
    setTxt("cbChStatRsi", Number(data.rsi14 || 0).toFixed(1));
    setTxt("cbChStatBbPct", "BB %ile: " + Number(g.bbWidthPctile || 0).toFixed(1));
    setTxt("cbChStatAtr", "$" + Number(data.atr || 0).toFixed(data.asset === "SOL" ? 3 : 2));
    setTxt("cbChStatAtrPct", "Volatilidad: " + Number(data.atrPct || 0).toFixed(2) + "%");

    setTxt("cbChBlockerText", "Estado Entrada (" + data.asset + "): " + (g.primaryBlocker || "Monitoreando"));
    setTxt("cbChSessionTag", g.sessionAllowed ? "Sesión Permitida" : "Sesión Bloqueada (" + (g.sessionReason || "") + ")");

    const s1Ready = document.getElementById("cbChS1ReadyBadge");
    if (s1Ready && g.s1) {
      s1Ready.textContent = !g.s1.enabled ? "DESHABILITADO" : g.s1.ready ? "LISTO PARA ENTRAR" : "ESPERANDO";
      s1Ready.className = !g.s1.enabled
        ? "font-mono text-[11px] font-bold text-slate-400"
        : g.s1.ready
          ? "font-mono text-[11px] font-bold text-emerald-300"
          : "font-mono text-[11px] font-bold text-amber-300";
    }
    const s2Ready = document.getElementById("cbChS2ReadyBadge");
    if (s2Ready && g.s2) {
      s2Ready.textContent = !g.s2.enabled ? "DESHABILITADO" : g.s2.ready ? "ARMADO POST-ONLY" : "ESPERANDO";
      s2Ready.className = !g.s2.enabled
        ? "font-mono text-[11px] font-bold text-slate-400"
        : g.s2.ready
          ? "font-mono text-[11px] font-bold text-cyan-300"
          : "font-mono text-[11px] font-bold text-amber-300";
    }

    setTxt("cbChS1Sub", g.s1?.primaryBlocker ? "Filtro actual: " + g.s1.primaryBlocker : "Checklist S1");
    setTxt("cbChS2Sub", g.s2?.primaryBlocker ? "Filtro actual: " + g.s2.primaryBlocker : "Checklist S2");

    const s1Box = document.getElementById("cbChartsGatesS1");
    if (s1Box) s1Box.innerHTML = renderGateListHtml(g.s1);
    const s2Box = document.getElementById("cbChartsGatesS2");
    if (s2Box) s2Box.innerHTML = renderGateListHtml(g.s2);

    renderLiveMarketChart(data);
  }

  function renderLightweightAreaChart(containerId, refSlot, points, opts) {
    const container = document.getElementById(containerId);
    if (!container) return null;
    if (!Array.isArray(points) || points.length < 2) {
      if (refSlot) {
        try {
          refSlot.remove();
        } catch {}
      }
      container.innerHTML = `<div class="text-slate-400 px-3 text-center">${esc(opts.emptyText || "Sin datos suficientes aún.")}</div>`;
      return null;
    }

    if (!window.LightweightCharts || typeof window.LightweightCharts.createChart !== "function") {
      container.innerHTML = `<div class="text-slate-400">${points.length} puntos disponibles.</div>`;
      return null;
    }

    if (refSlot) {
      try {
        refSlot.remove();
      } catch {}
    }
    container.innerHTML = "";
    const chart = window.LightweightCharts.createChart(container, {
      width: Math.max(240, container.clientWidth || 480),
      height: Math.max(200, container.clientHeight || 240),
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
      timeScale: { borderColor: "rgba(255,255,255,0.1)", timeVisible: Boolean(opts.timeVisible) },
    });
    const series = chart.addAreaSeries({
      lineColor: opts.lineColor || "#38BDF8",
      topColor: opts.topColor || "rgba(56, 189, 248, 0.25)",
      bottomColor: opts.bottomColor || "rgba(56, 189, 248, 0.02)",
      lineWidth: 2,
    });
    series.setData(points);
    chart.timeScale().fitContent();
    return chart;
  }

  function renderD3RHistogram(buckets) {
    const el = document.getElementById("cbAnalyticsRHist");
    if (!el) return;
    const list = Array.isArray(buckets) ? buckets : [];
    const total = list.reduce((acc, b) => acc + (Number(b.count) || 0), 0);
    if (total === 0) {
      el.innerHTML = '<div class="h-full flex items-center justify-center text-[11px] font-mono text-slate-400">Sin trades cerrados para distribuir en R.</div>';
      return;
    }

    if (!window.d3 || typeof window.d3.select !== "function") {
      el.innerHTML = list
        .map((b) => `<div class="flex justify-between text-[11px] font-mono px-2 py-0.5"><span>${esc(b.label)}</span><span>${b.count}</span></div>`)
        .join("");
      return;
    }

    el.innerHTML = "";
    const w = Math.max(240, el.clientWidth || 320);
    const h = 128;
    const pad = { top: 12, right: 10, bottom: 24, left: 24 };
    const svg = window.d3.select(el).append("svg").attr("viewBox", `0 0 ${w} ${h}`).attr("class", "w-full h-full");
    const x = window.d3
      .scaleBand()
      .domain(list.map((d) => d.label))
      .range([pad.left, w - pad.right])
      .padding(0.24);
    const maxC = Math.max(1, window.d3.max(list, (d) => d.count) || 1);
    const y = window.d3
      .scaleLinear()
      .domain([0, maxC])
      .range([h - pad.bottom, pad.top]);

    svg
      .selectAll("rect")
      .data(list)
      .enter()
      .append("rect")
      .attr("x", (d) => x(d.label))
      .attr("y", (d) => y(d.count))
      .attr("width", x.bandwidth())
      .attr("height", (d) => Math.max(2, h - pad.bottom - y(d.count)))
      .attr("rx", 3)
      .attr("fill", (d) => (d.maxR <= 0 ? "#F43F5E" : "#10B981"));

    svg
      .selectAll("text.cnt")
      .data(list)
      .enter()
      .append("text")
      .attr("x", (d) => (x(d.label) || 0) + x.bandwidth() / 2)
      .attr("y", (d) => Math.max(10, y(d.count) - 3))
      .attr("text-anchor", "middle")
      .attr("fill", "#CBD5E1")
      .attr("font-size", "9px")
      .attr("font-family", "JetBrains Mono, monospace")
      .text((d) => (d.count > 0 ? String(d.count) : ""));

    svg
      .append("g")
      .attr("transform", `translate(0,${h - pad.bottom})`)
      .call(window.d3.axisBottom(x).tickSizeOuter(0))
      .selectAll("text")
      .attr("fill", "#94A3B8")
      .attr("font-size", "8.5px")
      .attr("font-family", "JetBrains Mono, monospace");

    svg.selectAll(".domain, .tick line").attr("stroke", "rgba(255,255,255,0.12)");
  }

  function renderAttributionRows(containerId, items) {
    const box = document.getElementById(containerId);
    if (!box) return;
    if (!Array.isArray(items) || items.length === 0) {
      box.innerHTML = '<div class="text-slate-400 py-2">Sin datos disponibles.</div>';
      return;
    }
    const maxAbsPnl = Math.max(1, ...items.map((i) => Math.abs(Number(i.netPnlUsd) || 0)));
    box.innerHTML = items
      .map((item) => {
        const pnl = Number(item.netPnlUsd) || 0;
        const pctWidth = Math.min(100, Math.round((Math.abs(pnl) / maxAbsPnl) * 100));
        const barColor = pnl >= 0 ? "bg-emerald-400" : "bg-rose-400";
        const pnlCls = pnl > 0 ? "text-emerald-300" : pnl < 0 ? "text-rose-300" : "text-slate-300";
        return `<div class="rounded-lg bg-[#090D16] border border-white/[0.06] p-2.5 space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="font-bold text-slate-100 truncate">${esc(item.label)}</span>
            <span class="font-bold tabular-nums ${pnlCls}">${fmtMoney(pnl, true)}</span>
          </div>
          <div class="w-full h-1.5 rounded-full bg-white/[0.06] overflow-hidden">
            <div class="h-full ${barColor}" style="width: ${pctWidth}%"></div>
          </div>
          <div class="flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
            <span>${item.tradesCount} trades · WR ${Number(item.winRatePct || 0).toFixed(1)}%</span>
            <span>PF ${Number(item.profitFactor || 0).toFixed(2)} · ${Number(item.expectancyR || 0).toFixed(2)}R</span>
          </div>
        </div>`;
      })
      .join("");
  }

  function renderAnalyticsView(payload) {
    state.analyticsData = payload;
    const isBacktest = state.analyticsSource === "backtest";
    const bt = payload?.empirical_backtest;
    const live = payload?.live;

    const modeSel = document.getElementById("cbAnModeFilter");
    const assetSel = document.getElementById("cbAnAssetFilter");
    if (modeSel) modeSel.disabled = isBacktest;
    if (assetSel) assetSel.disabled = isBacktest;

    const setTxt = (id, val, cls) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = val;
      if (cls) el.className = cls;
    };

    if (isBacktest) {
      if (!bt || !bt.systems) {
        setTxt("cbAnKpiPnl", "$0.00");
        setTxt("cbAnKpiSourceNote", "Sin backtest OOS guardado");
        destroyAnalyticsCharts();
        renderAttributionRows("cbAnalyticsBySystem", []);
        renderAttributionRows("cbAnalyticsByAsset", []);
        renderD3RHistogram([]);
        return;
      }

      const comb = bt.systems.COMBINED;
      const oos = comb.outOfSample;
      const fw = comb.fullWindow;
      const net = Number(fw.netPnlUsd || 0);
      setTxt(
        "cbAnKpiPnl",
        fmtMoney(net, true) + " (" + Number(fw.netPnlPct || 0).toFixed(2) + "%)",
        "text-lg sm:text-xl font-extrabold font-mono tabular-nums " + (net >= 0 ? "text-emerald-300" : "text-rose-300")
      );
      setTxt("cbAnKpiEquity", "OOS: " + fmtMoney(oos.netPnlUsd, true) + " (" + oos.netPnlPct + "%)");
      setTxt("cbAnKpiWinRate", Number(oos.winRatePct || 0).toFixed(1) + "%");
      setTxt("cbAnKpiTradesSub", (fw.tradesCount || 0) + " total · " + (oos.tradesCount || 0) + " OOS");
      setTxt("cbAnKpiPf", Number(oos.profitFactor || 0).toFixed(2));
      setTxt("cbAnKpiAvgWl", "Sharpe: " + Number(oos.sharpeAnnualized || 0).toFixed(2));
      setTxt("cbAnKpiExpR", Number(oos.expectancyR || 0).toFixed(3) + "R");
      setTxt("cbAnKpiFees", "Ventana: " + (bt.daysCovered || 180) + " días");
      setTxt("cbAnKpiMaxDd", Number(oos.maxDrawdownPct || 0).toFixed(2) + "%");
      setTxt("cbAnKpiSourceNote", "Backtest OOS Validado");

      const eqPts = (fw.dailyEquityCurve || []).map((pt) => ({
        time: pt.dayUtc,
        value: Number(pt.equityUsd),
      }));
      let peak = eqPts.length > 0 ? eqPts[0].value : 5250;
      const ddPts = eqPts.map((pt) => {
        if (pt.value > peak) peak = pt.value;
        const dd = peak > 0 ? -((peak - pt.value) / peak) * 100 : 0;
        return { time: pt.time, value: Number(dd.toFixed(2)) };
      });

      setTxt("cbAnEquityMeta", eqPts.length + " días OOS + IS");
      lwAnEquityChart = renderLightweightAreaChart("cbAnalyticsEquityChart", lwAnEquityChart, eqPts, {
        lineColor: "#10B981",
        topColor: "rgba(16, 185, 129, 0.28)",
        bottomColor: "rgba(16, 185, 129, 0.02)",
        emptyText: "Ejecuta el Backtester Público en Coinbase Futuros para trazar la serie diaria.",
      });
      lwAnDdChart = renderLightweightAreaChart("cbAnalyticsDrawdownChart", lwAnDdChart, ddPts, {
        lineColor: "#F43F5E",
        topColor: "rgba(244, 63, 94, 0.08)",
        bottomColor: "rgba(244, 63, 94, 0.25)",
        emptyText: "Sin serie diaria para calcular drawdown.",
      });

      renderAttributionRows("cbAnalyticsBySystem", [
        {
          label: "S1 · Tendencia & Rupturas",
          netPnlUsd: bt.systems.S1.fullWindow.netPnlUsd,
          tradesCount: bt.systems.S1.fullWindow.tradesCount,
          winRatePct: bt.systems.S1.outOfSample.winRatePct,
          profitFactor: bt.systems.S1.outOfSample.profitFactor,
          expectancyR: bt.systems.S1.outOfSample.expectancyR,
        },
        {
          label: "S2 · Maker Rango",
          netPnlUsd: bt.systems.S2.fullWindow.netPnlUsd,
          tradesCount: bt.systems.S2.fullWindow.tradesCount,
          winRatePct: bt.systems.S2.outOfSample.winRatePct,
          profitFactor: bt.systems.S2.outOfSample.profitFactor,
          expectancyR: bt.systems.S2.outOfSample.expectancyR,
        },
      ]);

      const byAsset = Array.isArray(bt.perAssetSummary)
        ? bt.perAssetSummary.map((a) => ({
            label: a.asset + " (" + a.dataSource + ")",
            netPnlUsd: Number((Number(a.s1NetPnlUsd || 0) + Number(a.s2NetPnlUsd || 0)).toFixed(2)),
            tradesCount: a.tradesCount || 0,
            winRatePct: a.winRatePct || 0,
            profitFactor: a.profitFactor || 0,
            expectancyR: a.expectancyR || 0,
          }))
        : [];
      renderAttributionRows("cbAnalyticsByAsset", byAsset);
      renderD3RHistogram([]);
      const erBox = document.getElementById("cbAnalyticsExitReasons");
      if (erBox) {
        erBox.innerHTML = `<div class="text-slate-400">Rango auditado: ${esc(String(bt.rangeStartIso || "").slice(0, 10))} → ${esc(String(bt.rangeEndIso || "").slice(0, 10))}</div>`;
      }
      const tbody = document.getElementById("cbAnalyticsTradesBody");
      const mobBox = document.getElementById("cbAnalyticsTradesMobile");
      setTxt("cbAnTradesBadge", (fw.tradesCount || 0) + " trades OOS+IS");
      if (tbody) tbody.innerHTML = '<tr><td colspan="11" class="py-4 text-center text-slate-400">Cambia a "Live / Paper Real" para ver el registro individual operación por operación ejecutada por el motor.</td></tr>';
      if (mobBox) mobBox.innerHTML = '<div class="py-3 text-center text-slate-400">Cambia a "Live / Paper Real" para ver cada trade ejecutado por el motor.</div>';
      const archBanner = document.getElementById("cbAnArchivedBanner");
      const archDrawer = document.getElementById("cbAnArchivedDrawer");
      if (archBanner) archBanner.classList.add("hidden");
      if (archDrawer) archDrawer.classList.add("hidden");
      return;
    }

    if (!live || !live.summary) return;
    const s = live.summary;
    const countsByMode = payload?.counts_by_mode || live.modeCounts || null;
    syncAnalyticsSelectControls(countsByMode);

    const hintEl = document.getElementById("cbAnModeMismatchHint");
    if (hintEl) {
      if (
        !isBacktest &&
        countsByMode &&
        s.tradesCount === 0 &&
        Number(countsByMode.all || 0) > 0 &&
        state.analyticsMode !== "all"
      ) {
        const altMode = Number(countsByMode.paper || 0) > 0 ? "paper" : "all";
        const altLabel =
          altMode === "paper"
            ? `Ver Paper (${countsByMode.paper})`
            : `Ver Todos (${countsByMode.all})`;
        hintEl.innerHTML =
          `<span>No hay trades cerrados en modo <strong>${esc(state.analyticsMode.toUpperCase())}</strong>, pero existen <strong>${Number(countsByMode.all)}</strong> operaciones registradas (${Number(countsByMode.paper || 0)} Paper / ${Number(countsByMode.live || 0)} LIVE).</span>` +
          `<button type="button" onclick="window.CoinbaseProChartsUI && window.CoinbaseProChartsUI.setAnalyticsMode('${altMode}')" class="px-2.5 py-1 rounded-md bg-amber-400 hover:bg-amber-300 text-[#090D16] font-bold text-[11px] cursor-pointer whitespace-nowrap">${esc(altLabel)}</button>`;
        hintEl.classList.remove("hidden");
      } else {
        hintEl.classList.add("hidden");
        hintEl.innerHTML = "";
      }
    }

    const capBase = payload?.capital_base || null;
    const isLiveBase = capBase?.mode === "live_real" || state.analyticsMode === "live";
    const baseLabelTxt = isLiveBase
      ? `Base Real Coinbase: ${capBase?.realCoinbaseBalanceUsd !== null && capBase?.realCoinbaseBalanceUsd !== undefined ? fmtMoney(capBase.realCoinbaseBalanceUsd, false) : "--"}`
      : `Base Paper: ${fmtMoney(capBase?.initialCapitalUsd ?? s.initialCapitalUsd ?? 5250, false)}`;
    const realBalanceSuffix =
      !isLiveBase && capBase?.realCoinbaseBalanceUsd !== null && capBase?.realCoinbaseBalanceUsd !== undefined
        ? ` · Real CB: ${fmtMoney(capBase.realCoinbaseBalanceUsd, false)}`
        : "";

    const baseBadge = document.getElementById("cbAnCapitalBaseBadge");
    if (baseBadge) {
      baseBadge.textContent = baseLabelTxt;
      baseBadge.className = isLiveBase
        ? "px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/40 font-mono text-[10px] font-bold text-emerald-200 whitespace-nowrap"
        : "px-2 py-0.5 rounded bg-sky-500/15 border border-sky-400/40 font-mono text-[10px] font-bold text-sky-200 whitespace-nowrap";
    }

    setTxt(
      "cbAnKpiPnl",
      fmtMoney(s.netPnlUsd, true),
      "text-lg sm:text-xl font-extrabold font-mono tabular-nums " + (s.netPnlUsd > 0 ? "text-emerald-300" : s.netPnlUsd < 0 ? "text-rose-300" : "text-slate-200")
    );
    setTxt(
      "cbAnKpiEquity",
      `Equity: ${fmtMoney(s.currentEquityUsd, false)} (${isLiveBase ? "Base Real" : "Base Paper"} ${fmtMoney(s.initialCapitalUsd, false)})`
    );
    setTxt("cbAnKpiWinRate", Number(s.winRatePct || 0).toFixed(1) + "%");
    setTxt("cbAnKpiTradesSub", `${s.tradesCount} trades (${s.winsCount}W / ${s.lossesCount}L)`);
    setTxt("cbAnKpiPf", Number(s.profitFactor || 0).toFixed(2));
    setTxt("cbAnKpiAvgWl", `Avg: ${fmtMoney(s.avgWinUsd, true)} / ${fmtMoney(s.avgLossUsd, false)}`);
    setTxt("cbAnKpiExpR", Number(s.expectancyR || 0).toFixed(3) + "R");
    setTxt("cbAnKpiFees", "Fees+Fund: " + fmtMoney((s.totalFeesUsd || 0) + (s.totalFundingUsd || 0), false));
    setTxt("cbAnKpiMaxDd", Number(s.maxDrawdownPct || 0).toFixed(2) + "%");
    const balWarn = payload?.balance_sync_warning ? " · Saldo en caché" : "";
    setTxt("cbAnKpiSourceNote", `${baseLabelTxt} · ${state.analyticsAsset}${balWarn}`);

    const archivedTrades = Array.isArray(payload?.archived_trades) ? payload.archived_trades : [];
    const archivedPaperCount = Number(payload?.archived_paper_count || 0);
    const archBanner = document.getElementById("cbAnArchivedBanner");
    const archSummary = document.getElementById("cbAnArchivedSummary");
    const archBadge = document.getElementById("cbAnArchivedCountBadge");
    const archBody = document.getElementById("cbAnArchivedTableBody");
    if (archBanner && archSummary) {
      if (archivedTrades.length > 0) {
        const resetNote = payload?.paper_baseline_reset_at
          ? ` · Base limpia desde ${fmtShortUtc(payload.paper_baseline_reset_at)} UTC`
          : "";
        archSummary.textContent = `📦 ${archivedPaperCount || archivedTrades.length} trade(s) Paper legados archivados sin borrar (excluidos de PF/Exp/DD activos)${resetNote}.`;
        archBanner.classList.remove("hidden");
      } else {
        archBanner.classList.add("hidden");
        const archDrawer = document.getElementById("cbAnArchivedDrawer");
        if (archDrawer) archDrawer.classList.add("hidden");
      }
    }
    if (archBadge) archBadge.textContent = archivedTrades.length + " archivados";
    if (archBody) {
      if (archivedTrades.length === 0) {
        archBody.innerHTML = '<tr><td colspan="8" class="py-3 text-center text-slate-400">Sin operaciones archivadas.</td></tr>';
      } else {
        archBody.innerHTML = archivedTrades
          .slice(0, 40)
          .map((t) => {
            const net = Number(t.net_pnl ?? t.pnl_usd) || 0;
            const gross = Number(t.gross_pnl ?? net + (Number(t.fees ?? t.fee_usd) || 0) + (Number(t.funding ?? t.funding_usd) || 0)) || 0;
            const fees = Number(t.fees ?? t.fee_usd) || 0;
            const fund = Number(t.funding ?? t.funding_usd) || 0;
            const rMult = Number(t.r_multiple ?? t.realized_r) || 0;
            const cls = net > 0 ? "text-emerald-300" : net < 0 ? "text-rose-300" : "text-slate-300";
            return `<tr>
              <td class="py-1.5 pr-2 text-slate-400 whitespace-nowrap"><div>${esc(fmtShortUtc(t.opened_at || t.created_at))}</div><div class="text-[10px] text-slate-500">${esc(fmtShortUtc(t.closed_at || t.created_at))}</div></td>
              <td class="py-1.5 px-2 text-slate-300 whitespace-nowrap">${esc(t.duration || "0m")}</td>
              <td class="py-1.5 px-2 text-white whitespace-nowrap">${esc(t.symbol || t.product_id || t.asset)} <span class="text-slate-400">· ${esc(t.strategy || t.system)}</span></td>
              <td class="py-1.5 px-2 whitespace-nowrap ${t.side === "LONG" ? "text-emerald-300" : "text-rose-300"}">${esc(t.side)} (${t.contracts}ct)</td>
              <td class="py-1.5 px-2 text-right text-slate-300 whitespace-nowrap">${fmtTradePrice(t.entry_price)} → ${fmtTradePrice(t.exit_price)}</td>
              <td class="py-1.5 px-2 text-right text-slate-400 whitespace-nowrap">${fmtMoney(gross, true)} / ${fmtMoney(fees, false)} / ${fmtMoney(fund, false)}</td>
              <td class="py-1.5 px-2 text-right font-bold whitespace-nowrap ${cls}">${fmtMoney(net, true)} (${rMult.toFixed(2)}R)</td>
              <td class="py-1.5 pl-2 text-slate-400"><div>${esc(t.exit_reason)}</div><div class="text-[10px] text-sky-300/80">${esc(t.archive_reason || "archivado")}</div></td>
            </tr>`;
          })
          .join("");
      }
    }

    const eqCurve = Array.isArray(live.equityCurve) ? live.equityCurve : [];
    const activeClosuresCount = Number(s.tradesCount || 0);
    const baselineSinceTxt =
      !isLiveBase && payload?.paper_baseline_reset_at
        ? ` · desde ${fmtShortUtc(payload.paper_baseline_reset_at)} UTC`
        : "";
    setTxt("cbAnEquityMeta", `${baseLabelTxt}${realBalanceSuffix} · ${activeClosuresCount} cierres${baselineSinceTxt}`);
    try {
      lwAnEquityChart = renderLightweightAreaChart(
        "cbAnalyticsEquityChart",
        lwAnEquityChart,
        eqCurve.map((p) => ({ time: p.time, value: p.equityUsd })),
        {
          lineColor: "#38BDF8",
          topColor: "rgba(56, 189, 248, 0.28)",
          bottomColor: "rgba(56, 189, 248, 0.02)",
          timeVisible: true,
          emptyText: "Cuando el motor cierre 2+ operaciones en Paper o LIVE aparecerá la curva de equity aquí.",
        }
      );
      lwAnDdChart = renderLightweightAreaChart(
        "cbAnalyticsDrawdownChart",
        lwAnDdChart,
        eqCurve.map((p) => ({ time: p.time, value: p.drawdownPct })),
        {
          lineColor: "#F43F5E",
          topColor: "rgba(244, 63, 94, 0.08)",
          bottomColor: "rgba(244, 63, 94, 0.25)",
          timeVisible: true,
          emptyText: "Sin trades cerrados aún para trazar drawdown.",
        }
      );
    } catch (chartErr) {
      const eqEl = document.getElementById("cbAnalyticsEquityChart");
      if (eqEl) eqEl.innerHTML = `<div class="text-slate-400 px-3 text-center">Resumen sincronizado (${s.tradesCount} trades); gráfica temporalmente no disponible.</div>`;
    }

    renderAttributionRows("cbAnalyticsBySystem", live.bySystem);
    renderAttributionRows("cbAnalyticsByAsset", live.byAsset);
    try {
      renderD3RHistogram(live.rHistogram);
    } catch {}

    const erBox = document.getElementById("cbAnalyticsExitReasons");
    if (erBox) {
      const reasons = Array.isArray(live.byExitReason) ? live.byExitReason : [];
      erBox.innerHTML =
        reasons.length === 0
          ? '<div class="text-slate-500">Sin motivos de salida registrados.</div>'
          : reasons
              .slice(0, 5)
              .map(
                (r) => `<div class="flex items-center justify-between border-b border-white/[0.05] pb-0.5">
                  <span class="truncate">${esc(r.reason)} (${r.count})</span>
                  <span class="${r.netPnlUsd >= 0 ? "text-emerald-300" : "text-rose-300"}">${fmtMoney(r.netPnlUsd, true)}</span>
                </div>`
              )
              .join("");
    }

    const trades = Array.isArray(live.trades) ? live.trades : [];
    setTxt("cbAnTradesBadge", trades.length + " trades");
    const tbody = document.getElementById("cbAnalyticsTradesBody");
    const mobBox = document.getElementById("cbAnalyticsTradesMobile");

    if (trades.length === 0) {
      if (tbody) tbody.innerHTML = '<tr><td colspan="11" class="py-4 text-center text-slate-400">Sin operaciones cerradas registradas con este filtro.</td></tr>';
      if (mobBox) mobBox.innerHTML = '<div class="py-3 text-center text-slate-400">Sin operaciones cerradas registradas con este filtro.</div>';
    } else {
      const fmtExc = (t) => {
        const hasMfe = t.mfe_r !== undefined && t.mfe_r !== null && Number.isFinite(Number(t.mfe_r));
        const hasMae = t.mae_r !== undefined && t.mae_r !== null && Number.isFinite(Number(t.mae_r));
        if (!hasMfe && !hasMae) return "--";
        return `${hasMfe ? "+" + Number(t.mfe_r).toFixed(2) + "R" : "--"} / ${hasMae ? Number(t.mae_r).toFixed(2) + "R" : "--"}`;
      };
      if (tbody) {
        tbody.innerHTML = trades
          .slice(0, 80)
          .map((t) => {
            const netPnl = Number(t.net_pnl ?? t.pnl_usd) || 0;
            const fees = Number(t.fees ?? t.fee_usd) || 0;
            const funding = Number(t.funding ?? t.funding_usd) || 0;
            const grossPnl = Number(t.gross_pnl ?? netPnl + fees + funding) || 0;
            const rMult = Number(t.r_multiple ?? t.realized_r) || 0;
            const sym = t.symbol || t.product_id || t.asset || "--";
            const strat = t.strategy || t.system || "--";
            const opened = fmtShortUtc(t.opened_at || t.created_at);
            const closed = fmtShortUtc(t.closed_at || t.created_at);
            const dur = t.duration || "0m";
            const cls = netPnl > 0 ? "text-emerald-300" : netPnl < 0 ? "text-rose-300" : "text-slate-300";
            const grossCls = grossPnl > 0 ? "text-emerald-300/90" : grossPnl < 0 ? "text-rose-300/90" : "text-slate-300";
            return `<tr>
              <td class="py-2 pr-2 text-slate-300 whitespace-nowrap"><div>${esc(opened)}</div><div class="text-[10px] text-slate-500">→ ${esc(closed)}</div></td>
              <td class="py-2 px-2 text-slate-300 whitespace-nowrap">${esc(dur)}</td>
              <td class="py-2 px-2 font-semibold text-white whitespace-nowrap"><div>${esc(sym)}</div><div class="text-[10px] text-slate-400">${esc(t.asset || "")}</div></td>
              <td class="py-2 px-2 font-bold text-white whitespace-nowrap">${esc(strat)} <span class="text-[10px] font-normal text-slate-400">· ${esc(String(t.mode || "").toUpperCase())}</span></td>
              <td class="py-2 px-2 whitespace-nowrap ${t.side === "LONG" ? "text-emerald-300" : "text-rose-300"}">${esc(t.side)} (${t.contracts}ct)</td>
              <td class="py-2 px-2 text-right text-slate-300 whitespace-nowrap">${fmtTradePrice(t.entry_price)} → ${fmtTradePrice(t.exit_price)}</td>
              <td class="py-2 px-2 text-right whitespace-nowrap ${grossCls}">${fmtMoney(grossPnl, true)}</td>
              <td class="py-2 px-2 text-right text-slate-400 whitespace-nowrap"><div>F: ${fmtMoney(fees, false)}</div><div class="text-[10px]">Fd: ${fmtMoney(funding, false)}</div></td>
              <td class="py-2 px-2 text-right font-bold whitespace-nowrap ${cls}">${fmtMoney(netPnl, true)}</td>
              <td class="py-2 px-2 text-right whitespace-nowrap ${cls}">${rMult.toFixed(2)}R</td>
              <td class="py-2 pl-2 text-slate-300"><div>${esc(t.exit_reason)}</div><div class="text-[10px] text-slate-500">MFE/MAE ${fmtExc(t)}</div></td>
            </tr>`;
          })
          .join("");
      }
      if (mobBox) {
        mobBox.innerHTML = trades
          .slice(0, 50)
          .map((t) => {
            const netPnl = Number(t.net_pnl ?? t.pnl_usd) || 0;
            const fees = Number(t.fees ?? t.fee_usd) || 0;
            const funding = Number(t.funding ?? t.funding_usd) || 0;
            const grossPnl = Number(t.gross_pnl ?? netPnl + fees + funding) || 0;
            const rMult = Number(t.r_multiple ?? t.realized_r) || 0;
            const sym = t.symbol || t.product_id || t.asset || "--";
            const strat = t.strategy || t.system || "--";
            const opened = fmtShortUtc(t.opened_at || t.created_at);
            const closed = fmtShortUtc(t.closed_at || t.created_at);
            const dur = t.duration || "0m";
            const cls = netPnl > 0 ? "text-emerald-300" : netPnl < 0 ? "text-rose-300" : "text-slate-300";
            return `<div class="rounded-lg bg-[#090D16] border border-white/[0.07] p-3 space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span class="font-bold text-white">${esc(strat)} · ${esc(sym)} <span class="${t.side === "LONG" ? "text-emerald-300" : "text-rose-300"}">${esc(t.side)}</span> (${t.contracts}ct)</span>
                <span class="font-bold ${cls}">${fmtMoney(netPnl, true)} (${rMult.toFixed(2)}R)</span>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-300">
                <span>${fmtTradePrice(t.entry_price)} → ${fmtTradePrice(t.exit_price)}</span>
                <span>Dur: ${esc(dur)} · ${esc(t.exit_reason)}</span>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-1 text-[10px] text-slate-400">
                <span>Bruto ${fmtMoney(grossPnl, true)} · Fees ${fmtMoney(fees, false)} · Fund ${fmtMoney(funding, false)}</span>
                <span>${esc(opened)} → ${esc(closed)}</span>
              </div>
            </div>`;
          })
          .join("");
      }
    }

    if (!anResizeObs && typeof ResizeObserver === "function") {
      const eqCont = document.getElementById("cbAnalyticsEquityChart");
      const ddCont = document.getElementById("cbAnalyticsDrawdownChart");
      anResizeObs = new ResizeObserver(() => {
        if (lwAnEquityChart && eqCont && eqCont.clientWidth > 0) {
          lwAnEquityChart.applyOptions({ width: eqCont.clientWidth });
        }
        if (lwAnDdChart && ddCont && ddCont.clientWidth > 0) {
          lwAnDdChart.applyOptions({ width: ddCont.clientWidth });
        }
      });
      if (eqCont) anResizeObs.observe(eqCont);
      if (ddCont) anResizeObs.observe(ddCont);
    }
  }

  const CoinbaseProChartsUI = {
    invalidate() {
      state.chartsData = null;
      state.analyticsData = null;
      const curView = window.STATE && window.STATE.view;
      if (curView === "coinbase-charts") void this.refreshCharts(true);
      if (curView === "coinbase-analytics") void this.refreshAnalytics();
    },

    handleResize() {
      const mc = document.getElementById("cbLiveMarketChart");
      if (lwMarketChart && mc && mc.clientWidth > 0) {
        lwMarketChart.applyOptions({ width: mc.clientWidth, height: Math.max(280, mc.clientHeight || 380) });
      }
      const eq = document.getElementById("cbAnalyticsEquityChart");
      if (lwAnEquityChart && eq && eq.clientWidth > 0) {
        lwAnEquityChart.applyOptions({ width: eq.clientWidth });
      }
      const dd = document.getElementById("cbAnalyticsDrawdownChart");
      if (lwAnDdChart && dd && dd.clientWidth > 0) {
        lwAnDdChart.applyOptions({ width: dd.clientWidth });
      }
    },

    selectAsset(asset) {
      if (asset !== "BTC" && asset !== "ETH" && asset !== "SOL") return;
      state.asset = asset;
      setSegmentedActive(
        ["cbChAssetBtn-BTC", "cbChAssetBtn-ETH", "cbChAssetBtn-SOL"],
        "cbChAssetBtn-" + asset,
        "px-3 py-1.5 min-h-[38px] rounded-md font-mono text-xs font-bold bg-sky-500/20 text-sky-200 border border-sky-400/40 cursor-pointer whitespace-nowrap",
        "px-3 py-1.5 min-h-[38px] rounded-md font-mono text-xs font-semibold text-slate-400 hover:text-white border border-transparent cursor-pointer whitespace-nowrap"
      );
      void this.refreshCharts(true);
    },

    selectTimeframe(tf) {
      state.timeframe = tf === "1h" ? "1h" : "15m";
      setSegmentedActive(
        ["cbChTfBtn-15m", "cbChTfBtn-1h"],
        "cbChTfBtn-" + state.timeframe,
        "px-3 py-1.5 min-h-[38px] rounded-md font-mono text-xs font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/40 cursor-pointer whitespace-nowrap",
        "px-3 py-1.5 min-h-[38px] rounded-md font-mono text-xs font-semibold text-slate-400 hover:text-white border border-transparent cursor-pointer whitespace-nowrap"
      );
      void this.refreshCharts(true);
    },

    toggleOverlay(key) {
      if (!(key in state.overlays)) return;
      state.overlays[key] = !state.overlays[key];
      const activeStyles = {
        ema: "px-2.5 py-1.5 min-h-[36px] rounded-md bg-sky-500/20 border border-sky-400/40 text-sky-200 font-semibold cursor-pointer whitespace-nowrap",
        bb: "px-2.5 py-1.5 min-h-[36px] rounded-md bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 font-semibold cursor-pointer whitespace-nowrap",
        donchian: "px-2.5 py-1.5 min-h-[36px] rounded-md bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 font-semibold cursor-pointer whitespace-nowrap",
        vwap: "px-2.5 py-1.5 min-h-[36px] rounded-md bg-amber-500/20 border border-amber-400/40 text-amber-200 font-semibold cursor-pointer whitespace-nowrap",
      };
      const btn = document.getElementById("cbChOvBtn-" + key);
      if (btn) {
        btn.className = state.overlays[key]
          ? activeStyles[key]
          : "px-2.5 py-1.5 min-h-[36px] rounded-md bg-white/[0.04] border border-white/10 text-slate-400 font-semibold cursor-pointer whitespace-nowrap";
      }
      if (state.chartsData) {
        renderLiveMarketChart(state.chartsData);
      }
    },

    async refreshCharts(force) {
      if (state.chartsFetching && !force) return;
      state.chartsFetching = true;
      const btn = document.getElementById("btnCbChRefresh");
      const lbl = btn ? btn.querySelector("[data-refresh-label]") : null;
      if (lbl) lbl.textContent = "Cargando…";
      try {
        const qs = `?asset=${encodeURIComponent(state.asset)}&timeframe=${encodeURIComponent(state.timeframe)}`;
        const data = await apiGet("/api/coinbase/market-charts" + qs);
        renderChartsPayload(data);
      } catch (err) {
        const box = document.getElementById("cbLiveMarketChart");
        if (box) box.innerHTML = `<div class="text-rose-300 px-4 text-center">${esc(err.message || "Error al cargar gráficas")}</div>`;
      } finally {
        state.chartsFetching = false;
        if (lbl) lbl.textContent = "Actualizar";
      }
    },

    selectAnalyticsSource(src) {
      state.analyticsSource = src === "backtest" ? "backtest" : "live";
      setSegmentedActive(
        ["cbAnSrcBtn-live", "cbAnSrcBtn-backtest"],
        "cbAnSrcBtn-" + state.analyticsSource,
        "px-3 py-1.5 min-h-[38px] rounded-md font-mono text-xs font-bold bg-sky-500/20 text-sky-200 border border-sky-400/40 cursor-pointer whitespace-nowrap",
        "px-3 py-1.5 min-h-[38px] rounded-md font-mono text-xs font-semibold text-slate-400 hover:text-white border border-transparent cursor-pointer whitespace-nowrap"
      );
      if (state.analyticsSource === "live") {
        void this.refreshAnalytics({ force: true });
      } else if (state.analyticsData) {
        const hintEl = document.getElementById("cbAnModeMismatchHint");
        if (hintEl) hintEl.classList.add("hidden");
        renderAnalyticsView(state.analyticsData);
      } else {
        void this.refreshAnalytics({ force: true });
      }
    },

    setAnalyticsMode(mode) {
      state.analyticsMode = mode === "paper" || mode === "live" ? mode : "all";
      syncAnalyticsSelectControls();
      void this.refreshAnalytics({ force: true });
    },

    setAnalyticsAsset(asset) {
      state.analyticsAsset = asset === "BTC" || asset === "ETH" || asset === "SOL" ? asset : "ALL";
      syncAnalyticsSelectControls();
      void this.refreshAnalytics({ force: true });
    },

    syncFromTradesCount(nextCount) {
      const loadedCount = Number(state.analyticsData?.counts_by_mode?.all ?? state.analyticsData?.live?.summary?.tradesCount ?? -1);
      if (nextCount > 0 && loadedCount !== nextCount) {
        void this.refreshAnalytics({ force: true });
      }
    },

    toggleArchivedTrades() {
      const drawer = document.getElementById("cbAnArchivedDrawer");
      const btn = document.getElementById("cbAnArchivedToggleBtn");
      if (!drawer) return;
      const isHidden = drawer.classList.toggle("hidden");
      if (btn) btn.textContent = isHidden ? "Ver archivados" : "Ocultar archivados";
    },

    async resetPaperBaseline() {
      const btn = document.getElementById("btnCbResetPaperBaseline");
      try {
        if (btn) btn.disabled = true;
        const res = await apiPost("/api/coinbase/paper/reset-baseline", {
          reason: "manual_paper_baseline_reset_ui",
        });
        const msg =
          res.archived_count > 0
            ? `Base Paper reiniciada: ${res.archived_count} trade(s) archivados sin borrar.`
            : "Nueva base Paper abierta (sin trades previos por archivar).";
        if (typeof window.showToast === "function") window.showToast(msg, "success");
        await this.refreshAnalytics({ force: true });
        if (window.CryptoPortfolioUI && typeof window.CryptoPortfolioUI.refreshAll === "function") {
          void window.CryptoPortfolioUI.refreshAll();
        }
      } catch (err) {
        if (typeof window.showToast === "function") {
          window.showToast(err.message || "Error al reiniciar base Paper", "error");
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async refreshAnalytics(opts) {
      const force = Boolean(opts && opts.force);
      const refreshBalance = Boolean(opts && opts.refreshBalance);
      if (state.analyticsFetching && !force) return;
      state.analyticsFetching = true;
      try {
        syncAnalyticsSelectControls();
        const qs = `?mode=${encodeURIComponent(state.analyticsMode)}&asset=${encodeURIComponent(state.analyticsAsset)}${refreshBalance ? "&refresh_balance=1" : ""}&_ts=${Date.now()}`;
        const data = await apiGet("/api/coinbase/analytics" + qs, 1);
        renderAnalyticsView(data);
      } catch (err) {
        const msg = err?.message || "No se pudo sincronizar Analítica Coinbase";
        const note = document.getElementById("cbAnKpiSourceNote");
        if (note) note.textContent = msg;
        const box = document.getElementById("cbAnalyticsEquityChart");
        if (box) box.innerHTML = `<div class="text-rose-300 px-4 text-center">${esc(msg)}</div>`;
        const tbody = document.getElementById("cbAnalyticsTradesBody");
        if (tbody) tbody.innerHTML = `<tr><td colspan="11" class="py-4 text-center text-rose-300">${esc(msg)}</td></tr>`;
        const mobBox = document.getElementById("cbAnalyticsTradesMobile");
        if (mobBox) mobBox.innerHTML = `<div class="py-3 text-center text-rose-300">${esc(msg)}</div>`;
      } finally {
        state.analyticsFetching = false;
      }
    },

    onTabActivated(viewName) {
      if (viewName === "coinbase-charts") {
        void this.refreshCharts(true);
      } else if (viewName === "coinbase-analytics") {
        syncAnalyticsSelectControls();
        void this.refreshAnalytics({ force: true });
      }
      if (!state.pollTimer) {
        state.pollTimer = setInterval(() => {
          const cur = window.STATE && window.STATE.view;
          if (cur === "coinbase-charts") void this.refreshCharts(false);
          else if (cur === "coinbase-analytics") void this.refreshAnalytics();
        }, 20_000);
      }
    },
  };

  window.CoinbaseProChartsUI = CoinbaseProChartsUI;
  // Reset any browser form-restored select values to match default state ("all" / "ALL")
  syncAnalyticsSelectControls();
  const initView = window.STATE && window.STATE.view;
  if (initView === "coinbase-charts" || initView === "coinbase-analytics") {
    CoinbaseProChartsUI.onTabActivated(initView);
  }
})();
