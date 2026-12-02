import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  clearProfileSwitchLog,
  findSwitchDisagreements,
  getProfileSwitchLog,
  recordProfileSwitch,
  trailingStatsFromRow,
} from "./profileSwitchLog.js";
import { createMlRouter } from "./routes/mlRoutes.js";
import { createTelemetryRouter } from "./routes/telemetryRoutes.js";
import { createSecurityRouter } from "./routes/securityRoutes.js";
import { createTradingRouter, executeKalshiShardRebalance } from "./routes/tradingRoutes.js";
import {
  evaluateRuntimeHealthCheck,
  getRuntimeHealthMetrics,
  resetRuntimeMonitorForTest,
  type RuntimeHealthAlert,
} from "./runtimeMonitor.js";
import { botManager } from "./botEngine.js";
import { DEFAULT_CONFIG, resetInMemoryDbForTest } from "./database.js";

test("Architecture #1: profileSwitchLog enforces 100-entry bound and detects disagreements, vetoes, and blocked switches", () => {
  clearProfileSwitchLog();
  try {
    // 1. Agreement & applied -> NOT a disagreement
    recordProfileSwitch({
      from_key: "equilibrado",
      to_key: "ai_hibrido",
      regime: "weekday",
      method: "backtest",
      applied: true,
      blocked_reason: null,
      scores: {
        backtest: { candidate: "ai_hibrido", pnl_per_round: 1.4, rank: 1 },
        rules: { candidate: "ai_hibrido", score: 86, confidence: 0.86 },
        gemini: { candidate: "ai_hibrido", confidence: 82, calibrated: true },
      },
      trailing: { outgoing: null, incoming: null },
      veto: null,
      hysteresis: null,
      reason_es: "Consenso total",
      reason_en: "Full consensus",
    });
    assert.equal(findSwitchDisagreements(10).length, 0);

    // 2. Disagreement across backtest vs rules -> flagged
    recordProfileSwitch({
      from_key: "ai_hibrido",
      to_key: "ganar_ronda",
      regime: "weekday",
      method: "rules",
      applied: true,
      blocked_reason: null,
      scores: {
        backtest: { candidate: "equilibrado", pnl_per_round: 1.1, rank: 1 },
        rules: { candidate: "ganar_ronda", score: 91, confidence: 0.91 },
        gemini: null,
      },
      trailing: { outgoing: null, incoming: null },
      veto: null,
      hysteresis: null,
      reason_es: "Reglas difieren del backtest",
      reason_en: "Rules differ from backtest",
    });

    // 3. Vetoed / blocked switch -> flagged
    recordProfileSwitch({
      from_key: "ganar_ronda",
      to_key: "conservador",
      regime: "weekend",
      method: "gemini_advisory_blocked",
      applied: false,
      blocked_reason: "hysteresis_cooldown",
      scores: {
        backtest: null,
        rules: { candidate: "conservador", score: 75, confidence: 0.75 },
        gemini: { candidate: "conservador", confidence: 78, calibrated: false },
      },
      trailing: { outgoing: null, incoming: null },
      veto: { by: "rules", reason: "Spread alto" },
      hysteresis: { elapsed_since_last_switch_ms: 120_000, min_time_ms: 600_000, margin_pct: 5 },
      reason_es: "Bloqueado por histéresis",
      reason_en: "Blocked by hysteresis",
    });

    const disagreements = findSwitchDisagreements(10);
    assert.equal(disagreements.length, 2);
    assert.equal(disagreements[0].applied, false);
    assert.equal(disagreements[1].to_key, "ganar_ronda");

    // 4. Ring buffer cap at 100 entries
    for (let i = 0; i < 110; i++) {
      recordProfileSwitch({
        from_key: "a",
        to_key: "b",
        method: "manual",
        applied: true,
        blocked_reason: null,
        scores: { backtest: null, rules: null, gemini: null },
        trailing: { outgoing: null, incoming: null },
        veto: null,
        hysteresis: null,
        reason_es: `Entry ${i}`,
        reason_en: `Entry ${i}`,
      });
    }
    assert.equal(getProfileSwitchLog(200).length, 100);

    // 5. trailingStatsFromRow handles null & valid RankedRow cleanly
    assert.equal(trailingStatsFromRow(null), null);
    const stats = trailingStatsFromRow({
      key: "ai_hibrido",
      label: "IA + Quant",
      trades: 24,
      win_rate: 75,
      profit_factor: 1.9,
      net_pnl: 42.5,
      pnl_per_round: 1.77,
      max_drawdown: 11.2,
      status: "ok",
    } as any);
    assert.equal(stats?.key, "ai_hibrido");
    assert.equal(stats?.pnl_per_round, 1.77);
  } finally {
    clearProfileSwitchLog();
  }
});

