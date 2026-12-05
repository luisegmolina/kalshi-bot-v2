# Backtest Empírico Real (120 días) — Coinbase CFM Nano Perps (BTC, ETH, SOL)

- **Rango evaluado:** `2026-08-07T23:00:00.000Z` → `2026-12-05T23:00:00.000Z` (`120` días)
- **Frontera Walk-Forward (70% IS / 30% OOS congelado):** `2026-10-31T02:45:00.000Z` (`parameterCombinationsTested = 1`)
- **Fuente de Funding:** `assumed_conservative` (`0.0010%/hora`)
- **Duración en `worker_threads`:** `2915 ms` · **Event-Loop Lag Hilo Principal:** `p50=0.142ms, p95=0.535ms, p99=1.215ms, max=8.711ms`

## 1. Fuentes de Datos Reales por Activo
| Activo | Producto Usado | `dataSource` | Velas 15m | Velas 1h | Velas 4h UTC | Basis Overlap |
|---|---|---|---|---|---|---|
| **BTC** | `BIP-20DEC30-CDE` | `perp` | 11399 | 2853 | 698 | N/A (100% perp nativo) |
| **ETH** | `ETP-20DEC30-CDE` | `perp` | 11382 | 2853 | 698 | N/A (100% perp nativo) |
| **SOL** | `SLP-20DEC30-CDE` | `perp` | 11221 | 2853 | 698 | N/A (100% perp nativo) |

## 2. Resultados por Sistema y Gate de Validación OOS
| Sistema | Capital | PnL Neto Total | Trades Total | PnL Neto OOS | Trades OOS | PF OOS | Expectativa OOS (IC 95%) | Max DD OOS | Sharpe OOS | Estado Gate |
|---|---|---|---|---|---|---|---|---|---|---|
| **S1 Tendencia/Breakout** | $3150 | $-457.42 (-14.52%) | 152 | $-59.81 (-1.90%) | 56 | 0.93 | -0.037R [-0.34R, 0.29R] | 10.68% | -0.37 | **NO VALIDADO** |
| **S2 Maker Rango** | $2100 | $-113.49 (-5.40%) | 29 | $-73.29 (-3.49%) | 11 | 0.34 | -0.411R [-0.94R, 0.23R] | 4.10% | -4.26 | **NO VALIDADO** |
| **Combinado (S1+S2)** | $5250 | $-50.11 (-0.95%) | 100 | $-102.42 (-1.95%) | 45 | 0.84 | -0.121R [-0.41R, 0.24R] | 4.44% | -1.42 | **NO VALIDADO** |

## 3. Benchmarks en Ventana Out-of-Sample (OOS)
- **Buy & Hold Equiponderado (BTC/ETH/SOL):** PnL Neto `$-2241.38` (`-42.69%`), Max DD `47.15%`, Sharpe `-7.93`
- **Entradas Aleatorias + Salidas Idénticas (Monte Carlo Seed):** PnL Neto `$-937.86` (`-17.86%`), Trades `46`, PF `0.36`, Expectativa `-0.396R`

## 4. Motivos del Gate de Validación y Limitaciones
- **S1:** Profit Factor OOS bajo (0.93 < 1.20); Expectativa OOS baja (-0.037R < +0.10R); Max Drawdown OOS excedido (10.68% > 10.00%)
- **S2:** Muestra OOS insuficiente (11 < 50 trades); Profit Factor OOS bajo (0.34 < 1.20); Expectativa OOS baja (-0.411R < +0.10R)
- **Combinado:** Muestra OOS insuficiente (45 < 50 trades); Profit Factor OOS bajo (0.84 < 1.20); Expectativa OOS baja (-0.121R < +0.10R)
- Fills maker (post_only) simulados únicamente cuando el mínimo/máximo de la barra 15m atraviesa el precio límite más 1 tick(s) de cola, descontando 1.5 bps de selección adversa.
- Peor caso intrabarra aplicado estrictamente: si Hard SL y TP se alcanzan en la misma vela 15m, siempre se ejecuta primero el Stop Loss.
- Coinbase no publica historial público no autenticado de funding_rate para CDE perps; se aplicó una tasa horaria conservadora supuesta de 0.0010%/hora (el largo paga cuando es positiva).
