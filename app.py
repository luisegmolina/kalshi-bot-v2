
def get_app_version() -> str:
    try:
        with open("version.txt", "r", encoding="utf-8") as f:
            return f.read().strip() or "2.1"
    except Exception:
        return "2.1"

import os
import secrets
from fastapi import FastAPI, Request, Form, Depends, HTTPException, status
from fastapi.responses import HTMLResponse, RedirectResponse, JSONResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.templating import Jinja2Templates
from database import init_db, get_config, save_config, get_recent_trades, clear_trades, get_recent_logs, clear_logs, get_today_spend
from bot_engine import bot

init_db()

app = FastAPI(title="Kalshi Auto-Trading Bot v2")
templates = Jinja2Templates(directory="templates")
security = HTTPBasic()

ADMIN_USER = os.getenv("ADMIN_USER", "")
ADMIN_PASS = os.getenv("ADMIN_PASS", "")

if not ADMIN_USER or not ADMIN_PASS:
    raise RuntimeError("Configura ADMIN_USER y ADMIN_PASS como variables de entorno antes de iniciar el panel.")
if len(ADMIN_PASS) < 12:
    raise RuntimeError("ADMIN_PASS debe tener al menos 12 caracteres.")


def verify_admin(credentials: HTTPBasicCredentials = Depends(security)):
    ok_user = secrets.compare_digest(credentials.username, ADMIN_USER)
    ok_pass = secrets.compare_digest(credentials.password, ADMIN_PASS)
    if not (ok_user and ok_pass):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Credenciales inválidas",
            headers={"WWW-Authenticate": "Basic"},
        )
    return credentials.username


@app.get("/", response_class=HTMLResponse)
async def dashboard(request: Request, _: str = Depends(verify_admin)):
    cfg = get_config()
    return templates.TemplateResponse("index.html", {
        "request": request,
            "app_version": get_app_version(),
        "cfg": cfg,
        "running": bot.running,
        "balance": bot.last_balance,
        "market_info": bot.last_market_info,
        "analysis": bot.last_analysis,
        "today_spend": get_today_spend(cfg["mode"]),
        "trades": get_recent_trades(),
        "logs": get_recent_logs(),
        "open_positions": list(bot.open_positions.items()) if isinstance(bot.open_positions, dict) else [],
        "allow_live": os.getenv("ALLOW_LIVE_TRADING", "0") == "1",
    })


@app.get("/api/live")
async def api_live(_: str = Depends(verify_admin)):
    cfg = get_config()
    trades = [dict(t) if not isinstance(t, dict) else t for t in get_recent_trades()]
    logs = [dict(l) if not isinstance(l, dict) else l for l in get_recent_logs()]
    return JSONResponse({
        "running": bot.running,
        "balance": bot.last_balance,
        "market_info": bot.last_market_info,
        "analysis": bot.last_analysis,
        "today_spend": get_today_spend(cfg["mode"]),
        "trades": trades,
        "logs": logs,
        "open_positions": [{"ticker": k, **v} for k, v in bot.open_positions.items()] if isinstance(bot.open_positions, dict) else [],
        "market_data": getattr(bot, "last_market_data", {}),
        "allow_live": os.getenv("ALLOW_LIVE_TRADING", "0") == "1",
    })