test("Architecture #2: Modular Express routers (mlRoutes & telemetryRoutes) register all expected endpoints", () => {
  const dummyUser: any = { id: 1, email: "admin@test.local", role: "admin", is_active: 1 };
  const mlRouter = createMlRouter({
    getCurrentUser: () => dummyUser,
    requireAdmin: () => dummyUser,
    clientIp: () => "127.0.0.1",
    hasApiKeys: () => false,
  });
  const mlPaths = (mlRouter as any).stack
    .filter((l: any) => l.route)
    .map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);

  for (const expected of [
    "GET /api/ml/status",
    "POST /api/ml/user-toggle",
    "POST /api/admin/ml/train",
    "POST /api/admin/ml/upload",
    "POST /api/admin/ml/disable",
    "GET /api/admin/ml/dataset.csv",
    "GET /api/admin/ml/dataset/quality",
    "POST /api/admin/ml/dataset/backfill",
  ]) {
    assert.ok(mlPaths.includes(expected), `mlRouter missing route ${expected}`);
  }

  const telemetryRouter = createTelemetryRouter({
    verifySession: () => 1,
    requireAdmin: () => dummyUser,
    clientIp: () => "127.0.0.1",
    getAppVersion: () => "2.173.0",
    buildUserTelemetryContextSnapshot: () => ({}),
    buildAdminLiveSystemSnapshot: () => ({}),
    clientTelemetryRateMap: new Map(),
    setBoundedServerMap: (m, k, v) => m.set(k, v),
  });
  const telePaths = (telemetryRouter as any).stack
    .filter((l: any) => l.route)
    .map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);

  for (const expected of [
    "POST /api/telemetry/client",
    "GET /api/admin/telemetry",
    "GET /api/admin/telemetry/ai-bundle",
    "GET /admin/telemetry/export.json",
    "POST /api/admin/telemetry/clear",
  ]) {
    assert.ok(telePaths.includes(expected), `telemetryRouter missing route ${expected}`);
  }
});

test("Architecture #3: Zero orphan production modules in src/ and src/routes/", () => {
  const root = process.cwd();
  const srcFiles = fs
    .readdirSync(path.join(root, "src"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => `src/${f}`);
  const routeFiles = fs
    .readdirSync(path.join(root, "src/routes"))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `src/routes/${f}`);
  const allProd = [...srcFiles, ...routeFiles, "server.ts"].map((rel) => ({
    rel,
    content: fs.readFileSync(path.join(root, rel), "utf8"),
  }));

  const orphans: string[] = [];
  for (const rel of [...srcFiles, ...routeFiles]) {
    const base = path.basename(rel, ".ts");
    const imported = allProd.some(
      (other) =>
        other.rel !== rel &&
        (other.content.includes(`./${base}.js`) ||
          other.content.includes(`../${base}.js`) ||
          other.content.includes(`./src/${base}.js`) ||
          other.content.includes(`./src/routes/${base}.js`) ||
          other.content.includes(`./routes/${base}.js`))
    );
    if (!imported) orphans.push(rel);
  }
  assert.deepEqual(orphans, [], `Found unreferenced orphan production modules: ${orphans.join(", ")}`);
});

test("Architecture #4: profileSwitchLog strictly isolates users in multi-user mode", () => {
  clearProfileSwitchLog();
  try {
    recordProfileSwitch({
      user_id: 10,
      from_key: "equilibrado",
      to_key: "ai_hibrido",
      method: "rules",
      applied: false,
      blocked_reason: "veto",
      scores: { backtest: { candidate: "ganar_ronda", pnl_per_round: 1.0, rank: 1 }, rules: { candidate: "ai_hibrido", score: 88, confidence: 0.88 }, gemini: null },
      trailing: { outgoing: null, incoming: null },
      veto: { by: "rules", reason: "Spread" },
      hysteresis: null,
      reason_es: "Usuario 10",
      reason_en: "User 10",
    });
    recordProfileSwitch({
      user_id: 20,
      from_key: "conservador",
      to_key: "endgame_safe",
      method: "manual",
      applied: true,
      blocked_reason: null,
      scores: { backtest: null, rules: null, gemini: null },
      trailing: { outgoing: null, incoming: null },
      veto: null,
      hysteresis: null,
      reason_es: "Usuario 20",
      reason_en: "User 20",
    });

    assert.equal(getProfileSwitchLog(10, 10).length, 1);
    assert.equal(getProfileSwitchLog(10, 10)[0].to_key, "ai_hibrido");
    assert.equal(findSwitchDisagreements(10, 10).length, 1);

    assert.equal(getProfileSwitchLog(10, 20).length, 1);
    assert.equal(getProfileSwitchLog(10, 20)[0].to_key, "endgame_safe");
    assert.equal(findSwitchDisagreements(10, 20).length, 0, "User 20 must not see User 10's disagreements");

    assert.equal(getProfileSwitchLog(10, 999).length, 0);
  } finally {
    clearProfileSwitchLog();
  }
});

