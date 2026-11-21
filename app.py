import os
import secrets
from fastapi import FastAPI, Request, Form, Depends, HTTPException, status
from fastapi.responses import HTMLResponse, RedirectResponse, JSONResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.templating import Jinja2Templates
from database import init_db, get_config, save_config, get_recent_trades, get_recent_logs, get_today_spend
from bot_engine import bot

init_db()

app = FastAPI(title="Kalshi Auto-Trading Bot v2")
templates = Jinja2Templates(directory="templates")
security = HTTPBasic()

ADMIN_USER = os.getenv("ADMIN_USER", "admin")
ADMIN_PASS = os.getenv("ADMIN_PASS", "cambia_esta_clave_123")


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
        "cfg": cfg,
        "running": bot.running,
        "balance": bot.last_balance,
        "market_info": bot.last_market_info,
        "analysis": bot.last_analysis,
        "today_spend": get_today_spend(cfg["mode"]),
        "trades": get_recent_trades(),
        "logs": get_recent_logs(),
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
