import math
import httpx


def _detect_asset(series_ticker: str) -> str:
    s = series_ticker.upper()
    if "BTC" in s:
        return "BTC"
    if "ETH" in s:
        return "ETH"
    if "SOL" in s:
        return "SOL"
    return "BTC"


async def fetch_1m_closes(asset: str, limit: int = 30) -> list[float]:
    """
    Obtiene los cierres de velas de 1 minuto (últimos 30 min) usando Coinbase
    como fuente principal y Kraken como respaldo (ambas funcionan en EE. UU.).
    """
    pair_cb = f"{asset}-USD"
    async with httpx.AsyncClient(timeout=8.0) as client:
        # 1) Intento con Coinbase Exchange API (pública, sin API key)
        try:
            url = f"https://api.exchange.coinbase.com/products/{pair_cb}/candles?granularity=60"
            resp = await client.get(url, headers={"User-Agent": "kalshi-bot/2.0"})
            if resp.status_code == 200:
                rows = resp.json()
                # Coinbase devuelve [time, low, high, open, close, volume] en orden descendente
                if isinstance(rows, list) and len(rows) >= 20:
                    rows_sorted = sorted(rows[:limit], key=lambda x: x[0])
                    return [float(r[4]) for r in rows_sorted]
        except Exception:
            pass

        # 2) Respaldo con Kraken API pública
        kraken_map = {"BTC": "XBTUSD", "ETH": "ETHUSD", "SOL": "SOLUSD"}
        pair_kr = kraken_map.get(asset, "XBTUSD")
        url_kr = f"https://api.kraken.com/0/public/OHLC?pair={pair_kr}&interval=1"
        resp_kr = await client.get(url_kr)
        resp_kr.raise_for_status()
        data = resp_kr.json().get("result", {})
        for k, v in data.items():
            if k != "last" and isinstance(v, list) and len(v) >= 20:
                candles = v[-limit:]
                return [float(c[4]) for c in candles]

    raise RuntimeError(f"No se pudieron obtener velas de 1m para {asset}.")


def calc_ema(values: list[float], period: int) -> float:
    if not values:
        return 0.0
    k = 2.0 / (period + 1)
    ema = values[0]
    for price in values[1:]:
        ema = price * k + ema * (1.0 - k)
    return ema