test("Architecture #5: runtimeMonitor emits throttled RSS, Event-Loop Lag, and WS Disconnect alerts", () => {
  resetRuntimeMonitorForTest();
  try {
    const received: RuntimeHealthAlert[] = [];
    const t0 = 1_700_000_000_000;
    const alerts1 = evaluateRuntimeHealthCheck({
      nowMs: t0,
      rssMb: 445.2,
      rssWarnThresholdMb: 420,
      lagMetrics: { enabled: true, mean_ms: 40, p50_ms: 35, p95_ms: 310, max_ms: 480 },
      lagWarnP95Ms: 250,
      wsDisconnectedSec: 95,
      wsDetail: "Kalshi WS Admin",
      wsDisconnectWarnSec: 60,
      alertCooldownMs: 600_000,
      onAlert: (a) => received.push(a),
    });
    assert.equal(alerts1.length, 3);
    assert.equal(received.length, 3);
    assert.deepEqual(
      received.map((a) => a.kind).sort(),
      ["event_loop_lag", "high_rss", "ws_disconnected"]
    );
    assert.equal(getRuntimeHealthMetrics().alerts_emitted, 3);

    // Within cooldown (60s later) -> throttled (0 new alerts)
    const alerts2 = evaluateRuntimeHealthCheck({
      nowMs: t0 + 60_000,
      rssMb: 455,
      rssWarnThresholdMb: 420,
      lagMetrics: { enabled: true, mean_ms: 45, p50_ms: 40, p95_ms: 340, max_ms: 500 },
      lagWarnP95Ms: 250,
      wsDisconnectedSec: 155,
      wsDisconnectWarnSec: 60,
      alertCooldownMs: 600_000,
      onAlert: (a) => received.push(a),
    });
    assert.equal(alerts2.length, 0);
    assert.equal(received.length, 3);
  } finally {
    resetRuntimeMonitorForTest();
  }
});

