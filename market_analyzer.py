import math
import httpx

BINANCE_ENDPOINTS = [
    "https://api.binance.us/api/v3/klines",
    "https://api.binance.com/api/v3/klines",
]
COINBASE_CANDLES_URL = "https://api.exchange.coinbase.com/products/{pair}/candles?granularity=60"


def _asset_from_series(series_ticker: str) -> tuple[str, str, str]:
    s = (series_ticker or "KXBTC15M").upper()
    if "ETH" in s:
        return "ETH", "ETHUSDT", "ETH-USD"
    if "SOL" in s:
        return "SOL", "SOLUSDT", "SOL-USD"
    if "XRP" in s:
        return "XRP", "XRPUSDT", "XRP-USD"
    return "BTC", "BTCUSDT", "BTC-USD"


async def fetch_candles_1m(series_ticker: str, limit: int = 45) -> tuple[str, list[dict]]:
    """
    Descarga velas de 1 minuto (OHLCV) desde Binance US / Binance / Coinbase como respaldo.
    Devuelve (asset_name, lista_de_velas ordenadas de antigua a reciente).
    """
    asset, binance_sym, coinbase_pair = _asset_from_series(series_ticker)

    async with httpx.AsyncClient(timeout=8.0) as client:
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

        # Respaldo: Coinbase Exchange API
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

    raise RuntimeError(f"No se pudieron obtener velas 1m para {asset} desde Binance/Coinbase.")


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
    gains, losses = [], []
    for i in range(1, len(closes)):
        diff = closes[i] - closes[i - 1]
        gains.append(max(diff, 0.0))
        losses.append(max(-diff, 0.0))
    avg_gain = sum(gains[-period:]) / period
    avg_loss = sum(losses[-period:]) / period
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def _atr_pct(candles: list[dict], period: int = 14) -> float:
    """Volatilidad ATR(14) expresada como porcentaje del precio actual."""
    if len(candles) < period + 1:
        return 0.05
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
    """Devuelve (lower, mid, upper, bb_pos en 0..100%)."""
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
    """Calcula VWAP de los últimos N minutos y ratio de volumen actual vs promedio."""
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


def _binary_fair_prob_yes(price: float, target_price: float, closes: list[float], minutes_left: float) -> float:
    """
    1. Modelo de Valor Esperado (+EV / Black-Scholes Binario):
    Estima P(S_T >= K) usando volatilidad realizada por minuto de los últimos 30m.
    """
    if not target_price or target_price <= 0 or price <= 0:
        return 0.5

    # Retornos logarítmicos por minuto
    rets = []
    for i in range(1, len(closes)):
        if closes[i - 1] > 0 and closes[i] > 0:
            rets.append(math.log(closes[i] / closes[i - 1]))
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
    prob = _normal_cdf(z)
    return max(0.01, min(0.99, prob))


