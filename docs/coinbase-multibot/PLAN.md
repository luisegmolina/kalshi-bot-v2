# PLAN MAESTRO — Ecosistema Multi-Bot Coinbase CFM Nano Perps + Kalshi 15m (`$7,000` Portafolio Gobernado)

**Fecha de verificación:** `2026-12-05T22:11:00Z`  
**Rama:** `feat/coinbase-multibot`  
**Baseline certificado (`5cdb66e`):** `npm run build` OK · `npm run lint` OK · `npm test` **395 / 395 PASS** (`17` suites, `0` fallos)

---

## 1. Reconocimiento del Repositorio Existente

1. **Runtime y Stack (`package.json`):**
   - Node.js `v22.22.1` (`>=22.0.0`), TypeScript `7.0.2` ESM (`"type": "module"`), Express `5.3.0`, Nunjucks `3.2.4`, Tailwind CSS `v4.3.5`, `lightweight-charts` `4.2.3`, `d3` `7.9.2`.
   - `globalThis.WebSocket` nativo disponible en Node 22, `node:crypto` nativo con soporte ECDSA P-256 `dsaEncoding: "ieee-p1363"`, `node:worker_threads` y `node:test`. **Cero dependencias externas nuevas requeridas.**
2. **Seguridad, Cifrado y Persistencia (`src/database.ts`, `src/telemetryRecorder.ts`, `server.ts`):**
   - `encryptSecret` / `decryptSecret` en `src/database.ts` emplean `AES-256-GCM` (`enc::<iv>:<tag>:<ciphertext>`) con llave maestra persistente o `ENCRYPTION_KEY`.
   - Persistencia atómica en disco (`writeFile` + `fsync` + `renameSync` + `.bak`) y aislamiento multiusuario por `user_id` (con usuario admin global `role === "admin"`).
   - Middleware global en `server.ts` aplica cabeceras de seguridad, limpieza anti-prototype-pollution, rate-limiting por IP/sesión y protección CSRF same-origin (`Origin` / `Referer` / `Sec-Fetch-Site`).
   - `src/telemetryRecorder.ts` redacta claves sensibles y bloques PEM; en Fase 4/6 se extenderá para redactar también JWTs (`eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`), cabeceras `Bearer ...` y blobs base64 largos de claves privadas EC.