test("Architecture #6: securityRoutes & tradingRoutes register all endpoints and unified shard rebalance works", async () => {
  const dummyUser: any = { id: 881, email: "trader@test.local", role: "admin", is_active: 1 };
  const secRouter = createSecurityRouter({
    getCurrentUser: () => dummyUser,
    clientIp: () => "127.0.0.1",
  });
  const secPaths = (secRouter as any).stack
    .filter((l: any) => l.route)
    .map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  for (const expected of [
    "GET /api/security/2fa/status",
    "POST /api/security/2fa/setup",
    "POST /api/security/2fa/enable",
    "POST /api/security/2fa/disable",
  ]) {
    assert.ok(secPaths.includes(expected), `securityRouter missing ${expected}`);
  }

  const trRouter = createTradingRouter({
    getCurrentUser: () => dummyUser,
    requireAdmin: () => dummyUser,
    clientIp: () => "127.0.0.1",
    hasApiKeys: () => true,
    sanitizeConfigForClient: (c) => c as any,
    clearCopilotCache: () => {},
    validSeriesSet: new Set(["KXBTC15M"]),
  });
  const trPaths = (trRouter as any).stack
    .filter((l: any) => l.route)
    .map((l: any) => `${Object.keys(l.route.methods)[0].toUpperCase()} ${l.route.path}`);
  for (const expected of [
    "POST /api/admin/kalshi/rebalance-shards",
    "POST /api/kalshi/rebalance-shards",
    "POST /api/bot/close-only",
    "POST /api/bot/quick-mode",
    "POST /api/manual/buy",
    "POST /api/position/close",
    "POST /api/positions/close-all",
    "POST /api/bot/emergency-panic",
    "POST /api/position/update-tp",
    "POST /api/position/close-partial",
    "POST /api/endgame/snipe",
    "POST /api/position/reverse",
    "POST /api/series/switch",
  ]) {
    assert.ok(trPaths.includes(expected), `tradingRouter missing ${expected}`);
  }

  // Test unified executeKalshiShardRebalance helper directly
  resetInMemoryDbForTest();
  botManager.resetForTest();
  try {
    const bot = botManager.getBot(881);
    let transferArgs: any = null;
    const mockClient: any = {
      lastBalanceDetails: {
        balance_usd: 200,
        shards: [
          { exchange_index: 0, balance_usd: 180 },
          { exchange_index: 2, balance_usd: 20 },
        ],
      },
      getBalance: async () => 200,
      transferBetweenShards: async (src: number, dst: number, amt: number) => {
        transferArgs = { src, dst, amt };
        mockClient.lastBalanceDetails.shards = [
          { exchange_index: 0, balance_usd: 180 - amt },
          { exchange_index: 2, balance_usd: 20 + amt },
        ];
        return { ok: true, transferred_usd: amt };
      },
      setTargetShardAllocation: async () => ({ ok: true }),
    };
    (bot as any).getClient = () => mockClient;

    const out = await executeKalshiShardRebalance({
      user: dummyUser,
      cfg: { user_id: 881, ...DEFAULT_CONFIG },
      cryptoPct: 50,
      minDiffUsd: 2,
      ip: "127.0.0.1",
      adminFormat: true,
    });
    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.equal(out.body.transferred_usd, 80);
    assert.deepEqual(transferArgs, { src: 0, dst: 2, amt: 80 });
  } finally {
    botManager.resetForTest();
    resetInMemoryDbForTest();
  }
});

test("Architecture #7: Guided 3-step onboarding wizard, 5 core UI presets, and collapsible analytics drawers are wired", () => {
  const root = process.cwd();
  const html = fs.readFileSync(path.join(root, "templates/index.html"), "utf8");
  const onboardingPartial = fs.readFileSync(path.join(root, "templates/partials/onboarding-modal.html"), "utf8");
  const analyticsPartial = fs.readFileSync(path.join(root, "templates/partials/analytics-pro.html"), "utf8");
  const appPro = fs.readFileSync(path.join(root, "public/app-pro.js"), "utf8");

  // 1. 3-Step Onboarding Wizard HTML + JS
  assert.ok(html.includes('id="btnOpenOnboardingWizard"'), "index.html missing onboarding button");
  assert.ok(html.includes('partials/onboarding-modal.html'), "index.html missing onboarding partial include");
  for (const id of ['id="onboardingModal"', 'id="onbStep1"', 'id="onbStep2"', 'id="onbStep3"']) {
    assert.ok(onboardingPartial.includes(id), `onboarding-modal.html missing ${id}`);
  }
  for (const fn of ["function openOnboardingWizard(", "async function runOnboardingConnectionTest(", "async function finishOnboardingWizard("]) {
    assert.ok(appPro.includes(fn), `app-pro.js missing onboarding controller ${fn}`);
  }

  // 2. Consolidated 5 distinct core profiles in main grid + secondary drawer
  assert.ok(html.includes("['ai_hibrido', 'automata_15m', 'endgame_safe', 'reversion_finde']"), "Main presets grid must filter to core distinct profiles");
  assert.ok(html.includes('data-preset-key="copilot_endgame"'), "Main presets grid must include Copiloto Manual + Endgame 1:30 card");
  assert.ok(html.includes('<details id="secondaryPresetsDrawer"'), "Secondary overlapping presets must be collapsed in secondaryPresetsDrawer");

  // 3. Heavy secondary panels collapsed into <details> drawers to reduce frontend density
  assert.ok(html.includes('<details id="autoSwitchAuditPanel"'), "autoSwitchAuditPanel must be a collapsible <details>");
  assert.ok(html.includes('<details id="seriesHourHeatmapPanel"'), "seriesHourHeatmapPanel must be a collapsible <details>");
  assert.ok(html.includes('<details id="modelCalibrationDrawer"'), "modelCalibrationDrawer must be a collapsible <details>");
  assert.ok(analyticsPartial.includes('<details id="whatIfSimulatorPanel"'), "whatIfSimulatorPanel must be a collapsible <details>");
  assert.ok(analyticsPartial.includes('<details id="shadowComparatorPanel"'), "shadowComparatorPanel must be a collapsible <details>");
});
