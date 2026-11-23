import asyncio
from html import escape as _esc
import csv
import hashlib
import hmac
import io
import os
from fastapi import FastAPI, Request, Form, Depends, HTTPException
from fastapi.responses import HTMLResponse, RedirectResponse, JSONResponse, Response
from fastapi.templating import Jinja2Templates
from database import (
    init_db,
    authenticate_user,
    create_user,
    get_user_by_id,
    list_users,
    is_subscription_active,
    subscription_days_left,
    extend_user_subscription,
    set_user_active,
    get_config,
    save_config,
    get_recent_trades,
    clear_trades,
    get_recent_logs,
    clear_logs,
    get_today_spend,
    get_analytics_summary,
    get_all_trades_for_csv,
    save_push_subscription,
    delete_push_subscription,
    record_audit,
    get_audit_logs,
    reset_user_password,
    delete_user_completely,
)
from bot_engine import bot_manager


def get_app_version() -> str:
    try:
        with open("version.txt", "r", encoding="utf-8") as f:
            return f.read().strip() or "3.0-SaaS"
    except Exception:
        return "3.0-SaaS"


ADMIN_PASS = (os.getenv("ADMIN_PASS") or "").strip()
if len(ADMIN_PASS) < 12:
    raise RuntimeError("ADMIN_PASS debe tener al menos 12 caracteres.")

SECRET_KEY = (os.getenv("SECRET_KEY") or ADMIN_PASS).encode("utf-8")
FREE_TRIAL_DAYS = int(os.getenv("FREE_TRIAL_DAYS", "0") or 0)

init_db()
app = FastAPI(title="Kalshi Quant Pro SaaS")


@app.on_event("startup")
async def _resume_active_bots_on_startup():
    from database import log_event as _log_boot
    for u in list_users():
        if not is_subscription_active(u):
            continue
        cfg = get_config(u["id"])
        if int(cfg.get("auto_running") or 0) != 1 or not _has_api_keys(cfg):
            continue
        if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
            continue
        b = bot_manager.get_bot(u["id"])
        if not b.running:
            b.start(persist=False)
            _log_boot("INFO", "🔄 Bot reanudado automáticamente tras reinicio del servidor.", user_id=u["id"])
templates = Jinja2Templates(directory="templates")

from urllib.parse import quote as _url_quote

@app.exception_handler(HTTPException)
async def _pretty_http_exception_handler(request: Request, exc: HTTPException):
    path = request.url.path or ""
    if path.startswith("/api/"):
        return JSONResponse({"detail": exc.detail, "ok": False, "error": str(exc.detail)}, status_code=exc.status_code)
    if exc.status_code == 401:
        return RedirectResponse("/login", status_code=303)
    msg = _url_quote(str(exc.detail or "Ocurrió un error inesperado."))
    if exc.status_code == 402:
        return RedirectResponse(f"/?flash_err={msg}&open_pay=1", status_code=303)
    target = "/admin" if path.startswith("/admin") else "/"
    return RedirectResponse(f"{target}?flash_err={msg}", status_code=303)




_LOGIN_FAILS: dict[str, list[float]] = {}

def _is_https(request: Request) -> bool:
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "").lower()
    return proto == "https"

def _client_ip(request: Request) -> str:
    xff = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    if xff:
        return xff
    return request.client.host if request.client else ""


