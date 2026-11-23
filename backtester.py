import asyncio
import math
import os
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo
import httpx
from market_analyzer import (
    _asset_from_series,
    _ema,
    _rsi,
    _atr_pct,
    _bollinger,
    _vwap_and_volume,
    _binary_fair_prob_yes,
    _kalshi_taker_fee_cents,
    _phase_tp_sl,
    _pre_round_context,
    compute_kelly_contracts,
)

COINBASE_CANDLES_URL = "https://api.exchange.coinbase.com/products/{pair}/candles"
BINANCE_ENDPOINTS = [
    "https://api.binance.us/api/v3/klines",
    "https://api.binance.com/api/v3/klines",
]

PRESETS_CFG = {
    "micro": {
        "label": "🪙 Micro / Prueba",
        "strategy_mode": "pro_context",
        "min_edge_cents": 6, "max_spread_cents": 4, "use_kelly": 0, "kelly_fraction": 0.15,
        "min_atr_pct": 0.04, "max_atr_pct": 0.35, "rsi_overbought": 73, "rsi_oversold": 27,
        "min_price_cents": 15, "max_price_cents": 55, "min_minutes_left": 2.5, "max_minutes_left": 11.5,
        "contracts_per_trade": 1, "max_daily_spend_usd": 10, "max_trades_per_market": 1,
        "tp_cents": 15, "sl_cents": 15, "max_daily_loss_usd": 3, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 90, "maker_entry": 0, "trade_start_hour": 0, "trade_end_hour": 23,
    },
    "conservador": {
        "label": "🛡️ Conservador",
        "strategy_mode": "pro_context",
        "min_edge_cents": 7, "max_spread_cents": 4, "use_kelly": 1, "kelly_fraction": 0.15,
        "min_atr_pct": 0.05, "max_atr_pct": 0.35, "rsi_overbought": 74, "rsi_oversold": 26,
        "min_price_cents": 18, "max_price_cents": 70, "min_minutes_left": 3.0, "max_minutes_left": 11.0,
        "contracts_per_trade": 2, "max_daily_spend_usd": 50, "max_trades_per_market": 1,
        "tp_cents": 15, "sl_cents": 10, "max_daily_loss_usd": 10, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 90, "maker_entry": 0, "trade_start_hour": 7, "trade_end_hour": 22,
    },
    "equilibrado": {
        "label": "🏆 Equilibrado Pro",
        "strategy_mode": "pro_context",
        "min_edge_cents": 5, "max_spread_cents": 5, "use_kelly": 1, "kelly_fraction": 0.25,
        "min_atr_pct": 0.04, "max_atr_pct": 0.35, "rsi_overbought": 72, "rsi_oversold": 28,
        "min_price_cents": 15, "max_price_cents": 75, "min_minutes_left": 2.0, "max_minutes_left": 12.0,
        "contracts_per_trade": 3, "max_daily_spend_usd": 100, "max_trades_per_market": 2,
        "tp_cents": 16, "sl_cents": 12, "max_daily_loss_usd": 20, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 60, "maker_entry": 0, "trade_start_hour": 0, "trade_end_hour": 23,
    },
    "automata_15m": {
        "label": "🤖 Autómata 15m",
        "strategy_mode": "smart_15m_automaton",
        "min_edge_cents": 5, "max_spread_cents": 5, "use_kelly": 1, "kelly_fraction": 0.25,
        "min_atr_pct": 0.04, "max_atr_pct": 0.35, "rsi_overbought": 72, "rsi_oversold": 28,
        "min_price_cents": 15, "max_price_cents": 75, "min_minutes_left": 1.0, "max_minutes_left": 14.0,
        "contracts_per_trade": 3, "max_daily_spend_usd": 100, "max_trades_per_market": 2,
        "tp_cents": 18, "sl_cents": 16, "max_daily_loss_usd": 20, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 60, "maker_entry": 0, "trade_start_hour": 0, "trade_end_hour": 23,
    },
    "maker": {
        "label": "💎 Maker Pasivo",
        "strategy_mode": "pro_context",
        "min_edge_cents": 4, "max_spread_cents": 7, "use_kelly": 1, "kelly_fraction": 0.25,
        "min_atr_pct": 0.04, "max_atr_pct": 0.35, "rsi_overbought": 72, "rsi_oversold": 28,
        "min_price_cents": 15, "max_price_cents": 75, "min_minutes_left": 2.5, "max_minutes_left": 12.5,
        "contracts_per_trade": 3, "max_daily_spend_usd": 100, "max_trades_per_market": 2,
        "tp_cents": 15, "sl_cents": 12, "max_daily_loss_usd": 20, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 60, "maker_entry": 1, "trade_start_hour": 0, "trade_end_hour": 23,
    },
    "caza_latigazos": {
        "label": "🌪️ Caza-Latigazos",
        "strategy_mode": "chop_reversion",
        "min_edge_cents": 6, "max_spread_cents": 5, "use_kelly": 0, "kelly_fraction": 0.20,
        "min_atr_pct": 0.05, "max_atr_pct": 0.65, "rsi_overbought": 74, "rsi_oversold": 26,
        "min_price_cents": 15, "max_price_cents": 38, "min_minutes_left": 2.0, "max_minutes_left": 14.0,
        "contracts_per_trade": 2, "max_daily_spend_usd": 40, "max_trades_per_market": 4,
        "tp_cents": 12, "sl_cents": 10, "max_daily_loss_usd": 12, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 45, "maker_entry": 0, "trade_start_hour": 0, "trade_end_hour": 23,
    },
    "endgame_safe": {
        "label": "🏁 Cierre Seguro",
        "strategy_mode": "endgame_safe",
        "min_edge_cents": 1, "max_spread_cents": 4, "use_kelly": 0, "kelly_fraction": 0.15,
        "min_atr_pct": 0.02, "max_atr_pct": 0.30, "rsi_overbought": 75, "rsi_oversold": 25,
        "min_price_cents": 93, "max_price_cents": 97, "min_minutes_left": 0.52, "max_minutes_left": 0.95,
        "contracts_per_trade": 3, "max_daily_spend_usd": 25, "max_trades_per_market": 1,
        "tp_cents": 0, "sl_cents": 0, "max_daily_loss_usd": 15, "max_daily_profit_usd": 0,
        "reentry_cooldown_sec": 60, "maker_entry": 0, "trade_start_hour": 0, "trade_end_hour": 23,
    },
}


