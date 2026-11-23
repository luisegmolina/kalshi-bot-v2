import asyncio
import math
import os
import re
import time
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from kalshi_client import KalshiClient
from market_analyzer import analyze_market
from database import (
    get_config,
    save_config,
    get_user_by_id,
    is_subscription_active,
    log_event,
    record_trade,
    get_today_spend,
    get_market_trade_count,
    get_today_realized_pnl,
    has_settlement_recorded,
    get_ticker_closed_pnl,
    send_system_push_alert,
    get_open_positions,
    save_position,
    delete_position,
)


def _parse_iso(ts: str):
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except Exception:
        return None


def _extract_target_price(market: dict):
    for key in ("floor_strike", "cap_strike", "strike_price"):
        val = market.get(key)
        if val is not None:
            try:
                return float(val)
            except Exception:
                pass
    text = f"{market.get('title', '')} {market.get('subtitle', '')} {market.get('yes_sub_title', '')}"
    m = re.search(r"\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]+)?)", text)
    if m:
        try:
            return float(m.group(1).replace(",", ""))
        except Exception:
            pass
    return None


def _market_yes_is_above(market: dict):
    strike_type = str(market.get("strike_type") or "").strip().lower()
    if strike_type in {"greater", "greater_than", "greater_or_equal", "above", "over"}:
        return True
    if strike_type in {"less", "less_than", "below", "under"}:
        return False
    text = " ".join(str(market.get(k) or "") for k in ("title", "subtitle", "yes_sub_title")).lower()
    if re.search(r"\b(below|under|less than|lower than|at or below)\b", text):
        return False
    if re.search(r"\b(above|over|greater than|higher than|at least|at or above|price up|up in)\b", text) or (
        market.get("floor_strike") is not None and market.get("cap_strike") is None
    ):
        return True
    return None


def _cents_from_market(market: dict, cents_key: str, dollars_key: str):
    val = market.get(cents_key)
    if val is not None:
        try:
            return int(round(float(val)))
        except Exception:
            pass
    dval = market.get(dollars_key)
    if dval is not None:
        try:
            return int(round(float(dval) * 100))
        except Exception:
            pass
    return None


def _parse_fill_price_cents(avg_raw, side: str, fallback: int) -> int:
    try:
        if avg_raw is None or str(avg_raw).strip() == "":
            return max(1, min(99, int(fallback)))
        val = float(avg_raw)
        avg_book = int(round(val * 100)) if val <= 1.0 else int(round(val))
        if not (1 <= avg_book <= 99):
            return max(1, min(99, int(fallback)))
        return max(1, min(99, (100 - avg_book) if side == "no" else avg_book))
    except Exception:
        return max(1, min(99, int(fallback)))


