import sqlite3
from datetime import datetime, timezone

import os
DB_PATH = os.getenv("DB_PATH", "bot.db")

DEFAULT_CONFIG = {
    "mode": "demo",                     # "demo" o "live"
    "api_key_id": "",
    "private_key_pem": "",
    "series_ticker": "KXBTC15M",        # Ej: KXBTC15M, KXETH15M, KXSOL15M
    "strategy_mode": "auto_hybrid",     # "auto_hybrid", "auto_trend", "auto_reversion", "manual"
    "side": "no",                       # Solo se usa si strategy_mode == "manual"
    "rsi_overbought": 68,               # Umbral RSI sobrecompra (busca reversión DOWN)
    "rsi_oversold": 32,                 # Umbral RSI sobreventa (busca reversión UP)
    "min_price_cents": 10,              # Precio mínimo del contrato (centavos)
    "max_price_cents": 65,              # Precio máximo del contrato (centavos)
    "min_minutes_left": 3,              # No entrar si falta menos de X min
    "max_minutes_left": 13,             # No entrar si falta más de X min
    "contracts_per_trade": 10,          # Contratos por operación
    "max_daily_spend_usd": 50.0,        # Límite máximo de gasto diario ($)
    "max_trades_per_market": 1,         # Máximo de entradas por mercado de 15m
    "poll_interval_sec": 5,             # Cada cuántos segundos escanea
    "tp_cents": 15,                     # Take Profit en centavos (0 = desactivado)
    "sl_cents": 15,                     # Stop Loss en centavos (0 = desactivado)
}


def get_conn():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    conn = get_conn()
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE IF NOT EXISTS config (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS trades (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            mode TEXT NOT NULL,
            ticker TEXT NOT NULL,
            side TEXT NOT NULL,
            price_cents INTEGER NOT NULL,
            contracts INTEGER NOT NULL,
            cost_usd REAL NOT NULL,
            client_order_id TEXT NOT NULL,
            status TEXT NOT NULL,
            reason TEXT DEFAULT ''
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            level TEXT NOT NULL,
            message TEXT NOT NULL
        )
    """)
    # Migración segura si ya existía una tabla trades anterior sin columna reason
    cols = [r["name"] for r in cur.execute("PRAGMA table_info(trades)").fetchall()]
    if "reason" not in cols:
        cur.execute("ALTER TABLE trades ADD COLUMN reason TEXT DEFAULT ''")

    for k, v in DEFAULT_CONFIG.items():
        cur.execute("INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)", (k, str(v)))
    conn.commit()
    conn.close()


def get_config() -> dict:
    conn = get_conn()
    rows = conn.execute("SELECT key, value FROM config").fetchall()
    conn.close()
    cfg = {r["key"]: r["value"] for r in rows}
    return {
        "mode": cfg.get("mode", "demo"),
        "api_key_id": cfg.get("api_key_id", ""),
        "private_key_pem": cfg.get("private_key_pem", ""),
        "series_ticker": cfg.get("series_ticker", "KXBTC15M").upper().strip(),
        "strategy_mode": cfg.get("strategy_mode", "auto_hybrid"),
        "side": cfg.get("side", "no").lower(),
        "rsi_overbought": float(cfg.get("rsi_overbought", 68)),
        "rsi_oversold": float(cfg.get("rsi_oversold", 32)),
        "min_price_cents": int(cfg.get("min_price_cents", 10)),
        "max_price_cents": int(cfg.get("max_price_cents", 65)),
        "min_minutes_left": float(cfg.get("min_minutes_left", 3)),
        "max_minutes_left": float(cfg.get("max_minutes_left", 13)),
        "contracts_per_trade": int(cfg.get("contracts_per_trade", 10)),
        "max_daily_spend_usd": float(cfg.get("max_daily_spend_usd", 50.0)),
        "max_trades_per_market": int(cfg.get("max_trades_per_market", 1)),
        "poll_interval_sec": max(3, int(cfg.get("poll_interval_sec", 5))),
        "tp_cents": int(cfg.get("tp_cents", 15)),
        "sl_cents": int(cfg.get("sl_cents", 15)),
    }


def save_config(updates: dict):
    conn = get_conn()
    cur = conn.cursor()
    for k, v in updates.items():
        if k in DEFAULT_CONFIG:
            cur.execute("REPLACE INTO config (key, value) VALUES (?, ?)", (k, str(v)))
    conn.commit()
    conn.close()


def add_log(level: str, message: str):
    conn = get_conn()
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    conn.execute("INSERT INTO logs (created_at, level, message) VALUES (?, ?, ?)", (now, level, message))
    conn.execute("DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 250)")
    conn.commit()
    conn.close()


def record_trade(
    mode: str,
    ticker: str,
    side: str,
    price_cents: int,
    contracts: int,
    client_order_id: str,
    status: str,
    reason: str = "",
):
    conn = get_conn()
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    cost_usd = round((price_cents / 100.0) * contracts, 2)
    conn.execute(
        """INSERT INTO trades
           (created_at, mode, ticker, side, price_cents, contracts, cost_usd, client_order_id, status, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (now, mode, ticker, side, price_cents, contracts, cost_usd, client_order_id, status, reason),
    )
    conn.commit()
    conn.close()


def get_today_spend(mode: str) -> float:
    conn = get_conn()
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    row = conn.execute(
        "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM trades WHERE mode = ? AND created_at LIKE ?",
        (mode, f"{today}%"),
    ).fetchone()
    conn.close()
    return float(row["total"])


def count_trades_for_ticker(mode: str, ticker: str) -> int:
    conn = get_conn()
    row = conn.execute(
        "SELECT COUNT(*) AS cnt FROM trades WHERE mode = ? AND ticker = ?",
        (mode, ticker),
    ).fetchone()
    conn.close()
    return int(row["cnt"])


def get_recent_trades(limit: int = 30):
    conn = get_conn()
    rows = conn.execute("SELECT * FROM trades ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]


def get_recent_logs(limit: int = 60):
    conn = get_conn()
    rows = conn.execute("SELECT * FROM logs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
    conn.close()
    return [dict(r) for r in rows]
