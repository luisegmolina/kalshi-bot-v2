import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import vm from "node:vm";
import { app } from "../server.js";
import {
  type AutoProfileSelectionResult,
  detectActivePresetKey,
  selectBestProfileForMarket,
} from "./autoProfileSelector.js";
import {
  evaluateAutoProfileRuntimeSwitch,
} from "./botEngine.js";
import {
  type ConfigValidationInput,
  parseConfigNumericField,
  sanitizeCustomPresetSettings,
  validateBotConfigInput,
} from "./configValidation.js";
import {
  createUser,
  DEFAULT_CONFIG,
  getConfig,
  resetInMemoryDbForTest,
  saveConfig,
} from "./database.js";
import {
  ACTIVE_PRESET_KEYS,
  ACTIVE_PRESETS_CFG,
  getProfileSlBounds,
  LEGACY_PRESET_ALIASES,
  PRESET_KEYS,
  PRESETS_CFG,
  resolveCanonicalPresetKey,
  STRATEGY_SL_BOUNDS,
} from "./presets.js";

function extractCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") || "";
  return raw.split(";")[0] || "";
}

async function loginAs(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email, password }).toString(),
    redirect: "manual",
  });
  assert.ok(res.status === 303 || res.status === 302, `Expected 303/302 login redirect for ${email}, got ${res.status}`);
  const cookie = extractCookie(res);
  assert.ok(cookie.includes("kalshi_session="), "Session cookie must be issued");
  return cookie;
}

function makeBaseValidationInput(overrides: Partial<ConfigValidationInput> = {}): ConfigValidationInput {
  return {
    series_ticker: "KXBTC15M",
    strategy_mode: "ai_quant_hybrid",
    min_price_cents: 12,
    max_price_cents: 88,
    min_minutes_left: 2.0,
    max_minutes_left: 13.8,
    contracts_per_trade: 3,
    poll_interval_sec: 2,
    max_daily_spend_usd: 150,
    max_trades_per_market: 3,
    kelly_fraction: 0.25,
    rsi_oversold: 28,
    rsi_overbought: 72,
    trade_start_hour: 0,
    trade_end_hour: 23,
    tp_cents: 18,
    sl_cents: 16,
    min_edge_cents: 8,
    max_spread_cents: 6,
    min_atr_pct: 0.04,
    max_atr_pct: 0.45,
    maker_timeout_sec: 10,
    reentry_cooldown_sec: 45,
    max_daily_loss_usd: 60,
    max_daily_profit_usd: 0,
    ai_min_confidence: 70,
    ...overrides,
  };
}

function makeFakeDecision(recommendedKey: string, confidence: number, scoreLead: number): AutoProfileSelectionResult {
  return {
    recommended_key: recommendedKey,
    label: recommendedKey,
    short_label: recommendedKey,
    badge: "test",
    confidence,
    score_lead: scoreLead,
    market_condition_es: "Tendencia",
    market_condition_en: "Trend",
    reason_es: "Prueba",
    reason_en: "Test",
    metrics: {
      regime: "trend",
      macro_60m_score: 0.6,
      atr_pct: 0.14,
      spread_cents: 2,
      rsi: 58,
      bb_pos: 65,
      vol_ratio: 1.2,
      minutes_left: 9.0,
      ai_available: true,
    },
    top_candidates: [],
    evaluated_at: new Date().toISOString(),
  };
}

