import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { app } from "../server.js";
import {
  clearMlDataset,
  createUser,
  getAdminCredentials,
  getConfig,
  getGlobalMlModel,
  getMlDatasetRecords,
  getMlDatasetStats,
  initDb,
  recordMlDatasetSnapshot,
  resetInMemoryDbForTest,
  resolveMlDatasetOutcome,
  setGlobalMlModel,
} from "./database.js";
import {
  blendLocalMlIntoConsensus,
  buildColabNotebookJson,
  evaluateLocalMlEvFilter,
  extractMlFeatureVector,
  formatMlDatasetCsv,
  ML_FEATURE_NAMES,
  predictLocalMlProbYes,
  resolveMlPhaseBucket,
  trainLogisticLocalMlModel,
  validateLocalMlModelArtifact,
  type LocalMlModelArtifact,
  type MlDatasetRecord,
} from "./localMlModel.js";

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
  assert.ok(res.status === 303 || res.status === 302, `Expected login redirect, got ${res.status}`);
  const cookie = extractCookie(res);
  assert.ok(cookie.includes("kalshi_session="), "Expected kalshi_session cookie");
  return cookie;
}

function buildSyntheticDataset(count = 100): MlDatasetRecord[] {
  const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
  const rows: MlDatasetRecord[] = [];
  for (let i = 0; i < count; i++) {
    // Deterministic pseudo-random signal where strike_dist_atr + obi + macro strongly predict YES
    const phase = i % 2 === 0 ? "early" : "mid";
    const s = Math.sin(i * 1.73 + 0.4);
    const strikeDist = Number((s * 2.2).toFixed(4));
    const obi = Number((Math.cos(i * 1.13) * 0.4 + s * 0.45).toFixed(4));
    const yesMid = Number(Math.max(0.12, Math.min(0.88, 0.5 + strikeDist * 0.14)).toFixed(4));
    const macro = Number((s * 0.5).toFixed(4));
    const latent = 1.45 * strikeDist + 1.1 * obi + 0.65 * macro;
    const outcomeYes: 0 | 1 = latent >= 0 ? 1 : 0;

    const features = [
      strikeDist,
      phase === "early" ? 10.5 : 5.5,
      yesMid,
      2,
      Math.max(-1, Math.min(1, obi)),
      Number((s * 0.35).toFixed(4)),
      Number((s * 0.15).toFixed(4)),
      Number((s * 0.12).toFixed(4)),
      0.11,
      Number((s * 0.4).toFixed(4)),
      Number((s * 0.25).toFixed(4)),
      Number((s * 0.45).toFixed(4)),
      macro,
      i % 7 === 0 ? 1 : 0,
    ];
    rows.push({
      id: i + 1,
      ticker: `KXBTC15M-26NOV01-${String(i).padStart(3, "0")}`,
      series_ticker: "KXBTC15M",
      captured_at: new Date(baseMs + i * 900_000).toISOString(),
      close_time: new Date(baseMs + (i + 1) * 900_000).toISOString(),
      phase_bucket: phase,
      target_price: 90000,
      yes_is_above: true,
      spot_price: 90000 + strikeDist * 95,
      features,
      model_probs: {
        ensemble: yesMid,
        gbm_classic: yesMid,
        parkinson_drift: yesMid,
        student_t_jumps: yesMid,
        mean_reversion_ou: yesMid,
      },
      bot_decision: i % 3 === 0 ? (outcomeYes === 1 ? "yes" : "no") : "wait",
      outcome_yes: outcomeYes,
      resolved_at: new Date(baseMs + (i + 1) * 900_000 + 45_000).toISOString(),
      resolution_source: "kalshi_settlement",
    });
  }
  return rows;
}

