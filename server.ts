import crypto from "crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import cookieParser from "cookie-parser";
import fs from "fs";
import nunjucks from "nunjucks";
import path from "path";
import {
  authenticateUser,
  clearLogs,
  clearTrades,
  createUser,
  deletePosition,
  deletePushSubscription,
  deleteUserCompletely,
  extendUserSubscription,
  flushDbToDisk,
  getAdminCredentials,
  getAllTradesForCsv,
  getAnalyticsSummary,
  getAuditLogs,
  getConfig,
  getOpenPositions,
  getRecentLogs,
  getRecentTrades,
  getTodaySpend,
  getUserById,
  initDb,
  isSubscriptionActive,
  listUsers,
  logEvent,
  recordAudit,
  recordTrade,
  resetUserPassword,
  saveConfig,
  savePosition,
  savePushSubscription,
  setUserActive,
  subscriptionDaysLeft,
  type BotConfig,
  type User,
} from "./src/database.js";
import { botManager, calcNetClosePnlUsd, centsFromMarket, parseFillPriceCents } from "./src/botEngine.js";
import { KalshiClient } from "./src/kalshiClient.js";
import { runPresetsBacktest } from "./src/backtester.js";
import { VALID_PROB_MODELS, computeAllProbModels, type ProbModelKey } from "./src/probModels.js";
import { runGeminiMarketPrediction, type AiMarketContext } from "./src/aiTrader.js";
import {
  assetFromSeries,
  atrPctCalc,
  bollingerCalc,
  computeKellyContracts,
  ema,
  emaSeries,
  fetchCandles1m,
  fetchCompositeUsdSpot,
  kalshiTakerFeeCents,
  preRoundContext,
  rsiCalc,
  rsiSeries,
  vwapAndVolume,
  vwapSeries,
} from "./src/marketAnalyzer.js";
import { extractTargetPrice, marketYesIsAbove } from "./src/botEngine.js";

function getAppVersion(): string {
  try {
    return fs.readFileSync(path.join(process.cwd(), "version.txt"), "utf8").trim() || "3.0-SaaS";
  } catch {
    return "3.0-SaaS";
  }
}

const { adminUser, isGeneratedFallback } = getAdminCredentials();
const ENV_SECRET = (process.env.SECRET_KEY || "").trim();
const SECRET_KEY = Buffer.from(ENV_SECRET || crypto.randomBytes(32).toString("hex"), "utf8");
const FREE_TRIAL_DAYS = Number(process.env.FREE_TRIAL_DAYS ?? "7") || 0;

initDb();

if (isGeneratedFallback) {
  console.warn(`[Kalshi Quant Pro] ADMIN_PASS not set; initialized default admin user "${adminUser}" for preview.`);
} else {
  console.log(`[Kalshi Quant Pro] Admin user "${adminUser}" synced from environment variables.`);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.urlencoded({ extended: true, limit: "256kb" }));
app.use(express.json({ limit: "256kb" }));
app.use(cookieParser());

// Security headers (iframe-safe for preview embedding) & same-origin check on mutating routes
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  if (req.method === "POST" && req.headers.origin) {
    try {
      const originHost = new URL(String(req.headers.origin)).host.toLowerCase().replace(/:(80|443)$/, "");
      const candidateHosts = [
        String(req.headers["x-forwarded-host"] || ""),
        String(req.headers.host || ""),
      ]
        .flatMap((h) => h.split(","))
        .map((h) => h.trim().toLowerCase().replace(/:(80|443)$/, ""))
        .filter(Boolean);
      if (candidateHosts.length > 0 && !candidateHosts.includes(originHost)) {
        if (req.path.startsWith("/api/")) {
          res.status(403).json({ ok: false, error: "Origen no autorizado." });
        } else {
          res.status(403).send("Origen no autorizado.");
        }
        return;
      }
    } catch {
      res.status(403).json({ ok: false, error: "Cabecera Origin inválida." });
      return;
    }
  }
  next();
});

app.get("/healthz", (_req, res) => {
  res.status(200).json({
    ok: true,
    status: "healthy",
    version: getAppVersion(),
    uptime_sec: Math.round(process.uptime()),
    active_bots: botManager.runningIds().size,
    ts: new Date().toISOString(),
  });
});

