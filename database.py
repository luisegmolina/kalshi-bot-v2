import os
import sqlite3
from datetime import datetime, timezone

DB_PATH = os.getenv("DB_PATH", "kalshi_bot.db")

DEFAULT_CONFIG = {
    "mode": "demo",
    "api_key_id": "",
    "private_key_pem": "",
    "series_ticker": "KXBTC15M",
    "strategy_mode": "pro_context",
    "side": "no",
    "rsi_overbought": 72.0,
    "rsi_oversold": 28.0,
    "min_price_cents": 12,
    "max_price_cents": 75,
    "min_minutes_left": 2.0,
    "max_minutes_left": 12.0,
    "contracts_per_trade": 3,
    "max_daily_spend_usd": 25.0,
    "max_trades_per_market": 1,
    "poll_interval_sec": 5,
    "tp_cents": 15,
    "sl_cents": 0,
    "min_edge_cents": 5,
    "max_spread_cents": 6,
    "use_kelly": 1,
    "kelly_fraction": 0.25,
    "min_atr_pct": 0.04,
    "max_daily_loss_usd": 20.0,
    "reentry_cooldown_sec": 60,
    "maker_entry": 0,
    "maker_timeout_sec": 12,
    "trade_start_hour": 0,
    "trade_end_hour": 23,
}


def _conn():
    db_dir = os.path.dirname(DB_PATH)
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def _cast_value(key: str, val):
    if val is None or key not in DEFAULT_CONFIG:
        return val
    default = DEFAULT_CONFIG[key]
    try:
        if isinstance(default, int):
            return int(float(val))
        if isinstance(default, float):
            return float(val)
        return str(val)
    except Exception:
        return default


def _create_config_table(conn):
    conn.execute("""
        CREATE TABLE IF NOT EXISTS config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            mode TEXT DEFAULT 'demo',
            api_key_id TEXT DEFAULT '',
            private_key_pem TEXT DEFAULT '',
            series_ticker TEXT DEFAULT 'KXBTC15M',
            strategy_mode TEXT DEFAULT 'pro_context',
            side TEXT DEFAULT 'no',
            rsi_overbought REAL DEFAULT 72.0,
            rsi_oversold REAL DEFAULT 28.0,
            min_price_cents INTEGER DEFAULT 12,
            max_price_cents INTEGER DEFAULT 75,
            min_minutes_left REAL DEFAULT 2.0,
            max_minutes_left REAL DEFAULT 12.0,
            contracts_per_trade INTEGER DEFAULT 3,
            max_daily_spend_usd REAL DEFAULT 25.0,
            max_trades_per_market INTEGER DEFAULT 1,
            poll_interval_sec INTEGER DEFAULT 5,
            tp_cents INTEGER DEFAULT 15,
            sl_cents INTEGER DEFAULT 0,
            min_edge_cents INTEGER DEFAULT 5,
            max_spread_cents INTEGER DEFAULT 6,
            use_kelly INTEGER DEFAULT 1,
            kelly_fraction REAL DEFAULT 0.25,
            min_atr_pct REAL DEFAULT 0.04,
            max_daily_loss_usd REAL DEFAULT 20.0,
            reentry_cooldown_sec INTEGER DEFAULT 60,
            maker_entry INTEGER DEFAULT 0,
            maker_timeout_sec INTEGER DEFAULT 12,
            trade_start_hour INTEGER DEFAULT 0,
            trade_end_hour INTEGER DEFAULT 23
        )
    """)


