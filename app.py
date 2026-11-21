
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
):
    # Validación del lado servidor: los límites HTML se pueden omitir.
    if mode not in {"demo", "live"}:
        raise HTTPException(422, "Modo inválido.")
    if strategy_mode not in {"pro_context", "auto_hybrid", "auto_trend", "auto_reversion", "manual"}:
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