app.get("/vendor/d3.min.js", (_req, res) => {
  const d3Path = path.join(process.cwd(), "node_modules", "d3", "dist", "d3.min.js");
  if (!fs.existsSync(d3Path)) {
    res.status(404).send("d3 bundle not found");
    return;
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(d3Path);
});

app.get("/vendor/lightweight-charts.js", (_req, res) => {
  const lwcPath = path.join(
    process.cwd(),
    "node_modules",
    "lightweight-charts",
    "dist",
    "lightweight-charts.standalone.production.js"
  );
  if (!fs.existsSync(lwcPath)) {
    res.status(404).send("lightweight-charts bundle not found");
    return;
  }
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.sendFile(lwcPath);
});

// Configure Nunjucks for templates/index.html
const env = nunjucks.configure(path.join(process.cwd(), "templates"), {
  autoescape: true,
  express: app,
  noCache: process.env.NODE_ENV !== "production",
});

env.addFilter("format", (fmt: string, val: any) => {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return String(val ?? "");
  if (fmt === "%.2f") return num.toFixed(2);
  if (fmt === "%.0f") return num.toFixed(0);
  if (fmt === "%.1f") return num.toFixed(1);
  if (fmt === "%+.1f") return (num >= 0 ? "+" : "") + num.toFixed(1);
  if (fmt === "%.4g") return Number(num.toPrecision(4)).toString();
  return String(num);
});

env.addFilter("float", (val: any) => {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
});

env.addFilter("urlencode", (val: any) => encodeURIComponent(String(val ?? "")));

function escHtml(s: any): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isHttps(req: Request): boolean {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return req.secure || proto === "https";
}

function setSessionCookie(req: Request, res: Response, userId: number): void {
  const https = isHttps(req);
  res.cookie("kalshi_session", signSession(userId), {
    httpOnly: true,
    secure: https,
    sameSite: https ? "none" : "lax",
    partitioned: https,
    maxAge: 14 * 24 * 60 * 60 * 1000,
  } as any);
}

function clientIp(req: Request): string {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  if (xff) return xff;
  return req.ip || req.socket?.remoteAddress || "";
}

function hasApiKeys(cfg: BotConfig): boolean {
  return Boolean((cfg.api_key_id || "").trim() && (cfg.private_key_pem || "").trim());
}

function signSession(userId: number): string {
  const uidStr = String(Math.trunc(userId));
  const exp = String(Math.trunc(Date.now() / 1000) + 60 * 60 * 24 * 14);
  const u = getUserById(userId);
  const pwTag = String(u?.password_hash || "").slice(-12);
  const payload = `${uidStr}.${exp}`;
  const sig = crypto.createHmac("sha256", SECRET_KEY).update(`session::${payload}::${pwTag}`).digest("hex");
  return `${payload}.${sig}`;
}

function verifySession(cookieVal?: string): number | null {
  if (!cookieVal) return null;
  const parts = String(cookieVal).split(".");
  if (parts.length !== 3) return null;
  const [uidStr, expStr, sig] = parts;
  if (!/^\d+$/.test(uidStr) || !/^\d+$/.test(expStr)) return null;
  if (Number(expStr) < Math.trunc(Date.now() / 1000)) return null;
  const u = getUserById(Number(uidStr));
  if (!u) return null;
  const pwTag = String(u.password_hash || "").slice(-12);
  const payload = `${uidStr}.${expStr}`;
  const expected = crypto.createHmac("sha256", SECRET_KEY).update(`session::${payload}::${pwTag}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return null;
  return crypto.timingSafeEqual(a, b) ? Number(uidStr) : null;
}

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function getCurrentUser(req: Request): User {
  const uid = verifySession(req.cookies?.kalshi_session);
  const user = uid ? getUserById(uid) : null;
  if (!user || !Number(user.is_active || 0)) {
    throw new HttpError(401, "Sesión requerida");
  }
  return user;
}

function requireAdmin(req: Request): User {
  const user = getCurrentUser(req);
  if (user.role !== "admin") {
    throw new HttpError(403, "Solo Super Admin");
  }
  return user;
}

const LOGIN_FAILS = new Map<string, number[]>();
const COPILOT_CACHE = new Map<number, { ts: number; data: any }>();
const PAST_CACHE = new Map<string, { ts: number; data: string[] }>();

const AUTH_I18N_SCRIPT = `<script>
(function(){
  const D={
    "Iniciar Sesión":"Sign In","Crear Cuenta":"Create Account","Entrar al Panel":"Enter Dashboard","Registrarme":"Sign Up",
    "¿No tienes cuenta? Regístrate":"Don't have an account? Sign up","¿Ya tienes cuenta? Inicia sesión":"Already have an account? Sign in",
    "Kalshi Quant Pro · Plataforma de Trading":"Kalshi Quant Pro · Trading Platform",
    "Correo o usuario":"Email or username","Contraseña":"Password","Contraseña (mín. 8 caracteres)":"Password (min. 8 chars)",
    "Credenciales incorrectas.":"Invalid credentials.",
    "Cuenta suspendida. Contacta al administrador.":"Account suspended. Contact administrator.",
    "Demasiados intentos fallidos. Espera 15 minutos.":"Too many failed attempts. Wait 15 minutes.",
    "Ese correo ya está registrado o la contraseña es muy corta.":"Email already registered or password too short.",
    "⚠️ USE BAJO SU PROPIO RIESGO:":"⚠️ USE AT YOUR OWN RISK:",
    "No nos hacemos responsables por el uso de esta web, fallos técnicos ni pérdidas financieras derivadas de su operación.":"We are not responsible for the use of this site, technical failures, or financial losses from trading."
  };
  const origT=new WeakMap(), origP=new WeakMap();
  let lang="es";try{const v=(localStorage.getItem("kalshi_lang")||"").toLowerCase();if(v==="en"||v==="es")lang=v;else{const m=document.cookie.match(/(?:^|;\\s*)kalshi_lang=(en|es)\\b/i);if(m)lang=m[1].toLowerCase();}}catch(_){}
  function apply(){
    const btn=document.getElementById("authLangBtn");
    if(btn) btn.textContent=lang==="en"?"🌐 ES":"🌐 EN";
    const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    let n;
    while((n=w.nextNode())){
      if(n.parentElement && (n.parentElement.tagName==="SCRIPT"||n.parentElement.id==="authLangBtn")) continue;
      const t=(n.nodeValue||"").trim();
      if(!t) continue;
      if(!origT.has(n)) origT.set(n,n.nodeValue);
      const es=origT.get(n);
      n.nodeValue=(lang==="en"&&D[es.trim()])?es.replace(es.trim(),D[es.trim()]):es;
    }
    document.querySelectorAll("input[placeholder]").forEach(el=>{
      if(!origP.has(el)) origP.set(el,el.placeholder);
      const es=origP.get(el);
      el.placeholder=(lang==="en"&&D[es])?D[es]:es;
    });
  }
  window._toggleAuthLang=function(){
    lang=lang==="en"?"es":"en";
    try{localStorage.setItem("kalshi_lang",lang);}catch(_){}
    document.cookie="kalshi_lang="+lang+"; path=/; max-age=31536000; samesite=lax";
    apply();
  };
  apply();
})();
</script>`;

const ADMIN_I18N_SCRIPT = `<script>
(function(){
  const D={
    "👑 Panel Super Admin & Auditoría":"👑 Super Admin & Audit Panel",
    "← Volver a mi Bot":"← Back to my Bot","Salir":"Logout",
    "Email del cliente":"Client email","Contraseña inicial":"Initial password","Plan inicial":"Initial plan",
    "Mensual (30 días)":"Monthly (30 days)","Anual (365 días)":"Annual (365 days)","Prueba (7 días)":"Trial (7 days)",
    "+ Crear Cliente":"+ Create Client","Gestión de Usuarios":"User Management",
    "Usuario":"User","Suscripción":"Subscription","Acciones":"Actions","Suspender":"Suspend","Activar":"Activate","Eliminar":"Delete",
    "Registro de Auditoría del Sistema":"System Audit Log","Filtrar":"Filter",
    "Fecha (Local)":"Date (Local)","Acción":"Action","Objetivo":"Target","Detalle":"Details",
    "Sin eventos de auditoría todavía.":"No audit events yet.",
    "Recuperar / Cambiar Contraseña":"Reset / Change Password","Generar":"Generate","Guardar nueva contraseña":"Save new password",
    "cliente@correo.com":"client@email.com","Mínimo 8 caracteres":"Min. 8 characters","Buscar email, acción o IP...":"Search email, action or IP...",
    "Nueva contraseña (mín. 8)":"New password (min. 8)","Usuario creado correctamente":"User created successfully","Suscripción actualizada":"Subscription updated","Estado de cuenta actualizado":"Account status updated","Bot detenido":"Bot stopped","Contraseña actualizada correctamente":"Password updated successfully","Usuario eliminado definitivamente":"User permanently deleted"
  };
  const origT=new WeakMap(), origP=new WeakMap();
  let lang="es";try{const v=(localStorage.getItem("kalshi_lang")||"").toLowerCase();if(v==="en"||v==="es")lang=v;else{const m=document.cookie.match(/(?:^|;\\s*)kalshi_lang=(en|es)\\b/i);if(m)lang=m[1].toLowerCase();}}catch(_){}
  function apply(){
    const btn=document.getElementById("adminLangBtn");
    if(btn) btn.textContent=lang==="en"?"🌐 ES":"🌐 EN";
    const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    let n;
    while((n=w.nextNode())){
      if(n.parentElement && (n.parentElement.tagName==="SCRIPT"||n.parentElement.id==="adminLangBtn")) continue;
      const t=(n.nodeValue||"").trim();
      if(!t) continue;
      if(!origT.has(n)) origT.set(n,n.nodeValue);
      const es=origT.get(n);
      let out=es;
      if(lang==="en"){
        if(D[es.trim()]) out=es.replace(es.trim(),D[es.trim()]);
        else out=es.replace("Usuarios registrados:","Registered users:").replace("Bots activos ahora:","Active bots now:").replace("Últimos ","Last ").replace(" eventos registrados en la plataforma"," events recorded on platform").replace(" días"," days").replace("∞ Vitalicio","∞ Lifetime").replace("Vencida","Expired");
      }
      n.nodeValue=out;
    }
    document.querySelectorAll("input[placeholder]").forEach(el=>{
      if(!origP.has(el)) origP.set(el,el.placeholder);
      const es=origP.get(el);
      el.placeholder=(lang==="en"&&D[es])?D[es]:es;
    });
  }
  window._toggleAdminLang=function(){
    lang=lang==="en"?"es":"en";
    try{localStorage.setItem("kalshi_lang",lang);}catch(_){}
    document.cookie="kalshi_lang="+lang+"; path=/; max-age=31536000; samesite=lax";
    apply();
  };
  apply();
})();
</script>`;

function authPage(title: string, action: string, btnText: string, altLink: string, altText: string, error = ""): string {
  const errHtml = error
    ? `<div class="rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs px-3 py-2">${escHtml(error)}</div>`
    : "";
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escHtml(title)} · Kalshi Quant Pro</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
<script src="https://cdn.tailwindcss.com"></script>
<script>tailwind.config={theme:{extend:{fontFamily:{sans:['"Plus Jakarta Sans"','system-ui','sans-serif'],mono:['"JetBrains Mono"','monospace']}}}}</script></head>
<body class="min-h-screen bg-[#060911] text-slate-100 flex items-center justify-center p-4 font-sans antialiased">
  <form method="post" action="${action}" class="w-full max-w-sm rounded-xl border border-white/10 bg-[#0b111e] p-6 space-y-5">
    <div class="flex items-center justify-between">
      <div class="flex items-center gap-2">
        <span class="inline-flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 font-mono text-xs font-semibold">KQ</span>
        <span class="text-xs font-semibold tracking-tight text-slate-300">Kalshi Quant Pro</span>
      </div>
      <button type="button" id="authLangBtn" onclick="_toggleAuthLang()" class="px-2.5 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.08] text-[11px] font-medium text-slate-300 border border-white/10 cursor-pointer">EN</button>
    </div>
    <div class="space-y-1">
      <h1 class="text-xl font-bold tracking-tight text-white">${escHtml(title)}</h1>
      <p class="text-xs text-slate-400">Kalshi Quant Pro · Plataforma de Trading</p>
    </div>
    ${errHtml}
    <div class="space-y-3">
      <input type="text" name="email" required placeholder="Correo o usuario" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3.5 py-2.5 text-sm text-white outline-none focus:border-emerald-500 transition-colors" />
      <input type="password" name="password" required ${action === "/register" ? 'minlength="8" placeholder="Contraseña (mín. 8 caracteres)"' : 'placeholder="Contraseña"'} class="w-full bg-[#060911] border border-white/10 rounded-lg px-3.5 py-2.5 text-sm text-white outline-none focus:border-emerald-500 transition-colors" />
    </div>
    <button type="submit" class="w-full bg-emerald-500 hover:bg-emerald-400 text-[#04100b] font-semibold text-sm py-2.5 rounded-lg transition-colors cursor-pointer">${escHtml(btnText)}</button>
    <p class="text-center text-xs text-slate-400"><a href="${altLink}" class="text-sky-400 hover:text-sky-300 hover:underline">${escHtml(altText)}</a></p>
    <div class="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 text-[11px] text-amber-200/90 leading-relaxed">
      <strong>⚠️ USE BAJO SU PROPIO RIESGO:</strong> No nos hacemos responsables por el uso de esta web, fallos técnicos ni pérdidas financieras derivadas de su operación.
    </div>
  </form>
  ${AUTH_I18N_SCRIPT}
</body></html>`;
}

// ================= AUTH ROUTES =================

app.get("/login", (_req, res) => {
  res.status(200).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate"));
});

app.post("/login", (req, res) => {
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const ip = clientIp(req) || "unknown";
  const nowT = Date.now() / 1000;

  if (LOGIN_FAILS.size > 500) {
    for (const [k, tsArr] of LOGIN_FAILS.entries()) {
      if (!tsArr.some((ts) => nowT - ts < 900)) LOGIN_FAILS.delete(k);
    }
  }
  const recent = (LOGIN_FAILS.get(ip) || []).filter((ts) => nowT - ts < 900);
  if (recent.length >= 5) {
    recordAudit(null, email, "LOGIN_FAIL", "", "Bloqueado por demasiados intentos", ip);
    res.status(429).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Demasiados intentos fallidos. Espera 15 minutos."));
    return;
  }

  const user = authenticateUser(email, password);
  if (!user) {
    recent.push(nowT);
    LOGIN_FAILS.set(ip, recent);
    recordAudit(null, email, "LOGIN_FAIL", "", "Credenciales incorrectas", ip);
    res.status(401).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Credenciales incorrectas."));
    return;
  }
  LOGIN_FAILS.delete(ip);
  if (!Number(user.is_active || 0)) {
    res.status(403).send(authPage("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Cuenta suspendida. Contacta al administrador."));
    return;
  }

  recordAudit(user.id, user.email, "LOGIN_OK", "", `Rol: ${user.role}`, ip);
  setSessionCookie(req, res, user.id);
  res.redirect(303, "/");
});

app.get("/register", (_req, res) => {
  res.status(200).send(authPage("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión"));
});

app.post("/register", (req, res) => {
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const plan = FREE_TRIAL_DAYS > 0 ? "trial" : "pending";
  const user = createUser(email, password, "user", plan, FREE_TRIAL_DAYS);
  if (!user) {
    res.status(400).send(authPage("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión", "Ese correo ya está registrado o la contraseña es muy corta."));
    return;
  }
  recordAudit(user.id, user.email, "REGISTER", "", `Plan inicial: ${plan}`, clientIp(req));
  setSessionCookie(req, res, user.id);
  res.redirect(303, "/");
});

app.get("/logout", (req, res) => {
  const https = isHttps(req);
  res.clearCookie("kalshi_session", {
    path: "/",
    httpOnly: true,
    secure: https,
    sameSite: https ? "none" : "lax",
    partitioned: https,
  } as any);
  res.redirect(303, "/login");
});

// ================= ADMIN PANEL =================

function fmtAuditTs(rawTs: string): string {
  const s = String(rawTs || "").trim();
  if (!s) return "";
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return s.slice(0, 19).replace("T", " ");
  const tzName = (process.env.BOT_TIMEZONE || "America/Chicago").trim();
  try {
    const parts = new Intl.DateTimeFormat("sv-SE", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ms));
    return parts;
  } catch {
    return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  }
}

app.get("/admin", (req, res) => {
  requireAdmin(req);
  const q = String(req.query.q || "");
  const users = listUsers();
  const running = botManager.runningIds();
  const audits = getAuditLogs(150, q);
  const flashOk = String(req.query.flash_ok || "");
  const flashErr = String(req.query.flash_err || "");

  let banner = "";
  if (flashOk) {
    banner = `<div class="rounded-xl border border-emerald-500/35 bg-emerald-500/10 text-emerald-200 px-4 py-2.5 text-xs font-medium">${escHtml(flashOk)}</div>`;
  } else if (flashErr) {
    banner = `<div class="rounded-xl border border-rose-500/35 bg-rose-500/10 text-rose-200 px-4 py-2.5 text-xs font-medium">${escHtml(flashErr)}</div>`;
  }

  const rowsHtml = users.map((u) => {
    const uid = u.id;
    const subOk = isSubscriptionActive(u);
    const days = subscriptionDaysLeft(u);
    const daysLbl = days === null ? "∞ Vitalicio" : subOk ? `${days} días` : "Vencida";
    const botBadge = running.has(uid)
      ? '<span class="inline-flex items-center gap-1.5 text-[11px] font-mono font-semibold text-emerald-400"><span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>ONLINE</span>'
      : '<span class="inline-flex items-center gap-1.5 text-[11px] font-mono text-slate-500"><span class="h-1.5 w-1.5 rounded-full bg-slate-600"></span>OFF</span>';
    const subBadge = `<span class="text-[11px] font-mono font-medium ${subOk ? "text-emerald-300" : "text-rose-400"}">${escHtml(String(u.plan).toUpperCase())} · ${escHtml(daysLbl)}</span>`;
    const emailAttr = escHtml(u.email);
    let actions = `<button type="button" data-uid="${uid}" data-email="${emailAttr}" onclick="openResetModal(this.dataset.uid, this.dataset.email)" class="px-2.5 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-slate-200 text-[11px] font-medium cursor-pointer">Clave</button>`;
    if (u.role !== "admin") {
      actions += `
        <form method="post" action="/admin/users/${uid}/extend" class="inline"><input type="hidden" name="plan" value="monthly"/><input type="hidden" name="days" value="30"/><button class="px-2 py-1 rounded-md bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/25 text-sky-300 text-[11px] font-medium cursor-pointer">+30d</button></form>
        <form method="post" action="/admin/users/${uid}/extend" class="inline"><input type="hidden" name="plan" value="annual"/><input type="hidden" name="days" value="365"/><button class="px-2 py-1 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/25 text-emerald-300 text-[11px] font-medium cursor-pointer">+365d</button></form>
        <form method="post" action="/admin/users/${uid}/toggle" class="inline"><button class="px-2 py-1 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/25 text-amber-300 text-[11px] font-medium cursor-pointer">${u.is_active ? "Suspender" : "Activar"}</button></form>
        <form method="post" action="/admin/users/${uid}/stop-bot" class="inline"><button class="px-2 py-1 rounded-md bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-slate-300 text-[11px] font-medium cursor-pointer">Stop Bot</button></form>
        <form method="post" action="/admin/users/${uid}/delete" class="inline" data-msg="¿Eliminar definitivamente a ${emailAttr} y todos sus datos?" onsubmit="return confirm(this.dataset.msg);"><button class="px-2 py-1 rounded-md bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/25 text-rose-300 text-[11px] font-medium cursor-pointer">Eliminar</button></form>
      `;
    }
    return `<tr class="border-b border-white/[0.06] hover:bg-white/[0.02]"><td class="py-3 pr-3 font-mono text-slate-400 tabular-nums">#${uid}</td><td class="py-3 pr-3 font-semibold text-white">${emailAttr}</td><td class="py-3 pr-3">${subBadge}</td><td class="py-3 pr-3">${botBadge}</td><td class="py-3 flex flex-wrap gap-1.5">${actions}</td></tr>`;
  });

  const auditRows = audits.map((a) => {
    const ts = fmtAuditTs(a.created_at);
    const act = String(a.action || "");
    const actCls = ["FAIL", "DELETE", "KILL", "SUSPEND"].some((k) => act.includes(k))
      ? "text-rose-400"
      : ["OK", "START", "CREATE", "EXTEND"].some((k) => act.includes(k))
        ? "text-emerald-400"
        : "text-sky-400";
    return `<tr class="border-b border-white/[0.05] hover:bg-white/[0.02]"><td class="py-2 pr-3 font-mono text-[11px] text-slate-400 whitespace-nowrap tabular-nums">${ts}</td><td class="py-2 pr-3 font-medium text-slate-200">${escHtml(a.actor_email)}</td><td class="py-2 pr-3 font-mono text-[11px] font-semibold ${actCls}">${escHtml(act)}</td><td class="py-2 pr-3 text-slate-300">${escHtml(a.target)}</td><td class="py-2 pr-3 text-slate-400">${escHtml(a.details)}</td><td class="py-2 font-mono text-[11px] text-slate-500 tabular-nums">${escHtml(a.ip_address)}</td></tr>`;
  });

  const html = `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Super Admin & Auditoría · Kalshi Quant Pro</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
<script src="https://cdn.tailwindcss.com"></script>
<script>tailwind.config={theme:{extend:{fontFamily:{sans:['"Plus Jakarta Sans"','system-ui','sans-serif'],mono:['"JetBrains Mono"','monospace']}}}}</script></head>
<body class="min-h-screen bg-[#060911] text-slate-100 p-4 sm:p-8 font-sans antialiased">
  <div class="max-w-6xl mx-auto space-y-5">
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
      <div>
        <h1 class="text-xl font-bold tracking-tight text-white">Panel Super Admin & Auditoría</h1>
        <p class="text-xs text-slate-400 font-mono tabular-nums mt-0.5">Usuarios registrados: ${users.length} · Bots activos ahora: ${running.size}</p>
      </div>
      <div class="flex gap-2">
        <button type="button" id="adminLangBtn" onclick="_toggleAdminLang()" class="px-3 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 border border-white/10 cursor-pointer">EN</button>
        <a href="/" class="px-3.5 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-xs font-medium text-slate-200">← Volver a mi Bot</a>
        <a href="/logout" class="px-3.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/25 text-rose-300 text-xs font-medium">Salir</a>
      </div>
    </div>
    ${banner}
    <form method="post" action="/admin/users/create" class="rounded-[10px] border border-white/[0.08] bg-[#0b111e] p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
      <div><label class="block text-[11px] text-slate-400 mb-1">Email del cliente</label><input name="email" required class="w-full bg-[#060911] border border-white/10 rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-sky-400" placeholder="cliente@correo.com"/></div>
      <div><label class="block text-[11px] text-slate-400 mb-1">Contraseña inicial</label><input name="password" required minlength="8" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-sky-400" placeholder="Mínimo 8 caracteres"/></div>
      <div><label class="block text-[11px] text-slate-400 mb-1">Plan inicial</label>
        <select name="plan" class="w-full bg-[#060911] border border-white/10 rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-sky-400">
          <option value="monthly">Mensual (30 días)</option>
          <option value="annual">Anual (365 días)</option>
          <option value="trial">Prueba (7 días)</option>
        </select>
      </div>
      <button type="submit" class="bg-emerald-500 hover:bg-emerald-400 text-[#04100b] font-bold text-xs py-2 rounded-lg cursor-pointer">+ Crear Cliente</button>
    </form>
    <div class="rounded-[10px] border border-white/[0.08] bg-[#0b111e] p-4 overflow-x-auto">
      <h2 class="text-sm font-bold text-white mb-3">Gestión de Usuarios</h2>
      <table class="w-full text-left text-xs">
        <thead class="text-slate-400 border-b border-white/[0.08]"><tr><th class="py-2 pr-3">ID</th><th class="py-2 pr-3">Usuario</th><th class="py-2 pr-3">Suscripción</th><th class="py-2 pr-3">Bot</th><th class="py-2">Acciones</th></tr></thead>
        <tbody>${rowsHtml.join("")}</tbody>
      </table>
    </div>
    <div class="rounded-[10px] border border-white/[0.08] bg-[#0b111e] p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-sm font-bold text-white">Registro de Auditoría del Sistema</h2>
          <p class="text-[11px] text-slate-400">Últimos ${auditRows.length} eventos registrados en la plataforma</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <form method="get" action="/admin" class="flex gap-1.5">
            <input type="text" name="q" value="${escHtml(q)}" placeholder="Buscar email, acción o IP..." class="bg-[#060911] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white outline-none focus:border-sky-400" />
            <button type="submit" class="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/25 text-sky-300 text-xs font-semibold cursor-pointer">Filtrar</button>
          </form>
          <a href="/admin/audit/export.csv" class="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/25 text-emerald-300 text-xs font-semibold">CSV</a>
        </div>
      </div>
      <div class="max-h-96 overflow-y-auto overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="text-slate-400 border-b border-white/[0.08]"><tr><th class="py-2 pr-3">Fecha (Local)</th><th class="py-2 pr-3">Actor</th><th class="py-2 pr-3">Acción</th><th class="py-2 pr-3">Objetivo</th><th class="py-2 pr-3">Detalle</th><th class="py-2">IP</th></tr></thead>
          <tbody>${auditRows.join("") || '<tr><td colspan="6" class="py-6 text-center text-slate-500">Sin eventos de auditoría todavía.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  </div>
  <div id="resetPassModal" class="hidden fixed inset-0 z-50 items-center justify-center bg-black/75 p-4" onclick="if(event.target===this) closeResetModal()">
    <form id="resetPassForm" method="post" class="w-full max-w-sm rounded-xl border border-white/15 bg-[#0b111e] p-5 space-y-4">
      <div class="flex items-center justify-between border-b border-white/[0.08] pb-2.5">
        <h3 class="font-bold text-white text-sm">Recuperar / Cambiar Contraseña</h3>
        <button type="button" onclick="closeResetModal()" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
      </div>
      <p class="text-xs text-slate-400">Usuario: <strong id="resetPassEmail" class="text-white"></strong></p>
      <div class="flex gap-2">
        <input id="resetPassInput" type="text" name="new_password" required minlength="8" placeholder="Nueva contraseña (mín. 8)" class="flex-1 bg-[#060911] border border-white/10 rounded-lg px-3 py-2 text-xs font-mono text-white outline-none focus:border-sky-400" />
        <button type="button" onclick="genTempPass()" class="px-3 py-2 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-xs font-semibold text-sky-300 cursor-pointer">Generar</button>
      </div>
      <button type="submit" class="w-full py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-[#04100b] font-bold text-xs cursor-pointer">Guardar nueva contraseña</button>
    </form>
  </div>
  <script>
    function openResetModal(uid, email) {
      document.getElementById("resetPassForm").action = "/admin/users/" + uid + "/reset-password";
      document.getElementById("resetPassEmail").textContent = email;
      document.getElementById("resetPassInput").value = "";
      const m = document.getElementById("resetPassModal");
      m.classList.remove("hidden"); m.classList.add("flex");
    }
    function closeResetModal() {
      const m = document.getElementById("resetPassModal");
      m.classList.add("hidden"); m.classList.remove("flex");
    }
    function genTempPass() {
      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#";
      const buf = new Uint32Array(12);
      crypto.getRandomValues(buf);
      const out = Array.from(buf, n => chars[n % chars.length]).join("");
      document.getElementById("resetPassInput").value = out;
      navigator.clipboard?.writeText(out);
    }
  </script>
  ${ADMIN_I18N_SCRIPT}
</body></html>`;
  res.status(200).send(html);
});

app.post("/admin/users/create", (req, res) => {
  const admin = requireAdmin(req);
  const email = String(req.body?.email || "");
  const password = String(req.body?.password || "");
  const plan = String(req.body?.plan || "monthly");
  const days = plan === "annual" ? 365 : plan === "trial" ? 7 : 30;
  const created = createUser(email, password, "user", plan, days);
  if (created) {
    recordAudit(admin.id, admin.email, "ADMIN_CREATE_USER", email, `Plan: ${plan} (${days}d)`, clientIp(req));
    res.redirect(303, "/admin?flash_ok=Usuario+creado+correctamente");
  } else {
    res.redirect(303, "/admin?flash_err=No+se+pudo+crear+(email+duplicado+o+clave+corta)");
  }
});

app.post("/admin/users/:uid/extend", (req, res) => {
  const admin = requireAdmin(req);
  const uid = Number(req.params.uid);
  const plan = String(req.body?.plan || "monthly");
  const days = Number(req.body?.days || 30);
  const u = getUserById(uid);
  extendUserSubscription(uid, plan, days);
  recordAudit(admin.id, admin.email, "ADMIN_EXTEND_SUB", u ? u.email : `#${uid}`, `+${days}d (${plan})`, clientIp(req));
  res.redirect(303, "/admin?flash_ok=Suscripci%C3%B3n+actualizada");
});

app.post("/admin/users/:uid/toggle", (req, res) => {
  const admin = requireAdmin(req);
  const uid = Number(req.params.uid);
  const u = getUserById(uid);
  if (u && u.role !== "admin") {
    const newState = !Boolean(u.is_active);
    setUserActive(uid, newState);
    if (!newState) botManager.getBot(uid).stop("Cuenta suspendida por administrador.");
    recordAudit(admin.id, admin.email, newState ? "ADMIN_ACTIVATE" : "ADMIN_SUSPEND", u.email, "", clientIp(req));
  }
  res.redirect(303, "/admin?flash_ok=Estado+de+cuenta+actualizado");
});

app.post("/admin/users/:uid/stop-bot", (req, res) => {
  const admin = requireAdmin(req);
  const uid = Number(req.params.uid);
  const u = getUserById(uid);
  botManager.getBot(uid).stop("Detenido por administrador.");
  recordAudit(admin.id, admin.email, "ADMIN_STOP_BOT", u ? u.email : `#${uid}`, "", clientIp(req));
  res.redirect(303, "/admin?flash_ok=Bot+detenido");
});

app.post("/admin/users/:uid/reset-password", (req, res) => {
  const admin = requireAdmin(req);
  const uid = Number(req.params.uid);
  const newPassword = String(req.body?.new_password || "");
  const u = getUserById(uid);
  if (!u) {
    res.redirect(303, "/admin?flash_err=Usuario+no+encontrado");
    return;
  }
  if (resetUserPassword(uid, newPassword)) {
    recordAudit(admin.id, admin.email, "ADMIN_RESET_PASSWORD", u.email, "Contraseña restablecida por admin", clientIp(req));
    res.redirect(303, "/admin?flash_ok=Contrase%C3%B1a+actualizada+correctamente");
  } else {
    res.redirect(303, "/admin?flash_err=La+contrase%C3%B1a+debe+tener+m%C3%ADnimo+8+caracteres");
  }
});

app.post("/admin/users/:uid/delete", (req, res) => {
  const admin = requireAdmin(req);
  const uid = Number(req.params.uid);
  const u = getUserById(uid);
  if (!u || u.role === "admin") {
    res.redirect(303, "/admin?flash_err=No+se+puede+eliminar+esta+cuenta");
    return;
  }
  botManager.getBot(uid).stop("Cuenta eliminada por administrador.");
  if (deleteUserCompletely(uid)) {
    recordAudit(admin.id, admin.email, "ADMIN_DELETE_USER", u.email, `ID #${uid} y datos eliminados`, clientIp(req));
    res.redirect(303, "/admin?flash_ok=Usuario+eliminado+definitivamente");
  } else {
    res.redirect(303, "/admin?flash_err=No+se+pudo+eliminar+el+usuario");
  }
});

function toCsvCell(val: any): string {
  const s = String(val ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

app.get("/admin/audit/export.csv", (req, res) => {
  requireAdmin(req);
  const rows = getAuditLogs(2000);
  const cols = ["id", "created_at", "actor_id", "actor_email", "action", "target", "details", "ip_address"];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => toCsvCell((r as any)[c])).join(","));
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="kalshi_audit_logs.csv"');
  res.status(200).send(lines.join("\n"));
});

// ================= DASHBOARD & APIs =================

app.get("/", (req, res) => {
  const uid = verifySession(req.cookies?.kalshi_session);
  const user = uid ? getUserById(uid) : null;
  if (!user || !Number(user.is_active || 0)) {
    res.redirect(303, "/login");
    return;
  }
  const b = botManager.getBot(user.id);
  const cfg = getConfig(user.id);
  res.render("index.html", {
    app_version: getAppVersion(),
    user,
    sub_active: isSubscriptionActive(user),
    sub_days_left: subscriptionDaysLeft(user),
    cfg,
    running: b.running,
    balance: b.lastBalance,
    market_info: b.lastMarketInfo,
    analysis: b.lastAnalysis,
    today_spend: getTodaySpend(cfg.mode, user.id),
    trades: getRecentTrades(25, user.id, cfg.mode),
    logs: getRecentLogs(40, user.id),
    open_positions: Object.entries(b.openPositions),
    allow_live: process.env.ALLOW_LIVE_TRADING === "1",
    plan_monthly_price: (process.env.PLAN_MONTHLY_PRICE || "29").trim(),
    plan_annual_price: (process.env.PLAN_ANNUAL_PRICE || "290").trim(),
    zelle_info: (process.env.ZELLE_INFO || "").trim(),
    zelle_name: (process.env.ZELLE_NAME || "").trim(),
    cashapp_tag: (process.env.CASHAPP_TAG || "").trim().replace(/^\$/, ""),
    pay_whatsapp_url: (process.env.WHATSAPP_PAY_URL || "").trim(),
  });
});

app.get("/api/live", (req, res) => {
  const user = getCurrentUser(req);
  const uid = user.id;
  const b = botManager.getBot(uid);
  const cfg = getConfig(uid);
  res.json({
    running: b.running,
    balance: b.lastBalance,
    market_info: b.lastMarketInfo,
    analysis: b.lastAnalysis,
    today_spend: getTodaySpend(cfg.mode, uid),
    trades: getRecentTrades(25, uid, cfg.mode),
    logs: getRecentLogs(40, uid),
    open_positions: Object.entries(b.openPositions).map(([ticker, v]) => ({ ticker, ...v })),
    market_data: b.lastMarketData,
    allow_live: process.env.ALLOW_LIVE_TRADING === "1",
    sub_active: isSubscriptionActive(user),
    has_api_keys: hasApiKeys(cfg),
    close_only: Boolean(b.closeOnly),
    pause_reason: b.pauseReason || "",
    series_ticker: cfg.series_ticker,
    mode: cfg.mode,
    tp_cents:
      cfg.strategy_mode === "smart_15m_automaton"
        ? Math.trunc(b.lastAnalysis?.phase_tp_cents ?? cfg.tp_cents ?? 0)
        : Math.trunc(cfg.tp_cents ?? 0),
    sl_cents:
      cfg.strategy_mode === "smart_15m_automaton"
        ? Math.trunc(b.lastAnalysis?.phase_sl_cents ?? cfg.sl_cents ?? 0)
        : Math.trunc(cfg.sl_cents ?? 0),
    strategy_mode: cfg.strategy_mode || "pro_context",
    prob_model: cfg.prob_model || "ensemble",
    ai_min_confidence: cfg.ai_min_confidence ?? 65,
  });
});

app.post("/config", (req, res) => {
  const user = getCurrentUser(req);
  const b = req.body || {};
  const mode = String(b.mode || "");
  const tp_cents = Number(b.tp_cents ?? 0);
  const sl_cents = Number(b.sl_cents ?? 0);
  const api_key_id = String(b.api_key_id || "");
  const private_key_pem = String(b.private_key_pem || "");
  const series_ticker = String(b.series_ticker || "");
  const strategy_mode = String(b.strategy_mode || "");
  const side = String(b.side || "no");
  const rsi_overbought = Number(b.rsi_overbought ?? 72);
  const rsi_oversold = Number(b.rsi_oversold ?? 28);
  const min_price_cents = Number(b.min_price_cents);
  const max_price_cents = Number(b.max_price_cents);
  const min_minutes_left = Number(b.min_minutes_left);
  const max_minutes_left = Number(b.max_minutes_left);
  const contracts_per_trade = Number(b.contracts_per_trade);
  const max_daily_spend_usd = Number(b.max_daily_spend_usd);
  const max_trades_per_market = Number(b.max_trades_per_market);
  const poll_interval_sec = Number(b.poll_interval_sec);
  const min_edge_cents = Number(b.min_edge_cents ?? 5);
  const max_spread_cents = Number(b.max_spread_cents ?? 6);
  const use_kelly = Number(b.use_kelly ?? 1) ? 1 : 0;
  const kelly_fraction = Number(b.kelly_fraction ?? 0.25);
  const min_atr_pct = Number(b.min_atr_pct ?? 0.04);
  const max_atr_pct = Number(b.max_atr_pct ?? 0.35);
  const max_daily_loss_usd = Number(b.max_daily_loss_usd ?? 20.0);
  const max_daily_profit_usd = Number(b.max_daily_profit_usd ?? 0.0);
  const reentry_cooldown_sec = Number(b.reentry_cooldown_sec ?? 60);
  const maker_entry = Number(b.maker_entry ?? 0) ? 1 : 0;
  const maker_timeout_sec = Number(b.maker_timeout_sec ?? 12);
  const trade_start_hour = Number(b.trade_start_hour ?? 0);
  const trade_end_hour = Number(b.trade_end_hour ?? 23);
  const rawProbModel = String(b.prob_model || "ensemble").trim() as ProbModelKey;
  const prob_model: ProbModelKey = VALID_PROB_MODELS.has(rawProbModel) ? rawProbModel : "ensemble";
  const ai_min_confidence = Number(b.ai_min_confidence ?? 65);

  if (mode !== "demo" && mode !== "live") throw new HttpError(422, "Modo inválido.");
  if (side !== "yes" && side !== "no") throw new HttpError(422, "Lado fijo inválido (usa yes o no).");
  const validStrats = new Set([
    "pro_context",
    "round_winner",
    "smart_15m_automaton",
    "endgame_safe",
    "chop_reversion",
    "copilot_manual",
    "ai_gemini",
    "auto_hybrid",
    "auto_trend",
    "auto_reversion",
    "manual",
  ]);
  if (!validStrats.has(strategy_mode)) throw new HttpError(422, "Estrategia inválida.");
  if (!(1 <= min_price_cents && min_price_cents < max_price_cents && max_price_cents <= 99)) {
    throw new HttpError(422, "Rango de precios inválido (requiere 1 <= mín < máx <= 99).");
  }
  if (!(0.0 <= min_minutes_left && min_minutes_left < max_minutes_left && max_minutes_left <= 15.0)) {
    throw new HttpError(422, "Ventana de minutos inválida (requiere 0 <= mín < máx <= 15).");
  }
  if (!(1 <= contracts_per_trade && contracts_per_trade <= 100)) {
    throw new HttpError(422, "Contratos base fuera de rango (1 a 100).");
  }
  if (!Number.isFinite(poll_interval_sec) || poll_interval_sec < 2 || poll_interval_sec > 300) {
    throw new HttpError(422, "Intervalo de escaneo inválido (2 a 300s).");
  }
  if (!Number.isFinite(max_daily_spend_usd) || max_daily_spend_usd < 0 || !(1 <= max_trades_per_market && max_trades_per_market <= 10)) {
    throw new HttpError(422, "Límite diario o máximo de trades por mercado inválido.");
  }
  if (!(0.05 <= kelly_fraction && kelly_fraction <= 0.5) || !(rsi_oversold < rsi_overbought)) {
    throw new HttpError(422, "Fracción Kelly (0.05–0.50) o umbrales RSI inválidos.");
  }
  if (!(0 <= trade_start_hour && trade_start_hour <= 23 && 0 <= trade_end_hour && trade_end_hour <= 23)) {
    throw new HttpError(422, "Horario local inválido (0 a 23).");
  }
  if (!(0 <= tp_cents && tp_cents <= 90 && 0 <= sl_cents && sl_cents <= 90)) {
    throw new HttpError(422, "TP/SL fuera de rango (0 a 90¢).");
  }
  if (!(1 <= min_edge_cents && min_edge_cents <= 40 && 1 <= max_spread_cents && max_spread_cents <= 30)) {
    throw new HttpError(422, "Edge mínimo (1–40¢) o Spread máximo (1–30¢) inválido.");
  }
  if (!(0.005 <= min_atr_pct && min_atr_pct <= 2.0) || !(0.0 <= max_atr_pct && max_atr_pct <= 5.0)) {
    throw new HttpError(422, "Rango de ATR inválido.");
  }
  if (!(4 <= maker_timeout_sec && maker_timeout_sec <= 30 && 0 <= reentry_cooldown_sec && reentry_cooldown_sec <= 900)) {
    throw new HttpError(422, "Timeout Maker (4–30s) o Cooldown (0–900s) inválido.");
  }
  if (!Number.isFinite(max_daily_loss_usd) || max_daily_loss_usd < 0 || !Number.isFinite(max_daily_profit_usd) || max_daily_profit_usd < 0) {
    throw new HttpError(422, "Límites diarios de ganancia/pérdida inválidos.");
  }
  if (!Number.isFinite(ai_min_confidence) || ai_min_confidence < 40 || ai_min_confidence > 95) {
    throw new HttpError(422, "Confianza mínima IA fuera de rango (40 a 95%).");
  }

  const current = getConfig(user.id);
  const seriesUpper = series_ticker.toUpperCase().trim();
  saveConfig(
    {
      tp_cents,
      sl_cents,
      mode,
      api_key_id: api_key_id.trim() || current.api_key_id || "",
      private_key_pem: private_key_pem.trim() ? private_key_pem.trim() : current.private_key_pem,
      series_ticker: seriesUpper,
      strategy_mode,
      side,
      rsi_overbought,
      rsi_oversold,
      min_price_cents,
      max_price_cents,
      min_minutes_left,
      max_minutes_left,
      contracts_per_trade,
      max_daily_spend_usd,
      max_trades_per_market,
      poll_interval_sec: Math.max(2, Math.trunc(poll_interval_sec)),
      min_edge_cents,
      max_spread_cents,
      use_kelly,
      kelly_fraction,
      min_atr_pct,
      max_atr_pct: Math.max(0.0, max_atr_pct),
      max_daily_loss_usd: Math.max(0.0, max_daily_loss_usd),
      max_daily_profit_usd: Math.max(0.0, max_daily_profit_usd),
      reentry_cooldown_sec,
      maker_entry,
      maker_timeout_sec,
      trade_start_hour,
      trade_end_hour,
      prob_model,
      ai_min_confidence: Math.trunc(ai_min_confidence),
    },
    user.id
  );

  COPILOT_CACHE.delete(user.id);
  const bCfg = botManager.getBot(user.id);
  if (current.mode !== mode) {
    saveConfig({ settlements_since_ts: new Date().toISOString() }, user.id);
    if (bCfg.running) {
      bCfg.stop(`Bot detenido por cambio de modo (${current.mode} -> ${mode}).`);
    }
  }
  if (current.series_ticker !== seriesUpper || current.mode !== mode) {
    bCfg.lastAnalysis = null;
    bCfg.lastMarketData = {};
  }
  bCfg.openPositions = getOpenPositions(mode, user.id);
  recordAudit(
    user.id,
    user.email,
    "CONFIG_SAVE",
    seriesUpper,
    `Modo: ${mode} | Motor: ${strategy_mode} | Prob: ${prob_model} | Base: ${contracts_per_trade} ct | Límite gasto: $${max_daily_spend_usd.toFixed(2)}`,
    clientIp(req)
  );
  res.redirect(303, "/?flash_ok=Configuraci%C3%B3n+guardada+correctamente");
});

app.post("/start", (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    throw new HttpError(402, "Tu suscripción venció o está pendiente. Activa un plan mensual o anual para iniciar el bot.");
  }
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    const msg = encodeURIComponent("Primero configura tu API Key ID y Clave Privada PEM en Ajustes.");
    res.redirect(303, `/?flash_err=${msg}&go_tab=ajustes`);
    return;
  }
  if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    throw new HttpError(403, "Trading LIVE bloqueado en el servidor.");
  }
  botManager.getBot(user.id).start();
  recordAudit(user.id, user.email, "BOT_START", "", `Modo: ${cfg.mode} | Estrategia: ${cfg.strategy_mode}`, clientIp(req));
  res.redirect(303, "/?flash_ok=Bot+iniciado+correctamente");
});