describe("Production Cleanup, Consolidated 6 Profiles, Auto-Switch & Security Suite", () => {
  let httpServer: Server;
  let baseUrl = "";
  const origAllowLive = process.env.ALLOW_LIVE_TRADING;

  before(async () => {
    resetInMemoryDbForTest();
    process.env.ALLOW_LIVE_TRADING = "0";
    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    if (origAllowLive === undefined) delete process.env.ALLOW_LIVE_TRADING;
    else process.env.ALLOW_LIVE_TRADING = origAllowLive;
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("1. Consolidates catalog to 6 distinct canonical active profiles with full bilingual specs & Endgame 1:30 always ON", () => {
    assert.equal(ACTIVE_PRESET_KEYS.length, 6, "Must have exactly 6 canonical active profiles");
    assert.equal(PRESET_KEYS.length, 10, "Legacy keys remain in PRESETS_CFG for backward compatibility");

    const seenStrategies = new Set<string>();
    for (const key of ACTIVE_PRESET_KEYS) {
      const p = ACTIVE_PRESETS_CFG[key];
      assert.ok(p, `Missing active preset ${key}`);
      assert.ok(!p.hidden_from_catalog, `Active preset ${key} must be visible in catalog`);
      assert.ok(!seenStrategies.has(p.strategy_mode), `Duplicate strategy_mode ${p.strategy_mode} in active catalog`);
      seenStrategies.add(p.strategy_mode);

      // Permanent Endgame 1:30 rule across all profiles
      assert.equal(p.auto_endgame_harvest, 1, `Profile ${key} must keep auto_endgame_harvest=1`);

      // Per-profile preconfigured SL strictly inside validated [sl_min_cents, sl_max_cents]
      assert.equal(typeof p.sl_min_cents, "number");
      assert.equal(typeof p.sl_max_cents, "number");
      assert.ok(
        p.sl_cents >= p.sl_min_cents && p.sl_cents <= p.sl_max_cents,
        `Profile ${key} sl_cents=${p.sl_cents} must be within [${p.sl_min_cents}, ${p.sl_max_cents}]`
      );

      // Full ES/EN bilingual fields required for every active profile
      for (const field of [
        "label", "label_en", "badge", "badge_en", "summary", "summary_en",
        "optimal_for", "optimal_for_en", "objective_es", "objective_en",
        "entry_rules_es", "entry_rules_en", "no_entry_rules_es", "no_entry_rules_en",
        "sizing_rule_es", "sizing_rule_en", "late_round_rule_es", "late_round_rule_en",
      ] as const) {
        const val = String((p as unknown as Record<string, unknown>)[field] || "").trim();
        assert.ok(val.length >= 4, `Active profile ${key} missing or empty bilingual field ${field}`);
      }
    }

    // Legacy aliases map cleanly to canonical profiles
    for (const [legacy, canonical] of Object.entries(LEGACY_PRESET_ALIASES)) {
      assert.equal(resolveCanonicalPresetKey(legacy), canonical);
      assert.equal(PRESETS_CFG[legacy]?.hidden_from_catalog, true);
      assert.ok(ACTIVE_PRESET_KEYS.includes(canonical));
    }
  });

  it("2. Enforces per-profile SL min/max bounds and rejects hostile float/null/NaN inputs", () => {
    // Weekend overreaction SL bounds: 4..8c
    const wkBounds = getProfileSlBounds("weekend_overreaction");
    assert.deepEqual({ min: wkBounds.min, max: wkBounds.max }, { min: 4, max: 8 });

    const wkTooHigh = validateBotConfigInput(
      makeBaseValidationInput({ strategy_mode: "weekend_overreaction", sl_cents: 15 })
    );
    assert.ok(typeof wkTooHigh === "string" && wkTooHigh.includes("4") && wkTooHigh.includes("8"));

    const wkValid = validateBotConfigInput(
      makeBaseValidationInput({ strategy_mode: "weekend_overreaction", sl_cents: 8 })
    );
    assert.equal(wkValid, null);

    // ai_quant_hybrid SL bounds: 10..22c (rejects 0 and 30)
    const aiZeroSl = validateBotConfigInput(
      makeBaseValidationInput({ strategy_mode: "ai_quant_hybrid", sl_cents: 0 })
    );
    assert.ok(typeof aiZeroSl === "string", "ai_quant_hybrid must reject sl_cents=0");
    assert.equal(
      validateBotConfigInput(makeBaseValidationInput({ strategy_mode: "ai_quant_hybrid", sl_cents: 16 })),
      null
    );

    // endgame_safe SL bounds: 0..12c (accepts 0, rejects 20)
    assert.equal(
      validateBotConfigInput(makeBaseValidationInput({ strategy_mode: "endgame_safe", sl_cents: 0 })),
      null
    );
    assert.ok(
      typeof validateBotConfigInput(makeBaseValidationInput({ strategy_mode: "endgame_safe", sl_cents: 20 })) === "string"
    );

    // Comma decimal floats accepted cleanly; NaN/Infinity/scientific/blank/negative rejected
    const edgeComma = parseConfigNumericField({ min_edge_cents: "8,5" }, "min_edge_cents", 8);
    assert.equal(edgeComma.ok, true);
    if (edgeComma.ok) assert.equal(edgeComma.value, 8.5);

    const midMin = parseConfigNumericField({ midround_min_minutes: "6,0" }, "midround_min_minutes", 6.0);
    assert.equal(midMin.ok, true);
    if (midMin.ok) assert.equal(midMin.value, 6.0);

    const midAtr = parseConfigNumericField({ midround_min_strike_atr: "0,45" }, "midround_min_strike_atr", 0.45);
    assert.equal(midAtr.ok, true);
    if (midAtr.ok) assert.equal(midAtr.value, 0.45);

    for (const bad of ["NaN", "Infinity", "-Infinity", "1e5", "   ", "-5", null]) {
      const res = parseConfigNumericField({ min_edge_cents: bad }, "min_edge_cents", 8);
      assert.equal(res.ok, false, `Must reject invalid float "${String(bad)}"`);
    }

    // sanitizeCustomPresetSettings clamps SL to strategy bounds and strips admin_strategy_override
    const clean = sanitizeCustomPresetSettings(
      { user_id: 1, ...DEFAULT_CONFIG },
      {
        strategy_mode: "weekend_overreaction",
        sl_cents: 25,
        admin_strategy_override: "endgame_safe",
      }
    );
    assert.equal(clean.sl_cents, STRATEGY_SL_BOUNDS.weekend_overreaction.max);
    assert.equal("admin_strategy_override" in clean, false);
  });

  it("3. Enforces auto-switch hysteresis (score lead >=4, >=2 ticks, 15m cooldown) and respects Admin Override", () => {
    // Low score lead (<4) must not switch
    const lowLead = evaluateAutoProfileRuntimeSwitch({
      autoSelectEnabled: true,
      openPositionsCount: 0,
      currentStrategyMode: "ai_quant_hybrid",
      currentPresetKey: "ai_hibrido",
      autoDecision: makeFakeDecision("ganar_ronda", 86, 2),
      minutesLeft: 10,
      autoEndgameHarvestEnabled: true,
      elapsedSinceLastSwitchMs: 1_200_000,
      consecutiveTicks: 3,
    });
    assert.equal(lowLead.shouldSwitch, false);

    // First tick only (<2 consecutive ticks) must hold
    const oneTick = evaluateAutoProfileRuntimeSwitch({
      autoSelectEnabled: true,
      openPositionsCount: 0,
      currentStrategyMode: "ai_quant_hybrid",
      currentPresetKey: "ai_hibrido",
      autoDecision: makeFakeDecision("ganar_ronda", 86, 7),
      minutesLeft: 10,
      autoEndgameHarvestEnabled: true,
      elapsedSinceLastSwitchMs: 1_200_000,
      consecutiveTicks: 1,
    });
    assert.equal(oneTick.shouldSwitch, false);

    // Admin override blocks autonomous switch even when all hysteresis gates pass
    const adminLocked = evaluateAutoProfileRuntimeSwitch({
      autoSelectEnabled: true,
      openPositionsCount: 0,
      currentStrategyMode: "ai_quant_hybrid",
      currentPresetKey: "ai_hibrido",
      autoDecision: makeFakeDecision("ganar_ronda", 92, 12),
      minutesLeft: 10,
      autoEndgameHarvestEnabled: true,
      elapsedSinceLastSwitchMs: 2_000_000,
      consecutiveTicks: 4,
      adminOverridePreset: "conservador",
    });
    assert.equal(adminLocked.shouldSwitch, false);
    assert.equal(adminLocked.reason, "admin_override_locked");

    // Valid switch once >=2 ticks, >=4 lead, >=78% conf, cooldown elapsed
    const okSwitch = evaluateAutoProfileRuntimeSwitch({
      autoSelectEnabled: true,
      openPositionsCount: 0,
      currentStrategyMode: "ai_quant_hybrid",
      currentPresetKey: "ai_hibrido",
      autoDecision: makeFakeDecision("ganar_ronda", 85, 6),
      minutesLeft: 10,
      autoEndgameHarvestEnabled: true,
      elapsedSinceLastSwitchMs: 2_000_000,
      consecutiveTicks: 2,
    });
    assert.equal(okSwitch.shouldSwitch, true);
    assert.equal(okSwitch.targetPresetKey, "ganar_ronda");

    // Weekend regime selector routes BTC overreaction to reversion_finde
    assert.equal(
      detectActivePresetKey({ strategy_mode: "weekend_overreaction", prob_model: "mean_reversion_ou" }),
      "reversion_finde"
    );
    const wkRec = selectBestProfileForMarket(
      {
        regime: "range",
        macro_60m_score: 0,
        atr_pct: 0.25,
        spread_cents: 2,
        rsi: 21,
        bb_pos: 4,
        minutes_left: 10,
        series_ticker: "KXBTC15M",
        is_weekend: true,
      },
      { excludeDiscarded: true }
    );
    assert.equal(wkRec.recommended_key, "reversion_finde");
    assert.ok(wkRec.top_candidates.length >= 3);
    assert.ok(
      wkRec.top_candidates.every((c) => ACTIVE_PRESET_KEYS.includes(c.key)),
      "All top candidates must be canonical active profiles"
    );
  });

  it("4. Security & RBAC: blocks LIVE via POST /config when ALLOW_LIVE_TRADING!=1, enforces CSRF Referer check, and verifies Admin Strategy Override", async () => {
    const admin = createUser("admin-clean@test.local", "AdminPass123!", "admin");
    const trader = createUser("trader-clean@test.local", "TraderPass123!", "user");
    assert.ok(admin && trader);

    const adminCookie = await loginAs(baseUrl, "admin-clean@test.local", "AdminPass123!");
    const traderCookie = await loginAs(baseUrl, "trader-clean@test.local", "TraderPass123!");

    // 4a. Security Bug #1 fix: POST /config with mode=live MUST return 403 when ALLOW_LIVE_TRADING !== "1"
    const liveBypass = await fetch(`${baseUrl}/config`, {
      method: "POST",
      headers: {
        Cookie: traderCookie,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ mode: "live", strategy_mode: "ai_quant_hybrid", sl_cents: 16 }),
    });
    assert.equal(liveBypass.status, 403, "POST /config mode=live must be blocked with 403 when ALLOW_LIVE_TRADING!=1");
    assert.equal(getConfig(trader.id).mode, "demo", "User mode must remain demo");

    // 4b. Security Bug #2 fix: Cross-origin Referer without Origin must be rejected with 403
    const csrfRes = await fetch(`${baseUrl}/api/presets/apply`, {
      method: "POST",
      headers: {
        Cookie: traderCookie,
        "Content-Type": "application/json",
        Referer: "https://evil.example/attack",
      },
      body: JSON.stringify({ preset_key: "conservador" }),
    });
    assert.equal(csrfRes.status, 403, "Cross-origin Referer without Origin must be blocked");

    // 4c. Regular user CANNOT call POST /api/admin/strategy-override
    const nonAdminOverride = await fetch(`${baseUrl}/api/admin/strategy-override`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "global", preset_key: "conservador", reason: "unauthorized" }),
    });
    assert.equal(nonAdminOverride.status, 403, "Non-admin must get 403 on admin strategy override");

    // 4d. Admin CAN set per-user strategy override on trader
    const setOverride = await fetch(`${baseUrl}/api/admin/strategy-override`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "user",
        target_user_id: trader.id,
        preset_key: "conservador",
        reason: "FOMC high volatility",
      }),
    });
    assert.equal(setOverride.status, 200);
    const setJson = await setOverride.json();
    assert.equal(setJson.ok, true);
    assert.equal(setJson.preset_key, "conservador");
    assert.equal(getConfig(trader.id).admin_strategy_override, "conservador");
    assert.equal(getConfig(trader.id).strategy_mode, "pro_context");

    // 4e. Trader is blocked from overriding Admin lock via /api/presets/apply or /config
    const blockedApply = await fetch(`${baseUrl}/api/presets/apply`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ preset_key: "ganar_ronda" }),
    });
    assert.equal(blockedApply.status, 403, "Trader cannot bypass active admin_strategy_override");

    // 4f. Trader's /api/live exposes admin_strategy_override + auto_switch_history with zero secret leaks
    const liveRes = await fetch(`${baseUrl}/api/live`, { headers: { Cookie: traderCookie } });
    assert.equal(liveRes.status, 200);
    const liveBody = await liveRes.text();
    const liveJson = JSON.parse(liveBody);
    assert.equal(liveJson.admin_strategy_override, "conservador");
    assert.ok(Array.isArray(liveJson.auto_switch_history) && liveJson.auto_switch_history.length >= 1);
    assert.equal(liveJson.auto_switch_history[0].to_key, "conservador");
    assert.ok(!liveBody.includes("BEGIN RSA PRIVATE KEY"), "Must never leak PEM private keys");
    assert.ok(!liveBody.includes("telegram_bot_token"), "Must never leak raw telegram bot tokens");

    // 4g. Admin clears override -> trader regains ability to switch profiles
    const clearOverride = await fetch(`${baseUrl}/api/admin/strategy-override`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "user", target_user_id: trader.id, preset_key: "", reason: "Vol normalized" }),
    });
    assert.equal(clearOverride.status, 200);
    assert.equal(getConfig(trader.id).admin_strategy_override, "");

    const unblockedApply = await fetch(`${baseUrl}/api/presets/apply`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ preset_key: "ganar_ronda" }),
    });
    assert.equal(unblockedApply.status, 200);
    assert.equal(getConfig(trader.id).strategy_mode, "round_winner");

    saveConfig({ admin_strategy_override: "" }, trader.id);
  });

  it("5. Verifies UI bundle budgets (<240KB), JS syntax integrity, removed copilot_manual option, and ES/EN dictionary parity", () => {
    const root = process.cwd();
    const html = fs.readFileSync(path.join(root, "templates/index.html"), "utf8");
    const coreJs = fs.readFileSync(path.join(root, "public/app-core.js"), "utf8");
    const liveJs = fs.readFileSync(path.join(root, "public/app-live.js"), "utf8");

    assert.ok(Buffer.byteLength(html, "utf8") < 240_000, `templates/index.html too large: ${Buffer.byteLength(html, "utf8")}`);
    assert.ok(Buffer.byteLength(coreJs, "utf8") < 240_000, `public/app-core.js too large: ${Buffer.byteLength(coreJs, "utf8")}`);
    assert.ok(Buffer.byteLength(liveJs, "utf8") < 240_000, `public/app-live.js too large: ${Buffer.byteLength(liveJs, "utf8")}`);

    // Both client JS bundles must parse cleanly
    new vm.Script(coreJs, { filename: "public/app-core.js" });
    new vm.Script(liveJs, { filename: "public/app-live.js" });

    // Obsolete copilot_manual option removed from config dropdown
    assert.ok(!html.includes('value="copilot_manual"'), "Obsolete copilot_manual option must not exist in templates/index.html");
    assert.ok(html.includes('id="riskShieldsDrawer"'), "Collapsible risk shields drawer must exist");
    assert.ok(html.includes('id="engineDiagnosticsDrawer"'), "Collapsible engine diagnostics drawer must exist");
    assert.ok(html.includes('id="autoSwitchAuditPanel"'), "Auto-switch & Admin override panel must exist");
    assert.ok(html.includes('id="cfgSlBoundsHint"'), "Per-profile SL bounds hint must exist");

    // Extract I18N_ES_TO_EN dictionary and ensure every key has a non-empty English translation
    const m = coreJs.match(/const I18N_ES_TO_EN = (\{[\s\S]*?\n    \});/);
    assert.ok(m && m[1], "I18N_ES_TO_EN dictionary must exist in public/app-core.js");
    const dict = vm.runInNewContext(`(${m[1]})`) as Record<string, string>;
    const keys = Object.keys(dict);
    assert.ok(keys.length >= 120, `Expected rich i18n coverage, found ${keys.length} keys`);
    for (const k of keys) {
      assert.ok(typeof dict[k] === "string" && dict[k].trim().length > 0, `Empty EN translation for key: ${k}`);
    }
  });
});
