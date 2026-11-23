import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import urllib.request
from datetime import datetime, timedelta, timezone
from cryptography.fernet import Fernet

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
    "max_atr_pct": 0.35,
    "max_daily_loss_usd": 20.0,
    "max_daily_profit_usd": 0.0,
    "reentry_cooldown_sec": 60,
    "maker_entry": 0,
    "maker_timeout_sec": 12,
    "trade_start_hour": 0,
    "trade_end_hour": 23,
    "auto_running": 0,
    "settlements_since_ts": "",
}


def _conn():
    db_dir = os.path.dirname(DB_PATH)
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def _fernet() -> Fernet:
    secret_str = (os.getenv("ENCRYPTION_KEY") or os.getenv("SECRET_KEY") or os.getenv("ADMIN_PASS") or "").strip()
    if len(secret_str) < 12:
        raise RuntimeError("Falta ENCRYPTION_KEY, SECRET_KEY o ADMIN_PASS (>=12 caracteres) para cifrar credenciales.")
    key = base64.urlsafe_b64encode(hashlib.sha256(secret_str.encode("utf-8")).digest())
    return Fernet(key)


def encrypt_secret(val: str) -> str:
    if not val or val.startswith("enc::"):
        return val or ""
    token = _fernet().encrypt(val.encode("utf-8")).decode("utf-8")
    return f"enc::{token}"


def decrypt_secret(val: str) -> str:
    if not val:
        return ""
    if not val.startswith("enc::"):
        return val
    try:
        return _fernet().decrypt(val[5:].encode("utf-8")).decode("utf-8")
    except Exception:
        return ""


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"pbkdf2${salt}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, salt, expected_hex = stored.split("$", 2)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
        return hmac.compare_digest(dk.hex(), expected_hex)
    except Exception:
        return False


def _create_config_table(conn):
    conn.execute("""
        CREATE TABLE IF NOT EXISTS config (
            user_id INTEGER PRIMARY KEY,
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
            max_atr_pct REAL DEFAULT 0.35,
            max_daily_loss_usd REAL DEFAULT 20.0,
            max_daily_profit_usd REAL DEFAULT 0.0,
            reentry_cooldown_sec INTEGER DEFAULT 60,
            maker_entry INTEGER DEFAULT 0,
            maker_timeout_sec INTEGER DEFAULT 12,
            trade_start_hour INTEGER DEFAULT 0,
            trade_end_hour INTEGER DEFAULT 23,
            auto_running INTEGER DEFAULT 0,
            settlements_since_ts TEXT DEFAULT ''
        )
    """)