app.post("/api/bot/close-only", (req, res) => {
  const user = getCurrentUser(req);
  const b = botManager.getBot(user.id);
  b.closeOnly = !Boolean(b.closeOnly);
  b.autoCloseOnlyDay = "";
  b.pauseReason = b.closeOnly ? "Modo Solo Cerrar activo (manual)." : "";
  recordAudit(user.id, user.email, "CLOSE_ONLY_TOGGLE", "", b.closeOnly ? "Solo Cerrar: ON" : "Solo Cerrar: OFF", clientIp(req));
  res.json({ ok: true, close_only: b.closeOnly });
});

app.post("/api/series/switch", (req, res) => {
  const user = getCurrentUser(req);
  const series = String(req.body?.series_ticker || "").trim().toUpperCase();
  if (!["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"].includes(series)) {
    res.status(400).json({ ok: false, error: "Serie inválida." });
    return;
  }
  const uid = user.id;
  saveConfig({ series_ticker: series }, uid);
  COPILOT_CACHE.delete(uid);
  const b = botManager.getBot(uid);
  b.lastAnalysis = null;
  b.lastMarketData = {};
  b.lastMarketInfo = `Cambiando mercado a ${series}...`;
  b.lastKalshiImportSync = 0;
  b.lastIdleSync = 0;
  recordAudit(uid, user.email, "SERIES_SWITCH", series, `Cambio rápido desde Terminal a ${series}`, clientIp(req));
  res.json({ ok: true, series_ticker: series });
});