@app.post("/config")
async def update_config(
    _: str = Depends(verify_admin),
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
    max_daily_loss_usd: float = Form(20.0),
    reentry_cooldown_sec: int = Form(60),
    maker_entry: int = Form(0),
    maker_timeout_sec: int = Form(12),
    trade_start_hour: int = Form(0),
    trade_end_hour: int = Form(23),
):
    # Validación del lado servidor: los límites HTML se pueden omitir.
    if mode not in {"demo", "live"}:
        raise HTTPException(422, "Modo inválido.")
    if strategy_mode not in {"pro_context", "round_winner", "auto_hybrid", "auto_trend", "auto_reversion", "manual", "copilot_manual"}:
        raise HTTPException(422, "Estrategia inválida.")
    if side not in {"yes", "no"}:
        raise HTTPException(422, "Lado inválido.")
    if not series_ticker.strip() or len(series_ticker.strip()) > 80:
        raise HTTPException(422, "Ticker de serie inválido.")
    if not (1 <= min_price_cents <= max_price_cents <= 99):
        raise HTTPException(422, "Rango de precios inválido (1–99 y mínimo ≤ máximo).")
    if not (0 <= min_minutes_left <= max_minutes_left <= 1440):
        raise HTTPException(422, "Ventana de minutos inválida.")
    if not (1 <= contracts_per_trade <= 10000):
        raise HTTPException(422, "Número de contratos inválido.")
    if not (0.01 <= max_daily_spend_usd <= 1_000_000):
        raise HTTPException(422, "Límite diario inválido.")
    if not (1 <= max_trades_per_market <= 100):
        raise HTTPException(422, "Límite de operaciones por mercado inválido.")
    if not (3 <= poll_interval_sec <= 3600):
        raise HTTPException(422, "Intervalo de escaneo inválido.")
    if not (0 <= tp_cents <= 99 and 0 <= sl_cents <= 99):
        raise HTTPException(422, "Take Profit / Stop Loss inválido.")
    if not (0 <= min_edge_cents <= 99 and 0 <= max_spread_cents <= 99):
        raise HTTPException(422, "Edge / spread inválido.")
    if not (0.05 <= kelly_fraction <= 0.50 and 0 <= min_atr_pct <= 10):
        raise HTTPException(422, "Parámetros cuantitativos inválidos.")
    if not (0 <= rsi_oversold < rsi_overbought <= 100):
        raise HTTPException(422, "Los umbrales RSI deben cumplir sobreventa < sobrecompra.")
    current = get_config()
    updates = {
        "tp_cents": tp_cents,
        "sl_cents": sl_cents,
        "mode": mode,
        "api_key_id": api_key_id.strip(),
        "private_key_pem": private_key_pem.strip() if private_key_pem.strip() else current["private_key_pem"],
        "series_ticker": series_ticker.upper().strip(),
        "strategy_mode": strategy_mode,
        "side": side,
        "rsi_overbought": rsi_overbought,
        "rsi_oversold": rsi_oversold,
        "min_price_cents": min_price_cents,
        "max_price_cents": max_price_cents,
        "min_minutes_left": min_minutes_left,
        "max_minutes_left": max_minutes_left,
        "contracts_per_trade": contracts_per_trade,
        "max_daily_spend_usd": max_daily_spend_usd,
        "max_trades_per_market": max_trades_per_market,
        "poll_interval_sec": poll_interval_sec,
        "min_edge_cents": min_edge_cents,
        "max_spread_cents": max_spread_cents,
        "use_kelly": use_kelly,
        "kelly_fraction": kelly_fraction,
        "min_atr_pct": min_atr_pct,
        "max_daily_loss_usd": max_daily_loss_usd,
        "reentry_cooldown_sec": reentry_cooldown_sec,
        "maker_entry": maker_entry,
        "maker_timeout_sec": maker_timeout_sec,
        "trade_start_hour": trade_start_hour,
        "trade_end_hour": trade_end_hour,
    }
    save_config(updates)
    return RedirectResponse("/", status_code=303)


@app.post("/start")
async def start_bot(_: str = Depends(verify_admin)):
    cfg = get_config()
    if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
        raise HTTPException(403, "Trading LIVE bloqueado por seguridad. Define ALLOW_LIVE_TRADING=1 tras validar DEMO.")
    bot.start()
    return RedirectResponse("/", status_code=303)


@app.post("/stop")
async def stop_bot(_: str = Depends(verify_admin)):
    bot.stop()
    return RedirectResponse("/", status_code=303)


@app.post("/kill")
async def kill_bot(_: str = Depends(verify_admin)):
    await bot.kill_switch()
    return RedirectResponse("/", status_code=303)


