import asyncio
from datetime import datetime, timezone
from database import get_config, add_log, record_trade, get_today_spend, count_trades_for_ticker
from kalshi_client import KalshiClient
from market_analyzer import analyze_market


class TradingBot:
    def __init__(self):
        self.running = False
        self.task = None
        self.last_balance = None
        self.last_market_info = "Sin escanear"
        self.last_analysis = None
        self.open_position = None  # {"ticker", "side", "entry_price", "contracts"}

    def start(self):
        if self.running:
            return
        self.running = True
        self.task = asyncio.create_task(self._loop())
        add_log("INFO", "Bot INICIADO.")

    def stop(self):
        self.running = False
        if self.task:
            self.task.cancel()
            self.task = None
        add_log("WARN", "Bot DETENIDO manualmente.")

    async def kill_switch(self):
        self.stop()
        self.open_position = None
        cfg = get_config()
        try:
            client = KalshiClient(cfg["api_key_id"], cfg["private_key_pem"], cfg["mode"])
            cancelled = await client.cancel_all_orders()
            add_log("WARN", f"KILL SWITCH activado: {cancelled} órdenes abiertas canceladas.")
            return cancelled
        except Exception as e:
            add_log("ERROR", f"Error en Kill Switch: {e}")
            raise

    async def _loop(self):
        while self.running:
            cfg = get_config()
            try:
                await self._tick(cfg)
            except asyncio.CancelledError:
                break
            except Exception as e:
                add_log("ERROR", f"Error en ciclo: {e}")
            await asyncio.sleep(cfg["poll_interval_sec"])

    async def _tick(self, cfg: dict):
        if not cfg["api_key_id"] or not cfg["private_key_pem"]:
            self.last_market_info = "Faltan claves API"
            return

        client = KalshiClient(cfg["api_key_id"], cfg["private_key_pem"], cfg["mode"])
        self.last_balance = await client.get_balance()

        markets = await client.get_open_markets(cfg["series_ticker"])
        if not markets:
            self.last_market_info = f"Sin mercados abiertos para {cfg['series_ticker']}"
            return

        now = datetime.now(timezone.utc)
        active_markets = []
        for m in markets:
            c_str = m.get("close_time", "").replace("Z", "+00:00")
            if not c_str:
                continue
            c_dt = datetime.fromisoformat(c_str)
            mins = (c_dt - now).total_seconds() / 60.0
            if mins > 0:
                active_markets.append((mins, m))

        if not active_markets:
            self.last_market_info = f"Sin mercados activos (>0m) para {cfg['series_ticker']}"
            return

        active_markets.sort(key=lambda x: x[0])
        minutes_left, market = active_markets[0]
        ticker = market["ticker"]

        def _to_cents(cents_val, dollars_val):
            if cents_val is not None:
                return int(round(float(cents_val)))
            if dollars_val is not None:
                return int(round(float(dollars_val) * 100))
            return None

        yes_ask = _to_cents(market.get("yes_ask"), market.get("yes_ask_dollars"))
        no_ask = _to_cents(market.get("no_ask"), market.get("no_ask_dollars"))
        yes_bid = _to_cents(market.get("yes_bid"), market.get("yes_bid_dollars"))
        no_bid = _to_cents(market.get("no_bid"), market.get("no_bid_dollars"))

        # --- GESTIÓN DE TAKE PROFIT / STOP LOSS SI HAY POSICIÓN ABIERTA ---
        if self.open_position:
            if self.open_position["ticker"] != ticker:
                # El mercado anterior ya venció
                self.open_position = None
            else:
                pos = self.open_position
                current_bid = yes_bid if pos["side"] == "yes" else no_bid
                if current_bid is not None:
                    pnl_cents = current_bid - pos["entry_price"]
                    self.last_market_info = (
                        f"{ticker} | Falta: {minutes_left:.1f}m | "
                        f"Posición {pos['side'].upper()} @ {pos['entry_price']}¢ -> Bid: {current_bid}¢ ({pnl_cents:+d}¢)"
                    )

                    tp = cfg.get("tp_cents", 0)
                    sl = cfg.get("sl_cents", 0)
                    trigger = None
                    if tp > 0 and pnl_cents >= tp:
                        trigger = f"TAKE PROFIT (+{pnl_cents}¢)"
                    elif sl > 0 and pnl_cents <= -sl:
                        trigger = f"STOP LOSS ({pnl_cents}¢)"

                    if trigger:
                        # Vendemos 1¢ por debajo del bid para asegurar ejecución inmediata (IOC)
                        sell_price = max(1, current_bid - 1)
                        res = await client.sell_position(
                            ticker=ticker,
                            side=pos["side"],
                            count=pos["contracts"],
                            bid_cents=sell_price,
                        )
                        add_log(
                            "TRADE",
                            f"[{cfg['mode'].upper()}] VENTA ({trigger}) {pos['contracts']}x {pos['side'].upper()} "
                            f"en {ticker} @ {sell_price}¢",
                        )
                        self.open_position = None
                return

        # --- FLUJO NORMAL DE ANÁLISIS Y ENTRADA ---
        today_spend = get_today_spend(cfg["mode"])
        if today_spend >= cfg["max_daily_spend_usd"]:
            self.last_market_info = f"Límite diario alcanzado (${today_spend:.2f})"
            return

        target_price = market.get("floor_strike") or market.get("cap_strike")
        try:
            target_price = float(target_price) if target_price is not None else None
        except (TypeError, ValueError):
            target_price = None

        analysis = await analyze_market(
            series_ticker=cfg["series_ticker"],
            strategy_mode=cfg["strategy_mode"],
            manual_side=cfg["side"],
            rsi_overbought=cfg["rsi_overbought"],
            rsi_oversold=cfg["rsi_oversold"],
            target_price=target_price,
        )
        self.last_analysis = analysis

        self.last_market_info = (
            f"{ticker} | Falta: {minutes_left:.1f}m | "
            f"YES Ask: {yes_ask}¢ | NO Ask: {no_ask}¢"
        )

        if not (cfg["min_minutes_left"] <= minutes_left <= cfg["max_minutes_left"]):
            return

        if count_trades_for_ticker(cfg["mode"], ticker) >= cfg["max_trades_per_market"]:
            return

        decision = analysis["decision"]
        if decision not in ("yes", "no"):
            return

        ask_price = yes_ask if decision == "yes" else no_ask
        if ask_price is None or not (cfg["min_price_cents"] <= ask_price <= cfg["max_price_cents"]):
            return

        order_cost = (ask_price / 100.0) * cfg["contracts_per_trade"]
        if today_spend + order_cost > cfg["max_daily_spend_usd"]:
            add_log("WARN", f"Orden omitida en {ticker}: excedería límite diario.")
            return

        res = await client.place_limit_order(
            ticker=ticker,
            side=decision,
            count=cfg["contracts_per_trade"],
            price_cents=int(ask_price),
        )
        record_trade(
            mode=cfg["mode"],
            ticker=ticker,
            side=decision,
            price_cents=int(ask_price),
            contracts=cfg["contracts_per_trade"],
            client_order_id=res["client_order_id"],
            status="SUBMITTED",
            reason=analysis["reason"],
        )

        # Registrar posición abierta para vigilar TP/SL
        if cfg.get("tp_cents", 0) > 0 or cfg.get("sl_cents", 0) > 0:
            self.open_position = {
                "ticker": ticker,
                "side": decision,
                "entry_price": int(ask_price),
                "contracts": cfg["contracts_per_trade"],
            }

        add_log(
            "TRADE",
            f"[{cfg['mode'].upper()}] COMPRA {cfg['contracts_per_trade']}x {decision.upper()} "
            f"en {ticker} @ {ask_price}¢ (${order_cost:.2f}) | {analysis['reason']}",
        )


bot = TradingBot()
