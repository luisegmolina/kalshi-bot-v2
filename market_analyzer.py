import asyncio
import math
import statistics
import httpx

BINANCE_ENDPOINTS = [
    "https://api.binance.us/api/v3/klines",
    "https://api.binance.com/api/v3/klines",
]
COINBASE_CANDLES_URL = "https://api.exchange.coinbase.com/products/{pair}/candles?granularity=60"
_PUBLIC_HTTP_CLIENT: httpx.AsyncClient | None = None


def _get_public_http() -> httpx.AsyncClient:
    global _PUBLIC_HTTP_CLIENT
    if _PUBLIC_HTTP_CLIENT is None or _PUBLIC_HTTP_CLIENT.is_closed:
        _PUBLIC_HTTP_CLIENT = httpx.AsyncClient(timeout=3.5, limits=httpx.Limits(max_connections=20, max_keepalive_connections=10))
    return _PUBLIC_HTTP_CLIENT


def _asset_from_series(series_ticker: str) -> tuple[str, str, str, str]:
    """Devuelve (asset, binance_sym, coinbase_pair, kraken_pair)."""
    s = (series_ticker or "KXBTC15M").upper()
    if "ETH" in s:
        return "ETH", "ETHUSDT", "ETH-USD", "ETHUSD"
    if "SOL" in s:
        return "SOL", "SOLUSDT", "SOL-USD", "SOLUSD"
    if "XRP" in s:
        return "XRP", "XRPUSDT", "XRP-USD", "XRPUSD"
    return "BTC", "BTCUSDT", "BTC-USD", "XBTUSD"


async def _fetch_coinbase_spot(client: httpx.AsyncClient, asset: str):
    try:
        r = await client.get(f"https://api.coinbase.com/v2/prices/{asset}-USD/spot")
        if r.status_code == 200:
            return float(r.json()["data"]["amount"])
    except Exception:
        pass
    return None


async def _fetch_kraken_spot(client: httpx.AsyncClient, kraken_pair: str):
    try:
        r = await client.get("https://api.kraken.com/0/public/Ticker", params={"pair": kraken_pair})
        if r.status_code == 200:
            res = r.json().get("result", {})
            if res:
                first_val = next(iter(res.values()))
                return float(first_val["c"][0])
    except Exception:
        pass
    return None


async def _fetch_bitstamp_spot(client: httpx.AsyncClient, asset: str):
    try:
        r = await client.get(f"https://www.bitstamp.net/api/v2/ticker/{asset.lower()}usd/")
        if r.status_code == 200:
            return float(r.json()["last"])
    except Exception:
        pass
    return None


async def _fetch_gemini_spot(client: httpx.AsyncClient, asset: str):
    try:
        r = await client.get(f"https://api.gemini.com/v1/pubticker/{asset.lower()}usd")
        if r.status_code == 200:
            return float(r.json()["last"])
    except Exception:
        pass
    return None


async def fetch_composite_usd_spot(asset: str, kraken_pair: str) -> tuple[float | None, int]:
    """
    Construye un BRTI sintético en USD consultando en paralelo
    Coinbase, Kraken, Bitstamp y Gemini, devolviendo (mediana, num_fuentes).
    """
    client = _get_public_http()
    results = await asyncio.gather(
            _fetch_coinbase_spot(client, asset),
            _fetch_kraken_spot(client, kraken_pair),
            _fetch_bitstamp_spot(client, asset),
            _fetch_gemini_spot(client, asset),
            return_exceptions=True,
        )
    valid = [p for p in results if isinstance(p, (int, float)) and p > 0]
    if not valid:
        return None, 0
    return float(statistics.median(valid)), len(valid)


async def fetch_candles_1m(series_ticker: str, limit: int = 45) -> tuple[str, list[dict]]:
    """
    Descarga velas de 1 minuto (OHLCV) priorizando Coinbase USD (alineado con Kalshi/BRTI),
    con Binance US / Binance como respaldo automático.
    """
    asset, binance_sym, coinbase_pair, _ = _asset_from_series(series_ticker)

    client = _get_public_http()
    # 1. Principal: Coinbase Exchange en USD real
    try:
        r = await client.get(COINBASE_CANDLES_URL.format(pair=coinbase_pair))
        if r.status_code == 200:
            raw = r.json()
            if isinstance(raw, list) and len(raw) >= 20:
                raw_sorted = sorted(raw[:limit], key=lambda x: x[0])
                candles = [
                    {
                        "low": float(c[1]),
                        "high": float(c[2]),
                        "open": float(c[3]),
                        "close": float(c[4]),
                        "volume": float(c[5]),
                    }
                    for c in raw_sorted
                ]
                return asset, candles
    except Exception:
        pass

    # 2. Respaldo: Binance US / Binance
    for url in BINANCE_ENDPOINTS:
        try:
            r = await client.get(url, params={"symbol": binance_sym, "interval": "1m", "limit": limit})
            if r.status_code == 200:
                raw = r.json()
                if isinstance(raw, list) and len(raw) >= 20:
                    candles = [
                        {
                            "open": float(c[1]),
                            "high": float(c[2]),
                            "low": float(c[3]),
                            "close": float(c[4]),
                            "volume": float(c[5]),
                        }
                        for c in raw
                    ]
                    return asset, candles
        except Exception:
            continue

    raise RuntimeError(f"No se pudieron obtener velas 1m para {asset} desde Coinbase/Binance.")


def _ema(values: list[float], period: int) -> float:
    if not values:
        return 0.0
    k = 2.0 / (period + 1)
    ema_val = values[0]
    for v in values[1:]:
        ema_val = v * k + ema_val * (1.0 - k)
    return ema_val