app.post("/stop", (req, res) => {
  const user = getCurrentUser(req);
  botManager.getBot(user.id).stop();
  recordAudit(user.id, user.email, "BOT_STOP", "", "", clientIp(req));
  res.redirect(303, "/?flash_ok=Bot+detenido+correctamente");
});

app.post("/kill", async (req, res) => {
  const user = getCurrentUser(req);
  if (!hasApiKeys(getConfig(user.id))) {
    const msg = encodeURIComponent("Aún no has configurado tus claves API de Kalshi en Ajustes.");
    res.redirect(303, `/?flash_err=${msg}&go_tab=ajustes`);
    return;
  }
  await botManager.getBot(user.id).killSwitch();
  recordAudit(user.id, user.email, "KILL_SWITCH", "", "", clientIp(req));
  res.redirect(303, "/?flash_ok=Kill+Switch+ejecutado");
});

app.post("/logs/clear", (req, res) => {
  const user = getCurrentUser(req);
  clearLogs(user.id);
  res.json({ ok: true });
});

app.post("/trades/clear", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  clearTrades(user.id, cfg.mode);
  const bTr = botManager.getBot(user.id);
  bTr.dailyLossHitDay = "";
  bTr.dailyProfitHitDay = "";
  bTr.dailySpendHitDay = "";
  if (bTr.autoCloseOnlyDay) {
    bTr.closeOnly = false;
    bTr.autoCloseOnlyDay = "";
  }
  if ((bTr.pauseReason || "").includes("Límite") || (bTr.pauseReason || "").includes("Meta diaria")) {
    bTr.pauseReason = "";
  }
  res.json({ ok: true });
});