def _sign_session(user_id: int) -> str:
    import time as _t
    uid_str = str(int(user_id))
    exp = str(int(_t.time()) + 60 * 60 * 24 * 14)
    u = get_user_by_id(int(user_id))
    pw_tag = str((u or {}).get("password_hash") or "")[-12:]
    payload = f"{uid_str}.{exp}"
    sig = hmac.new(SECRET_KEY, f"session::{payload}::{pw_tag}".encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def _verify_session(cookie_val: str) -> int | None:
    import time as _t
    if not cookie_val:
        return None
    parts = cookie_val.split(".")
    if len(parts) != 3:
        return None
    uid_str, exp_str, sig = parts
    if not (uid_str.isdigit() and exp_str.isdigit()):
        return None
    if int(exp_str) < int(_t.time()):
        return None
    u = get_user_by_id(int(uid_str))
    if not u:
        return None
    pw_tag = str(u.get("password_hash") or "")[-12:]
    payload = f"{uid_str}.{exp_str}"
    expected = hmac.new(SECRET_KEY, f"session::{payload}::{pw_tag}".encode("utf-8"), hashlib.sha256).hexdigest()
    if hmac.compare_digest(sig, expected):
        return int(uid_str)
    return None


def get_current_user(request: Request) -> dict:
    uid = _verify_session(request.cookies.get("kalshi_session", ""))
    user = get_user_by_id(uid) if uid else None
    if not user or not int(user.get("is_active") or 0):
        raise HTTPException(status_code=401, detail="Sesión requerida")
    return user


def require_admin(user: dict = Depends(get_current_user)) -> dict:
    if user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Solo Super Admin")
    return user


_AUTH_I18N_SCRIPT = """<script>
(function(){
  const D={
    "Iniciar Sesión":"Sign In","Crear Cuenta":"Create Account","Entrar al Panel":"Enter Dashboard","Registrarme":"Sign Up",
    "¿No tienes cuenta? Regístrate":"Don't have an account? Sign up","¿Ya tienes cuenta? Inicia sesión":"Already have an account? Sign in",
    "Kalshi Quant Pro · Plataforma de Trading":"Kalshi Quant Pro · Trading Platform",
    "Correo o usuario":"Email or username","Contraseña (mín. 8 caracteres)":"Password (min. 8 chars)",
    "Credenciales incorrectas.":"Invalid credentials.",
    "Cuenta suspendida. Contacta al administrador.":"Account suspended. Contact administrator.",
    "Demasiados intentos fallidos. Espera 15 minutos.":"Too many failed attempts. Wait 15 minutes.",
    "Ese correo ya está registrado o la contraseña es muy corta.":"Email already registered or password too short.",
    "⚠️ USE BAJO SU PROPIO RIESGO:":"⚠️ USE AT YOUR OWN RISK:",
    "No nos hacemos responsables por el uso de esta web, fallos técnicos ni pérdidas financieras derivadas de su operación.":"We are not responsible for the use of this site, technical failures, or financial losses from trading."
  };
  const origT=new WeakMap(), origP=new WeakMap();
  let lang="es";try{const v=(localStorage.getItem("kalshi_lang")||"").toLowerCase();if(v==="en"||v==="es")lang=v;else{const m=document.cookie.match(/(?:^|;\s*)kalshi_lang=(en|es)\b/i);if(m)lang=m[1].toLowerCase();}}catch(_){}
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
</script>"""

_ADMIN_I18N_SCRIPT = """<script>
(function(){
  const D={
    "👑 Panel Super Admin & Auditoría":"👑 Super Admin & Audit Panel",
    "← Volver a mi Bot":"← Back to my Bot","Salir":"Logout",
    "Email del cliente":"Client email","Contraseña inicial":"Initial password","Plan inicial":"Initial plan",
    "Mensual (30 días)":"Monthly (30 days)","Anual (365 días)":"Annual (365 days)","Prueba (7 días)":"Trial (7 days)",
    "+ Crear Cliente":"+ Create Client","👥 Gestión de Usuarios":"👥 User Management",
    "Usuario":"User","Suscripción":"Subscription","Acciones":"Actions","Suspender":"Suspend","Activar":"Activate","🗑️ Eliminar":"🗑️ Delete",
    "🔍 Registro de Auditoría del Sistema":"🔍 System Audit Log","Filtrar":"Filter",
    "Fecha (Local)":"Date (Local)","Acción":"Action","Objetivo":"Target","Detalle":"Details",
    "Sin eventos de auditoría todavía.":"No audit events yet.",
    "🔑 Recuperar / Cambiar Contraseña":"🔑 Reset / Change Password","🎲 Generar":"🎲 Generate","Guardar nueva contraseña":"Save new password",
    "cliente@correo.com":"client@email.com","Mínimo 8 caracteres":"Min. 8 characters","Buscar email, acción o IP...":"Search email, action or IP...",
    "Nueva contraseña (mín. 8)":"New password (min. 8)","Usuario creado correctamente":"User created successfully","Suscripción actualizada":"Subscription updated","Estado de cuenta actualizado":"Account status updated","Bot detenido":"Bot stopped","Contraseña actualizada correctamente":"Password updated successfully","Usuario eliminado definitivamente":"User permanently deleted"
  };
  const origT=new WeakMap(), origP=new WeakMap();
  let lang="es";try{const v=(localStorage.getItem("kalshi_lang")||"").toLowerCase();if(v==="en"||v==="es")lang=v;else{const m=document.cookie.match(/(?:^|;\s*)kalshi_lang=(en|es)\b/i);if(m)lang=m[1].toLowerCase();}}catch(_){}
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
</script>"""

def _auth_page(title: str, action: str, btn_text: str, alt_link: str, alt_text: str, error: str = "") -> str:
    err_html = f'<div class="rounded-xl bg-rose-500/15 border border-rose-400/30 text-rose-300 text-xs px-3 py-2">{_esc(error)}</div>' if error else ""
    return f"""<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{title} · Kalshi Quant Pro</title><script src="https://cdn.tailwindcss.com"></script></head>
<body class="min-h-screen bg-[#04070f] text-slate-100 flex items-center justify-center p-4">
  <form method="post" action="{action}" class="w-full max-w-sm rounded-3xl border border-white/10 bg-slate-900/85 backdrop-blur-xl p-6 shadow-2xl space-y-4">
    <div class="flex justify-end"><button type="button" id="authLangBtn" onclick="_toggleAuthLang()" class="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold text-sky-200 border border-white/15 cursor-pointer">🌐 EN</button></div>
    <div class="text-center space-y-1">
      <div class="text-2xl">⚡</div>
      <h1 class="text-xl font-bold text-white">{title}</h1>
      <p class="text-xs text-slate-400">Kalshi Quant Pro · Plataforma de Trading</p>
    </div>
    {err_html}
    <div class="space-y-2.5">
      <input type="text" name="email" required placeholder="Correo o usuario" class="w-full bg-slate-950/80 border border-white/15 rounded-xl px-3.5 py-2.5 text-sm text-white outline-none focus:border-emerald-400" />
      <input type="password" name="password" required minlength="8" placeholder="Contraseña (mín. 8 caracteres)" class="w-full bg-slate-950/80 border border-white/15 rounded-xl px-3.5 py-2.5 text-sm text-white outline-none focus:border-emerald-400" />
    </div>
    <button type="submit" class="w-full bg-gradient-to-r from-emerald-500 to-sky-500 hover:from-emerald-400 hover:to-sky-400 text-slate-950 font-bold text-sm py-3 rounded-xl transition cursor-pointer">{btn_text}</button>
    <p class="text-center text-xs text-slate-400"><a href="{alt_link}" class="text-sky-300 hover:underline">{alt_text}</a></p>
    <div class="rounded-2xl border border-amber-400/40 bg-amber-500/10 p-3 text-[11px] text-amber-200 leading-relaxed text-center">
      <strong>⚠️ USE BAJO SU PROPIO RIESGO:</strong> No nos hacemos responsables por el uso de esta web, fallos técnicos ni pérdidas financieras derivadas de su operación.
    </div>
  </form>
  {_AUTH_I18N_SCRIPT}
</body></html>"""


@app.get("/login", response_class=HTMLResponse)
async def login_get():
    return HTMLResponse(_auth_page("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate"))


@app.post("/login")
async def login_post(request: Request, email: str = Form(...), password: str = Form(...)):
    import time as _t
    ip = _client_ip(request) or "unknown"
    now_t = _t.time()
    if len(_LOGIN_FAILS) > 500:
        for _k in list(_LOGIN_FAILS.keys()):
            if not any(now_t - _ts < 900 for _ts in _LOGIN_FAILS[_k]):
                _LOGIN_FAILS.pop(_k, None)
    recent = [ts for ts in _LOGIN_FAILS.get(ip, []) if now_t - ts < 900]
    if len(recent) >= 5:
        record_audit(None, email, "LOGIN_FAIL", details="Bloqueado por demasiados intentos", ip_address=ip)
        return HTMLResponse(_auth_page("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Demasiados intentos fallidos. Espera 15 minutos."), status_code=429)
    user = authenticate_user(email, password)
    if not user:
        recent.append(now_t)
        _LOGIN_FAILS[ip] = recent
        record_audit(None, email, "LOGIN_FAIL", details="Credenciales incorrectas", ip_address=ip)
        return HTMLResponse(_auth_page("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Credenciales incorrectas."), status_code=401)
    _LOGIN_FAILS.pop(ip, None)
    if not int(user.get("is_active") or 0):
        return HTMLResponse(_auth_page("Iniciar Sesión", "/login", "Entrar al Panel", "/register", "¿No tienes cuenta? Regístrate", "Cuenta suspendida. Contacta al administrador."), status_code=403)
    record_audit(user["id"], user["email"], "LOGIN_OK", details=f"Rol: {user['role']}", ip_address=ip)
    resp = RedirectResponse("/", status_code=303)
    resp.set_cookie("kalshi_session", _sign_session(user["id"]), httponly=True, secure=_is_https(request), samesite="lax", max_age=60 * 60 * 24 * 14)
    return resp


@app.get("/register", response_class=HTMLResponse)
async def register_get():
    return HTMLResponse(_auth_page("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión"))


@app.post("/register")
async def register_post(request: Request, email: str = Form(...), password: str = Form(...)):
    plan = "trial" if FREE_TRIAL_DAYS > 0 else "pending"
    user = create_user(email, password, role="user", plan=plan, days=FREE_TRIAL_DAYS)
    if not user:
        return HTMLResponse(_auth_page("Crear Cuenta", "/register", "Registrarme", "/login", "¿Ya tienes cuenta? Inicia sesión", "Ese correo ya está registrado o la contraseña es muy corta."), status_code=400)
    record_audit(user["id"], user["email"], "REGISTER", details=f"Plan inicial: {plan}", ip_address=_client_ip(request))
    resp = RedirectResponse("/", status_code=303)
    resp.set_cookie("kalshi_session", _sign_session(user["id"]), httponly=True, secure=_is_https(request), samesite="lax", max_age=60 * 60 * 24 * 14)
    return resp


@app.get("/logout")
async def logout():
    resp = RedirectResponse("/login", status_code=303)
    resp.delete_cookie("kalshi_session")
    return resp


# ================= PANEL SUPER ADMIN + AUDITORÍA =================

@app.get("/admin", response_class=HTMLResponse)
async def admin_panel(request: Request, q: str = "", user: dict = Depends(require_admin)):
    users = list_users()
    running = bot_manager.running_ids()
    audits = get_audit_logs(limit=150, search=q)
    flash_ok = request.query_params.get("flash_ok", "")
    flash_err = request.query_params.get("flash_err", "")

    banner = ""
    if flash_ok:
        banner = f'<div class="rounded-2xl border border-emerald-400/35 bg-emerald-500/15 text-emerald-200 px-4 py-3 text-xs font-semibold">✅ {_esc(flash_ok)}</div>'
    elif flash_err:
        banner = f'<div class="rounded-2xl border border-rose-400/35 bg-rose-500/15 text-rose-200 px-4 py-3 text-xs font-semibold">⚠️ {_esc(flash_err)}</div>'

    rows_html = []
    for u in users:
        uid = u["id"]
        sub_ok = is_subscription_active(u)
        days = subscription_days_left(u)
        days_lbl = "∞ Vitalicio" if days is None else (f"{days} días" if sub_ok else "Vencida")
        bot_badge = '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300">ONLINE</span>' if uid in running else '<span class="px-2 py-0.5 rounded-full text-[10px] bg-white/10 text-slate-400">OFF</span>'
        sub_badge = f'<span class="px-2 py-0.5 rounded-full text-[10px] font-bold {"bg-emerald-500/15 text-emerald-300" if sub_ok else "bg-rose-500/15 text-rose-300"}">{_esc(str(u["plan"]).upper())} · {_esc(days_lbl)}</span>'
        email_attr = _esc(u["email"])
        actions = f'<button type="button" data-uid="{uid}" data-email="{email_attr}" onclick="openResetModal(this.dataset.uid, this.dataset.email)" class="px-2 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-300 text-[11px] font-semibold cursor-pointer">🔑 Pass</button>'
        if u["role"] != "admin":
            actions += f"""
          <form method="post" action="/admin/users/{uid}/extend" class="inline"><input type="hidden" name="plan" value="monthly"/><input type="hidden" name="days" value="30"/><button class="px-2 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/35 text-sky-300 text-[11px] font-semibold cursor-pointer">+30d</button></form>
          <form method="post" action="/admin/users/{uid}/extend" class="inline"><input type="hidden" name="plan" value="annual"/><input type="hidden" name="days" value="365"/><button class="px-2 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/35 text-emerald-300 text-[11px] font-semibold cursor-pointer">+365d</button></form>
          <form method="post" action="/admin/users/{uid}/toggle" class="inline"><button class="px-2 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 text-amber-300 text-[11px] font-semibold cursor-pointer">{'Suspender' if u['is_active'] else 'Activar'}</button></form>
          <form method="post" action="/admin/users/{uid}/stop-bot" class="inline"><button class="px-2 py-1 rounded-lg bg-orange-500/20 hover:bg-orange-500/35 text-orange-300 text-[11px] font-semibold cursor-pointer">Stop Bot</button></form>
          <form method="post" action="/admin/users/{uid}/delete" class="inline" data-msg="¿Eliminar definitivamente a {email_attr} y todos sus datos?" onsubmit="return confirm(this.dataset.msg);"><button class="px-2 py-1 rounded-lg bg-rose-600/25 hover:bg-rose-600/45 text-rose-300 text-[11px] font-semibold cursor-pointer">🗑️ Eliminar</button></form>
        """
        rows_html.append(f'<tr class="border-b border-white/5"><td class="py-3 pr-3 font-mono text-slate-400">#{uid}</td><td class="py-3 pr-3 font-semibold text-white">{email_attr}</td><td class="py-3 pr-3">{sub_badge}</td><td class="py-3 pr-3">{bot_badge}</td><td class="py-3 flex flex-wrap gap-1.5">{actions}</td></tr>')

    from datetime import datetime as _dt
    from zoneinfo import ZoneInfo as _ZI
    try:
        _audit_tz = _ZI((os.getenv("BOT_TIMEZONE") or "America/Chicago").strip())
    except Exception:
        _audit_tz = None

    def _fmt_audit_ts(raw_ts: str) -> str:
        s = str(raw_ts or "").strip()
        if not s:
            return ""
        try:
            dt = _dt.fromisoformat(s.replace("Z", "+00:00"))
            if _audit_tz is not None and dt.tzinfo is not None:
                dt = dt.astimezone(_audit_tz)
            return dt.strftime("%Y-%m-%d %H:%M:%S")
        except Exception:
            return s[:19].replace("T", " ")

    audit_rows = []
    for a in audits:
        ts = _fmt_audit_ts(a.get("created_at") or "")
        act = str(a.get("action") or "")
        badge_cls = "bg-rose-500/15 text-rose-300" if any(k in act for k in ("FAIL", "DELETE", "KILL", "SUSPEND")) else ("bg-emerald-500/15 text-emerald-300" if any(k in act for k in ("OK", "START", "CREATE", "EXTEND")) else "bg-sky-500/15 text-sky-300")
        audit_rows.append(
            f'<tr class="border-b border-white/5 hover:bg-white/[0.02]">'
            f'<td class="py-2 pr-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">{ts}</td>'
            f'<td class="py-2 pr-3 font-semibold text-slate-200">{_esc(str(a.get("actor_email", "")))}</td>'
            f'<td class="py-2 pr-3"><span class="px-2 py-0.5 rounded-md text-[10px] font-bold {badge_cls}">{_esc(act)}</span></td>'
            f'<td class="py-2 pr-3 text-slate-300">{_esc(str(a.get("target", "")))}</td>'
            f'<td class="py-2 pr-3 text-slate-400">{_esc(str(a.get("details", "")))}</td>'
            f'<td class="py-2 font-mono text-[11px] text-slate-500">{_esc(str(a.get("ip_address", "")))}</td>'
            f'</tr>'
        )

    html = f"""<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Super Admin & Auditoría · Kalshi Quant Pro</title><script src="https://cdn.tailwindcss.com"></script></head>
<body class="min-h-screen bg-[#04070f] text-slate-100 p-4 sm:p-8">
  <div class="max-w-6xl mx-auto space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-2xl font-bold text-white">👑 Panel Super Admin & Auditoría</h1>
        <p class="text-xs text-slate-400">Usuarios registrados: {len(users)} · Bots activos ahora: {len(running)}</p>
      </div>
      <div class="flex gap-2">
        <button type="button" id="adminLangBtn" onclick="_toggleAdminLang()" class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-sky-200 border border-white/15 cursor-pointer">🌐 EN</button>
        <a href="/" class="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold">← Volver a mi Bot</a>
        <a href="/logout" class="px-4 py-2 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 text-xs font-semibold">Salir</a>
      </div>
    </div>

    {banner}

    <form method="post" action="/admin/users/create" class="rounded-2xl border border-white/10 bg-slate-900/70 p-4 grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
      <div><label class="block text-[11px] text-slate-400 mb-1">Email del cliente</label><input name="email" required class="w-full bg-slate-950 border border-white/15 rounded-xl px-3 py-2 text-xs text-white" placeholder="cliente@correo.com"/></div>
      <div><label class="block text-[11px] text-slate-400 mb-1">Contraseña inicial</label><input name="password" required minlength="8" class="w-full bg-slate-950 border border-white/15 rounded-xl px-3 py-2 text-xs text-white" placeholder="Mínimo 8 caracteres"/></div>
      <div><label class="block text-[11px] text-slate-400 mb-1">Plan inicial</label>
        <select name="plan" class="w-full bg-slate-950 border border-white/15 rounded-xl px-3 py-2 text-xs text-white">
          <option value="monthly">Mensual (30 días)</option>
          <option value="annual">Anual (365 días)</option>
          <option value="trial">Prueba (7 días)</option>
        </select>
      </div>
      <button type="submit" class="bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs py-2.5 rounded-xl cursor-pointer">+ Crear Cliente</button>
    </form>

    <div class="rounded-2xl border border-white/10 bg-slate-900/70 p-4 overflow-x-auto">
      <h2 class="text-sm font-bold text-white mb-3">👥 Gestión de Usuarios</h2>
      <table class="w-full text-left text-xs">
        <thead class="text-slate-400 border-b border-white/10"><tr><th class="py-2 pr-3">ID</th><th class="py-2 pr-3">Usuario</th><th class="py-2 pr-3">Suscripción</th><th class="py-2 pr-3">Bot</th><th class="py-2">Acciones</th></tr></thead>
        <tbody>{''.join(rows_html)}</tbody>
      </table>
    </div>

    <div class="rounded-2xl border border-white/10 bg-slate-900/70 p-4 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-sm font-bold text-white">🔍 Registro de Auditoría del Sistema</h2>
          <p class="text-[11px] text-slate-400">Últimos {len(audit_rows)} eventos registrados en la plataforma</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <form method="get" action="/admin" class="flex gap-1.5">
            <input type="text" name="q" value="{_esc(q)}" placeholder="Buscar email, acción o IP..." class="bg-slate-950 border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white outline-none focus:border-sky-400" />
            <button type="submit" class="px-3 py-1.5 rounded-xl bg-sky-500/20 hover:bg-sky-500/35 text-sky-300 text-xs font-semibold cursor-pointer">Filtrar</button>
          </form>
          <a href="/admin/audit/export.csv" class="px-3 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/35 text-emerald-300 text-xs font-semibold">📥 CSV</a>
        </div>
      </div>
      <div class="max-h-96 overflow-y-auto overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead class="text-slate-400 border-b border-white/10"><tr><th class="py-2 pr-3">Fecha (Local)</th><th class="py-2 pr-3">Actor</th><th class="py-2 pr-3">Acción</th><th class="py-2 pr-3">Objetivo</th><th class="py-2 pr-3">Detalle</th><th class="py-2">IP</th></tr></thead>
          <tbody>{''.join(audit_rows) or '<tr><td colspan="6" class="py-6 text-center text-slate-500">Sin eventos de auditoría todavía.</td></tr>'}</tbody>
        </table>
      </div>
    </div>
  </div>

  <!-- Modal Recuperar / Cambiar Contraseña -->
  <div id="resetPassModal" class="hidden fixed inset-0 z-50 items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4" onclick="if(event.target===this) closeResetModal()">
    <form id="resetPassForm" method="post" class="w-full max-w-sm rounded-3xl border border-indigo-400/30 bg-slate-900 p-6 shadow-2xl space-y-4">
      <div class="flex items-center justify-between">
        <h3 class="font-bold text-white text-base">🔑 Recuperar / Cambiar Contraseña</h3>
        <button type="button" onclick="closeResetModal()" class="text-slate-400 hover:text-white cursor-pointer">✕</button>
      </div>
      <p class="text-xs text-slate-400">Usuario: <strong id="resetPassEmail" class="text-white"></strong></p>
      <div class="flex gap-2">
        <input id="resetPassInput" type="text" name="new_password" required minlength="8" placeholder="Nueva contraseña (mín. 8)" class="flex-1 bg-slate-950 border border-white/15 rounded-xl px-3 py-2 text-xs font-mono text-white" />
        <button type="button" onclick="genTempPass()" class="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-sky-300 cursor-pointer">🎲 Generar</button>
      </div>
      <button type="submit" class="w-full py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white font-bold text-xs cursor-pointer">Guardar nueva contraseña</button>
    </form>
  </div>
  <script>
    function openResetModal(uid, email) {{
      document.getElementById("resetPassForm").action = "/admin/users/" + uid + "/reset-password";
      document.getElementById("resetPassEmail").textContent = email;
      document.getElementById("resetPassInput").value = "";
      const m = document.getElementById("resetPassModal");
      m.classList.remove("hidden"); m.classList.add("flex");
    }}
    function closeResetModal() {{
      const m = document.getElementById("resetPassModal");
      m.classList.add("hidden"); m.classList.remove("flex");
    }}
    function genTempPass() {{
      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#";
      const buf = new Uint32Array(12);
      crypto.getRandomValues(buf);
      const out = Array.from(buf, n => chars[n % chars.length]).join("");
      document.getElementById("resetPassInput").value = out;
      navigator.clipboard?.writeText(out);
    }}
  </script>
  {_ADMIN_I18N_SCRIPT}
</body></html>"""
    return HTMLResponse(html)


@app.post("/admin/users/create")
async def admin_create_user(request: Request, admin: dict = Depends(require_admin), email: str = Form(...), password: str = Form(...), plan: str = Form("monthly")):
    days = 365 if plan == "annual" else (7 if plan == "trial" else 30)
    created = create_user(email, password, role="user", plan=plan, days=days)
    if created:
        record_audit(admin["id"], admin["email"], "ADMIN_CREATE_USER", target=email, details=f"Plan: {plan} ({days}d)", ip_address=_client_ip(request))
        return RedirectResponse("/admin?flash_ok=Usuario+creado+correctamente", status_code=303)
    return RedirectResponse("/admin?flash_err=No+se+pudo+crear+(email+duplicado+o+clave+corta)", status_code=303)


@app.post("/admin/users/{uid}/extend")
async def admin_extend_user(request: Request, uid: int, admin: dict = Depends(require_admin), plan: str = Form("monthly"), days: int = Form(30)):
    u = get_user_by_id(uid)
    extend_user_subscription(uid, plan, days)
    record_audit(admin["id"], admin["email"], "ADMIN_EXTEND_SUB", target=(u["email"] if u else f"#{uid}"), details=f"+{days}d ({plan})", ip_address=_client_ip(request))
    return RedirectResponse("/admin?flash_ok=Suscripci%C3%B3n+actualizada", status_code=303)


@app.post("/admin/users/{uid}/toggle")
async def admin_toggle_user(request: Request, uid: int, admin: dict = Depends(require_admin)):
    u = get_user_by_id(uid)
    if u and u["role"] != "admin":
        new_state = not bool(u["is_active"])
        set_user_active(uid, new_state)
        if not new_state:
            bot_manager.get_bot(uid).stop("Cuenta suspendida por administrador.")
        record_audit(admin["id"], admin["email"], "ADMIN_ACTIVATE" if new_state else "ADMIN_SUSPEND", target=u["email"], ip_address=_client_ip(request))
    return RedirectResponse("/admin?flash_ok=Estado+de+cuenta+actualizado", status_code=303)


@app.post("/admin/users/{uid}/stop-bot")
async def admin_stop_bot(request: Request, uid: int, admin: dict = Depends(require_admin)):
    u = get_user_by_id(uid)
    bot_manager.get_bot(uid).stop("Detenido por administrador.")
    record_audit(admin["id"], admin["email"], "ADMIN_STOP_BOT", target=(u["email"] if u else f"#{uid}"), ip_address=_client_ip(request))
    return RedirectResponse("/admin?flash_ok=Bot+detenido", status_code=303)


@app.post("/admin/users/{uid}/reset-password")
async def admin_reset_password(request: Request, uid: int, admin: dict = Depends(require_admin), new_password: str = Form(...)):
    u = get_user_by_id(uid)
    if not u:
        return RedirectResponse("/admin?flash_err=Usuario+no+encontrado", status_code=303)
    if reset_user_password(uid, new_password):
        record_audit(admin["id"], admin["email"], "ADMIN_RESET_PASSWORD", target=u["email"], details="Contraseña restablecida por admin", ip_address=_client_ip(request))
        return RedirectResponse("/admin?flash_ok=Contrase%C3%B1a+actualizada+correctamente", status_code=303)
    return RedirectResponse("/admin?flash_err=La+contrase%C3%B1a+debe+tener+m%C3%ADnimo+8+caracteres", status_code=303)


@app.post("/admin/users/{uid}/delete")
async def admin_delete_user(request: Request, uid: int, admin: dict = Depends(require_admin)):
    u = get_user_by_id(uid)
    if not u or u["role"] == "admin":
        return RedirectResponse("/admin?flash_err=No+se+puede+eliminar+esta+cuenta", status_code=303)
    bot_manager.get_bot(uid).stop("Cuenta eliminada por administrador.")
    if delete_user_completely(uid):
        record_audit(admin["id"], admin["email"], "ADMIN_DELETE_USER", target=u["email"], details=f"ID #{uid} y datos eliminados", ip_address=_client_ip(request))
        return RedirectResponse("/admin?flash_ok=Usuario+eliminado+definitivamente", status_code=303)
    return RedirectResponse("/admin?flash_err=No+se+pudo+eliminar+el+usuario", status_code=303)


@app.get("/admin/audit/export.csv")
async def admin_export_audit(_: dict = Depends(require_admin)):
    rows = get_audit_logs(limit=2000)
    buf = io.StringIO()
    cols = ["id", "created_at", "actor_id", "actor_email", "action", "target", "details", "ip_address"]
    w = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return Response(
        content=buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="kalshi_audit_logs.csv"'},
    )


# ================= DASHBOARD Y APIs POR USUARIO =================

@app.get("/", response_class=HTMLResponse)
async def dashboard(request: Request):
    uid = _verify_session(request.cookies.get("kalshi_session", ""))
    user = get_user_by_id(uid) if uid else None
    if not user or not int(user.get("is_active") or 0):
        return RedirectResponse("/login", status_code=303)
    b = bot_manager.get_bot(user["id"])
    cfg = get_config(user["id"])
    return templates.TemplateResponse("index.html", {
        "request": request,
        "app_version": get_app_version(),
        "user": user,
        "sub_active": is_subscription_active(user),
        "sub_days_left": subscription_days_left(user),
        "cfg": cfg,
        "running": b.running,
        "balance": b.last_balance,
        "market_info": b.last_market_info,
        "analysis": b.last_analysis,
        "today_spend": get_today_spend(cfg["mode"], user_id=user["id"]),
        "trades": get_recent_trades(user_id=user["id"], mode=cfg["mode"]),
        "logs": get_recent_logs(user_id=user["id"]),
        "open_positions": list(b.open_positions.items()),
        "allow_live": os.getenv("ALLOW_LIVE_TRADING", "0") == "1",
        "plan_monthly_price": (os.getenv("PLAN_MONTHLY_PRICE") or "29").strip(),
        "plan_annual_price": (os.getenv("PLAN_ANNUAL_PRICE") or "290").strip(),
        "zelle_info": (os.getenv("ZELLE_INFO") or "").strip(),
        "zelle_name": (os.getenv("ZELLE_NAME") or "").strip(),
        "cashapp_tag": (os.getenv("CASHAPP_TAG") or "").strip().lstrip("$"),
        "pay_whatsapp_url": (os.getenv("WHATSAPP_PAY_URL") or "").strip(),
    })


@app.get("/api/live")
async def api_live(user: dict = Depends(get_current_user)):
    uid = user["id"]
    b = bot_manager.get_bot(uid)
    cfg = get_config(uid)
    return JSONResponse({
        "running": b.running,
        "balance": b.last_balance,
        "market_info": b.last_market_info,
        "analysis": b.last_analysis,
        "today_spend": get_today_spend(cfg["mode"], user_id=uid),
        "trades": get_recent_trades(user_id=uid, mode=cfg["mode"]),
        "logs": get_recent_logs(user_id=uid),
        "open_positions": [{"ticker": k, **v} for k, v in b.open_positions.items()],
        "market_data": b.last_market_data,
        "allow_live": os.getenv("ALLOW_LIVE_TRADING", "0") == "1",
        "sub_active": is_subscription_active(user),
        "has_api_keys": _has_api_keys(cfg),
        "close_only": bool(b.close_only),
        "pause_reason": getattr(b, "pause_reason", ""),
        "series_ticker": cfg["series_ticker"],
        "mode": cfg["mode"],
        "tp_cents": int((b.last_analysis or {}).get("phase_tp_cents", cfg.get("tp_cents") or 0)) if cfg.get("strategy_mode") == "smart_15m_automaton" else int(cfg.get("tp_cents") or 0),
        "sl_cents": int((b.last_analysis or {}).get("phase_sl_cents", cfg.get("sl_cents") or 0)) if cfg.get("strategy_mode") == "smart_15m_automaton" else int(cfg.get("sl_cents") or 0),
        "strategy_mode": cfg.get("strategy_mode", "pro_context"),
    })


@app.post("/config")
async def update_config(
    request: Request,
    user: dict = Depends(get_current_user),
    mode: str = Form(...),
    tp_cents: int = Form(0),
    sl_cents: int = Form(0),
    api_key_id: str = Form(""),
    private_key_pem: str = Form(""),
    series_ticker: str = Form(...),
    strategy_mode: str = Form(...),
    side: str = Form("no"),
    rsi_overbought: float = Form(72),
    rsi_oversold: float = Form(28),
    min_price_cents: int = Form(...),
    max_price_cents: int = Form(...),
    min_minutes_left: float = Form(...),
    max_minutes_left: float = Form(...),
    contracts_per_trade: int = Form(...),
    max_daily_spend_usd: float = Form(...),
    max_trades_per_market: int = Form(...),
    poll_interval_sec: int = Form(...),
    min_edge_cents: int = Form(5),
    max_spread_cents: int = Form(6),
    use_kelly: int = Form(1),
    kelly_fraction: float = Form(0.25),
    min_atr_pct: float = Form(0.04),
    max_atr_pct: float = Form(0.35),
    max_daily_loss_usd: float = Form(20.0),
    max_daily_profit_usd: float = Form(0.0),
    reentry_cooldown_sec: int = Form(60),
    maker_entry: int = Form(0),
    maker_timeout_sec: int = Form(12),
    trade_start_hour: int = Form(0),
    trade_end_hour: int = Form(23),
):
    if mode not in {"demo", "live"}:
        raise HTTPException(422, "Modo inválido.")
    if side not in {"yes", "no"}:
        raise HTTPException(422, "Lado fijo inválido (usa yes o no).")
    use_kelly = 1 if int(use_kelly) else 0
    maker_entry = 1 if int(maker_entry) else 0
    if strategy_mode not in {"pro_context", "round_winner", "smart_15m_automaton", "endgame_safe", "chop_reversion", "copilot_manual", "auto_hybrid", "auto_trend", "auto_reversion", "manual"}:
        raise HTTPException(422, "Estrategia inválida.")
    if not (1 <= min_price_cents < max_price_cents <= 99):
        raise HTTPException(422, "Rango de precios inválido (requiere 1 <= mín < máx <= 99).")
    if not (0.0 <= min_minutes_left < max_minutes_left <= 15.0):
        raise HTTPException(422, "Ventana de minutos inválida (requiere 0 <= mín < máx <= 15).")
    if not (1 <= contracts_per_trade <= 100):
        raise HTTPException(422, "Contratos base fuera de rango (1 a 100).")
    if max_daily_spend_usd < 0 or not (1 <= max_trades_per_market <= 10):
        raise HTTPException(422, "Límite diario o máximo de trades por mercado inválido.")
    if not (0.05 <= kelly_fraction <= 0.50) or not (rsi_oversold < rsi_overbought):
        raise HTTPException(422, "Fracción Kelly (0.05–0.50) o umbrales RSI inválidos.")
    if not (0 <= trade_start_hour <= 23 and 0 <= trade_end_hour <= 23):
        raise HTTPException(422, "Horario local inválido (0 a 23).")
    if not (0 <= tp_cents <= 90 and 0 <= sl_cents <= 90):
        raise HTTPException(422, "TP/SL fuera de rango (0 a 90¢).")
    if not (1 <= min_edge_cents <= 40 and 1 <= max_spread_cents <= 30):
        raise HTTPException(422, "Edge mínimo (1–40¢) o Spread máximo (1–30¢) inválido.")
    if not (0.005 <= min_atr_pct <= 2.0) or not (0.0 <= max_atr_pct <= 5.0):
        raise HTTPException(422, "Rango de ATR inválido.")
    if not (4 <= maker_timeout_sec <= 30 and 0 <= reentry_cooldown_sec <= 900):
        raise HTTPException(422, "Timeout Maker (4–30s) o Cooldown (0–900s) inválido.")
    current = get_config(user["id"])
    save_config({
        "tp_cents": tp_cents, "sl_cents": sl_cents, "mode": mode,
        "api_key_id": api_key_id.strip() or (current.get("api_key_id") or ""),
        "private_key_pem": private_key_pem.strip() if private_key_pem.strip() else current["private_key_pem"],
        "series_ticker": series_ticker.upper().strip(), "strategy_mode": strategy_mode, "side": side,
        "rsi_overbought": rsi_overbought, "rsi_oversold": rsi_oversold,
        "min_price_cents": min_price_cents, "max_price_cents": max_price_cents,
        "min_minutes_left": min_minutes_left, "max_minutes_left": max_minutes_left,
        "contracts_per_trade": contracts_per_trade, "max_daily_spend_usd": max_daily_spend_usd,
        "max_trades_per_market": max_trades_per_market, "poll_interval_sec": max(2, int(poll_interval_sec)),
        "min_edge_cents": min_edge_cents, "max_spread_cents": max_spread_cents,
        "use_kelly": use_kelly, "kelly_fraction": kelly_fraction, "min_atr_pct": min_atr_pct, "max_atr_pct": max(0.0, float(max_atr_pct)),
        "max_daily_loss_usd": max(0.0, float(max_daily_loss_usd)), "max_daily_profit_usd": max(0.0, float(max_daily_profit_usd)), "reentry_cooldown_sec": reentry_cooldown_sec,
        "maker_entry": maker_entry, "maker_timeout_sec": maker_timeout_sec,
        "trade_start_hour": trade_start_hour, "trade_end_hour": trade_end_hour,
    }, user_id=user["id"])
    from database import get_open_positions as _get_open_pos
    _COPILOT_CACHE.pop(user["id"], None)
    b_cfg = bot_manager.get_bot(user["id"])
    if current.get("mode") != mode:
        from datetime import datetime as _dt_sw, timezone as _tz_sw
        save_config({"settlements_since_ts": _dt_sw.now(_tz_sw.utc).isoformat()}, user_id=user["id"])
        if b_cfg.running:
            b_cfg.stop(f"Bot detenido por cambio de modo ({current.get('mode')} -> {mode}).")
    if current.get("series_ticker") != series_ticker.upper().strip() or current.get("mode") != mode:
        b_cfg.last_analysis = None
        b_cfg.last_market_data = {}
    b_cfg.open_positions = _get_open_pos(mode, user_id=user["id"])
    record_audit(
        user["id"],
        user["email"],
        "CONFIG_SAVE",
        target=series_ticker.upper().strip(),
        details=f"Modo: {mode} | Motor: {strategy_mode} | Base: {contracts_per_trade} ct | Límite gasto: ${max_daily_spend_usd:.2f}",
        ip_address=_client_ip(request),
    )
    return RedirectResponse("/?flash_ok=Configuraci%C3%B3n+guardada+correctamente", status_code=303)



def _has_api_keys(cfg: dict) -> bool:
    return bool((cfg.get("api_key_id") or "").strip() and (cfg.get("private_key_pem") or "").strip())


@app.post("/start")
async def start_bot(request: Request, user: dict = Depends(get_current_user)):
    if not is_subscription_active(user):
        raise HTTPException(402, "Tu suscripción venció o está pendiente. Activa un plan mensual o anual para iniciar el bot.")
    cfg = get_config(user["id"])
    if not _has_api_keys(cfg):
        msg = _url_quote("Primero configura tu API Key ID y Clave Privada PEM en Ajustes.")
        return RedirectResponse(f"/?flash_err={msg}&go_tab=ajustes", status_code=303)
    if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
        raise HTTPException(403, "Trading LIVE bloqueado en el servidor.")
    bot_manager.get_bot(user["id"]).start()
    record_audit(user["id"], user["email"], "BOT_START", details=f"Modo: {cfg.get('mode')} | Estrategia: {cfg.get('strategy_mode')}", ip_address=_client_ip(request))
    return RedirectResponse("/?flash_ok=Bot+iniciado+correctamente", status_code=303)


@app.post("/api/bot/close-only")
async def api_toggle_close_only(request: Request, user: dict = Depends(get_current_user)):
    b = bot_manager.get_bot(user["id"])
    b.close_only = not bool(b.close_only)
    b._auto_close_only_day = ""
    b.pause_reason = "Modo Solo Cerrar activo (manual)." if b.close_only else ""
    record_audit(
        user["id"],
        user["email"],
        "CLOSE_ONLY_TOGGLE",
        details="Solo Cerrar: ON" if b.close_only else "Solo Cerrar: OFF",
        ip_address=_client_ip(request),
    )
    return JSONResponse({"ok": True, "close_only": b.close_only})

@app.post("/api/series/switch")
async def api_switch_series(request: Request, user: dict = Depends(get_current_user)):
    body = await request.json()
    series = str(body.get("series_ticker") or "").strip().upper()
    if series not in {"KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"}:
        return JSONResponse({"ok": False, "error": "Serie inválida."}, status_code=400)
    uid = user["id"]
    save_config({"series_ticker": series}, user_id=uid)
    _COPILOT_CACHE.pop(uid, None)
    b = bot_manager.get_bot(uid)
    b.last_analysis = None
    b.last_market_data = {}
    b.last_market_info = f"Cambiando mercado a {series}..."
    b._last_kalshi_import_sync = 0.0
    b._last_idle_sync = 0.0
    record_audit(uid, user["email"], "SERIES_SWITCH", target=series, details=f"Cambio rápido desde Terminal a {series}", ip_address=_client_ip(request))
    return JSONResponse({"ok": True, "series_ticker": series})


@app.post("/stop")
async def stop_bot(request: Request, user: dict = Depends(get_current_user)):
    bot_manager.get_bot(user["id"]).stop()
    record_audit(user["id"], user["email"], "BOT_STOP", ip_address=_client_ip(request))
    return RedirectResponse("/?flash_ok=Bot+detenido+correctamente", status_code=303)


@app.post("/kill")
async def kill_bot(request: Request, user: dict = Depends(get_current_user)):
    if not _has_api_keys(get_config(user["id"])):
        msg = _url_quote("Aún no has configurado tus claves API de Kalshi en Ajustes.")
        return RedirectResponse(f"/?flash_err={msg}&go_tab=ajustes", status_code=303)
    await bot_manager.get_bot(user["id"]).kill_switch()
    record_audit(user["id"], user["email"], "KILL_SWITCH", ip_address=_client_ip(request))
    return RedirectResponse("/?flash_ok=Kill+Switch+ejecutado", status_code=303)


@app.post("/logs/clear")
async def api_clear_logs(user: dict = Depends(get_current_user)):
    clear_logs(user_id=user["id"])
    return JSONResponse({"ok": True})


@app.post("/trades/clear")
async def api_clear_trades(user: dict = Depends(get_current_user)):
    cfg = get_config(user["id"])
    clear_trades(user_id=user["id"], mode=cfg["mode"])
    b_tr = bot_manager.get_bot(user["id"])
    b_tr._daily_loss_hit_day = ""
    b_tr._daily_profit_hit_day = ""
    b_tr._daily_spend_hit_day = ""
    if b_tr._auto_close_only_day:
        b_tr.close_only = False
        b_tr._auto_close_only_day = ""
    if "Límite" in (b_tr.pause_reason or "") or "Meta diaria" in (b_tr.pause_reason or ""):
        b_tr.pause_reason = ""
    return JSONResponse({"ok": True})


@app.post("/api/manual/buy")
async def api_manual_buy(request: Request, user: dict = Depends(get_current_user)):
    if not is_subscription_active(user):
        return JSONResponse({"ok": False, "error": "Suscripción vencida. Renueva tu plan para operar."}, status_code=402)
    if not _has_api_keys(get_config(user["id"])):
        return JSONResponse({"ok": False, "error": "Primero configura tu API Key ID y Clave Privada PEM en ⚙️ Ajustes."}, status_code=400)
    body = await request.json()
    res = await bot_manager.get_bot(user["id"]).manual_buy(body.get("side"), body.get("contracts"))
    if res.get("ok"):
        _COPILOT_CACHE.pop(user["id"], None)
        record_audit(user["id"], user["email"], "MANUAL_BUY", target=str(res.get("ticker") or ""), details=f"{res.get('filled')}x {str(res.get('side')).upper()} @ {res.get('price_cents')}¢", ip_address=_client_ip(request))
    return JSONResponse(res, status_code=(200 if res.get("ok") else 400))


@app.post("/api/position/close")
async def api_close_position(request: Request, user: dict = Depends(get_current_user)):
    if not _has_api_keys(get_config(user["id"])):
        return JSONResponse({"ok": False, "error": "Claves API no configuradas en Ajustes."}, status_code=400)
    body = await request.json()
    ticker = (body.get("ticker") or "").strip()
    if not ticker:
        raise HTTPException(400, "Falta ticker")
    res = await bot_manager.get_bot(user["id"]).flatten_position(ticker)
    if res.get("ok"):
        _COPILOT_CACHE.pop(user["id"], None)
        bot_manager.get_bot(user["id"])._last_idle_sync = 0.0
        record_audit(
            user["id"],
            user["email"],
            "MANUAL_CLOSE_POS",
            target=ticker,
            details=f"Cerrada {res.get('filled')}x @ {res.get('price_cents')}¢ | PnL {float(res.get('pnl_usd') or 0.0):+.2f} USD",
            ip_address=_client_ip(request),
        )
    return JSONResponse(res, status_code=(200 if res.get("ok") else 400))


@app.get("/api/analytics")
async def api_analytics(user: dict = Depends(get_current_user)):
    cfg = get_config(user["id"])
    return JSONResponse(get_analytics_summary(cfg["mode"], user_id=user["id"]))


@app.get("/api/export/trades.csv")
async def api_export_csv(user: dict = Depends(get_current_user)):
    cfg = get_config(user["id"])
    rows = get_all_trades_for_csv(cfg["mode"], user_id=user["id"])
    buf = io.StringIO()
    cols = ["id", "created_at", "mode", "ticker", "side", "contracts", "price_cents", "cost_usd", "pnl_usd", "status", "reason", "client_order_id"]
    w = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return Response(
        content=buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="kalshi_trades_{cfg["mode"]}.csv"'},
    )


@app.get("/api/push/vapid-key")
async def push_vapid_key():
    return JSONResponse({"public_key": (os.getenv("VAPID_PUBLIC_KEY") or "").strip()})


@app.post("/api/push/subscribe")
async def push_subscribe(request: Request, user: dict = Depends(get_current_user)):
    body = await request.json()
    endpoint = (body.get("endpoint") or "").strip()
    keys = body.get("keys") or {}
    if not (endpoint and keys.get("p256dh") and keys.get("auth")):
        raise HTTPException(400, "Suscripción Web Push incompleta")
    save_push_subscription(endpoint, keys["p256dh"].strip(), keys["auth"].strip(), user_id=user["id"])
    return JSONResponse({"ok": True})


@app.post("/api/push/unsubscribe")
async def push_unsubscribe(request: Request, _: dict = Depends(get_current_user)):
    body = await request.json()
    if body.get("endpoint"):
        delete_push_subscription(body["endpoint"].strip())
    return JSONResponse({"ok": True})


_SW_JS = """self.addEventListener('push', function(event) {
  let data = { title: 'Kalshi Quant Pro', body: 'Nueva operación ejecutada', url: '/' };
  try { if (event.data) data = Object.assign(data, event.data.json()); } catch (_) {}
  event.waitUntil(self.registration.showNotification(data.title, { body: data.body, data: { url: data.url || '/' } }));
});
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  event.waitUntil(clients.openWindow((event.notification.data && event.notification.data.url) || '/'));
});"""


@app.get("/sw.js")
async def service_worker():
    return Response(content=_SW_JS, media_type="application/javascript", headers={"Cache-Control": "no-cache"})


@app.post("/api/test-connection")
async def api_test_connection(request: Request, user: dict = Depends(get_current_user)):
    from kalshi_client import KalshiClient
    body = await request.json()
    cfg = get_config(user["id"])
    mode = (body.get("mode") or cfg.get("mode") or "demo").strip().lower()
    if mode not in {"demo", "live"}:
        return JSONResponse({"ok": False, "error": "Modo inválido (usa demo o live)."}, status_code=400)
    api_key_id = (body.get("api_key_id") or cfg.get("api_key_id") or "").strip()
    private_key_pem = (body.get("private_key_pem") or "").strip() or (cfg.get("private_key_pem") or "").strip()

    if not api_key_id or not private_key_pem:
        return JSONResponse({"ok": False, "error": "Ingresa tu API Key ID y Clave Privada PEM primero."}, status_code=400)

    client = None
    try:
        client = KalshiClient(api_key_id, private_key_pem, mode)
        balance = await client.get_balance()
        return JSONResponse({"ok": True, "mode": mode, "balance": balance})
    except ValueError as e:
        return JSONResponse({"ok": False, "error": f"Clave PEM inválida: {e}"}, status_code=400)
    except Exception as e:
        err = str(e)
        if "401" in err or "403" in err:
            err = f"Kalshi rechazó las credenciales en modo {mode.upper()}. Verifica que tus llaves correspondan a {mode.upper()}."
        return JSONResponse({"ok": False, "error": err}, status_code=400)
    finally:
        if client is not None:
            await client.close()


# ================= TERMINAL DE TRADING MANUAL v3.0 =================
def _pick_active_market(mkts: list) -> dict | None:
    from datetime import datetime, timezone
    now_dt = datetime.now(timezone.utc)
    cands = []
    for m in (mkts or []):
        ts = m.get("close_time") or m.get("expiration_time") or ""
        try:
            cdt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
        except Exception:
            cdt = None
        if cdt and cdt > now_dt:
            cands.append((cdt, m))
    if not cands:
        return None
    cands.sort(key=lambda x: x[0])
    return cands[0][1]

_COPILOT_CACHE: dict = {}
_PAST_CACHE: dict = {}

@app.get("/api/copilot/state")
async def api_copilot_state(user: dict = Depends(get_current_user)):
    import time
    from kalshi_client import KalshiClient

    uid = user["id"]
    now = time.time()
    cached = _COPILOT_CACHE.get(uid)
    if cached and (now - cached["ts"] < 1.5):
        return JSONResponse(cached["data"])

    cfg = get_config(uid)
    if not _has_api_keys(cfg):
        return JSONResponse({"ok": False, "has_keys": False, "orders": [], "book": {"yes": [], "no": []}})

    try:
        bot_inst = bot_manager.get_bot(uid)
        client = bot_inst._get_client(cfg)
        series = (cfg.get("series_ticker") or "KXBTC15M").strip()

        # Si el bot está detenido, refrescar balance y limpiar posiciones expiradas cada 15s
        if not bot_inst.running and (now - getattr(bot_inst, "_last_idle_sync", 0.0) >= 3.0 or bot_inst.last_balance is None):
            bot_inst._last_idle_sync = now
            try:
                bot_inst.last_balance = await client.get_balance()
            except Exception:
                pass
            try:
                await bot_inst._sync_settlements(client, cfg)
            except Exception:
                pass
            try:
                from database import delete_position as _del_pos, save_position as _sv_pos
                real_pos = await client.get_open_positions("")
                if real_pos is not None:
                    allowed_prefixes = ("KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M", series.upper())
                    real_map = {p["ticker"]: p for p in real_pos if str(p["ticker"]).upper().startswith(allowed_prefixes)}
                    for old_tk in list(bot_inst.open_positions.keys()):
                        if old_tk not in real_map:
                            old_p = bot_inst.open_positions.get(old_tk) or {}
                            tp_oid_i = old_p.get("tp_order_id")
                            if tp_oid_i:
                                try:
                                    from database import record_trade as _rec_tp_idle, log_event as _log_tp_idle
                                    from bot_engine import _parse_fill_price_cents as _pf_idle
                                    od_i = await client.get_order(tp_oid_i)
                                    rf_i = next((od_i.get(k) for k in ("fill_count_fp", "fill_count", "filled_count") if od_i.get(k) not in (None, "")), 0)
                                    fl_i = int(float(rf_i or 0))
                                    if fl_i > 0:
                                        sd_i = str(old_p.get("side") or "yes")
                                        en_i = int(old_p.get("entry_cents") or 50)
                                        px_i = _pf_idle(od_i.get("average_fill_price"), sd_i, int(old_p.get("tp_price") or en_i))
                                        df_i = px_i - en_i
                                        pnl_i = round((df_i * fl_i) / 100.0, 2)
                                        pay_i = round((px_i * fl_i) / 100.0, 2)
                                        _rec_tp_idle(
                                            mode=cfg["mode"], ticker=old_tk, side=f"{sd_i} (TP)", contracts=fl_i,
                                            price_cents=px_i, cost_usd=0.0, client_order_id=tp_oid_i,
                                            reason=f"TAKE PROFIT MAKER {df_i:+d}¢ | Entrada {en_i}¢ -> Salida {px_i}¢ | Cobro ${pay_i:.2f} | PnL bruto {pnl_i:+.2f} USD",
                                            pnl_usd=pnl_i, user_id=uid,
                                        )
                                        _log_tp_idle("TRADE", f"TAKE PROFIT MAKER {df_i:+d}¢ en {old_tk} ({fl_i}x {sd_i.upper()} vendido @ {px_i}¢ | PnL {pnl_i:+.2f} USD)", user_id=uid)
                                except Exception:
                                    pass
                            del bot_inst.open_positions[old_tk]
                            _del_pos(cfg["mode"], old_tk, user_id=uid)
                    for rtk, rp in real_map.items():
                        cur_p = bot_inst.open_positions.get(rtk)
                        if not cur_p:
                            bot_inst.open_positions[rtk] = {"side": rp["side"], "entry_cents": rp["entry_cents"], "contracts": rp["contracts"], "external": True}
                            _sv_pos(cfg["mode"], rtk, rp["side"], rp["entry_cents"], rp["contracts"], user_id=uid, is_external=True)
                        elif cur_p.get("contracts") != rp["contracts"] or str(cur_p.get("side", "")).lower() != rp["side"]:
                            same_sd = str(cur_p.get("side", "")).lower() == rp["side"]
                            cur_p["side"] = rp["side"]
                            cur_p["contracts"] = rp["contracts"]
                            if not same_sd:
                                cur_p["entry_cents"] = rp["entry_cents"]
                                cur_p["trail_armed"] = False
                                cur_p["be_armed"] = False
                            _sv_pos(
                                cfg["mode"], rtk, cur_p["side"], int(cur_p.get("entry_cents") or rp["entry_cents"]), cur_p["contracts"],
                                user_id=uid, tp_order_id=cur_p.get("tp_order_id", ""), tp_price=cur_p.get("tp_price", 0),
                                trail_armed=bool(cur_p.get("trail_armed")), be_armed=bool(cur_p.get("be_armed")),
                                is_external=bool(cur_p.get("external")),
                            )
            except Exception:
                pass

        mkts = await client.get_open_markets(series) or []
        mkt = _pick_active_market(mkts)
        ticker = (mkt or {}).get("ticker")

        yes_levels, no_levels = [], []
        yes_bid = yes_ask = no_bid = no_ask = None

        if ticker:
            raw_ob = await client._request("GET", f"/trade-api/v2/markets/{ticker}/orderbook?depth=5")
            ob_s = KalshiClient.parse_orderbook_summary(raw_ob, top_n=3)
            yes_levels = ob_s["yes_levels"]
            no_levels = ob_s["no_levels"]
            yes_bid = ob_s["yes_bid"]
            no_bid = ob_s["no_bid"]
            yes_ask = ob_s["yes_ask"]
            no_ask = ob_s["no_ask"]

            def _valid_c(v):
                if v is None:
                    return None
                try:
                    iv = int(round(float(v)))
                    return iv if 1 <= iv <= 99 else None
                except Exception:
                    return None

            raw_bot_md = getattr(bot_manager.get_bot(uid), "last_market_data", None) or {}
            bot_md = raw_bot_md if raw_bot_md.get("ticker") == ticker else {}
            from bot_engine import _cents_from_market as _cfm_cop
            if yes_bid is None: yes_bid = _valid_c(bot_md.get("yes_bid")) or _valid_c(_cfm_cop(mkt or {}, "yes_bid", "yes_bid_dollars"))
            if no_bid is None: no_bid = _valid_c(bot_md.get("no_bid")) or _valid_c(_cfm_cop(mkt or {}, "no_bid", "no_bid_dollars"))
            if yes_ask is None: yes_ask = _valid_c(bot_md.get("yes_ask")) or _valid_c(_cfm_cop(mkt or {}, "yes_ask", "yes_ask_dollars"))
            if no_ask is None: no_ask = _valid_c(bot_md.get("no_ask")) or _valid_c(_cfm_cop(mkt or {}, "no_ask", "no_ask_dollars"))

        resting_orders = []
        try:
            res_ord = await client._request("GET", "/trade-api/v2/portfolio/orders?status=resting&limit=20")
            for o in (res_ord or {}).get("orders", []):
                sd = str(o.get("side") or "").lower()
                px = o.get("yes_price") if sd == "yes" else o.get("no_price")
                if px is None:
                    px_d = o.get("yes_price_dollars") if sd == "yes" else o.get("no_price_dollars")
                    if px_d is not None:
                        px = int(round(float(px_d) * 100))
                cnt = o.get("remaining_count")
                if cnt is None:
                    cnt = o.get("remaining_count_fp") or o.get("count") or o.get("initial_count_fp") or 0
                resting_orders.append({
                    "order_id": o.get("order_id"),
                    "ticker": o.get("ticker"),
                    "side": sd,
                    "action": o.get("action"),
                    "count": int(float(cnt)),
                    "price": px if px is not None else "?",
                })
        except Exception:
            pass

        import re as _re
        target_price = None
        close_time = None
        if mkt:
            close_time = mkt.get("close_time") or mkt.get("expiration_time")
            for k_st in ("floor_strike", "cap_strike", "strike_price"):
                if mkt.get(k_st) is not None:
                    try:
                        target_price = float(mkt.get(k_st))
                        break
                    except Exception:
                        pass
            if target_price is None:
                txt_m = f"{mkt.get('title', '')} {mkt.get('subtitle', '')} {mkt.get('yes_sub_title', '')}"
                m_st = _re.search(r"\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?)", txt_m)
                if m_st:
                    try:
                        target_price = float(m_st.group(1).replace(",", ""))
                    except Exception:
                        pass

        s_up = series.upper()
        asset_lbl = "ETH" if "ETH" in s_up else ("SOL" if "SOL" in s_up else ("XRP" if "XRP" in s_up else "BTC"))

        past_key = (cfg.get("mode"), s_up)
        past_cached = _PAST_CACHE.get(past_key)
        if past_cached and (now - past_cached["ts"] < 30.0):
            past_results = past_cached["data"]
        else:
            past_results = []
            try:
                from urllib.parse import urlencode as _urlencode
                q_past = _urlencode({"series_ticker": series, "status": "settled", "limit": 12})
                res_past = await client._request("GET", f"/trade-api/v2/markets?{q_past}")
                settled_mkts = (res_past or {}).get("markets") or []
                settled_mkts.sort(key=lambda m: m.get("close_time") or m.get("expiration_time") or "", reverse=True)
                for sm in settled_mkts:
                    r_val = str(sm.get("result") or "").lower()
                    if r_val in ("yes", "no"):
                        past_results.append(r_val)
                    if len(past_results) >= 5:
                        break
                past_results.reverse()
            except Exception:
                pass
            _PAST_CACHE[past_key] = {"ts": now, "data": past_results}

        payload = {
            "ok": True,
            "has_keys": True,
            "balance": bot_inst.last_balance,
            "ticker": ticker,
            "asset": asset_lbl,
            "target_price": target_price,
            "close_time": close_time,
            "past_results": past_results,
            "yes_bid": yes_bid,
            "yes_ask": yes_ask,
            "no_bid": no_bid,
            "no_ask": no_ask,
            "book": {"yes": yes_levels, "no": no_levels},
            "orders": resting_orders,
        }
        if ticker:
            _COPILOT_CACHE[uid] = {"ts": now, "data": payload}
        return JSONResponse(payload)
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e), "orders": [], "book": {"yes": [], "no": []}})