def calc_rsi(values: list[float], period: int = 14) -> float:
    if len(values) < period + 1:
        return 50.0
    gains = []
    losses = []
    for i in range(1, len(values)):
        diff = values[i] - values[i - 1]
        gains.append(max(diff, 0.0))
        losses.append(max(-diff, 0.0))

    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period

    for i in range(period, len(gains)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period

    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def calc_std_pct(values: list[float]) -> float:
    if len(values) < 2:
        return 0.0
    rets = [(values[i] - values[i - 1]) / values[i - 1] * 100.0 for i in range(1, len(values))]
    mean = sum(rets) / len(rets)
    var = sum((r - mean) ** 2 for r in rets) / len(rets)
    return math.sqrt(var)


async def analyze_market(
    series_ticker: str,
    strategy_mode: str,
    manual_side: str = "no",
    rsi_overbought: float = 68.0,
    rsi_oversold: float = 32.0,
    target_price: float | None = None,
) -> dict:
    asset = _detect_asset(series_ticker)
    closes = await fetch_1m_closes(asset, limit=30)

    last_price = closes[-1]
    price_15m_ago = closes[-16] if len(closes) >= 16 else closes[0]
    price_3m_ago = closes[-4] if len(closes) >= 4 else closes[0]

    chg_15m_pct = ((last_price - price_15m_ago) / price_15m_ago) * 100.0
    chg_3m_pct = ((last_price - price_3m_ago) / price_3m_ago) * 100.0

    ema5 = calc_ema(closes, 5)
    ema15 = calc_ema(closes, 15)
    rsi = calc_rsi(closes, 14)
    vol_1m = calc_std_pct(closes[-15:])

    dist_target_pct = None
    if target_price and target_price > 0:
        dist_target_pct = ((last_price - target_price) / target_price) * 100.0

    decision = "wait"
    reason = "Sin señal clara"

    if strategy_mode == "manual":
        decision = manual_side
        reason = f"Modo manual fijo ({manual_side.upper()})"

    elif strategy_mode == "auto_trend":
        # Seguir tendencia: EMA rápida sobre lenta + momentum de 3m y 15m alineados sin sobrecompra extrema
        if ema5 > ema15 and chg_3m_pct > 0.04 and 48 <= rsi <= rsi_overbought:
            decision = "yes"
            reason = f"Tendencia alcista (EMA5>EMA15, +3m={chg_3m_pct:+.2f}%, RSI={rsi:.1f})"
        elif ema5 < ema15 and chg_3m_pct < -0.04 and rsi_oversold <= rsi <= 52:
            decision = "no"
            reason = f"Tendencia bajista (EMA5<EMA15, -3m={chg_3m_pct:+.2f}%, RSI={rsi:.1f})"
        else:
            reason = f"Sin tendencia alineada (EMA5={ema5:.2f}, EMA15={ema15:.2f}, RSI={rsi:.1f})"

    elif strategy_mode == "auto_reversion":
        # Reversión a la media: cazar picos exagerados (sobrecompra -> DOWN, sobreventa -> UP)
        if rsi >= rsi_overbought and chg_3m_pct >= 0.12:
            decision = "no"
            reason = f"Sobrecompra fuerte (RSI={rsi:.1f}, brinco 3m={chg_3m_pct:+.2f}%) -> Pullback DOWN"
        elif rsi <= rsi_oversold and chg_3m_pct <= -0.12:
            decision = "yes"
            reason = f"Sobreventa fuerte (RSI={rsi:.1f}, caída 3m={chg_3m_pct:+.2f}%) -> Rebote UP"
        else:
            reason = f"Sin extremo de reversión (RSI={rsi:.1f}, 3m={chg_3m_pct:+.2f}%)"

    else:
        # auto_hybrid (recomendado): primero detecta extremos de reversión, luego tendencia sólida
        if rsi >= rsi_overbought and chg_3m_pct >= 0.12:
            decision = "no"
            reason = f"Híbrido/Reversión: Sobrecompra (RSI={rsi:.1f}, 3m={chg_3m_pct:+.2f}%) -> DOWN"
        elif rsi <= rsi_oversold and chg_3m_pct <= -0.12:
            decision = "yes"
            reason = f"Híbrido/Reversión: Sobreventa (RSI={rsi:.1f}, 3m={chg_3m_pct:+.2f}%) -> UP"
        elif ema5 > ema15 and chg_3m_pct > 0.05 and chg_15m_pct > 0.05 and rsi < rsi_overbought - 3:
            decision = "yes"
            reason = f"Híbrido/Tendencia: Momentum alcista (EMA5>EMA15, 15m={chg_15m_pct:+.2f}%, RSI={rsi:.1f}) -> UP"
        elif ema5 < ema15 and chg_3m_pct < -0.05 and chg_15m_pct < -0.05 and rsi > rsi_oversold + 3:
            decision = "no"
            reason = f"Híbrido/Tendencia: Momentum bajista (EMA5<EMA15, 15m={chg_15m_pct:+.2f}%, RSI={rsi:.1f}) -> DOWN"
        else:
            reason = f"Mercado lateral/ruido (RSI={rsi:.1f}, 3m={chg_3m_pct:+.2f}%, 15m={chg_15m_pct:+.2f}%)"

    return {
        "asset": asset,
        "price": round(last_price, 2),
        "target_price": round(target_price, 2) if target_price else None,
        "dist_target_pct": round(dist_target_pct, 3) if dist_target_pct is not None else None,
        "ema5": round(ema5, 2),
        "ema15": round(ema15, 2),
        "rsi": round(rsi, 1),
        "chg_3m_pct": round(chg_3m_pct, 3),
        "chg_15m_pct": round(chg_15m_pct, 3),
        "vol_1m": round(vol_1m, 3),
        "decision": decision,
        "reason": reason,
    }
