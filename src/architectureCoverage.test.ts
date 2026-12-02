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
