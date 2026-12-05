# PROGRESS — Ecosistema Multi-Bot Coinbase CFM + Kalshi 15m

- **Rama activa:** `feat/coinbase-multibot`
- **Commit base:** `5cdb66e` (`v2.174.0`)
- **Baseline verificado:** `395 / 395` tests en verde (`17` suites), `npm run build` OK, `npm run lint` OK.

## Estado por Fases
- [x] **F0. Reconocimiento y `PLAN.md`** — Completado. Verificados productos vivos CDE (`BIP-20DEC30-CDE`, `ETP-20DEC30-CDE`, `SLP-20DEC30-CDE`), `price_increment` reales (`$5` / `$0.50` / `$0.01`), historia pública >150d, `key_permissions`, `cfm/positions`, `cfm/balance_summary`, comisiones `$0.15` floor / `0.02%` y margen intradía/overnight 4:00 PM ET.
- [x] **F1. Indicadores + `cryptoRegimeEngine` + tests con vectores de referencia** — Completado (`399 / 399` tests PASS en `18` suites, `npm run build` y `npm run lint` OK). Implementados `src/cryptoIndicators.ts`, `src/cryptoRegimeEngine.ts` y `src/cryptoRegimeEngine.test.ts` (EMA, Wilder ATR/RSI/ADX, Bollinger poblacional, VWAP `00:00 UTC`, resampleo `4h` UTC sin barras incompletas, 5 regímenes con precedencia `VOL_SHOCK`, histéresis y test anti look-ahead por perturbación).
- [x] **F2. Estrategias puras S1 (`coinbaseBreakoutStrategy.ts`) y S2 (`coinbaseRangeMakerStrategy.ts`)** — Completado (`410 / 410` tests PASS, `build` y `lint` OK). Implementados modelo de comisiones CFM (`$0.15`/contrato floor vs bps), sizing 1% S1 con guarda de redondeo `1.25x`, tope `2.0x` + margen overnight, BE neto `+1.2R`, parcial `+1.5R`, trailing ATR `2.0x`, cooldown post-SL, S2 `RANGE_CALM` hasta 2 capas `post_only` (`<=1%` riesgo total), reprecio `1` tick, Hard SL `min(3.2σ, 1.8x ATR)` con piso mínimo, Time-Stop y política de transición de régimen.
- [x] **F3. Supervisor Global (`portfolioRiskSupervisor.ts`) + `GlobalRiskGate` opcional en `botEngine.ts`** — Completado (`417 / 417` tests PASS, `build` y `lint` OK). `quantDecisionIntelligence.ts` intacto (`0` cambios), `botEngine.ts` `+53/-0` líneas únicamente para el hook opcional `GlobalRiskGate` (no-op por defecto, fail-open en Kalshi, nunca bloquea Endgame 1:30 ni salidas). Validados DST en `America/Chicago`, `-3%` diario, `-7%` semanal persistente, anti-correlación `65%` y netting `s1-`/`s2-`.
- [ ] **F4. Conector Coinbase (`coinbaseClient.ts` REST + JWT ES256 P1363 + `coinbaseWs.ts` contra servidor mock)** — En progreso.
- [ ] **F5. Backtester realista 90–180d en `worker_threads` + corrida empírica real BTC/ETH/SOL**
- [ ] **F6. Motor Paper/Live (`coinbaseBotEngine.ts`) + persistencia cifrada + rutas (`coinbaseRoutes.ts`) + redacción JWT/PEM**
- [ ] **F7. UI (`templates/partials/crypto-portfolio.html` + `public/app-crypto-portfolio.js`) + `verify-build.mjs`**
- [ ] **F8. Verificación en navegador headless, medición p99 event loop e Informe Final**