def _record_manual_db(uid: int, level: str, message: str, trade_row: dict = None, pos_row: dict = None):
    from datetime import datetime, timezone
    import database as _db

    now = datetime.now(timezone.utc).isoformat()
    try:
        with _db._conn() as conn:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}

            def _cols(table):
                return {r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}

            # 1. Insertar en logs
            if "logs" in tables:
                try:
                    lcols = _cols("logs")
                    ldata = {"user_id": uid, "created_at": now, "level": level, "message": message}
                    ldata = {k: v for k, v in ldata.items() if k in lcols}
                    if ldata:
                        ks = ", ".join(ldata.keys())
                        qs = ", ".join(["?"] * len(ldata))
                        conn.execute(f"INSERT INTO logs ({ks}) VALUES ({qs})", tuple(ldata.values()))
                        conn.commit()
                except Exception:
                    pass

            # 2. Insertar en trades
            if trade_row and "trades" in tables:
                try:
                    tcols = _cols("trades")
                    tdata = {"user_id": uid, "created_at": now, **trade_row}
                    tdata = {k: v for k, v in tdata.items() if k in tcols}
                    if tdata:
                        ks = ", ".join(tdata.keys())
                        qs = ", ".join(["?"] * len(tdata))
                        conn.execute(f"INSERT INTO trades ({ks}) VALUES ({qs})", tuple(tdata.values()))
                        conn.commit()
                except Exception:
                    pass

            # 3. Guardar posición en tabla real (open_positions o positions)
            pos_table = "open_positions" if "open_positions" in tables else ("positions" if "positions" in tables else None)
            if pos_row and pos_table:
                try:
                    pcols = _cols(pos_table)
                    tk = pos_row["ticker"]
                    sd = pos_row["side"]
                    add_ct = int(pos_row["contracts"])
                    px = int(pos_row["entry_cents"])

                    p_mode = str(pos_row.get("mode") or "demo")
                    if "user_id" in pcols and "mode" in pcols:
                        existing = conn.execute(f"SELECT * FROM {pos_table} WHERE user_id = ? AND mode = ? AND ticker = ?", (uid, p_mode, tk)).fetchone()
                    elif "user_id" in pcols:
                        existing = conn.execute(f"SELECT * FROM {pos_table} WHERE user_id = ? AND ticker = ?", (uid, tk)).fetchone()
                    else:
                        existing = conn.execute(f"SELECT * FROM {pos_table} WHERE ticker = ?", (tk,)).fetchone()

                    if existing and str(existing["side"]).lower() == sd:
                        old_ct = int(existing["contracts"])
                        old_px = int(existing["entry_cents"])
                        new_ct = old_ct + add_ct
                        avg_px = int(round((old_ct * old_px + add_ct * px) / max(1, new_ct)))
                        if "user_id" in pcols and "mode" in pcols:
                            reset_arms = ", trail_armed = 0, be_armed = 0" if ("trail_armed" in pcols and "be_armed" in pcols) else ""
                            conn.execute(f"UPDATE {pos_table} SET contracts = ?, entry_cents = ?, updated_at = ?{reset_arms} WHERE user_id = ? AND mode = ? AND ticker = ?", (new_ct, avg_px, now, uid, p_mode, tk))
                        elif "user_id" in pcols:
                            conn.execute(f"UPDATE {pos_table} SET contracts = ?, entry_cents = ? WHERE user_id = ? AND ticker = ?", (new_ct, avg_px, uid, tk))
                        else:
                            conn.execute(f"UPDATE {pos_table} SET contracts = ?, entry_cents = ? WHERE ticker = ?", (new_ct, avg_px, tk))
                    else:
                        pdata = {"user_id": uid, "created_at": now, "updated_at": now, **pos_row}
                        pdata = {k: v for k, v in pdata.items() if k in pcols}
                        if pdata:
                            ks = ", ".join(pdata.keys())
                            qs = ", ".join(["?"] * len(pdata))
                            conn.execute(f"INSERT OR REPLACE INTO {pos_table} ({ks}) VALUES ({qs})", tuple(pdata.values()))
                    conn.commit()
                except Exception:
                    pass
    except Exception:
        pass

    # 4. Sincronizar en memoria con el bot del usuario para que aparezca al instante en la barra inferior
    if pos_row:
        try:
            bot = bot_manager.get_bot(uid)
            if bot is not None and hasattr(bot, "open_positions") and isinstance(bot.open_positions, dict):
                tk = pos_row["ticker"]
                sd = pos_row["side"]
                add_ct = int(pos_row["contracts"])
                px = int(pos_row["entry_cents"])
                cur = bot.open_positions.get(tk)
                if cur and str(cur.get("side", "")).lower() == sd:
                    old_ct = int(cur.get("contracts", 0))
                    old_px = int(cur.get("entry_cents", px))
                    new_ct = old_ct + add_ct
                    cur["contracts"] = new_ct
                    cur["entry_cents"] = int(round((old_ct * old_px + add_ct * px) / max(1, new_ct)))
                    cur["trail_armed"] = False
                    cur["be_armed"] = False
                else:
                    bot.open_positions[tk] = {
                        "ticker": tk,
                        "side": sd,
                        "entry_cents": px,
                        "contracts": add_ct,
                    }
        except Exception:
            pass

