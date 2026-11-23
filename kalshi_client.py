import asyncio
import base64
import time
import uuid
from urllib.parse import urlencode
import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa, ed25519

DEMO_BASE_URL = "https://demo-api.kalshi.co"
LIVE_BASE_URL = "https://external-api.kalshi.com"


class KalshiClient:
    def __init__(self, api_key_id: str, private_key_pem: str, mode: str = "demo"):
        self.api_key_id = api_key_id.strip()
        self.base_url = DEMO_BASE_URL if mode == "demo" else LIVE_BASE_URL
        self.private_key = None
        self._client = None

        if private_key_pem and private_key_pem.strip():
            self.private_key = serialization.load_pem_private_key(
                private_key_pem.strip().encode("utf-8"),
                password=None,
            )

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(timeout=10.0)
        return self._client

    def _sign_headers(self, method: str, path: str) -> dict:
        if not self.api_key_id or not self.private_key:
            raise ValueError("Faltan API Key ID o Private Key PEM en la configuración.")

        timestamp_ms = str(int(time.time() * 1000))
        path_no_query = path.split("?")[0]
        message = f"{timestamp_ms}{method.upper()}{path_no_query}".encode("utf-8")

        if isinstance(self.private_key, rsa.RSAPrivateKey):
            signature = self.private_key.sign(
                message,
                padding.PSS(
                    mgf=padding.MGF1(hashes.SHA256()),
                    salt_length=padding.PSS.DIGEST_LENGTH,
                ),
                hashes.SHA256(),
            )
        elif isinstance(self.private_key, ed25519.Ed25519PrivateKey):
            signature = self.private_key.sign(message)
        else:
            raise ValueError("Tipo de clave privada no soportado (usa RSA o Ed25519).")

        return {
            "KALSHI-ACCESS-KEY": self.api_key_id,
            "KALSHI-ACCESS-TIMESTAMP": timestamp_ms,
            "KALSHI-ACCESS-SIGNATURE": base64.b64encode(signature).decode("utf-8"),
            "Content-Type": "application/json",
        }

    async def close(self):
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
            self._client = None

    @staticmethod
    def parse_orderbook_summary(raw_ob: dict, top_n: int = 3) -> dict:
        ob_data = (raw_ob or {}).get("orderbook") or (raw_ob or {}).get("orderbook_fp") or raw_ob or {}
        raw_yes = ob_data.get("yes") or ob_data.get("yes_dollars") or []
        raw_no = ob_data.get("no") or ob_data.get("no_dollars") or []

        def _parse(arr):
            out = []
            for item in arr:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    p = float(item[0])
                    q = int(float(item[1]))
                    if q > 0:
                        pc = int(round(p * 100)) if p <= 1.0 else int(round(p))
                        if 1 <= pc <= 99:
                            out.append([pc, q])
            out.sort(key=lambda x: x[0], reverse=True)
            return out[:top_n]

        yes_lv = _parse(raw_yes)
        no_lv = _parse(raw_no)
        yes_bid = yes_lv[0][0] if yes_lv else None
        no_bid = no_lv[0][0] if no_lv else None
        return {
            "yes_levels": yes_lv,
            "no_levels": no_lv,
            "yes_bid": yes_bid,
            "no_bid": no_bid,
            "yes_ask": (100 - no_bid) if no_bid is not None else None,
            "no_ask": (100 - yes_bid) if yes_bid is not None else None,
        }

    async def _request(self, method: str, path: str, json_body: dict = None) -> dict:
        url = f"{self.base_url}{path}"
        client = self._get_client()
        for attempt in range(4):
            headers = self._sign_headers(method, path)
            resp = await client.request(method, url, headers=headers, json=json_body)
            if resp.status_code == 429:
                if attempt >= 3:
                    raise RuntimeError(f"Kalshi HTTP 429: {resp.text}")
                retry_after = resp.headers.get("Retry-After")
                try:
                    wait = float(retry_after) if retry_after else (1.0 * (2 ** attempt))
                except ValueError:
                    wait = 1.0 * (2 ** attempt)
                await asyncio.sleep(min(wait, 10.0))
                continue
            if resp.status_code >= 400:
                raise RuntimeError(f"Kalshi HTTP {resp.status_code}: {resp.text}")
            return resp.json() if resp.text else {}
        raise RuntimeError(f"Kalshi HTTP 429: too many requests")

    async def get_balance(self) -> float:
        data = await self._request("GET", "/trade-api/v2/portfolio/balance")
        return round(data.get("balance", 0) / 100.0, 2)

    async def get_open_markets(self, series_ticker: str) -> list:
        path = f"/trade-api/v2/markets?{urlencode({'series_ticker': series_ticker, 'status': 'open', 'limit': 100})}"
        data = await self._request("GET", path)
        return data.get("markets", [])

    async def get_market(self, ticker: str) -> dict:
        data = await self._request("GET", f"/trade-api/v2/markets/{ticker}")
        return data.get("market", data)

    async def get_orderbook(self, ticker: str, depth: int = 5) -> dict:
        """Obtiene el libro de órdenes real de Kalshi para evaluar liquidez y spread."""
        path = f"/trade-api/v2/markets/{ticker}/orderbook?depth={depth}"
        try:
            data = await self._request("GET", path)
            return data.get("orderbook", data)
        except Exception:
            return {}

    async def place_limit_order(self, ticker: str, side: str, count: int, price_cents: int) -> dict:
        client_order_id = str(uuid.uuid4())
        if side not in {"yes", "no"} or not (1 <= int(price_cents) <= 99) or int(count) < 1:
            raise ValueError("Parámetros de orden de compra inválidos.")
        # Sin slippage oculto: el límite enviado coincide con el precio validado por riesgo.
        exec_cents = max(1, min(99, int(price_cents)))

        if side == "yes":
            book_side = "bid"
            price_dollars = f"{exec_cents / 100:.4f}"
        else:
            book_side = "ask"
            price_dollars = f"{(100 - exec_cents) / 100:.4f}"

        payload = {
            "ticker": ticker,
            "side": book_side,
            "count": f"{int(count):.2f}",
            "price": price_dollars,
            "time_in_force": "immediate_or_cancel",
            "self_trade_prevention_type": "taker_at_cross",
            "client_order_id": client_order_id,
        }

        res = await self._request("POST", "/trade-api/v2/portfolio/events/orders", json_body=payload)
        return {"client_order_id": client_order_id, "response": res}

    async def sell_position(self, ticker: str, side: str, count: int, bid_cents: int, slippage_cents: int = 0) -> dict:
        client_order_id = str(uuid.uuid4())
        if side not in {"yes", "no"} or not (1 <= int(bid_cents) <= 99) or int(count) < 1:
            raise ValueError("Parámetros de orden de venta inválidos.")
        # Salida IOC al bid observado; no alterar silenciosamente el precio de ejecución.
        exec_cents = max(1, min(99, int(bid_cents) - max(0, int(slippage_cents or 0))))

        if side == "yes":
            book_side = "ask"
            price_dollars = f"{exec_cents / 100:.4f}"
        else:
            book_side = "bid"
            price_dollars = f"{(100 - exec_cents) / 100:.4f}"

        payload = {
            "ticker": ticker,
            "side": book_side,
            "count": f"{int(count):.2f}",
            "price": price_dollars,
            "time_in_force": "immediate_or_cancel",
            "self_trade_prevention_type": "taker_at_cross",
            "reduce_only": True,
            "client_order_id": client_order_id,
        }

        res = await self._request("POST", "/trade-api/v2/portfolio/events/orders", json_body=payload)
        return {"client_order_id": client_order_id, "response": res}

    async def place_resting_sell_order(self, ticker: str, side: str, count: int, price_cents: int) -> dict:
        """Coloca una orden límite GTC (Maker) en el libro para Take Profit."""
        if side not in {"yes", "no"} or not (1 <= int(price_cents) <= 99) or int(count) < 1:
            raise ValueError("Parámetros de orden TP inválidos.")
        client_order_id = str(uuid.uuid4())
        exec_cents = max(1, min(99, int(price_cents)))
        if side == "yes":
            book_side = "ask"
            price_dollars = f"{exec_cents / 100:.4f}"
        else:
            book_side = "bid"
            price_dollars = f"{(100 - exec_cents) / 100:.4f}"

        payload = {
            "ticker": ticker,
            "side": book_side,
            "count": f"{int(count):.2f}",
            "price": price_dollars,
            "time_in_force": "good_till_canceled",
            "self_trade_prevention_type": "taker_at_cross",
            "reduce_only": True,
            "client_order_id": client_order_id,
        }
        res = await self._request("POST", "/trade-api/v2/portfolio/events/orders", json_body=payload)
        order_obj = (res or {}).get("order") or res or {}
        return {
            "client_order_id": client_order_id,
            "order_id": order_obj.get("order_id"),
            "response": res,
        }

    async def get_position_count(self, ticker: str) -> int | None:
        """Devuelve la cantidad absoluta de contratos abiertos en Kalshi para un ticker."""
        try:
            data = await self._request("GET", f"/trade-api/v2/portfolio/positions?ticker={ticker}")
            positions = data.get("market_positions") or data.get("positions") or []
            for p in positions:
                if p.get("ticker") == ticker:
                    raw = p.get("position") if p.get("position") is not None else p.get("position_fp", 0)
                    val = abs(float(raw or 0.0))
                    return 0 if val < 0.99 else int(val)
            return 0
        except Exception:
            return None

    async def get_open_positions(self, series_ticker: str = "") -> list:
        """Devuelve posiciones abiertas reales en Kalshi (opcionalmente filtradas por serie)."""
        try:
            data = await self._request("GET", "/trade-api/v2/portfolio/positions?limit=100")
            positions = data.get("market_positions") or data.get("positions") or []
            out = []
            series_up = (series_ticker or "").strip().upper()
            for p in positions:
                tk = str(p.get("ticker") or "")
                if series_up and not tk.upper().startswith(series_up):
                    continue
                raw_pos = p.get("position") if p.get("position") is not None else p.get("position_fp", 0)
                pos_float = float(raw_pos or 0.0)
                if abs(pos_float) < 0.99:
                    continue
                side = "yes" if pos_float > 0 else "no"
                cnt_float = abs(pos_float)
                cnt = int(cnt_float)
                exp_raw = p.get("market_exposure")
                if exp_raw is not None:
                    entry_cents = max(1, min(99, int(round(abs(float(exp_raw)) / max(0.01, cnt_float)))))
                else:
                    exp_d = p.get("market_exposure_dollars")
                    entry_cents = max(1, min(99, int(round((abs(float(exp_d)) * 100.0) / max(0.01, cnt_float))))) if exp_d is not None else 50
                out.append({"ticker": tk, "side": side, "contracts": cnt, "entry_cents": entry_cents})
            return out
        except Exception:
            return None

    async def get_order(self, order_id: str) -> dict:
        if not order_id:
            return {}
        data = await self._request("GET", f"/trade-api/v2/portfolio/orders/{order_id}")
        return (data or {}).get("order") or data or {}

    async def cancel_order(self, order_id: str) -> bool:
        if not order_id:
            return False
        try:
            await self._request("DELETE", f"/trade-api/v2/portfolio/events/orders/{order_id}")
            return True
        except Exception:
            return False

    async def place_resting_buy_order(self, ticker: str, side: str, count: int, price_cents: int) -> dict:
        """Coloca una orden límite GTC (Maker) pasiva de compra dentro del spread."""
        if side not in {"yes", "no"} or not (1 <= int(price_cents) <= 99) or int(count) < 1:
            raise ValueError("Parámetros de orden Maker inválidos.")
        client_order_id = str(uuid.uuid4())
        exec_cents = max(1, min(99, int(price_cents)))
        if side == "yes":
            book_side = "bid"
            price_dollars = f"{exec_cents / 100:.4f}"
        else:
            book_side = "ask"
            price_dollars = f"{(100 - exec_cents) / 100:.4f}"

        payload = {
            "ticker": ticker,
            "side": book_side,
            "count": f"{int(count):.2f}",
            "price": price_dollars,
            "time_in_force": "good_till_canceled",
            "self_trade_prevention_type": "taker_at_cross",
            "client_order_id": client_order_id,
        }
        res = await self._request("POST", "/trade-api/v2/portfolio/events/orders", json_body=payload)
        order_obj = (res or {}).get("order") or res or {}
        return {
            "client_order_id": client_order_id,
            "order_id": order_obj.get("order_id"),
            "response": res,
        }

    async def get_settlements(self, limit: int = 30) -> list:
        """Obtiene liquidaciones recientes de bloques expirados en Kalshi."""
        try:
            data = await self._request("GET", f"/trade-api/v2/portfolio/settlements?limit={int(limit)}")
            return data.get("settlements") or []
        except Exception:
            return []

    async def cancel_ticker_orders(self, ticker: str) -> int:
        """Cancela todas las órdenes resting de un ticker específico para liberar contratos."""
        cancelled = 0
        try:
            query = {"status": "resting", "ticker": ticker, "limit": 100}
            data = await self._request("GET", f"/trade-api/v2/portfolio/orders?{urlencode(query)}")
            for order in data.get("orders", []):
                oid = order.get("order_id")
                if oid and await self.cancel_order(oid):
                    cancelled += 1
        except Exception:
            pass
        return cancelled

    async def cancel_all_orders(self) -> int:
        cancelled = 0
        cursor = None
        # Paginar: un solo GET puede devolver únicamente una página de órdenes.
        while True:
            query = {"status": "resting", "limit": 200}
            if cursor:
                query["cursor"] = cursor
            data = await self._request("GET", f"/trade-api/v2/portfolio/orders?{urlencode(query)}")
            for order in data.get("orders", []):
                order_id = order.get("order_id")
                if order_id:
                    if await self.cancel_order(order_id):
                        cancelled += 1
            cursor = data.get("cursor")
            if not cursor:
                break
        return cancelled
