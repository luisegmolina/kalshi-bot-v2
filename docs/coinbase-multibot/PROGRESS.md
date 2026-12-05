# PROGRESS — Ecosistema Multi-Bot Coinbase CFM + Kalshi 15m

- **Rama activa:** `feat/coinbase-multibot`
- **Commit base:** `5cdb66e` (`v2.174.0`)
- **Baseline verificado:** `395 / 395` tests en verde (`17` suites), `npm run build` OK, `npm run lint` OK.

## Estado por Fases
- [x] **F0. Reconocimiento y `PLAN.md`** — Completado. Verificados productos vivos CDE (`BIP-20DEC30-CDE`, `ETP-20DEC30-CDE`, `SLP-20DEC30-CDE`), `price_increment` reales (`$5` / `$0.50` / `$0.01`), historia pública >150d, `key_permissions`, `cfm/positions`, `cfm/balance_summary`, comisiones `$0.15` floor / `0.02%` y margen intradía/overnight 4:00 PM ET.
- [ ] **F1. Indicadores + `cryptoRegimeEngine` + tests con vectores de referencia** — Siguiente paso inmediato.
- [ ] **F2. Estrategias puras S1 (`coinbaseBreakoutStrategy.ts`) y S2 (`coinbaseRangeMakerStrategy.ts`)**
- [ ] **F3. Supervisor Global (`portfolioRiskSupervisor.ts`) + `GlobalRiskGate` opcional en `botEngine.ts`**
- [ ] **F4. Conector Coinbase (`coinbaseClient.ts` REST + JWT ES256 P1363 + `coinbaseWs.ts` contra servidor mock)**
- [ ] **F5. Backtester realista 90–180d en `worker_threads` + corrida empírica real BTC/ETH/SOL**
- [ ] **F6. Motor Paper/Live (`coinbaseBotEngine.ts`) + persistencia cifrada + rutas (`coinbaseRoutes.ts`) + redacción JWT/PEM**
- [ ] **F7. UI (`templates/partials/crypto-portfolio.html` + `public/app-crypto-portfolio.js`) + `verify-build.mjs`**
- [ ] **F8. Verificación en navegador headless, medición p99 event loop e Informe Final**
