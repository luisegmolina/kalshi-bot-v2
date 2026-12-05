import express, { type Request, type Router } from "express";
import {
  clearMlDataset,
  getConfig,
  getMlDatasetQualityReport,
  getMlDatasetRecordsReadonly,
  getMlDatasetStats,
  getPublicMlModelSummary,
  logEvent,
  mergeHistoricalMlRecords,
  pruneLegacyInvalidMlRecords,
  recordAudit,
  saveConfig,
  setGlobalMlModel,
  type BotConfig,
  type User,
} from "../database.js";
import {
  ML_DATASET_CSV_HEADERS,
  buildColabNotebookJson,
  formatMlDatasetCsvRow,
  trainLogisticLocalMlModel,
  validateLocalMlModelArtifact,
} from "../localMlModel.js";
import {
  buildRealHistoricalMlRecords,
  trainAllPhaseGbdtLocalMlModel,
} from "../mlHistoricalBootstrap.js";
import { runMlOutcomeBackfillForClient, runMlRoundStartRepair } from "../mlBackfill.js";
import { VALID_15M_SERIES_SET } from "../kalshiSeries.js";
import { botManager } from "../botEngine.js";

export interface MlRoutesDeps {
  getCurrentUser: (req: Request) => User;
  requireAdmin: (req: Request) => User;
  clientIp: (req: Request) => string;
  hasApiKeys: (cfg: BotConfig) => boolean;
}

