import express, { type Request, type Router } from "express";
import {
  disableUserTotp,
  enableUserTotp,
  getConfig,
  getUserTotpState,
  logEvent,
  recordAudit,
  setPendingUserTotpSecret,
  verifyPasswordAsync,
  type User,
} from "../database.js";
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from "../totp.js";

export interface SecurityRoutesDeps {
  getCurrentUser: (req: Request) => User;
  clientIp: (req: Request) => string;
}

export function createSecurityRouter(deps: SecurityRoutesDeps): Router {
  const router = express.Router();
  const { getCurrentUser, clientIp } = deps;

  router.get("/api/security/2fa/status", (req, res) => {
    const user = getCurrentUser(req);
    res.json({ ok: true, enabled: getUserTotpState(user.id).enabled });
  });

  router.post("/api/security/2fa/setup", (req, res) => {
    const user = getCurrentUser(req);
    const secret = generateTotpSecret();
    setPendingUserTotpSecret(user.id, secret);
    const otpauth_uri = buildOtpAuthUri(user.email, secret, "KalshiQuantPro");
    res.json({ ok: true, secret, otpauth_uri });
  });

  router.post("/api/security/2fa/enable", (req, res) => {
    const user = getCurrentUser(req);
    const code = String(req.body?.code || "").trim();
    const state = getUserTotpState(user.id);
    if (!state.pendingSecret) {
      res.status(400).json({ ok: false, error: "Primero pulsa 'Generar Clave 2FA' para iniciar la configuración." });
      return;
    }
    if (!verifyTotpCode(state.pendingSecret, code)) {
      res.status(400).json({ ok: false, error: "Código de 6 dígitos inválido. Verifica la hora de tu teléfono e intenta de nuevo." });
      return;
    }
    enableUserTotp(user.id, state.pendingSecret);
    recordAudit(user.id, user.email, "2FA_ENABLED", "", "TOTP 6 dígitos activado", clientIp(req));
    logEvent("INFO", "Seguridad 2FA (Authenticator) ACTIVADA en tu cuenta.", user.id);
    res.json({ ok: true, enabled: true });
  });

  router.post("/api/security/2fa/disable", async (req, res) => {
    const user = getCurrentUser(req);
    if (user.role === "admin" && getConfig(user.id).mode === "live") {
      res.status(403).json({
        ok: false,
        error: "No puedes desactivar 2FA de administrador mientras el entorno LIVE esté activo. Cambia primero a DEMO.",
      });
      return;
    }
    const code = String(req.body?.code || "").trim();
    const password = String(req.body?.password || "");
    const state = getUserTotpState(user.id);
    const validCode = state.secret && verifyTotpCode(state.secret, code);
    const validPw = password ? await verifyPasswordAsync(password, user.password_hash) : false;
    if (!validCode && !validPw) {
      res.status(400).json({ ok: false, error: "Ingresa tu código 2FA actual o tu contraseña de acceso para desactivar 2FA." });
      return;
    }
    disableUserTotp(user.id);
    recordAudit(user.id, user.email, "2FA_DISABLED", "", "", clientIp(req));
    logEvent("WARN", "Seguridad 2FA desactivada manualmente.", user.id);
    res.json({ ok: true, enabled: false });
  });

  return router;
}
