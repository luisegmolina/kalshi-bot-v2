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
        self.open_positions = {}  # ticker -> {"side": ..., "entry_cents": ..., "contracts": ...}

    def start(self):
        if self.running:
            return
        self.running = True
        log_event("INFO", "Bot INICIADO.")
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
            client = KalshiClient(cfg["api_key_id"], cfg["private_key_pem"], cfg["mode"])
            cancelled = await client.cancel_all_orders()
            self.open_positions.clear()
            log_event("WARN", f"KILL SWITCH ejecutado. Órdenes canceladas: {cancelled}")
        except Exception as e:
            log_event("ERROR", f"Error en Kill Switch: {e}")

    async def _run_loop(self):
        while self.running:
            cfg = get_config()
            interval = max(3, int(cfg.get("poll_interval_sec", 5)))
            try:
                await self._tick(cfg)
            except asyncio.CancelledError:
                break
            except Exception as e:
                log_event("ERROR", f"Error en ciclo: {e}")
            await asyncio.sleep(interval)

    async def _tick(self, cfg: dict):
        client = KalshiClient(cfg["api_key_id"], cfg["private_key_pem"], cfg["mode"])

        # 1. Consultar balance
        balance = await client.get_balance()
        self.last_balance = balance

        # 2. Buscar mercado abierto más cercano al cierre
        series = cfg["series_ticker"]
        markets = await client.get_open_markets(series)
        if not markets:
            self.last_market_info = f"Sin mercados abiertos para {series}."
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
            return

        candidates.sort(key=lambda x: x[0])
        minutes_left, market = candidates[0]
        ticker = market.get("ticker", "")

        yes_ask = _cents_from_market(market, "yes_ask", "yes_ask_dollars")
        no_ask = _cents_from_market(market, "no_ask", "no_ask_dollars")
        yes_bid = _cents_from_market(market, "yes_bid", "yes_bid_dollars")
        no_bid = _cents_from_market(market, "no_bid", "no_bid_dollars")

        # Si el bid viene vacío, intentar leerlo del Order Book real
        if yes_bid is None or no_bid is None:
            ob = await client.get_orderbook(ticker, depth=3)
            yes_levels = ob.get("yes") or []
            no_levels = ob.get("no") or []
            if yes_levels and yes_bid is None:
                yes_bid = int(yes_levels[-1][0])
            if no_levels and no_bid is None:
                no_bid = int(no_levels[-1][0])

        spread_txt = ""
        if yes_ask is not None and yes_bid is not None:
            spread_txt = f" | Spread: {max(0, yes_ask - yes_bid)}¢"

        self.last_market_info = (
            f"{ticker} | Falta: {minutes_left:.1f}m | "
            f"YES Ask: {yes_ask}¢ (Bid {yes_bid}¢) | NO Ask: {no_ask}¢ (Bid {no_bid}¢){spread_txt}"
        )

        # 3. Revisar TP / SL en posiciones abiertas
        await self._check_tp_sl(client, cfg, ticker, yes_bid, no_bid)

        # 4. Análisis técnico + Quant (+EV, ATR, Bollinger, VWAP, Volumen, Spread, Kelly)
        target_price = _extract_target_price(market)
        today_spend = get_today_spend(cfg["mode"])
        remaining_daily = max(0.0, float(cfg["max_daily_spend_usd"]) - today_spend)

        analysis = await analyze_market(
            series_ticker=series,
            cfg=cfg,
            target_price=target_price,
            minutes_left=minutes_left,
            yes_ask=yes_ask,
            no_ask=no_ask,
            yes_bid=yes_bid,
            no_bid=no_bid,
            balance_usd=balance,
            remaining_daily_usd=remaining_daily,
        )
        self.last_analysis = analysis

        decision = analysis.get("decision", "wait")
        if decision not in ("yes", "no"):
            return

        # 5. Validar ventana de tiempo
        min_m = float(cfg["min_minutes_left"])
        max_m = float(cfg["max_minutes_left"])
        if not (min_m <= minutes_left <= max_m):
            return

        # 6. Validar límite de trades por mercado
        mkt_trades = get_market_trade_count(cfg["mode"], ticker)
        if mkt_trades >= int(cfg["max_trades_per_market"]):
            return

        # 7. Validar precio de contrato y spread
        ask_price = yes_ask if decision == "yes" else no_ask
        bid_price = yes_bid if decision == "yes" else no_bid
        if ask_price is None:
            return

        if not (int(cfg["min_price_cents"]) <= ask_price <= int(cfg["max_price_cents"])):
            return

        max_spread = int(cfg.get("max_spread_cents", 6))
        if bid_price is not None and (ask_price - bid_price) > max_spread:
            return

        # 8. Tamaño de posición (Kelly Fraccionado o fijo)
        contracts = int(analysis.get("kelly_contracts") or cfg["contracts_per_trade"])
        if contracts < 1:
            return

        est_cost = (ask_price / 100.0) * contracts
        if today_spend + est_cost > float(cfg["max_daily_spend_usd"]):
            return

        # 9. Ejecutar orden límite IOC en Kalshi y verificar llenado real
        res = await client.place_limit_order(
            ticker=ticker,
            side=decision,
            count=contracts,
            price_cents=ask_price,
        )
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = (
            order_obj.get("fill_count")
            or order_obj.get("filled_count")
            or order_obj.get("taker_fill_count")
            or order_obj.get("fill_count_fp")
            or 0
        )
        try:
            filled = int(float(raw_filled))
        except Exception:
            filled = 0

        if filled <= 0 and order_obj.get("status") == "executed":
            filled = contracts

        if filled <= 0:
            log_event(
                "WARN",
                f"Orden IOC no llenada (0/{contracts}) en {ticker} @ {ask_price}¢ | Respuesta Kalshi: {str(order_obj)[:180]}",
            )
            return

        real_cost = (ask_price / 100.0) * filled
        record_trade(
            mode=cfg["mode"],
            ticker=ticker,
            side=decision,
            contracts=filled,
            price_cents=ask_price,
            cost_usd=real_cost,
            client_order_id=res.get("client_order_id", ""),
            reason=analysis.get("reason", ""),
        )
        self.open_positions[ticker] = {
            "side": decision,
            "entry_cents": ask_price,
            "contracts": filled,
        }
        log_event(
            "TRADE",
            f"[{cfg['mode'].upper()}] COMPRA REAL {filled}x {decision.upper()} en {ticker} @ {ask_price}¢ "
            f"(${real_cost:.2f}) | {analysis.get('reason', '')}",
        )

    async def _check_tp_sl(self, client: KalshiClient, cfg: dict, ticker: str, yes_bid: int, no_bid: int):
        pos = self.open_positions.get(ticker)
        if not pos:
            return
        tp = int(cfg.get("tp_cents", 0))
        sl = int(cfg.get("sl_cents", 0))
        if tp <= 0 and sl <= 0:
            return

        side = pos["side"]
        entry = pos["entry_cents"]
        contracts = pos["contracts"]
        current_bid = yes_bid if side == "yes" else no_bid
        if current_bid is None:
            return

        diff = current_bid - entry
        trigger = None
        if tp > 0 and diff >= tp:
            trigger = "TP"
        elif sl > 0 and diff <= -sl:
            trigger = "SL"

        if not trigger:
            return

        res = await client.sell_position(ticker, side, contracts, current_bid)
        raw_resp = res.get("response") or {}
        order_obj = raw_resp.get("order") or raw_resp
        raw_filled = (
            order_obj.get("fill_count")
            or order_obj.get("filled_count")
            or order_obj.get("taker_fill_count")
            or order_obj.get("fill_count_fp")
            or 0
        )
        try:
            filled = int(float(raw_filled))
        except Exception:
            filled = 0

        if filled <= 0 and order_obj.get("status") == "executed":
            filled = contracts

        if filled <= 0:
            log_event("WARN", f"{trigger} no llenado (0/{contracts}) en {ticker} @ {current_bid}¢, reintentando en próximo ciclo.")
            return

        if filled >= contracts:
            del self.open_positions[ticker]
        else:
            pos["contracts"] = contracts - filled

        if trigger == "TP":
            log_event("TRADE", f"TAKE PROFIT +{diff}¢ en {ticker} ({filled}x {side.upper()} vendido @ {current_bid}¢)")
        else:
            log_event("WARN", f"STOP LOSS {diff}¢ en {ticker} ({filled}x {side.upper()} vendido @ {current_bid}¢)")


bot = TradingBot()