@app.post("/api/manual/order")
async def api_manual_order(request: Request, user: dict = Depends(get_current_user)):
    from kalshi_client import KalshiClient

    if not is_subscription_active(user):
        return JSONResponse({"ok": False, "error": "Suscripción vencida. Renueva tu plan para operar."}, status_code=402)
    cfg = get_config(user["id"])
    if not _has_api_keys(cfg):
        return JSONResponse({"ok": False, "error": "Primero configura tus claves API en ⚙️ Ajustes."}, status_code=400)
    if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
        return JSONResponse({"ok": False, "error": "Modo LIVE bloqueado por ALLOW_LIVE_TRADING."}, status_code=403)

    body = await request.json()
    side = str(body.get("side", "yes")).lower()
    if side not in ("yes", "no"):
        return JSONResponse({"ok": False, "error": "Lado inválido (yes/no)."}, status_code=400)

    try:
        order_type = str(body.get("order_type", "ioc")).lower()
        if order_type not in ("ioc", "limit"):
            return JSONResponse({"ok": False, "error": "Tipo de orden inválido."}, status_code=400)
        contracts = max(1, min(100, int(body.get("contracts") or 1)))
        limit_cents = body.get("limit_cents")
        auto_tp = max(0, min(80, int(body.get("auto_tp_cents") or 0)))
        client = bot_manager.get_bot(user["id"])._get_client(cfg)
        series = (cfg.get("series_ticker") or "KXBTC15M").strip()
        mkts = await client.get_open_markets(series) or []
        mkt = _pick_active_market(mkts)
        if not mkt or not mkt.get("ticker"):
            return JSONResponse({"ok": False, "error": "No hay mercado activo disponible."}, status_code=404)
        ticker = mkt["ticker"]

        # Leer precios reales (soporta orderbook y orderbook_fp + validación 1..99)
        raw_ob = await client._request("GET", f"/trade-api/v2/markets/{ticker}/orderbook?depth=5")
        ob_s = KalshiClient.parse_orderbook_summary(raw_ob, top_n=3)
        _raw_md = getattr(bot_manager.get_bot(user["id"]), "last_market_data", None) or {}
        bot_md = _raw_md if _raw_md.get("ticker") == ticker else {}
        from bot_engine import _cents_from_market as _cfm_man
        best_yes_bid = ob_s["yes_bid"] or bot_md.get("yes_bid") or _cfm_man(mkt, "yes_bid", "yes_bid_dollars")
        best_no_bid = ob_s["no_bid"] or bot_md.get("no_bid") or _cfm_man(mkt, "no_bid", "no_bid_dollars")

        bot_inst = bot_manager.get_bot(user["id"])
        prev_pos = bot_inst.open_positions.get(ticker)
        if prev_pos and str(prev_pos.get("side", "")).lower() != side:
            return JSONResponse({"ok": False, "error": f"Ya tienes posición {str(prev_pos.get('side')).upper()} abierta en {ticker}. Ciérrala antes de operar el lado opuesto."}, status_code=400)

        if order_type == "limit":
            if limit_cents is not None and str(limit_cents).strip() != "":
                price = int(limit_cents)
            else:
                base_bid = best_yes_bid if side == "yes" else best_no_bid
                price = min(99, int(base_bid) + 1) if base_bid is not None else None
        else:
            if side == "yes":
                price = (100 - int(best_no_bid)) if best_no_bid is not None else (bot_md.get("yes_ask") or _cfm_man(mkt, "yes_ask", "yes_ask_dollars"))
            else:
                price = (100 - int(best_yes_bid)) if best_yes_bid is not None else (bot_md.get("no_ask") or _cfm_man(mkt, "no_ask", "no_ask_dollars"))

        if price is None or not (1 <= int(price) <= 99):
            return JSONResponse({"ok": False, "error": "Sin precio de mercado en vivo disponible. Intenta de nuevo en unos segundos."}, status_code=400)

        price = int(price)
        est_cost = (price / 100.0) * contracts
        bal = await client.get_balance()
        if bal is not None and est_cost > float(bal) * 0.95:
            return JSONResponse({"ok": False, "error": f"Saldo insuficiente (${bal:.2f}) para esta orden (${est_cost:.2f})."}, status_code=400)
        today_sp = get_today_spend(cfg["mode"], user_id=user["id"])
        if today_sp + est_cost > float(cfg["max_daily_spend_usd"]):
            return JSONResponse({"ok": False, "error": f"Orden bloqueada por límite diario (${today_sp:.2f} + ${est_cost:.2f} > ${float(cfg['max_daily_spend_usd']):.2f})."}, status_code=400)

        if order_type == "limit":
            res = await client.place_resting_buy_order(ticker, side, contracts, price)
        else:
            res = await client.place_limit_order(ticker, side, contracts, price)

        raw_resp = (res or {}).get("response") or res or {}
        order_obj = raw_resp.get("order") or raw_resp if isinstance(raw_resp, dict) else {}
        raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
        filled = int(float(raw_filled or 0))
        if order_type != "limit" and filled <= 0:
            return JSONResponse({"ok": False, "error": f"Orden IOC no llenada en {ticker} @ {price}¢."}, status_code=400)
        if filled > 0:
            avg_raw = order_obj.get("average_fill_price")
            try:
                if avg_raw is not None and str(avg_raw).strip() != "":
                    val_f = float(avg_raw)
                    avg_book = int(round(val_f * 100)) if val_f <= 1.0 else int(round(val_f))
                    if 1 <= avg_book <= 99:
                        price = max(1, min(99, (100 - avg_book) if side == "no" else avg_book))
            except Exception:
                pass

        _COPILOT_CACHE.pop(user["id"], None)
        mode_str = str(cfg.get("mode", "demo")).lower()
        mode_lbl = "REAL" if mode_str == "live" else "DEMO"
        cost_usd_val = round(((filled if filled > 0 else contracts) * int(price)) / 100.0, 2)
        tp_placed = None
        tp_order_id = None
        if filled > 0:
            log_msg = f"COMPRA {mode_lbl} {filled}x {side.upper()} en {ticker} @ {int(price)}¢ (${cost_usd_val:.2f}) | Manual {order_type.upper()}"
            _record_manual_db(
                user["id"],
                "TRADE",
                log_msg,
                trade_row={
                    "mode": mode_str,
                    "ticker": ticker,
                    "side": side,
                    "price_cents": int(price),
                    "contracts": filled,
                    "cost_usd": cost_usd_val,
                    "reason": f"Manual Terminal v3.0 ({order_type.upper()})",
                    "client_order_id": str(order_obj.get("client_order_id") or order_obj.get("order_id") or ""),
                    "pnl_usd": 0.0,
                },
                pos_row={
                    "mode": mode_str,
                    "ticker": ticker,
                    "side": side,
                    "entry_cents": int(price),
                    "contracts": filled,
                },
            )
            bot_cur = bot_manager.get_bot(user["id"])
            p_mem = bot_cur.open_positions.get(ticker)
            if p_mem and p_mem.get("tp_order_id"):
                await client.cancel_order(p_mem.pop("tp_order_id"))
                p_mem.pop("tp_price", None)
                from database import save_position as _save_pos_clr
                _save_pos_clr(mode_str, ticker, p_mem["side"], p_mem["entry_cents"], p_mem["contracts"], user_id=user["id"])
                await asyncio.sleep(0.30)
            if auto_tp > 0:
                tp_qty = int(p_mem["contracts"]) if p_mem else filled
                tp_base = int(p_mem["entry_cents"]) if p_mem else int(price)
                tp_price = min(99, tp_base + auto_tp)
                try:
                    tp_res = await client.place_resting_sell_order(ticker, side, tp_qty, tp_price)
                    tp_placed = tp_price
                    tp_order_id = (tp_res or {}).get("order_id")
                    if p_mem and tp_order_id:
                        p_mem["tp_order_id"] = tp_order_id
                        p_mem["tp_price"] = tp_placed
                        from database import save_position as _save_pos
                        _save_pos(mode_str, ticker, p_mem["side"], p_mem["entry_cents"], p_mem["contracts"], user_id=user["id"], tp_order_id=tp_order_id, tp_price=tp_placed)
                    _record_manual_db(user["id"], "INFO", f"TP Maker colocado en libro: {tp_qty}x {side.upper()} en {ticker} @ {tp_placed}¢")
                except Exception as tp_ex:
                    _record_manual_db(user["id"], "WARN", f"No se pudo colocar Auto-TP en {ticker}: {tp_ex}")
        else:
            _record_manual_db(user["id"], "INFO", f"Orden Limit Maker colocada: {contracts}x {side.upper()} en {ticker} @ {int(price)}¢ (pendiente en libro)")
        record_audit(user["id"], user["email"], "MANUAL_ORDER", target=ticker, details=f"{order_type.upper()} {contracts}x {side.upper()} @ {price}¢ (filled={filled}, tp={tp_placed})", ip_address=_client_ip(request))
        return JSONResponse({
            "ok": True,
            "ticker": ticker,
            "side": side,
            "order_type": order_type,
            "price_cents": int(price),
            "contracts": contracts,
            "filled": filled,
            "tp_cents": tp_placed,
            "cost_usd": round((filled * int(price)) / 100.0, 2),
        })
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=400)