@app.post("/logs/clear")
async def api_clear_logs(_: str = Depends(verify_admin)):
    clear_logs()
    return JSONResponse({"ok": True})


@app.post("/trades/clear")
async def api_clear_trades(_: str = Depends(verify_admin)):
    clear_trades()
    return JSONResponse({"ok": True})


# ================= BLOQUEO POR PIN (SITE GATE) =================
import os as _pin_os
import hmac as _pin_hmac
import hashlib as _pin_hashlib
from fastapi import Request as _PinRequest, Form as _PinForm
from fastapi.responses import HTMLResponse as _PinHTML, RedirectResponse as _PinRedirect, JSONResponse as _PinJSON

def _pin_cookie_token(pin: str) -> str:
    return _pin_hashlib.sha256(f"kalshi-pin-gate::{pin}".encode("utf-8")).hexdigest()

def _render_pin_page(error: str = "") -> str:
    err_html = f'<div class="rounded-xl bg-rose-500/15 border border-rose-400/30 text-rose-300 text-xs px-3 py-2">{error}</div>' if error else ""
    return f"""<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#04070f" />
  <title>Acceso Privado · Kalshi Quant Pro</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="min-h-screen bg-[#04070f] text-slate-100 flex items-center justify-center p-4">
  <form method="post" action="/pin" class="w-full max-w-xs rounded-3xl border border-white/10 bg-slate-900/80 backdrop-blur-xl p-6 shadow-2xl shadow-black/60 space-y-4">
    <div class="text-center space-y-1">
      <div class="text-2xl">🔐</div>
      <h1 class="text-lg font-bold text-white tracking-tight">Kalshi Quant Pro</h1>
      <p class="text-xs text-slate-400">Ingresa tu PIN de acceso privado</p>
    </div>
    {err_html}
    <input type="password" name="pin" inputmode="numeric" autocomplete="current-password" autofocus required
      placeholder="••••"
      class="w-full text-center tracking-[0.4em] text-xl font-mono bg-slate-950/80 border border-white/15 rounded-2xl px-4 py-3 text-white outline-none focus:border-emerald-400/70" />
    <button type="submit" class="w-full bg-gradient-to-r from-emerald-500 to-sky-500 hover:from-emerald-400 hover:to-sky-400 text-slate-950 font-bold text-sm py-3 rounded-2xl transition cursor-pointer">
      Desbloquear panel
    </button>
  </form>
</body>
</html>"""

@app.middleware("http")
async def _panel_pin_middleware(request: _PinRequest, call_next):
    expected_pin = (_pin_os.getenv("PANEL_PIN") or "").strip()
    if not expected_pin:
        return await call_next(request)

    path = request.url.path
    if path in ("/pin", "/logout", "/health", "/favicon.ico", "/sw.js"):
        return await call_next(request)

    cookie_val = request.cookies.get("kalshi_pin_auth", "")
    expected_token = _pin_cookie_token(expected_pin)
    if cookie_val and _pin_hmac.compare_digest(cookie_val, expected_token):
        return await call_next(request)

    if path.startswith("/api/"):
        return _PinJSON({"detail": "PIN requerido"}, status_code=401)
    return _PinRedirect(url="/pin", status_code=303)

@app.get("/pin", response_class=_PinHTML)
async def _pin_get():
    if not (_pin_os.getenv("PANEL_PIN") or "").strip():
        return _PinRedirect(url="/", status_code=303)
    return _PinHTML(_render_pin_page())

@app.post("/pin")
async def _pin_post(pin: str = _PinForm("")):
    expected_pin = (_pin_os.getenv("PANEL_PIN") or "").strip()
    if not expected_pin:
        return _PinRedirect(url="/", status_code=303)
    if _pin_hmac.compare_digest(pin.strip(), expected_pin):
        resp = _PinRedirect(url="/", status_code=303)
        resp.set_cookie(
            key="kalshi_pin_auth",
            value=_pin_cookie_token(expected_pin),
            httponly=True,
            samesite="lax",
            max_age=60 * 60 * 24 * 14,
        )
        return resp
    return _PinHTML(_render_pin_page("PIN incorrecto. Intenta de nuevo."), status_code=401)

