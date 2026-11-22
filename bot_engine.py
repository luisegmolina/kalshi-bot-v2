import os
from zoneinfo import ZoneInfo
import time
import asyncio
import re
from datetime import datetime, timezone
from kalshi_client import KalshiClient
from market_analyzer import analyze_market
from database import (
    get_config,
    log_event,
    record_trade,
    get_today_spend,
    get_market_trade_count,
    get_today_realized_pnl,
    has_settlement_recorded,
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
    """Extrae el precio objetivo (strike / floor_strike) del mercado de Kalshi."""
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
    """Devuelve True/False solo si el contrato YES es inequívocamente above/below."""
    strike_type = str(market.get("strike_type") or "").strip().lower()
    if strike_type in {"greater", "greater_than", "greater_or_equal", "above", "over"}:
        return True
    if strike_type in {"less", "less_than", "below", "under"}:
        return False
    text = " ".join(str(market.get(k) or "") for k in
                    ("title", "subtitle", "yes_sub_title")).lower()
    if re.search(r"\b(below|under|less than|lower than|at or below)\b", text):
        return False
    if re.search(r"\b(above|over|greater than|higher than|at least|at or above|price up|up in)\b", text) or (market.get("floor_strike") is not None and market.get("cap_strike") is None):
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


class TradingBot:
    def __init__(self):
        self.running = False
        self._task = None
        self.last_balance = None
        self.last_market_info = "Esperando inicio del bot..."
        self.last_analysis = None
        self.open_positions = {}
        self._last_close_ts = {}
        self._last_settlement_sync = 0.0
        self._last_arb_alert = {}
        self._last_pos_sync = {}
        self._client = None
        self.last_market_data = {}
        self._client_sig = None  # ticker -> {"side": ..., "entry_cents": ..., "contracts": ...}

    def _get_client(self, cfg: dict):
        sig = (cfg.get("api_key_id"), cfg.get("private_key_pem"), cfg.get("mode"))
        if self._client is None or self._client_sig != sig:
            self._client = KalshiClient(cfg["api_key_id"], cfg["private_key_pem"], cfg["mode"])
            self._client_sig = sig
        return self._client

    def start(self):
        if self.running:
            return
        cfg = get_config()
        self.open_positions = get_open_positions(cfg["mode"])
        self.running = True
        log_event("INFO", f"Bot INICIADO. Posiciones recuperadas: {len(self.open_positions)}.")
        loop = asyncio.get_event_loop()
        self._task = loop.create_task(self._run_loop())

    def stop(self):
        if not self.running:
            return
        self.running = False
        if self._task and not self._task.done():
            self._task.cancel()
        log_event("WARN", "Bot DETENIDO manualmente.")

    async def kill_switch(self):
        self.stop()
        cfg = get_config()
        try:
            client = self._get_client(cfg)
            cancelled = await client.cancel_all_orders()
            # Cancelar órdenes resting NO cierra posiciones ya ejecutadas.
            log_event("WARN", f"KILL SWITCH: órdenes resting canceladas={cancelled}. Las posiciones abiertas NO se liquidaron.")
        except Exception as e:
            log_event("ERROR", f"Error en Kill Switch: {e}")

    async def manual_buy(self, side: str, contracts: int = None) -> dict:
        """Ejecuta una compra manual desde el Módulo Copiloto del panel web."""
        side = str(side or "").strip().lower()
        if side not in ("yes", "no"):
            return {"ok": False, "error": "Lado inválido (usa yes o no)."}
        cfg = get_config()
        if cfg.get("mode") == "live" and os.getenv("ALLOW_LIVE_TRADING") != "1":
            return {"ok": False, "error": "Modo LIVE bloqueado (falta ALLOW_LIVE_TRADING=1)."}

        md = getattr(self, "last_market_data", None) or {}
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

        # Leer orderbook fresco
        ob = await client.get_orderbook(ticker, depth=3)
        yes_levels = ob.get("yes") or []
        no_levels = ob.get("no") or []
        ask_price = None
        if side == "yes" and no_levels:
            ask_price = 100 - int(round(float(no_levels[-1][0])))
        elif side == "no" and yes_levels:
            ask_price = 100 - int(round(float(yes_levels[-1][0])))
        if ask_price is None:
            ask_price = md.get("yes_ask") if side == "yes" else md.get("no_ask")
        if ask_price is None or not (1 <= int(ask_price) <= 99):
            return {"ok": False, "error": f"Sin liquidez disponible para {side.upper()} en {ticker}."}

        qty = max(1, int(contracts or cfg.get("contracts_per_trade", 2)))
        res = await client.place_limit_order(ticker=ticker, side=side, count=qty, price_cents=int(ask_price))
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
        filled = int(float(raw_filled or 0))
        if filled <= 0:
            return {"ok": False, "error": f"Orden no llenada en {ticker} @ {ask_price}¢ (el precio se movió)."}

        avg_raw = order_obj.get("average_fill_price")
        try:
            avg_book = int(round(float(avg_raw) * 100)) if avg_raw is not None else None
        except Exception:
            avg_book = None
        avg_cents = (100 - avg_book) if (side == "no" and avg_book is not None) else (avg_book or int(ask_price))
        avg_cents = max(1, min(99, avg_cents))
        real_cost = round((avg_cents / 100.0) * filled, 2)

        record_trade(
            mode=cfg["mode"],
            ticker=ticker,
            side=side,
            contracts=filled,
            price_cents=avg_cents,
            cost_usd=real_cost,
            client_order_id=res.get("client_order_id", ""),
            reason=f"COMPRA MANUAL COPILOTO -> {side.upper()} @ {avg_cents}¢",
        )
        prev = self.open_positions.get(ticker)
        total_ct = filled
        if prev and prev.get("side") == side:
            total_ct = int(prev["contracts"]) + filled
            avg_cents = int(round((int(prev["entry_cents"]) * int(prev["contracts"]) + avg_cents * filled) / total_ct))
        self.open_positions[ticker] = {"side": side, "entry_cents": avg_cents, "contracts": total_ct}
        save_position(cfg["mode"], ticker, side, avg_cents, total_ct)
        log_event("TRADE", f"[{cfg['mode'].upper()}] COMPRA MANUAL {filled}x {side.upper()} en {ticker} @ {avg_cents}¢ (${real_cost:.2f})")
        return {"ok": True, "ticker": ticker, "side": side, "filled": filled, "price_cents": avg_cents, "cost_usd": real_cost}

    async def flatten_position(self, ticker: str) -> dict:
        """Cierra manualmente una posición abierta desde el panel web."""
        cfg = get_config()
        pos = self.open_positions.get(ticker)
        if not pos:
            return {"ok": False, "error": "La posición ya no está abierta."}
        client = self._get_client(cfg)
        side = pos["side"]
        entry = int(pos["entry_cents"])
        contracts = int(pos["contracts"])

        if pos.get("tp_order_id"):
            await client.cancel_order(pos.pop("tp_order_id"))

        # Consultar mejor bid actual en el orderbook
        ob = await client.get_orderbook(ticker, depth=3)
        levels = (ob.get("yes") if side == "yes" else ob.get("no")) or []
        bid_cents = int(round(float(levels[-1][0]))) if levels else 1
        bid_cents = max(1, min(99, int(bid_cents or 1)))

        res = await client.sell_position(ticker, side, contracts, bid_cents)
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = next((order_obj.get(k) for k in ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count") if order_obj.get(k) not in (None, "")), 0)
        filled = int(float(raw_filled or 0))
        if filled <= 0:
            return {"ok": False, "error": f"No hubo liquidez al bid {bid_cents}¢ para cerrar {ticker}."}

        diff = bid_cents - entry
        pnl_usd = round((diff * filled) / 100.0, 2)
        payout_usd = round((bid_cents * filled) / 100.0, 2)
        if filled >= contracts:
            del self.open_positions[ticker]
            delete_position(cfg["mode"], ticker)
        else:
            pos["contracts"] = contracts - filled
            save_position(cfg["mode"], ticker, side, entry, contracts - filled)
        self._last_close_ts[ticker] = time.time()

        record_trade(
            mode=cfg["mode"],
            ticker=ticker,
            side=f"{side} (CLOSE)",
            contracts=filled,
            price_cents=bid_cents,
            cost_usd=0.0,
            client_order_id=res.get("client_order_id", ""),
            reason=f"CIERRE MANUAL PANEL {diff:+d}¢ | Entrada {entry}¢ -> Salida {bid_cents}¢ | Cobro ${payout_usd:.2f} | PnL {pnl_usd:+.2f} USD",
            pnl_usd=pnl_usd,
        )
        log_event("TRADE", f"CIERRE MANUAL en {ticker}: {filled}x {side.upper()} @ {bid_cents}¢ | PnL {pnl_usd:+.2f} USD")
        return {"ok": True, "filled": filled, "price_cents": bid_cents, "pnl_usd": pnl_usd}

    async def _sync_settlements(self, client: KalshiClient, cfg: dict):
        """Registra en SQLite las liquidaciones automáticas de bloques expirados."""
        now_ts = time.time()
        if now_ts - self._last_settlement_sync < 60:
            return
        self._last_settlement_sync = now_ts
        series = (cfg.get("series_ticker") or "KXBTC15M").upper()
        settlements = await client.get_settlements(limit=25)
        for st in settlements:
            tk = st.get("ticker") or ""
            if not tk.startswith(series) or has_settlement_recorded(cfg["mode"], tk):
                continue
            yes_cnt = int(float(st.get("yes_count") or 0))
            no_cnt = int(float(st.get("no_count") or 0))
            if yes_cnt <= 0 and no_cnt <= 0:
                continue
            side = "yes" if yes_cnt >= no_cnt else "no"
            cnt = yes_cnt if side == "yes" else no_cnt
            revenue_cents = float(st.get("revenue") or 0.0)
            cost_cents = float(st.get("yes_total_cost") if side == "yes" else st.get("no_total_cost") or 0.0)
            fee_usd = float(st.get("fee_cost") or 0.0)
            pnl_usd = round(((revenue_cents - cost_cents) / 100.0) - fee_usd, 2)
            won = revenue_cents > 0
            tag = "SETTLE WIN" if won else "SETTLE LOSS"
            record_trade(
                mode=cfg["mode"],
                ticker=tk,
                side=f"{side} ({tag})",
                contracts=cnt,
                price_cents=(100 if won else 0),
                cost_usd=0.0,
                reason=f"LIQUIDACIÓN KALSHI ({'GANADA' if won else 'PERDIDA'}) | Cobro ${revenue_cents/100:.2f} | Costo ${cost_cents/100:.2f} | PnL neto {pnl_usd:+.2f} USD",
                pnl_usd=pnl_usd,
            )
            log_event("TRADE", f"{tag} en {tk}: {cnt}x {side.upper()} | PnL neto {pnl_usd:+.2f} USD")

    async def _run_loop(self):
        errors = 0
        while self.running:
            cfg = get_config()
            interval = max(3, int(cfg.get("poll_interval_sec", 5)))
            try:
                await self._tick(cfg)
                errors = 0
            except asyncio.CancelledError:
                break
            except Exception as e:
                err_str = str(e)
                errors += 1
                log_event("ERROR", f"Error en ciclo ({errors}/5): {err_str}")
                if errors >= 5:
                    log_event("ERROR", "Auto-parada: 5 errores seguidos. Bot DETENIDO.")
                    self.running = False
                    break
                if "429" in err_str or "too_many_requests" in err_str.lower():
                    log_event("WARN", "Rate limit Kalshi (429): pausando 15s para enfriar peticiones.")
                    await asyncio.sleep(15)
                    continue
            await asyncio.sleep(interval)

    async def _manage_saved_positions(self, client: KalshiClient, cfg: dict,
                                     current_ticker: str = None,
                                     current_yes_bid=None, current_no_bid=None):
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
                        delete_position(cfg["mode"], position_ticker)
                        log_event("INFO", f"Posición expirada/cerrada limpiada: {position_ticker}")
                        continue
                except Exception:
                    pass
                try:
                    market = await client.get_market(position_ticker)
                    yes_bid = _cents_from_market(market, "yes_bid", "yes_bid_dollars")
                    no_bid = _cents_from_market(market, "no_bid", "no_bid_dollars")
                    if yes_bid is None or no_bid is None:
                        book = await client.get_orderbook(position_ticker, depth=3)
                        yes_levels, no_levels = book.get("yes") or [], book.get("no") or []
                        if yes_bid is None and yes_levels:
                            yes_bid = int(round(float(yes_levels[-1][0])))
                        if no_bid is None and no_levels:
                            no_bid = int(round(float(no_levels[-1][0])))
                except Exception as exc:
                    log_event("WARN", f"No se pudieron actualizar cotizaciones de posición {position_ticker}: {exc}")
                    continue
            await self._check_tp_sl(client, cfg, position_ticker, yes_bid, no_bid)

    async def _tick(self, cfg: dict):
        client = self._get_client(cfg)

        # 1. Consultar balance
        balance = await client.get_balance()
        self.last_balance = balance

        # 2. Buscar mercado abierto más cercano al cierre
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
                mins_left = (close_dt - now).total_seconds() / 60.0
                candidates.append((mins_left, m))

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

        # Leer SIEMPRE el Order Book en tiempo real para evitar precios cacheados de /markets
        try:
            ob = await client.get_orderbook(ticker, depth=3)
            yes_levels = ob.get("yes") or []
            no_levels = ob.get("no") or []
            if yes_levels:
                yes_bid = int(round(float(yes_levels[-1][0])))
                no_ask = 100 - yes_bid
            if no_levels:
                no_bid = int(round(float(no_levels[-1][0])))
                yes_ask = 100 - no_bid
        except Exception:
            pass

        # Mantener coherencia de cotizaciones complementarias incluso cuando
        # el endpoint de mercados solo devuelve uno de los cuatro precios.
        if no_bid is not None and yes_ask is None:
            yes_ask = 100 - no_bid
        if yes_bid is not None and no_ask is None:
            no_ask = 100 - yes_bid

        spread_txt = ""
        if yes_ask is not None and yes_bid is not None:
            spread_txt = f" | Spread: {max(0, yes_ask - yes_bid)}¢"

        self.last_market_info = (
            f"{ticker} | Falta: {minutes_left:.1f}m | "
            f"YES Ask: {yes_ask}¢ (Bid {yes_bid}¢) | NO Ask: {no_ask}¢ (Bid {no_bid}¢){spread_txt}"
        )
        self.last_market_data = {
            "ticker": ticker,
            "minutes_left": round(minutes_left, 2),
            "yes_ask": yes_ask,
            "no_ask": no_ask,
            "yes_bid": yes_bid,
            "no_bid": no_bid,
        }

        # 3. Revisar TP / SL en todas las posiciones abiertas y persistidas.
        await self._manage_saved_positions(client, cfg, ticker, yes_bid, no_bid)
        await self._sync_settlements(client, cfg)

        # 4. Análisis técnico + Quant (+EV, ATR, Bollinger, VWAP, Volumen, Spread, Kelly)
        target_price = _extract_target_price(market)
        today_spend = get_today_spend(cfg["mode"])
        remaining_daily = max(0.0, float(cfg["max_daily_spend_usd"]) - today_spend)

        analysis = await analyze_market(
            series_ticker=series,
            cfg=cfg,
            target_price=target_price,
            yes_is_above=_market_yes_is_above(market),
            minutes_left=minutes_left,
            yes_ask=yes_ask,
            no_ask=no_ask,
            yes_bid=yes_bid,
            no_bid=no_bid,
            balance_usd=balance,
            remaining_daily_usd=remaining_daily,
        )
        self.last_analysis = analysis
        if cfg.get("strategy_mode") == "copilot_manual":
            return

        decision = analysis.get("decision", "wait")
        if decision not in ("yes", "no"):
            return

        # 5. Validar ventana de tiempo
        min_m = float(cfg["min_minutes_left"])
        max_m = float(cfg["max_minutes_left"])
        if not (min_m <= minutes_left <= max_m):
            return

        # 6. No abrir otra compra mientras haya una posición abierta en este ticker
        if ticker in self.open_positions:
            return

        # 6a. Filtro de horario de operación (hora local)
        h_start = int(cfg.get("trade_start_hour", 0))
        h_end = int(cfg.get("trade_end_hour", 23))
        tz_name = (os.getenv("BOT_TIMEZONE") or "America/Chicago").strip()
        try:
            now_local = datetime.now(ZoneInfo(tz_name))
        except Exception:
            now_local = datetime.now()
        cur_hour = now_local.hour
        in_schedule = (h_start <= cur_hour <= h_end) if h_start <= h_end else (cur_hour >= h_start or cur_hour <= h_end)
        if not in_schedule:
            local_hm = now_local.strftime("%H:%M")
            badge = f" | ⏰ PAUSADO POR HORARIO ({h_start:02d}-{h_end:02d}h · local {local_hm})"
            if "PAUSADO POR HORARIO" not in (self.last_market_info or ""):
                self.last_market_info = (self.last_market_info or "") + badge
            now_ts = time.time()
            if now_ts - getattr(self, "_last_schedule_log", 0.0) >= 900:
                self._last_schedule_log = now_ts
                log_event("INFO", f"Bot pausado por horario ({h_start:02d}:00-{h_end:02d}:59, hora local {local_hm}). TP/SL siguen activos.")
            return

        # 6b. Cooldown obligatorio tras cierre en el mismo ticker
        cooldown_s = max(0, int(cfg.get("reentry_cooldown_sec", 60)))
        if cooldown_s > 0 and (time.time() - self._last_close_ts.get(ticker, 0)) < cooldown_s:
            return

        # 6c. Límite de pérdida neta diaria (Max Daily Loss)
        max_loss = float(cfg.get("max_daily_loss_usd", 20.0))
        if max_loss > 0:
            today_pnl = get_today_realized_pnl(cfg["mode"])
            if today_pnl <= -abs(max_loss):
                badge = f" | 🛑 LÍMITE PÉRDIDA DIARIA (${today_pnl:.2f} / -${abs(max_loss):.2f})"
                if "LÍMITE PÉRDIDA DIARIA" not in (self.last_market_info or ""):
                    self.last_market_info = (self.last_market_info or "") + badge
                now_ts = time.time()
                today_day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
                if getattr(self, "_last_maxloss_push_day", "") != today_day:
                    self._last_maxloss_push_day = today_day
                    send_system_push_alert(
                        "🛑 LÍMITE DE PÉRDIDA DIARIA",
                        f"Modo: {str(cfg['mode']).upper()}\nPnL hoy: ${today_pnl:.2f} USD (tope -${abs(max_loss):.2f})\nCompras pausadas automáticamente. TP/SL siguen activos.",
                    )
                if now_ts - getattr(self, "_last_maxloss_log", 0.0) >= 900:
                    self._last_maxloss_log = now_ts
                    log_event("WARN", f"Compras pausadas por Límite de Pérdida Diaria (PnL hoy ${today_pnl:.2f} <= -${abs(max_loss):.2f}). TP/SL siguen activos.")
                return

        mkt_trades = get_market_trade_count(cfg["mode"], ticker)
        if mkt_trades >= int(cfg["max_trades_per_market"]):
            return

        # 7. Validar precio de contrato y spread
        ask_price = yes_ask if decision == "yes" else no_ask
        bid_price = yes_bid if decision == "yes" else no_bid
        if ask_price is None or not (1 <= ask_price <= 99):
            return
        if bid_price is None or not (1 <= bid_price <= 99):
            return

        if not (int(cfg["min_price_cents"]) <= ask_price <= int(cfg["max_price_cents"])):
            return

        max_spread = int(cfg.get("max_spread_cents", 6))
        if bid_price is not None and (ask_price < bid_price or (ask_price - bid_price) > max_spread):
            return

        # 8. Tamaño de posición (Kelly Fraccionado o fijo)
        if bool(int(cfg.get("use_kelly", 1))):
            contracts = int(analysis.get("kelly_contracts", 0))
        else:
            contracts = int(cfg["contracts_per_trade"])
        if contracts < 1:
            return

        est_cost = (ask_price / 100.0) * contracts
        if today_spend + est_cost > float(cfg["max_daily_spend_usd"]):
            return

        # 9. Ejecutar orden límite IOC en Kalshi y verificar llenado real
        use_maker_entry = bool(int(cfg.get("maker_entry", 0)))
        maker_timeout = max(4, min(30, int(cfg.get("maker_timeout_sec", 12))))
        if use_maker_entry and bid_price is not None and (ask_price - bid_price) >= 2:
            maker_px = min(ask_price - 1, bid_price + 1)
            m_res = await client.place_resting_buy_order(ticker, decision, contracts, maker_px)
            m_oid = m_res.get("order_id")
            filled_m = 0
            if m_oid:
                log_event("INFO", f"Entrada MAKER colocada: {contracts}x {decision.upper()} en {ticker} @ {maker_px}¢ (esperando {maker_timeout}s)")
                deadline = time.time() + maker_timeout
                while time.time() < deadline:
                    await asyncio.sleep(2)
                    od = await client.get_order(m_oid)
                    rf = next((od.get(k) for k in ("fill_count_fp", "fill_count", "filled_count") if od.get(k) not in (None, "")), 0)
                    filled_m = int(float(rf or 0))
                    if filled_m >= contracts or str(od.get("status") or "").lower() in ("executed", "canceled"):
                        break
                if filled_m < contracts:
                    await client.cancel_order(m_oid)
            res = {"client_order_id": m_res.get("client_order_id", ""), "response": {"order": {"fill_count": filled_m, "price": f"{(maker_px if decision=='yes' else 100-maker_px)/100:.4f}"}}, "fill_count": filled_m, "fill_price_cents": maker_px}
        else:
            res = await client.place_limit_order(
                ticker=ticker,
                side=decision,
                count=contracts,
                price_cents=ask_price,
            )
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = next((order_obj.get(k) for k in
                           ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count")
                           if order_obj.get(k) not in (None, "")), 0)
        try:
            filled = int(float(raw_filled))
        except Exception:
            filled = 0


        if filled <= 0:
            log_event(
                "WARN",
                f"Orden IOC no llenada (0/{contracts}) en {ticker} @ {ask_price}¢ | Respuesta Kalshi: {str(order_obj)[:180]}",
            )
            return

        # Kalshi V2 puede informar el precio medio en dólares; usarlo cuando
        # esté presente para no registrar el coste como si todos los fills fueran al límite.
        avg_raw = order_obj.get("average_fill_price")
        try:
            avg_book_price = int(round(float(avg_raw) * 100)) if avg_raw is not None else None
        except (TypeError, ValueError):
            avg_book_price = None
        # El endpoint V2 expresa los precios desde el libro YES: una compra NO
        # se ejecuta como ask YES al precio complementario.
        avg_price_cents = (100 - avg_book_price) if (decision == "no" and avg_book_price is not None) else (avg_book_price or ask_price)
        avg_price_cents = max(1, min(99, avg_price_cents))
        real_cost = (avg_price_cents / 100.0) * filled
        new_fill_count = filled
        record_trade(
            mode=cfg["mode"],
            ticker=ticker,
            side=decision,
            contracts=filled,
            price_cents=avg_price_cents,
            cost_usd=real_cost,
            client_order_id=res.get("client_order_id", ""),
            reason=analysis.get("reason", ""),
        )
        previous = self.open_positions.get(ticker)
        if previous and previous.get("side") == decision:
            total_contracts = int(previous["contracts"]) + filled
            avg_price_cents = int(round((int(previous["entry_cents"]) * int(previous["contracts"]) +
                                         avg_price_cents * filled) / total_contracts))
            filled = total_contracts
        self.open_positions[ticker] = {
            "side": decision,
            "entry_cents": avg_price_cents,
            "contracts": filled,
        }
        save_position(cfg["mode"], ticker, decision, avg_price_cents, filled)
        tp_cfg = int(cfg.get("tp_cents", 0))
        if tp_cfg > 0:
            prev_tp_oid = previous.get("tp_order_id") if previous else None
            if prev_tp_oid:
                await client.cancel_order(prev_tp_oid)
            tp_target = min(99, avg_price_cents + tp_cfg)
            try:
                tp_res = await client.place_resting_sell_order(ticker, decision, filled, tp_target)
                tp_oid = tp_res.get("order_id")
                if tp_oid:
                    self.open_positions[ticker]["tp_order_id"] = tp_oid
                    self.open_positions[ticker]["tp_price"] = tp_target
                    log_event("INFO", f"TP Maker colocado en libro: {filled}x {decision.upper()} en {ticker} @ {tp_target}¢")
            except Exception as tp_err:
                log_event("WARN", f"No se pudo colocar TP Maker en {ticker}: {tp_err}")
        log_event(
            "TRADE",
            f"[{cfg['mode'].upper()}] COMPRA REAL {new_fill_count}x {decision.upper()} en {ticker} @ {avg_price_cents}¢ "
            f"(${real_cost:.2f}) | {analysis.get('reason', '')}",
        )

    async def _final_minute_shield(self, client: KalshiClient, ticker: str, side: str, trigger: str) -> bool:
        """Retorna True si debe BLOQUEAR la salida (SL o TP) en los últimos 60s."""
        import math

        meta_cache = getattr(self, "_final_min_meta", None)
        if meta_cache is None:
            meta_cache = {}
            self._final_min_meta = meta_cache

        samples_cache = getattr(self, "_final_min_samples", None)
        if samples_cache is None:
            samples_cache = {}
            self._final_min_samples = samples_cache

        # Cachear close_dt y target_price una sola vez por ticker
        meta = meta_cache.get(ticker)
        if meta is None:
            try:
                pm = await client.get_market(ticker)
                mobj = (pm or {}).get("market") or pm or {}
                close_dt = _parse_iso(mobj.get("close_time") or mobj.get("expiration_time"))
                target = mobj.get("floor_strike") or mobj.get("cap_strike")
                if target is None:
                    la = getattr(self, "last_analysis", None) or {}
                    target = la.get("target_price")
                meta = {"close_dt": close_dt, "target": float(target) if target is not None else None}
                meta_cache[ticker] = meta
            except Exception:
                return False

        close_dt = meta.get("close_dt")
        target = meta.get("target")
        if not close_dt or target is None:
            return False

        secs_left = (close_dt - datetime.now(timezone.utc)).total_seconds()
        if secs_left <= 0 or secs_left > 60.0:
            return False

        la = getattr(self, "last_analysis", None) or {}
        spot = la.get("price") or la.get("btc_price") or la.get("spot_price")
        if spot is None:
            return False
        spot = float(spot)
        atr_pct = float(la.get("atr_pct") or 0.10)

        # Registrar muestra del último minuto
        pts = samples_cache.setdefault(ticker, [])
        pts.append(spot)
        if len(pts) > 60:
            pts.pop(0)
        avg_60s = sum(pts) / len(pts)

        elapsed_s = max(1.0, 60.0 - secs_left)
        rem_s = max(1.0, secs_left)
        breakeven = (60.0 * target - elapsed_s * avg_60s) / rem_s

        # Volatilidad esperada en los segundos restantes (mínimo 0.08% por minuto)
        atr_usd = max(spot * (atr_pct / 100.0), spot * 0.0008)
        sigma_rem = atr_usd * math.sqrt(rem_s / 60.0)

        is_yes = (side == "yes")
        winning_avg = (avg_60s >= target) if is_yes else (avg_60s < target)
        margin = (spot - breakeven) if is_yes else (breakeven - spot)

        if not winning_avg or margin <= 0:
            return False

        if trigger == "SL" and margin >= 1.5 * sigma_rem:
            log_event(
                "INFO",
                f"🛡️ Escudo 60s bloqueó SL en {ticker} ({secs_left:.0f}s rest) | Avg ${avg_60s:.2f} vs Target ${target:.2f} | Breakeven ${breakeven:.2f}"
            )
            return True

        if trigger == "TP" and secs_left <= 45.0 and margin >= 2.0 * sigma_rem:
            log_event(
                "INFO",
                f"🛡️ Escudo 60s retuvo TP en {ticker} ({secs_left:.0f}s rest) para cobrar $1.00 | Avg ${avg_60s:.2f} vs Target ${target:.2f} | Breakeven ${breakeven:.2f}"
            )
            return True

        return False

    async def _check_tp_sl(self, client: KalshiClient, cfg: dict, ticker: str, yes_bid: int, no_bid: int):
        pos = self.open_positions.get(ticker)
        if not pos:
            return
        tp = int(cfg.get("tp_cents", 0))
        sl = int(cfg.get("sl_cents", 0))
        if tp <= 0 and sl <= 0:
            return

        # Verificar cada 15s si la posición fue cerrada manualmente en Kalshi
        now_ts = time.time()
        if now_ts - self._last_pos_sync.get(ticker, 0) >= 15:
            self._last_pos_sync[ticker] = now_ts
            real_qty = await client.get_position_count(ticker)
            if real_qty == 0:
                if pos.get("tp_order_id"):
                    await client.cancel_order(pos.pop("tp_order_id"))
                del self.open_positions[ticker]
                delete_position(cfg["mode"], ticker)
                self._last_close_ts[ticker] = time.time()
                log_event("INFO", f"Posición {ticker} ya no existe en Kalshi (cerrada manualmente): removida del panel.")
                return

        side = pos["side"]
        entry = pos["entry_cents"]
        contracts = pos["contracts"]

        # Revisar si la orden TP Maker en el libro ya se llenó
        tp_oid = pos.get("tp_order_id")
        if tp_oid:
            try:
                ord_data = await client.get_order(tp_oid)
                raw_f = next((ord_data.get(k) for k in ("fill_count_fp", "fill_count", "filled_count") if ord_data.get(k) not in (None, "")), 0)
                filled_m = int(float(raw_f))
                status_m = str(ord_data.get("status") or "").lower()
                if filled_m > 0 and (filled_m >= contracts or status_m in ("executed", "canceled")):
                    tp_exec = int(pos.get("tp_price") or (entry + tp))
                    diff_m = tp_exec - entry
                    pnl_m = (diff_m * filled_m) / 100.0
                    payout_m = (tp_exec * filled_m) / 100.0
                    if filled_m >= contracts:
                        del self.open_positions[ticker]
                        delete_position(cfg["mode"], ticker)
                    else:
                        pos["contracts"] = contracts - filled_m
                        pos.pop("tp_order_id", None)
                        save_position(cfg["mode"], ticker, side, entry, contracts - filled_m)
                    record_trade(
                        mode=cfg["mode"],
                        ticker=ticker,
                        side=f"{side} (TP)",
                        contracts=filled_m,
                        price_cents=tp_exec,
                        cost_usd=0.0,
                        client_order_id=tp_oid,
                        reason=f"TAKE PROFIT MAKER {diff_m:+d}¢ | Entrada {entry}¢ -> Salida {tp_exec}¢ | Cobro ${payout_m:.2f} | PnL bruto {pnl_m:+.2f} USD",
                        pnl_usd=pnl_m,
                    )
                    self._last_close_ts[ticker] = time.time()
                    log_event("TRADE", f"TAKE PROFIT MAKER {diff_m:+d}¢ en {ticker} ({filled_m}x {side.upper()} vendido @ {tp_exec}¢ | PnL {pnl_m:+.2f} USD)")
                    return
            except Exception:
                pass
        current_bid = yes_bid if side == "yes" else no_bid
        if current_bid is None or int(current_bid) <= 0:
            return

        diff = current_bid - entry
        trigger = None
        if tp > 0 and diff >= tp:
            trigger = "TP"
        elif sl > 0 and diff <= -sl:
            trigger = "SL"

        if not trigger:
            return
        if trigger == "SL" and int(current_bid) <= 2:
            return

        if await self._final_minute_shield(client, ticker, side, trigger):
            return

        if pos.get("tp_order_id"):
            await client.cancel_order(pos.pop("tp_order_id"))
        res = await client.sell_position(ticker, side, contracts, current_bid, slippage_cents=(2 if trigger == "SL" else 0))
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = next((order_obj.get(k) for k in
                           ("fill_count_fp", "fill_count", "filled_count", "taker_fill_count")
                           if order_obj.get(k) not in (None, "")), 0)
        try:
            filled = int(float(raw_filled))
        except Exception:
            filled = 0


        if filled <= 0:
            log_event("WARN", f"{trigger} no llenado (0/{contracts}) en {ticker} @ {current_bid}¢, reintentando en próximo ciclo.")
            return

        if filled >= contracts:
            del self.open_positions[ticker]
            delete_position(cfg["mode"], ticker)
        else:
            pos["contracts"] = contracts - filled
            save_position(cfg["mode"], ticker, side, entry, contracts - filled)

        pnl_usd = (diff * filled) / 100.0
        payout_usd = (current_bid * filled) / 100.0
        audit_reason = (
            f"{'TAKE PROFIT' if trigger == 'TP' else 'STOP LOSS'} {diff:+d}¢ | "
            f"Entrada {entry}¢ -> Salida {current_bid}¢ | Cobro ${payout_usd:.2f} | PnL bruto {pnl_usd:+.2f} USD"
        )
        record_trade(
            mode=cfg["mode"],
            ticker=ticker,
            side=f"{side} ({trigger})",
            contracts=filled,
            price_cents=current_bid,
            cost_usd=0.0,
            client_order_id=res.get("client_order_id", ""),
            reason=audit_reason,
        )
        if trigger == "TP":
            self._last_close_ts[ticker] = time.time()
            log_event("TRADE", f"TAKE PROFIT +{diff}¢ en {ticker} ({filled}x {side.upper()} vendido @ {current_bid}¢ | PnL {pnl_usd:+.2f} USD)")
        else:
            self._last_close_ts[ticker] = time.time()
            log_event("WARN", f"STOP LOSS {diff}¢ en {ticker} ({filled}x {side.upper()} vendido @ {current_bid}¢ | PnL {pnl_usd:+.2f} USD)")


bot = TradingBot()