def init_db():
    with _conn() as conn:
        # 1. Tabla de usuarios y suscripciones
        conn.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',
                is_active INTEGER NOT NULL DEFAULT 1,
                plan TEXT NOT NULL DEFAULT 'pending',
                sub_expires_at TEXT,
                created_at TEXT NOT NULL
            )
        """)

        # Crear Super Admin (id=1) automáticamente si no existe
        admin_email = (os.getenv("ADMIN_USER") or "admin").strip().lower()
        admin_pass = (os.getenv("ADMIN_PASS") or "").strip()
        existing_admin = conn.execute("SELECT id FROM users WHERE role = 'admin' LIMIT 1").fetchone()
        if not existing_admin and admin_pass:
            now = datetime.now(timezone.utc).isoformat()
            conn.execute(
                """INSERT OR IGNORE INTO users (id, email, password_hash, role, is_active, plan, sub_expires_at, created_at)
                   VALUES (1, ?, ?, 'admin', 1, 'lifetime', NULL, ?)""",
                (admin_email, hash_password(admin_pass), now),
            )

        # 2. Migrar config (de id=1 a user_id)
        cfg_cols = {r["name"] for r in conn.execute("PRAGMA table_info(config)").fetchall()}
        if cfg_cols and "user_id" not in cfg_cols:
            old_row = conn.execute("SELECT * FROM config LIMIT 1").fetchone()
            conn.execute("ALTER TABLE config RENAME TO config_legacy_bak")
            _create_config_table(conn)
            if old_row:
                d = dict(old_row)
                clean = {k: d[k] for k in DEFAULT_CONFIG if k in d and d[k] is not None}
                if clean.get("private_key_pem"):
                    clean["private_key_pem"] = encrypt_secret(str(clean["private_key_pem"]))
                clean["user_id"] = 1
                cols = ", ".join(clean.keys())
                ph = ", ".join("?" for _ in clean)
                conn.execute(f"INSERT OR REPLACE INTO config ({cols}) VALUES ({ph})", list(clean.values()))
            conn.execute("DROP TABLE config_legacy_bak")
        else:
            _create_config_table(conn)
            existing_cfg_cols = {r["name"] for r in conn.execute("PRAGMA table_info(config)").fetchall()}
            migrations = {
                "max_atr_pct": "REAL DEFAULT 0.35",
                "max_daily_loss_usd": "REAL DEFAULT 20.0",
                "max_daily_profit_usd": "REAL DEFAULT 0.0",
                "reentry_cooldown_sec": "INTEGER DEFAULT 60",
                "maker_entry": "INTEGER DEFAULT 0",
                "maker_timeout_sec": "INTEGER DEFAULT 12",
                "trade_start_hour": "INTEGER DEFAULT 0",
                "trade_end_hour": "INTEGER DEFAULT 23",
                "auto_running": "INTEGER DEFAULT 0",
                "settlements_since_ts": "TEXT DEFAULT ''",
            }
            for col, col_def in migrations.items():
                if col not in existing_cfg_cols:
                    conn.execute(f"ALTER TABLE config ADD COLUMN {col} {col_def}")

        conn.execute("INSERT OR IGNORE INTO config (user_id) VALUES (1)")

        # 3. Tabla trades
        conn.execute("""
            CREATE TABLE IF NOT EXISTS trades (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                mode TEXT NOT NULL,
                ticker TEXT NOT NULL,
                side TEXT NOT NULL,
                contracts INTEGER NOT NULL,
                price_cents INTEGER NOT NULL,
                cost_usd REAL NOT NULL,
                client_order_id TEXT,
                reason TEXT DEFAULT '',
                status TEXT DEFAULT 'placed',
                pnl_usd REAL DEFAULT 0.0
            )
        """)
        t_cols = {r["name"] for r in conn.execute("PRAGMA table_info(trades)").fetchall()}
        if "user_id" not in t_cols:
            conn.execute("ALTER TABLE trades ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1")
        if "status" not in t_cols:
            conn.execute("ALTER TABLE trades ADD COLUMN status TEXT DEFAULT 'placed'")
        if "pnl_usd" not in t_cols:
            conn.execute("ALTER TABLE trades ADD COLUMN pnl_usd REAL DEFAULT 0.0")

        # 4. Tabla positions (PK compuesta con user_id)
        p_cols = {r["name"] for r in conn.execute("PRAGMA table_info(positions)").fetchall()}
        if p_cols and "user_id" not in p_cols:
            old_pos = conn.execute("SELECT * FROM positions").fetchall()
            conn.execute("ALTER TABLE positions RENAME TO positions_legacy_bak")
            conn.execute("""
                CREATE TABLE positions (
                    user_id INTEGER NOT NULL DEFAULT 1,
                    mode TEXT NOT NULL,
                    ticker TEXT NOT NULL,
                    side TEXT NOT NULL,
                    entry_cents INTEGER NOT NULL,
                    contracts INTEGER NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (user_id, mode, ticker)
                )
            """)
            for r in old_pos:
                conn.execute(
                    "INSERT OR REPLACE INTO positions (user_id, mode, ticker, side, entry_cents, contracts, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)",
                    (r["mode"], r["ticker"], r["side"], r["entry_cents"], r["contracts"], r["updated_at"]),
                )
            conn.execute("DROP TABLE positions_legacy_bak")
        else:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS positions (
                    user_id INTEGER NOT NULL DEFAULT 1,
                    mode TEXT NOT NULL,
                    ticker TEXT NOT NULL,
                    side TEXT NOT NULL,
                    entry_cents INTEGER NOT NULL,
                    contracts INTEGER NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (user_id, mode, ticker)
                )
            """)

        p_cols_now = {r["name"] for r in conn.execute("PRAGMA table_info(positions)").fetchall()}
        for col, col_def in {
            "tp_order_id": "TEXT DEFAULT ''",
            "tp_price": "INTEGER DEFAULT 0",
            "trail_armed": "INTEGER DEFAULT 0",
            "be_armed": "INTEGER DEFAULT 0",
            "is_external": "INTEGER DEFAULT 0",
        }.items():
            if col not in p_cols_now:
                conn.execute(f"ALTER TABLE positions ADD COLUMN {col} {col_def}")

        # 5. Tabla logs
        conn.execute("""
            CREATE TABLE IF NOT EXISTS logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                level TEXT NOT NULL,
                message TEXT NOT NULL
            )
        """)
        l_cols = {r["name"] for r in conn.execute("PRAGMA table_info(logs)").fetchall()}
        if "user_id" not in l_cols:
            conn.execute("ALTER TABLE logs ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1")

        # 6. Tabla push_subscriptions
        conn.execute("""
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                endpoint TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL DEFAULT 1,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        ps_cols = {r["name"] for r in conn.execute("PRAGMA table_info(push_subscriptions)").fetchall()}
        if "user_id" not in ps_cols:
            conn.execute("ALTER TABLE push_subscriptions ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1")

        # 7. Tabla audit_logs (Auditoría global)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL,
                actor_id INTEGER,
                actor_email TEXT NOT NULL,
                action TEXT NOT NULL,
                target TEXT DEFAULT '',
                details TEXT DEFAULT '',
                ip_address TEXT DEFAULT ''
            )
        """)

        conn.commit()