@app.post("/api/manual/cancel-order")
async def api_manual_cancel_order(request: Request, user: dict = Depends(get_current_user)):
    from kalshi_client import KalshiClient
    cfg = get_config(user["id"])
    body = await request.json()
    oid = str(body.get("order_id") or "").strip()
    if not oid or not _has_api_keys(cfg):
        return JSONResponse({"ok": False, "error": "Orden o claves inválidas."}, status_code=400)
    try:
        client = bot_manager.get_bot(user["id"])._get_client(cfg)
        await client.cancel_order(oid)
        b_c1 = bot_manager.get_bot(user["id"])
        from database import save_position as _sv_c1
        for _tk, _p in list(b_c1.open_positions.items()):
            if _p.get("tp_order_id") == oid:
                _p.pop("tp_order_id", None)
                _p.pop("tp_price", None)
                _sv_c1(cfg["mode"], _tk, _p["side"], int(_p["entry_cents"]), int(_p["contracts"]), user_id=user["id"], trail_armed=bool(_p.get("trail_armed")), be_armed=bool(_p.get("be_armed")), is_external=bool(_p.get("external")))
        _COPILOT_CACHE.pop(user["id"], None)
        record_audit(user["id"], user["email"], "MANUAL_CANCEL_ORDER", target=oid, ip_address=_client_ip(request))
        _record_manual_db(user["id"], "INFO", f"Orden manual cancelada en Kalshi ({oid[:10]}...)")
        return JSONResponse({"ok": True})
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=400)


