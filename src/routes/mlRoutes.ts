import express, { type Request, type Router } from "express";
import {
  clearMlDataset,
  getConfig,
  getMlDatasetQualityReport,
  getMlDatasetRecordsReadonly,
  getMlDatasetStats,
  getPublicMlModelSummary,
  logEvent,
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
import { runMlOutcomeBackfillForClient, runMlRoundStartRepair } from "../mlBackfill.js";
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
    const rawWeight = req.body?.blend_weight;
    const blendWeight =
      rawWeight !== undefined && Number.isFinite(Number(rawWeight))
        ? Math.max(0.05, Math.min(0.5, Number(rawWeight)))
        : 0.2;
    const records = getMlDatasetRecordsReadonly();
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
    res.status(quality.checks.pass ? 200 : 422).json({ ok: quality.checks.pass, quality });
  });

  router.post("/api/admin/ml/dataset/backfill", async (req, res) => {
    const admin = requireAdmin(req);
    const cfg = getConfig(admin.id);
    if (!hasApiKeys(cfg)) {
      res.status(400).json({ ok: false, error: "Configura primero tus claves API de Kalshi en Ajustes." });
      return;
    }
    try {
      const client = botManager.getBot(admin.id).getClient(cfg);
      const outcomes = await runMlOutcomeBackfillForClient(client);
      const roundStarts = runMlRoundStartRepair();
      const quality = getMlDatasetQualityReport();
      recordAudit(
        admin.id,
        admin.email,
        "ADMIN_ML_DATASET_BACKFILL",
        "ml_dataset",
        `Backfill ML: ${outcomes.resolved} resueltos, ${roundStarts.repaired} round_start reparados`,
        clientIp(req)
      );
      res.json({ ok: true, outcomes, roundStarts, quality });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: String(err?.message || err) });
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