def init_db():
    with _conn() as conn:
        existing_cols = {
            row["name"] for row in conn.execute("PRAGMA table_info(config)").fetchall()
        }

        # Si existe una tabla config vieja sin columna 'id', rescatar datos y migrar
        preserved = {}
        if existing_cols and "id" not in existing_cols:
            if "key" in existing_cols and "value" in existing_cols:
                for row in conn.execute("SELECT key, value FROM config").fetchall():
                    k = row["key"]
                    if k in DEFAULT_CONFIG:
                        preserved[k] = _cast_value(k, row["value"])
            else:
                row = conn.execute("SELECT * FROM config LIMIT 1").fetchone()
                if row:
                    for k in row.keys():
                        if k in DEFAULT_CONFIG and row[k] is not None:
                            preserved[k] = _cast_value(k, row[k])

            conn.execute("DROP TABLE config")
            existing_cols = set()

        _create_config_table(conn)

        # Agregar columnas nuevas si venía de una versión anterior con 'id'
        if existing_cols:
            migrations = {
                "tp_cents": "INTEGER DEFAULT 15",
                "sl_cents": "INTEGER DEFAULT 0",
                "min_edge_cents": "INTEGER DEFAULT 5",
                "max_spread_cents": "INTEGER DEFAULT 6",
                "use_kelly": "INTEGER DEFAULT 1",
                "kelly_fraction": "REAL DEFAULT 0.25",
                "min_atr_pct": "REAL DEFAULT 0.04",
                "max_daily_loss_usd": "REAL DEFAULT 20.0",
                "reentry_cooldown_sec": "INTEGER DEFAULT 60",
                "maker_entry": "INTEGER DEFAULT 0",
                "maker_timeout_sec": "INTEGER DEFAULT 12",
                "trade_start_hour": "INTEGER DEFAULT 0",
                "trade_end_hour": "INTEGER DEFAULT 23",
            }
            for col, col_def in migrations.items():
                if col not in existing_cols:
                    conn.execute(f"ALTER TABLE config ADD COLUMN {col} {col_def}")

        conn.execute("INSERT OR IGNORE INTO config (id) VALUES (1)")

        if preserved:
            cols = ", ".join(f"{k} = ?" for k in preserved.keys())
            conn.execute(f"UPDATE config SET {cols} WHERE id = 1", list(preserved.values()))

        conn.execute("""
            CREATE TABLE IF NOT EXISTS trades (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL,
                mode TEXT NOT NULL,
                ticker TEXT NOT NULL,
                side TEXT NOT NULL,
                contracts INTEGER NOT NULL,
                price_cents INTEGER NOT NULL,
                cost_usd REAL NOT NULL,
                client_order_id TEXT,
                reason TEXT DEFAULT ''
            )
        """)

        conn.execute("""
            CREATE TABLE IF NOT EXISTS positions (
                mode TEXT NOT NULL,
                ticker TEXT NOT NULL,
                side TEXT NOT NULL,
                entry_cents INTEGER NOT NULL,
                contracts INTEGER NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (mode, ticker)
            )
        """)

        conn.execute("""
            CREATE TABLE IF NOT EXISTS logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL,
                level TEXT NOT NULL,
                message TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                endpoint TEXT PRIMARY KEY,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        conn.commit()


def get_config() -> dict:
    with _conn() as conn:
        row = conn.execute("SELECT * FROM config WHERE id = 1").fetchone()
        if not row:
            return dict(DEFAULT_CONFIG)
        cfg = dict(DEFAULT_CONFIG)
        for k in row.keys():
            if row[k] is not None:
                cfg[k] = row[k]
        return cfg


def save_config(updates: dict):
    allowed = set(DEFAULT_CONFIG.keys())
    clean = {k: v for k, v in updates.items() if k in allowed}
    if not clean:
        return
    cols = ", ".join(f"{k} = ?" for k in clean.keys())
    vals = list(clean.values())
    with _conn() as conn:
        conn.execute(f"UPDATE config SET {cols} WHERE id = 1", vals)
        conn.commit()


def log_event(level: str, message: str):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute(
            "INSERT INTO logs (created_at, level, message) VALUES (?, ?, ?)",
            (now, level.upper(), message),
        )
        conn.execute(
            "DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 500)"
        )
        conn.commit()


import threading
import urllib.request

def _send_phone_notification(mode: str, ticker: str, side: str, contracts: int, price_cents: int, cost_usd: float, reason: str):
    topic = (os.getenv("NTFY_TOPIC") or "").strip()
    if not topic:
        return

    side_up = str(side or "").upper()
    is_sell = "(TP)" in side_up or "(SL)" in side_up
    if "(TP)" in side_up:
        title = f"TAKE PROFIT {ticker}"
        tags = "white_check_mark,moneybag"
        priority = "4"
    elif "(SL)" in side_up:
        title = f"STOP LOSS {ticker}"
        tags = "rotating_light,chart_with_downwards_trend"
        priority = "4"
    else:
        title = f"COMPRA {side_up} {ticker}"
        tags = "chart_with_upwards_trend,zap"
        priority = "3"

    lines = [
        f"Modo: {str(mode).upper()}",
        f"Tipo: {'VENTA' if is_sell else 'COMPRA'} {side_up}",
        f"Mercado: {ticker}",
        f"Cantidad: {contracts} contratos @ {price_cents}c",
    ]
    if not is_sell:
        lines.append(f"Costo: ${float(cost_usd):.2f} USD")
    if reason:
        lines.append(f"Detalle: {reason}")
    body = "\n".join(lines).encode("utf-8")

    def _post():
        try:
            req = urllib.request.Request(
                f"https://ntfy.sh/{topic}",
                data=body,
                headers={
                    "Title": title,
                    "Priority": priority,
                    "Tags": tags,
                },
                method="POST",
            )
            urllib.request.urlopen(req, timeout=5)
        except Exception:
            pass

    threading.Thread(target=_post, daemon=True).start()


def record_trade(
    mode: str,
    ticker: str,
    side: str,
    contracts: int,
    price_cents: int,
    cost_usd: float,
    client_order_id: str = "",
    reason: str = "",
    status: str = "placed",
    pnl_usd: float = 0.0,
):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(trades)").fetchall()}
        data = {
            "created_at": now,
            "mode": mode,
            "ticker": ticker,
            "side": side,
            "contracts": contracts,
            "price_cents": price_cents,
            "cost_usd": round(cost_usd, 4),
            "client_order_id": client_order_id,
            "reason": reason,
            "status": status,
            "pnl_usd": round(float(pnl_usd or 0.0), 4),
        }
        valid = {k: v for k, v in data.items() if k in cols}
        col_names = ", ".join(valid.keys())
        placeholders = ", ".join("?" for _ in valid)
        conn.execute(f"INSERT INTO trades ({col_names}) VALUES ({placeholders})", list(valid.values()))
        conn.commit()
    _send_phone_notification(mode, ticker, side, contracts, price_cents, cost_usd, reason)
    _send_web_push_all(mode, ticker, side, contracts, price_cents, cost_usd, reason)


def get_recent_trades(limit: int = 25) -> list:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT * FROM trades ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


def get_recent_logs(limit: int = 40) -> list:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT * FROM logs ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


def get_today_spend(mode: str) -> float:
    today_prefix = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with _conn() as conn:
        row = conn.execute(
            "SELECT COALESCE(SUM(cost_usd), 0.0) AS total FROM trades WHERE mode = ? AND created_at LIKE ?",
            (mode, f"{today_prefix}%"),
        ).fetchone()
        return round(float(row["total"]) if row else 0.0, 2)


def get_market_trade_count(mode: str, ticker: str) -> int:
    with _conn() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM trades WHERE mode = ? AND ticker = ? AND side NOT LIKE '%(TP)%' AND side NOT LIKE '%(SL)%'",
            (mode, ticker),
        ).fetchone()
        return int(row["cnt"]) if row else 0


def get_open_positions(mode: str) -> dict:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT ticker, side, entry_cents, contracts FROM positions WHERE mode = ?",
            (mode,),
        ).fetchall()
        return {r["ticker"]: {"side": r["side"], "entry_cents": int(r["entry_cents"]),
                              "contracts": int(r["contracts"])} for r in rows}

def save_position(mode: str, ticker: str, side: str, entry_cents: int, contracts: int):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute("""
            INSERT INTO positions (mode, ticker, side, entry_cents, contracts, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(mode, ticker) DO UPDATE SET
                side=excluded.side, entry_cents=excluded.entry_cents,
                contracts=excluded.contracts, updated_at=excluded.updated_at
        """, (mode, ticker, side, int(entry_cents), int(contracts), now))
        conn.commit()

def delete_position(mode: str, ticker: str):
    with _conn() as conn:
        conn.execute("DELETE FROM positions WHERE mode = ? AND ticker = ?", (mode, ticker))
        conn.commit()


def clear_logs():
    with _conn() as conn:
        conn.execute("DELETE FROM logs")
        conn.commit()


def clear_trades():
    with _conn() as conn:
        conn.execute("DELETE FROM trades")
        conn.commit()

import json as _push_json

def save_push_subscription(endpoint: str, p256dh: str, auth: str):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute(
            """INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, created_at=excluded.created_at""",
            (endpoint, p256dh, auth, now),
        )
        conn.commit()

def delete_push_subscription(endpoint: str):
    with _conn() as conn:
        conn.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", (endpoint,))
        conn.commit()

def get_push_subscriptions() -> list:
    with _conn() as conn:
        rows = conn.execute("SELECT endpoint, p256dh, auth FROM push_subscriptions").fetchall()
        return [dict(r) for r in rows]

def _send_web_push_all(mode: str, ticker: str, side: str, contracts: int, price_cents: int, cost_usd: float, reason: str):
    vapid_priv = (os.getenv("VAPID_PRIVATE_KEY") or "").strip()
    vapid_sub = (os.getenv("VAPID_SUBJECT") or "mailto:admin@kalshi-bot.local").strip()
    if not vapid_priv:
        return
    subs = get_push_subscriptions()
    if not subs:
        return

    side_up = str(side or "").upper()
    is_sell = "(TP)" in side_up or "(SL)" in side_up
    if "(TP)" in side_up:
        title = f"✅ TAKE PROFIT · {ticker}"
    elif "(SL)" in side_up:
        title = f"🚨 STOP LOSS · {ticker}"
    else:
        title = f"⚡ COMPRA {side_up} · {ticker}"

    lines = [
        f"{str(mode).upper()} · {'VENTA' if is_sell else 'COMPRA'} {side_up}",
        f"{contracts} ct @ {price_cents}¢" + ("" if is_sell else f" · Costo ${float(cost_usd):.2f}"),
    ]
    if reason:
        lines.append(reason)
    payload = _push_json.dumps({"title": title, "body": "\n".join(lines), "url": "/"})

    def _worker():
        try:
            from pywebpush import webpush, WebPushException
        except Exception:
            return
        for s in subs:
            try:
                webpush(
                    subscription_info={
                        "endpoint": s["endpoint"],
                        "keys": {"p256dh": s["p256dh"], "auth": s["auth"]},
                    },
                    data=payload,
                    vapid_private_key=vapid_priv,
                    vapid_claims={"sub": vapid_sub},
                    ttl=120,
                )
            except WebPushException as ex:
                if ex.response is not None and ex.response.status_code in (404, 410):
                    delete_push_subscription(s["endpoint"])
            except Exception:
                pass

    import threading
    threading.Thread(target=_worker, daemon=True).start()

import re as _pnl_re

def _extract_pnl_usd(row) -> float:
    d = dict(row)
    try:
        val = float(d.get("pnl_usd") or 0.0)
    except Exception:
        val = 0.0
    if val != 0.0:
        return val
    reason = str(d.get("reason") or "")
    m = _pnl_re.search(r"PnL[^+-]*([+-]?\d+(?:\.\d+)?)\s*USD", reason, _pnl_re.I)
    return float(m.group(1)) if m else 0.0


def get_today_realized_pnl(mode: str) -> float:
    today_prefix = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with _conn() as conn:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(trades)").fetchall()}
        pnl_sel = "pnl_usd" if "pnl_usd" in cols else "0.0 AS pnl_usd"
        reason_sel = "reason" if "reason" in cols else "'' AS reason"
        rows = conn.execute(
            f"""SELECT {pnl_sel}, {reason_sel} FROM trades
                WHERE LOWER(mode) = LOWER(?) AND created_at LIKE ?
                AND (UPPER(side) LIKE '%(TP)%' OR UPPER(side) LIKE '%(SL)%' OR UPPER(side) LIKE '%(CLOSE)%' OR UPPER(side) LIKE '%(SETTLE%')""",
            (mode, f"{today_prefix}%"),
        ).fetchall()
        return round(sum(_extract_pnl_usd(r) for r in rows), 2)


def has_settlement_recorded(mode: str, ticker: str) -> bool:
    with _conn() as conn:
        row = conn.execute(
            "SELECT 1 FROM trades WHERE LOWER(mode) = LOWER(?) AND ticker = ? AND UPPER(side) LIKE '%(SETTLE%' LIMIT 1",
            (mode, ticker),
        ).fetchone()
        return row is not None


def get_all_trades_for_csv(mode: str, limit: int = 2000) -> list:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT * FROM trades WHERE LOWER(mode) = LOWER(?) ORDER BY id DESC LIMIT ?",
            (mode, limit),
        ).fetchall()
        return [dict(r) for r in rows]


def get_analytics_summary(mode: str) -> dict:
    with _conn() as conn:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(trades)").fetchall()}
        pnl_sel = "pnl_usd" if "pnl_usd" in cols else "0.0 AS pnl_usd"
        reason_sel = "reason" if "reason" in cols else "'' AS reason"
        rows = conn.execute(
            f"""SELECT created_at, ticker, side, {pnl_sel}, {reason_sel} FROM trades
                WHERE LOWER(mode) = LOWER(?)
                AND (UPPER(side) LIKE '%(TP)%' OR UPPER(side) LIKE '%(SL)%' OR UPPER(side) LIKE '%(CLOSE)%' OR UPPER(side) LIKE '%(SETTLE%')
                ORDER BY id ASC""",
            (mode,),
        ).fetchall()
    wins = losses = 0
    cum = 0.0
    curve = []
    for r in rows:
        p = _extract_pnl_usd(r)
        if p > 0:
            wins += 1
        elif p < 0:
            losses += 1
        cum = round(cum + p, 2)
        curve.append({"ts": (r["created_at"] or "")[11:19], "pnl": cum, "ticker": r["ticker"]})
    total = wins + losses
    wr = round((wins / total) * 100.0, 1) if total > 0 else 0.0
    return {
        "closed_trades": total,
        "wins": wins,
        "losses": losses,
        "win_rate": wr,
        "total_pnl": round(cum, 2),
        "today_pnl": get_today_realized_pnl(mode),
        "equity_curve": curve[-40:],
    }


def send_system_push_alert(title: str, body: str):
    """Envía una alerta push del sistema a ntfy y a todos los suscriptores Web Push."""
    import threading
    import urllib.request

    topic = (os.getenv("NTFY_TOPIC") or "").strip()
    if topic:
        def _post_ntfy():
            try:
                req = urllib.request.Request(
                    f"https://ntfy.sh/{topic}",
                    data=body.encode("utf-8"),
                    headers={
                        "Title": title,
                        "Priority": "5",
                        "Tags": "octagonal_sign,warning",
                    },
                    method="POST",
                )
                urllib.request.urlopen(req, timeout=5)
            except Exception:
                pass
        threading.Thread(target=_post_ntfy, daemon=True).start()

    vapid_priv = (os.getenv("VAPID_PRIVATE_KEY") or "").strip()
    vapid_sub = (os.getenv("VAPID_SUBJECT") or "mailto:admin@kalshi-bot.local").strip()
    if not vapid_priv:
        return
    subs = get_push_subscriptions()
    if not subs:
        return

    payload = _push_json.dumps({"title": title, "body": body, "url": "/"})

    def _worker_webpush():
        try:
            from pywebpush import webpush, WebPushException
        except Exception:
            return
        for s in subs:
            try:
                webpush(
                    subscription_info={
                        "endpoint": s["endpoint"],
                        "keys": {"p256dh": s["p256dh"], "auth": s["auth"]},
                    },
                    data=payload,
                    vapid_private_key=vapid_priv,
                    vapid_claims={"sub": vapid_sub},
                    ttl=300,
                )
            except WebPushException as ex:
                if ex.response is not None and ex.response.status_code in (404, 410):
                    delete_push_subscription(s["endpoint"])
            except Exception:
                pass

    threading.Thread(target=_worker_webpush, daemon=True).start()