class TradingBot:
    def __init__(self, user_id: int = 1):
        self.user_id = int(user_id)
        self.running = False
        self._task = None
        self.last_balance = None
        self.last_market_info = "Esperando inicio del bot..."
        self.last_analysis = None
        self.last_market_data = {}
        self.open_positions = {}
        self._last_close_ts = {}
        self._last_settlement_sync = 0.0
        self._last_pos_sync = {}
        self._client = None
        self._client_sig = None
        self.close_only = False
        self._consecutive_sl = 0
        self._loss_streak_pause_until = 0.0
        self._last_kalshi_import_sync = 0.0
        self._daily_profit_hit_day = ""
        self._daily_loss_hit_day = ""
        self._daily_spend_hit_day = ""
        self._auto_close_only_day = ""
        self.pause_reason = ""
        self._schedule_paused = False
        self._streak_paused = False
        try:
            _init_cfg = get_config(self.user_id)
            self.open_positions = get_open_positions(_init_cfg["mode"], user_id=self.user_id)
        except Exception:
            self.open_positions = {}

    def _get_client(self, cfg: dict):
        sig = (cfg.get("api_key_id"), cfg.get("private_key_pem"), cfg.get("mode"))
        if self._client is None or self._client_sig != sig:
            old_client = self._client
            if old_client is not None:
                try:
                    asyncio.get_running_loop().create_task(old_client.close())
                except Exception:
                    pass
            self._client = KalshiClient(cfg["api_key_id"], cfg["private_key_pem"], cfg["mode"])
            self._client_sig = sig
        return self._client

    def start(self, persist: bool = True):
        if self.running:
            return
        cfg = get_config(self.user_id)
        self.open_positions = get_open_positions(cfg["mode"], user_id=self.user_id)
        self.running = True
        self.pause_reason = ""
        self._schedule_paused = False
        self._streak_paused = False
        if persist:
            from database import save_config as _save_cfg_run
            _save_cfg_run({"auto_running": 1}, user_id=self.user_id)
        log_event("INFO", f"Bot INICIADO. Posiciones recuperadas: {len(self.open_positions)}.", user_id=self.user_id)
        loop = asyncio.get_running_loop()
        self._task = loop.create_task(self._run_loop())

    def stop(self, reason: str = "Bot DETENIDO manualmente.", persist: bool = True):
        if persist:
            from database import save_config as _save_cfg_stop
            _save_cfg_stop({"auto_running": 0}, user_id=self.user_id)
        if not self.running:
            return
        self.running = False
        self.pause_reason = ""
        self._schedule_paused = False
        self._streak_paused = False
        self.last_analysis = None
        if self._task and not self._task.done():
            self._task.cancel()
        log_event("WARN", reason, user_id=self.user_id)

    async def kill_switch(self):
        self.stop("KILL SWITCH activado manualmente.")
        cfg = get_config(self.user_id)
        try:
            client = self._get_client(cfg)
            cancelled = await client.cancel_all_orders()
            log_event("WARN", f"KILL SWITCH: órdenes resting canceladas={cancelled}.", user_id=self.user_id)
        except Exception as e:
            log_event("ERROR", f"Error en Kill Switch: {e}", user_id=self.user_id)

    async def manual_buy(self, side: str, contracts: int = None) -> dict:
        side = str(side or "").strip().lower()
        if side not in ("yes", "no"):
            return {"ok": False, "error": "Lado inválido (usa yes o no)."}
        cfg = get_config(self.user_id)
        if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
            return {"ok": False, "error": "Modo LIVE bloqueado en el servidor."}

        md = self.last_market_data or {}
        ticker = md.get("ticker")
        client = self._get_client(cfg)

        if not ticker:
            markets = await client.get_open_markets(cfg["series_ticker"])
            now = datetime.now(timezone.utc)
            cands = []
            for m in markets:
                cdt = _parse_iso(m.get("close_time") or m.get("expiration_time"))
                if cdt and cdt > now:
                    cands.append(((cdt - now).total_seconds() / 60.0, m))
            if not cands:
                return {"ok": False, "error": "No hay mercado abierto en este momento."}
            cands.sort(key=lambda x: x[0])
            ticker = cands[0][1].get("ticker", "")

        ob = await client.get_orderbook(ticker, depth=5)
        ob_s = KalshiClient.parse_orderbook_summary(ob, top_n=3)
        ask_price = ob_s["yes_ask"] if side == "yes" else ob_s["no_ask"]
        if ask_price is None:
            ask_price = md.get("yes_ask") if side == "yes" else md.get("no_ask")
        if ask_price is None or not (1 <= int(ask_price) <= 99):
            return {"ok": False, "error": f"Sin liquidez disponible para {side.upper()} en {ticker}."}

        prev_open = self.open_positions.get(ticker)
        if prev_open and str(prev_open.get("side", "")).lower() != side:
            return {"ok": False, "error": f"Ya tienes posición {str(prev_open.get('side')).upper()} abierta en {ticker}. Ciérrala primero."}
        qty = max(1, min(100, int(contracts or cfg.get("contracts_per_trade", 2))))
        est_cost = (int(ask_price) / 100.0) * qty
        bal = await client.get_balance()
        if bal is not None and est_cost > float(bal) * 0.95:
            return {"ok": False, "error": f"Saldo insuficiente (${bal:.2f}) para ${est_cost:.2f}."}
        today_sp = get_today_spend(cfg["mode"], user_id=self.user_id)
        if today_sp + est_cost > float(cfg["max_daily_spend_usd"]):
            return {"ok": False, "error": f"Excede límite diario (${today_sp:.2f} + ${est_cost:.2f} > ${float(cfg['max_daily_spend_usd']):.2f})."}
        res = await client.place_limit_order(ticker=ticker, side=side, count=qty, price_cents=int(ask_price))
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
        filled = int(float(raw_filled or 0))
        if filled <= 0:
            return {"ok": False, "error": f"Orden no llenada en {ticker} @ {ask_price}¢."}

        avg_cents = _parse_fill_price_cents(order_obj.get("average_fill_price"), side, int(ask_price))
        real_cost = round((avg_cents / 100.0) * filled, 2)

        record_trade(
            mode=cfg["mode"], ticker=ticker, side=side, contracts=filled,
            price_cents=avg_cents, cost_usd=real_cost,
            client_order_id=res.get("client_order_id", ""),
            reason=f"COMPRA MANUAL COPILOTO -> {side.upper()} @ {avg_cents}¢",
            user_id=self.user_id,
        )
        prev = self.open_positions.get(ticker)
        total_ct = filled
        if prev and prev.get("side") == side:
            if prev.get("tp_order_id"):
                await client.cancel_order(prev.pop("tp_order_id"))
            total_ct = int(prev["contracts"]) + filled
            avg_cents = int(round((int(prev["entry_cents"]) * int(prev["contracts"]) + avg_cents * filled) / total_ct))
        self.open_positions[ticker] = {"side": side, "entry_cents": avg_cents, "contracts": total_ct}
        save_position(cfg["mode"], ticker, side, avg_cents, total_ct, user_id=self.user_id)
        log_event("TRADE", f"[{cfg['mode'].upper()}] COMPRA MANUAL {filled}x {side.upper()} en {ticker} @ {avg_cents}¢ (${real_cost:.2f})", user_id=self.user_id)
        return {"ok": True, "ticker": ticker, "side": side, "filled": filled, "price_cents": avg_cents, "cost_usd": real_cost}

    async def flatten_position(self, ticker: str) -> dict:
        cfg = get_config(self.user_id)
        pos = self.open_positions.get(ticker)
        if not pos:
            delete_position(cfg["mode"], ticker, user_id=self.user_id)
            return {"ok": True, "filled": 0, "already_closed": True, "price_cents": 0, "pnl_usd": 0.0}

        client = self._get_client(cfg)
        side = pos["side"]
        entry = int(pos["entry_cents"])
        contracts = int(pos["contracts"])

        had_tp_cancel = False
        if pos.get("tp_order_id"):
            had_tp_cancel = await client.cancel_order(pos.pop("tp_order_id"))
            pos.pop("tp_price", None)
            save_position(
                cfg["mode"], ticker, side, entry, contracts, user_id=self.user_id,
                trail_armed=bool(pos.get("trail_armed")), be_armed=bool(pos.get("be_armed")),
                is_external=bool(pos.get("external")),
            )
        cancelled_n = await client.cancel_ticker_orders(ticker)
        if had_tp_cancel or cancelled_n > 0:
            await asyncio.sleep(0.30)

        # Verificar estado del mercado en Kalshi
        try:
            pm = await client.get_market(ticker)
            mobj = (pm or {}).get("market") or pm or {}
            st = str(mobj.get("status", "")).lower()
            if st in {"closed", "settled", "finalized", "determined"}:
                del self.open_positions[ticker]
                delete_position(cfg["mode"], ticker, user_id=self.user_id)
                self._last_close_ts[ticker] = time.time()
                log_event("INFO", f"Mercado {ticker} ya cerrado/liquidado: posición removida del panel.", user_id=self.user_id)
                return {"ok": True, "filled": 0, "already_closed": True, "price_cents": entry, "pnl_usd": 0.0}
        except Exception:
            mobj = {}

        # Verificar cantidad real en Kalshi
        real_cnt = await client.get_position_count(ticker)
        if real_cnt == 0:
            del self.open_positions[ticker]
            delete_position(cfg["mode"], ticker, user_id=self.user_id)
            self._last_close_ts[ticker] = time.time()
            log_event("INFO", f"Posición {ticker} ya estaba cerrada en Kalshi: removida del panel.", user_id=self.user_id)
            return {"ok": True, "filled": 0, "already_closed": True, "price_cents": entry, "pnl_usd": 0.0}
        if real_cnt is not None and real_cnt > 0:
            contracts = int(real_cnt)

        ob = await client.get_orderbook(ticker, depth=5)
        ob_s = KalshiClient.parse_orderbook_summary(ob, top_n=3)
        raw_bid = ob_s["yes_bid"] if side == "yes" else ob_s["no_bid"]
        if raw_bid is None and mobj:
            raw_bid = _cents_from_market(mobj, "yes_bid", "yes_bid_dollars") if side == "yes" else _cents_from_market(mobj, "no_bid", "no_bid_dollars")
        if raw_bid is None:
            md = self.last_market_data or {}
            if md.get("ticker") == ticker:
                raw_bid = md.get("yes_bid") if side == "yes" else md.get("no_bid")

        if raw_bid is None or int(raw_bid) < 1:
            err_msg = f"Sin compradores en el libro (Bid 0¢) para cerrar {ticker} ahora."
            log_event("WARN", f"Cierre manual {ticker}: {err_msg}", user_id=self.user_id)
            return {"ok": False, "error": err_msg}

        bid_cents = max(1, min(99, int(raw_bid)))
        filled = 0
        res = {}
        order_obj = {}
        last_err = None
        for slip in (3, 8):
            try:
                res = await client.sell_position(ticker, side, contracts, bid_cents, slippage_cents=slip)
                raw_resp = res.get("response") or {}
                order_obj = raw_resp.get("order") or raw_resp
                raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
                filled = int(float(raw_filled or 0))
                if filled > 0:
                    break
            except Exception as e:
                last_err = str(e)
                break

        if filled <= 0:
            if await client.get_position_count(ticker) == 0:
                del self.open_positions[ticker]
                delete_position(cfg["mode"], ticker, user_id=self.user_id)
                return {"ok": True, "filled": 0, "already_closed": True, "price_cents": bid_cents, "pnl_usd": 0.0}
            err_msg = last_err or f"Sin liquidez al bid {bid_cents}¢ para cerrar {ticker}."
            log_event("WARN", f"Error cerrando {ticker}: {err_msg}", user_id=self.user_id)
            return {"ok": False, "error": err_msg}

        exec_cents = _parse_fill_price_cents(order_obj.get("average_fill_price"), side, bid_cents)

        diff = exec_cents - entry
        pnl_usd = round((diff * filled) / 100.0, 2)
        payout_usd = round((exec_cents * filled) / 100.0, 2)
        if filled >= contracts:
            del self.open_positions[ticker]
            delete_position(cfg["mode"], ticker, user_id=self.user_id)
        else:
            pos["contracts"] = contracts - filled
            save_position(
                cfg["mode"], ticker, side, entry, contracts - filled, user_id=self.user_id,
                tp_order_id=pos.get("tp_order_id", ""), tp_price=pos.get("tp_price", 0),
                trail_armed=bool(pos.get("trail_armed")), be_armed=bool(pos.get("be_armed")),
                is_external=bool(pos.get("external")),
            )
        self._last_close_ts[ticker] = time.time()

        record_trade(
            mode=cfg["mode"], ticker=ticker, side=f"{side} (CLOSE)", contracts=filled,
            price_cents=exec_cents, cost_usd=0.0, client_order_id=res.get("client_order_id", ""),
            reason=f"CIERRE MANUAL PANEL {diff:+d}¢ | Entrada {entry}¢ -> Salida {exec_cents}¢ | Cobro ${payout_usd:.2f} | PnL {pnl_usd:+.2f} USD",
            pnl_usd=pnl_usd, user_id=self.user_id,
        )
        log_event("TRADE", f"CIERRE MANUAL en {ticker}: {filled}x {side.upper()} @ {exec_cents}¢ | PnL {pnl_usd:+.2f} USD", user_id=self.user_id)
        return {"ok": True, "filled": filled, "price_cents": exec_cents, "pnl_usd": pnl_usd}

    async def _sync_external_positions(self, client: KalshiClient, cfg: dict, active_ticker: str = ""):
        now_ts = time.time()
        if now_ts - self._last_kalshi_import_sync < 3:
            return
        self._last_kalshi_import_sync = now_ts
        ext_list = await client.get_open_positions(cfg.get("series_ticker") or "KXBTC15M")
        if ext_list is None:
            return
        for ep in ext_list:
            tk = ep["ticker"]
            if active_ticker and tk != active_ticker:
                continue
            cur = self.open_positions.get(tk)
            if cur:
                same_side = str(cur.get("side", "")).lower() == ep["side"]
                if same_side and int(cur.get("contracts", 0)) == ep["contracts"]:
                    continue
                cur["side"] = ep["side"]
                cur["contracts"] = ep["contracts"]
                if not same_side:
                    cur["entry_cents"] = ep["entry_cents"]
                save_position(
                    cfg["mode"], tk, cur["side"], int(cur["entry_cents"]), cur["contracts"],
                    user_id=self.user_id,
                    tp_order_id=cur.get("tp_order_id", ""),
                    tp_price=cur.get("tp_price", 0),
                    trail_armed=bool(cur.get("trail_armed")),
                    be_armed=bool(cur.get("be_armed")),
                    is_external=bool(cur.get("external")),
                )
                log_event("INFO", f"Posición sincronizada desde Kalshi: {ep['contracts']}x {ep['side'].upper()} en {tk} @ ~{ep['entry_cents']}¢.", user_id=self.user_id)
                continue
            self.open_positions[tk] = {
                "side": ep["side"],
                "entry_cents": ep["entry_cents"],
                "contracts": ep["contracts"],
                "external": True,
            }
            save_position(cfg["mode"], tk, ep["side"], ep["entry_cents"], ep["contracts"], user_id=self.user_id, is_external=True)
            log_event("INFO", f"Posición externa detectada en Kalshi: {ep['contracts']}x {ep['side'].upper()} en {tk} @ ~{ep['entry_cents']}¢ (TP/SL, Break-Even y Trailing activos).", user_id=self.user_id)

    async def _sync_settlements(self, client: KalshiClient, cfg: dict):
        now_ts = time.time()
        if now_ts - self._last_settlement_sync < 60:
            return
        self._last_settlement_sync = now_ts
        since_raw = str(cfg.get("settlements_since_ts") or "").strip()
        since_dt = _parse_iso(since_raw)
        if since_dt is None:
            save_config({"settlements_since_ts": datetime.now(timezone.utc).isoformat()}, user_id=self.user_id)
            return
        series = (cfg.get("series_ticker") or "KXBTC15M").upper()
        settlements = await client.get_settlements(limit=25)
        for st in settlements:
            tk = st.get("ticker") or ""
            allowed_settle = ("KXBTC15M", "KXETH15M", "KXSOL15M", "KXXRP15M", series)
            if not tk.upper().startswith(allowed_settle) or has_settlement_recorded(cfg["mode"], tk, user_id=self.user_id):
                continue
            st_dt = _parse_iso(st.get("settled_time") or st.get("created_time") or "")
            if st_dt is None or st_dt <= since_dt:
                continue
            yes_f = float(st.get("yes_count") if st.get("yes_count") is not None else (st.get("yes_count_fp") or 0))
            no_f = float(st.get("no_count") if st.get("no_count") is not None else (st.get("no_count_fp") or 0))
            net_f = yes_f - no_f
            if abs(net_f) < 0.01:
                continue
            side = "yes" if net_f > 0 else "no"
            cnt = max(1, int(round(abs(net_f))))
            if st.get("revenue") is not None:
                revenue_cents = float(st.get("revenue"))
            elif st.get("revenue_dollars") is not None:
                revenue_cents = float(st.get("revenue_dollars")) * 100.0
            else:
                revenue_cents = 0.0
            yes_cost = float(st.get("yes_total_cost")) if st.get("yes_total_cost") is not None else (float(st.get("yes_total_cost_dollars")) * 100.0 if st.get("yes_total_cost_dollars") is not None else 0.0)
            no_cost = float(st.get("no_total_cost")) if st.get("no_total_cost") is not None else (float(st.get("no_total_cost_dollars")) * 100.0 if st.get("no_total_cost_dollars") is not None else 0.0)
            cost_cents = yes_cost + no_cost
            fee_usd = float(st.get("fee_cost") or 0.0)
            paired_f = min(yes_f, no_f)
            total_payout_cents = revenue_cents + (paired_f * 100.0)
            market_pnl_usd = round(((total_payout_cents - cost_cents) / 100.0) - fee_usd, 2)
            prev_closed_pnl = get_ticker_closed_pnl(cfg["mode"], tk, user_id=self.user_id)
            pnl_usd = round(market_pnl_usd - prev_closed_pnl, 2)
            eff_cost_usd = round(cost_cents / 100.0, 2) if paired_f < 0.01 else max(0.0, round((revenue_cents / 100.0) - pnl_usd, 2))
            won = revenue_cents > 0
            tag = "SETTLE WIN" if won else "SETTLE LOSS"
            record_trade(
                mode=cfg["mode"], ticker=tk, side=f"{side} ({tag})", contracts=cnt,
                price_cents=(100 if won else 0), cost_usd=0.0,
                reason=f"LIQUIDACIÓN KALSHI ({'GANADA' if won else 'PERDIDA'}) | Cobro ${revenue_cents/100:.2f} | Costo ${eff_cost_usd:.2f} | PnL neto {pnl_usd:+.2f} USD",
                pnl_usd=pnl_usd, user_id=self.user_id,
            )
            log_event("TRADE", f"{tag} en {tk}: {cnt}x {side.upper()} | PnL neto {pnl_usd:+.2f} USD", user_id=self.user_id)

    async def _run_loop(self):
        errors = 0
        while self.running:
            user = get_user_by_id(self.user_id)
            if not is_subscription_active(user):
                self.stop("Suscripción vencida o cuenta suspendida. Bot detenido automáticamente.", persist=True)
                break
            cfg = get_config(self.user_id)
            interval = max(2, int(cfg.get("poll_interval_sec", 3)))
            try:
                if errors >= 5:
                    self.pause_reason = ""
                await self._tick(cfg)
                if errors >= 5:
                    log_event("INFO", "✅ Conexión recuperada: bot reanudado automáticamente tras pausa temporal.", user_id=self.user_id)
                errors = 0
            except asyncio.CancelledError:
                break
            except Exception as e:
                err_str = str(e)
                errors += 1
                if errors <= 5 or errors % 5 == 0:
                    log_event("ERROR", f"Error temporal en ciclo ({errors}): {err_str}", user_id=self.user_id)
                if errors >= 5:
                    backoff = min(300, 30 * (2 ** min(errors - 5, 4)))
                    self.pause_reason = f"Error temporal de conexión ({errors} fallos). Reintentando en {backoff}s..."
                    if errors == 5:
                        log_event("WARN", f"⏸️ Pausa temporal por 5 errores seguidos: reintentando automáticamente cada {backoff}s–300s.", user_id=self.user_id)
                        send_system_push_alert("⏸️ Pausa temporal por errores", f"5 errores seguidos ({err_str[:100]}). El bot reintentará automáticamente.", user_id=self.user_id)
                    try:
                        await asyncio.sleep(backoff)
                    except asyncio.CancelledError:
                        break
                    continue
                if "429" in err_str or "too_many_requests" in err_str.lower():
                    try:
                        await asyncio.sleep(15)
                    except asyncio.CancelledError:
                        break
                    continue
            await asyncio.sleep(interval)

    async def _manage_saved_positions(self, client: KalshiClient, cfg: dict, current_ticker: str = None, current_yes_bid=None, current_no_bid=None):
        for position_ticker in list(self.open_positions):
            if position_ticker == current_ticker:
                yes_bid, no_bid = current_yes_bid, current_no_bid
            else:
                try:
                    pm = await client.get_market(position_ticker)
                    mobj = (pm or {}).get("market") or pm or {}
                    st = str(mobj.get("status", "")).lower()
                    if st in {"closed", "settled", "finalized", "determined"}:
                        del self.open_positions[position_ticker]
                        delete_position(cfg["mode"], position_ticker, user_id=self.user_id)
                        log_event("INFO", f"Posición expirada/cerrada limpiada: {position_ticker}", user_id=self.user_id)
                        continue
                    yes_bid = _cents_from_market(mobj, "yes_bid", "yes_bid_dollars")
                    no_bid = _cents_from_market(mobj, "no_bid", "no_bid_dollars")
                except Exception:
                    continue
            await self._check_tp_sl(client, cfg, position_ticker, yes_bid, no_bid)

    async def _tick(self, cfg: dict):
        if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
            self.stop("Modo LIVE bloqueado por ALLOW_LIVE_TRADING en el servidor.")
            return
        client = self._get_client(cfg)
        balance = await client.get_balance()
        self.last_balance = balance

        series = cfg["series_ticker"]
        markets = await client.get_open_markets(series)
        if not markets:
            self.last_market_info = f"Sin mercados abiertos para {series}."
            await self._manage_saved_positions(client, cfg)
            return

        now = datetime.now(timezone.utc)
        candidates = []
        for m in markets:
            close_dt = _parse_iso(m.get("close_time") or m.get("expiration_time"))
            if close_dt and close_dt > now:
                candidates.append(((close_dt - now).total_seconds() / 60.0, m))
        if not candidates:
            self.last_market_info = f"Sin bloques activos futuros en {series}."
            await self._manage_saved_positions(client, cfg)
            return

        candidates.sort(key=lambda x: x[0])
        minutes_left, market = candidates[0]
        ticker = market.get("ticker", "")

        yes_ask = _cents_from_market(market, "yes_ask", "yes_ask_dollars")
        no_ask = _cents_from_market(market, "no_ask", "no_ask_dollars")
        yes_bid = _cents_from_market(market, "yes_bid", "yes_bid_dollars")
        no_bid = _cents_from_market(market, "no_bid", "no_bid_dollars")

        try:
            ob = await client.get_orderbook(ticker, depth=5)
            ob_s = KalshiClient.parse_orderbook_summary(ob, top_n=3)
            if ob_s["yes_bid"] is not None:
                yes_bid = ob_s["yes_bid"]
                no_ask = ob_s["no_ask"]
            if ob_s["no_bid"] is not None:
                no_bid = ob_s["no_bid"]
                yes_ask = ob_s["yes_ask"]
        except Exception:
            pass

        if no_bid is not None and yes_ask is None:
            yes_ask = 100 - no_bid
        if yes_bid is not None and no_ask is None:
            no_ask = 100 - yes_bid

        spread_txt = f" | Spread: {max(0, yes_ask - yes_bid)}¢" if (yes_ask is not None and yes_bid is not None) else ""
        self.last_market_info = f"{ticker} | Falta: {minutes_left:.1f}m | YES Ask: {yes_ask}¢ (Bid {yes_bid}¢) | NO Ask: {no_ask}¢ (Bid {no_bid}¢){spread_txt}"
        self.last_market_data = {"ticker": ticker, "minutes_left": round(minutes_left, 2), "yes_ask": yes_ask, "no_ask": no_ask, "yes_bid": yes_bid, "no_bid": no_bid}

        await self._sync_external_positions(client, cfg, active_ticker=ticker)
        await self._manage_saved_positions(client, cfg, ticker, yes_bid, no_bid)
        await self._sync_settlements(client, cfg)

        target_price = _extract_target_price(market)
        today_spend = get_today_spend(cfg["mode"], user_id=self.user_id)
        remaining_daily = max(0.0, float(cfg["max_daily_spend_usd"]) - today_spend)

        analysis = await analyze_market(
            series_ticker=series, cfg=cfg, target_price=target_price,
            yes_is_above=_market_yes_is_above(market), minutes_left=minutes_left,
            yes_ask=yes_ask, no_ask=no_ask, yes_bid=yes_bid, no_bid=no_bid,
            balance_usd=balance, remaining_daily_usd=remaining_daily,
        )
        self.last_analysis = analysis
        try:
            now_local = datetime.now(ZoneInfo((os.getenv("BOT_TIMEZONE") or "America/Chicago").strip()))
        except Exception:
            now_local = datetime.now()
        local_day_key = now_local.strftime("%Y-%m-%d")

        if self.close_only and self._auto_close_only_day:
            if self._auto_close_only_day != local_day_key:
                self.close_only = False
                self._auto_close_only_day = ""
                log_event("INFO", "🌅 Nuevo día local: modo Solo Cerrar por meta diaria reiniciado automáticamente.", user_id=self.user_id)
            else:
                _mp_chk = float(cfg.get("max_daily_profit_usd", 0.0) or 0.0)
                if _mp_chk <= 0 or get_today_realized_pnl(cfg["mode"], user_id=self.user_id) < abs(_mp_chk):
                    self.close_only = False
                    self._auto_close_only_day = ""
                    self._daily_profit_hit_day = ""
                    log_event("INFO", "▶️ Meta diaria ajustada/desactivada: modo Solo Cerrar liberado automáticamente.", user_id=self.user_id)

        if cfg.get("strategy_mode") == "copilot_manual":
            self.pause_reason = ""
            return
        if self.close_only:
            self.pause_reason = "Meta diaria alcanzada · Reanuda mañana." if self._auto_close_only_day else "Modo Solo Cerrar activo (manual)."
            return

        h_start, h_end = int(cfg.get("trade_start_hour", 0)), int(cfg.get("trade_end_hour", 23))
        cur_hour = now_local.hour
        in_schedule = (h_start <= cur_hour <= h_end) if h_start <= h_end else (cur_hour >= h_start or cur_hour <= h_end)
        if not in_schedule:
            self.pause_reason = f"Fuera de horario ({h_start:02d}:00–{h_end:02d}:59). Reanuda a las {h_start:02d}:00."
            if not self._schedule_paused:
                self._schedule_paused = True
                log_event("INFO", f"🌙 Bot pausado por horario (pausa temporal · activo {h_start:02d}:00–{h_end:02d}:59). Reanudará automáticamente a las {h_start:02d}:00.", user_id=self.user_id)
            return
        elif self._schedule_paused:
            self._schedule_paused = False
            log_event("INFO", f"🌅 Horario activo ({h_start:02d}:00–{h_end:02d}:59): bot reanudado automáticamente.", user_id=self.user_id)

        if time.time() < self._loss_streak_pause_until:
            rem_s = max(1, int(self._loss_streak_pause_until - time.time()))
            self.pause_reason = f"Pausa {rem_s // 60}m {rem_s % 60:02d}s tras 2 SL seguidos. Reanuda solo."
            self._streak_paused = True
            return
        elif self._streak_paused:
            self._streak_paused = False
            log_event("INFO", "▶️ Pausa temporal tras 2 SL finalizada: reanudando entradas automáticamente.", user_id=self.user_id)

        max_loss = float(cfg.get("max_daily_loss_usd", 20.0) or 0.0)
        max_profit = float(cfg.get("max_daily_profit_usd", 0.0) or 0.0)
        if max_loss > 0 or max_profit > 0:
            today_pnl = get_today_realized_pnl(cfg["mode"], user_id=self.user_id)
            if max_profit > 0 and today_pnl >= abs(max_profit):
                self.pause_reason = f"Meta diaria alcanzada (+${today_pnl:.2f}). Reanuda mañana."
                if self._daily_profit_hit_day != local_day_key:
                    self._daily_profit_hit_day = local_day_key
                    self._auto_close_only_day = local_day_key
                    self.close_only = True
                    log_event("TRADE", f"🎯 Meta de ganancia diaria alcanzada (+${today_pnl:.2f} >= +${max_profit:.2f}): pausa temporal hasta mañana.", user_id=self.user_id)
                    send_system_push_alert("🎯 Meta diaria alcanzada", f"PnL hoy +${today_pnl:.2f} USD. Pausa temporal hasta mañana.", user_id=self.user_id)
                return
            if max_loss > 0 and today_pnl <= -abs(max_loss):
                self.pause_reason = f"Límite pérdida diaria (${today_pnl:.2f}). Reanuda mañana."
                if self._daily_loss_hit_day != local_day_key:
                    self._daily_loss_hit_day = local_day_key
                    log_event("WARN", f"🛑 Límite de pérdida diaria alcanzado (${today_pnl:.2f} <= -${abs(max_loss):.2f}): pausa temporal hasta mañana.", user_id=self.user_id)
                    send_system_push_alert("🛑 Límite de pérdida diaria", f"PnL hoy ${today_pnl:.2f} USD. Pausa temporal hasta mañana.", user_id=self.user_id)
                return

        max_spend_cfg = float(cfg.get("max_daily_spend_usd") or 0.0)
        if max_spend_cfg > 0 and today_spend >= max_spend_cfg:
            self.pause_reason = f"Límite gasto diario (${today_spend:.2f}/${max_spend_cfg:.0f}). Reanuda mañana."
            if self._daily_spend_hit_day != local_day_key:
                self._daily_spend_hit_day = local_day_key
                log_event("WARN", f"🛑 Límite de gasto diario alcanzado (${today_spend:.2f}/${max_spend_cfg:.2f}): pausa temporal hasta mañana.", user_id=self.user_id)
            return

        self.pause_reason = ""

        decision = analysis.get("decision", "wait")
        if decision not in ("yes", "no"):
            return

        strat_cur = cfg.get("strategy_mode", "pro_context")
        if strat_cur == "smart_15m_automaton":
            eff_min_left = min(float(cfg["min_minutes_left"]), 1.0)
            eff_max_left = max(float(cfg["max_minutes_left"]), 14.5)
        elif strat_cur == "endgame_safe":
            eff_min_left = 0.50
            eff_max_left = 1.00
        else:
            eff_min_left = float(cfg["min_minutes_left"])
            eff_max_left = float(cfg["max_minutes_left"])
        if not (eff_min_left <= minutes_left <= eff_max_left):
            return
        if ticker in self.open_positions:
            return

        cooldown_s = max(0, int(cfg.get("reentry_cooldown_sec", 60)))
        if cooldown_s > 0 and (time.time() - self._last_close_ts.get(ticker, 0)) < cooldown_s:
            return

        if get_market_trade_count(cfg["mode"], ticker, user_id=self.user_id) >= int(cfg["max_trades_per_market"]):
            return

        ask_price = yes_ask if decision == "yes" else no_ask
        bid_price = yes_bid if decision == "yes" else no_bid
        if ask_price is None or bid_price is None or not (int(cfg["min_price_cents"]) <= ask_price <= int(cfg["max_price_cents"])):
            return
        if ask_price < bid_price or (ask_price - bid_price) > int(cfg.get("max_spread_cents", 6)):
            return

        contracts = int(analysis.get("kelly_contracts", 0)) if bool(int(cfg.get("use_kelly", 1))) else int(cfg["contracts_per_trade"])
        # Ajustar al saldo real disponible (protege cuentas pequeñas si eligieron un perfil grande)
        if ask_price > 0:
            if balance is not None:
                max_affordable = int((float(balance) * 0.95) // (ask_price / 100.0))
                contracts = min(contracts, max_affordable)
            max_by_daily = int((remaining_daily + 1e-9) // (ask_price / 100.0))
            contracts = min(contracts, max_by_daily)
        if contracts < 1 or today_spend + (ask_price / 100.0) * contracts > float(cfg["max_daily_spend_usd"]) + 1e-9:
            return

        use_maker = bool(int(cfg.get("maker_entry", 0) or 0)) and (ask_price - bid_price >= 2)
        if use_maker:
            maker_px = min(ask_price - 1, bid_price + 1)
            maker_timeout = max(4, min(30, int(cfg.get("maker_timeout_sec", 12) or 12)))
            res = await client.place_resting_buy_order(ticker=ticker, side=decision, count=contracts, price_cents=maker_px)
            m_oid = res.get("order_id")
            filled = 0
            order_obj = {}
            deadline = time.time() + maker_timeout
            try:
                while m_oid and time.time() < deadline:
                    await asyncio.sleep(1.5)
                    order_obj = await client.get_order(m_oid)
                    raw_f = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count") if order_obj.get(k) not in (None, "")), 0)
                    filled = int(float(raw_f or 0))
                    st_m = str(order_obj.get("status") or "").lower()
                    if filled >= contracts or st_m in ("executed", "canceled"):
                        break
            except asyncio.CancelledError:
                if m_oid:
                    await client.cancel_order(m_oid)
                raise
            if m_oid and filled < contracts:
                await client.cancel_order(m_oid)
            if filled <= 0:
                log_event("INFO", f"Entrada Maker expirada (0/{contracts}) en {ticker} @ {maker_px}¢ tras {maker_timeout}s.", user_id=self.user_id)
                return
            ask_price = maker_px
        else:
            res = await client.place_limit_order(ticker=ticker, side=decision, count=contracts, price_cents=ask_price)
            raw_resp = res.get("response") or {}
            order_obj = raw_resp.get("order") or raw_resp
            raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
            filled = int(float(raw_filled or 0))
            if filled <= 0:
                log_event("WARN", f"Orden IOC no llenada (0/{contracts}) en {ticker} @ {ask_price}¢", user_id=self.user_id)
                return

        avg_price_cents = _parse_fill_price_cents(order_obj.get("average_fill_price"), decision, ask_price)
        real_cost = (avg_price_cents / 100.0) * filled
        record_trade(
            mode=cfg["mode"], ticker=ticker, side=decision, contracts=filled,
            price_cents=avg_price_cents, cost_usd=real_cost,
            client_order_id=res.get("client_order_id", ""),
            reason=analysis.get("reason", ""), user_id=self.user_id,
        )
        self.open_positions[ticker] = {"side": decision, "entry_cents": avg_price_cents, "contracts": filled}
        save_position(cfg["mode"], ticker, decision, avg_price_cents, filled, user_id=self.user_id)

        is_automaton = cfg.get("strategy_mode") == "smart_15m_automaton"
        tp_cfg = int(analysis.get("phase_tp_cents", cfg.get("tp_cents", 0))) if is_automaton else int(cfg.get("tp_cents", 0))
        sl_cfg = int(analysis.get("phase_sl_cents", cfg.get("sl_cents", 0))) if is_automaton else int(cfg.get("sl_cents", 0))
        if is_automaton:
            self.open_positions[ticker]["tp_cents"] = tp_cfg
            self.open_positions[ticker]["sl_cents"] = sl_cfg
        if tp_cfg > 0:
            tp_target = min(99, avg_price_cents + tp_cfg)
            try:
                tp_res = await client.place_resting_sell_order(ticker, decision, filled, tp_target)
                if tp_res.get("order_id"):
                    self.open_positions[ticker]["tp_order_id"] = tp_res["order_id"]
                    self.open_positions[ticker]["tp_price"] = tp_target
                    save_position(
                        cfg["mode"], ticker, decision, avg_price_cents, filled,
                        user_id=self.user_id, tp_order_id=tp_res["order_id"], tp_price=tp_target,
                    )
                    log_event("INFO", f"TP Maker colocado en libro: {filled}x {decision.upper()} en {ticker} @ {tp_target}¢", user_id=self.user_id)
            except Exception as tp_err:
                log_event("WARN", f"No se pudo colocar TP Maker en {ticker}: {tp_err}", user_id=self.user_id)
        log_event("TRADE", f"[{cfg['mode'].upper()}] COMPRA REAL {filled}x {decision.upper()} en {ticker} @ {avg_price_cents}¢ (${real_cost:.2f}) | {analysis.get('reason', '')}", user_id=self.user_id)

    async def _check_tp_sl(self, client: KalshiClient, cfg: dict, ticker: str, yes_bid: int, no_bid: int):
        pos = self.open_positions.get(ticker)
        if not pos:
            return
        is_auto = cfg.get("strategy_mode") == "smart_15m_automaton"
        if is_auto and ticker == self.last_market_data.get("ticker") and self.last_market_data.get("minutes_left") is not None:
            m_left = float(self.last_market_data["minutes_left"])
            if m_left <= 2.5:
                tp = min(int(cfg.get("tp_cents", 0) or 0), 9) if int(cfg.get("tp_cents", 0) or 0) > 0 else 0
                sl = min(int(cfg.get("sl_cents", 0) or 0), 9) if int(cfg.get("sl_cents", 0) or 0) > 0 else 0
            elif m_left > 11.5:
                tp = min(int(cfg.get("tp_cents", 0) or 0), 12) if int(cfg.get("tp_cents", 0) or 0) > 0 else 0
                sl = min(int(cfg.get("sl_cents", 0) or 0), 10) if int(cfg.get("sl_cents", 0) or 0) > 0 else 0
            else:
                tp = max(int(cfg.get("tp_cents", 0) or 0), 18) if int(cfg.get("tp_cents", 0) or 0) > 0 else 0
                sl = max(int(cfg.get("sl_cents", 0) or 0), 16) if int(cfg.get("sl_cents", 0) or 0) > 0 else 0
        else:
            tp, sl = int(pos.get("tp_cents", cfg.get("tp_cents", 0))), int(pos.get("sl_cents", cfg.get("sl_cents", 0)))

        side, entry, contracts = pos["side"], pos["entry_cents"], pos["contracts"]
        tp_oid = pos.get("tp_order_id")
        tp_check_failed = False
        if tp_oid:
            try:
                ord_data = await client.get_order(tp_oid)
                raw_f = next((ord_data.get(k) for k in ("fill_count_fp", "fill_count", "filled_count") if ord_data.get(k) not in (None, "")), 0)
                filled_m = int(float(raw_f or 0))
                status_m = str(ord_data.get("status") or "").lower()
                if filled_m > 0 and (filled_m >= contracts or status_m in ("executed", "canceled")):
                    tp_fallback = int(pos.get("tp_price") or (entry + tp))
                    tp_exec = _parse_fill_price_cents(ord_data.get("average_fill_price"), side, tp_fallback)
                    diff_m = tp_exec - entry
                    pnl_m = round((diff_m * filled_m) / 100.0, 2)
                    payout_m = round((tp_exec * filled_m) / 100.0, 2)
                    if filled_m >= contracts:
                        del self.open_positions[ticker]
                        delete_position(cfg["mode"], ticker, user_id=self.user_id)
                    else:
                        pos["contracts"] = contracts - filled_m
                        pos.pop("tp_order_id", None)
                        save_position(
                            cfg["mode"], ticker, side, entry, contracts - filled_m,
                            user_id=self.user_id, trail_armed=bool(pos.get("trail_armed")), be_armed=bool(pos.get("be_armed")), is_external=bool(pos.get("external")),
                        )
                    record_trade(
                        mode=cfg["mode"], ticker=ticker, side=f"{side} (TP)", contracts=filled_m,
                        price_cents=tp_exec, cost_usd=0.0, client_order_id=tp_oid,
                        reason=f"TAKE PROFIT MAKER {diff_m:+d}¢ | Entrada {entry}¢ -> Salida {tp_exec}¢ | Cobro ${payout_m:.2f} | PnL bruto {pnl_m:+.2f} USD",
                        pnl_usd=pnl_m, user_id=self.user_id,
                    )
                    self._last_close_ts[ticker] = time.time()
                    self._consecutive_sl = 0
                    log_event("TRADE", f"TAKE PROFIT MAKER {diff_m:+d}¢ en {ticker} ({filled_m}x {side.upper()} vendido @ {tp_exec}¢ | PnL {pnl_m:+.2f} USD)", user_id=self.user_id)
                    return
                elif status_m == "canceled" and filled_m == 0:
                    pos.pop("tp_order_id", None)
                    pos.pop("tp_price", None)
                    save_position(
                        cfg["mode"], ticker, side, entry, contracts,
                        user_id=self.user_id, trail_armed=bool(pos.get("trail_armed")), be_armed=bool(pos.get("be_armed")),
                        is_external=bool(pos.get("external")),
                    )
            except Exception:
                tp_check_failed = True

        now_ts = time.time()
        if not tp_check_failed and now_ts - self._last_pos_sync.get(ticker, 0) >= 3:
            self._last_pos_sync[ticker] = now_ts
            if await client.get_position_count(ticker) == 0:
                if pos.get("tp_order_id"):
                    await client.cancel_order(pos.pop("tp_order_id"))
                del self.open_positions[ticker]
                delete_position(cfg["mode"], ticker, user_id=self.user_id)
                self._last_close_ts[ticker] = time.time()
                log_event("INFO", f"Posición {ticker} cerrada en Kalshi: removida del panel.", user_id=self.user_id)
                return

        if tp <= 0 and sl <= 0:
            return

        current_bid = yes_bid if side == "yes" else no_bid
        if current_bid is None:
            return
        current_bid = int(current_bid)
        if current_bid <= 1 or current_bid >= 99:
            return
        diff = current_bid - entry
        if diff >= 16 and not pos.get("trail_armed"):
            pos["trail_armed"] = True
            pos["be_armed"] = True
            save_position(
                cfg["mode"], ticker, side, entry, contracts, user_id=self.user_id,
                tp_order_id=pos.get("tp_order_id", ""), tp_price=pos.get("tp_price", 0),
                trail_armed=True, be_armed=True, is_external=bool(pos.get("external")),
            )
            log_event("INFO", f"Trailing Stop activado en {ticker} (+{diff}¢): asegurando piso en +9¢ ({entry + 9}¢).", user_id=self.user_id)
        elif diff >= 11 and not pos.get("be_armed"):
            pos["be_armed"] = True
            save_position(
                cfg["mode"], ticker, side, entry, contracts, user_id=self.user_id,
                tp_order_id=pos.get("tp_order_id", ""), tp_price=pos.get("tp_price", 0),
                trail_armed=bool(pos.get("trail_armed")), be_armed=True, is_external=bool(pos.get("external")),
            )
            log_event("INFO", f"Break-Even activado en {ticker} (+{diff}¢): protegiendo piso neto en +4¢ ({entry + 4}¢).", user_id=self.user_id)

        trail_hit = bool(pos.get("trail_armed")) and diff <= 9
        be_hit = bool(pos.get("be_armed")) and not pos.get("trail_armed") and diff <= 4
        if tp > 0 and diff >= tp:
            trigger = "TP"
        elif trail_hit:
            trigger = "TRAIL"
        elif be_hit:
            trigger = "BE"
        elif sl > 0 and diff <= -sl:
            trigger = "SL"
        else:
            trigger = None

        if not trigger or (trigger in ("SL", "BE") and int(current_bid) <= 2):
            return

        if trigger in ("SL", "TRAIL"):
            sl_retries = int(pos.get("_sl_retries", 0))
            eff_slip = min(10, 2 + (sl_retries * 3))
        elif trigger == "BE":
            sl_retries = int(pos.get("_sl_retries", 0))
            eff_slip = min(6, 1 + (sl_retries * 2))
        else:
            sl_retries = 0
            eff_slip = 0

        if pos.get("tp_order_id"):
            await client.cancel_order(pos.pop("tp_order_id"))
            pos.pop("tp_price", None)
            save_position(
                cfg["mode"], ticker, side, entry, contracts, user_id=self.user_id,
                trail_armed=bool(pos.get("trail_armed")), be_armed=bool(pos.get("be_armed")),
                is_external=bool(pos.get("external")),
            )
            await asyncio.sleep(0.30)
        try:
            res = await client.sell_position(ticker, side, contracts, current_bid, slippage_cents=eff_slip)
        except Exception as sell_err:
            pos["_sl_retries"] = sl_retries + 1
            now_warn = time.time()
            if now_warn - pos.get("_last_exit_warn_ts", 0.0) >= 8.0:
                pos["_last_exit_warn_ts"] = now_warn
                log_event("WARN", f"Error temporal ejecutando {trigger} en {ticker} @ {current_bid}¢: {sell_err}", user_id=self.user_id)
            return
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
        filled = int(float(raw_filled or 0))
        if filled <= 0:
            if trigger in ("SL", "TRAIL", "BE"):
                pos["_sl_retries"] = sl_retries + 1
            now_warn = time.time()
            last_warn = pos.get("_last_exit_warn_ts", 0.0)
            if now_warn - last_warn >= 10.0:
                pos["_last_exit_warn_ts"] = now_warn
                log_event("WARN", f"{trigger} no llenado (0/{contracts}) en {ticker} @ {current_bid}¢ (slip {eff_slip}¢), reintentando.", user_id=self.user_id)
            return
        pos.pop("_sl_retries", None)
        pos.pop("_last_exit_warn_ts", None)

        if filled >= contracts:
            del self.open_positions[ticker]
            delete_position(cfg["mode"], ticker, user_id=self.user_id)
        else:
            pos["contracts"] = contracts - filled
            save_position(
                cfg["mode"], ticker, side, entry, contracts - filled, user_id=self.user_id,
                tp_order_id=pos.get("tp_order_id", ""), tp_price=pos.get("tp_price", 0),
                trail_armed=bool(pos.get("trail_armed")), be_armed=bool(pos.get("be_armed")),
                is_external=bool(pos.get("external")),
            )

        exec_cents = _parse_fill_price_cents(order_obj.get("average_fill_price"), side, current_bid)
        real_diff = exec_cents - entry
        pnl_usd = round((real_diff * filled) / 100.0, 2)
        payout_usd = round((exec_cents * filled) / 100.0, 2)
        record_trade(
            mode=cfg["mode"], ticker=ticker, side=f"{side} ({trigger})", contracts=filled,
            price_cents=exec_cents, cost_usd=0.0, client_order_id=res.get("client_order_id", ""),
            reason=f"{ {'TP': 'TAKE PROFIT', 'TRAIL': 'TRAILING STOP', 'BE': 'BREAK-EVEN'}.get(trigger, 'STOP LOSS') } {real_diff:+d}¢ | Entrada {entry}¢ -> Salida {exec_cents}¢ | Cobro ${payout_usd:.2f} | PnL bruto {pnl_usd:+.2f} USD",
            pnl_usd=pnl_usd, user_id=self.user_id,
        )
        self._last_close_ts[ticker] = time.time()
        if trigger in ("TP", "TRAIL", "BE") or pnl_usd >= 0:
            self._consecutive_sl = 0
        else:
            self._consecutive_sl += 1
            if self._consecutive_sl >= 2:
                self._loss_streak_pause_until = time.time() + 600
                self._consecutive_sl = 0
                log_event("WARN", "Pausa automática de 10 min activada tras 2 Stop Loss seguidos.", user_id=self.user_id)
                send_system_push_alert("⏸️ Pausa automática (10 min)", "El bot acumuló 2 Stop Loss seguidos y pausó nuevas entradas por 10 minutos.", user_id=self.user_id)
        log_event("TRADE" if trigger in ("TP", "TRAIL", "BE") else "WARN", f"{trigger} {real_diff:+d}¢ en {ticker} ({filled}x {side.upper()} vendido @ {exec_cents}¢ | PnL {pnl_usd:+.2f} USD)", user_id=self.user_id)


class BotManager:
    def __init__(self):
        self._bots: dict[int, TradingBot] = {}

    def get_bot(self, user_id: int) -> TradingBot:
        uid = int(user_id)
        if uid not in self._bots:
            self._bots[uid] = TradingBot(uid)
        return self._bots[uid]

    def running_ids(self) -> set[int]:
        return {uid for uid, b in self._bots.items() if b.running}


bot_manager = BotManager()