@app.post("/api/manual/cancel-all")
async def api_manual_cancel_all(request: Request, user: dict = Depends(get_current_user)):
    from kalshi_client import KalshiClient
    cfg = get_config(user["id"])
    if not _has_api_keys(cfg):
        return JSONResponse({"ok": False, "error": "Claves API no configuradas."}, status_code=400)
    try:
        client = bot_manager.get_bot(user["id"])._get_client(cfg)
        canceled = await client.cancel_all_orders()
        b_ca = bot_manager.get_bot(user["id"])
        from database import save_position as _sv_ca
        for _tk, _p in list(b_ca.open_positions.items()):
            if _p.get("tp_order_id"):
                _p.pop("tp_order_id", None)
                _p.pop("tp_price", None)
                _sv_ca(cfg["mode"], _tk, _p["side"], int(_p["entry_cents"]), int(_p["contracts"]), user_id=user["id"], trail_armed=bool(_p.get("trail_armed")), be_armed=bool(_p.get("be_armed")), is_external=bool(_p.get("external")))
        _COPILOT_CACHE.pop(user["id"], None)
        record_audit(user["id"], user["email"], "MANUAL_CANCEL_ALL", details=f"{canceled} órdenes canceladas", ip_address=_client_ip(request))
        _record_manual_db(user["id"], "INFO", f"Canceladas {canceled} órdenes pendientes desde Terminal v3.0")
        return JSONResponse({"ok": True, "canceled": canceled})
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=400)


@app.post("/api/backtest")
async def api_backtest(request: Request, user: dict = Depends(get_current_user)):
    from backtester import run_presets_backtest
    cfg = get_config(user["id"])
    body = await request.json()
    series = str(body.get("series_ticker") or cfg.get("series_ticker") or "KXBTC15M").strip().upper()
    if series not in {"KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M"}:
        return JSONResponse({"ok": False, "error": "Serie inválida."}, status_code=400)
    hours = max(4, min(48, int(body.get("hours") or 24)))
    fixed_ct = max(0, min(10, int(body.get("contracts") if body.get("contracts") is not None else 1)))
    try:
        res = await run_presets_backtest(series, cfg, hours=hours, fixed_contracts=fixed_ct)
        return JSONResponse(res)
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=400)