export function createMlRouter(deps: MlRoutesDeps): Router {
  const router = express.Router();
  const { getCurrentUser, requireAdmin, clientIp, hasApiKeys } = deps;
  let activeMlAdminJob: string | null = null;

  router.get("/api/ml/status", (req, res) => {
    const user = getCurrentUser(req);
    const cfg = getConfig(user.id);
    res.json({
      ok: true,
      is_admin: user.role === "admin",
      user_enabled: Number(cfg.ml_model_enabled ?? 0) === 1,
      stats: getMlDatasetStats(),
      model: getPublicMlModelSummary(),
    });
  });

  router.post("/api/ml/user-toggle", (req, res) => {
    const user = getCurrentUser(req);
    const current = getConfig(user.id);
    const rawEnabled = req.body?.enabled;
    const nextVal =
      rawEnabled !== undefined
        ? rawEnabled === true ||
          rawEnabled === 1 ||
          String(rawEnabled).trim() === "1" ||
          String(rawEnabled).trim().toLowerCase() === "true"
          ? 1
          : 0
        : Number(current.ml_model_enabled ?? 0) === 1
        ? 0
        : 1;
    saveConfig({ ml_model_enabled: nextVal }, user.id);
    recordAudit(
      user.id,
      user.email,
      "ML_USER_TOGGLE",
      `user#${user.id}`,
      `6to modelo ML local ${nextVal === 1 ? "ACTIVADO" : "DESACTIVADO"}`,
      clientIp(req)
    );
    logEvent(
      "INFO",
      `6.º Modelo ML Local ${nextVal === 1 ? "activado en tu consenso y filtro +EV" : "desactivado para tu bot"}.`,
      user.id
    );
    res.json({
      ok: true,
      user_enabled: nextVal === 1,
      model: getPublicMlModelSummary(),
      stats: getMlDatasetStats(),
    });
  });

  router.post("/api/admin/ml/train", (req, res) => {
    const admin = requireAdmin(req);
    if (activeMlAdminJob) {
      res.status(409).json({
        ok: false,
        error: `Ya hay una tarea ML ejecutándose (${activeMlAdminJob}). Espera unos segundos e intenta de nuevo.`,
      });
      return;
    }
    activeMlAdminJob = "train";
    try {
      const rawWeight = req.body?.blend_weight;
      const blendWeight =
        rawWeight !== undefined && Number.isFinite(Number(rawWeight))
          ? Math.max(0.05, Math.min(0.5, Number(rawWeight)))
          : 0.18;
      const records = getMlDatasetRecordsReadonly();

      // Prefer All-Phase Residual GBDT when >= 120 multi-phase executable snapshots exist and strictly beat the Kalshi book OOS
      if (req.body?.mode !== "late_logistic") {
        const gbdt = trainAllPhaseGbdtLocalMlModel(records, {
          blendWeight,
          maxDepth: 2,
          regLambda: 60,
          learningRate: 0.035,
          maxTrees: 80,
        });
        if (gbdt.ok && gbdt.artifact && gbdt.beats_book_oos) {
          const summary = setGlobalMlModel(gbdt.artifact);
          recordAudit(
            admin.id,
            admin.email,
            "ADMIN_ML_TRAIN",
            gbdt.artifact.version,
            `gbdt all-phase train=${gbdt.artifact.train_samples} val=${gbdt.artifact.val_samples} brier=${gbdt.artifact.val_brier} base=${gbdt.artifact.baseline_brier}`,
            clientIp(req)
          );
          logEvent(
            "INFO",
            `Modelo ML GBDT multi-fase entrenado (1 Clic): ${gbdt.artifact.version} | Brier OOS ${gbdt.artifact.val_brier.toFixed(5)} vs Libro ${gbdt.artifact.baseline_brier.toFixed(5)} | Acc ${(gbdt.artifact.val_accuracy * 100).toFixed(1)}%.`,
            admin.id
          );
          res.json({
            ok: true,
            model: summary,
            stats: getMlDatasetStats(),
            validation_split: gbdt.validation_split,
            phase_metrics: gbdt.phase_metrics,
            quality: getMlDatasetQualityReport(),
          });
          return;
        }
      }

      const trained = trainLogisticLocalMlModel(records, { blendWeight });
      if (!trained.ok || !trained.artifact) {
        res.status(400).json({
          ok: false,
          error: trained.error || "No se pudo entrenar el modelo ML local.",
          stats: getMlDatasetStats(),
          quality: getMlDatasetQualityReport(),
        });
        return;
      }
      const summary = setGlobalMlModel(trained.artifact);
      recordAudit(
        admin.id,
        admin.email,
        "ADMIN_ML_TRAIN",
        trained.artifact.version,
        `train=${trained.artifact.train_samples} val=${trained.artifact.val_samples} brier=${trained.artifact.val_brier} base=${trained.artifact.baseline_brier}`,
        clientIp(req)
      );
      logEvent(
        "INFO",
        `Modelo ML local entrenado (1 Clic): ${trained.artifact.version} | Brier OOS ${trained.artifact.val_brier.toFixed(4)} vs Libro ${trained.artifact.baseline_brier.toFixed(4)} | Acc ${(trained.artifact.val_accuracy * 100).toFixed(1)}%.`,
        admin.id
      );
      res.json({
        ok: true,
        model: summary,
        stats: getMlDatasetStats(),
        validation_split: trained.validation_split,
        quality: getMlDatasetQualityReport(),
      });
    } finally {
      activeMlAdminJob = null;
    }
  });

  router.post("/api/admin/ml/bootstrap-historical", async (req, res) => {
    const admin = requireAdmin(req);
    if (activeMlAdminJob) {
      res.status(409).json({
        ok: false,
        error: `Ya hay una tarea ML ejecutándose (${activeMlAdminJob}). Espera a que finalice antes de lanzar otra descarga histórica.`,
      });
      return;
    }
    const days = Math.max(3, Math.min(10, Math.trunc(Number(req.body?.days ?? 10) || 10)));
    const maxRoundsPerSeries = Math.max(
      120,
      Math.min(900, Math.trunc(Number(req.body?.max_rounds_per_series ?? days * 90) || 900))
    );
    const cleanedSeries: string[] = Array.isArray(req.body?.series_tickers)
      ? Array.from(
          new Set(
            (req.body.series_tickers as unknown[])
              .map((s): string => String(s || "").trim().toUpperCase())
              .filter((s) => VALID_15M_SERIES_SET.has(s))
          )
        ).slice(0, 8)
      : [];
    const seriesTickers = cleanedSeries.length > 0 ? cleanedSeries : ["KXBTC15M", "KXETH15M"];
    const blendWeight = Math.max(0.05, Math.min(0.5, Number(req.body?.blend_weight ?? 0.18) || 0.18));

    activeMlAdminJob = "bootstrap-historical";
    try {
      const fetched = await buildRealHistoricalMlRecords({
        seriesTickers,
        days,
        maxRoundsPerSeries,
      });
      if (fetched.records.length < 120) {
        res.status(400).json({
          ok: false,
          error: `Datos históricos insuficientes descargados (${fetched.records.length} snapshots). Reintenta en unos segundos.`,
        });
        return;
      }

      const mergeStats = mergeHistoricalMlRecords(fetched.records, { prioritizeIncoming: true });
      // Train strictly on the clean, verified downloaded historical BTC/ETH dataset (never polluted or evicted by legacy live rows)
      const trainingRecords = fetched.records;
      const candidates = [
        trainAllPhaseGbdtLocalMlModel(trainingRecords, {
          blendWeight,
          maxDepth: 2,
          regLambda: 60,
          learningRate: 0.035,
          maxTrees: 80,
          version: `gbdt-btc-eth-${days}d-v3`,
        }),
        trainAllPhaseGbdtLocalMlModel(trainingRecords, {
          blendWeight,
          maxDepth: 2,
          regLambda: 100,
          learningRate: 0.03,
          maxTrees: 50,
          version: `gbdt-btc-eth-${days}d-v3`,
        }),
        trainAllPhaseGbdtLocalMlModel(trainingRecords, {
          blendWeight,
          maxDepth: 2,
          regLambda: 35,
          learningRate: 0.04,
          maxTrees: 60,
          version: `gbdt-btc-eth-${days}d-v3`,
        }),
        trainAllPhaseGbdtLocalMlModel(trainingRecords, {
          blendWeight,
          maxDepth: 2,
          regLambda: 80,
          learningRate: 0.025,
          maxTrees: 60,
          forceUnitCalibration: true,
          version: `gbdt-btc-eth-${days}d-unit-v3`,
        }),
        trainAllPhaseGbdtLocalMlModel(trainingRecords, {
          blendWeight,
          maxDepth: 2,
          regLambda: 60,
          learningRate: 0.035,
          maxTrees: 0,
          version: `gbdt-btc-eth-${days}d-cal-v3`,
        }),
      ].filter((r) => r.ok && r.artifact);

      candidates.sort((a, b) => (a.artifact!.val_brier ?? 1) - (b.artifact!.val_brier ?? 1));
      const best = candidates[0];
      if (!best || !best.artifact) {
        res.status(400).json({
          ok: false,
          error: "No se pudo completar el entrenamiento GBDT multi-fase con los datos descargados.",
          fetched: {
            rounds_with_books: fetched.rounds_with_books,
            records: fetched.records.length,
            merged: mergeStats,
          },
        });
        return;
      }

      if (!best.beats_book_oos && req.body?.force !== true) {
        res.status(400).json({
          ok: false,
          error: `El modelo candidato (Brier OOS ${best.artifact.val_brier.toFixed(5)}) no superó al libro de Kalshi (${best.artifact.baseline_brier.toFixed(5)}). No se publicó para proteger el consenso.`,
          phase_metrics: best.phase_metrics,
          stats: getMlDatasetStats(),
        });
        return;
      }

      const summary = setGlobalMlModel(best.artifact);
      recordAudit(
        admin.id,
        admin.email,
        "ADMIN_ML_BOOTSTRAP_HISTORICAL",
        best.artifact.version,
        `days=${days} rounds=${fetched.rounds_with_books} merged=${mergeStats.inserted} brier=${best.artifact.val_brier} base=${best.artifact.baseline_brier}`,
        clientIp(req)
      );
      logEvent(
        "INFO",
        `📦 Dataset histórico (${days}D BTC/ETH: ${fetched.rounds_with_books} rondas / +${mergeStats.inserted} snapshots) descargado y GBDT multi-fase publicado: Brier OOS ${best.artifact.val_brier.toFixed(5)} vs Libro ${best.artifact.baseline_brier.toFixed(5)} (${summary?.brier_skill_pct ?? 0}% skill).`,
        admin.id
      );

      res.json({
        ok: true,
        model: summary,
        stats: getMlDatasetStats(),
        fetched: {
          days,
          rounds_fetched: fetched.rounds_fetched,
          rounds_with_books: fetched.rounds_with_books,
          records_downloaded: fetched.records.length,
          merged_inserted: mergeStats.inserted,
          series_counts: fetched.series_counts,
          phase_counts: fetched.phase_counts,
          date_range: fetched.date_range,
        },
        phase_metrics: best.phase_metrics,
        validation_split: best.validation_split,
      });
    } catch (err: any) {
      res.status(500).json({
        ok: false,
        error: `Error descargando datos históricos ML: ${String(err?.message || err)}`,
      });
    } finally {
      activeMlAdminJob = null;
    }
  });

  router.post("/api/admin/ml/upload", (req, res) => {
    const admin = requireAdmin(req);
    const candidate =
      req.body && typeof req.body === "object" && "model" in req.body
        ? (req.body as Record<string, unknown>).model
        : req.body;
    const validated = validateLocalMlModelArtifact(candidate);
    if (!validated.ok || !validated.artifact) {
      res.status(400).json({
        ok: false,
        error: validated.error || "Archivo de modelo ML inválido.",
      });
      return;
    }
    const summary = setGlobalMlModel(validated.artifact);
    recordAudit(
      admin.id,
      admin.email,
      "ADMIN_ML_UPLOAD",
      validated.artifact.version,
      `kind=${validated.artifact.kind} source=${validated.artifact.source} brier=${validated.artifact.val_brier}`,
      clientIp(req)
    );
    logEvent(
      "INFO",
      `Modelo ML global importado: ${validated.artifact.version} (${validated.artifact.kind} · ${validated.artifact.source}) | Brier OOS ${validated.artifact.val_brier.toFixed(4)}.`,
      admin.id
    );
    res.json({
      ok: true,
      model: summary,
      stats: getMlDatasetStats(),
    });
  });

  router.post("/api/admin/ml/disable", (req, res) => {
    const admin = requireAdmin(req);
    setGlobalMlModel(null);
    recordAudit(
      admin.id,
      admin.email,
      "ADMIN_ML_DISABLE",
      "global_ml_model",
      "Modelo global desactivado (dataset conservado)",
      clientIp(req)
    );
    logEvent("INFO", "Modelo ML global desactivado por el administrador (dataset 15m conservado).", admin.id);
    res.json({
      ok: true,
      model: null,
      stats: getMlDatasetStats(),
    });
  });

  router.post("/api/admin/ml/dataset/clear", (req, res) => {
    const admin = requireAdmin(req);
    const removed = clearMlDataset();
    recordAudit(
      admin.id,
      admin.email,
      "ADMIN_ML_DATASET_CLEAR",
      "ml_dataset",
      `${removed} snapshots eliminados`,
      clientIp(req)
    );
    res.json({
      ok: true,
      removed,
      stats: getMlDatasetStats(),
    });
  });

  router.get("/api/admin/ml/dataset.csv", (req, res) => {
    requireAdmin(req);
    const quality = getMlDatasetQualityReport();
    if (!quality.checks.pass) {
      res.status(422).json({
        ok: false,
        error: "La exportación ML no superó los controles de calidad; recopila snapshots late y cotizaciones ejecutables.",
        quality,
      });
      return;
    }
    const records = getMlDatasetRecordsReadonly();
    res.status(200);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="kalshi_ml_dataset.csv"');
    res.write(`${ML_DATASET_CSV_HEADERS.join(",")}\n`);
    let chunk = "";
    let inChunk = 0;
    for (let i = 0; i < records.length; i++) {
      chunk += `${formatMlDatasetCsvRow(records[i])}\n`;
      inChunk++;
      if (inChunk >= 250) {
        res.write(chunk);
        chunk = "";
        inChunk = 0;
      }
    }
    if (chunk.length > 0) {
      res.write(chunk);
    }
    res.end();
  });

  router.get("/api/admin/ml/dataset/quality", (req, res) => {
    requireAdmin(req);
    const quality = getMlDatasetQualityReport();
    res.status(200).json({ ok: quality.checks.pass, pass: quality.checks.pass, quality });
  });

  router.post("/api/admin/ml/dataset/backfill", async (req, res) => {
    const admin = requireAdmin(req);
    if (activeMlAdminJob) {
      res.status(409).json({
        ok: false,
        error: `Ya hay una tarea ML ejecutándose (${activeMlAdminJob}). Espera unos segundos e intenta de nuevo.`,
      });
      return;
    }
    const cfg = getConfig(admin.id);
    if (!hasApiKeys(cfg)) {
      res.status(400).json({ ok: false, error: "Configura primero tus claves API de Kalshi en Ajustes." });
      return;
    }
    activeMlAdminJob = "backfill";
    try {
      const prunedLegacy = pruneLegacyInvalidMlRecords();
      const client = botManager.getBot(admin.id).getClient(cfg);
      const outcomes = await runMlOutcomeBackfillForClient(client);
      const roundStarts = runMlRoundStartRepair();
      const quality = getMlDatasetQualityReport();
      recordAudit(
        admin.id,
        admin.email,
        "ADMIN_ML_DATASET_BACKFILL",
        "ml_dataset",
        `Backfill ML: ${outcomes.resolved} resueltos, ${roundStarts.repaired} round_start reparados, ${prunedLegacy} obsoletos limpiados`,
        clientIp(req)
      );
      res.json({ ok: true, outcomes, roundStarts, pruned_legacy: prunedLegacy, quality });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: String(err?.message || err) });
    } finally {
      activeMlAdminJob = null;
    }
  });

  router.get("/api/admin/ml/colab.ipynb", (req, res) => {
    requireAdmin(req);
    const ipynb = buildColabNotebookJson();
    res.setHeader("Content-Type", "application/x-ipynb+json; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="kalshi_ml_colab.ipynb"');
    res.status(200).send(ipynb);
  });

  return router;
}