3. **Motor Kalshi (`src/botEngine.ts`, `src/quantDecisionIntelligence.ts`):**
   - `quantDecisionIntelligence.ts` permanecerá **100% intacto (`0` líneas modificadas)**.
   - `src/botEngine.ts` recibirá únicamente el hook opcional `GlobalRiskGate` (no-op por defecto, fail-open ante excepciones del supervisor conforme al Invariante #7), consultado exclusivamente en `executeCandidateEntry` antes de abrir **entradas nuevas no-Endgame**. Jamás intercepta salidas, Hard SL, Target Shield ni Endgame 1:30.
4. **UI y Build (`templates/`, `public/`, `scripts/verify-build.mjs`):**
   - Navegación lateral y móvil mediante `switchView('<tab>')`.
   - Para mantener `templates/index.html` liviano y limpio, las vistas nuevas se alojarán en `templates/partials/crypto-portfolio.html` (incluido vía Nunjucks) y la lógica cliente en `public/app-crypto-portfolio.js` (cargado de forma diferida al abrir las pestañas nuevas y verificado sintácticamente con `vm.Script` en `scripts/verify-build.mjs` y servido explícitamente en `server.ts`).

---

## 2. Supuestos Externos Verificados contra Documentación Oficial y API Pública Viva de Coinbase

Todos los datos siguientes fueron contrastados contra la documentación vigente de **Coinbase Advanced Trade API v3 / Coinbase Financial Markets (CFM) / Coinbase Derivatives Exchange (CDE)** y verificados empíricamente mediante sonda directa de solo lectura sobre `https://api.coinbase.com/api/v3/brokerage/...` el `2026-12-05T22:11:00Z`:

| Parámetro / Supuesto | Valor Verificado en API Viva / Doc Oficial | Fuente |
|---|---|---|
| **Base REST & Server Time** | `https://api.coinbase.com/api/v3/brokerage` · `GET /time` devuelve `{ iso, epochSeconds, epochMillis }` | Coinbase Advanced Trade REST v3 + sonda viva `HTTP 200` |
| **Productos US Nano Perp-Style (CDE/CFM)** | `BIP-20DEC30-CDE` (`BTC Perp`), `ETP-20DEC30-CDE` (`ETH Perp`), `SLP-20DEC30-CDE` (`SOL Perp`) (`product_type: "FUTURE"`, `product_venue: "FCM"`, `venue: "cde"`) | `GET /api/v3/brokerage/market/products?product_type=FUTURE` |
| **Tamaño de contrato (`contract_size`)** | **BTC (`BIP`):** `0.01 BTC` · **ETH (`ETP`):** `0.10 ETH` · **SOL (`SLP`):** `5 SOL` | `future_product_details.contract_size` en API viva |
| **Incremento de cantidad (`base_increment` / `base_min_size`)** | `1` contrato entero (`base_min_size: "1"`, `base_increment: "1"`) en los tres nano perps | API viva `/market/products/{product_id}` |
| **Tick de precio real (`price_increment` vs `quote_increment`)** | **Hallazgo crítico:** `quote_increment` figura `"0.01"`, pero el tick real de órdenes en CDE es **`price_increment`**: **BTC `BIP` = `$5.00`**, **ETH `ETP` = `$0.50`**, **SOL `SLP` = `$0.01`** (confirmado en L2 `product_book`: `43740/43745`, `1343/1343.5`, `57.19/57.23`). Usar siempre `price_increment || quote_increment`. | API viva `/market/products/{id}` + `/market/product_book` |
| **Historia pública de velas Perp vs Spot Proxy** | `BIP-20DEC30-CDE` (`new_at: 2025-07-18`), `ETP-20DEC30-CDE` (`2025-07-18`) y `SLP-20DEC30-CDE` (`2025-08-15`) ya disponen de **>150 días de velas públicas reales** (`ONE_HOUR` y `FIFTEEN_MINUTE`). Si un rango excede `new_at` o presenta huecos de mantenimiento CDE, se usa `BTC-USD`/`ETH-USD`/`SOL-USD` marcando `dataSource: "spot_proxy"` y reportando basis en el solape. | Sonda viva `/candles` a `-150d` (`HTTP 200`) |
| **Granularidades de velas REST** | Soporta `ONE_MINUTE`, `FIVE_MINUTE`, `FIFTEEN_MINUTE`, `THIRTY_MINUTE`, `ONE_HOUR`, `TWO_HOUR`, `SIX_HOUR`, `ONE_DAY`. **No existe `FOUR_HOUR`**: se construye resampleando bloques cerrados de 4 velas `ONE_HOUR` alineados a `00:00 / 04:00 / 08:00 / 12:00 / 16:00 / 20:00 UTC` descartando cualquier bloque incompleto. Máx ~350 velas por request. | Doc Coinbase Advanced Trade `/candles` |
| **Comisiones CFM US Perpetual-Style** | Desde **`0.02%` (`2 bps`)** nocional sujeto a un **mínimo fijo de `$0.15` por contrato** (incluye exchange, clearing Nodal Clear y NFA). En simulación/backtest usamos `FeeModel` conservador configurable: `max(notionalUsd * bps / 10_000, contracts * minPerContractUsd)` con default `makerBps = 2.0`, `takerBps = 5.0`, `minPerContractUsd = 0.15`. | Coinbase Help / Pricing Schedule US Derivatives |
| **Funding Horario CFM** | Calculado cada hora (20 muestras de 3m entre mark perp y spot + suavizado `0.75 * actual + 0.25 * previo`). En el endpoint público sin auth `perpetual_details.funding_rate` viene vacío `""`; por ello el Backtester soporta serie histórica inyectada o tasa conservadora configurable (default `0.001%`/hora = `1.0 bps`/día ≈ `8.76% APR` en contra de largos / o neutral configurable, marcado explícitamente como `fundingSource: "assumed_conservative"`). | Doc Coinbase US Perpetual-Style Futures + sonda viva |
| **Margen Intradía vs Overnight (Ventana 4:00 PM ET)** | `intraday_margin_rate` ≈ `10%` BTC/ETH (`20%` SOL); entre **3:30 PM y 4:00 PM ET** sube a `overnight_margin_rate` (`21.0%–25.7%` BTC, `24.1%–30.4%` ETH, `36.6%–56.0%` SOL). Nuestro tope de apalancamiento efectivo `1.0x–2.0x` exige implícitamente `50%–100%` de colateral, y aun así el motor Live valida explícitamente `overnight_margin_rate` antes de las 15:30–18:00 ET. | Doc CFM Intraday Margin + API viva `overnight_margin_rate` |
| **Autenticación CDP JWT ES256** | Header `{ alg: "ES256", kid: keyName, nonce: hex16, typ: "JWT" }`, Payload `{ sub: keyName, iss: "cdp", nbf, exp: nbf + 120, uri: "METHOD api.coinbase.com/api/v3/brokerage/..." }` (sin query string), firmado con ECDSA P-256 en formato **`dsaEncoding: "ieee-p1363"`** (`r || s`, 64 bytes base64url). | Doc Coinbase CDP API Key Authentication |
| **Permisos de API Key (`GET /key_permissions`)** | Devuelve `{ can_view: boolean, can_trade: boolean, can_transfer: boolean, portfolio_uuid, portfolio_type }`. Si `can_transfer === true` o `!can_view`, **se bloquea tajantemente el modo `live`**. | Doc Coinbase `/api/v3/brokerage/key_permissions` |
| **Endpoints CFM y Órdenes** | `GET /cfm/balance_summary`, `GET /cfm/positions`, `GET /accounts`, `POST /orders` (`market_market_ioc`, `limit_limit_gtc` con `post_only: true`, `stop_limit_stop_limit_gtc` con `stop_direction`), `POST /orders/batch_cancel`, `GET /orders/historical/batch`. | Doc Coinbase Advanced Trade v3 |
| **WebSocket (`wss://advanced-trade-ws.coinbase.com`)** | Suscripción JSON en `< 5s` tras abrir socket a `heartbeats`, `ticker` y `level2` (`snapshot` inicial + `update` con `new_quantity === "0"` para borrar nivel). Control de `sequence_num` para detectar gaps y disparar re-suscripción/re-snapshot, y detector `STALE` si transcurren `> N` segundos sin eventos de mercado. | Doc Coinbase Advanced Trade WebSocket |

---

## 3. Diseño Modular e Interfaces Principales

### 3.1 Indicadores y Régimen (`src/cryptoIndicators.ts` + `src/cryptoRegimeEngine.ts`)
- **`CandleBar`**: `{ ts: number; open: number; high: number; low: number; close: number; volume: number }` (`ts` en segundos UTC de apertura de vela cerrada).
- **Indicadores puros con vectores de referencia:**
  - `computeEmaSeries(values, period)`
  - `computeWilderAtrSeries(candles, period = 14)` (ATR y ATR% de Wilder)
  - `computeWilderRsiSeries(closes, period = 14)`
  - `computeWilderAdxSeries(candles, period = 14)` (`+DI`, `-DI`, `DX`, `ADX` suavizado Wilder)
  - `computeBollingerBands(closes, period = 20, mult = 2.0)` (desviación estándar **poblacional** `÷ N`, ancho de banda `bandwidthPct` y percentil rodante)
  - `computeUtcSessionVwapSeries(candles)` (ancla exacta `00:00:00 UTC` de cada día)
  - `resample1hTo4hUtc(candles1h, nowSec?)` (agrupa en ventanas `[00,04,08,12,16,20] UTC`, descartando cualquier bloque `< 4h` o aún abierto respecto a `nowSec`)
- **`CryptoRegime`**: `"TREND_UP" | "TREND_DOWN" | "RANGE_CALM" | "VOL_SHOCK" | "NEUTRAL"`.
- **Precedencia estricta:** `VOL_SHOCK` > `TREND_UP` / `TREND_DOWN` > `RANGE_CALM` > `NEUTRAL`, con warm-up mínimo documentado (`>= 55` velas `4h`, `>= 60` velas `1h`, `>= 100` velas `15m`; de lo contrario devuelve `NEUTRAL` con `reason: "insufficient_warmup"`) e histéresis de confirmación de `N` barras (`default 2` barras para transiciones ordinarias; `VOL_SHOCK` entra de inmediato en 1 barra por riesgo primero y exige `2` barras calmas para salir).

### 3.2 Estrategia S1 — Tendencia y Rupturas (`src/coinbaseBreakoutStrategy.ts`)
- Evalúa al cierre de la barra `i` (ejecución en apertura de `i + 1`).
- Condiciones obligatorias:
  1. Régimen confirmado alineado con pendiente `4h`: `TREND_UP` → solo `LONG`; `TREND_DOWN` → solo `SHORT`.
  2. Compresión previa (percentil bandwidth Bollinger previo `<= 55` o rango ATR comprimido) seguida de ruptura del canal Donchian de `N` velas previas (`default N = 20`, usando `[i - N .. i - 1]`).
  3. Volumen relativo `vol[i] / SMA(vol, 20) >= 1.35`, mecha de rechazo contraria `<= 45%` del rango `high - low`, y `spreadBps <= 8.0`.
- **Sizing exacto por contrato:**
  - `targetRiskUsd = s1CapitalUsd * 0.01` (default `~$31.50` sobre `$3,150`).
  - `stopDistPrice = max(1.5 * atrPrice, minStructuralStopPct * entryPrice)` redondeado a `priceIncrement`.
  - `riskPerContractUsd = stopDistPrice * contractSize` + comisiones/slippage estimadas.
  - `rawContracts = Risk-first sizing` acotado por `effectiveLeverage <= maxLeverage` (`default 2.0x`).
  - **Regla dura de redondeo:** si al redondear al entero `>= baseMinSize` (`1` contrato) el riesgo real supera `1.25 * targetRiskUsd`, **se rechaza la operación (`action: "SKIP"`, `reason: "rounding_risk_exceeds_1.25x"`)**.
- **Gestión de salida:**
  - SL inicial obligatorio `1.5x ATR` en exchange desde segundo 0 + respaldo software.
  - Salida parcial opcional `35%–40%` en `+1.5R` (cuando `contracts >= 2`).
  - Break-Even **neto** en `+1.2R`: `beStop = entry ± (roundTripFeesUsd + accruedFundingUsd + slippageBufferUsd) / (remainingContracts * contractSize)`, redondeado a favor de la protección según `priceIncrement`.
  - Trailing Stop `2.0x ATR` sobre remanente + TP techo opcional en `+5.0R`.
  - Cooldown anti-whipsaw de `N` barras (`default 6` barras `15m`) tras un cierre por SL en el mismo activo.

### 3.3 Estrategia S2 — Reversión Maker en Rango (`src/coinbaseRangeMakerStrategy.ts`)
- Activa exclusivamente en `RANGE_CALM`. Si el régimen cambia a otro estado, emite orden inmediata de **cancelar órdenes maker pendientes** y bloquea nuevas capas.
- Indicadores `15m`: `VWAP` anclado a `00:00 UTC`, Bollinger `2.0σ` y `2.6σ` (std poblacional), `RSI(14)` Wilder.
- Hasta `2` capas `post_only` (`Capa 1` en banda `2.0σ` + RSI `< 32` / `> 68`; `Capa 2` en `2.6σ` + RSI `< 26` / `> 74`), riesgo combinado `<= 1.0%` del capital S2 (`~$21.00` sobre `$2,100`), `SHORT` deshabilitado salvo toggle explícito `allowShortInRange`.
- Reprecio `post_only`: si el límite cruza el best ask/bid, desplaza `1` `priceIncrement` hacia afuera hasta `maxPostOnlyRetries` (`default 3`); si persiste o invalida R:R mínima, omite.
- Salidas: TP `post_only` en `VWAP` / `EMA20`; Hard SL en `min(dist(3.2σ), dist(1.8x ATR))` (el **más cercano** a la entrada, sujeto a `minStopPct` configurable `default 0.45%`); `Time-Stop` de `N` barras `15m` (`default 16` barras = `4 horas`).
- **Transición de posición S2 abierta cuando el régimen pasa a Tendencia / Shock:**
  - Si el cambio es a **tendencia en contra** (`LONG` en `TREND_DOWN`, `SHORT` en `TREND_UP`) o `VOL_SHOCK`: se cancelan órdenes abiertas y se cierra/ajusta de inmediato a protección estricta (cierre defensivo si está en pérdida o ajuste de SL a BE/tight trail si está en ganancia).
  - Si pasa a tendencia **a favor** (`LONG` en `TREND_UP`): cancela capas de entrada pendientes y mantiene TP/Hard SL + Time-Stop activo hasta liquidar limpiamente antes de liberar el símbolo para S1.

### 3.4 Supervisor Global y `GlobalRiskGate` (`src/portfolioRiskSupervisor.ts`)
- Capital maestro por usuario (default `$7,000`: `S1 = 45% ($3,150)`, `S2 = 30% ($2,100)`, `S3 Kalshi = 25% ($1,750)`). Validación estricta: `s1Pct + s2Pct + s3Pct === 100`.
- **Candados globales persistentes por usuario:**
  - **Diario `-3.0%` (`-$210`):** activa kill switch diario automático (bloquea entradas nuevas en S1, S2 y S3 Kalshi vía `GlobalRiskGate`) hasta las `00:00 America/Chicago`.
  - **Semanal `-7.0%` (`-$490`):** pausa global persistente hasta reactivación manual explícita del usuario; inicio de semana definido en **lunes `00:00 America/Chicago`** (con soporte exacto de transición DST `CDT <-> CST`).
  - **Kill Switch Manual:** (a) `"Pausar Todo"` (bloquea entradas en S1/S2/S3) y (b) `"Cerrar Posiciones Coinbase"` (cancela órdenes S1/S2, envía órdenes `reduce`/market IOC y reconcilia hasta confirmar `0` contratos en Coinbase; Kalshi no cierra posiciones salvo flag explícito `closeKalshiPositions: true`).
- **Escudo Anti-Correlación Cripto (65% tope direccional):**
  - `BTC`, `ETH` y `SOL` forman un único bucket direccional ponderado por beta configurable (`default beta: BTC=1.0, ETH=1.0, SOL=1.0`).
  - Exposición Kalshi por dirección: costo/pérdida máxima conservadora de cada posición abierta cripto (`contracts * entry_cents / 100` con signo `+` si apuesta al alza del subyacente o `-` si apuesta a la baja).
  - Si `|netSignedExposureUsd + candidateSignedExposureUsd| > 0.65 * totalCapitalUsd`, rechaza la nueva entrada en esa dirección (permitiendo operaciones que reduzcan exposición).
- **Propiedad exclusiva por símbolo (Netting CFM):**
  - En Coinbase CFM existe una única posición neta por `product_id`. El Supervisor mantiene el registro de propiedad `symbolOwner: Map<symbol, "S1" | "S2">` y prefijos obligatorios de `client_order_id` (`s1-<uid>-...`, `s2-<uid>-...`).
  - Mientras `S1` posee posición u orden activa en `BTC`, `S2` tiene prohibido operar `BTC` (y viceversa), y los stops de software/exchange validan el propietario para que un sistema jamás cierre la posición del otro.

### 3.5 Backtester en `worker_threads` (`src/coinbaseBacktester.ts`, `src/coinbaseBacktestWorker.ts`)
- Ejecución barra a barra `15m` sin look-ahead (`1h` y `4h` consultan únicamente velas cuyo timestamp de **cierre** sea `<= bar15m.openTs`).
- Fills maker solo si `low < limitPrice` (compra) o `high > limitPrice` (venta) con colchón configurable de cola (`queuePenetrationTicks` / `adverseSelectionBps`).
- Peor caso intrabarra: si tanto SL como TP son alcanzados dentro de la misma barra `15m`, **siempre se ejecuta primero el SL**.
- Sharpe y Sortino anualizados por `√365` sobre retornos diarios de equity marcada a mercado; Max Drawdown intrabarra; IC bootstrap (1,000 réplicas deterministas con semilla fija) de la expectativa en `R`; comparativa contra Buy & Hold equiponderado y Entradas Aleatorias con salidas idénticas.
- Protocolo Walk-Forward: `70%` In-Sample (congelando parámetros antes de evaluar OOS) + `30%` Out-of-Sample evaluado **una única vez**, reportando `parameterCombinationsTested = 1` (configuración base sin optimización post-hoc).
- Gate de validación OOS: `PF >= 1.20`, `Expectancy >= +0.10R`, `OOS Trades >= 50`, `MaxDD <= 10%` del capital asignado. Si no supera el gate, se etiqueta `"NO VALIDADO"` y requiere doble confirmación escrita para `live`.
- Cola máxima de `1` job en `worker_threads` con timeout, cancelación y medición del p99 del event loop principal.

---

## 4. Riesgos Identificados y Mitigaciones

1. **Diferencia `price_increment` vs `quote_increment` en CDE:** Mitigado leyendo `Number(product.price_increment || product.quote_increment)` (`$5` BTC, `$0.50` ETH, `$0.01` SOL).
2. **Salto de margen a las 4:00 PM ET (`overnight_margin_rate`):** Mitigado limitando apalancamiento efectivo a `<= 2.0x` y verificando `overnight_margin_rate` en pre-trade Live.
3. **Piso de `$0.15` por contrato en comisiones CFM:** En órdenes de 1 contrato de ETH (`~$134`), `$0.15` equivale a `~11 bps` por lado (`~22 bps` round-trip). Incorporado explícitamente en `FeeModel`, en el cálculo de Break-Even neto de S1 y en el filtro de R:R mínima de S2.
4. **Posiciones preexistentes o huérfanas al iniciar `live`:** Reconciliación obligatoria al arranque (`reconcileOnStart`); ante cualquier posición u orden sin `client_order_id` reconocido del usuario, el motor entra en `HALTED_RECONCILIATION_REQUIRED` sin enviar órdenes.
