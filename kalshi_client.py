import base64
import time
import uuid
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

        if private_key_pem and private_key_pem.strip():
            self.private_key = serialization.load_pem_private_key(
                private_key_pem.strip().encode("utf-8"),
                password=None,
            )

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

    async def _request(self, method: str, path: str, json_body: dict = None) -> dict:
        headers = self._sign_headers(method, path)
        url = f"{self.base_url}{path}"
        transport = httpx.AsyncHTTPTransport(local_address="0.0.0.0")
        async with httpx.AsyncClient(timeout=10.0, transport=transport) as client:
            resp = await client.request(method, url, headers=headers, json=json_body)
            if resp.status_code >= 400:
                raise RuntimeError(f"Kalshi HTTP {resp.status_code}: {resp.text}")
            return resp.json() if resp.text else {}

    async def get_balance(self) -> float:
        data = await self._request("GET", "/trade-api/v2/portfolio/balance")
        return round(data.get("balance", 0) / 100.0, 2)

    async def get_open_markets(self, series_ticker: str) -> list:
        path = f"/trade-api/v2/markets?series_ticker={series_ticker}&status=open&limit=20"
        data = await self._request("GET", path)
        return data.get("markets", [])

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
        # +2c de margen para absorber movimiento de 1s (Kalshi llena al mejor precio disponible)
        exec_cents = min(99, price_cents + 2)

        if side == "yes":
            book_side = "bid"
            price_dollars = f"{exec_cents / 100:.4f}"
        else:
            book_side = "ask"
            price_dollars = f"{(100 - exec_cents) / 100:.4f}"

        payload = {
            "ticker": ticker,
            "side": book_side,
            "count": f"{count:.2f}",
            "price": price_dollars,
            "time_in_force": "immediate_or_cancel",
            "self_trade_prevention_type": "taker_at_cross",
            "client_order_id": client_order_id,
        }

        res = await self._request("POST", "/trade-api/v2/portfolio/events/orders", json_body=payload)
        return {"client_order_id": client_order_id, "response": res}

    async def sell_position(self, ticker: str, side: str, count: int, bid_cents: int) -> dict:
        client_order_id = str(uuid.uuid4())
        exec_cents = max(1, bid_cents - 2)

        if side == "yes":
            book_side = "ask"
            price_dollars = f"{exec_cents / 100:.4f}"
        else:
            book_side = "bid"
            price_dollars = f"{(100 - exec_cents) / 100:.4f}"

        payload = {
            "ticker": ticker,
            "side": book_side,
            "count": f"{count:.2f}",
            "price": price_dollars,
            "time_in_force": "immediate_or_cancel",
            "self_trade_prevention_type": "taker_at_cross",
            "reduce_only": True,
            "client_order_id": client_order_id,
        }

        res = await self._request("POST", "/trade-api/v2/portfolio/events/orders", json_body=payload)
        return {"client_order_id": client_order_id, "response": res}

    async def cancel_all_orders(self) -> int:
        data = await self._request("GET", "/trade-api/v2/portfolio/orders?status=resting")
        orders = data.get("orders", [])
        cancelled = 0
        for o in orders:
            oid = o.get("order_id")
            if oid:
                await self._request("DELETE", f"/trade-api/v2/portfolio/events/orders/{oid}")
                cancelled += 1
        return cancelled