def _normal_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _maker_fee_usd(price_cents: int, contracts: int) -> float:
    p = max(1, min(99, int(price_cents))) / 100.0
    return round((0.0175 * p * (1.0 - p)) * contracts, 4)


def _taker_fee_usd(price_cents: int, contracts: int) -> float:
    p = max(1, min(99, int(price_cents))) / 100.0
    return round((0.07 * p * (1.0 - p)) * contracts, 4)


async def fetch_history_1m(series_ticker: str, hours: int = 24) -> tuple[str, list[dict]]:
    hours = max(4, min(48, int(hours or 24)))
    asset, binance_sym, coinbase_pair, _ = _asset_from_series(series_ticker)
    total_mins = (hours + 2) * 60
    end_dt = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    by_ts: dict[int, dict] = {}

    async with httpx.AsyncClient(timeout=8.0) as client:
        # 1. Coinbase Exchange en bloques de 295m (máx. 300 velas/req)
        cur_end = end_dt
        start_limit = end_dt - timedelta(minutes=total_mins)
        while cur_end > start_limit:
            cur_start = max(start_limit, cur_end - timedelta(minutes=295))
            try:
                r = await client.get(
                    COINBASE_CANDLES_URL.format(pair=coinbase_pair),
                    params={
                        "granularity": 60,
                        "start": cur_start.isoformat().replace("+00:00", "Z"),
                        "end": cur_end.isoformat().replace("+00:00", "Z"),
                    },
                )
                if r.status_code == 200:
                    rows = r.json()
                    if isinstance(rows, list):
                        for c in rows:
                            ts = int(c[0])
                            by_ts[ts] = {
                                "ts": ts,
                                "low": float(c[1]),
                                "high": float(c[2]),
                                "open": float(c[3]),
                                "close": float(c[4]),
                                "volume": float(c[5]),
                            }
            except Exception:
                pass
            cur_end = cur_start
            await asyncio.sleep(0.10)

        # 2. Respaldo Binance si Coinbase devolvió muy pocas velas
        if len(by_ts) < hours * 50:
            for url in BINANCE_ENDPOINTS:
                try:
                    by_ts.clear()
                    cur_ms = int(start_limit.timestamp() * 1000)
                    end_ms = int(end_dt.timestamp() * 1000)
                    while cur_ms < end_ms:
                        r = await client.get(
                            url,
                            params={"symbol": binance_sym, "interval": "1m", "startTime": cur_ms, "endTime": end_ms, "limit": 1000},
                        )
                        if r.status_code != 200:
                            break
                        rows = r.json()
                        if not isinstance(rows, list) or not rows:
                            break
                        for c in rows:
                            ts = int(c[0] // 1000)
                            by_ts[ts] = {
                                "ts": ts,
                                "open": float(c[1]),
                                "high": float(c[2]),
                                "low": float(c[3]),
                                "close": float(c[4]),
                                "volume": float(c[5]),
                            }
                        cur_ms = int(rows[-1][0]) + 60_000
                        if len(rows) < 1000:
                            break
                    if len(by_ts) >= hours * 50:
                        break
                except Exception:
                    continue

    candles = [by_ts[k] for k in sorted(by_ts.keys())]
    if len(candles) < 120:
        raise RuntimeError(f"Datos históricos insuficientes para {asset} ({len(candles)} velas).")
    return asset, candles


def _mm_quote(price: float, prev_price: float, target: float, mm_sigma_1m: float, minutes_left: float, atr_pct: float) -> tuple[int, int, int, int]:
    """Genera un libro sintético realista de Kalshi (YES/NO Bid/Ask) con spread dinámico."""
    t_min = max(minutes_left, 0.15)
    sigma_t = max(mm_sigma_1m, 0.00045) * math.sqrt(t_min)
    ref_p = (0.72 * price + 0.28 * prev_price) if prev_price > 0 else price
    z = math.log(max(ref_p, 1e-9) / max(target, 1e-9)) / sigma_t
    prob = max(0.01, min(0.99, _normal_cdf(z)))
    mid = max(2, min(98, int(round(prob * 100))))
    half_sp = 1 if atr_pct < 0.12 else 2
    yes_bid = max(1, min(98, mid - half_sp))
    yes_ask = max(yes_bid + 1, min(99, mid + half_sp))
    no_bid = max(1, min(98, 100 - yes_ask))
    no_ask = max(no_bid + 1, min(99, 100 - yes_bid))
    return yes_bid, yes_ask, no_bid, no_ask


def _evaluate_signal_sync(
    candles_60: list[dict],
    cfg: dict,
    target_price: float,
    minutes_left: float,
    yes_ask: int,
    no_ask: int,
    yes_bid: int,
    no_bid: int,
    balance_usd: float,
    remaining_daily_usd: float,
) -> tuple[str, int, int, int]:
    """Replica fielmente la lógica de decisión de market_analyzer.py sin llamadas de red."""
    closes = [c["close"] for c in candles_60]
    price = closes[-1]
    ema5 = _ema(closes[-20:], 5)
    ema15 = _ema(closes[-30:], 15)
    rsi = _rsi(closes, 14)
    atr_pct = _atr_pct(candles_60, 14)
    _, _, _, bb_pos = _bollinger(closes, 20, 2.0)
    vwap, vol_ratio = _vwap_and_volume(candles_60, 20)

    c3 = closes[-4] if len(closes) >= 4 else closes[0]
    c15 = closes[-16] if len(closes) >= 16 else closes[0]
    chg_3m = ((price - c3) / c3) * 100.0 if c3 else 0.0
    chg_15m = ((price - c15) / c15) * 100.0 if c15 else 0.0

    fair_prob_yes = _binary_fair_prob_yes(price, target_price, closes, minutes_left, True)
    fair_yes_c = round(fair_prob_yes * 100.0, 1)
    fair_no_c = round((1.0 - fair_prob_yes) * 100.0, 1)
    edge_yes = round(fair_yes_c - yes_ask - _kalshi_taker_fee_cents(yes_ask), 1)
    edge_no = round(fair_no_c - no_ask - _kalshi_taker_fee_cents(no_ask), 1)
    spread_yes = max(0, yes_ask - yes_bid)
    spread_no = max(0, no_ask - no_bid)

    ema_gap_pct = ((ema5 - ema15) / ema15) * 100.0 if ema15 else 0.0
    if abs(ema_gap_pct) >= 0.08 or abs(chg_15m) >= 0.35:
        regime = "TENDENCIA ALCISTA" if ema_gap_pct > 0 else "TENDENCIA BAJISTA"
    elif atr_pct < float(cfg.get("min_atr_pct", 0.04)):
        regime = "MERCADO MUERTO"
    else:
        regime = "RANGO LATERAL"

    ctx_60m = _pre_round_context(candles_60, closes)
    strategy = cfg.get("strategy_mode", "pro_context")
    rsi_ob = float(cfg.get("rsi_overbought", 72.0))
    rsi_os = float(cfg.get("rsi_oversold", 28.0))
    min_edge = float(cfg.get("min_edge_cents", 5))
    max_spread = int(cfg.get("max_spread_cents", 6))
    min_atr = float(cfg.get("min_atr_pct", 0.04))
    max_atr = float(cfg.get("max_atr_pct", 0.35) or 0.0)

    decision = "wait"
    chosen_prob = 0.5
    chosen_ask = None

    if strategy in ("pro_context", "pro_quant", "copilot_manual"):
        if atr_pct >= min_atr:
            best_side = "yes" if edge_yes >= edge_no else "no"
            best_edge = edge_yes if best_side == "yes" else edge_no
            best_ask = yes_ask if best_side == "yes" else no_ask
            best_spread = spread_yes if best_side == "yes" else spread_no
            best_prob = fair_prob_yes if best_side == "yes" else (1.0 - fair_prob_yes)
            score = 0
            if best_edge >= min_edge:
                score += 2
            if best_side == "yes" and (price >= vwap or ema5 > ema15):
                score += 1
            elif best_side == "no" and (price <= vwap or ema5 < ema15):
                score += 1
            if best_side == "yes" and (rsi <= rsi_os or bb_pos <= 18 or (regime == "TENDENCIA ALCISTA" and chg_3m > 0.05)):
                score += 1
            elif best_side == "no" and (rsi >= rsi_ob or bb_pos >= 82 or (regime == "TENDENCIA BAJISTA" and chg_3m < -0.05)):
                score += 1
            if vol_ratio >= 1.15:
                score += 1
            eff_min_edge = min_edge
            if ctx_60m["bias"] == best_side:
                score = min(5, score + 1)
            elif ctx_60m["bias"] in ("yes", "no") and ctx_60m["bias"] != best_side:
                score = max(0, score - 1)
                eff_min_edge = min_edge + 2.0
            if best_spread <= max_spread and best_edge >= eff_min_edge and score >= 3:
                decision, chosen_prob, chosen_ask = best_side, best_prob, best_ask

    elif strategy == "smart_15m_automaton":
        if atr_pct >= min_atr and minutes_left <= 11.5:
            if minutes_left <= 2.5:
                pre_bias = ctx_60m["bias"]
                if pre_bias in ("yes", "no"):
                    s_edge = edge_yes if pre_bias == "yes" else edge_no
                    s_ask = yes_ask if pre_bias == "yes" else no_ask
                    s_sp = spread_yes if pre_bias == "yes" else spread_no
                    exhausted = (pre_bias == "yes" and rsi >= 78.0) or (pre_bias == "no" and rsi <= 22.0)
                    if not exhausted and s_sp <= max_spread and s_edge >= min_edge:
                        decision = pre_bias
                        chosen_prob = fair_prob_yes if pre_bias == "yes" else (1.0 - fair_prob_yes)
                        chosen_ask = s_ask
            else:
                rev_yes = (rsi <= rsi_os or bb_pos <= 18) and edge_yes >= min_edge and spread_yes <= max_spread
                rev_no = (rsi >= rsi_ob or bb_pos >= 82) and edge_no >= min_edge and spread_no <= max_spread
                trend_yes = (ema5 > ema15 and price > vwap and chg_3m >= 0.05 and ctx_60m["bias"] != "no") and edge_yes >= min_edge and spread_yes <= max_spread
                trend_no = (ema5 < ema15 and price < vwap and chg_3m <= -0.05 and ctx_60m["bias"] != "yes") and edge_no >= min_edge and spread_no <= max_spread
                if rev_yes and edge_yes >= edge_no:
                    decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
                elif rev_no and edge_no > edge_yes:
                    decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask
                elif trend_yes and edge_yes >= edge_no:
                    decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
                elif trend_no and edge_no > edge_yes:
                    decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask

    elif strategy == "chop_reversion":
        if atr_pct >= min_atr:
            spike_up = (rsi >= rsi_ob or bb_pos >= 88.0) and (chg_3m >= 0.12 or price > vwap * 1.0012)
            spike_dn = (rsi <= rsi_os or bb_pos <= 12.0) and (chg_3m <= -0.12 or price < vwap * 0.9988)
            c_min, c_max = int(cfg.get("min_price_cents", 15)), int(cfg.get("max_price_cents", 38))
            if spike_dn and edge_yes >= min_edge and spread_yes <= max_spread and (c_min <= yes_ask <= c_max):
                decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
            elif spike_up and edge_no >= min_edge and spread_no <= max_spread and (c_min <= no_ask <= c_max):
                decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask

    elif strategy == "endgame_safe":
        if 0.52 <= minutes_left <= 0.95:
            dist_usd = abs(price - target_price)
            atr_usd = (max(atr_pct, 0.02) / 100.0) * price
            min_safe_dist = max(3.0 * atr_usd, price * 0.0015)
            win_side = "yes" if price > target_price else "no"
            w_ask = yes_ask if win_side == "yes" else no_ask
            w_edge = edge_yes if win_side == "yes" else edge_no
            w_sp = spread_yes if win_side == "yes" else spread_no
            if dist_usd >= min_safe_dist and w_sp <= max_spread and w_edge >= min_edge:
                if int(cfg.get("min_price_cents", 93)) <= w_ask <= int(cfg.get("max_price_cents", 97)):
                    decision = win_side
                    chosen_prob = fair_prob_yes if win_side == "yes" else (1.0 - fair_prob_yes)
                    chosen_ask = w_ask

    elif strategy == "round_winner":
        pre_bias = ctx_60m["bias"]
        if atr_pct >= min_atr and pre_bias in ("yes", "no"):
            s_edge = edge_yes if pre_bias == "yes" else edge_no
            s_ask = yes_ask if pre_bias == "yes" else no_ask
            s_sp = spread_yes if pre_bias == "yes" else spread_no
            on_win = (price >= target_price) if pre_bias == "yes" else (price <= target_price)
            mom_ok = (chg_3m >= -0.02) if pre_bias == "yes" else (chg_3m <= 0.02)
            exhausted = (pre_bias == "yes" and rsi >= 78.0) or (pre_bias == "no" and rsi <= 22.0)
            if not exhausted and s_sp <= max_spread and s_edge >= min_edge and (minutes_left >= 7.0 or (on_win and mom_ok)):
                decision = pre_bias
                chosen_prob = fair_prob_yes if pre_bias == "yes" else (1.0 - fair_prob_yes)
                chosen_ask = s_ask

    elif strategy in ("auto_hybrid", "auto_trend", "auto_reversion"):
        if strategy == "auto_reversion":
            if rsi <= rsi_os and (chg_3m <= -0.15 or bb_pos <= 15):
                decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
            elif rsi >= rsi_ob and (chg_3m >= 0.15 or bb_pos >= 85):
                decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask
        elif strategy == "auto_trend":
            if ema5 > ema15 and price > vwap and chg_3m > 0.05:
                decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
            elif ema5 < ema15 and price < vwap and chg_3m < -0.05:
                decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask
        else:
            if rsi <= rsi_os and bb_pos <= 20:
                decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
            elif rsi >= rsi_ob and bb_pos >= 80:
                decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask
            elif ema5 > ema15 and chg_3m > 0.08 and vol_ratio >= 1.1:
                decision, chosen_prob, chosen_ask = "yes", fair_prob_yes, yes_ask
            elif ema5 < ema15 and chg_3m < -0.08 and vol_ratio >= 1.1:
                decision, chosen_prob, chosen_ask = "no", 1.0 - fair_prob_yes, no_ask
        if strategy in ("auto_trend", "auto_hybrid") and decision in ("yes", "no"):
            if ctx_60m["bias"] in ("yes", "no") and ctx_60m["bias"] != decision and not (rsi <= rsi_os or rsi >= rsi_ob):
                decision = "wait"

    # Filtros universales (idénticos a market_analyzer.py)
    if decision in ("yes", "no") and max_atr > 0 and atr_pct > max_atr:
        decision = "wait"
    if decision in ("yes", "no") and chosen_ask is not None:
        sel_edge = edge_yes if decision == "yes" else edge_no
        sel_sp = spread_yes if decision == "yes" else spread_no
        c_min_p, c_max_p = int(cfg.get("min_price_cents", 1)), int(cfg.get("max_price_cents", 99))
        if sel_edge < min_edge or sel_sp > max_spread or not (c_min_p <= chosen_ask <= c_max_p):
            decision = "wait"

    if decision not in ("yes", "no") or chosen_ask is None:
        return "wait", 0, 0, 0

    base_ct = int(cfg.get("contracts_per_trade", 1))
    if bool(int(cfg.get("use_kelly", 0))):
        ct = compute_kelly_contracts(
            chosen_prob, chosen_ask, balance_usd, float(cfg.get("kelly_fraction", 0.25)),
            base_ct, float(cfg.get("max_daily_spend_usd", 25.0)), remaining_daily_usd,
        )
    else:
        ct = base_ct

    if strategy == "smart_15m_automaton":
        tp_eff, sl_eff, _ = _phase_tp_sl(cfg, minutes_left)
    else:
        tp_eff, sl_eff = int(cfg.get("tp_cents", 0) or 0), int(cfg.get("sl_cents", 0) or 0)
    return decision, ct, tp_eff, sl_eff


def _simulate_preset(candles: list[dict], cfg: dict, fixed_contracts: int = 1, start_balance: float = 100.0) -> dict:
    try:
        tz = ZoneInfo((os.getenv("BOT_TIMEZONE") or "America/Chicago").strip())
    except Exception:
        tz = timezone.utc

    sim_cfg = dict(cfg)
    if fixed_contracts and fixed_contracts > 0:
        sim_cfg["contracts_per_trade"] = int(fixed_contracts)
        sim_cfg["use_kelly"] = 0

    # Agrupar velas por bloques exactos de 15 minutos UTC
    blocks: dict[int, list[int]] = {}
    for idx, c in enumerate(candles):
        if idx < 70:
            continue
        b_ts = (c["ts"] // 900) * 900
        blocks.setdefault(b_ts, []).append(idx)

    # Pre-calcular sigmas de 90m para el Market Maker sintético
    closes_all = [c["close"] for c in candles]
    rets_all = [0.0]
    for i in range(1, len(closes_all)):
        rets_all.append(math.log(closes_all[i] / closes_all[i - 1]) if closes_all[i - 1] > 0 else 0.0)

    def _mm_sigma(idx: int) -> float:
        w = rets_all[max(1, idx - 90):idx + 1]
        if len(w) < 10:
            return 0.0008
        m = sum(w) / len(w)
        v = sum((r - m) ** 2 for r in w) / max(len(w) - 1, 1)
        return max(math.sqrt(v), 0.00045)

    balance = float(start_balance)
    peak_pnl = 0.0
    max_dd = 0.0
    cum_pnl = 0.0
    total_fees = 0.0
    wins = losses = 0
    gross_win = gross_loss = 0.0
    entry_sum = 0
    trades_count = 0
    exit_counts = {"TP": 0, "SL": 0, "BE": 0, "TRAIL": 0, "SETTLE": 0}
    consecutive_sl = 0
    pause_until_ts = 0

    daily_spend: dict[str, float] = {}
    daily_pnl: dict[str, float] = {}

    strat = sim_cfg.get("strategy_mode", "pro_context")
    if strat == "smart_15m_automaton":
        eff_min_m = min(float(sim_cfg.get("min_minutes_left", 2.0)), 1.0)
        eff_max_m = max(float(sim_cfg.get("max_minutes_left", 12.0)), 14.5)
    elif strat == "endgame_safe":
        eff_min_m, eff_max_m = 0.50, 1.00
    else:
        eff_min_m = float(sim_cfg.get("min_minutes_left", 2.0))
        eff_max_m = float(sim_cfg.get("max_minutes_left", 12.0))

    h_start = int(sim_cfg.get("trade_start_hour", 0))
    h_end = int(sim_cfg.get("trade_end_hour", 23))
    max_loss = float(sim_cfg.get("max_daily_loss_usd", 20.0) or 0.0)
    max_profit = float(sim_cfg.get("max_daily_profit_usd", 0.0) or 0.0)
    max_spend = float(sim_cfg.get("max_daily_spend_usd", 50.0) or 0.0)
    max_tpm = int(sim_cfg.get("max_trades_per_market", 1) or 1)
    cooldown_s = int(sim_cfg.get("reentry_cooldown_sec", 60) or 0)
    use_maker = bool(int(sim_cfg.get("maker_entry", 0) or 0))

    blocks_tested = 0
    for b_ts in sorted(blocks.keys()):
        idxs = blocks[b_ts]
        if len(idxs) < 12:
            continue
        blocks_tested += 1
        target_price = candles[idxs[0]]["open"]
        block_end_ts = b_ts + 900
        block_trades = 0
        last_close_ts = 0
        pos = None

        # Puntos de evaluación: cada vela + punto intermedio a 45s del cierre para endgame_safe
        eval_steps = []
        for k_pos, idx in enumerate(idxs):
            c = candles[idx]
            m_left = max(0.0, (block_end_ts - (c["ts"] + 60)) / 60.0)
            if strat == "endgame_safe" and k_pos == len(idxs) - 1:
                eval_steps.append((idx, 0.75, True))
            eval_steps.append((idx, m_left, False))

        for step_i, (idx, m_left, is_endgame_probe) in enumerate(eval_steps):
            c = candles[idx]
            prev_c = candles[idx - 1]
            window60 = candles[idx - 59:idx + 1]
            atr_now = _atr_pct(window60, 14)
            mm_sig = _mm_sigma(idx)
            px_now = c["open"] if is_endgame_probe else c["close"]
            yb, ya, nb, na = _mm_quote(px_now, prev_c["close"], target_price, mm_sig, m_left, atr_now)

            # 1. Gestionar posición abierta (TP Maker / BE / Trailing / SL)
            if pos is not None and not is_endgame_probe:
                side = pos["side"]
                entry = pos["entry"]
                ct = pos["ct"]
                tp = pos["tp"]
                sl = pos["sl"]

                # Bid extremo adverso y favorable dentro de la vela
                adv_spot = c["low"] if side == "yes" else c["high"]
                fav_spot = c["high"] if side == "yes" else c["low"]
                yb_adv, _, nb_adv, _ = _mm_quote(adv_spot, prev_c["close"], target_price, mm_sig, m_left, atr_now)
                yb_fav, _, nb_fav, _ = _mm_quote(fav_spot, prev_c["close"], target_price, mm_sig, m_left, atr_now)
                bid_adv = yb_adv if side == "yes" else nb_adv
                bid_fav = yb_fav if side == "yes" else nb_fav
                bid_close = yb if side == "yes" else nb

                exit_tag = None
                exit_px = None
                exit_is_maker = False

                # Orden conservador: revisar primero SL / BE / Trail en extremo adverso
                adv_diff = bid_adv - entry
                if pos["trail_armed"] and adv_diff <= 9 and bid_adv > 2:
                    exit_tag = "TRAIL"
                    exit_px = max(1, min(99, (entry + 9) - 2))
                elif pos["be_armed"] and not pos["trail_armed"] and adv_diff <= 4 and bid_adv > 2:
                    exit_tag = "BE"
                    exit_px = max(1, min(99, (entry + 4) - 1))
                elif sl > 0 and adv_diff <= -sl and bid_adv > 2:
                    exit_tag = "SL"
                    exit_px = max(1, min(99, (entry - sl) - 2))
                elif tp > 0 and bid_fav >= min(99, entry + tp):
                    exit_tag = "TP"
                    exit_px = min(99, entry + tp)
                    exit_is_maker = True

                if exit_tag is not None:
                    exit_fee = _maker_fee_usd(exit_px, ct) if exit_is_maker else _taker_fee_usd(exit_px, ct)
                    net_pnl = round(((exit_px - entry) * ct) / 100.0 - pos["entry_fee"] - exit_fee, 2)
                    total_fees = round(total_fees + pos["entry_fee"] + exit_fee, 2)
                    cum_pnl = round(cum_pnl + net_pnl, 2)
                    balance = round(balance + (exit_px * ct) / 100.0 - exit_fee, 2)
                    day_k = datetime.fromtimestamp(c["ts"], tz=tz).strftime("%Y-%m-%d")
                    daily_pnl[day_k] = round(daily_pnl.get(day_k, 0.0) + net_pnl, 2)
                    if net_pnl > 0:
                        wins += 1
                        gross_win += net_pnl
                        consecutive_sl = 0
                    else:
                        losses += 1
                        gross_loss += abs(net_pnl)
                        if exit_tag == "SL":
                            consecutive_sl += 1
                            if consecutive_sl >= 2:
                                pause_until_ts = c["ts"] + 600
                                consecutive_sl = 0
                    peak_pnl = max(peak_pnl, cum_pnl)
                    max_dd = max(max_dd, round(peak_pnl - cum_pnl, 2))
                    exit_counts[exit_tag] += 1
                    last_close_ts = c["ts"]
                    pos = None
                else:
                    cl_diff = bid_close - entry
                    if cl_diff >= 16:
                        pos["trail_armed"] = True
                        pos["be_armed"] = True
                    elif cl_diff >= 11:
                        pos["be_armed"] = True

            # 2. Evaluar nueva entrada si no hay posición abierta
            if pos is not None or m_left < eff_min_m or m_left > eff_max_m:
                continue
            if block_trades >= max_tpm or (cooldown_s > 0 and (c["ts"] - last_close_ts) < cooldown_s):
                continue
            if c["ts"] < pause_until_ts:
                continue

            dt_loc = datetime.fromtimestamp(c["ts"], tz=tz)
            day_k = dt_loc.strftime("%Y-%m-%d")
            cur_h = dt_loc.hour
            in_sched = (h_start <= cur_h <= h_end) if h_start <= h_end else (cur_h >= h_start or cur_h <= h_end)
            if not in_sched:
                continue
            if max_loss > 0 and daily_pnl.get(day_k, 0.0) <= -abs(max_loss):
                continue
            if max_profit > 0 and daily_pnl.get(day_k, 0.0) >= abs(max_profit):
                continue
            spent_today = daily_spend.get(day_k, 0.0)
            rem_daily = max(0.0, max_spend - spent_today)
            if max_spend > 0 and rem_daily <= 0.01:
                continue

            # Para endgame_safe a 45s del cierre usamos una copia con cierre=open de la última vela
            w_eval = window60
            if is_endgame_probe:
                w_eval = window60[:-1] + [{**c, "close": c["open"], "high": c["open"], "low": c["open"]}]

            dec, ct, tp_eff, sl_eff = _evaluate_signal_sync(
                w_eval, sim_cfg, target_price, m_left, ya, na, yb, nb, balance, rem_daily
            )
            if dec not in ("yes", "no") or ct < 1:
                continue

            ask_px = ya if dec == "yes" else na
            bid_px = yb if dec == "yes" else nb
            if ask_px < bid_px or (ask_px - bid_px) > int(sim_cfg.get("max_spread_cents", 6)):
                continue

            # Si es entrada Maker, verificar que la vela siguiente toque el precio pasivo (bid+1¢)
            if use_maker and (ask_px - bid_px >= 2):
                entry_px = min(ask_px - 1, bid_px + 1)
                if step_i + 1 >= len(eval_steps):
                    continue
                nxt_c = candles[eval_steps[step_i + 1][0]]
                nxt_adv = nxt_c["low"] if dec == "yes" else nxt_c["high"]
                _, ya_n, _, na_n = _mm_quote(nxt_adv, c["close"], target_price, mm_sig, max(0.1, m_left - 1.0), atr_now)
                nxt_ask = ya_n if dec == "yes" else na_n
                if nxt_ask > entry_px:
                    continue
                entry_fee = _maker_fee_usd(entry_px, ct)
            else:
                entry_px = ask_px
                entry_fee = _taker_fee_usd(entry_px, ct)

            cost_usd = (entry_px / 100.0) * ct
            if cost_usd > balance * 0.95 or (max_spend > 0 and spent_today + cost_usd > max_spend + 1e-9):
                continue

            balance = round(balance - cost_usd - entry_fee, 2)
            daily_spend[day_k] = round(spent_today + cost_usd, 2)
            pos = {
                "side": dec, "entry": entry_px, "ct": ct, "tp": tp_eff, "sl": sl_eff,
                "entry_fee": entry_fee, "be_armed": False, "trail_armed": False,
            }
            block_trades += 1
            trades_count += 1
            entry_sum += entry_px

        # 3. Liquidación al cierre del bloque 15m si sigue abierta
        if pos is not None:
            close_p = candles[idxs[-1]]["close"]
            won = (close_p >= target_price) if pos["side"] == "yes" else (close_p < target_price)
            payout_c = 100 if won else 0
            net_pnl = round(((payout_c - pos["entry"]) * pos["ct"]) / 100.0 - pos["entry_fee"], 2)
            total_fees = round(total_fees + pos["entry_fee"], 2)
            cum_pnl = round(cum_pnl + net_pnl, 2)
            balance = round(balance + (payout_c * pos["ct"]) / 100.0, 2)
            day_k = datetime.fromtimestamp(candles[idxs[-1]]["ts"], tz=tz).strftime("%Y-%m-%d")
            daily_pnl[day_k] = round(daily_pnl.get(day_k, 0.0) + net_pnl, 2)
            if net_pnl > 0:
                wins += 1
                gross_win += net_pnl
                consecutive_sl = 0
            else:
                losses += 1
                gross_loss += abs(net_pnl)
            peak_pnl = max(peak_pnl, cum_pnl)
            max_dd = max(max_dd, round(peak_pnl - cum_pnl, 2))
            exit_counts["SETTLE"] += 1

    closed = wins + losses
    win_rate = round((wins / closed) * 100.0, 1) if closed > 0 else 0.0
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (round(gross_win, 2) if gross_win > 0 else 0.0)
    return {
        "blocks": blocks_tested,
        "trades": trades_count,
        "wins": wins,
        "losses": losses,
        "win_rate": win_rate,
        "net_pnl": round(cum_pnl, 2),
        "fees_usd": round(total_fees, 2),
        "profit_factor": pf,
        "max_drawdown": round(max_dd, 2),
        "avg_entry": round(entry_sum / trades_count, 1) if trades_count > 0 else 0.0,
        "exits": exit_counts,
    }


async def run_presets_backtest(series_ticker: str, user_cfg: dict, hours: int = 24, fixed_contracts: int = 1) -> dict:
    asset, candles = await fetch_history_1m(series_ticker, hours=hours)

    def _compute_all():
        rows = []
        # Evaluar configuración actual del usuario
        cur_res = _simulate_preset(candles, user_cfg, fixed_contracts=fixed_contracts)
        rows.append({"key": "current", "label": "⚙️ Tu Config Actual", "strategy": user_cfg.get("strategy_mode", ""), **cur_res})
        # Evaluar todos los presets
        for key, pcfg in PRESETS_CFG.items():
            res = _simulate_preset(candles, pcfg, fixed_contracts=fixed_contracts)
            rows.append({"key": key, "label": pcfg["label"], "strategy": pcfg["strategy_mode"], **res})
        rows.sort(key=lambda r: (r["net_pnl"], r["profit_factor"], r["win_rate"]), reverse=True)
        return rows

    results = await asyncio.to_thread(_compute_all)
    best = next((r for r in results if r["key"] != "current" and r["trades"] > 0), results[0] if results else None)
    return {
        "ok": True,
        "asset": asset,
        "series_ticker": series_ticker.upper(),
        "hours": int(hours),
        "fixed_contracts": int(fixed_contracts),
        "candles_count": len(candles),
        "blocks_count": results[0]["blocks"] if results else 0,
        "best_preset": best["key"] if best else None,
        "best_label": best["label"] if best else None,
        "results": results,
    }


if __name__ == "__main__":
    s = sys.argv[1] if len(sys.argv) > 1 else "KXBTC15M"
    h = int(sys.argv[2]) if len(sys.argv) > 2 else 24
    ct = int(sys.argv[3]) if len(sys.argv) > 3 else 1
    out = asyncio.run(run_presets_backtest(s, PRESETS_CFG["maker"], hours=h, fixed_contracts=ct))
    print(f"=== BACKTEST {out['series_ticker']} ({out['hours']}h · {out['blocks_count']} bloques · {ct} ct fijo) ===")
    for r in out["results"]:
        if r["key"] == "current":
            continue
        print(f"{r['label']:22s} | Trades:{r['trades']:3d} | W/L:{r['wins']:2d}/{r['losses']:2d} ({r['win_rate']:5.1f}%) | PnL:{r['net_pnl']:+6.2f} USD | Fees:${r['fees_usd']:.2f} | PF:{r['profit_factor']:4.2f} | DD:-${r['max_drawdown']:.2f}")
