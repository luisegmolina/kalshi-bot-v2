import express, { type Request, type Router } from "express";
import {
  clearTelemetryEvents,
  getAllTelemetryEvents,
  getTelemetryStats,
  getUserById,
  queryTelemetryEvents,
  recordAudit,
  recordTelemetryEvent,
  type User,
} from "../database.js";
import { parseStrictInt } from "../configValidation.js";
import { buildTelemetryAiFeedbackMarkdown } from "../telemetryRecorder.js";

export interface TelemetryRoutesDeps {
  verifySession: (cookieVal?: string) => number | null;
  requireAdmin: (req: Request) => User;
  clientIp: (req: Request) => string;
  getAppVersion: () => string;
  buildUserTelemetryContextSnapshot: (userId: number | null) => Record<string, any> | null;
  buildAdminLiveSystemSnapshot: (focusUserId?: number) => Record<string, any>;
  clientTelemetryRateMap: Map<number, { windowStart: number; count: number }>;
  setBoundedServerMap: <K, V>(map: Map<K, V>, key: K, val: V, maxEntries: number) => void;
}

export function createTelemetryRouter(deps: TelemetryRoutesDeps): Router {
  const router = express.Router();
  const {
    verifySession,
    requireAdmin,
    clientIp,
    getAppVersion,
    buildUserTelemetryContextSnapshot,
    buildAdminLiveSystemSnapshot,
    clientTelemetryRateMap,
    setBoundedServerMap,
  } = deps;

  router.post("/api/telemetry/client", (req, res) => {
    const uid = verifySession(req.cookies?.kalshi_session);
    const user = uid ? getUserById(uid) : null;
    if (!user || !Number(user.is_active || 0)) {
      res.status(401).json({ ok: false });
      return;
    }
    const nowMs = Date.now();
    const bucket = clientTelemetryRateMap.get(user.id);
    if (!bucket || nowMs - bucket.windowStart > 10_000) {
      setBoundedServerMap(clientTelemetryRateMap, user.id, { windowStart: nowMs, count: 1 }, 200);
    } else {
      bucket.count++;
      if (bucket.count > 45) {
        res.json({ ok: true, throttled: true });
        return;
      }
    }

    const body = req.body || {};
    const rawEvents = Array.isArray(body.events) ? body.events.slice(0, 15) : [body];
    let recorded = 0;
    const ctxSnap = buildUserTelemetryContextSnapshot(user.id);

    for (const item of rawEvents) {
      if (!item || typeof item !== "object") continue;
      const lvlRaw = String(item.level || "ACTION").toUpperCase();
      const level = lvlRaw === "ERROR" || lvlRaw === "WARN" || lvlRaw === "INFO" ? lvlRaw : "ACTION";
      const ok = item.ok !== undefined ? Boolean(item.ok) : level !== "ERROR";
      const action = String(item.action || "UI_EVENT").slice(0, 120);
      const summary = String(item.summary || action).slice(0, 500);
      recordTelemetryEvent({
        source: "web_ui",
        level: level as any,
        user_id: user.id,
        user_email: user.email,
        action,
        target: String(item.target || ""),
        ok,
        status_code: item.status_code !== undefined ? Number(item.status_code) : null,
        latency_ms: item.latency_ms !== undefined ? Number(item.latency_ms) : null,
        summary,
        input: item.ui_state || item.input || undefined,
        result: item.result || undefined,
        error_raw: item.error_raw ? String(item.error_raw) : null,
        context: ctxSnap,
      });
      recorded++;
    }
    res.json({ ok: true, recorded });
  });

  router.get("/api/admin/telemetry", (req, res) => {
    const admin = requireAdmin(req);
    const limParsed = parseStrictInt(req.query.limit ?? 150, { min: 1, max: 1200 });
    const uidParsed = req.query.user_id ? parseStrictInt(req.query.user_id, { min: 1, max: 1_000_000_000 }) : null;
    const events = queryTelemetryEvents({
      limit: limParsed.ok ? limParsed.value : 150,
      level: String(req.query.level || "ALL"),
      source: String(req.query.source || "all"),
      user_id: uidParsed && uidParsed.ok ? uidParsed.value : null,
      q: String(req.query.q || ""),
    });
    res.json({
      ok: true,
      stats: getTelemetryStats(),
      system: buildAdminLiveSystemSnapshot(admin.id),
      events,
    });
  });

  router.get("/api/admin/telemetry/ai-bundle", (req, res) => {
    const admin = requireAdmin(req);
    const rawMode = String(req.query.mode || "latest_error").toLowerCase();
    const focusMode =
      rawMode === "full_panorama" ? "full_panorama" : rawMode === "single_event" ? "single_event" : "latest_error";
    const parsedFocal =
      req.query.event_id !== undefined && String(req.query.event_id).trim() !== ""
        ? parseStrictInt(req.query.event_id, { label: "event_id", min: 1, max: 1_000_000_000 })
        : null;
    const focalId = parsedFocal && parsedFocal.ok ? parsedFocal.value : null;
    const report = buildTelemetryAiFeedbackMarkdown({
      appVersion: getAppVersion(),
      focusMode,
      focalEventId: focalId,
      allRecords: getAllTelemetryEvents(),
      liveSystemSnapshot: buildAdminLiveSystemSnapshot(admin.id),
      maxTimelineEvents: focusMode === "full_panorama" ? 90 : 45,
    });
    res.json({
      ok: true,
      focus_mode: focusMode,
      focal_event_id: report.focalEvent?.id ?? null,
      included_count: report.includedCount,
      errors_count: report.errorsCount,
      markdown: report.markdown,
    });
  });

  router.get("/admin/telemetry/export.json", (req, res) => {
    const admin = requireAdmin(req);
    const payload = {
      exported_at: new Date().toISOString(),
      app_version: getAppVersion(),
      system: buildAdminLiveSystemSnapshot(admin.id),
      stats: getTelemetryStats(),
      events: queryTelemetryEvents({ limit: 1200 }),
    };
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="kalshi_forensic_telemetry.json"');
    res.status(200).send(JSON.stringify(payload, null, 2));
  });

  router.post("/api/admin/telemetry/clear", (req, res) => {
    const admin = requireAdmin(req);
    const removed = clearTelemetryEvents();
    recordAudit(admin.id, admin.email, "ADMIN_CLEAR_TELEMETRY", "telemetry", `${removed} eventos limpiados`, clientIp(req));
    res.json({ ok: true, removed });
  });

  return router;
}