app.post("/api/manual/buy", async (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
    return;
  }
  if (!hasApiKeys(getConfig(user.id))) {
    res.status(400).json({ ok: false, error: "Primero configura tu API Key ID y Clave Privada PEM en ⚙️ Ajustes." });
    return;
  }
  const result = await botManager.getBot(user.id).manualBuy(req.body?.side, req.body?.contracts);
  if (result.ok) {
    COPILOT_CACHE.delete(user.id);
    recordAudit(
      user.id,
      user.email,
      "MANUAL_BUY",
      String(result.ticker || ""),
      `${result.filled}x ${String(result.side).toUpperCase()} @ ${result.price_cents}¢`,
      clientIp(req)
    );
  }
  res.status(result.ok ? 200 : 400).json(result);
});

app.post("/api/position/close", async (req, res) => {
  const user = getCurrentUser(req);
  if (!hasApiKeys(getConfig(user.id))) {
    res.status(400).json({ ok: false, error: "Claves API no configuradas en Ajustes." });
    return;
  }
  const ticker = String(req.body?.ticker || "").trim();
  if (!ticker) throw new HttpError(400, "Falta ticker");
  const result = await botManager.getBot(user.id).flattenPosition(ticker);
  if (result.ok) {
    COPILOT_CACHE.delete(user.id);
    botManager.getBot(user.id).lastIdleSync = 0;
    recordAudit(
      user.id,
      user.email,
      "MANUAL_CLOSE_POS",
      ticker,
      `Cerrada ${result.filled}x @ ${result.price_cents}¢ | PnL ${Number(result.pnl_usd || 0) >= 0 ? "+" : ""}${Number(result.pnl_usd || 0).toFixed(2)} USD`,
      clientIp(req)
    );
  }
  res.status(result.ok ? 200 : 400).json(result);
});

app.get("/api/analytics", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  res.json(getAnalyticsSummary(cfg.mode, user.id));
});