def _rsi(closes: list[float], period: int = 14) -> float:
    if len(closes) < period + 1:
        return 50.0
    avg_gain = 0.0
    avg_loss = 0.0
    for i in range(1, len(closes)):
        diff = closes[i] - closes[i - 1]
        g = max(diff, 0.0)
        l = max(-diff, 0.0)
        if i <= period:
            avg_gain += g
            avg_loss += l
            if i == period:
                avg_gain /= period
                avg_loss /= period
        else:
            avg_gain = (avg_gain * (period - 1) + g) / period
            avg_loss = (avg_loss * (period - 1) + l) / period
    if avg_loss == 0:
        return 50.0 if avg_gain == 0 else 100.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def _atr_pct(candles: list[dict], period: int = 14) -> float:
    if len(candles) < period + 1:
        return 0.0
    trs = []
    for i in range(1, len(candles)):
        h = candles[i]["high"]
        l = candles[i]["low"]
        pc = candles[i - 1]["close"]
        tr = max(h - l, abs(h - pc), abs(l - pc))
        trs.append(tr)
    atr = sum(trs[-period:]) / period
    price = candles[-1]["close"]
    return (atr / price) * 100.0 if price > 0 else 0.0


def _bollinger(closes: list[float], period: int = 20, mult: float = 2.0) -> tuple[float, float, float, float]:
    window = closes[-period:] if len(closes) >= period else closes
    mid = sum(window) / len(window)
    var = sum((x - mid) ** 2 for x in window) / len(window)
    std = math.sqrt(var)
    upper = mid + mult * std
    lower = mid - mult * std
    if upper == lower:
        pos = 50.0
    else:
        pos = ((closes[-1] - lower) / (upper - lower)) * 100.0
    return lower, mid, upper, pos


def _vwap_and_volume(candles: list[dict], window: int = 20) -> tuple[float, float]:
    recent = candles[-window:] if len(candles) >= window else candles
    pv_sum = 0.0
    v_sum = 0.0
    for c in recent:
        tp = (c["high"] + c["low"] + c["close"]) / 3.0
        pv_sum += tp * c["volume"]
        v_sum += c["volume"]
    vwap = (pv_sum / v_sum) if v_sum > 0 else recent[-1]["close"]

    vols = [c["volume"] for c in recent[:-1]]
    avg_vol = (sum(vols) / len(vols)) if vols else 1.0
    cur_vol = recent[-1]["volume"]
    vol_ratio = (cur_vol / avg_vol) if avg_vol > 0 else 1.0
    return vwap, vol_ratio


def _normal_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _binary_fair_prob_yes(price: float, target_price: float, closes: list[float], minutes_left: float, yes_is_above: bool = True) -> float:
    if not target_price or target_price <= 0 or price <= 0:
        return 0.5

    recent_closes = closes[-21:] if len(closes) >= 21 else closes
    rets = []
    for i in range(1, len(recent_closes)):
        if recent_closes[i - 1] > 0 and recent_closes[i] > 0:
            rets.append(math.log(recent_closes[i] / recent_closes[i - 1]))
    if len(rets) < 5:
        sigma_1m = 0.0008
    else:
        mean_r = sum(rets) / len(rets)
        var_r = sum((r - mean_r) ** 2 for r in rets) / max(len(rets) - 1, 1)
        sigma_1m = max(math.sqrt(var_r), 0.00025)

    t_min = max(minutes_left, 0.15)
    sigma_t = sigma_1m * math.sqrt(t_min)
    if sigma_t <= 0:
        return 1.0 if price >= target_price else 0.0

    z = math.log(price / target_price) / sigma_t
    prob_above = _normal_cdf(z)
    prob = prob_above if yes_is_above else (1.0 - prob_above)
    return max(0.01, min(0.99, prob))


def _kalshi_taker_fee_cents(price_cents: int) -> float:
    """Comisión Taker estimada de Kalshi en centavos por contrato: 7 * p * (1 - p)."""
    if not price_cents or price_cents <= 0 or price_cents >= 100:
        return 0.0
    p = price_cents / 100.0
    return round(7.0 * p * (1.0 - p), 2)