# ================= USUARIOS Y SUSCRIPCIONES =================

def create_user(email: str, password: str, role: str = "user", plan: str = "pending", days: int = 0) -> dict | None:
    email_clean = email.strip().lower()
    if not email_clean or len(password) < 8:
        return None
    now = datetime.now(timezone.utc)
    expires = (now + timedelta(days=days)).isoformat() if days > 0 else None
    try:
        with _conn() as conn:
            cur = conn.execute(
                """INSERT INTO users (email, password_hash, role, is_active, plan, sub_expires_at, created_at)
                   VALUES (?, ?, ?, 1, ?, ?, ?)""",
                (email_clean, hash_password(password), role, plan, expires, now.isoformat()),
            )
            uid = cur.lastrowid
            conn.execute("INSERT OR IGNORE INTO config (user_id) VALUES (?)", (uid,))
            conn.commit()
            return get_user_by_id(uid)
    except sqlite3.IntegrityError:
        return None


def authenticate_user(email: str, password: str) -> dict | None:
    email_clean = email.strip().lower()
    with _conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE LOWER(email) = ?", (email_clean,)).fetchone()
        if not row:
            return None
        if not verify_password(password, row["password_hash"]):
            return None
        return dict(row)


def get_user_by_id(user_id: int) -> dict | None:
    with _conn() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (int(user_id),)).fetchone()
        return dict(row) if row else None


def list_users() -> list:
    with _conn() as conn:
        rows = conn.execute("SELECT * FROM users ORDER BY id ASC").fetchall()
        return [dict(r) for r in rows]


def is_subscription_active(user: dict | None) -> bool:
    if not user or not int(user.get("is_active") or 0):
        return False
    if user.get("role") == "admin" or user.get("plan") == "lifetime":
        return True
    exp = user.get("sub_expires_at")
    if not exp:
        return False
    try:
        exp_dt = datetime.fromisoformat(exp.replace("Z", "+00:00"))
        return exp_dt > datetime.now(timezone.utc)
    except Exception:
        return False