describe("Free Local ML Engine — Unit & Security Suite", () => {
  it("extracts 14 finite bounded features and flips strike distance when yesIsAbove=false", () => {
    const fAbove = extractMlFeatureVector({
      price: 90200,
      targetPrice: 90000,
      yesIsAbove: true,
      minutesLeft: 9.5,
      yesAsk: 63,
      yesBid: 61,
      noAsk: 39,
      noBid: 37,
      spreadCents: 2,
      obiImbalance: 0.35,
      rsi: 64,
      ema5: 90180,
      ema15: 90050,
      vwap: 90090,
      atrPct: 0.12,
      bbPos: 74,
      chg3mPct: 0.18,
      chg15mPct: 0.42,
      macro60mScore: 45,
      nowMs: Date.UTC(2026, 10, 29, 15, 0, 0), // Sunday -> is_weekend = 1
    });
    const fBelow = extractMlFeatureVector({
      price: 90200,
      targetPrice: 90000,
      yesIsAbove: false,
      minutesLeft: 9.5,
      yesAsk: 39,
      yesBid: 37,
      noAsk: 63,
      noBid: 61,
      spreadCents: 2,
      obiImbalance: -0.35,
      rsi: 64,
      ema5: 90180,
      ema15: 90050,
      vwap: 90090,
      atrPct: 0.12,
      bbPos: 74,
      chg3mPct: 0.18,
      chg15mPct: 0.42,
      macro60mScore: 45,
      nowMs: Date.UTC(2026, 10, 25, 15, 0, 0), // Wednesday -> is_weekend = 0
    });

    assert.equal(fAbove.length, ML_FEATURE_NAMES.length);
    assert.ok(fAbove.every(Number.isFinite));
    assert.ok(fAbove[0] > 0, "strike_dist_atr positive when above strike & yesIsAbove=true");
    assert.ok(fBelow[0] < 0, "strike_dist_atr negative when above strike & yesIsAbove=false");
    assert.equal(fAbove[2], 0.62, "yes_mid_prob uses tight mid");
    assert.equal(fAbove[13], 1, "Sunday sets is_weekend=1");
    assert.equal(fBelow[13], 0, "Wednesday sets is_weekend=0");
  });

  it("buckets 15m capture windows into early, mid, or null", () => {
    assert.equal(resolveMlPhaseBucket(11.2), "early");
    assert.equal(resolveMlPhaseBucket(6.0), "mid");
    assert.equal(resolveMlPhaseBucket(14.5), null);
    assert.equal(resolveMlPhaseBucket(1.5), null);
  });

  it("trains walk-forward L2 Logistic model in 1 click and beats random on out-of-sample fold", () => {
    const tooSmall = trainLogisticLocalMlModel(buildSyntheticDataset(25));
    assert.equal(tooSmall.ok, false);

    const ds = buildSyntheticDataset(100);
    const trained = trainLogisticLocalMlModel(ds, { blendWeight: 0.25 });
    assert.equal(trained.ok, true, trained.error);
    assert.ok(trained.artifact);
    assert.ok(trained.summary);
    assert.equal(trained.artifact.kind, "logistic_v1");
    assert.equal(trained.artifact.train_samples, 75);
    assert.equal(trained.artifact.val_samples, 25);
    assert.ok(trained.artifact.val_accuracy >= 0.75, `Expected OOS accuracy >= 0.75, got ${trained.artifact.val_accuracy}`);
    assert.ok(trained.artifact.val_brier < 0.18, `Expected calibrated OOS Brier < 0.18, got ${trained.artifact.val_brier}`);
    assert.equal(trained.summary.maturity_warning, true, "< 200 rounds sets maturity warning");
    assert.equal(trained.summary.top_features.length, 5);

    const pBull = predictLocalMlProbYes(trained.artifact, ds.find((r) => r.outcome_yes === 1)!.features);
    const pBear = predictLocalMlProbYes(trained.artifact, ds.find((r) => r.outcome_yes === 0)!.features);
    assert.ok(pBull !== null && pBull > 0.65);
    assert.ok(pBear !== null && pBear < 0.35);
  });

  it("validates and evaluates gbdt_v1 trees while rejecting cyclic, polluted, or oversized JSON artifacts", () => {
    const validGbdt: LocalMlModelArtifact = {
      id: "colab_gbdt_test",
      version: "colab-lgb-240r",
      kind: "gbdt_v1",
      source: "colab",
      trained_at: new Date().toISOString(),
      feature_names: [...ML_FEATURE_NAMES],
      blend_weight: 0.22,
      train_samples: 180,
      val_samples: 60,
      val_brier: 0.165,
      baseline_brier: 0.198,
      val_accuracy: 0.78,
      val_logloss: 0.49,
      base_score: 0.0,
      learning_rate: 1.0,
      trees: [
        {
          nodes: [
            { f: 0, t: 0.0, l: 1, r: 2, v: 0 },
            { f: -1, t: 0, l: -1, r: -1, v: -1.1 },
            { f: -1, t: 0, l: -1, r: -1, v: 1.2 },
          ],
        },
      ],
    };

    const okRes = validateLocalMlModelArtifact(validGbdt);
    assert.equal(okRes.ok, true, okRes.error);
    const pPos = predictLocalMlProbYes(okRes.artifact!, [1.5, 8, 0.6, 2, 0.2, 0, 0, 0, 0.1, 0, 0, 0, 0, 0]);
    const pNeg = predictLocalMlProbYes(okRes.artifact!, [-1.5, 8, 0.4, 2, -0.2, 0, 0, 0, 0.1, 0, 0, 0, 0, 0]);
    assert.ok(pPos !== null && pPos > 0.7);
    assert.ok(pNeg !== null && pNeg < 0.3);

    // Reject cyclic / backward node pointer
    const cyclic = structuredClone(validGbdt);
    cyclic.trees![0].nodes[0].l = 0;
    assert.equal(validateLocalMlModelArtifact(cyclic).ok, false);

    // Reject prototype pollution key
    const polluted = JSON.parse('{"__proto__":{"polluted":true},"kind":"logistic_v1"}');
    assert.equal(validateLocalMlModelArtifact(polluted).ok, false);

    // Reject misaligned feature_names
    const misaligned = structuredClone(validGbdt);
    (misaligned.feature_names as string[])[0] = "evil_feature";
    assert.equal(validateLocalMlModelArtifact(misaligned).ok, false);

    // Reject oversized artifact
    assert.equal(validateLocalMlModelArtifact(JSON.stringify(validGbdt), 120).ok, false);
  });

  it("blends consensus only when opted-in and enforces +EV filter without ever blocking Endgame 1:30", () => {
    const offRes = blendLocalMlIntoConsensus({
      baseFairProbYes: 0.64,
      baseEnsemble: 0.64,
      mlProbYes: 0.30,
      mlEnabled: false,
      blendWeight: 0.25,
    });
    assert.equal(offRes.blendApplied, false);
    assert.equal(offRes.blendedFairProbYes, 0.64);

    const onRes = blendLocalMlIntoConsensus({
      baseFairProbYes: 0.64,
      baseEnsemble: 0.64,
      mlProbYes: 0.80,
      mlEnabled: true,
      blendWeight: 0.25,
    });
    assert.equal(onRes.blendApplied, true);
    assert.equal(onRes.blendedFairProbYes, 0.68);

    const blocked = evaluateLocalMlEvFilter({
      side: "yes",
      mlProbYes: 0.44,
      askCents: 55,
      feeCents: 1.7,
      mlEnabled: true,
      isEndgameHarvest: false,
    });
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.reason && blocked.reason.includes("Filtro ML Local"));

    // Endgame 1:30 must NEVER be blocked by ML filter
    const endgameSafe = evaluateLocalMlEvFilter({
      side: "yes",
      mlProbYes: 0.44,
      askCents: 91,
      feeCents: 0.5,
      mlEnabled: true,
      isEndgameHarvest: true,
    });
    assert.equal(endgameSafe.allowed, true);
  });

  it("exports formula-safe CSV and valid nbformat 4 Google Colab notebook", () => {
    const ds = buildSyntheticDataset(2);
    ds[0].bot_decision = "=CMD|'/C calc'!A0";
    const csv = formatMlDatasetCsv(ds);
    assert.ok(csv.includes("strike_dist_atr,minutes_left,yes_mid_prob"));
    assert.ok(csv.includes("'=CMD"), "CSV must neutralize spreadsheet formula injection");

    const nbRaw = buildColabNotebookJson();
    const nb = JSON.parse(nbRaw);
    assert.equal(nb.nbformat, 4);
    assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 4);
    assert.ok(nbRaw.includes("gbdt_v1") && nbRaw.includes("kalshi_local_ml_model.json"));
    assert.ok(!nbRaw.includes('"-q"') && !nbRaw.includes('"-1,"'), "Colab notebook must never quote flags or negative integers");
    assert.ok(nbRaw.includes("%pip install --quiet") && nbRaw.includes("LEAF_IDX = -1") && nbRaw.includes("labels=[0, 1]"));
  });
});