def compute_kelly_contracts(
    fair_prob: float,
    price_cents: int,
    balance_usd: float,
    kelly_fraction: float,
    base_contracts: int,
    max_daily_spend_usd: float,
    remaining_daily_usd: float,
) -> int:
    if price_cents <= 1 or price_cents >= 99:
        return base_contracts
    c = min(0.99, (price_cents + _kalshi_taker_fee_cents(price_cents)) / 100.0)
    p = max(0.01, min(0.99, fair_prob))
    if p <= c:
        return 0

    full_kelly = (p - c) / (1.0 - c)
    frac = max(0.05, min(0.50, float(kelly_fraction or 0.25)))
    bet_fraction = min(full_kelly * frac, 0.12)

    usable_bankroll = balance_usd if (balance_usd and balance_usd > 0) else max_daily_spend_usd
    target_usd = min(usable_bankroll * bet_fraction, remaining_daily_usd)
    contracts = int(target_usd // c)
    if contracts < 1:
        contracts = 1 if remaining_daily_usd >= c else 0
    return min(contracts, max(base_contracts, 1))




def _phase_tp_sl(cfg: dict, minutes_left: float) -> tuple[int, int, str]:
    base_tp = max(0, int(cfg.get("tp_cents", 0) or 0))
    base_sl = max(0, int(cfg.get("sl_cents", 0) or 0))
    m_left = float(minutes_left or 0.0)

    if m_left <= 2.5:
        eff_tp = min(base_tp, 9) if base_tp > 0 else 0
        eff_sl = min(base_sl, 9) if base_sl > 0 else 0
        phase_lbl = "FINAL (<=2.5m)"
    elif m_left > 11.5:
        eff_tp = min(base_tp, 12) if base_tp > 0 else 0
        eff_sl = min(base_sl, 10) if base_sl > 0 else 0
        phase_lbl = "APERTURA (>11.5m)"
    else:
        eff_tp = max(base_tp, 18) if base_tp > 0 else 0
        eff_sl = max(base_sl, 16) if base_sl > 0 else 0
        phase_lbl = "MEDIA (2.5m-11.5m)"

    return eff_tp, eff_sl, phase_lbl


def _pre_round_context(candles: list[dict], closes: list[float]) -> dict:
    """Analiza el comportamiento previo de BTC (últimos 60 min) para definir sesgo de ronda 15m."""
    price = closes[-1]
    ema20 = _ema(closes, 20)
    ema50 = _ema(closes, 50)
    vwap_60, _ = _vwap_and_volume(candles, min(60, len(candles)))
    c30 = closes[-31] if len(closes) >= 31 else closes[0]
    chg_30m = ((price - c30) / c30) * 100.0 if c30 else 0.0

    bull_pts = 0
    bear_pts = 0
    if ema20 > ema50:
        bull_pts += 35
    elif ema20 < ema50:
        bear_pts += 35

    if price > vwap_60:
        bull_pts += 35
    elif price < vwap_60:
        bear_pts += 35

    if chg_30m >= 0.10:
        bull_pts += 30
    elif chg_30m <= -0.10:
        bear_pts += 30

    if bull_pts >= 70:
        bias, label, score = "yes", "ALCISTA", bull_pts
    elif bear_pts >= 70:
        bias, label, score = "no", "BAJISTA", bear_pts
    else:
        bias, label, score = "wait", "INDECISO", max(bull_pts, bear_pts)

    return {
        "bias": bias,
        "label": label,
        "score": score,
        "vwap_60": vwap_60,
        "chg_30m": chg_30m,
    }


async def analyze_market(
    series_ticker: str,
    cfg: dict,
    target_price: float = None,
    yes_is_above: bool = None,
    minutes_left: float = 7.5,
    yes_ask: int = None,
    no_ask: int = None,
    yes_bid: int = None,
    no_bid: int = None,
    balance_usd: float = None,
    remaining_daily_usd: float = 25.0,
) -> dict:
    asset, _, _, kraken_pair = _asset_from_series(series_ticker)

    # Descargar velas 1m (Coinbase USD) y precio compuesto multi-exchange en paralelo
    (_, candles), (composite_price, sources_count) = await asyncio.gather(
        fetch_candles_1m(series_ticker, limit=60),
        fetch_composite_usd_spot(asset, kraken_pair),
    )

    if composite_price and composite_price > 0:
        # Actualizar OHLC de la vela en curso para conservar low ≤ close ≤ high.
        # composite_price usado solo como precio actual, sin contaminar velas
        candles[-1]["high"] = max(candles[-1]["high"], composite_price)
        candles[-1]["low"] = min(candles[-1]["low"], composite_price)

    closes = [c["close"] for c in candles]
    price = float(composite_price) if (composite_price and composite_price > 0) else closes[-1]

    ema5 = _ema(closes[-20:], 5)
    ema15 = _ema(closes[-30:], 15)
    rsi = _rsi(closes, 14)
    atr_pct = _atr_pct(candles, 14)
    bb_low, bb_mid, bb_high, bb_pos = _bollinger(closes, 20, 2.0)
    vwap, vol_ratio = _vwap_and_volume(candles, 20)

    c3 = closes[-4] if len(closes) >= 4 else closes[0]
    c15 = closes[-16] if len(closes) >= 16 else closes[0]
    chg_3m = ((price - c3) / c3) * 100.0 if c3 else 0.0
    chg_15m = ((price - c15) / c15) * 100.0 if c15 else 0.0

    # 1. Probabilidad real (+EV) usando precio compuesto USD
    fair_prob_yes = (_binary_fair_prob_yes(price, target_price, closes, minutes_left, yes_is_above)
                     if yes_is_above is not None else 0.5)
    fair_yes_cents = round(fair_prob_yes * 100.0, 1)
    fair_no_cents = round((1.0 - fair_prob_yes) * 100.0, 1)

    fee_yes = _kalshi_taker_fee_cents(yes_ask) if yes_ask else 0.0
    fee_no = _kalshi_taker_fee_cents(no_ask) if no_ask else 0.0
    edge_yes = round(fair_yes_cents - yes_ask - fee_yes, 1) if yes_ask else 0.0
    edge_no = round(fair_no_cents - no_ask - fee_no, 1) if no_ask else 0.0

    # 4. Spread real del Order Book
    spread_yes = (yes_ask - yes_bid) if (yes_ask is not None and yes_bid is not None) else 0
    spread_no = (no_ask - no_bid) if (no_ask is not None and no_bid is not None) else 0
    spread_cents = max(0, spread_yes, spread_no) if (yes_bid is not None and no_bid is not None) else 0

    ema_gap_pct = ((ema5 - ema15) / ema15) * 100.0 if ema15 else 0.0
    if abs(ema_gap_pct) >= 0.08 or abs(chg_15m) >= 0.35:
        regime = "TENDENCIA ALCISTA" if ema_gap_pct > 0 else "TENDENCIA BAJISTA"
    elif atr_pct < float(cfg.get("min_atr_pct", 0.04)):
        regime = "MERCADO MUERTO"
    else:
        regime = "RANGO LATERAL"

    if not target_price:
        p_dec0 = 4 if price < 10 else 2
        return {
            "asset": asset, "price": round(price, p_dec0), "ema5": round(ema5, p_dec0), "ema15": round(ema15, p_dec0),
            "rsi": round(rsi, 1), "chg_3m_pct": round(chg_3m, 2), "chg_15m_pct": round(chg_15m, 2),
            "decision": "wait", "target_price": None,
            "reason": "Sin precio objetivo (strike) en el mercado: no se puede calcular ventaja sin target.",
            "fair_yes_cents": 50.0, "fair_no_cents": 50.0, "edge_yes_cents": 0.0, "edge_no_cents": 0.0,
            "atr_pct": round(atr_pct, 3), "bb_pos": round(bb_pos, 1), "vwap": round(vwap, p_dec0),
            "vol_ratio": round(vol_ratio, 2), "regime": regime, "confluence_score": 0,
            "spread_cents": spread_cents, "kelly_contracts": 0,
            "macro_60m_label": "INDECISO", "macro_60m_score": 0,
            "phase_tp_cents": _phase_tp_sl(cfg, minutes_left)[0],
            "phase_sl_cents": _phase_tp_sl(cfg, minutes_left)[1],
            "phase_label": _phase_tp_sl(cfg, minutes_left)[2],
        }

    ctx_60m = _pre_round_context(candles, closes)
    raw_strategy = cfg.get("strategy_mode", "pro_context")
    endgame_round_winner = False
    strategy = raw_strategy
    rsi_ob = float(cfg.get("rsi_overbought", 72.0))
    rsi_os = float(cfg.get("rsi_oversold", 28.0))
    min_edge = float(cfg.get("min_edge_cents", 5))
    max_spread = int(cfg.get("max_spread_cents", 6))
    min_atr = float(cfg.get("min_atr_pct", 0.04))
    max_atr = float(cfg.get("max_atr_pct", 0.35) or 0.0)

    decision = "wait"
    reason = ""
    confluence_score = 0
    chosen_prob = 0.5
    chosen_ask = None

    if strategy == "manual":
        decision = cfg.get("side", "no")
        chosen_prob = fair_prob_yes if decision == "yes" else (1.0 - fair_prob_yes)
        chosen_ask = yes_ask if decision == "yes" else no_ask
        reason = f"Modo Manual activo -> lado fijo {decision.upper()}"

    elif strategy == "round_winner":
        ctx = _pre_round_context(candles, closes)
        pre_bias = ctx["bias"]
        if atr_pct < min_atr:
            decision = "wait"
            reason = f"Ronda 15m: volatilidad baja (ATR={atr_pct:.3f}% < {min_atr:.3f}%). Esperando dirección clara."
        elif pre_bias == "wait":
            decision = "wait"
            reason = f"Pre-Análisis 60m INDECISO (30m={ctx['chg_30m']:+.2f}%, VWAP60=${ctx['vwap_60']:.0f}). Esperando sesgo claro."
        else:
            side_edge = edge_yes if pre_bias == "yes" else edge_no
            side_ask = yes_ask if pre_bias == "yes" else no_ask
            side_spread = spread_yes if pre_bias == "yes" else spread_no
            side_prob = fair_prob_yes if pre_bias == "yes" else (1.0 - fair_prob_yes)
            above_tgt = price >= target_price
            yes_winning = above_tgt if yes_is_above else (not above_tgt)
            on_winning_side = yes_winning if pre_bias == "yes" else (not yes_winning)

            exhausted = (pre_bias == "yes" and rsi >= 78.0) or (pre_bias == "no" and rsi <= 22.0)
            mom_ok = (chg_3m >= -0.02) if pre_bias == "yes" else (chg_3m <= 0.02)

            if exhausted:
                decision = "wait"
                reason = f"Pre-Sesgo {ctx['label']} pero agotado (RSI={rsi:.1f}). Evitando entrar en pico extremo."
            elif side_spread > max_spread and side_spread > 0:
                decision = "wait"
                reason = f"Ronda 15m: spread alto ({side_spread}¢ > {max_spread}¢)."
            elif side_edge < min_edge:
                decision = "wait"
                reason = f"Pre-Sesgo {ctx['label']} ({ctx['score']}%) pero sin +EV suficiente ({side_edge:+.1f}¢ < +{min_edge:.0f}¢)."
            elif minutes_left < 7.0 and not (on_winning_side and mom_ok):
                decision = "wait"
                reason = f"Confirmación tardía ({minutes_left:.1f}m): BTC aún no consolida del lado {pre_bias.upper()} del Target."
            else:
                decision = pre_bias
                chosen_prob = side_prob
                chosen_ask = side_ask
                confluence_score = 4 if (on_winning_side and mom_ok) else 3
                phase = "CONFIRMACIÓN" if minutes_left < 7.0 else "CONTINUACIÓN"
                endgame_tag = " [CIERRE <=2.5m]" if endgame_round_winner else ""
                reason = (
                    f"RONDA 15M [{phase}{endgame_tag}] PRE-SESGO {ctx['label']} ({ctx['score']}%) -> {pre_bias.upper()} | "
                    f"+EV +{side_edge:.1f}¢, 30m {ctx['chg_30m']:+.2f}%, VWAP60 ${ctx['vwap_60']:.0f} | "
                    f"Fair {fair_yes_cents if pre_bias=='yes' else fair_no_cents:.0f}¢ vs Ask {side_ask}¢"
                )

    elif strategy in ("pro_context", "pro_quant", "copilot_manual"):
        if atr_pct < min_atr:
            decision = "wait"
            reason = f"Volatilidad muy baja (ATR={atr_pct:.3f}% < {min_atr:.3f}%). Mercado muerto, esperando movimiento."
        else:
            best_side = "yes" if edge_yes >= edge_no else "no"
            best_edge = edge_yes if best_side == "yes" else edge_no
            best_ask = yes_ask if best_side == "yes" else no_ask
            best_spread = spread_yes if best_side == "yes" else spread_no
            best_prob = fair_prob_yes if best_side == "yes" else (1.0 - fair_prob_yes)

            reasons_hit = []

            if best_edge >= min_edge:
                confluence_score += 2
                reasons_hit.append(f"+EV +{best_edge:.1f}¢")

            if best_side == "yes" and (price >= vwap or ema5 > ema15):
                confluence_score += 1
                reasons_hit.append("Sobre VWAP/EMA")
            elif best_side == "no" and (price <= vwap or ema5 < ema15):
                confluence_score += 1
                reasons_hit.append("Bajo VWAP/EMA")

            if best_side == "yes" and (rsi <= rsi_os or bb_pos <= 18 or (regime == "TENDENCIA ALCISTA" and chg_3m > 0.05)):
                confluence_score += 1
                reasons_hit.append(f"RSI {rsi:.1f}/BB {bb_pos:.0f}%")
            elif best_side == "no" and (rsi >= rsi_ob or bb_pos >= 82 or (regime == "TENDENCIA BAJISTA" and chg_3m < -0.05)):
                confluence_score += 1
                reasons_hit.append(f"RSI {rsi:.1f}/BB {bb_pos:.0f}%")

            if vol_ratio >= 1.15:
                confluence_score += 1
                reasons_hit.append(f"Vol {vol_ratio:.1f}x")

            # Capa Macro 60m combinada con Pro Contexto / Copiloto
            macro_bias = ctx_60m["bias"]
            effective_min_edge = min_edge
            if macro_bias == best_side:
                confluence_score = min(5, confluence_score + 1)
                reasons_hit.append(f"Macro60m {ctx_60m['label']}")
            elif macro_bias in ("yes", "no") and macro_bias != best_side:
                confluence_score = max(0, confluence_score - 1)
                effective_min_edge = min_edge + 2.0
                reasons_hit.append(f"Contra-Macro60m (-1)")

            if best_spread > max_spread and best_spread > 0:
                decision = "wait"
                reason = f"Spread demasiado alto ({best_spread}¢ > {max_spread}¢). Evitando sobreprecio."
            elif best_edge < effective_min_edge:
                decision = "wait"
                reason = (
                    f"Sin ventaja +EV suficiente (YES {edge_yes:+.1f}¢ / NO {edge_no:+.1f}¢ < +{effective_min_edge:.0f}¢). "
                    f"Régimen: {regime}."
                )
            elif confluence_score < 3:
                decision = "wait"
                reason = (
                    f"Confluencia insuficiente ({confluence_score}/5) para {best_side.upper()} "
                    f"(+EV {best_edge:+.1f}¢, Régimen: {regime})."
                )
            else:
                decision = best_side
                chosen_prob = best_prob
                chosen_ask = best_ask
                reason = (
                    f"CONFLUENCIA {confluence_score}/5 ({regime}) -> {best_side.upper()} | "
                    f"{', '.join(reasons_hit)} | Fair {fair_yes_cents if best_side=='yes' else fair_no_cents:.0f}¢ vs Ask {best_ask}¢"
                )

    elif strategy == "smart_15m_automaton":
        m_left = float(minutes_left or 0.0)
        if atr_pct < min_atr:
            decision = "wait"
            reason = f"Autómata 15m: volatilidad baja (ATR={atr_pct:.3f}% < {min_atr:.3f}%). Esperando movimiento."
        elif m_left > 11.5:
            decision = "wait"
            reason = f"Autómata 15m [Fase 1 · Apertura {m_left:.1f}m]: asentando strike y contexto de mercado."
        elif m_left <= 2.5:
            ctx = _pre_round_context(candles, closes)
            pre_bias = ctx["bias"]
            if pre_bias == "wait":
                decision = "wait"
                reason = f"Autómata 15m [Fase 3 · Cierre {m_left:.1f}m]: pre-sesgo 60m indeciso (30m={ctx['chg_30m']:+.2f}%)."
            else:
                side_edge = edge_yes if pre_bias == "yes" else edge_no
                side_ask = yes_ask if pre_bias == "yes" else no_ask
                side_spread = spread_yes if pre_bias == "yes" else spread_no
                side_prob = fair_prob_yes if pre_bias == "yes" else (1.0 - fair_prob_yes)
                exhausted = (pre_bias == "yes" and rsi >= 78.0) or (pre_bias == "no" and rsi <= 22.0)
                if exhausted:
                    decision = "wait"
                    reason = f"Autómata 15m [Fase 3 · Cierre {m_left:.1f}m]: sesgo {ctx['label']} agotado (RSI={rsi:.1f})."
                elif side_spread > max_spread and side_spread > 0:
                    decision = "wait"
                    reason = f"Autómata 15m [Fase 3 · Cierre {m_left:.1f}m]: spread alto ({side_spread}¢ > {max_spread}¢)."
                elif side_edge < min_edge:
                    decision = "wait"
                    reason = f"Autómata 15m [Fase 3 · Cierre {m_left:.1f}m]: +EV insuficiente ({side_edge:+.1f}¢ < +{min_edge:.0f}¢)."
                else:
                    decision = pre_bias
                    chosen_prob = side_prob
                    chosen_ask = side_ask
                    confluence_score = 4
                    reason = (
                        f"AUTÓMATA 15M [FASE 3 · CIERRE {m_left:.1f}m -> GANAR RONDA {ctx['label']}] -> {pre_bias.upper()} | "
                        f"+EV +{side_edge:.1f}¢, 30m {ctx['chg_30m']:+.2f}%, VWAP60 ${ctx['vwap_60']:.0f} | "
                        f"Fair {fair_yes_cents if pre_bias=='yes' else fair_no_cents:.0f}¢ vs Ask {side_ask}¢"
                    )
        else:
            # Fase 2 (11.5m a >2.5m): adapta según régimen (Reversión en rango / Continuidad en tendencia)
            rev_yes = (rsi <= rsi_os or bb_pos <= 18) and edge_yes >= min_edge and (spread_yes <= max_spread or spread_yes == 0)
            rev_no = (rsi >= rsi_ob or bb_pos >= 82) and edge_no >= min_edge and (spread_no <= max_spread or spread_no == 0)
            trend_yes = (ema5 > ema15 and price > vwap and chg_3m >= 0.05 and ctx_60m["bias"] != "no") and edge_yes >= min_edge and (spread_yes <= max_spread or spread_yes == 0)
            trend_no = (ema5 < ema15 and price < vwap and chg_3m <= -0.05 and ctx_60m["bias"] != "yes") and edge_no >= min_edge and (spread_no <= max_spread or spread_no == 0)

            if rev_yes and edge_yes >= edge_no:
                decision = "yes"
                chosen_prob = fair_prob_yes
                chosen_ask = yes_ask
                confluence_score = 4
                reason = f"AUTÓMATA 15M [FASE 2 · REVERSIÓN UP {m_left:.1f}m] -> YES | +EV +{edge_yes:.1f}¢, RSI {rsi:.1f}, BB {bb_pos:.0f}%"
            elif rev_no and edge_no > edge_yes:
                decision = "no"
                chosen_prob = 1.0 - fair_prob_yes
                chosen_ask = no_ask
                confluence_score = 4
                reason = f"AUTÓMATA 15M [FASE 2 · REVERSIÓN DOWN {m_left:.1f}m] -> NO | +EV +{edge_no:.1f}¢, RSI {rsi:.1f}, BB {bb_pos:.0f}%"
            elif trend_yes and edge_yes >= edge_no:
                decision = "yes"
                chosen_prob = fair_prob_yes
                chosen_ask = yes_ask
                confluence_score = 3
                reason = f"AUTÓMATA 15M [FASE 2 · TENDENCIA UP {m_left:.1f}m] -> YES | +EV +{edge_yes:.1f}¢, 3m {chg_3m:+.2f}%"
            elif trend_no and edge_no > edge_yes:
                decision = "no"
                chosen_prob = 1.0 - fair_prob_yes
                chosen_ask = no_ask
                confluence_score = 3
                reason = f"AUTÓMATA 15M [FASE 2 · TENDENCIA DOWN {m_left:.1f}m] -> NO | +EV +{edge_no:.1f}¢, 3m {chg_3m:+.2f}%"
            else:
                decision = "wait"
                reason = f"Autómata 15m [Fase 2 · {m_left:.1f}m]: esperando +EV y confluencia (YES {edge_yes:+.1f}¢ / NO {edge_no:+.1f}¢, {regime})."

    elif strategy == "endgame_safe":
        m_left = float(minutes_left or 0.0)
        secs_left = int(round(m_left * 60.0))
        if m_left > 0.95:
            decision = "wait"
            reason = f"Endgame Seguro: esperando ventana final (57s–31s). Faltan {secs_left}s."
        elif m_left < 0.52:
            decision = "wait"
            reason = f"Endgame Seguro: últimos {secs_left}s (<31s), bloqueado antes del cierre."
        elif target_price and yes_is_above is not None:
            dist_usd = abs(price - target_price)
            atr_usd = (max(atr_pct, 0.02) / 100.0) * price
            min_safe_dist = max(3.0 * atr_usd, price * 0.0015)
            above_target = price > target_price
            win_side = ("yes" if above_target else "no") if yes_is_above else ("no" if above_target else "yes")
            win_ask = yes_ask if win_side == "yes" else no_ask
            win_edge = edge_yes if win_side == "yes" else edge_no
            win_spread = spread_yes if win_side == "yes" else spread_no
            win_prob = fair_prob_yes if win_side == "yes" else (1.0 - fair_prob_yes)

            if dist_usd < min_safe_dist:
                decision = "wait"
                reason = f"Endgame Seguro ({secs_left}s): ventaja insuficiente (${dist_usd:.2f} < ${min_safe_dist:.2f} requeridos por 3x ATR)."
            elif win_spread > max_spread and win_spread > 0:
                decision = "wait"
                reason = f"Endgame Seguro ({secs_left}s): spread alto ({win_spread}¢ > {max_spread}¢)."
            elif win_ask is None or not (int(cfg.get("min_price_cents", 93)) <= win_ask <= int(cfg.get("max_price_cents", 97))):
                decision = "wait"
                reason = f"Endgame Seguro ({secs_left}s): {win_side.upper()} @ {win_ask}¢ fuera de rango ({cfg.get('min_price_cents', 93)}¢–{cfg.get('max_price_cents', 97)}¢)."
            elif win_edge < min_edge:
                decision = "wait"
                reason = f"Endgame Seguro ({secs_left}s): sin +EV neto ({win_edge:+.1f}¢ < +{min_edge:.0f}¢)."
            else:
                decision = win_side
                chosen_prob = win_prob
                chosen_ask = win_ask
                confluence_score = 5
                reason = (
                    f"ENDGAME SEGURO [{secs_left}s] -> {win_side.upper()} @ {win_ask}¢ | "
                    f"Margen ${dist_usd:.2f} (>= ${min_safe_dist:.2f}) | +EV +{win_edge:.1f}¢"
                )

    elif strategy == "chop_reversion":
        if atr_pct < min_atr:
            decision = "wait"
            reason = f"Caza-Latigazos: mercado muy quieto (ATR={atr_pct:.3f}% < {min_atr:.3f}%). Esperando latigazo."
        else:
            spike_up = (rsi >= rsi_ob or bb_pos >= 88.0) and (chg_3m >= 0.12 or price > vwap * 1.0012)
            spike_dn = (rsi <= rsi_os or bb_pos <= 12.0) and (chg_3m <= -0.12 or price < vwap * 0.9988)
            c_min_px = int(cfg.get("min_price_cents", 15))
            c_max_px = int(cfg.get("max_price_cents", 38))
            if spike_dn and edge_yes >= min_edge and (spread_yes <= max_spread or spread_yes == 0):
                if yes_ask is None or not (c_min_px <= yes_ask <= c_max_px):
                    decision = "wait"
                    reason = f"Caza-Latigazos: rebote UP detectado pero YES @ {yes_ask}¢ fuera de rango ({c_min_px}¢–{c_max_px}¢)."
                else:
                    decision = "yes"
                    chosen_prob = fair_prob_yes
                    chosen_ask = yes_ask
                    confluence_score = 4
                    reason = (
                        f"CAZA-LATIGAZOS [REBOTE UP] -> YES @ {yes_ask}¢ | "
                        f"+EV +{edge_yes:.1f}¢, RSI {rsi:.1f}, BB {bb_pos:.0f}%, 3m {chg_3m:+.2f}%"
                    )
            elif spike_up and edge_no >= min_edge and (spread_no <= max_spread or spread_no == 0):
                if no_ask is None or not (c_min_px <= no_ask <= c_max_px):
                    decision = "wait"
                    reason = f"Caza-Latigazos: rebote DOWN detectado pero NO @ {no_ask}¢ fuera de rango ({c_min_px}¢–{c_max_px}¢)."
                else:
                    decision = "no"
                    chosen_prob = 1.0 - fair_prob_yes
                    chosen_ask = no_ask
                    confluence_score = 4
                    reason = (
                        f"CAZA-LATIGAZOS [REBOTE DOWN] -> NO @ {no_ask}¢ | "
                        f"+EV +{edge_no:.1f}¢, RSI {rsi:.1f}, BB {bb_pos:.0f}%, 3m {chg_3m:+.2f}%"
                    )
            else:
                decision = "wait"
                reason = (
                    f"Caza-Latigazos: esperando extremo real para rebote "
                    f"(RSI={rsi:.1f}, BB={bb_pos:.0f}%, 3m={chg_3m:+.2f}%, +EV Y:{edge_yes:+.1f}¢/N:{edge_no:+.1f}¢)."
                )

    elif strategy == "auto_reversion":
        if rsi <= rsi_os and (chg_3m <= -0.15 or bb_pos <= 15):
            decision = "yes"
            chosen_prob = fair_prob_yes
            chosen_ask = yes_ask
            reason = f"Sobreventa fuerte (RSI={rsi:.1f}, BB={bb_pos:.0f}%, 3m={chg_3m:+.2f}%) -> Rebote UP"
        elif rsi >= rsi_ob and (chg_3m >= 0.15 or bb_pos >= 85):
            decision = "no"
            chosen_prob = 1.0 - fair_prob_yes
            chosen_ask = no_ask
            reason = f"Sobrecompra fuerte (RSI={rsi:.1f}, BB={bb_pos:.0f}%, 3m={chg_3m:+.2f}%) -> Corrección DOWN"
        else:
            reason = f"Sin extremo de reversión (RSI={rsi:.1f}, BB={bb_pos:.0f}%, 3m={chg_3m:+.2f}%)"

    elif strategy == "auto_trend":
        if ema5 > ema15 and price > vwap and chg_3m > 0.05:
            decision = "yes"
            chosen_prob = fair_prob_yes
            chosen_ask = yes_ask
            reason = f"Tendencia alcista confirmada (EMA5>EMA15, >VWAP, 3m={chg_3m:+.2f}%) -> UP"
        elif ema5 < ema15 and price < vwap and chg_3m < -0.05:
            decision = "no"
            chosen_prob = 1.0 - fair_prob_yes
            chosen_ask = no_ask
            reason = f"Tendencia bajista confirmada (EMA5<EMA15, <VWAP, 3m={chg_3m:+.2f}%) -> DOWN"
        else:
            reason = f"Sin tendencia clara (EMA5={ema5:.1f}, EMA15={ema15:.1f}, VWAP={vwap:.1f})"

    else:  # auto_hybrid
        if rsi <= rsi_os and bb_pos <= 20:
            decision = "yes"
            chosen_prob = fair_prob_yes
            chosen_ask = yes_ask
            reason = f"Híbrido Reversión UP (RSI={rsi:.1f}, BB={bb_pos:.0f}%)"
        elif rsi >= rsi_ob and bb_pos >= 80:
            decision = "no"
            chosen_prob = 1.0 - fair_prob_yes
            chosen_ask = no_ask
            reason = f"Híbrido Reversión DOWN (RSI={rsi:.1f}, BB={bb_pos:.0f}%)"
        elif ema5 > ema15 and chg_3m > 0.08 and vol_ratio >= 1.1:
            decision = "yes"
            chosen_prob = fair_prob_yes
            chosen_ask = yes_ask
            reason = f"Híbrido Tendencia UP (3m={chg_3m:+.2f}%, Vol={vol_ratio:.1f}x)"
        elif ema5 < ema15 and chg_3m < -0.08 and vol_ratio >= 1.1:
            decision = "no"
            chosen_prob = 1.0 - fair_prob_yes
            chosen_ask = no_ask
            reason = f"Híbrido Tendencia DOWN (3m={chg_3m:+.2f}%, Vol={vol_ratio:.1f}x)"
        else:
            reason = f"Híbrido esperando señal (RSI={rsi:.1f}, Régimen={regime})"

    # Filtro Macro 60m para estrategias de tendencia (evita ir de frente contra la hora)
    if strategy in ("auto_trend", "auto_hybrid") and decision in ("yes", "no"):
        if ctx_60m["bias"] in ("yes", "no") and ctx_60m["bias"] != decision:
            if not (rsi <= rsi_os or rsi >= rsi_ob):
                decision = "wait"
                reason = f"Bloqueado por Macro 60m ({ctx_60m['label']} {ctx_60m['score']}%): evitando entrar contra la tendencia horaria."

    # Filtro de volatilidad extrema: evita entrar en velas de noticias violentas
    if strategy != "manual" and decision in ("yes", "no") and max_atr > 0 and atr_pct > max_atr:
        decision = "wait"
        reason = f"Volatilidad extrema (ATR={atr_pct:.3f}% > {max_atr:.3f}%). Pausando entrada en vela brusca."

    # Filtro universal de valor esperado: las estrategias de tendencia y
    # reversión tampoco pueden saltarse el edge mínimo configurado.
    if decision in ("yes", "no") and chosen_ask is not None:
        selected_edge = edge_yes if decision == "yes" else edge_no
        if strategy != "manual" and selected_edge < min_edge:
            decision = "wait"
            reason = (f"Señal descartada: edge estimado {selected_edge:+.1f}¢ "
                      f"por debajo del mínimo {min_edge:.1f}¢.")
        selected_spread = spread_yes if decision == "yes" else spread_no
        if decision in ("yes", "no") and selected_spread > max_spread:
            decision = "wait"
            reason = f"Señal descartada: spread {selected_spread}¢ supera {max_spread}¢."
        if decision in ("yes", "no") and strategy not in ("manual", "copilot_manual"):
            c_min_p = int(cfg.get("min_price_cents", 1))
            c_max_p = int(cfg.get("max_price_cents", 99))
            if not (c_min_p <= int(chosen_ask) <= c_max_p):
                decision = "wait"
                reason = f"Señal descartada: Ask {chosen_ask}¢ fuera de rango ({c_min_p}¢–{c_max_p}¢)."

    # Sin strike verificable no existe una probabilidad binaria defendible.
    # Tampoco se opera si falta el ask del lado elegido.
    if not target_price or target_price <= 0 or yes_is_above is None:
        decision = "wait"
        reason = "Strike o dirección YES (above/below) no verificable; se bloquea la entrada por seguridad."
    if decision == "yes" and (yes_ask is None or not (1 <= yes_ask <= 99)):
        decision = "wait"
        reason = "Ask YES no disponible o inválido."
    if decision == "no" and (no_ask is None or not (1 <= no_ask <= 99)):
        decision = "wait"
        reason = "Ask NO no disponible o inválido."

    base_contracts = int(cfg.get("contracts_per_trade", 1))
    use_kelly = bool(int(cfg.get("use_kelly", 1)))
    if use_kelly and decision in ("yes", "no") and chosen_ask:
        kelly_contracts = compute_kelly_contracts(
            fair_prob=chosen_prob,
            price_cents=chosen_ask,
            balance_usd=balance_usd or 0.0,
            kelly_fraction=float(cfg.get("kelly_fraction", 0.25)),
            base_contracts=base_contracts,
            max_daily_spend_usd=float(cfg.get("max_daily_spend_usd", 25.0)),
            remaining_daily_usd=remaining_daily_usd,
        )
    else:
        kelly_contracts = base_contracts

    src_tag = f" [BRTI {sources_count}/4 USD]" if sources_count > 0 else ""

    p_dec = 4 if price < 10 else 2
    return {
        "asset": asset,
        "price": round(price, p_dec),
        "ema5": round(ema5, p_dec),
        "ema15": round(ema15, p_dec),
        "rsi": round(rsi, 1),
        "chg_3m_pct": round(chg_3m, 2),
        "chg_15m_pct": round(chg_15m, 2),
        "decision": decision,
        "target_price": round(target_price, p_dec) if target_price else None,
        "reason": f"{reason}{src_tag}",
        "fair_yes_cents": fair_yes_cents,
        "fair_no_cents": fair_no_cents,
        "edge_yes_cents": edge_yes,
        "edge_no_cents": edge_no,
        "atr_pct": round(atr_pct, 3),
        "bb_pos": round(bb_pos, 1),
        "vwap": round(vwap, p_dec),
        "vol_ratio": round(vol_ratio, 2),
        "regime": regime,
        "confluence_score": confluence_score,
        "spread_cents": spread_cents,
        "kelly_contracts": kelly_contracts,
        "macro_60m_label": ctx_60m["label"],
        "macro_60m_score": ctx_60m["score"],
        "phase_tp_cents": _phase_tp_sl(cfg, minutes_left)[0],
        "phase_sl_cents": _phase_tp_sl(cfg, minutes_left)[1],
        "phase_label": _phase_tp_sl(cfg, minutes_left)[2],
    }