def subscription_days_left(user: dict | None) -> int | None:
    if not user:
        return 0
    if user.get("role") == "admin" or user.get("plan") == "lifetime":
        return None
    exp = user.get("sub_expires_at")
    if not exp:
        return 0
    try:
        exp_dt = datetime.fromisoformat(exp.replace("Z", "+00:00"))
        delta = (exp_dt - datetime.now(timezone.utc)).total_seconds()
        return max(0, int(delta // 86400) + (1 if delta > 0 else 0))
    except Exception:
        return 0


def extend_user_subscription(user_id: int, plan: str, days: int):
    user = get_user_by_id(user_id)
    if not user:
        return
    now = datetime.now(timezone.utc)
    base = now
    if user.get("sub_expires_at"):
        try:
            cur_exp = datetime.fromisoformat(user["sub_expires_at"].replace("Z", "+00:00"))
            if cur_exp > now:
                base = cur_exp
        except Exception:
            pass
    new_exp = None if plan == "lifetime" else (base + timedelta(days=int(days))).isoformat()
    with _conn() as conn:
        conn.execute(
            "UPDATE users SET plan = ?, sub_expires_at = ?, is_active = 1 WHERE id = ?",
            (plan, new_exp, int(user_id)),
        )
        conn.commit()


def set_user_active(user_id: int, active: bool):
    with _conn() as conn:
        conn.execute("UPDATE users SET is_active = ? WHERE id = ? AND role != 'admin'", (1 if active else 0, int(user_id)))
        conn.commit()


# ================= CONFIGURACIÓN POR USUARIO =================

def get_config(user_id: int = 1) -> dict:
    with _conn() as conn:
        conn.execute("INSERT OR IGNORE INTO config (user_id) VALUES (?)", (int(user_id),))
        row = conn.execute("SELECT * FROM config WHERE user_id = ?", (int(user_id),)).fetchone()
        cfg = dict(DEFAULT_CONFIG)
        if row:
            for k in row.keys():
                if k in cfg and row[k] is not None:
                    cfg[k] = row[k]
        cfg["private_key_pem"] = decrypt_secret(str(cfg.get("private_key_pem") or ""))
        return cfg


def save_config(updates: dict, user_id: int = 1):
    allowed = set(DEFAULT_CONFIG.keys())
    clean = {k: v for k, v in updates.items() if k in allowed}
    if not clean:
        return
    if "private_key_pem" in clean and clean["private_key_pem"]:
        clean["private_key_pem"] = encrypt_secret(str(clean["private_key_pem"]))
    cols = ", ".join(f"{k} = ?" for k in clean.keys())
    vals = list(clean.values()) + [int(user_id)]
    with _conn() as conn:
        conn.execute("INSERT OR IGNORE INTO config (user_id) VALUES (?)", (int(user_id),))
        conn.execute(f"UPDATE config SET {cols} WHERE user_id = ?", vals)
        conn.commit()


# ================= LOGS, TRADES Y POSICIONES POR USUARIO =================

def log_event(level: str, message: str, user_id: int = 1):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute(
            "INSERT INTO logs (user_id, created_at, level, message) VALUES (?, ?, ?, ?)",
            (int(user_id), now, level.upper(), message),
        )
        conn.execute(
            "DELETE FROM logs WHERE user_id = ? AND id NOT IN (SELECT id FROM logs WHERE user_id = ? ORDER BY id DESC LIMIT 400)",
            (int(user_id), int(user_id)),
        )
        conn.commit()


def _send_phone_notification(mode: str, ticker: str, side: str, contracts: int, price_cents: int, cost_usd: float, reason: str, user_id: int = 1):
    if int(user_id) != 1:
        return
    topic = (os.getenv("NTFY_TOPIC") or "").strip()
    if not topic:
        return
    side_up = str(side or "").upper()
    is_sell = any(tag in side_up for tag in ("(TP)", "(SL)", "(BE)", "(TRAIL)", "(CLOSE)"))
    title = f"TAKE PROFIT {ticker}" if "(TP)" in side_up else (f"TRAILING STOP {ticker}" if "(TRAIL)" in side_up else (f"BREAK-EVEN {ticker}" if "(BE)" in side_up else (f"STOP LOSS {ticker}" if "(SL)" in side_up else f"COMPRA {side_up} {ticker}")))
    body = f"Modo: {str(mode).upper()}\n{contracts} ct @ {price_cents}c\n{reason}".encode("utf-8")

    def _post():
        try:
            req = urllib.request.Request(f"https://ntfy.sh/{topic}", data=body, headers={"Title": title}, method="POST")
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
    user_id: int = 1,
):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute(
            """INSERT INTO trades (user_id, created_at, mode, ticker, side, contracts, price_cents, cost_usd, client_order_id, reason, status, pnl_usd)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (int(user_id), now, mode, ticker, side, int(contracts), int(price_cents), round(float(cost_usd), 4),
             client_order_id, reason, status, round(float(pnl_usd or 0.0), 4)),
        )
        conn.commit()
    _send_phone_notification(mode, ticker, side, contracts, price_cents, cost_usd, reason, user_id=user_id)
    _send_web_push_all(mode, ticker, side, contracts, price_cents, cost_usd, reason, user_id=user_id)


def get_recent_trades(limit: int = 25, user_id: int = 1, mode: str = None) -> list:
    with _conn() as conn:
        if mode:
            rows = conn.execute(
                "SELECT * FROM trades WHERE user_id = ? AND LOWER(mode) = LOWER(?) ORDER BY id DESC LIMIT ?",
                (int(user_id), mode, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM trades WHERE user_id = ? ORDER BY id DESC LIMIT ?", (int(user_id), limit)
            ).fetchall()
        return [dict(r) for r in rows]


def get_recent_logs(limit: int = 40, user_id: int = 1) -> list:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT * FROM logs WHERE user_id = ? ORDER BY id DESC LIMIT ?", (int(user_id), limit)
        ).fetchall()
        return [dict(r) for r in rows]


def _local_day_utc_bounds() -> tuple[str, str]:
    """Devuelve (start_utc_iso, end_utc_iso) correspondientes al día actual en BOT_TIMEZONE."""
    from zoneinfo import ZoneInfo

    tz_name = (os.getenv("BOT_TIMEZONE") or "America/Chicago").strip()
    try:
        tz = ZoneInfo(tz_name)
    except Exception:
        tz = timezone.utc

    now_local = datetime.now(tz)
    start_local = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
    end_local = start_local + timedelta(days=1)

    start_utc_iso = start_local.astimezone(timezone.utc).isoformat()
    end_utc_iso = end_local.astimezone(timezone.utc).isoformat()
    return start_utc_iso, end_utc_iso


def get_today_spend(mode: str, user_id: int = 1) -> float:
    start_utc, end_utc = _local_day_utc_bounds()
    with _conn() as conn:
        row = conn.execute(
            """SELECT COALESCE(SUM(cost_usd), 0.0) AS total FROM trades
               WHERE user_id = ? AND LOWER(mode) = LOWER(?) AND created_at >= ? AND created_at < ?""",
            (int(user_id), mode, start_utc, end_utc),
        ).fetchone()
        return round(float(row["total"]) if row else 0.0, 2)


def get_market_trade_count(mode: str, ticker: str, user_id: int = 1) -> int:
    with _conn() as conn:
        row = conn.execute(
            """SELECT COUNT(*) AS cnt FROM trades
               WHERE user_id = ? AND LOWER(mode) = LOWER(?) AND ticker = ?
               AND side NOT LIKE '%(TP)%' AND side NOT LIKE '%(SL)%' AND side NOT LIKE '%(BE)%' AND side NOT LIKE '%(TRAIL)%' AND side NOT LIKE '%(CLOSE)%' AND side NOT LIKE '%(SETTLE%'""",
            (int(user_id), mode, ticker),
        ).fetchone()
        return int(row["cnt"]) if row else 0


def get_open_positions(mode: str, user_id: int = 1) -> dict:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT ticker, side, entry_cents, contracts, tp_order_id, tp_price, trail_armed, be_armed, is_external FROM positions WHERE user_id = ? AND mode = ?",
            (int(user_id), mode),
        ).fetchall()
        out = {}
        for r in rows:
            item = {
                "side": r["side"],
                "entry_cents": int(r["entry_cents"]),
                "contracts": int(r["contracts"]),
                "trail_armed": bool(r["trail_armed"] or 0),
                "be_armed": bool(r["be_armed"] or 0),
                "external": bool(r["is_external"] or 0),
            }
            if r["tp_order_id"]:
                item["tp_order_id"] = str(r["tp_order_id"])
            if r["tp_price"] and int(r["tp_price"]) > 0:
                item["tp_price"] = int(r["tp_price"])
            out[r["ticker"]] = item
        return out


def save_position(
    mode: str,
    ticker: str,
    side: str,
    entry_cents: int,
    contracts: int,
    user_id: int = 1,
    tp_order_id: str = "",
    tp_price: int = 0,
    trail_armed: bool = False,
    be_armed: bool = False,
    is_external: bool = False,
):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute("""
            INSERT INTO positions (user_id, mode, ticker, side, entry_cents, contracts, updated_at, tp_order_id, tp_price, trail_armed, be_armed, is_external)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, mode, ticker) DO UPDATE SET
                side=excluded.side, entry_cents=excluded.entry_cents,
                contracts=excluded.contracts, updated_at=excluded.updated_at,
                tp_order_id=excluded.tp_order_id, tp_price=excluded.tp_price,
                trail_armed=excluded.trail_armed, be_armed=excluded.be_armed,
                is_external=excluded.is_external
        """, (
            int(user_id), mode, ticker, side, int(entry_cents), int(contracts), now,
            str(tp_order_id or ""), int(tp_price or 0), 1 if trail_armed else 0, 1 if be_armed else 0,
            1 if is_external else 0,
        ))
        conn.commit()


def delete_position(mode: str, ticker: str, user_id: int = 1):
    with _conn() as conn:
        conn.execute("DELETE FROM positions WHERE user_id = ? AND mode = ? AND ticker = ?", (int(user_id), mode, ticker))
        conn.commit()


def clear_logs(user_id: int = 1):
    with _conn() as conn:
        conn.execute("DELETE FROM logs WHERE user_id = ?", (int(user_id),))
        conn.commit()


def clear_trades(user_id: int = 1, mode: str = None):
    now_iso = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        if mode:
            conn.execute("DELETE FROM trades WHERE user_id = ? AND LOWER(mode) = LOWER(?)", (int(user_id), mode))
        else:
            conn.execute("DELETE FROM trades WHERE user_id = ?", (int(user_id),))
        conn.execute("UPDATE config SET settlements_since_ts = ? WHERE user_id = ?", (now_iso, int(user_id)))
        conn.commit()


def save_push_subscription(endpoint: str, p256dh: str, auth: str, user_id: int = 1):
    now = datetime.now(timezone.utc).isoformat()
    with _conn() as conn:
        conn.execute(
            """INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, created_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh, auth=excluded.auth, created_at=excluded.created_at""",
            (endpoint, int(user_id), p256dh, auth, now),
        )
        conn.commit()


def delete_push_subscription(endpoint: str):
    with _conn() as conn:
        conn.execute("DELETE FROM push_subscriptions WHERE endpoint = ?", (endpoint,))
        conn.commit()


def get_push_subscriptions(user_id: int = 1) -> list:
    with _conn() as conn:
        rows = conn.execute("SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?", (int(user_id),)).fetchall()
        return [dict(r) for r in rows]


def _send_web_push_all(mode: str, ticker: str, side: str, contracts: int, price_cents: int, cost_usd: float, reason: str, user_id: int = 1):
    vapid_priv = (os.getenv("VAPID_PRIVATE_KEY") or "").strip()
    vapid_sub = (os.getenv("VAPID_SUBJECT") or "mailto:admin@kalshi-bot.local").strip()
    if not vapid_priv:
        return
    subs = get_push_subscriptions(user_id=user_id)
    if not subs:
        return
    side_up = str(side or "").upper()
    is_sell = any(tag in side_up for tag in ("(TP)", "(SL)", "(BE)", "(TRAIL)", "(CLOSE)"))
    title = f"✅ TAKE PROFIT · {ticker}" if "(TP)" in side_up else (f"🛡️ TRAILING STOP · {ticker}" if "(TRAIL)" in side_up else (f"🛡️ BREAK-EVEN · {ticker}" if "(BE)" in side_up else (f"🚨 STOP LOSS · {ticker}" if "(SL)" in side_up else f"⚡ COMPRA {side_up} · {ticker}")))
    lines = [f"{str(mode).upper()} · {'VENTA' if is_sell else 'COMPRA'} {side_up}", f"{contracts} ct @ {price_cents}¢" + ("" if is_sell else f" · Costo ${float(cost_usd):.2f}")]
    if reason:
        lines.append(reason)
    payload = json.dumps({"title": title, "body": "\n".join(lines), "url": "/"})

    def _worker():
        try:
            from pywebpush import webpush, WebPushException
        except Exception:
            return
        for s in subs:
            try:
                webpush(
                    subscription_info={"endpoint": s["endpoint"], "keys": {"p256dh": s["p256dh"], "auth": s["auth"]}},
                    data=payload, vapid_private_key=vapid_priv, vapid_claims={"sub": vapid_sub}, ttl=120,
                )
            except WebPushException as ex:
                if ex.response is not None and ex.response.status_code in (404, 410):
                    delete_push_subscription(s["endpoint"])
            except Exception:
                pass

    threading.Thread(target=_worker, daemon=True).start()


def _extract_pnl_usd(row) -> float:
    d = dict(row)
    try:
        val = float(d.get("pnl_usd") or 0.0)
    except Exception:
        val = 0.0
    if val != 0.0:
        return val
    reason = str(d.get("reason") or "")
    m = re.search(r"PnL[^+-]*([+-]?\d+(?:\.\d+)?)\s*USD", reason, re.I)
    return float(m.group(1)) if m else 0.0


def get_today_realized_pnl(mode: str, user_id: int = 1) -> float:
    start_utc, end_utc = _local_day_utc_bounds()
    with _conn() as conn:
        rows = conn.execute(
            """SELECT pnl_usd, reason FROM trades
               WHERE user_id = ? AND LOWER(mode) = LOWER(?) AND created_at >= ? AND created_at < ?
               AND (UPPER(side) LIKE '%(TP)%' OR UPPER(side) LIKE '%(SL)%' OR UPPER(side) LIKE '%(BE)%' OR UPPER(side) LIKE '%(TRAIL)%' OR UPPER(side) LIKE '%(CLOSE)%' OR UPPER(side) LIKE '%(SETTLE%')""",
            (int(user_id), mode, start_utc, end_utc),
        ).fetchall()
        return round(sum(_extract_pnl_usd(r) for r in rows), 2)


def has_settlement_recorded(mode: str, ticker: str, user_id: int = 1) -> bool:
    with _conn() as conn:
        row = conn.execute(
            "SELECT 1 FROM trades WHERE user_id = ? AND LOWER(mode) = LOWER(?) AND ticker = ? AND UPPER(side) LIKE '%(SETTLE%' LIMIT 1",
            (int(user_id), mode, ticker),
        ).fetchone()
        return row is not None


def get_ticker_closed_pnl(mode: str, ticker: str, user_id: int = 1) -> float:
    with _conn() as conn:
        rows = conn.execute(
            """SELECT pnl_usd, reason FROM trades
               WHERE user_id = ? AND LOWER(mode) = LOWER(?) AND ticker = ?
               AND (UPPER(side) LIKE '%(TP)%' OR UPPER(side) LIKE '%(SL)%' OR UPPER(side) LIKE '%(BE)%' OR UPPER(side) LIKE '%(TRAIL)%' OR UPPER(side) LIKE '%(CLOSE)%')""",
            (int(user_id), mode, ticker),
        ).fetchall()
        return round(sum(_extract_pnl_usd(r) for r in rows), 2)


def get_all_trades_for_csv(mode: str, limit: int = 2000, user_id: int = 1) -> list:
    with _conn() as conn:
        rows = conn.execute(
            "SELECT * FROM trades WHERE user_id = ? AND LOWER(mode) = LOWER(?) ORDER BY id DESC LIMIT ?",
            (int(user_id), mode, limit),
        ).fetchall()
        return [dict(r) for r in rows]


def _classify_strategy_label(reason_txt: str) -> str:
    txt = str(reason_txt or "").upper()
    if "CAZA-LATIGAZOS" in txt:
        return "Caza-Latigazos"
    if "ENDGAME" in txt:
        return "Endgame Seguro"
    if "AUTÓMATA 15M" in txt or "AUTOMATA 15M" in txt:
        return "Autómata 15m"
    if "RONDA 15M" in txt:
        return "Ganar Ronda"
    if "CONFLUENCIA" in txt:
        return "Pro Contexto"
    if "MANUAL" in txt or "COPILOTO" in txt:
        return "Manual"
    if "HÍBRIDO" in txt or "HIBRIDO" in txt:
        return "Auto Híbrido"
    if "TENDENCIA" in txt:
        return "Auto Tendencia"
    if "SOBREVENTA" in txt or "SOBRECOMPRA" in txt:
        return "Auto Reversión"
    return "Otro"


def get_analytics_summary(mode: str, user_id: int = 1) -> dict:
    from zoneinfo import ZoneInfo

    tz_name = (os.getenv("BOT_TIMEZONE") or "America/Chicago").strip()
    try:
        local_tz = ZoneInfo(tz_name)
    except Exception:
        local_tz = timezone.utc

    with _conn() as conn:
        rows = conn.execute(
            """SELECT created_at, ticker, side, pnl_usd, reason FROM trades
               WHERE user_id = ? AND LOWER(mode) = LOWER(?)
               AND (UPPER(side) LIKE '%(TP)%' OR UPPER(side) LIKE '%(SL)%' OR UPPER(side) LIKE '%(BE)%' OR UPPER(side) LIKE '%(TRAIL)%' OR UPPER(side) LIKE '%(CLOSE)%' OR UPPER(side) LIKE '%(SETTLE%')
               ORDER BY id ASC""",
            (int(user_id), mode),
        ).fetchall()
        entry_rows = conn.execute(
            """SELECT ticker, reason FROM trades
               WHERE user_id = ? AND LOWER(mode) = LOWER(?)
               AND side NOT LIKE '%(%'
               ORDER BY id ASC""",
            (int(user_id), mode),
        ).fetchall()

    ticker_strat = {}
    for er in entry_rows:
        ticker_strat[er["ticker"]] = _classify_strategy_label(er["reason"])

    wins = losses = cur_loss_streak = max_loss_streak = 0
    gross_win = gross_loss = cum = 0.0
    curve = []
    by_strat = {}
    by_hour = {}

    for r in rows:
        p = _extract_pnl_usd(r)
        if p > 0:
            wins += 1
            gross_win += p
            cur_loss_streak = 0
        elif p < 0:
            losses += 1
            gross_loss += abs(p)
            cur_loss_streak += 1
            max_loss_streak = max(max_loss_streak, cur_loss_streak)
        cum = round(cum + p, 2)
        curve.append({"ts": (r["created_at"] or "")[11:19], "pnl": cum, "ticker": r["ticker"]})

        s_lbl = ticker_strat.get(r["ticker"]) or _classify_strategy_label(r["reason"])
        st_rec = by_strat.setdefault(s_lbl, {"name": s_lbl, "trades": 0, "wins": 0, "pnl": 0.0})
        st_rec["trades"] += 1
        if p > 0:
            st_rec["wins"] += 1
        st_rec["pnl"] = round(st_rec["pnl"] + p, 2)

        try:
            dt_utc = datetime.fromisoformat(str(r["created_at"]).replace("Z", "+00:00"))
            h_lbl = f"{dt_utc.astimezone(local_tz).hour:02d}:00"
        except Exception:
            h_lbl = "??:00"
        h_rec = by_hour.setdefault(h_lbl, {"hour": h_lbl, "trades": 0, "wins": 0, "pnl": 0.0})
        h_rec["trades"] += 1
        if p > 0:
            h_rec["wins"] += 1
        h_rec["pnl"] = round(h_rec["pnl"] + p, 2)

    total = wins + losses
    wr = round((wins / total) * 100.0, 1) if total > 0 else 0.0
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (round(gross_win, 2) if gross_win > 0 else 0.0)
    strat_list = sorted(by_strat.values(), key=lambda x: x["pnl"], reverse=True)
    hour_list = sorted(by_hour.values(), key=lambda x: x["hour"])
    return {
        "closed_trades": total,
        "wins": wins,
        "losses": losses,
        "win_rate": wr,
        "profit_factor": pf,
        "max_loss_streak": max_loss_streak,
        "total_pnl": round(cum, 2),
        "today_pnl": get_today_realized_pnl(mode, user_id=user_id),
        "equity_curve": curve[-40:],
        "by_strategy": strat_list,
        "by_hour": hour_list,
    }


def send_system_push_alert(title: str, body: str, user_id: int = 1):
    vapid_priv = (os.getenv("VAPID_PRIVATE_KEY") or "").strip()
    vapid_sub = (os.getenv("VAPID_SUBJECT") or "mailto:admin@kalshi-bot.local").strip()
    if not vapid_priv:
        return
    subs = get_push_subscriptions(user_id=user_id)
    if not subs:
        return
    payload = json.dumps({"title": title, "body": body, "url": "/"})

    def _worker():
        try:
            from pywebpush import webpush, WebPushException
        except Exception:
            return
        for s in subs:
            try:
                webpush(
                    subscription_info={"endpoint": s["endpoint"], "keys": {"p256dh": s["p256dh"], "auth": s["auth"]}},
                    data=payload, vapid_private_key=vapid_priv, vapid_claims={"sub": vapid_sub}, ttl=300,
                )
            except WebPushException as ex:
                if ex.response is not None and ex.response.status_code in (404, 410):
                    delete_push_subscription(s["endpoint"])
            except Exception:
                pass

    threading.Thread(target=_worker, daemon=True).start()


# ================= AUDITORÍA Y GESTIÓN AVANZADA DE USUARIOS =================

def record_audit(actor_id: int | None, actor_email: str, action: str, target: str = "", details: str = "", ip_address: str = ""):
    now = datetime.now(timezone.utc).isoformat()
    try:
        with _conn() as conn:
            conn.execute(
                """INSERT INTO audit_logs (created_at, actor_id, actor_email, action, target, details, ip_address)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (now, actor_id, (actor_email or "sistema").strip(), action.upper().strip(), str(target or ""), str(details or ""), str(ip_address or "")),
            )
            conn.execute(
                "DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT 2000)"
            )
            conn.commit()
    except Exception:
        pass