def compute_kelly_contracts(
    fair_prob: float,
    price_cents: int,
    balance_usd: float,
    kelly_fraction: float,
    base_contracts: int,
    max_daily_spend_usd: float,
    remaining_daily_usd: float,
) -> int:
    """
    5. Gestión de Capital (Criterio de Kelly Fraccionado):
    f* = (p - c) / (1 - c), donde p = probabilidad real, c = precio del contrato en USD.
    """
    if price_cents <= 1 or price_cents >= 99:
        return base_contracts
    c = price_cents / 100.0
    p = max(0.01, min(0.99, fair_prob))
    if p <= c:
        return 0

    full_kelly = (p - c) / (1.0 - c)
    frac = max(0.05, min(0.50, float(kelly_fraction or 0.25)))
    bet_fraction = min(full_kelly * frac, 0.12)  # Tope de seguridad 12% del balance por trade

    usable_bankroll = balance_usd if (balance_usd and balance_usd > 0) else max_daily_spend_usd
    target_usd = min(usable_bankroll * bet_fraction, remaining_daily_usd)
    contracts = int(target_usd // c)
    if contracts < 1:
        contracts = 1 if remaining_daily_usd >= c else 0
    # Tope de seguridad para no exceder 4x el tamaño base configurado
    return min(contracts, max(base_contracts * 4, 1))


async def analyze_market(
    series_ticker: str,
    cfg: dict,
    target_price: float = None,
    minutes_left: float = 7.5,
    yes_ask: int = None,
    no_ask: int = None,
    yes_bid: int = None,
    no_bid: int = None,
    balance_usd: float = None,
    remaining_daily_usd: float = 25.0,
) -> dict:
    """
    Motor Quant unificado:
      1. Modelo +EV (Black-Scholes Binario)
      2. Volatilidad (ATR-14 y Bandas de Bollinger)
      3. Volumen y VWAP
      4. Spread y Liquidez de Kalshi
      5. Criterio de Kelly Fraccionado
      + Modo 'pro_context' (Trader Humano Profesional por Confluencias)
    """
    asset, candles = await fetch_candles_1m(series_ticker, limit=45)
    closes = [c["close"] for c in candles]

    price = closes[-1]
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

    # 1. Probabilidad real (+EV)
    fair_prob_yes = _binary_fair_prob_yes(price, target_price, closes, minutes_left)
    fair_yes_cents = round(fair_prob_yes * 100.0, 1)
    fair_no_cents = round((1.0 - fair_prob_yes) * 100.0, 1)

    edge_yes = round(fair_yes_cents - yes_ask, 1) if yes_ask else 0.0
    edge_no = round(fair_no_cents - no_ask, 1) if no_ask else 0.0

    # 4. Spread real del Order Book
    spread_yes = (yes_ask - yes_bid) if (yes_ask is not None and yes_bid is not None) else 0
    spread_no = (no_ask - no_bid) if (no_ask is not None and no_bid is not None) else 0
    spread_cents = max(0, min(spread_yes, spread_no)) if (yes_bid is not None and no_bid is not None) else 0

    # Clasificación de régimen de mercado (como un trader humano)
    ema_gap_pct = ((ema5 - ema15) / ema15) * 100.0 if ema15 else 0.0
    if abs(ema_gap_pct) >= 0.08 or abs(chg_15m) >= 0.35:
        regime = "TENDENCIA ALCISTA" if ema_gap_pct > 0 else "TENDENCIA BAJISTA"
    elif atr_pct < float(cfg.get("min_atr_pct", 0.04)):
        regime = "MERCADO MUERTO"
    else:
        regime = "RANGO LATERAL"

    strategy = cfg.get("strategy_mode", "pro_context")
    rsi_ob = float(cfg.get("rsi_overbought", 72.0))
    rsi_os = float(cfg.get("rsi_oversold", 28.0))
    min_edge = float(cfg.get("min_edge_cents", 5))
    max_spread = int(cfg.get("max_spread_cents", 6))
    min_atr = float(cfg.get("min_atr_pct", 0.04))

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

    elif strategy == "pro_context":
        # Máquina de estados + puntuación por confluencias (Trader Humano Pro)
        if atr_pct < min_atr:
            decision = "wait"
            reason = f"Volatilidad muy baja (ATR={atr_pct:.3f}% < {min_atr:.3f}%). Mercado muerto, esperando movimiento."
        else:
            # Evaluar mejor lado por +EV
            best_side = "yes" if edge_yes >= edge_no else "no"
            best_edge = edge_yes if best_side == "yes" else edge_no
            best_ask = yes_ask if best_side == "yes" else no_ask
            best_spread = spread_yes if best_side == "yes" else spread_no
            best_prob = fair_prob_yes if best_side == "yes" else (1.0 - fair_prob_yes)

            # Confluencias (0 a 5 puntos)
            reasons_hit = []

            # C1: Ventaja matemática (+EV)
            if best_edge >= min_edge:
                confluence_score += 2
                reasons_hit.append(f"+EV +{best_edge:.1f}¢")

            # C2: Ubicación respecto a VWAP / EMA
            if best_side == "yes" and (price >= vwap or ema5 > ema15):
                confluence_score += 1
                reasons_hit.append("Sobre VWAP/EMA")
            elif best_side == "no" and (price <= vwap or ema5 < ema15):
                confluence_score += 1
                reasons_hit.append("Bajo VWAP/EMA")

            # C3: Extremo de Bollinger o RSI a favor del rebote/impulso
            if best_side == "yes" and (rsi <= rsi_os or bb_pos <= 18 or (regime == "TENDENCIA ALCISTA" and chg_3m > 0.05)):
                confluence_score += 1
                reasons_hit.append(f"RSI {rsi:.1f}/BB {bb_pos:.0f}%")
            elif best_side == "no" and (rsi >= rsi_ob or bb_pos >= 82 or (regime == "TENDENCIA BAJISTA" and chg_3m < -0.05)):
                confluence_score += 1
                reasons_hit.append(f"RSI {rsi:.1f}/BB {bb_pos:.0f}%")

            # C4: Confirmación de volumen real
            if vol_ratio >= 1.15:
                confluence_score += 1
                reasons_hit.append(f"Vol {vol_ratio:.1f}x")

            # Filtro estricto de Spread y Confluencia mínima (>= 3 de 5 y +EV positivo)
            if best_spread > max_spread and best_spread > 0:
                decision = "wait"
                reason = f"Spread demasiado alto ({best_spread}¢ > {max_spread}¢). Evitando sobreprecio."
            elif best_edge < min_edge:
                decision = "wait"
                reason = (
                    f"Sin ventaja +EV suficiente (YES {edge_yes:+.1f}¢ / NO {edge_no:+.1f}¢ < +{min_edge:.0f}¢). "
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

    # 5. Cálculo de contratos con Kelly Fraccionado (si está activado)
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

    return {
        "asset": asset,
        "price": round(price, 2),
        "ema5": round(ema5, 2),
        "ema15": round(ema15, 2),
        "rsi": round(rsi, 1),
        "chg_3m_pct": round(chg_3m, 2),
        "chg_15m_pct": round(chg_15m, 2),
        "decision": decision,
        "target_price": round(target_price, 2) if target_price else None,
        "reason": reason,
        # Métricas Pro (+EV, Volatilidad, Volumen, Spread, Kelly)
        "fair_yes_cents": fair_yes_cents,
        "fair_no_cents": fair_no_cents,
        "edge_yes_cents": edge_yes,
        "edge_no_cents": edge_no,
        "atr_pct": round(atr_pct, 3),
        "bb_pos": round(bb_pos, 1),
        "vwap": round(vwap, 2),
        "vol_ratio": round(vol_ratio, 2),
        "regime": regime,
        "confluence_score": confluence_score,
        "spread_cents": spread_cents,
        "kelly_contracts": kelly_contracts,
    }
