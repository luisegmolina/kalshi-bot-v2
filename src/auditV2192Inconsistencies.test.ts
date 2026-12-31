import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveUnifiedMinEdgeCents } from "./marketAnalyzer.js";
import { PRESETS_CFG } from "./presets.js";
import { resolveEffectiveDailyRiskLocks } from "./riskLocks.js";
import { DEFAULT_PORTFOLIO_BUDGET_CONFIG, PortfolioRiskSupervisor } from "./portfolioRiskSupervisor.js";
import { DEFAULT_CONFIG } from "./database.js";
import { planSmartMakerFirstEntry } from "./quantBoosters.js";
import { evaluateQuantDecisionIntelligence } from "./quantDecisionIntelligence.js";

test("1. Unified min edge source of truth: never lowers Taker/global floor when Sec.3=10c and Sec.1=7c/8c", () => {
  const cfg = {
    ...DEFAULT_CONFIG,
    ...PRESETS_CFG.automata_15m,
    min_edge_cents: 10,
    edge_min_maker_cents: 7,
    edge_min_taker_cents: 8,
  };
  assert.equal(resolveUnifiedMinEdgeCents(cfg, { isMaker: false }), 10);
  assert.equal(resolveUnifiedMinEdgeCents(cfg, { isMaker: true }), 10);

  // If Sec.1 Taker floor is raised above Sec.3, the stricter Sec.1 floor governs
  assert.equal(resolveUnifiedMinEdgeCents({ min_edge_cents: 8, edge_min_taker_cents: 11 }, { isMaker: false }), 11);
  // If Sec.1 role fields are absent, Sec.3 governs cleanly
  assert.equal(resolveUnifiedMinEdgeCents({ min_edge_cents: 6 }, { isMaker: false }), 6);

  // Autómata Pro 15m preset card aligns with min_edge_cents=10
  assert.equal(PRESETS_CFG.automata_15m.min_edge_cents, 10);
  assert.match(PRESETS_CFG.automata_15m.badge, /\+10¢ EV/);
  assert.match(PRESETS_CFG.automata_15m.summary, /\+10¢ EV/);
  assert.match(PRESETS_CFG.automata_15m.entry_rules_es, /\+10¢ EV/);
});

test("2. Smart Maker post_only still attempts first with maker_entry=0 and honors real 2.5s timeout", () => {
  const plan = planSmartMakerFirstEntry({
    enabled: true,
    legacyMakerEntry: false,
    isEndgame: false,
    askCents: 60,
    bidCents: 57,
    minutesLeft: 8.5,
    waitMsOverride: Math.round(2.5 * 1000),
  });
  assert.equal(plan.shouldTryMakerFirst, true);
  assert.equal(plan.makerPriceCents, 58);
  assert.equal(plan.waitMs, 2500);
});

test("3. Daily spend auto-scaling displays effective $91 vs configured $100 on ~$140 balance", () => {
  const locks = resolveEffectiveDailyRiskLocks(
    {
      auto_scale_daily_locks: 1,
      max_daily_spend_usd: 100,
      max_daily_loss_usd: 20,
      trailing_lock_activate_usd: 25,
      trailing_lock_keep_pct: 65,
      max_daily_profit_usd: 0,
    },
    140
  );
  assert.equal(locks.auto_scaled, true);
  assert.equal(locks.max_daily_spend_usd, 91);
});

test("4. Portafolio supervisor defaults are canonical 3% daily kill and 65% correlation shield", () => {
  assert.equal(DEFAULT_PORTFOLIO_BUDGET_CONFIG.dailyLossLimitPct, 0.03);
  assert.equal(DEFAULT_PORTFOLIO_BUDGET_CONFIG.maxDirectionalExposurePct, 0.65);

  const sup = new PortfolioRiskSupervisor();
  const st = sup.getUserState(777);
  assert.equal(st.budget.dailyLossLimitPct, 0.03);
  assert.equal(st.budget.maxDirectionalExposurePct, 0.65);
  // Explicit user update sets migratedBudget65_3V2192=true so intentional changes are preserved
  const updated = sup.updateBudgetConfig(777, { dailyLossLimitPct: 0.04, maxDirectionalExposurePct: 0.5 });
  assert.equal(updated.ok, true);
  assert.equal(sup.getUserState(777).migratedBudget65_3V2192, true);
  assert.equal(sup.getUserState(777).budget.dailyLossLimitPct, 0.04);
  assert.equal(sup.getUserState(777).budget.maxDirectionalExposurePct, 0.5);
});