app.get("/api/export/trades.csv", (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const rows = getAllTradesForCsv(cfg.mode, 2000, user.id);
  const cols = ["id", "created_at", "mode", "ticker", "side", "contracts", "price_cents", "cost_usd", "pnl_usd", "status", "reason", "client_order_id"];
  const lines = [cols.join(",")];
  for (const r of rows) {
    lines.push(cols.map((c) => toCsvCell((r as any)[c])).join(","));
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="kalshi_trades_${cfg.mode}.csv"`);
  res.status(200).send(lines.join("\n"));
});

app.get("/api/push/vapid-key", (_req, res) => {
  res.json({ public_key: (process.env.VAPID_PUBLIC_KEY || "").trim() });
});

app.post("/api/push/subscribe", (req, res) => {
  const user = getCurrentUser(req);
  const endpoint = String(req.body?.endpoint || "").trim();
  const keys = req.body?.keys || {};
  if (!(endpoint && keys.p256dh && keys.auth)) {
    throw new HttpError(400, "Suscripción Web Push incompleta");
  }
  savePushSubscription(endpoint, String(keys.p256dh).trim(), String(keys.auth).trim(), user.id);
  res.json({ ok: true });
});

app.post("/api/push/unsubscribe", (req, res) => {
  getCurrentUser(req);
  if (req.body?.endpoint) {
    deletePushSubscription(String(req.body.endpoint).trim());
  }
  res.json({ ok: true });
});

const SW_JS = `self.addEventListener('push', function(event) {
  let data = { title: 'Kalshi Quant Pro', body: 'Nueva operación ejecutada', url: '/' };
  try { if (event.data) data = Object.assign(data, event.data.json()); } catch (_) {}
  event.waitUntil(self.registration.showNotification(data.title, { body: data.body, data: { url: data.url || '/' } }));
});
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  event.waitUntil(clients.openWindow((event.notification.data && event.notification.data.url) || '/'));
});`;

app.get("/sw.js", (_req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "no-cache");
  res.status(200).send(SW_JS);
});

app.post("/api/test-connection", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const mode = String(req.body?.mode || cfg.mode || "demo").trim().toLowerCase();
  if (mode !== "demo" && mode !== "live") {
    res.status(400).json({ ok: false, error: "Modo inválido (usa demo o live)." });
    return;
  }
  const apiKeyId = String(req.body?.api_key_id || cfg.api_key_id || "").trim();
  const privateKeyPem = String(req.body?.private_key_pem || "").trim() || (cfg.private_key_pem || "").trim();
  if (!apiKeyId || !privateKeyPem) {
    res.status(400).json({ ok: false, error: "Ingresa tu API Key ID y Clave Privada PEM primero." });
    return;
  }

  try {
    const client = new KalshiClient(apiKeyId, privateKeyPem, mode);
    const balance = await client.getBalance();
    res.json({ ok: true, mode, balance });
  } catch (e: any) {
    let err = e?.message || String(e);
    if (err.includes("401") || err.includes("403")) {
      err = `Kalshi rechazó las credenciales en modo ${mode.toUpperCase()}. Verifica que tus llaves correspondan a ${mode.toUpperCase()}.`;
    }
    res.status(400).json({ ok: false, error: err });
  }
});

// ================= MANUAL TRADING TERMINAL v3.0 =================

function pickActiveMarket(mkts: any[]): any | null {
  const nowMs = Date.now();
  const cands: Array<[number, any]> = [];
  for (const m of mkts || []) {
    const ts = m.close_time || m.expiration_time || "";
    const ms = Date.parse(String(ts));
    if (Number.isFinite(ms) && ms > nowMs) cands.push([ms, m]);
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a[0] - b[0]);
  return cands[0][1];
}

app.get("/api/copilot/state", async (req, res) => {
  const user = getCurrentUser(req);
  const uid = user.id;
  const now = Date.now() / 1000;
  const cached = COPILOT_CACHE.get(uid);
  if (cached && now - cached.ts < 1.5) {
    res.json(cached.data);
    return;
  }

  const cfg = getConfig(uid);
  if (!hasApiKeys(cfg)) {
    res.json({ ok: false, has_keys: false, orders: [], book: { yes: [], no: [] } });
    return;
  }

  try {
    const botInst = botManager.getBot(uid);
    const client = botInst.getClient(cfg);
    const series = (cfg.series_ticker || "KXBTC15M").trim();

    if (!botInst.running && (now - (botInst.lastIdleSync || 0) >= 3.0 || botInst.lastBalance === null)) {
      botInst.lastIdleSync = now;
      try {
        botInst.lastBalance = await client.getBalance();
      } catch {}
      try {
        await botInst.syncSettlements(client, cfg);
      } catch {}
      try {
        const realPos = await client.getOpenPositions("");
        if (realPos !== null) {
          const allowedPrefixes = ["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M", series.toUpperCase()];
          const realMap = new Map<string, (typeof realPos)[number]>();
          for (const p of realPos) {
            if (allowedPrefixes.some((pref) => p.ticker.toUpperCase().startsWith(pref))) {
              realMap.set(p.ticker, p);
            }
          }
          for (const oldTk of Object.keys(botInst.openPositions)) {
            if (!realMap.has(oldTk)) {
              const oldP = botInst.openPositions[oldTk];
              if (oldP?.tp_order_id) {
                try {
                  const odI = await client.getOrder(oldP.tp_order_id);
                  const rfI = odI.fill_count_fp ?? odI.fill_count ?? odI.filled_count ?? 0;
                  const flI = Math.trunc(Number(rfI || 0));
                  if (flI > 0) {
                    const sdI = oldP.side || "yes";
                    const enI = Math.trunc(oldP.entry_cents || 50);
                    const pxI = parseFillPriceCents(odI.average_fill_price, sdI, Math.trunc(oldP.tp_price || enI));
                    const dfI = pxI - enI;
                    const { feesUsd: feesI, netUsd: pnlI } = calcNetClosePnlUsd(enI, pxI, flI, true, false);
                    const payI = Number(((pxI * flI) / 100).toFixed(2));
                    recordTrade({
                      mode: cfg.mode,
                      ticker: oldTk,
                      side: `${sdI} (TP)`,
                      contracts: flI,
                      price_cents: pxI,
                      cost_usd: 0.0,
                      client_order_id: oldP.tp_order_id,
                      reason: `TAKE PROFIT MAKER ${dfI >= 0 ? "+" : ""}${dfI}¢ | Entrada ${enI}¢ -> Salida ${pxI}¢ | Cobro $${payI.toFixed(2)} | Fees ~$${feesI.toFixed(2)} | PnL neto ${pnlI >= 0 ? "+" : ""}${pnlI.toFixed(2)} USD`,
                      pnl_usd: pnlI,
                      user_id: uid,
                    });
                    logEvent("TRADE", `TAKE PROFIT MAKER ${dfI >= 0 ? "+" : ""}${dfI}¢ en ${oldTk} (${flI}x ${sdI.toUpperCase()} vendido @ ${pxI}¢ | PnL neto ${pnlI >= 0 ? "+" : ""}${pnlI.toFixed(2)} USD)`, uid);
                  }
                } catch {}
              }
              delete botInst.openPositions[oldTk];
              deletePosition(cfg.mode, oldTk, uid);
            }
          }
          for (const [rtk, rp] of realMap.entries()) {
            const curP = botInst.openPositions[rtk];
            if (!curP) {
              botInst.openPositions[rtk] = { side: rp.side, entry_cents: rp.entry_cents, contracts: rp.contracts, external: true };
              savePosition(cfg.mode, rtk, rp.side, rp.entry_cents, rp.contracts, { user_id: uid, is_external: true });
            } else if (curP.contracts !== rp.contracts || curP.side !== rp.side) {
              const sameSd = curP.side === rp.side;
              curP.side = rp.side;
              curP.contracts = rp.contracts;
              if (!sameSd) {
                curP.entry_cents = rp.entry_cents;
                curP.trail_armed = false;
                curP.be_armed = false;
              }
              savePosition(cfg.mode, rtk, curP.side, curP.entry_cents || rp.entry_cents, curP.contracts, {
                user_id: uid,
                tp_order_id: curP.tp_order_id || "",
                tp_price: curP.tp_price || 0,
                trail_armed: Boolean(curP.trail_armed),
                be_armed: Boolean(curP.be_armed),
                is_external: Boolean(curP.external),
              });
            }
          }
        }
      } catch {}
    }

    const mkts = (await client.getOpenMarkets(series)) || [];
    const mkt = pickActiveMarket(mkts);
    const ticker = mkt?.ticker || null;

    let yesLevels: Array<[number, number]> = [];
    let noLevels: Array<[number, number]> = [];
    let yesBid: number | null = null;
    let yesAsk: number | null = null;
    let noBid: number | null = null;
    let noAsk: number | null = null;

    if (ticker) {
      const rawOb = await client.request("GET", `/trade-api/v2/markets/${ticker}/orderbook?depth=5`);
      const obS = KalshiClient.parseOrderbookSummary(rawOb, 3);
      yesLevels = obS.yes_levels;
      noLevels = obS.no_levels;
      yesBid = obS.yes_bid;
      noBid = obS.no_bid;
      yesAsk = obS.yes_ask;
      noAsk = obS.no_ask;

      const validC = (v: any): number | null => {
        if (v === null || v === undefined) return null;
        const iv = Math.round(Number(v));
        return Number.isFinite(iv) && iv >= 1 && iv <= 99 ? iv : null;
      };
      const rawBotMd = botInst.lastMarketData || {};
      const botMd = rawBotMd.ticker === ticker ? rawBotMd : {};
      if (yesBid === null) yesBid = validC(botMd.yes_bid) ?? validC(centsFromMarket(mkt, "yes_bid", "yes_bid_dollars"));
      if (noBid === null) noBid = validC(botMd.no_bid) ?? validC(centsFromMarket(mkt, "no_bid", "no_bid_dollars"));
      if (yesAsk === null) yesAsk = validC(botMd.yes_ask) ?? validC(centsFromMarket(mkt, "yes_ask", "yes_ask_dollars"));
      if (noAsk === null) noAsk = validC(botMd.no_ask) ?? validC(centsFromMarket(mkt, "no_ask", "no_ask_dollars"));
    }

    const restingOrders: any[] = [];
    try {
      const resOrd = await client.request("GET", "/trade-api/v2/portfolio/orders?status=resting&limit=20");
      for (const o of resOrd?.orders || []) {
        const sd = String(o.side || "").toLowerCase();
        let px = sd === "yes" ? o.yes_price : o.no_price;
        if (px == null) {
          const pxD = sd === "yes" ? o.yes_price_dollars : o.no_price_dollars;
          if (pxD != null) px = Math.round(Number(pxD) * 100);
        }
        const cnt = o.remaining_count ?? o.remaining_count_fp ?? o.count ?? o.initial_count_fp ?? 0;
        restingOrders.push({
          order_id: o.order_id,
          ticker: o.ticker,
          side: sd,
          action: o.action,
          count: Math.trunc(Number(cnt)),
          price: px != null ? px : "?",
        });
      }
    } catch {}

    let targetPrice: number | null = null;
    let closeTime: string | null = null;
    if (mkt) {
      closeTime = mkt.close_time || mkt.expiration_time || null;
      for (const kSt of ["floor_strike", "cap_strike", "strike_price"]) {
        if (mkt[kSt] != null && Number.isFinite(Number(mkt[kSt]))) {
          targetPrice = Number(mkt[kSt]);
          break;
        }
      }
      if (targetPrice === null) {
        const txtM = `${mkt.title || ""} ${mkt.subtitle || ""} ${mkt.yes_sub_title || ""}`;
        const mSt = txtM.match(/\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?)/);
        if (mSt) targetPrice = Number(mSt[1].replace(/,/g, ""));
      }
    }

    const sUp = series.toUpperCase();
    const assetLbl = sUp.includes("ETH") ? "ETH" : sUp.includes("SOL") ? "SOL" : sUp.includes("XRP") ? "XRP" : "BTC";

    const pastKey = `${cfg.mode}::${sUp}`;
    const pastCached = PAST_CACHE.get(pastKey);
    let pastResults: string[] = [];
    if (pastCached && now - pastCached.ts < 30.0) {
      pastResults = pastCached.data;
    } else {
      try {
        const qPast = new URLSearchParams({ series_ticker: series, status: "settled", limit: "12" }).toString();
        const resPast = await client.request("GET", `/trade-api/v2/markets?${qPast}`);
        const settledMkts = [...(resPast?.markets || [])];
        settledMkts.sort((a, b) =>
          String(b.close_time || b.expiration_time || "").localeCompare(String(a.close_time || a.expiration_time || ""))
        );
        for (const sm of settledMkts) {
          const rVal = String(sm.result || "").toLowerCase();
          if (rVal === "yes" || rVal === "no") pastResults.push(rVal);
          if (pastResults.length >= 5) break;
        }
        pastResults.reverse();
      } catch {}
      PAST_CACHE.set(pastKey, { ts: now, data: pastResults });
    }

    const payload = {
      ok: true,
      has_keys: true,
      balance: botInst.lastBalance,
      ticker,
      asset: assetLbl,
      target_price: targetPrice,
      close_time: closeTime,
      past_results: pastResults,
      yes_bid: yesBid,
      yes_ask: yesAsk,
      no_bid: noBid,
      no_ask: noAsk,
      book: { yes: yesLevels, no: noLevels },
      orders: restingOrders,
    };
    if (ticker) COPILOT_CACHE.set(uid, { ts: now, data: payload });
    res.json(payload);
  } catch (e: any) {
    res.json({ ok: false, error: e?.message || String(e), orders: [], book: { yes: [], no: [] } });
  }
});

app.post("/api/manual/order", async (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
    return;
  }
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Primero configura tus claves API en ⚙️ Ajustes." });
    return;
  }
  if (cfg.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    res.status(403).json({ ok: false, error: "Modo LIVE bloqueado por ALLOW_LIVE_TRADING." });
    return;
  }

  const body = req.body || {};
  const side = String(body.side || "yes").toLowerCase() as "yes" | "no";
  if (side !== "yes" && side !== "no") {
    res.status(400).json({ ok: false, error: "Lado inválido (yes/no)." });
    return;
  }

  try {
    const orderType = String(body.order_type || "ioc").toLowerCase();
    if (orderType !== "ioc" && orderType !== "limit") {
      res.status(400).json({ ok: false, error: "Tipo de orden inválido." });
      return;
    }
    const contracts = Math.max(1, Math.min(100, Math.trunc(Number(body.contracts || 1))));
    const limitCents = body.limit_cents;
    const autoTp = Math.max(0, Math.min(80, Math.trunc(Number(body.auto_tp_cents || 0))));
    const botInst = botManager.getBot(user.id);
    const client = botInst.getClient(cfg);
    const series = (cfg.series_ticker || "KXBTC15M").trim();
    const mkts = (await client.getOpenMarkets(series)) || [];
    const mkt = pickActiveMarket(mkts);
    if (!mkt?.ticker) {
      res.status(404).json({ ok: false, error: "No hay mercado activo disponible." });
      return;
    }
    const ticker = mkt.ticker;

    const rawOb = await client.request("GET", `/trade-api/v2/markets/${ticker}/orderbook?depth=5`);
    const obS = KalshiClient.parseOrderbookSummary(rawOb, 3);
    const rawMd = botInst.lastMarketData || {};
    const botMd = rawMd.ticker === ticker ? rawMd : {};
    const bestYesBid = obS.yes_bid ?? botMd.yes_bid ?? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars");
    const bestNoBid = obS.no_bid ?? botMd.no_bid ?? centsFromMarket(mkt, "no_bid", "no_bid_dollars");

    const prevPos = botInst.openPositions[ticker];
    if (prevPos && prevPos.side !== side) {
      res.status(400).json({
        ok: false,
        error: `Ya tienes posición ${prevPos.side.toUpperCase()} abierta en ${ticker}. Ciérrala antes de operar el lado opuesto.`,
      });
      return;
    }

    let price: number | null = null;
    if (orderType === "limit") {
      if (limitCents !== undefined && limitCents !== null && String(limitCents).trim() !== "") {
        price = Math.trunc(Number(limitCents));
      } else {
        const baseBid = side === "yes" ? bestYesBid : bestNoBid;
        price = baseBid !== null ? Math.min(99, Math.trunc(baseBid) + 1) : null;
      }
    } else {
      if (side === "yes") {
        price = bestNoBid !== null ? 100 - Math.trunc(bestNoBid) : (botMd.yes_ask ?? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars"));
      } else {
        price = bestYesBid !== null ? 100 - Math.trunc(bestYesBid) : (botMd.no_ask ?? centsFromMarket(mkt, "no_ask", "no_ask_dollars"));
      }
    }

    if (price === null || price < 1 || price > 99) {
      res.status(400).json({ ok: false, error: "Sin precio de mercado en vivo disponible. Intenta de nuevo en unos segundos." });
      return;
    }

    const estCost = (price / 100) * contracts;
    const bal = await client.getBalance();
    if (bal !== null && estCost > bal * 0.95) {
      res.status(400).json({ ok: false, error: `Saldo insuficiente ($${bal.toFixed(2)}) para esta orden ($${estCost.toFixed(2)}).` });
      return;
    }
    const todaySp = getTodaySpend(cfg.mode, user.id);
    if (todaySp + estCost > Number(cfg.max_daily_spend_usd)) {
      res.status(400).json({
        ok: false,
        error: `Orden bloqueada por límite diario ($${todaySp.toFixed(2)} + $${estCost.toFixed(2)} > $${Number(cfg.max_daily_spend_usd).toFixed(2)}).`,
      });
      return;
    }

    const orderRes =
      orderType === "limit"
        ? await client.placeRestingBuyOrder(ticker, side, contracts, price)
        : await client.placeLimitOrder(ticker, side, contracts, price);

    const rawResp = orderRes?.response || orderRes || {};
    const orderObj = rawResp.order || rawResp;
    const rawFilled = orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? orderObj.taker_fill_count ?? 0;
    const filled = Math.trunc(Number(rawFilled || 0));
    if (orderType !== "limit" && filled <= 0) {
      res.status(400).json({ ok: false, error: `Orden IOC no llenada en ${ticker} @ ${price}¢.` });
      return;
    }
    if (filled > 0) {
      price = parseFillPriceCents(orderObj.average_fill_price, side, price);
    }

    COPILOT_CACHE.delete(user.id);
    const modeStr = cfg.mode.toLowerCase();
    const modeLbl = modeStr === "live" ? "REAL" : "DEMO";
    const costUsdVal = Number((((filled > 0 ? filled : contracts) * price) / 100).toFixed(2));
    let tpPlaced: number | null = null;

    if (filled > 0) {
      const logMsg = `COMPRA ${modeLbl} ${filled}x ${side.toUpperCase()} en ${ticker} @ ${price}¢ ($${costUsdVal.toFixed(2)}) | Manual ${orderType.toUpperCase()}`;
      logEvent("TRADE", logMsg, user.id);
      recordTrade({
        mode: modeStr,
        ticker,
        side,
        price_cents: price,
        contracts: filled,
        cost_usd: costUsdVal,
        reason: `Manual Terminal v3.0 (${orderType.toUpperCase()})`,
        client_order_id: String(orderObj.client_order_id || orderObj.order_id || ""),
        pnl_usd: 0.0,
        user_id: user.id,
      });

      const cur = botInst.openPositions[ticker];
      if (cur && cur.side === side) {
        const oldCt = cur.contracts;
        const oldPx = cur.entry_cents;
        const newCt = oldCt + filled;
        cur.contracts = newCt;
        cur.entry_cents = Math.round((oldCt * oldPx + filled * price) / Math.max(1, newCt));
        cur.trail_armed = false;
        cur.be_armed = false;
      } else {
        botInst.openPositions[ticker] = { side, entry_cents: price, contracts: filled };
      }

      const pMem = botInst.openPositions[ticker];
      if (pMem?.tp_order_id) {
        await client.cancelOrder(pMem.tp_order_id);
        delete pMem.tp_order_id;
        delete pMem.tp_price;
        savePosition(modeStr, ticker, pMem.side, pMem.entry_cents, pMem.contracts, { user_id: user.id });
        await new Promise((r) => setTimeout(r, 300));
      } else if (pMem) {
        savePosition(modeStr, ticker, pMem.side, pMem.entry_cents, pMem.contracts, { user_id: user.id });
      }

      if (autoTp > 0) {
        const tpQty = pMem ? pMem.contracts : filled;
        const tpBase = pMem ? pMem.entry_cents : price;
        const tpPrice = Math.min(99, tpBase + autoTp);
        try {
          const tpRes = await client.placeRestingSellOrder(ticker, side, tpQty, tpPrice);
          tpPlaced = tpPrice;
          const tpOid = tpRes?.order_id;
          if (pMem && tpOid) {
            pMem.tp_order_id = tpOid;
            pMem.tp_price = tpPlaced;
            savePosition(modeStr, ticker, pMem.side, pMem.entry_cents, pMem.contracts, {
              user_id: user.id,
              tp_order_id: tpOid,
              tp_price: tpPlaced,
            });
          }
          logEvent("INFO", `TP Maker colocado en libro: ${tpQty}x ${side.toUpperCase()} en ${ticker} @ ${tpPlaced}¢`, user.id);
        } catch (tpEx: any) {
          logEvent("WARN", `No se pudo colocar Auto-TP en ${ticker}: ${tpEx?.message || tpEx}`, user.id);
        }
      }
    } else {
      logEvent("INFO", `Orden Limit Maker colocada: ${contracts}x ${side.toUpperCase()} en ${ticker} @ ${price}¢ (pendiente en libro)`, user.id);
    }

    recordAudit(user.id, user.email, "MANUAL_ORDER", ticker, `${orderType.toUpperCase()} ${contracts}x ${side.toUpperCase()} @ ${price}¢ (filled=${filled}, tp=${tpPlaced})`, clientIp(req));
    res.json({
      ok: true,
      ticker,
      side,
      order_type: orderType,
      price_cents: price,
      contracts,
      filled,
      tp_cents: tpPlaced,
      cost_usd: Number(((filled * price) / 100).toFixed(2)),
    });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/manual/cancel-order", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const oid = String(req.body?.order_id || "").trim();
  if (!oid || !hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Orden o claves inválidas." });
    return;
  }
  try {
    const b = botManager.getBot(user.id);
    const client = b.getClient(cfg);
    await client.cancelOrder(oid);
    for (const [tk, p] of Object.entries(b.openPositions)) {
      if (p.tp_order_id === oid) {
        delete p.tp_order_id;
        delete p.tp_price;
        savePosition(cfg.mode, tk, p.side, p.entry_cents, p.contracts, {
          user_id: user.id,
          trail_armed: Boolean(p.trail_armed),
          be_armed: Boolean(p.be_armed),
          is_external: Boolean(p.external),
        });
      }
    }
    COPILOT_CACHE.delete(user.id);
    recordAudit(user.id, user.email, "MANUAL_CANCEL_ORDER", oid, "", clientIp(req));
    logEvent("INFO", `Orden manual cancelada en Kalshi (${oid.slice(0, 10)}...)`, user.id);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/manual/cancel-all", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  if (!hasApiKeys(cfg)) {
    res.status(400).json({ ok: false, error: "Claves API no configuradas." });
    return;
  }
  try {
    const b = botManager.getBot(user.id);
    const client = b.getClient(cfg);
    const canceled = await client.cancelAllOrders();
    for (const [tk, p] of Object.entries(b.openPositions)) {
      if (p.tp_order_id) {
        delete p.tp_order_id;
        delete p.tp_price;
        savePosition(cfg.mode, tk, p.side, p.entry_cents, p.contracts, {
          user_id: user.id,
          trail_armed: Boolean(p.trail_armed),
          be_armed: Boolean(p.be_armed),
          is_external: Boolean(p.external),
        });
      }
    }
    COPILOT_CACHE.delete(user.id);
    recordAudit(user.id, user.email, "MANUAL_CANCEL_ALL", "", `${canceled} órdenes canceladas`, clientIp(req));
    logEvent("INFO", `Canceladas ${canceled} órdenes pendientes desde Terminal v3.0`, user.id);
    res.json({ ok: true, canceled });
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e?.message || String(e) });
  }
});

async function buildLiveAiContext(userId: number) {
  const cfg = getConfig(userId);
  const botInst = botManager.getBot(userId);
  const series = (cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const [asset, , , krakenPair] = assetFromSeries(series);
  const [[, candles], [compositePrice]] = await Promise.all([
    fetchCandles1m(series, 60),
    fetchCompositeUsdSpot(asset, krakenPair),
  ]);

  if (compositePrice && compositePrice > 0 && candles.length > 0) {
    const last = candles[candles.length - 1];
    last.high = Math.max(last.high, compositePrice);
    last.low = Math.min(last.low, compositePrice);
  }

  const closes = candles.map((c) => c.close);
  const spotPrice = compositePrice && compositePrice > 0 ? compositePrice : closes[closes.length - 1];
  const ema5 = ema(closes.slice(-20), 5);
  const ema15 = ema(closes.slice(-30), 15);
  const rsi = rsiCalc(closes, 14);
  const atrPct = atrPctCalc(candles, 14);
  const [, , , bbPos] = bollingerCalc(closes, 20, 2.0);
  const [vwap, volRatio] = vwapAndVolume(candles, 20);
  const c3 = closes.length >= 4 ? closes[closes.length - 4] : closes[0];
  const c15 = closes.length >= 16 ? closes[closes.length - 16] : closes[0];
  const chg3mPct = c3 ? ((spotPrice - c3) / c3) * 100 : 0;
  const chg15mPct = c15 ? ((spotPrice - c15) / c15) * 100 : 0;
  const ctx60m = preRoundContext(candles, closes);

  const emaGapPct = ema15 ? ((ema5 - ema15) / ema15) * 100 : 0;
  let regime = "RANGO LATERAL";
  if (Math.abs(emaGapPct) >= 0.08 || Math.abs(chg15mPct) >= 0.35) {
    regime = emaGapPct > 0 ? "TENDENCIA ALCISTA" : "TENDENCIA BAJISTA";
  } else if (atrPct < Number(cfg.min_atr_pct ?? 0.04)) {
    regime = "MERCADO MUERTO";
  }

  let ticker = "";
  let targetPrice: number | null = null;
  let yesIsAbove: boolean | null = true;
  let minutesLeft = Math.max(0.5, 15 - ((new Date().getMinutes() % 15) + new Date().getSeconds() / 60));
  let yesBid: number | null = null;
  let yesAsk: number | null = null;
  let noBid: number | null = null;
  let noAsk: number | null = null;
  let marketSource: "kalshi_live" | "spot_preview" = "spot_preview";
  let client: KalshiClient | null = null;

  if (hasApiKeys(cfg)) {
    try {
      client = botInst.getClient(cfg);
      const mkts = (await client.getOpenMarkets(series)) || [];
      const mkt = pickActiveMarket(mkts);
      if (mkt?.ticker) {
        ticker = mkt.ticker;
        targetPrice = extractTargetPrice(mkt);
        yesIsAbove = marketYesIsAbove(mkt);
        const closeMs = Date.parse(String(mkt.close_time || mkt.expiration_time || ""));
        if (Number.isFinite(closeMs)) {
          minutesLeft = Math.max(0.1, (closeMs - Date.now()) / 60000);
        }
        const rawOb = await client.request("GET", `/trade-api/v2/markets/${ticker}/orderbook?depth=5`);
        const obS = KalshiClient.parseOrderbookSummary(rawOb, 3);
        yesBid = obS.yes_bid ?? centsFromMarket(mkt, "yes_bid", "yes_bid_dollars");
        noBid = obS.no_bid ?? centsFromMarket(mkt, "no_bid", "no_bid_dollars");
        yesAsk = obS.yes_ask ?? centsFromMarket(mkt, "yes_ask", "yes_ask_dollars");
        noAsk = obS.no_ask ?? centsFromMarket(mkt, "no_ask", "no_ask_dollars");
        if (targetPrice && targetPrice > 0 && yesIsAbove !== null) {
          marketSource = "kalshi_live";
        }
      }
    } catch {}
  }

  if (marketSource === "spot_preview" && (!targetPrice || targetPrice <= 0)) {
    const refIdx = Math.max(0, candles.length - Math.max(1, Math.round(15 - minutesLeft) + 1));
    targetPrice = candles[refIdx]?.open || candles[0]?.open || spotPrice;
    yesIsAbove = true;
    ticker = `${series}-PREVIEW`;
  }

  const spreadYes = yesAsk !== null && yesBid !== null ? yesAsk - yesBid : 0;
  const spreadNo = noAsk !== null && noBid !== null ? noAsk - noBid : 0;
  const spreadCents = yesBid !== null && noBid !== null ? Math.max(0, spreadYes, spreadNo) : 0;

  const probModels = computeAllProbModels({
    price: spotPrice,
    targetPrice,
    candles,
    minutesLeft,
    yesIsAbove: yesIsAbove !== false,
    ema5,
    ema15,
    vwap,
    rsi,
    atrPct,
    bbPos,
    chg3mPct,
    chg15mPct,
    yesAsk,
    yesBid,
    noAsk,
    noBid,
    activeModel: cfg.prob_model || "ensemble",
  });

  const openPosRaw = ticker && botInst.openPositions[ticker] ? botInst.openPositions[ticker] : null;
  const ctx: AiMarketContext = {
    ticker,
    series_ticker: series,
    asset,
    spot_price: spotPrice,
    target_price: targetPrice,
    yes_is_above: yesIsAbove,
    minutes_left: minutesLeft,
    yes_bid: yesBid,
    yes_ask: yesAsk,
    no_bid: noBid,
    no_ask: noAsk,
    spread_cents: spreadCents,
    ema5,
    ema15,
    rsi,
    atr_pct: atrPct,
    bb_pos: bbPos,
    vwap,
    vol_ratio: volRatio,
    chg_3m_pct: chg3mPct,
    chg_15m_pct: chg15mPct,
    regime,
    macro_60m_label: ctx60m.label,
    macro_60m_score: ctx60m.score,
    prob_models: probModels,
    recent_candles: candles.slice(-10).map((c) => ({
      close: c.close,
      high: c.high,
      low: c.low,
      volume: c.volume,
    })),
    open_position: openPosRaw
      ? { side: openPosRaw.side, entry_cents: openPosRaw.entry_cents, contracts: openPosRaw.contracts }
      : null,
  };

  return { ctx, cfg, botInst, marketSource, client };
}

function serializeAiContext(ctx: AiMarketContext) {
  return {
    ticker: ctx.ticker,
    series_ticker: ctx.series_ticker,
    asset: ctx.asset,
    spot_price: ctx.spot_price,
    target_price: ctx.target_price,
    minutes_left: Number(ctx.minutes_left.toFixed(2)),
    yes_ask: ctx.yes_ask,
    no_ask: ctx.no_ask,
    yes_bid: ctx.yes_bid,
    no_bid: ctx.no_bid,
    spread_cents: ctx.spread_cents,
    regime: ctx.regime,
    rsi: Number(ctx.rsi.toFixed(1)),
    atr_pct: Number(ctx.atr_pct.toFixed(3)),
    prob_models: ctx.prob_models,
  };
}

app.get("/api/candles", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const botInst = botManager.getBot(user.id);
  const rawSeries = String(req.query.series || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  const series = ["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"].includes(rawSeries)
    ? rawSeries
    : cfg.series_ticker || "KXBTC15M";
  const limit = Math.max(30, Math.min(240, Math.trunc(Number(req.query.limit || 120))));

  try {
    const [asset, , , krakenPair] = assetFromSeries(series);
    const [[, candles], [compositeSpot, sourcesCount]] = await Promise.all([
      fetchCandles1m(series, limit),
      fetchCompositeUsdSpot(asset, krakenPair),
    ]);
    if (compositeSpot && compositeSpot > 0 && candles.length > 0) {
      const last = candles[candles.length - 1];
      last.close = compositeSpot;
      last.high = Math.max(last.high, compositeSpot);
      last.low = Math.min(last.low, compositeSpot);
    }

    const closes = candles.map((c) => c.close);
    const ema5Arr = emaSeries(closes, 5);
    const ema15Arr = emaSeries(closes, 15);
    const vwapArr = vwapSeries(candles, 20);
    const rsiArr = rsiSeries(closes, 14);
    const spot = compositeSpot && compositeSpot > 0 ? compositeSpot : closes[closes.length - 1];

    const lastAn = botInst.lastAnalysis;
    const lastMd = botInst.lastMarketData || {};
    const ticker = lastMd.ticker && String(lastMd.ticker).toUpperCase().startsWith(series) ? String(lastMd.ticker) : `${series}-PREVIEW`;
    const minutesLeft =
      lastMd.ticker && String(lastMd.ticker).toUpperCase().startsWith(series) && lastMd.minutes_left != null
        ? Number(lastMd.minutes_left)
        : Math.max(0.5, 15 - ((new Date().getMinutes() % 15) + new Date().getSeconds() / 60));
    let targetPrice =
      lastAn && lastAn.asset === asset && lastAn.target_price ? Number(lastAn.target_price) : null;
    if (!targetPrice && candles.length > 0) {
      const blockStartSec = Math.floor(Date.now() / 1000 / 900) * 900;
      const blockCandle = candles.find((c) => Number(c.ts || 0) >= blockStartSec) || candles[Math.max(0, candles.length - 15)];
      if (blockCandle?.open) targetPrice = Number(blockCandle.open);
    }

    const firstTs = candles[0]?.ts || 0;
    const recentTrades = getRecentTrades(40, user.id, cfg.mode)
      .filter((t) => String(t.ticker || "").toUpperCase().startsWith(series))
      .map((t) => {
        const tsSec = Math.floor(Date.parse(t.created_at) / 1000 / 60) * 60;
        return {
          time: tsSec,
          side: t.side,
          price_cents: t.price_cents,
          contracts: t.contracts,
          pnl_usd: t.pnl_usd,
          ticker: t.ticker,
        };
      })
      .filter((m) => Number.isFinite(m.time) && m.time >= firstTs);

    res.json({
      ok: true,
      series,
      asset,
      spot,
      sources_count: sourcesCount,
      ticker,
      target_price: targetPrice,
      minutes_left: Number(minutesLeft.toFixed(2)),
      candles: candles.map((c, idx) => ({
        time: Number(c.ts || 0),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        ema5: Number((ema5Arr[idx] ?? c.close).toFixed(spot < 10 ? 4 : 2)),
        ema15: Number((ema15Arr[idx] ?? c.close).toFixed(spot < 10 ? 4 : 2)),
        vwap: Number((vwapArr[idx] ?? c.close).toFixed(spot < 10 ? 4 : 2)),
        rsi: Number((rsiArr[idx] ?? 50).toFixed(1)),
      })),
      markers: recentTrades,
    });
  } catch (e: any) {
    res.status(503).json({ ok: false, error: e?.message || String(e) });
  }
});

app.get("/api/prob-models/live", async (req, res) => {
  const user = getCurrentUser(req);
  try {
    const { ctx, cfg, marketSource } = await buildLiveAiContext(user.id);
    res.json({
      ok: true,
      prob_model: cfg.prob_model || "ensemble",
      market_source: marketSource,
      context: serializeAiContext(ctx),
    });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.post("/api/ai/predict", async (req, res) => {
  const user = getCurrentUser(req);
  let builtCtx: AiMarketContext | null = null;
  let builtSource = "spot_preview";
  try {
    const { ctx, marketSource } = await buildLiveAiContext(user.id);
    builtCtx = ctx;
    builtSource = marketSource;
    const prediction = await runGeminiMarketPrediction(ctx, {
      forceRefresh: Boolean(req.body?.force),
    });
    res.json({
      ok: true,
      market_source: marketSource,
      prediction,
      context: serializeAiContext(ctx),
    });
  } catch (e: any) {
    res.status(503).json({
      ok: false,
      model: "gemini-4-hydrogen",
      market_source: builtSource,
      context: builtCtx ? serializeAiContext(builtCtx) : null,
      error: e?.message || String(e),
    });
  }
});

app.post("/api/ai/trade", async (req, res) => {
  const user = getCurrentUser(req);
  if (!isSubscriptionActive(user)) {
    res.status(402).json({ ok: false, error: "Suscripción vencida. Renueva tu plan para operar." });
    return;
  }
  const cfgCheck = getConfig(user.id);
  if (!hasApiKeys(cfgCheck)) {
    res.status(400).json({ ok: false, error: "Primero configura tu API Key ID y Clave Privada PEM en Ajustes." });
    return;
  }
  if (cfgCheck.mode === "live" && process.env.ALLOW_LIVE_TRADING !== "1") {
    res.status(403).json({ ok: false, error: "Trading LIVE bloqueado por ALLOW_LIVE_TRADING." });
    return;
  }

  try {
    const { ctx, cfg, botInst, marketSource, client } = await buildLiveAiContext(user.id);
    if (marketSource !== "kalshi_live" || !client || !ctx.ticker || !ctx.target_price) {
      res.status(400).json({ ok: false, error: "No hay mercado binario activo en Kalshi para ejecutar orden IA." });
      return;
    }

    const prediction = await runGeminiMarketPrediction(ctx, { forceRefresh: true });
    const minConf = Math.max(40, Math.min(95, Math.trunc(Number(cfg.ai_min_confidence ?? 65))));

    if (prediction.decision === "wait") {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Gemini recomienda ESPERAR: ${prediction.reasoning}`,
      });
      return;
    }
    if (prediction.confidence < minConf) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Confianza IA (${prediction.confidence}%) por debajo del mínimo configurado (${minConf}%).`,
      });
      return;
    }

    const side = prediction.decision;
    const prevPos = botInst.openPositions[ctx.ticker];
    if (prevPos && prevPos.side !== side) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Posición opuesta (${prevPos.side.toUpperCase()}) abierta en ${ctx.ticker}. Ciérrala antes de invertir dirección.`,
      });
      return;
    }

    const askPx = side === "yes" ? ctx.yes_ask : ctx.no_ask;
    if (!askPx || askPx < cfg.min_price_cents || askPx > cfg.max_price_cents) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Precio Ask ${side.toUpperCase()} (${askPx ?? "--"}¢) fuera de rango (${cfg.min_price_cents}¢–${cfg.max_price_cents}¢).`,
      });
      return;
    }
    if (ctx.spread_cents > cfg.max_spread_cents) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Spread (${ctx.spread_cents}¢) supera el máximo permitido (${cfg.max_spread_cents}¢).`,
      });
      return;
    }

    const selEdge = side === "yes" ? prediction.edge_yes_cents : prediction.edge_no_cents;
    if (selEdge < Number(cfg.min_edge_cents ?? 5)) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Ventaja IA (+${selEdge.toFixed(1)}¢) menor que Edge mínimo (${cfg.min_edge_cents}¢).`,
      });
      return;
    }

    const bal = await client.getBalance();
    const todaySp = getTodaySpend(cfg.mode, user.id);
    const remainingDaily = Math.max(0, Number(cfg.max_daily_spend_usd) - todaySp);
    const chosenProb = side === "yes" ? prediction.fair_prob_yes : 1 - prediction.fair_prob_yes;
    const baseCt = Math.max(1, Math.trunc(Number(cfg.contracts_per_trade ?? 1)));
    const kellyCt = Number(cfg.use_kelly ?? 1)
      ? computeKellyContracts(chosenProb, askPx, bal || 0, Number(cfg.kelly_fraction ?? 0.25), baseCt, Number(cfg.max_daily_spend_usd), remainingDaily)
      : baseCt;
    const qty = Math.max(1, Math.min(100, Math.round(kellyCt * prediction.suggested_contracts_mult)));
    const estCost = ((qty * askPx) / 100) + (qty * kalshiTakerFeeCents(askPx)) / 100;

    if (todaySp + estCost > Number(cfg.max_daily_spend_usd)) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Límite de gasto diario alcanzado ($${todaySp.toFixed(2)} / $${Number(cfg.max_daily_spend_usd).toFixed(2)}).`,
      });
      return;
    }
    if (bal !== null && estCost > bal * 0.95) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Saldo insuficiente ($${bal.toFixed(2)}) para ${qty}x @ ${askPx}¢.`,
      });
      return;
    }

    const orderRes = await client.placeLimitOrder(ctx.ticker, side, qty, askPx);
    const rawResp = orderRes?.response || orderRes || {};
    const orderObj = rawResp.order || rawResp;
    const rawFilled = orderObj.fill_count_fp ?? orderObj.fill_count ?? orderObj.filled_count ?? orderObj.taker_fill_count ?? 0;
    const filled = Math.trunc(Number(rawFilled || 0));
    if (filled <= 0) {
      res.json({
        ok: false,
        executed: false,
        prediction,
        error: `Orden IA IOC no llenada en ${ctx.ticker} @ ${askPx}¢.`,
      });
      return;
    }

    const fillPx = parseFillPriceCents(orderObj.average_fill_price, side, askPx);
    const costUsd = Number(((filled * fillPx) / 100).toFixed(2));
    COPILOT_CACHE.delete(user.id);

    logEvent(
      "TRADE",
      `IA GEMINI ${cfg.mode.toUpperCase()} ${filled}x ${side.toUpperCase()} en ${ctx.ticker} @ ${fillPx}¢ ($${costUsd.toFixed(2)}) | Conf ${prediction.confidence}% | ${prediction.reasoning}`,
      user.id
    );
    recordTrade({
      mode: cfg.mode,
      ticker: ctx.ticker,
      side,
      price_cents: fillPx,
      contracts: filled,
      cost_usd: costUsd,
      reason: `IA Gemini (${prediction.confidence}% conf · +${selEdge.toFixed(1)}¢ EV) | ${prediction.reasoning}`,
      client_order_id: String(orderObj.client_order_id || orderObj.order_id || ""),
      pnl_usd: 0,
      user_id: user.id,
    });

    const cur = botInst.openPositions[ctx.ticker];
    if (cur && cur.side === side) {
      const newCt = cur.contracts + filled;
      cur.entry_cents = Math.round((cur.contracts * cur.entry_cents + filled * fillPx) / Math.max(1, newCt));
      cur.contracts = newCt;
    } else {
      botInst.openPositions[ctx.ticker] = { side, entry_cents: fillPx, contracts: filled };
    }
    const pos = botInst.openPositions[ctx.ticker];
    savePosition(cfg.mode, ctx.ticker, pos.side, pos.entry_cents, pos.contracts, { user_id: user.id });

    recordAudit(
      user.id,
      user.email,
      "AI_GEMINI_TRADE",
      ctx.ticker,
      `${filled}x ${side.toUpperCase()} @ ${fillPx}¢ (${prediction.confidence}% conf)`,
      clientIp(req)
    );

    res.json({
      ok: true,
      executed: true,
      ticker: ctx.ticker,
      side,
      filled,
      price_cents: fillPx,
      cost_usd: costUsd,
      prediction,
    });
  } catch (e: any) {
    res.status(503).json({
      ok: false,
      executed: false,
      model: "gemini-4-hydrogen",
      error: e?.message || String(e),
    });
  }
});

app.post("/api/backtest", async (req, res) => {
  const user = getCurrentUser(req);
  const cfg = getConfig(user.id);
  const series = String(req.body?.series_ticker || cfg.series_ticker || "KXBTC15M").trim().toUpperCase();
  if (!["KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"].includes(series)) {
    res.status(400).json({ ok: false, error: "Serie inválida." });
    return;
  }
  const hours = Math.max(4, Math.min(48, Math.trunc(Number(req.body?.hours || 24))));
  const fixedCt = Math.max(0, Math.min(10, Math.trunc(Number(req.body?.contracts ?? 1))));
  try {
    const result = await runPresetsBacktest(series, cfg, hours, fixedCt);
    res.json(result);
  } catch (e: any) {
    res.status(400).json({ ok: false, error: e?.message || String(e) });
  }
});

// Error handler matching FastAPI exception handler
app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    const reqPath = req.path || "";
    if (reqPath.startsWith("/api/")) {
      res.status(err.statusCode).json({ detail: err.message, ok: false, error: err.message });
      return;
    }
    if (err.statusCode === 401) {
      res.redirect(303, "/login");
      return;
    }
    const msg = encodeURIComponent(err.message || "Ocurrió un error inesperado.");
    if (err.statusCode === 402) {
      res.redirect(303, `/?flash_err=${msg}&open_pay=1`);
      return;
    }
    const target = reqPath.startsWith("/admin") ? "/admin" : "/";
    res.redirect(303, `${target}?flash_err=${msg}`);
    return;
  }
  console.error("[Server Error]", err);
  if (req.path.startsWith("/api/")) {
    res.status(500).json({ ok: false, error: "Internal server error" });
    return;
  }
  res.status(500).send("Error interno del servidor.");
});

const PORT = Number(process.env.PORT || 3000);
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Kalshi Quant Pro server listening on http://0.0.0.0:${PORT}`);
});

function gracefulShutdown(signal: string) {
  console.log(`[Server] Received ${signal}, flushing state and closing gracefully...`);
  for (const uid of botManager.runningIds()) {
    botManager.getBot(uid).stop(`Servidor reiniciando (${signal}).`, false);
  }
  flushDbToDisk();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => {
    flushDbToDisk();
    process.exit(0);
  }, 4000).unref();
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