def get_audit_logs(limit: int = 150, search: str = "") -> list:
    q = (search or "").strip().lower()
    with _conn() as conn:
        if q:
            like = f"%{q}%"
            rows = conn.execute(
                """SELECT * FROM audit_logs
                   WHERE LOWER(actor_email) LIKE ? OR LOWER(action) LIKE ? OR LOWER(target) LIKE ? OR LOWER(details) LIKE ? OR LOWER(ip_address) LIKE ?
                   ORDER BY id DESC LIMIT ?""",
                (like, like, like, like, like, int(limit)),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?", (int(limit),)
            ).fetchall()
        return [dict(r) for r in rows]


def reset_user_password(user_id: int, new_password: str) -> bool:
    if not new_password or len(new_password.strip()) < 8:
        return False
    with _conn() as conn:
        cur = conn.execute(
            "UPDATE users SET password_hash = ? WHERE id = ?",
            (hash_password(new_password.strip()), int(user_id)),
        )
        conn.commit()
        return cur.rowcount > 0


def delete_user_completely(user_id: int) -> bool:
    uid = int(user_id)
    with _conn() as conn:
        u = conn.execute("SELECT role FROM users WHERE id = ?", (uid,)).fetchone()
        if not u or u["role"] == "admin":
            return False
        conn.execute("DELETE FROM positions WHERE user_id = ?", (uid,))
        conn.execute("DELETE FROM trades WHERE user_id = ?", (uid,))
        conn.execute("DELETE FROM logs WHERE user_id = ?", (uid,))
        conn.execute("DELETE FROM push_subscriptions WHERE user_id = ?", (uid,))
        conn.execute("DELETE FROM config WHERE user_id = ?", (uid,))
        conn.execute("DELETE FROM users WHERE id = ?", (uid,))
        conn.commit()
        return True