test("5. UI templates & client JS reflect dynamic ML status, Smart Maker timeout, S6/S7 SHADOW, cbCfgTrailR=1.55R, and overlays parity", () => {
  const indexHtml = fs.readFileSync(path.join(process.cwd(), "templates/index.html"), "utf8");
  const appLiveJs = fs.readFileSync(path.join(process.cwd(), "public/app-live.js"), "utf8");
  const appCbJs = fs.readFileSync(path.join(process.cwd(), "public/app-crypto-portfolio.js"), "utf8");
  const botEngineTs = fs.readFileSync(path.join(process.cwd(), "src/botEngine.ts"), "utf8");

  // No hardcoded "y ML local OFF." in admin banner; uses dynamic #adminBannerMlStatus
  assert.doesNotMatch(indexHtml, /Pre-Endgame 2:30 OFF y ML local OFF\./);
  assert.match(indexHtml, /id="adminBannerMlStatus"/);

  // No hardcoded "Smart Maker 1.5s" in UI label or botEngine fill log
  assert.doesNotMatch(indexHtml, /1\. Smart Maker 1\.5s/);
  assert.match(indexHtml, /id="lblSmartMakerTimeout"/);
  assert.doesNotMatch(botEngineTs, /"Smart Maker 1\.5s"/);

  // S6 & S7 explicitly marked SHADOW in UI and non-blocking SHADOW logs in botEngine
  assert.match(indexHtml, /S6\. Fase A Maker-Only \(14\.2→11\.0m · SHADOW\)/);
  assert.match(indexHtml, /S7\. Fase D TWAP-60s \(01:00→00:00 · SHADOW\)/);
  assert.match(botEngineTs, /\[S6 SHADOW\]/);
  assert.match(botEngineTs, /\[S7 SHADOW\]/);

  // Daily spend effective hint & min_minutes sync wired
  assert.match(indexHtml, /id="cfgEffectiveDailySpendHint"/);
  assert.match(appLiveJs, /function syncConfigVisualHints/);
  assert.match(appLiveJs, /function syncMidRoundMinMinutes/);

  // Coinbase Sec. 6 trailR default 1.55R + 3 defensive overlay checkboxes
  assert.match(indexHtml, /id="cbCfgTrailR" value="1\.55"/);
  assert.match(indexHtml, /Default: \+1\.55R/);
  assert.match(indexHtml, /id="cbCfgQoVolEnabled"/);
  assert.match(indexHtml, /id="cbCfgQoFundingEnabled"/);
  assert.match(indexHtml, /id="cbCfgQoDdEnabled"/);
  assert.match(appCbJs, /cbCfgTrailR[\s\S]{0,120}1\.55/);
  assert.match(appCbJs, /cbCfgQoVolEnabled/);
});

test("6. Guardrails preserved: contracts_per_trade=3, use_calibrated_prob_live=0, panic_fade_enabled=0, qdi_high_iv_gate untouched", () => {
  assert.equal(PRESETS_CFG.automata_15m.contracts_per_trade, 3);
  assert.equal(DEFAULT_CONFIG.use_calibrated_prob_live, 0);
  assert.equal(DEFAULT_CONFIG.panic_fade_enabled, 0);

  // Confirm qdi_high_iv_gate math remains untouched (audit only — blocks ivRvRatio > 2.0 in evening/overnight)
  const quietCandles = Array.from({ length: 12 }, (_, i) => ({
    open: 100000 + i * 2,
    high: 100025 + i * 2,
    low: 99985 + i * 2,
    close: 100005 + i * 2,
    volume: 100,
  }));
  // 2026-12-30T03:00:00Z = 21:00 America/Chicago (EVENING)
  const eveningMs = Date.parse("2026-12-30T03:00:00Z");
  const qdi = evaluateQuantDecisionIntelligence({
    enabled: true,
    side: "yes",
    spotPrice: 100140,
    targetPrice: 100000,
    yesIsAbove: true,
    minutesLeft: 8.0,
    yesBid: 56,
    yesAsk: 58,
    noBid: 42,
    noAsk: 44,
    fairSideProb: 0.72,
    edgeCents: 12,
    minEdgeCents: 10,
    candles: quietCandles,
    atrPct: 0.04,
    nowMs: eveningMs,
  });
  assert.equal(qdi.allowed, false);
  assert.equal(qdi.ivRv.regime, "ADVERSE_HIGH_IV");
  assert.ok((qdi.ivRv.ivRvRatio ?? 0) > 2.0);
});