describe("Free Local ML Engine — HTTP RBAC & Multi-User Isolation", () => {
  let server: Server;
  let baseUrl = "";
  let adminCookie = "";
  let traderCookie = "";
  let traderId = 0;

  before(async () => {
    resetInMemoryDbForTest();
    initDb();
    const { adminUser, adminPass } = getAdminCredentials();
    const trader = createUser("trader-ml@example.com", "TraderPass123!", "user", "pro", 30);
    assert.ok(trader);
    traderId = trader.id;

    // Seed 60 deduplicated labeled 15m rounds into the ML dataset store
    const ds = buildSyntheticDataset(60);
    for (const r of ds) {
      const ins = recordMlDatasetSnapshot({
        ticker: r.ticker,
        series_ticker: r.series_ticker,
        phase_bucket: r.phase_bucket,
        close_time: r.close_time,
        target_price: r.target_price,
        yes_is_above: r.yes_is_above,
        spot_price: r.spot_price,
        features: r.features,
        model_probs: r.model_probs,
        bot_decision: r.bot_decision,
        captured_at: r.captured_at,
      });
      assert.equal(ins.inserted, true);
      // Verify deduplication for same (ticker, phase_bucket)
      const dup = recordMlDatasetSnapshot({
        ticker: r.ticker,
        series_ticker: r.series_ticker,
        phase_bucket: r.phase_bucket,
        close_time: r.close_time,
        target_price: r.target_price,
        yes_is_above: r.yes_is_above,
        spot_price: r.spot_price,
        features: r.features,
        model_probs: r.model_probs,
        bot_decision: r.bot_decision,
        captured_at: r.captured_at,
      });
      assert.equal(dup.inserted, false);
      resolveMlDatasetOutcome(r.ticker, r.outcome_yes!, "kalshi_settlement");
    }

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        assert.ok(addr && typeof addr !== "string");
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    adminCookie = await loginAs(baseUrl, adminUser, adminPass);
    traderCookie = await loginAs(baseUrl, "trader-ml@example.com", "TraderPass123!");
  });

  after(async () => {
    setGlobalMlModel(null);
    clearMlDataset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("enforces strict admin RBAC on train, upload, disable, csv, and colab endpoints", async () => {
    const rTrain = await fetch(`${baseUrl}/api/admin/ml/train`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ blend_weight: 0.2 }),
    });
    assert.equal(rTrain.status, 403);

    const rUpload = await fetch(`${baseUrl}/api/admin/ml/upload`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ model: {} }),
    });
    assert.equal(rUpload.status, 403);

    const rCsv = await fetch(`${baseUrl}/api/admin/ml/dataset.csv`, {
      headers: { Cookie: traderCookie, Accept: "application/json" },
    });
    assert.equal(rCsv.status, 403);

    const rNb = await fetch(`${baseUrl}/api/admin/ml/colab.ipynb`, {
      headers: { Cookie: traderCookie, Accept: "application/json" },
    });
    assert.equal(rNb.status, 403);
  });

  it("lets Admin train in 1 click, export CSV/Colab, upload GBDT, and isolates per-user ml_model_enabled", async () => {
    // 1. Admin trains global model in 1 click
    const rTrain = await fetch(`${baseUrl}/api/admin/ml/train`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ blend_weight: 0.25 }),
    });
    assert.equal(rTrain.status, 200);
    const jTrain = (await rTrain.json()) as any;
    assert.equal(jTrain.ok, true);
    assert.equal(jTrain.model.kind, "logistic_v1");
    assert.equal(jTrain.stats.labeled_snapshots, 60);
    assert.ok(getGlobalMlModel() !== null);

    // 2. Trader sees published summary and activates ML ONLY for their own bot
    const rStatusTrader = await fetch(`${baseUrl}/api/ml/status`, {
      headers: { Cookie: traderCookie },
    });
    assert.equal(rStatusTrader.status, 200);
    const jStatus = (await rStatusTrader.json()) as any;
    assert.equal(jStatus.is_admin, false);
    assert.equal(jStatus.user_enabled, false);
    assert.equal(jStatus.model.kind, "logistic_v1");

    const rToggle = await fetch(`${baseUrl}/api/ml/user-toggle`, {
      method: "POST",
      headers: { Cookie: traderCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: 1 }),
    });
    assert.equal(rToggle.status, 200);
    assert.equal(Number(getConfig(traderId).ml_model_enabled), 1);
    assert.equal(Number(getConfig(1).ml_model_enabled ?? 0), 0, "Admin's bot config must remain isolated");

    // 3. Admin downloads CSV & Colab notebook
    const rCsv = await fetch(`${baseUrl}/api/admin/ml/dataset.csv`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(rCsv.status, 200);
    const csvText = await rCsv.text();
    assert.ok(csvText.split("\n").length >= 61);

    const rNb = await fetch(`${baseUrl}/api/admin/ml/colab.ipynb`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(rNb.status, 200);
    const nbParsed = JSON.parse(await rNb.text());
    assert.equal(nbParsed.nbformat, 4);

    // 4. Admin disables model while preserving dataset
    const rDisable = await fetch(`${baseUrl}/api/admin/ml/disable`, {
      method: "POST",
      headers: { Cookie: adminCookie },
    });
    assert.equal(rDisable.status, 200);
    assert.equal(getGlobalMlModel(), null);
    assert.equal(getMlDatasetRecords().length, 60);
    assert.equal(getMlDatasetStats().labeled_snapshots, 60);
  });
});