@app.get("/logout")
async def _pin_logout():
    resp = _PinRedirect(url="/pin", status_code=303)
    resp.delete_cookie("kalshi_pin_auth")
    return resp

# ================= WEB PUSH (SERVICE WORKER + SUSCRIPCIONES) =================
from fastapi.responses import Response as _PushResp
from database import save_push_subscription as _save_push_sub, delete_push_subscription as _del_push_sub

_SW_JS = """self.addEventListener('push', function(event) {
  let data = { title: 'Kalshi Quant Pro', body: 'Nueva operación ejecutada', url: '/' };
  try { if (event.data) data = Object.assign(data, event.data.json()); } catch (_) {}
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: 'kalshi-trade-' + Date.now(),
      renotify: true,
      vibrate: [180, 80, 180],
      data: { url: data.url || '/' }
    })
  );
});
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(clients.openWindow(targetUrl));
});
"""

@app.get("/sw.js")
async def _service_worker():
    return _PushResp(content=_SW_JS, media_type="application/javascript", headers={"Cache-Control": "no-cache"})

@app.get("/api/push/vapid-key")
async def _push_vapid_key():
    return JSONResponse({"public_key": (os.getenv("VAPID_PUBLIC_KEY") or "").strip()})

@app.post("/api/push/subscribe")
async def _push_subscribe(request: Request):
    body = await request.json()
    endpoint = (body.get("endpoint") or "").strip()
    keys = body.get("keys") or {}
    p256dh = (keys.get("p256dh") or "").strip()
    auth = (keys.get("auth") or "").strip()
    if not (endpoint and p256dh and auth):
        raise HTTPException(400, "Suscripción Web Push incompleta")
    _save_push_sub(endpoint, p256dh, auth)
    return JSONResponse({"ok": True})

@app.post("/api/push/unsubscribe")
async def _push_unsubscribe(request: Request):
    body = await request.json()
    endpoint = (body.get("endpoint") or "").strip()
    if endpoint:
        _del_push_sub(endpoint)
    return JSONResponse({"ok": True})

# ================= PRO: FLATTEN, ANALYTICS & CSV EXPORT =================
import csv as _csv, io as _io
from fastapi.responses import Response as _ProResp
from database import get_analytics_summary as _get_analytics, get_all_trades_for_csv as _get_csv_trades

@app.get("/api/analytics")
async def _api_analytics(_: str = Depends(verify_admin)):
    cfg = get_config()
    return JSONResponse(_get_analytics(cfg["mode"]))

@app.post("/api/position/close")
async def _api_close_position(request: Request, _: str = Depends(verify_admin)):
    body = await request.json()
    ticker = (body.get("ticker") or "").strip()
    if not ticker:
        raise HTTPException(400, "Falta ticker")
    res = await bot.flatten_position(ticker)
    return JSONResponse(res, status_code=(200 if res.get("ok") else 400))

@app.get("/api/export/trades.csv")
async def _api_export_csv(_: str = Depends(verify_admin)):
    cfg = get_config()
    rows = _get_csv_trades(cfg["mode"])
    buf = _io.StringIO()
    cols = ["id", "created_at", "mode", "ticker", "side", "contracts", "price_cents", "cost_usd", "pnl_usd", "status", "reason", "client_order_id"]
    w = _csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow(r)
    return _ProResp(
        content=buf.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="kalshi_trades_{cfg["mode"]}.csv"'},
    )



@app.post("/api/manual/buy")
async def _api_manual_buy(request: Request, _: str = Depends(verify_admin)):
    body = await request.json()
    side = (body.get("side") or "").strip().lower()
    contracts = body.get("contracts")
    res = await bot.manual_buy(side, contracts)
    return JSONResponse(res, status_code=(200 if res.get("ok") else 400))
