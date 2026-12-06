# Backtest Empírico Real (180 días) — Coinbase CFM Nano Perps (BTC, ETH, SOL)

- **Rango evaluado:** `2026-06-09T19:00:00.000Z` → `2026-12-06T19:00:00.000Z` (`180` días)
- **Frontera Walk-Forward (70% IS / 30% OOS congelado):** `2026-10-13T14:15:00.000Z` (`parameterCombinationsTested = 1`)
- **Fuente de Funding:** `assumed_conservative` (`0.0010%/hora`)
- **Duración en `worker_threads`:** `6130 ms` · **Event-Loop Lag Hilo Principal:** `p50=0.437ms, p95=1.215ms, p99=1.665ms, max=7.318ms`

## 1. Fuentes de Datos Reales por Activo
| Activo | Producto Usado | `dataSource` | Velas 15m | Velas 1h | Velas 4h UTC | Basis Overlap |
|---|---|---|---|---|---|---|
| **BTC** | `BIP-20DEC30-CDE` | `perp` | 17109 | 4281 | 1047 | N/A (100% perp nativo) |
| **ETH** | `ETP-20DEC30-CDE` | `perp` | 17084 | 4281 | 1047 | N/A (100% perp nativo) |
| **SOL** | `SLP-20DEC30-CDE` | `perp` | 16817 | 4279 | 1045 | N/A (100% perp nativo) |

## 2. Resultados por Sistema y Gate de Validación OOS
| Sistema | Capital | PnL Neto Total | Trades Total | PnL Neto OOS | Trades OOS | PF OOS | Expectativa OOS (IC 95%) | Max DD OOS | Sharpe OOS | Estado Gate |
|---|---|---|---|---|---|---|---|---|---|---|
| **S1 Tendencia/Breakout** | $3150 | $157.69 (5.01%) | 27 | $43.10 (1.37%) | 11 | 1.24 | 0.119R [-0.59R, 0.87R] | 4.00% | 0.79 | **NO VALIDADO** |
| **S2 Maker Rango** | $2100 | $-9.52 (-0.45%) | 13 | $6.09 (0.29%) | 2 | 99.99 | 0.552R [0.49R, 0.61R] | 0.14% | 3.70 | **NO VALIDADO** |
| **Combinado (S1+S2)** | $5250 | $177.96 (3.39%) | 29 | $114.79 (2.19%) | 8 | 2.77 | 0.586R [-0.12R, 1.28R] | 1.36% | 3.04 | **NO VALIDADO** |

## 3. Benchmarks en Ventana Out-of-Sample (OOS)
- **Buy & Hold Equiponderado (BTC/ETH/SOL):** PnL Neto `$-2289.45` (`-43.61%`), Max DD `50.36%`, Sharpe `-5.66`
- **Entradas Aleatorias + Salidas Idénticas (Monte Carlo Seed):** PnL Neto `$-443.04` (`-8.44%`), Trades `13`, PF `0.16`, Expectativa `-0.660R`

## 4. Motivos del Gate de Validación y Limitaciones
- **S1:** Muestra OOS insuficiente (11 < 16 trades)
- **S2:** Muestra OOS insuficiente (2 < 7 trades)
- **Combinado:** Muestra OOS insuficiente (8 < 16 trades)
- Fills maker (post_only) simulados únicamente cuando el mínimo/máximo de la barra 15m atraviesa el precio límite más 1 tick(s) de cola, descontando 1.5 bps de selección adversa.
- Peor caso intrabarra aplicado estrictamente: si Hard SL y TP se alcanzan en la misma vela 15m, siempre se ejecuta primero el Stop Loss.
- Coinbase no publica historial público no autenticado de funding_rate para CDE perps; se aplicó una tasa horaria conservadora supuesta de 0.0010%/hora (el largo paga cuando es positiva).
